import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import {
  type AudioChunk,
  buildInputAudioAppend,
  buildTranscriptionSessionUpdate,
  mapRealtimeServerEvent,
  realtimeWsUrl,
  StreamingSentenceSplitter,
  synthesizeStream,
  transcribeAudio,
  speakableText,
  VoiceHttpError,
} from "@hl/ai";
import type {
  ServerEvent,
  VoiceSettings,
} from "@hl/contracts";
import type { BotManager } from "../manager.ts";
import type { EngineDeps, VoiceBotProfile, VoiceEngine } from "./types.ts";

const CASCADE_INPUT_RATE = 24000;
const MAX_UTTERANCE_BYTES = CASCADE_INPUT_RATE * 2 * 60;
const ONSET_TAIL_MS = 450;

function concatPcm(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

/** PCM16 小端单声道 → WAV（批量 STT 用）。 */
export function pcmToWav(pcm: Uint8Array, sampleRate: number): Uint8Array {
  const header = new ArrayBuffer(44);
  const view = new DataView(header);
  const writeString = (offset: number, text: string): void => {
    for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
  };
  writeString(0, "RIFF");
  view.setUint32(4, 36 + pcm.length, true);
  writeString(8, "WAVE");
  writeString(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeString(36, "data");
  view.setUint32(40, pcm.length, true);
  const out = new Uint8Array(44 + pcm.length);
  out.set(new Uint8Array(header), 0);
  out.set(pcm, 44);
  return out;
}

/** 级联 STT 流式会话：连接 OpenAI Realtime 转写 WS，失败时调用方回退批量 STT。 */
class StreamingSttSession {
  private ws: WebSocket | null = null;
  readonly ready = false;
  private closed = false;
  private partial = "";
  private finalListeners: Array<(text: string) => void> = [];
  private errorListeners: Array<(error: Error) => void> = [];

  private readonly settings: VoiceSettings["stt"];
  private readonly callbacks: {
    onPartial(text: string): void;
    onError(error: Error): void;
  };

  constructor(
    settings: VoiceSettings["stt"],
    callbacks: {
      onPartial(text: string): void;
      onError(error: Error): void;
    },
  ) {
    this.settings = settings;
    this.callbacks = callbacks;
  }

  async connect(): Promise<boolean> {
    if (!this.settings.wsUrl && !this.settings.baseUrl) return false;
    let url: string;
    try {
      url = realtimeWsUrl({
        baseUrl: this.settings.baseUrl,
        wsUrl: this.settings.wsUrl,
        model: this.settings.model,
      });
    } catch {
      return false;
    }
    return await new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (ok: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(ok);
      };
      const headers: Record<string, string> = {};
      if (this.settings.apiKey) headers.authorization = `Bearer ${this.settings.apiKey}`;
      let ws: WebSocket;
      try {
        ws = new WebSocket(url, { headers });
      } catch {
        resolve(false);
        return;
      }
      this.ws = ws;
      const timer = setTimeout(() => {
        if (!settled) {
          try {
            ws.terminate();
          } catch {
            // ignore
          }
          finish(false);
        }
      }, 2500);
      ws.on("open", () => {
        try {
          ws.send(
            JSON.stringify(
              buildTranscriptionSessionUpdate({
                transcriptionModel: this.settings.model,
                ...(this.settings.language ? { language: this.settings.language } : {}),
              }),
            ),
          );
        } catch (error) {
          this.fail(error instanceof Error ? error : new Error(String(error)));
          finish(false);
          return;
        }
        (this as { ready: boolean }).ready = true;
        finish(true);
      });
      ws.on("message", (raw) => this.onMessage(raw.toString()));
      ws.on("error", (error) => {
        this.fail(error instanceof Error ? error : new Error("STT websocket error"));
        finish(false);
      });
      ws.on("close", () => {
        (this as { ready: boolean }).ready = false;
        this.fail(new Error("STT websocket closed"));
        finish(false);
      });
    });
  }

  private fail(error: Error): void {
    if (this.closed) return;
    for (const listener of this.errorListeners.splice(0)) listener(error);
    this.callbacks.onError(error);
  }

  private onMessage(raw: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    const event = mapRealtimeServerEvent(parsed);
    if (!event) return;
    if (event.type === "transcript_delta" && event.role === "user") {
      this.partial += event.delta;
      this.callbacks.onPartial(this.partial);
    } else if (event.type === "transcript_final" && event.role === "user") {
      this.partial = "";
      const listeners = this.finalListeners.splice(0);
      for (const listener of listeners) listener(event.text);
    } else if (event.type === "error") {
      this.fail(new Error(event.message));
    }
  }

  resetPartial(): void {
    this.partial = "";
  }

  append(pcm: Uint8Array): void {
    if (!this.ready || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    try {
      this.ws.send(JSON.stringify(buildInputAudioAppend(pcm)));
    } catch {
      // 连接中断时由批量回退兜底
    }
  }

  async finalize(timeoutMs = 6000): Promise<string> {
    if (!this.ready || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error("STT stream not available");
    }
    return await new Promise<string>((resolve, reject) => {
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        reject(new Error("STT final timeout"));
      }, timeoutMs);
      const listener = (text: string): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(text);
      };
      const onError = (error: Error): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        reject(error);
      };
      this.finalListeners.push(listener);
      this.errorListeners.push(onError);
      try {
        this.ws!.send(JSON.stringify({ type: "input_audio_buffer.commit" }));
      } catch (error) {
        if (!done) {
          done = true;
          clearTimeout(timer);
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      }
    });
  }

  close(): void {
    this.closed = true;
    (this as { ready: boolean }).ready = false;
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
    this.ws = null;
    this.finalListeners.splice(0);
    this.errorListeners.splice(0);
  }
}

interface TtsEntry {
  id: string;
  text: string;
  chunks: AudioChunk[];
  sent: number;
  done: boolean;
  error?: unknown;
  errorReported?: boolean;
}

/** 有序 TTS 流水线：最多 2 句并发合成，头部句子边生成边下发，绝不等整轮结束。 */
class TtsQueue {
  private entries: TtsEntry[] = [];
  private next = 0;
  private running = 0;
  private head = 0;
  private endCalled = false;
  private aborted = false;
  private abortController = new AbortController();
  private waiters = new Set<() => void>();
  private drainResolvers: Array<() => void> = [];
  private seq = 0;

  private readonly options: {
    epoch: number;
    settings: VoiceSettings;
    outputSampleRate: number;
    sendAudio(id: string, epoch: number, chunk: AudioChunk, sampleRate: number): void;
    onError(error: unknown): void;
  };

  constructor(options: {
    epoch: number;
    settings: VoiceSettings;
    outputSampleRate: number;
    sendAudio(id: string, epoch: number, chunk: AudioChunk, sampleRate: number): void;
    onError(error: unknown): void;
  }) {
    this.options = options;
  }

  push(text: string): void {
    if (this.aborted) return;
    const speakable = speakableText(text);
    if (!speakable) return;
    const entry: TtsEntry = {
      id: `seg-${this.options.epoch}-${this.seq++}`,
      text: speakable,
      chunks: [],
      sent: 0,
      done: false,
    };
    this.entries.push(entry);
    this.startWorkers();
    this.notify();
  }

  end(): void {
    this.endCalled = true;
    this.notify();
    this.maybeResolveDrain();
  }

  abort(): void {
    if (this.aborted) return;
    this.aborted = true;
    this.abortController.abort();
    for (const entry of this.entries) entry.done = true;
    this.notify();
    this.maybeResolveDrain();
  }

  drained(): Promise<void> {
    if (this.aborted || (this.endCalled && this.head >= this.entries.length)) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.drainResolvers.push(resolve);
      this.maybeResolveDrain();
    });
  }

  private notify(): void {
    const list = [...this.waiters];
    this.waiters.clear();
    for (const resolve of list) resolve();
  }

  private wait(): Promise<void> {
    return new Promise((resolve) => {
      this.waiters.add(resolve);
    });
  }

  private maybeResolveDrain(): void {
    if (!this.endCalled && !this.aborted) return;
    if (!this.aborted && this.head < this.entries.length) return;
    const list = this.drainResolvers.splice(0);
    for (const resolve of list) resolve();
  }

  private startWorkers(): void {
    while (!this.aborted && this.running < 2 && this.next < this.entries.length) {
      const entry = this.entries[this.next++];
      if (!entry) break;
      this.running += 1;
      void this.work(entry).finally(() => {
        this.running -= 1;
        entry.done = true;
        this.notify();
        this.startWorkers();
        this.maybeResolveDrain();
      });
    }
    if (!this.pumpStarted) {
      this.pumpStarted = true;
      void this.pump();
    }
  }
  private pumpStarted = false;

  private async work(entry: TtsEntry): Promise<void> {
    const tts = this.options.settings.tts;
    try {
      for await (const chunk of synthesizeStream(
        {
          baseUrl: tts.baseUrl,
          apiKey: tts.apiKey,
          model: tts.model,
          input: entry.text,
          voice: tts.voice,
          format: tts.format,
          speed: tts.speed,
          sampleRate: tts.sampleRate ?? this.options.outputSampleRate,
          path: tts.path,
          stream: tts.stream,
        },
        this.abortController.signal,
      )) {
        if (this.aborted) break;
        entry.chunks.push(chunk);
        this.notify();
      }
    } catch (error) {
      if (!this.aborted) {
        entry.error = error;
        this.notify();
      }
    }
  }

  private async pump(): Promise<void> {
    while (true) {
      if (this.aborted) break;
      if (this.head >= this.entries.length) {
        if (this.endCalled) break;
        await this.wait();
        continue;
      }
      const entry = this.entries[this.head]!;
      while (entry.sent < entry.chunks.length && !this.aborted) {
        const chunk = entry.chunks[entry.sent++]!;
        this.options.sendAudio(
          entry.id,
          this.options.epoch,
          chunk,
          chunk.sampleRate ?? this.options.outputSampleRate,
        );
      }
      if (this.aborted) break;
      if (entry.done && entry.sent >= entry.chunks.length) {
        if (entry.error && !entry.errorReported) {
          entry.errorReported = true;
          this.options.onError(entry.error);
        }
        this.head += 1;
        this.maybeResolveDrain();
        continue;
      }
      await this.wait();
    }
    this.maybeResolveDrain();
  }
}

export class CascadeEngine implements VoiceEngine {
  readonly engine = "cascade" as const;
  readonly inputSampleRate = CASCADE_INPUT_RATE;
  readonly outputSampleRate: number;

  private closed = false;
  private muted = false;
  private epoch = 0;
  private state: VoiceStateName = "connecting";
  private pcmChunks: Uint8Array[] = [];
  private pcmBytes = 0;
  private streamingUtterance = false;
  private onsetTailBytes = 0;
  private transcribing = false;
  private pendingUtterance: {
    pcm: Uint8Array;
    sttSent: boolean;
    epochAt: number;
  } | null = null;
  private sttSession: StreamingSttSession | null = null;
  private sttUtteranceSent = false;
  private sttPartialSent = "";
  private assistantText = "";

  private currentTurnId: string | null = null;
  private currentTurnEpoch = -1;
  private unsubscribeTurn: (() => void) | null = null;
  private bufferingTurnEvents: ServerEvent[] | null = null;
  private splitter: StreamingSentenceSplitter | null = null;
  private ttsQueue: TtsQueue | null = null;

  private readonly options: {
    manager: BotManager;
    botId: string;
    callId: string;
    settings: VoiceSettings;
    profile: VoiceBotProfile;
    deps: EngineDeps;
  };

  constructor(options: {
    manager: BotManager;
    botId: string;
    callId: string;
    settings: VoiceSettings;
    profile: VoiceBotProfile;
    deps: EngineDeps;
  }) {
    this.options = options;
    const tts = options.settings.tts;
    this.outputSampleRate = tts.format === "pcm" ? (tts.sampleRate ?? 24000) : 24000;
    this.onsetTailBytes = Math.round((CASCADE_INPUT_RATE * 2 * ONSET_TAIL_MS) / 1000);
  }

  private get settings(): VoiceSettings {
    return this.options.settings;
  }

  private setState(state: VoiceStateName, detail?: string): void {
    this.state = state;
    this.options.deps.emitState(state, detail);
  }

  async start(): Promise<void> {
    const stt = this.settings.stt;
    if (stt.mode === "realtime" && (stt.wsUrl || stt.baseUrl)) {
      const session = new StreamingSttSession(stt, {
        onPartial: (text) => {
          if (this.closed) return;
          let delta = "";
          if (text.startsWith(this.sttPartialSent)) {
            delta = text.slice(this.sttPartialSent.length);
          } else {
            delta = text.slice(-400);
          }
          this.sttPartialSent = text;
          if (!delta) return;
          this.options.deps.sink.sendJson({
            type: "transcript",
            role: "user",
            delta,
          });
        },
        onError: () => undefined,
      });
      const ok = await session.connect().catch(() => false);
      if (ok) this.sttSession = session;
      else session.close();
    }
  }

  handleAudio(pcm: Uint8Array): void {
    if (this.closed || this.muted || pcm.length === 0) return;
    this.pcmChunks.push(pcm);
    this.pcmBytes += pcm.length;
    while (this.pcmBytes > MAX_UTTERANCE_BYTES && this.pcmChunks.length > 1) {
      const dropped = this.pcmChunks.shift()!;
      this.pcmBytes -= dropped.length;
    }
    if (this.streamingUtterance && this.sttSession?.ready) {
      this.sttSession.append(pcm);
      this.sttUtteranceSent = true;
    }
  }

  private trimForOnset(): void {
    // 只保留开口瞬间的少量尾音（本地 VAD 达到最短语音时长后才上报 barge_in）
    let keep = 0;
    const kept: Uint8Array[] = [];
    for (let i = this.pcmChunks.length - 1; i >= 0; i -= 1) {
      const chunk = this.pcmChunks[i]!;
      if (keep + chunk.length <= this.onsetTailBytes) {
        kept.unshift(chunk);
        keep += chunk.length;
      } else {
        const remaining = this.onsetTailBytes - keep;
        if (remaining > 0) {
          kept.unshift(chunk.subarray(chunk.length - remaining));
          keep += remaining;
        }
        break;
      }
    }
    this.pcmChunks = kept;
    this.pcmBytes = keep;
  }

  private resetUtterance(): void {
    this.pcmChunks = [];
    this.pcmBytes = 0;
  }

  private hasActiveSpeech(): boolean {
    return (
      Boolean(this.currentTurnId) ||
      Boolean(this.ttsQueue) ||
      this.state === "thinking" ||
      this.state === "speaking" ||
      this.state === "recognizing"
    );
  }

  private abortSpeech(): void {
    this.ttsQueue?.abort();
    this.ttsQueue = null;
    this.assistantText = "";
    this.splitter = null;
    this.bufferingTurnEvents = null;
    this.pendingUtterance = null;
    this.unsubscribeTurn?.();
    this.unsubscribeTurn = null;
  }

  /** 打断当前播报/生成：递增 epoch 丢弃迟到音频与转写，并干净中断当前回合。 */
  private cancelActiveOutput(): boolean {
    if (!this.hasActiveSpeech()) return false;
    this.epoch += 1;
    const previousTurn = this.currentTurnId;
    this.currentTurnId = null;
    this.currentTurnEpoch = -1;
    this.abortSpeech();
    if (previousTurn) {
      void this.options.manager
        .interruptTurn(this.options.botId, previousTurn)
        .catch(() => undefined);
    }
    this.options.deps.sink.sendJson({ type: "speech_end", epoch: this.epoch });
    return true;
  }

  handleBargeIn(_playedMs?: number): void {
    if (this.closed) return;
    if (this.cancelActiveOutput()) {
      this.setState("interrupted");
    }
    this.streamingUtterance = true;
    this.sttUtteranceSent = false;
    this.sttPartialSent = "";
    this.sttSession?.resetPartial();
    this.trimForOnset();
    // 把开口瞬间的尾音也补发给流式 STT，避免丢失第一个词
    if (this.sttSession?.ready && this.pcmBytes > 0) {
      this.sttSession.append(concatPcm(this.pcmChunks));
      this.sttUtteranceSent = true;
    }
    this.setState("listening");
  }

  handleInterrupt(): void {
    if (this.closed) return;
    if (this.cancelActiveOutput()) {
      this.setState("interrupted");
    }
    this.setState("listening");
  }

  handleUtteranceEnd(): void {
    if (this.closed) return;
    this.streamingUtterance = false;
    const pcm = concatPcm(this.pcmChunks);
    this.resetUtterance();
    const epochAt = this.epoch;
    const sttSent = this.sttUtteranceSent;
    this.sttUtteranceSent = false;
    if (pcm.length === 0 && !sttSent) {
      this.setState("listening");
      return;
    }
    if (this.transcribing) {
      // 上一段识别尚未完成：保留本段，结束后按序处理（epoch 过期会被丢弃）
      this.pendingUtterance = { pcm, sttSent, epochAt };
      return;
    }
    void this.transcribeLoop({ pcm, sttSent, epochAt }).catch(() => undefined);
  }

  private async transcribeLoop(job: {
    pcm: Uint8Array;
    sttSent: boolean;
    epochAt: number;
  }): Promise<void> {
    this.transcribing = true;
    try {
      let current: typeof job | null = job;
      while (current) {
        await this.processUtterance(current.pcm, current.sttSent, current.epochAt);
        current = this.pendingUtterance;
        this.pendingUtterance = null;
      }
    } finally {
      this.transcribing = false;
    }
  }

  private async processUtterance(
    pcm: Uint8Array,
    sttSent: boolean,
    epochAt: number,
  ): Promise<void> {
    if (this.closed || epochAt !== this.epoch) return;
    this.setState("recognizing");
    let text = "";
    let sttError: unknown = null;
    if (sttSent && this.sttSession?.ready) {
      try {
        text = await this.sttSession.finalize();
      } catch (error) {
        sttError = error;
      }
    }
    if (!text.trim() && pcm.length > 0 && (!sttSent || sttError)) {
      const stt = this.settings.stt;
      try {
        const wav = pcmToWav(pcm, this.inputSampleRate);
        text = await transcribeAudio({
          baseUrl: stt.baseUrl,
          apiKey: stt.apiKey,
          model: stt.model,
          audio: wav,
          filename: "utterance.wav",
          mime: "audio/wav",
          ...(stt.language ? { language: stt.language } : {}),
          ...(stt.path ? { path: stt.path } : {}),
        });
      } catch (error) {
        if (this.closed) return;
        const message =
          error instanceof VoiceHttpError
            ? `语音识别失败：${error.message}`
            : error instanceof Error
              ? error.message
              : String(error);
        this.options.deps.emitError("STT_ERROR", message, true);
        this.setState("listening");
        return;
      }
    }
    if (this.closed || epochAt !== this.epoch) return;
    const finalText = text.trim();
    if (!finalText) {
      this.setState("listening");
      return;
    }
    this.sttPartialSent = "";
    this.options.deps.sink.sendJson({
      type: "transcript",
      role: "user",
      final: finalText,
    });
    await this.startVoiceTurn(finalText, epochAt);
  }

  private async startVoiceTurn(text: string, epochAt: number): Promise<void> {
    this.setState("thinking");
    this.bufferingTurnEvents = [];
    let turnId: string | null = null;
    try {
      this.unsubscribeTurn = await this.options.manager.subscribe(
        this.options.botId,
        undefined,
        (event) => {
          if (this.bufferingTurnEvents) {
            this.bufferingTurnEvents.push(event);
            return;
          }
          if (!turnId) return;
          this.onServerEvent(event, epochAt, turnId);
        },
      );
      let started: Awaited<ReturnType<BotManager["startTurn"]>> | null = null;
      let lastError: unknown = null;
      for (let attempt = 0; attempt < 25; attempt += 1) {
        if (this.closed || epochAt !== this.epoch) break;
        try {
          started = await this.options.manager.startTurn(
            this.options.botId,
            text,
            "voice-" + randomUUID(),
            { channel: "voice", voiceCallId: this.options.callId },
          );
          break;
        } catch (error) {
          lastError = error;
          const status = (error as { status?: number })?.status;
          if (status === 409) {
            await new Promise((resolve) => setTimeout(resolve, 120));
            continue;
          }
          break;
        }
      }
      if (!started) {
        this.unsubscribeTurn?.();
        this.unsubscribeTurn = null;
        this.bufferingTurnEvents = null;
        if (this.closed || epochAt !== this.epoch) return;
        const message =
          lastError instanceof Error ? lastError.message : "无法启动对话回合";
        this.options.deps.emitError("TURN_START_FAILED", message, true);
        this.setState("listening");
        return;
      }
      if (this.closed || epochAt !== this.epoch) {
        // 启动期间用户打断：立刻干净取消刚启动的回合
        void this.options.manager
          .interruptTurn(this.options.botId, started.turnId)
          .catch(() => undefined);
        this.unsubscribeTurn?.();
        this.unsubscribeTurn = null;
        this.bufferingTurnEvents = null;
        return;
      }
      turnId = started.turnId;
      this.currentTurnId = turnId;
      this.currentTurnEpoch = epochAt;
      this.assistantText = "";
      this.splitter = new StreamingSentenceSplitter();
      this.ttsQueue = new TtsQueue({
        epoch: epochAt,
        settings: this.settings,
        outputSampleRate: this.outputSampleRate,
        sendAudio: (id, epoch, chunk, sampleRate) => {
          if (this.closed || epoch !== this.epoch) return;
          const mime = chunk.mime;
          if (chunk.data.length > 0) {
            if (this.state !== "speaking") this.setState("speaking");
            this.options.deps.sink.sendJson({
              type: "audio",
              id,
              epoch,
              mime,
              sampleRate,
              final: false,
            });
            this.options.deps.sink.sendAudio(chunk.data);
          }
          if (chunk.final) {
            this.options.deps.sink.sendJson({
              type: "audio",
              id,
              epoch,
              mime,
              sampleRate,
              final: true,
            });
          }
        },
        onError: (error) => {
          if (this.closed || epochAt !== this.epoch) return;
          const message =
            error instanceof VoiceHttpError
              ? error.message
              : error instanceof Error
                ? error.message
                : String(error);
          this.options.deps.emitError("TTS_ERROR", `语音合成失败：${message}`, true);
        },
      });
      const buffered = this.bufferingTurnEvents ?? [];
      this.bufferingTurnEvents = null;
      for (const event of buffered) this.onServerEvent(event, epochAt, turnId);
    } catch (error) {
      this.unsubscribeTurn?.();
      this.unsubscribeTurn = null;
      this.bufferingTurnEvents = null;
      if (this.closed || epochAt !== this.epoch) return;
      this.options.deps.emitError(
        "TURN_START_FAILED",
        error instanceof Error ? error.message : String(error),
        true,
      );
      this.setState("listening");
    }
  }

  private onServerEvent(event: ServerEvent, epochAt: number, turnId: string): void {
    if (this.closed || epochAt !== this.epoch) return;
    if (event.type === "run" && event.turnId === turnId) {
      const run = event.event;
      if (run.type === "text") {
        if (!run.delta) return;
        this.assistantText += run.delta;
        this.options.deps.sink.sendJson({
          type: "transcript",
          role: "assistant",
          delta: run.delta,
          turnId,
        });
        const pieces = this.splitter?.push(run.delta) ?? [];
        for (const piece of pieces) this.ttsQueue?.push(piece);
      } else if (run.type === "tool_call") {
        this.options.deps.sink.sendJson({
          type: "tool",
          name: run.call.name,
          status: "running",
          detail: run.call.arguments.slice(0, 160),
        });
      } else if (run.type === "tool_result") {
        this.options.deps.sink.sendJson({
          type: "tool",
          name: run.call.name,
          status: run.result.ok ? "done" : "error",
        });
      }
      return;
    }
    if (event.type === "turn.end" && event.turnId === turnId) {
      const status = event.status;
      const errorCode = event.errorCode;
      void this.finishTurn(epochAt, turnId, status, errorCode);
    }
  }

  private async finishTurn(
    epochAt: number,
    turnId: string,
    status: string,
    errorCode?: string,
  ): Promise<void> {
    if (this.closed || epochAt !== this.epoch) return;
    const pieces = this.splitter?.flush() ?? [];
    for (const piece of pieces) this.ttsQueue?.push(piece);
    const queue = this.ttsQueue;
    queue?.end();
    if (queue) await queue.drained();
    if (this.closed || epochAt !== this.epoch) return;
    this.unsubscribeTurn?.();
    this.unsubscribeTurn = null;
    this.ttsQueue = null;
    this.splitter = null;
    if (this.currentTurnId === turnId) this.currentTurnId = null;
    this.currentTurnEpoch = -1;
    const finalText = this.assistantText;
    this.assistantText = "";
    if (finalText.trim()) {
      this.options.deps.sink.sendJson({
        type: "transcript",
        role: "assistant",
        final: finalText,
        turnId,
        ...(status === "interrupted" || status === "aborted" ? { interrupted: true } : {}),
      });
    }
    this.options.deps.sink.sendJson({ type: "speech_end", epoch: this.epoch });
    if (status === "failed") {
      this.options.deps.emitError(
        "TURN_FAILED",
        `本轮执行失败${errorCode ? `（${errorCode}）` : ""}`,
        true,
      );
    }
    this.setState("listening");
  }

  handleMute(muted: boolean): void {
    this.muted = muted;
  }

  close(_reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.epoch += 1;
    const previousTurn = this.currentTurnId;
    this.currentTurnId = null;
    this.abortSpeech();
    this.sttSession?.close();
    this.sttSession = null;
    if (previousTurn) {
      void this.options.manager
        .interruptTurn(this.options.botId, previousTurn)
        .catch(() => undefined);
    }
  }
}

type VoiceStateName =
  | "connecting"
  | "listening"
  | "recognizing"
  | "thinking"
  | "speaking"
  | "interrupted"
  | "ended"
  | "error";

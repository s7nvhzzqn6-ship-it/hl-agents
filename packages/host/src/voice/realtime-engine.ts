import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import {
  buildFunctionCallOutput,
  buildInputAudioAppend,
  buildRealtimeSessionUpdate,
  buildResponseCreate,
  encodeAudioBase64,
  mapRealtimeServerEvent,
  RealtimeBargeInController,
  realtimeWsUrl,
} from "@hl/ai";
import type { VoiceSettings } from "@hl/contracts";
import type { BotManager } from "../manager.ts";
import { runDelegation } from "./delegation.ts";
import type { EngineDeps, VoiceBotProfile, VoiceEngine } from "./types.ts";

const DELEGATE_TOOL = "delegate_to_bot";
const MAX_INSTRUCTIONS_CHARS = 6000;
const MAX_DELEGATE_PROGRESS_CHARS = 600;

function buildInstructions(profile: VoiceBotProfile): string {
  const parts: string[] = [];
  parts.push(
    `你正在与用户进行实时语音通话，你的名字是 ${profile.name}。用自然、简短、口语化的方式回答，默认使用用户的语言；一次只说一个重点，不复述问题、不列长清单，不朗读 Markdown 标记或列表符号。`,
  );
  if (profile.soul.trim()) {
    parts.push(`【人格设定】\n${profile.soul.trim()}`);
  }
  if (profile.history.length > 0) {
    const lines = profile.history
      .slice(-8)
      .map((item) => `${item.role === "user" ? "用户" : "助手"}：${item.content.replace(/\s+/g, " ").slice(0, 240)}`);
    parts.push(`【近期对话】\n${lines.join("\n")}`);
  }
  parts.push(
    `用户需要查看/操作工作区、文件、代码、运行命令或多步任务时，调用 ${DELEGATE_TOOL} 交给后台 Agent，用一句话告诉用户正在处理，结果返回后再播报；日常寒暄和简单问题直接回答。`,
  );
  const text = parts.join("\n\n");
  return text.length > MAX_INSTRUCTIONS_CHARS ? text.slice(0, MAX_INSTRUCTIONS_CHARS) : text;
}

interface ExchangeState {
  startedAt: number;
  userText: string;
  assistantDelta: string;
  assistantText?: string;
  interrupted: boolean;
  recorded: boolean;
}

export class RealtimeEngine implements VoiceEngine {
  readonly engine = "realtime" as const;
  readonly inputSampleRate: number;
  readonly outputSampleRate: number;

  private ws: WebSocket | null = null;
  private closed = false;
  private muted = false;
  private epoch = 0;
  private readonly controller = new RealtimeBargeInController();
  private readonly exchanges = new Map<string, ExchangeState>();
  private currentResponseId: string | null = null;
  private playedMsEstimate = 0;
  private announcedItems = new Set<string>();
  private lastAssistantTranscript = "";
  private lastUserTranscript = "";
  private lastUserDone = false;

  private delegation: { controller: AbortController; callId: string } | null = null;
  private closing = false;
  private readonly settings: VoiceSettings;
  private readonly realtime: VoiceSettings["realtime"];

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
    this.settings = options.settings;
    this.realtime = options.settings.realtime;
    this.inputSampleRate = options.settings.realtime.inputSampleRate || 24000;
    this.outputSampleRate = options.settings.realtime.outputSampleRate || 24000;
  }

  async start(): Promise<void> {
    const rt = this.realtime;
    const url = realtimeWsUrl({
      baseUrl: rt.baseUrl,
      wsUrl: rt.wsPath && /^wss?:\/\//i.test(rt.wsPath) ? rt.wsPath : undefined,
      path: rt.wsPath && !/^wss?:\/\//i.test(rt.wsPath) ? rt.wsPath : undefined,
      model: rt.model,
    });
    const headers: Record<string, string> = {};
    if (rt.apiKey?.trim()) headers.authorization = `Bearer ${rt.apiKey.trim()}`;
    const ws = new WebSocket(url, { headers });
    this.ws = ws;
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (error?: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve();
      };
      const timer = setTimeout(() => {
        try {
          ws.terminate();
        } catch {
          // ignore
        }
        finish(new Error("实时语音服务连接超时"));
      }, 12000);
      ws.on("open", () => {
        if (this.closed) {
          finish(new Error("call closed"));
          return;
        }
        try {
          ws.send(
            JSON.stringify(
              buildRealtimeSessionUpdate({
                instructions: buildInstructions(this.options.profile),
                voice: rt.voice,
                model: rt.model,
                inputSampleRate: this.inputSampleRate,
                outputSampleRate: this.outputSampleRate,
                turnDetection: rt.turnDetection,
                silenceDurationMs: rt.silenceDurationMs,
                transcriptionModel: this.settings.stt.model || "whisper-1",
                language: this.settings.language || undefined,
                ...(rt.delegateEnabled
                  ? {
                      tools: [
                        {
                          name: DELEGATE_TOOL,
                          description:
                            "把需要访问工作区、文件、代码、命令或复杂多步处理的任务委托给后台 Agent，返回处理结果。",
                          parameters: {
                            type: "object",
                            properties: {
                              task: { type: "string", description: "完整的任务描述" },
                            },
                            required: ["task"],
                          },
                        },
                      ],
                    }
                  : {}),
              }),
            ),
          );
        } catch (error) {
          finish(error instanceof Error ? error : new Error(String(error)));
          return;
        }
        finish();
      });
      ws.on("message", (raw) => this.onMessage(raw.toString()));
      ws.on("error", (error) => {
        const err = error instanceof Error ? error : new Error("realtime websocket error");
        if (!settled) finish(err);
        else if (!this.closed && !this.closing) {
          this.options.deps.emitError("REALTIME_ERROR", err.message, true);
        }
      });
      ws.on("close", () => {
        this.ws = null;
        if (!settled) {
          finish(new Error("实时语音服务连接已关闭"));
          return;
        }
        if (this.closed || this.closing) return;
        this.closing = true;
        this.flushInterruptedExchanges();
        this.options.deps.emitError("REALTIME_CLOSED", "实时语音服务连接已断开", false);
        this.options.deps.onEnded("upstream_closed");
      });
    });
  }

  private sendUpstream(payload: Record<string, unknown>): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    try {
      this.ws.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  handleAudio(pcm: Uint8Array): void {
    if (this.closed || this.muted || pcm.length === 0) return;
    this.sendUpstream(buildInputAudioAppend(pcm));
  }

  handleBargeIn(playedMs?: number): void {
    if (this.closed) return;
    this.epoch += 1;
    const effectivePlayed = playedMs ?? this.playedMsEstimate;
    const events = this.controller.cancel(effectivePlayed);
    for (const event of events) this.sendUpstream(event);
    // 打断播报不取消后台委托任务（与 Qwen Live / GPT-Live 一致），挂断时才中止
    if (this.currentResponseId) {
      const exchange = this.exchanges.get(this.currentResponseId);
      if (exchange) exchange.interrupted = true;
    }
    this.options.deps.sink.sendJson({ type: "speech_end", epoch: this.epoch });
    if (events.length > 0 || this.currentResponseId) {
      this.options.deps.emitState("interrupted");
    }
    this.options.deps.emitState("listening");
  }

  handleInterrupt(): void {
    this.handleBargeIn(undefined);
  }

  handleUtteranceEnd(): void {
    // Realtime 引擎由上游 VAD 负责端点判定；客户端 utterance_end 仅作为保底信号忽略。
  }

  handleMute(muted: boolean): void {
    this.muted = muted;
  }

  private onMessage(raw: string): void {
    if (this.closed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    const event = mapRealtimeServerEvent(parsed);
    if (!event) return;
    switch (event.type) {
      case "speech_started": {
        // 上游 VAD 与本地 barge_in 共用幂等取消流程；若本地已取消则此调用为空操作
        const events = this.controller.onSpeechStarted(this.playedMsEstimate);
        if (events.length > 0) {
          this.epoch += 1;
          for (const item of events) this.sendUpstream(item);
          if (this.currentResponseId) {
            const exchange = this.exchanges.get(this.currentResponseId);
            if (exchange) exchange.interrupted = true;
          }
          this.options.deps.sink.sendJson({ type: "speech_end", epoch: this.epoch });
        }
        this.options.deps.emitState("listening");
        break;
      }
      case "speech_stopped":
        break;
      case "response_created": {
        const responseId = event.responseId ?? "resp-" + randomUUID();
        this.currentResponseId = responseId;
        this.playedMsEstimate = 0;
        this.lastAssistantTranscript = "";
        this.controller.noteResponseCreated(responseId);
        const userText = this.consumeUserText();
        this.exchanges.set(responseId, {
          startedAt: Date.now(),
          userText,
          assistantDelta: "",
          interrupted: false,
          recorded: false,
        });
        this.options.deps.emitState("thinking");
        break;
      }
      case "audio_delta": {
        const allowed = this.controller.noteAudioDelta(
          event.responseId,
          event.itemId,
          event.contentIndex,
        );
        if (!allowed) return;
        const itemKey = event.itemId ?? event.responseId ?? "realtime";
        if (!this.announcedItems.has(itemKey)) {
          this.announcedItems.add(itemKey);
          this.options.deps.sink.sendJson({
            type: "audio",
            id: itemKey,
            epoch: this.epoch,
            mime: "audio/pcm",
            sampleRate: this.outputSampleRate,
          });
        }
        this.playedMsEstimate += (event.audio.length / (2 * this.outputSampleRate)) * 1000;
        this.options.deps.sink.sendAudio(event.audio);
        this.options.deps.emitState("speaking");
        break;
      }
      case "transcript_delta": {
        if (event.role === "user") {
          this.lastUserTranscript += event.delta;
          this.options.deps.sink.sendJson({
            type: "transcript",
            role: "user",
            delta: event.delta,
          });
        } else {
          this.lastAssistantTranscript += event.delta;
          if (event.responseId) {
            const exchange = this.exchanges.get(event.responseId);
            if (exchange) exchange.assistantDelta += event.delta;
          }
          this.options.deps.sink.sendJson({
            type: "transcript",
            role: "assistant",
            delta: event.delta,
            ...(event.responseId ? { turnId: event.responseId } : {}),
          });
        }
        break;
      }
      case "transcript_final": {
        if (event.role === "user") {
          this.lastUserTranscript = event.text;
          this.lastUserDone = true;
          this.options.deps.sink.sendJson({
            type: "transcript",
            role: "user",
            final: event.text,
          });
        } else {
          this.lastAssistantTranscript = event.text;
          if (event.responseId) {
            const exchange = this.exchanges.get(event.responseId);
            if (exchange) {
              exchange.assistantDelta = event.text;
              exchange.assistantText = event.text;
            }
          }
          this.options.deps.sink.sendJson({
            type: "transcript",
            role: "assistant",
            final: event.text,
            ...(event.responseId ? { turnId: event.responseId } : {}),
          });
        }
        break;
      }
      case "response_done": {
        const responseId = event.responseId ?? this.currentResponseId;
        this.controller.noteResponseDone(responseId ?? undefined);
        if (responseId) {
          const exchange = this.exchanges.get(responseId);
          if (exchange) {
            if (event.status === "cancelled" || event.status === "failed") {
              exchange.interrupted = true;
            }
            const text = exchange.assistantText ?? exchange.assistantDelta;
            if (text) exchange.assistantText = text;
            void this.recordExchange(responseId);
          }
        }
        if (!event.responseId || this.currentResponseId === event.responseId) {
          this.currentResponseId = null;
          this.playedMsEstimate = 0;
        }
        this.finishAudioSegment();
        if (!this.closed && this.delegation) {
          this.options.deps.emitState("thinking");
        } else if (!this.closed) {
          this.options.deps.emitState("listening");
        }
        break;
      }
      case "tool_call": {
        void this.handleToolCall(event.callId, event.name, event.arguments);
        break;
      }
      case "error": {
        if (this.closed) return;
        this.options.deps.emitError("REALTIME_ERROR", event.message, true);
        break;
      }
      default:
        break;
    }
  }

  private consumeUserText(): string {
    const text = this.lastUserTranscript.trim();
    this.lastUserTranscript = "";
    this.lastUserDone = false;
    return text;
  }

  private finishAudioSegment(): void {
    if (this.announcedItems.size === 0) return;
    const itemKey = [...this.announcedItems].pop()!;
    this.announcedItems.clear();
    this.options.deps.sink.sendJson({
      type: "audio",
      id: itemKey,
      epoch: this.epoch,
      mime: "audio/pcm",
      sampleRate: this.outputSampleRate,
      final: true,
    });
    this.options.deps.sink.sendJson({ type: "speech_end", epoch: this.epoch });
  }

  private async recordExchange(responseId: string): Promise<void> {
    const exchange = this.exchanges.get(responseId);
    if (!exchange || exchange.recorded) return;
    exchange.recorded = true;
    const assistantText = (exchange.assistantText ?? exchange.assistantDelta).trim();
    const userText = exchange.userText.trim();
    if (!assistantText && !userText) {
      this.exchanges.delete(responseId);
      return;
    }
    const turnId = "turn-" + randomUUID();
    void this.options.manager
      .recordVoiceExchange({
        botId: this.options.botId,
        callId: this.options.callId,
        userText,
        assistantText,
        interrupted: exchange.interrupted,
        startedAt: exchange.startedAt,
        endedAt: Date.now(),
        turnId,
      })
      .then(() => {
        if (!this.closed) {
          this.options.deps.sink.sendJson({
            type: "transcript",
            role: "assistant",
            final: assistantText,
            turnId,
            ...(exchange.interrupted ? { interrupted: true } : {}),
          });
        }
        this.exchanges.delete(responseId);
      })
      .catch(() => {
        this.exchanges.delete(responseId);
      });
  }

  private flushInterruptedExchanges(): void {
    for (const [responseId, exchange] of this.exchanges) {
      if (!exchange.recorded && (exchange.assistantDelta.trim() || exchange.userText.trim())) {
        exchange.interrupted = exchange.interrupted || !exchange.assistantText;
        exchange.assistantText = exchange.assistantText ?? exchange.assistantDelta;
        void this.recordExchange(responseId);
      }
    }
  }

  private async handleToolCall(callId: string, name: string, args: string): Promise<void> {
    if (this.closed) return;
    let task = "";
    if (name === DELEGATE_TOOL) {
      try {
        const parsed = JSON.parse(args) as { task?: unknown };
        if (typeof parsed.task === "string") task = parsed.task.trim();
      } catch {
        // 非法参数按空处理
      }
    }
    if (!this.realtime.delegateEnabled) {
      this.replyTool(callId, "语音通话未启用后台任务委托，请直接回答用户。");
      return;
    }
    if (name !== DELEGATE_TOOL) {
      this.replyTool(callId, `未知工具：${name}`);
      return;
    }
    if (!task) {
      this.replyTool(callId, "缺少 task 参数，请提供要委托的具体任务。");
      return;
    }
    if (this.delegation) {
      this.replyTool(callId, "已有一个后台任务正在执行，请等待或让用户打断后再试。");
      return;
    }
    const controller = new AbortController();
    this.delegation = { controller, callId };
    this.options.deps.emitState("thinking");
    this.options.deps.sink.sendJson({
      type: "tool",
      name: DELEGATE_TOOL,
      status: "running",
      detail: task.slice(0, 200),
    });
    let lastProgressSent = 0;
    let lastProgressLength = 0;
    try {
      const result = await runDelegation(this.options.manager, this.options.botId, task, {
        callId: this.options.callId,
        signal: controller.signal,
        onProgress: (_delta, accumulated) => {
          if (this.closed) return;
          const now = Date.now();
          if (accumulated.length - lastProgressLength < 24 && now - lastProgressSent < 250) return;
          lastProgressSent = now;
          lastProgressLength = accumulated.length;
          const tail = accumulated
            .replace(/\s+/g, " ")
            .slice(-MAX_DELEGATE_PROGRESS_CHARS)
            .trim();
          this.options.deps.sink.sendJson({
            type: "tool",
            name: DELEGATE_TOOL,
            status: "running",
            detail: tail ? `处理中：${tail}` : "正在处理…",
          });
        },
        onTool: (toolName, status, detail) => {
          if (this.closed) return;
          this.options.deps.sink.sendJson({
            type: "tool",
            name: toolName,
            status,
            ...(detail ? { detail } : {}),
          });
        },
      });
      if (this.closed) return;
      this.options.deps.sink.sendJson({
        type: "tool",
        name: DELEGATE_TOOL,
        status: result.ok ? "done" : "error",
      });
      const output = result.ok
        ? result.text || "任务已完成，但没有返回文本结果。"
        : `任务未完成：${result.text || "已取消"}`;
      this.replyTool(callId, output);
    } catch (error) {
      if (this.closed) return;
      this.options.deps.sink.sendJson({
        type: "tool",
        name: DELEGATE_TOOL,
        status: "error",
      });
      this.replyTool(
        callId,
        `任务执行失败：${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      if (this.delegation?.callId === callId) this.delegation = null;
      if (!this.closed && this.currentResponseId === null) {
        this.options.deps.emitState("listening");
      }
    }
  }

  private replyTool(callId: string, output: string): void {
    if (this.closed) return;
    this.sendUpstream(buildFunctionCallOutput(callId, output.slice(0, 12000)));
    this.sendUpstream(buildResponseCreate());
  }

  close(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.closing = true;
    this.epoch += 1;
    this.delegation?.controller.abort();
    this.delegation = null;
    const activeId = this.currentResponseId;
    if (activeId) {
      const events = this.controller.cancel(this.playedMsEstimate);
      for (const item of events) this.sendUpstream(item);
      const exchange = this.exchanges.get(activeId);
      if (exchange) exchange.interrupted = true;
    }
    this.flushInterruptedExchanges();
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
    this.ws = null;
    this.options.deps.sink.sendJson({ type: "speech_end", epoch: this.epoch });
    void reason;
  }
}

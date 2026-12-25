import { randomUUID } from "node:crypto";
import { availableVoiceView } from "@hl/domain-bots";
import type {
  VoiceCallEngine,
  VoiceCallState,
  VoiceClientMessage,
  VoiceServerMessage,
} from "@hl/contracts";
import type { WebSocket } from "ws";
import type { BotManager } from "../manager.ts";
import { CascadeEngine } from "./cascade-engine.ts";
import { RealtimeEngine } from "./realtime-engine.ts";
import type { EngineDeps, VoiceEngine } from "./types.ts";

const MAX_INCOMING_AUDIO_FRAME = 512 * 1024;
const MAX_WS_BUFFERED = 4 * 1024 * 1024;
const START_TIMEOUT_MS = 20_000;

function safeParseMessage(raw: string): VoiceClientMessage | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (typeof record.type !== "string") return null;
  return record as unknown as VoiceClientMessage;
}

/**
 * 一次语音通话的会话状态机：鉴权与 Bot 归属由 call-ws 完成，
 * 这里负责握手、引擎生命周期、消息路由、状态下发与异常清理。
 */
export class VoiceCallSession {
  readonly callId = "call-" + randomUUID();
  private engine: VoiceEngine | null = null;
  private started = false;
  private closed = false;
  private state: VoiceCallState = "connecting";
  private readonly ws: WebSocket;
  private readonly manager: BotManager;
  private readonly botId: string;
  private readonly onReleased: (session: VoiceCallSession) => void;
  private startTimer: NodeJS.Timeout | null = null;

  constructor(
    ws: WebSocket,
    manager: BotManager,
    botId: string,
    onReleased: (session: VoiceCallSession) => void,
  ) {
    this.ws = ws;
    this.manager = manager;
    this.botId = botId;
    this.onReleased = onReleased;
    this.startTimer = setTimeout(() => {
      if (!this.started) {
        this.fail("START_TIMEOUT", "等待通话启动超时", false, "timeout");
      }
    }, START_TIMEOUT_MS);
    this.startTimer.unref?.();
  }

  attach(): void {
    this.ws.on("message", (data, isBinary) => {
      if (isBinary) {
        this.onBinary(data as Buffer);
      } else {
        this.onText(data.toString());
      }
    });
    this.ws.on("close", () => this.cleanup("socket_closed", false));
    this.ws.on("error", () => this.cleanup("socket_error", false));
  }

  private sendJson(message: VoiceServerMessage): void {
    if (this.closed || this.ws.readyState !== this.ws.OPEN) return;
    try {
      this.ws.send(JSON.stringify(message));
    } catch {
      // 连接正在关闭
    }
  }

  private sendAudio(data: Uint8Array): void {
    if (this.closed || this.ws.readyState !== this.ws.OPEN) return;
    if (this.ws.bufferedAmount > MAX_WS_BUFFERED) {
      // 客户端消费过慢：丢弃本块，避免延迟无限累积（控制消息仍照常下发）
      return;
    }
    try {
      this.ws.send(data, { binary: true });
    } catch {
      // 连接正在关闭
    }
  }

  private setState(state: VoiceCallState, detail?: string): void {
    if (this.closed) return;
    this.state = state;
    if (state === "ended") return;
    this.sendJson({ type: "state", state, ...(detail ? { detail } : {}) });
  }

  private emitError(code: string, message: string, recoverable = true): void {
    this.sendJson({ type: "error", code, message, recoverable });
  }

  private async start(engineOverride?: VoiceCallEngine): Promise<void> {
    if (this.started || this.closed) return;
    this.started = true;
    if (this.startTimer) {
      clearTimeout(this.startTimer);
      this.startTimer = null;
    }
    const settings = this.manager.voiceConfig();
    const view = availableVoiceView(settings);
    const engineName: VoiceCallEngine =
      engineOverride === "realtime" || engineOverride === "cascade"
        ? engineOverride
        : view.engine;
    if (engineName === "cascade" && !(view.stt.ready && view.tts.ready)) {
      this.fail(
        "VOICE_NOT_CONFIGURED",
        "级联语音引擎尚未配置完整：请在 设置 → 语音通话 中填写可用的 STT 与 TTS 服务",
        true,
        "not_configured",
      );
      return;
    }
    if (engineName === "realtime" && !view.realtime.ready) {
      this.fail(
        "VOICE_NOT_CONFIGURED",
        "原生实时语音引擎尚未配置完整：请在 设置 → 语音通话 中填写 Realtime 服务",
        true,
        "not_configured",
      );
      return;
    }
    let profile: Awaited<ReturnType<BotManager["voiceCallProfile"]>>;
    try {
      profile = await this.manager.voiceCallProfile(this.botId);
    } catch (error) {
      this.fail(
        "CALL_FAILED",
        error instanceof Error ? error.message : "无法读取 Bot 信息",
        true,
        "start_failed",
      );
      return;
    }
    if (this.closed) return;
    if (profile.busy) {
      this.fail("BOT_BUSY", "Bot 正在执行其他任务，请等待当前回复结束后再发起通话", true, "bot_busy");
      return;
    }
    const deps: EngineDeps = {
      sink: {
        sendJson: (message) => this.sendJson(message),
        sendAudio: (data) => this.sendAudio(data),
        close: () => this.closeWs(),
      },
      emitState: (state, detail) => this.setState(state, detail),
      emitError: (code, message, recoverable = true) => this.emitError(code, message, recoverable),
      onEnded: (reason) => this.onEngineEnded(reason),
    };
    const engine: VoiceEngine =
      engineName === "realtime"
        ? new RealtimeEngine({
            manager: this.manager,
            botId: this.botId,
            callId: this.callId,
            settings,
            profile,
            deps,
          })
        : new CascadeEngine({
            manager: this.manager,
            botId: this.botId,
            callId: this.callId,
            settings,
            profile,
            deps,
          });
    this.engine = engine;
    this.sendJson({
      type: "ready",
      callId: this.callId,
      engine: engineName,
      inputSampleRate: engine.inputSampleRate,
      outputSampleRate: engine.outputSampleRate,
      bot: { id: this.botId, name: profile.name },
    });
    try {
      await engine.start();
    } catch (error) {
      if (this.closed) return;
      const message = error instanceof Error ? error.message : String(error);
      this.fail("ENGINE_START_FAILED", `语音引擎启动失败：${message}`, true, "engine_error");
      return;
    }
    if (this.closed) return;
    this.setState("listening");
  }

  private onText(raw: string): void {
    const message = safeParseMessage(raw);
    if (!message) return;
    if (message.type === "start") {
      void this.start(message.engine);
      return;
    }
    if (this.closed) return;
    if (message.type === "end") {
      void this.cleanup("user_hangup", true);
      return;
    }
    if (!this.started || !this.engine) return;
    switch (message.type) {
      case "mute":
        this.engine.handleMute(Boolean(message.muted));
        if (message.muted) {
          this.setState("listening", "muted");
        }
        break;
      case "barge_in": {
        const playedMs =
          typeof message.playedMs === "number" && Number.isFinite(message.playedMs)
            ? Math.max(0, message.playedMs)
            : undefined;
        this.engine.handleBargeIn(playedMs);
        break;
      }
      case "utterance_end":
        this.engine.handleUtteranceEnd();
        break;
      case "interrupt":
        this.engine.handleInterrupt();
        break;
      default:
        break;
    }
  }

  private onBinary(data: Buffer): void {
    if (this.closed || !this.started || !this.engine) return;
    if (!data || data.length === 0 || data.length > MAX_INCOMING_AUDIO_FRAME) return;
    this.engine.handleAudio(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  }

  private onEngineEnded(reason: string): void {
    if (this.closed) return;
    this.sendJson({ type: "ended", reason });
    void this.cleanup(reason, false);
  }

  private fail(code: string, message: string, recoverable: boolean, reason: string): void {
    if (this.closed) return;
    this.emitError(code, message, recoverable);
    this.sendJson({ type: "ended", reason });
    void this.cleanup(reason, false);
  }

  private closeWs(): void {
    try {
      if (this.ws.readyState === this.ws.OPEN || this.ws.readyState === this.ws.CONNECTING) {
        this.ws.close(1000, "voice call ended");
      }
    } catch {
      // ignore
    }
  }

  private async cleanup(reason: string, notifyEnded: boolean): Promise<void> {
    if (this.closed) return;
    if (notifyEnded) this.sendJson({ type: "ended", reason });
    this.closed = true;
    if (this.startTimer) {
      clearTimeout(this.startTimer);
      this.startTimer = null;
    }
    const engine = this.engine;
    this.engine = null;
    try {
      await engine?.close(reason);
    } catch {
      // 清理失败不影响连接释放
    }
    this.onReleased(this);
    this.closeWs();
  }
}

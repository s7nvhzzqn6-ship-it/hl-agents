import { randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import {
  ILinkClient,
  SessionExpiredError,
  type Credentials,
  type QrResult,
  type QrStart,
  type WeixinMessage,
} from "@hl/wechat-ilink";
import type { ServerEvent, WechatStateStatus, WechatStatusView } from "@hl/contracts";
import type { BotManager } from "./manager.ts";
import { atomicWriteJson } from "./settings.ts";

const SETTINGS_FILE = "wechat/settings.json";
const STATE_FILE = "wechat/state.json";

export interface WechatSettings {
  schemaVersion: 1;
  enabled: boolean;
  /** 微信消息路由到哪个 Bot；空表示未配置，通道不启动 */
  botId: string;
  /** 是否在文本里给 Bot 附加图片/文件占位提示（默认 true） */
  attachments: boolean;
  /** 是否把一个 Turn 的回复按段落拆成多条微信消息（默认 true） */
  splitReplies: boolean;
}

const DEFAULT_SETTINGS: WechatSettings = {
  schemaVersion: 1,
  enabled: false,
  botId: "",
  attachments: true,
  splitReplies: true,
};

/** 一次回复最多拆成几条：iLink 对一个上下文窗口 24 小时最多回 10 条，留余量。 */
const MAX_REPLY_PIECES = 6;

/**
 * 把 Turn 的完整回复拆成多条微信消息：按空行分段，``` 代码块内不拆；
 * 段数超过上限时反复合并最短的相邻段，保证不超过 MAX_REPLY_PIECES。
 */
export function splitReplyIntoMessages(text: string, maxPieces = MAX_REPLY_PIECES): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  const limit = Math.max(1, maxPieces);
  const paragraphs: string[] = [];
  let buffer: string[] = [];
  let inFence = false;
  for (const line of trimmed.split("\n")) {
    if (/^\s*```/.test(line)) inFence = !inFence;
    if (!inFence && line.trim() === "" && buffer.length > 0) {
      paragraphs.push(buffer.join("\n").trim());
      buffer = [];
    } else {
      buffer.push(line);
    }
  }
  if (buffer.length > 0) paragraphs.push(buffer.join("\n").trim());
  while (paragraphs.length > limit) {
    let mergeAt = 0;
    let shortest = Infinity;
    for (let i = 0; i < paragraphs.length - 1; i += 1) {
      const combined = paragraphs[i].length + paragraphs[i + 1].length;
      if (combined < shortest) {
        shortest = combined;
        mergeAt = i;
      }
    }
    paragraphs.splice(mergeAt, 2, `${paragraphs[mergeAt]}\n\n${paragraphs[mergeAt + 1]}`);
  }
  return paragraphs;
}

interface PendingTurn {
  userId: string;
  contextToken: string;
  typingTicket?: string;
  text: string;
}

/** 网关依赖的 BotManager 能力，便于测试替身与避免紧耦合。 */
export interface WechatManager {
  startTurn(
    botId: string,
    input: string,
    clientTurnId: string,
    options?: { forceNew?: boolean; background?: boolean },
  ): Promise<unknown>;
  subscribe(
    botId: string,
    after: number | undefined,
    send: (event: ServerEvent) => void,
  ): Promise<() => void>;
}

/**
 * 微信 iLink 网关：把个人微信私聊消息转成 BotManager.startTurn，
 * 再把 Turn 的流式文本在结束时回投到原微信会话。
 *
 * 生命周期：由 startWebServer 构造；enable() 拉起长轮询与事件订阅；close() 收尾。
 */
export class WechatGateway {
  private readonly dataDir: string;
  private readonly manager: WechatManager;
  private readonly logger?: (event: Record<string, unknown>) => void;
  private readonly defaultBotId: string;
  private readonly client: ILinkClient;
  private settings: WechatSettings = { ...DEFAULT_SETTINGS };
  private unsubscribe: (() => void) | null = null;
  private pollPromise: Promise<void> | null = null;
  private pending = new Map<string, PendingTurn>();
  private lastError: string | undefined;
  private status: WechatStateStatus = "disabled";
  private started = false;

  constructor(options: {
    dataDir: string;
    manager: WechatManager;
    logger?: (event: Record<string, unknown>) => void;
    /** 未选择 Bot 时的默认目标（= 主 Bot） */
    defaultBotId?: string;
  }) {
    this.dataDir = options.dataDir;
    this.manager = options.manager;
    this.logger = options.logger;
    this.defaultBotId = options.defaultBotId ?? "main";
    this.client = new ILinkClient({
      statePath: path.join(this.dataDir, STATE_FILE),
      logger: (event) => this.log(event),
    });
  }

  private log(event: Record<string, unknown>): void {
    this.logger?.({ channel: "wechat", ...event });
  }

  /** 实际用于路由的 Bot：未选择时回退到主 Bot。避免 botId 空导致网关静默不启动。 */
  private effectiveBotId(): string {
    return this.settings.botId || this.defaultBotId;
  }

  async init(): Promise<void> {
    await mkdir(path.join(this.dataDir, "wechat"), { recursive: true });
    this.settings = await this.loadSettings();
    // 老配置/界面漏选导致的空 botId：补齐并落盘，界面与网关始终一致
    if (!this.settings.botId) {
      this.settings.botId = this.defaultBotId;
      await this.saveSettings();
    }
    this.status = this.settings.enabled ? "connecting" : "disabled";
  }

  private async loadSettings(): Promise<WechatSettings> {
    try {
      const text = await readFile(path.join(this.dataDir, SETTINGS_FILE), "utf8");
      const raw = JSON.parse(text) as Partial<WechatSettings>;
      return {
        schemaVersion: 1,
        enabled: raw.enabled === true,
        botId: typeof raw.botId === "string" ? raw.botId : "",
        attachments: raw.attachments !== false,
        splitReplies: raw.splitReplies !== false,
      };
    } catch {
      return { ...DEFAULT_SETTINGS };
    }
  }

  private async saveSettings(): Promise<void> {
    await atomicWriteJson(path.join(this.dataDir, SETTINGS_FILE), this.settings);
  }

  view(): WechatStatusView {
    const creds = this.client.getCredentials();
    const view: WechatStatusView = {
      enabled: this.settings.enabled,
      botId: this.effectiveBotId(),
      attachments: this.settings.attachments,
      splitReplies: this.settings.splitReplies,
      status: this.status,
      ...(creds ? { accountId: creds.accountId, userId: creds.userId } : {}),
      ...(this.lastError ? { lastError: this.lastError } : {}),
    };
    return view;
  }

  getCredentials(): Credentials | undefined {
    return this.client.getCredentials();
  }

  async startLogin(): Promise<{ qrcode: string; qrcodeImgContent: string }> {
    const result: QrStart = await this.client.startLogin();
    this.status = "connecting";
    return { qrcode: result.qrcode, qrcodeImgContent: result.qrcodeImgContent };
  }

  async pollLogin(qrcode: string): Promise<QrResult> {
    const result = await this.client.pollLogin(qrcode);
    if (result.status === "confirmed") {
      this.lastError = undefined;
      this.status = this.settings.enabled ? "connecting" : "unbound";
      // 重登场景：先清掉旧订阅/轮询状态（stop 幂等），再按当前配置拉起
      await this.stop();
      if (this.settings.enabled) await this.start();
    }
    return result;
  }

  async logout(): Promise<void> {
    await this.stop();
    await this.client.logout();
    this.status = this.settings.enabled ? "unbound" : "disabled";
    this.lastError = undefined;
  }

  /** 更新配置；enabled 且有绑定时自动拉起/停止。 */
  async configure(input: {
    enabled?: boolean;
    botId?: string;
    attachments?: boolean;
    splitReplies?: boolean;
  }): Promise<WechatStatusView> {
    const prevBotId = this.effectiveBotId();
    if (typeof input.enabled === "boolean") this.settings.enabled = input.enabled;
    if (typeof input.botId === "string") this.settings.botId = input.botId.trim();
    if (!this.settings.botId) this.settings.botId = this.defaultBotId;
    if (typeof input.attachments === "boolean") this.settings.attachments = input.attachments;
    if (typeof input.splitReplies === "boolean") this.settings.splitReplies = input.splitReplies;
    await this.saveSettings();

    const nextBotId = this.effectiveBotId();
    const canRun = this.settings.enabled && this.client.isLoggedIn();
    // 切换 Bot 时事件订阅必须跟着换，否则消息用新 Bot 处理、回复却挂在旧 Bot 的事件流上投不回来。
    const botChanged = this.started && nextBotId !== prevBotId;
    if (botChanged) await this.stop();
    if (canRun) {
      await this.start();
    } else {
      await this.stop();
      this.status = !this.client.isLoggedIn()
        ? this.settings.enabled
          ? "unbound"
          : "disabled"
        : "disabled";
    }
    return this.view();
  }

  /** host 启动时调用：若已启用且已绑定则恢复连接。 */
  async restore(): Promise<void> {
    if (this.started) return;
    await this.client.init();
    if (this.settings.enabled && this.client.isLoggedIn()) {
      await this.start();
    } else {
      this.status = !this.client.isLoggedIn()
        ? this.settings.enabled
          ? "unbound"
          : "disabled"
        : "disabled";
    }
  }

  private async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.status = "connecting";
    this.lastError = undefined;

    // 1) 订阅目标 Bot 的事件（只订阅一次，全程累积）
    const botId = this.effectiveBotId();
    this.unsubscribe = await this.manager.subscribe(botId, undefined, (event) =>
      this.onServerEvent(event),
    );

    // 2) 注册入站消息回调
    this.client.onMessage((msg) => {
      void this.onInbound(msg).catch(async (error) => {
        this.lastError = String(error instanceof Error ? error.message : error).slice(0, 200);
        this.log({ event: "inbound.error", error: this.lastError });
        // 入站处理失败也回投一条提示，避免用户以为消息丢了
        const userId = msg.from_user_id;
        const contextToken =
          msg.context_token ?? (userId ? this.client.contextTokenFor(userId) : undefined);
        if (userId && contextToken) {
          await this.client
            .sendText(userId, contextToken, "抱歉，刚没能处理这条消息，请稍后重试。")
            .catch(() => undefined);
        }
      });
    });

    // 3) 启动长轮询（不 await，后台运行）
    this.status = "connected";
    this.pollPromise = this.client.start().catch((error) => {
      if (error instanceof SessionExpiredError) {
        this.status = "expired";
        this.lastError = "登录已过期，请重新扫码";
      } else {
        this.status = "error";
        this.lastError = String(error instanceof Error ? error.message : error).slice(0, 200);
      }
      // 轮询退出后清掉运行标志与订阅，允许重新扫码后再 start()
      this.started = false;
      this.unsubscribe?.();
      this.unsubscribe = null;
      this.log({ event: "poll.failed", error: this.lastError, status: this.status });
    });
  }

  private async stop(): Promise<void> {
    this.unsubscribe?.();
    this.unsubscribe = null;
    await this.client.stop();
    if (this.pollPromise) {
      await this.pollPromise.catch(() => undefined);
      this.pollPromise = null;
    }
    this.started = false;
    this.pending.clear();
  }

  async close(): Promise<void> {
    await this.stop();
    this.status = this.settings.enabled ? "unbound" : "disabled";
  }

  private onServerEvent(event: ServerEvent): void {
    if (event.type === "run" && event.event.type === "text") {
      const pending = this.pending.get(event.turnId);
      if (pending) pending.text += event.event.delta;
      return;
    }
    if (event.type === "turn.end") {
      const pending = this.pending.get(event.turnId);
      if (!pending) return;
      this.pending.delete(event.turnId);
      void this.deliver(pending, event.status);
    }
  }

  private async deliver(pending: PendingTurn, status: string): Promise<void> {
    // 结束输入态
    if (pending.typingTicket) await this.client.sendTyping(pending.typingTicket, 2);
    let text = pending.text.trim();
    if (!text) {
      text = status === "failed" ? "抱歉，这次处理出错了，请稍后重试。" : "（本次没有生成回复）";
    }
    await this.sendReply(pending.userId, pending.contextToken, text, status, "reply.sent");
  }

  /** 分段发送一段文本到微信；deliver 与委托回填共用。 */
  private async sendReply(
    userId: string,
    contextToken: string,
    text: string,
    status: string,
    eventName: "reply.sent" | "backfill.sent",
  ): Promise<void> {
    const pieces = this.settings.splitReplies ? splitReplyIntoMessages(text) : [text];
    try {
      for (let index = 0; index < pieces.length; index += 1) {
        // 分片之间留一点间隔，降低微信端乱序/限流的概率
        if (index > 0) await new Promise((resolve) => setTimeout(resolve, 250));
        await this.client.sendText(userId, contextToken, pieces[index]);
      }
      this.log({ event: eventName, chars: text.length, pieces: pieces.length, status });
    } catch (error) {
      this.lastError = String(error instanceof Error ? error.message : error).slice(0, 200);
      this.log({ event: "reply.failed", error: this.lastError });
    }
  }

  /**
   * 由 BotManager 的委派回填钩子调用：把目标 Bot 的结果投给微信绑定用户。
   * 只处理路由到本网关 Bot 的回填；个人微信一对一，用绑定用户的 contextToken。
   */
  deliverBackfill(botId: string, text: string, status: string): void {
    if (!this.settings.enabled || botId !== this.effectiveBotId()) return;
    const creds = this.client.getCredentials();
    const userId = creds?.userId;
    const contextToken = userId ? this.client.contextTokenFor(userId) : undefined;
    if (!userId || !contextToken || !text.trim()) return;
    void this.sendReply(userId, contextToken, text.trim(), status, "backfill.sent");
  }

  private async onInbound(msg: WeixinMessage): Promise<void> {
    if (!this.settings.enabled) return;
    const userId = msg.from_user_id;
    const contextToken = msg.context_token ?? (userId ? this.client.contextTokenFor(userId) : undefined);
    if (!userId || !contextToken) {
      this.log({ event: "inbound.skipped", reason: "no user/context" });
      return;
    }

    const items = msg.item_list ?? [];
    const textParts: string[] = [];
    for (const item of items) {
      if (item.type === 1 && item.text_item?.text) {
        textParts.push(item.text_item.text);
      } else if (item.type === 3 && item.voice_item?.text) {
        textParts.push(item.voice_item.text);
      } else if (this.settings.attachments && item.type === 4 && item.file_item?.file_name) {
        textParts.push(
          `[用户发送了文件「${item.file_item.file_name}」，当前版本无法读取文件内容，请据此回复或请用户改用文字描述。]`,
        );
      } else if (this.settings.attachments && item.type === 2) {
        textParts.push("[用户发送了一张图片，当前版本无法识别图片内容，请据此回复或请用户改用文字描述。]");
      }
    }
    const text = textParts.join("\n").trim();
    if (!text) return;

    // 显示「正在输入」（失败不影响主流程）
    let typingTicket: string | undefined;
    try {
      typingTicket = (await this.client.getTypingTicket(contextToken)) ?? undefined;
      if (typingTicket) await this.client.sendTyping(typingTicket, 1);
    } catch {
      typingTicket = undefined;
    }

    const clientTurnId = "wx-" + String(msg.message_id ?? msg.client_id ?? randomUUID());
    // forceNew：每条微信消息都是独立任务，避免被插话进用户从网页/桌面发起的 Turn 而串台。
    const started = (await this.manager.startTurn(this.effectiveBotId(), text, clientTurnId, {
      forceNew: true,
    })) as { turnId?: string; reused?: boolean } | undefined;

    if (!started?.turnId) return;
    if (started.reused) return; // 重复消息，已有对应 Turn，不重复回投

    this.pending.set(started.turnId, { userId, contextToken, typingTicket, text: "" });
  }
}

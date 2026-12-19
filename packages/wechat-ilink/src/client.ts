import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  cipherSize,
  decodeAesKey,
  decryptAesEcb,
  encodeAesKey,
  encryptAesEcb,
  md5Hex,
  newAesKey,
  newClientId,
  newFileKey,
  randomWechatUin,
} from "./crypto.ts";
import {
  CHANNEL_VERSION,
  ILINK_BASE_URL,
  ILINK_CDN_URL,
  type Credentials,
  type GetConfigResp,
  type GetUploadUrlResp,
  type GetUpdatesResp,
  type ILinkClientOptions,
  type ILinkState,
  type MediaType,
  type QrResult,
  type QrStart,
  type SimpleResp,
  type UploadedMedia,
  type WeixinMessage,
} from "./types.ts";

const EMPTY_STATE = (): ILinkState => ({
  schemaVersion: 1,
  getUpdatesBuf: "",
  contextTokens: {},
  typingTickets: {},
});

/** 微信会话过期（ret/errcode = -14），需要重新扫码。 */
export class SessionExpiredError extends Error {
  constructor() {
    super("ILINK_SESSION_EXPIRED");
    this.name = "SessionExpiredError";
  }
}

function normalizeState(raw: unknown): ILinkState {
  const base = EMPTY_STATE();
  if (!raw || typeof raw !== "object") return base;
  const obj = raw as Record<string, unknown>;
  let credentials: Credentials | undefined;
  const c = obj.credentials as Record<string, unknown> | undefined;
  if (
    c &&
    typeof c.token === "string" &&
    typeof c.baseUrl === "string" &&
    typeof c.accountId === "string" &&
    typeof c.userId === "string"
  ) {
    credentials = {
      token: c.token,
      baseUrl: c.baseUrl,
      accountId: c.accountId,
      userId: c.userId,
      savedAt: typeof c.savedAt === "number" ? c.savedAt : 0,
    };
  }
  const tokens: Record<string, string> = {};
  for (const [key, value] of Object.entries(
    obj.contextTokens && typeof obj.contextTokens === "object" ? obj.contextTokens : {},
  )) {
    if (typeof value === "string") tokens[key] = value;
  }
  const tickets: Record<string, string> = {};
  for (const [key, value] of Object.entries(
    obj.typingTickets && typeof obj.typingTickets === "object" ? obj.typingTickets : {},
  )) {
    if (typeof value === "string") tickets[key] = value;
  }
  return {
    schemaVersion: 1,
    credentials,
    getUpdatesBuf: typeof obj.getUpdatesBuf === "string" ? obj.getUpdatesBuf : "",
    contextTokens: tokens,
    typingTickets: tickets,
  };
}

/**
 * 微信 iLink Bot API 客户端。零宿主依赖：只做协议、状态持久化与长轮询。
 *
 * 用法：
 *   const client = new ILinkClient({ statePath });
 *   await client.init();
 *   if (!client.isLoggedIn()) {
 *     const qr = await client.startLogin();
 *     // 展示 qr.qrcodeImgContent；循环 pollLogin(qr.qrcode) 直到 confirmed
 *   }
 *   client.onMessage((msg) => {...});
 *   await client.start();            // 开始长轮询
 *   await client.sendText(ctxToken, userId, "回复");
 *   await client.stop();
 */
export class ILinkClient {
  private readonly statePath: string;
  private readonly logger?: ILinkClientOptions["logger"];
  private readonly fetchImpl: typeof fetch;
  private readonly baseUrl: string;
  private readonly cdnUrl: string;
  private state: ILinkState = EMPTY_STATE();
  private onMessageCb: ((message: WeixinMessage) => void) | null = null;
  private running = false;
  private stopped = false;
  private abort: AbortController | null = null;
  /** 错误退避定时器；stop() 时清除以便关闭网关无需等待剩余退避时间。 */
  private delayTimer: ReturnType<typeof setTimeout> | null = null;
  private delayResolve: (() => void) | null = null;
  private seenMessages = new Set<string>();
  /** 串行化状态落盘：长轮询一批消息可能连改多次游标/令牌，避免并发写同一 tmp 文件。 */
  private saveChain: Promise<void> = Promise.resolve();

  constructor(options: ILinkClientOptions) {
    this.statePath = options.statePath;
    this.logger = options.logger;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.baseUrl = (options.baseUrl ?? ILINK_BASE_URL).replace(/\/$/, "");
    this.cdnUrl = (options.cdnUrl ?? ILINK_CDN_URL).replace(/\/$/, "");
  }

  async init(): Promise<void> {
    await mkdir(path.dirname(this.statePath), { recursive: true });
    try {
      const text = await readFile(this.statePath, "utf8");
      this.state = normalizeState(JSON.parse(text));
    } catch {
      this.state = EMPTY_STATE();
    }
  }

  isLoggedIn(): boolean {
    return Boolean(this.state.credentials?.token);
  }

  getCredentials(): Credentials | undefined {
    return this.state.credentials ? { ...this.state.credentials } : undefined;
  }

  /** 已绑定微信用户的 context_token（最近一次），主动推送时要显式带 userId。 */
  contextTokenFor(userId: string): string | undefined {
    return this.state.contextTokens[userId];
  }

  onMessage(cb: (message: WeixinMessage) => void): () => void {
    this.onMessageCb = cb;
    return () => {
      if (this.onMessageCb === cb) this.onMessageCb = null;
    };
  }

  private log(event: Record<string, unknown>): void {
    this.logger?.({ channel: "wechat-ilink", ...event });
  }

  private save(): Promise<void> {
    const current = this.saveChain.then(async () => {
      const tmp = this.statePath + ".tmp";
      await writeFile(tmp, JSON.stringify(this.state, null, 2), { mode: 0o600 });
      await rename(tmp, this.statePath);
    });
    // 链本身吞掉失败以便后续写入继续；本次调用仍拿到真实结果。
    this.saveChain = current.catch(() => undefined);
    return current;
  }

  // ---------- 登录 ----------

  async startLogin(): Promise<QrStart> {
    const res = await this.fetchImpl(`${this.baseUrl}/ilink/bot/get_bot_qrcode?bot_type=3`, {
      method: "GET",
    });
    if (!res.ok) throw new Error(`QR_START_HTTP_${res.status}`);
    const data = (await res.json()) as { qrcode?: string; qrcode_img_content?: string };
    if (!data.qrcode || !data.qrcode_img_content) throw new Error("QR_START_INVALID_RESPONSE");
    return { qrcode: data.qrcode, qrcodeImgContent: data.qrcode_img_content };
  }

  async pollLogin(qrcode: string, timeoutMs = 35_000): Promise<QrResult> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    try {
      const res = await this.fetchImpl(
        `${this.baseUrl}/ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`,
        {
          method: "GET",
          headers: { "iLink-App-ClientVersion": "1" },
          signal: controller.signal,
        },
      );
      if (!res.ok) throw new Error(`QR_STATUS_HTTP_${res.status}`);
      const data = (await res.json()) as Record<string, unknown>;
      const status = String(data.status ?? "wait") as QrResult["status"];
      if (status === "confirmed") {
        if (
          typeof data.bot_token !== "string" ||
          typeof data.ilink_bot_id !== "string" ||
          typeof data.ilink_user_id !== "string"
        ) {
          throw new Error("QR_STATUS_INVALID_CREDENTIALS");
        }
        const credentials: Credentials = {
          token: data.bot_token,
          baseUrl:
            typeof data.baseurl === "string" && data.baseurl
              ? data.baseurl.replace(/\/$/, "")
              : this.baseUrl,
          accountId: data.ilink_bot_id,
          userId: data.ilink_user_id,
          savedAt: Date.now(),
        };
        // 换账号即清空旧游标与上下文，防止串台
        this.state = { ...EMPTY_STATE(), credentials };
        await this.save();
        this.log({ event: "login.confirmed", accountId: credentials.accountId });
        return { status: "confirmed", credentials };
      }
      return { status: status === "scaned" || status === "expired" ? status : "wait" };
    } finally {
      clearTimeout(timer);
    }
  }

  async logout(): Promise<void> {
    await this.stop();
    this.state = EMPTY_STATE();
    await this.save();
    this.log({ event: "logout" });
  }

  /** 直接注入已保存的凭证（迁移 / 测试用）；会清空旧游标。 */
  async adoptCredentials(credentials: Credentials): Promise<void> {
    this.state = { ...EMPTY_STATE(), credentials };
    await this.save();
  }

  // ---------- 业务请求 ----------

  private businessHeaders(): Record<string, string> {
    const creds = this.state.credentials;
    if (!creds) throw new Error("ILINK_NOT_LOGGED_IN");
    return {
      "Content-Type": "application/json",
      AuthorizationType: "ilink_bot_token",
      Authorization: `Bearer ${creds.token}`,
      "X-WECHAT-UIN": randomWechatUin(),
    };
  }

  private baseInfo(): { base_info: { channel_version: string } } {
    return { base_info: { channel_version: CHANNEL_VERSION } };
  }

  private checkRet(data: SimpleResp): void {
    const code = data.ret ?? data.errcode ?? 0;
    if (code === -14) throw new SessionExpiredError();
    if (code !== 0) throw new Error(`ILINK_RET_${code}: ${data.errmsg ?? ""}`.trim());
  }

  private get apiBase(): string {
    return this.state.credentials?.baseUrl ?? this.baseUrl;
  }

  /** 单轮 getupdates：拉取、推进游标并分发消息。超时按空轮询处理，由 start 循环负责继续。 */
  async fetchUpdatesOnce(controller: AbortController): Promise<GetUpdatesResp | null> {
    const res = await this.fetchImpl(`${this.apiBase}/ilink/bot/getupdates`, {
      method: "POST",
      headers: this.businessHeaders(),
      body: JSON.stringify({ get_updates_buf: this.state.getUpdatesBuf, ...this.baseInfo() }),
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`GETUPDATES_HTTP_${res.status}`);
    const data = (await res.json()) as GetUpdatesResp;
    this.checkRet(data);
    if (typeof data.get_updates_buf === "string" && data.get_updates_buf) {
      const changed = data.get_updates_buf !== this.state.getUpdatesBuf;
      this.state.getUpdatesBuf = data.get_updates_buf;
      if (changed) await this.save();
    }
    for (const msg of data.msgs ?? []) this.dispatch(msg);
    return data;
  }

  /** 长轮询主循环。返回后可用 start() 重新拉起。 */
  async start(): Promise<void> {
    if (!this.isLoggedIn()) throw new Error("ILINK_NOT_LOGGED_IN");
    if (this.running) return;
    this.running = true;
    this.stopped = false;
    this.log({ event: "poll.start" });

    let failures = 0;
    while (this.running && !this.stopped) {
      try {
        const controller = new AbortController();
        this.abort = controller;
        // 本地超时比服务端建议值多 5 秒，避免正常长轮询被误判为空轮询
        const timeoutMs = 40_000;
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        timer.unref?.();
        try {
          await this.fetchUpdatesOnce(controller);
        } catch (error) {
          if (controller.signal.aborted && !this.stopped) {
            // 本地超时：等价空轮询，不算失败
            continue;
          }
          throw error;
        } finally {
          clearTimeout(timer);
          this.abort = null;
        }
        failures = 0;
      } catch (error) {
        if (!this.running || this.stopped) break;
        if (error instanceof SessionExpiredError) {
          this.log({ event: "poll.session_expired" });
          this.state.getUpdatesBuf = "";
          await this.save();
          this.running = false;
          throw error;
        }
        failures += 1;
        const waitMs = failures >= 3 ? 30_000 : 2_000;
        this.log({ event: "poll.error", error: String(error), failures, waitMs });
        await this.delay(waitMs);
      }
    }
    this.log({ event: "poll.stopped" });
  }

  private async delay(ms: number): Promise<void> {
    await new Promise<void>((resolve) => {
      const finish = (): void => {
        if (this.delayTimer === timer) {
          this.delayTimer = null;
          this.delayResolve = null;
        }
        resolve();
      };
      const timer = setTimeout(finish, ms);
      timer.unref?.();
      this.delayTimer = timer;
      this.delayResolve = finish;
    });
  }

  private dispatch(msg: WeixinMessage): void {
    // 只处理用户发来的、完成态的消息；忽略自己 Bot 发出的消息
    if (msg.message_type === 2) return;
    if (typeof msg.message_state === "number" && msg.message_state !== 2) return;
    const key = String(msg.message_id ?? msg.client_id ?? "");
    if (key && this.seenMessages.has(key)) return;
    if (key) {
      this.seenMessages.add(key);
      if (this.seenMessages.size > 500) {
        this.seenMessages = new Set([...this.seenMessages].slice(-250));
      }
    }
    const from = msg.from_user_id;
    if (msg.context_token && from) {
      this.state.contextTokens[from] = msg.context_token;
      void this.save().catch((error) => {
        this.log({ event: "state.save_failed", error: String(error) });
      });
    }
    this.onMessageCb?.(msg);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.running = false;
    this.abort?.abort();
    this.abort = null;
    // 立即结束错误退避等待，避免关闭网关时还要等 2s / 30s 的 unref 定时器
    // （Node 22 下这类未 ref 的等待还会让测试进程事件循环提前结束）。
    if (this.delayTimer) {
      clearTimeout(this.delayTimer);
      this.delayTimer = null;
    }
    this.delayResolve?.();
    this.delayResolve = null;
  }

  // ---------- 发送 ----------

  /** 发送文本。超长按 2000 字符分片，每片独立 client_id、复用同一 context_token。 */
  async sendText(
    toUserId: string,
    contextToken: string,
    text: string,
  ): Promise<{ sent: number }> {
    const chunks = splitText(text, 2000);
    let sent = 0;
    for (const chunk of chunks) {
      const msg: WeixinMessage = {
        from_user_id: "",
        to_user_id: toUserId,
        client_id: newClientId(),
        message_type: 2,
        message_state: 2,
        context_token: contextToken,
        item_list: [{ type: 1, text_item: { text: chunk } }],
      };
      const res = await this.fetchImpl(`${this.apiBase}/ilink/bot/sendmessage`, {
        method: "POST",
        headers: this.businessHeaders(),
        body: JSON.stringify({ msg, ...this.baseInfo() }),
      });
      if (!res.ok) throw new Error(`SEND_HTTP_${res.status}`);
      const data = (await res.json().catch(() => ({}))) as SimpleResp;
      this.checkRet(data);
      sent += 1;
    }
    return { sent };
  }

  /** 发送一条媒体消息（图片/文件/视频）。 */
  async sendMedia(
    toUserId: string,
    contextToken: string,
    item: WeixinMessage["item_list"] extends (infer T)[] ? T : never,
  ): Promise<void> {
    const msg: WeixinMessage = {
      from_user_id: "",
      to_user_id: toUserId,
      client_id: newClientId(),
      message_type: 2,
      message_state: 2,
      context_token: contextToken,
      item_list: [item],
    };
    const res = await this.fetchImpl(`${this.apiBase}/ilink/bot/sendmessage`, {
      method: "POST",
      headers: this.businessHeaders(),
      body: JSON.stringify({ msg, ...this.baseInfo() }),
    });
    if (!res.ok) throw new Error(`SEND_MEDIA_HTTP_${res.status}`);
    const data = (await res.json().catch(() => ({}))) as SimpleResp;
    this.checkRet(data);
  }

  async getTypingTicket(contextToken: string): Promise<string | null> {
    const res = await this.fetchImpl(`${this.apiBase}/ilink/bot/getconfig`, {
      method: "POST",
      headers: this.businessHeaders(),
      body: JSON.stringify({
        ilink_user_id: this.state.credentials?.userId ?? "",
        context_token: contextToken,
        ...this.baseInfo(),
      }),
    });
    if (!res.ok) return null;
    const data = (await res.json().catch(() => ({}))) as GetConfigResp;
    this.checkRet(data);
    return data.typing_ticket ?? null;
  }

  /** status: 1 开始输入，2 取消。失败静默，不影响主流程。 */
  async sendTyping(typingTicket: string, status: 1 | 2): Promise<void> {
    try {
      const res = await this.fetchImpl(`${this.apiBase}/ilink/bot/sendtyping`, {
        method: "POST",
        headers: this.businessHeaders(),
        body: JSON.stringify({
          ilink_user_id: this.state.credentials?.userId ?? "",
          typing_ticket: typingTicket,
          status,
          ...this.baseInfo(),
        }),
      });
      if (!res.ok) return;
      const data = (await res.json().catch(() => ({}))) as SimpleResp;
      this.checkRet(data);
    } catch {
      // typing 是锦上添花，失败不打断
    }
  }

  // ---------- 媒体 ----------

  /** 从 CDN 下载密文并按 AES key 解密。 */
  async downloadMedia(
    media: { encrypt_query_param?: string; aes_key?: string },
    imageHexKey?: string,
  ): Promise<Buffer | null> {
    if (!media.encrypt_query_param) return null;
    const url = `${this.cdnUrl}/download?encrypted_query_param=${encodeURIComponent(media.encrypt_query_param)}`;
    const res = await this.fetchImpl(url, { method: "GET" });
    if (!res.ok) throw new Error(`CDN_DOWNLOAD_HTTP_${res.status}`);
    const cipher = Buffer.from(await res.arrayBuffer());
    const key = decodeAesKey(media, imageHexKey);
    if (!key) return cipher; // 无 key 时按明文返回
    return decryptAesEcb(cipher, key);
  }

  /** 本地 AES 加密上传到 CDN，返回可直接放进 item_list 的媒体引用。 */
  async uploadMedia(
    toUserId: string,
    plaintext: Buffer,
    mediaType: MediaType,
    fileName?: string,
  ): Promise<UploadedMedia> {
    const key = newAesKey();
    const cipher = encryptAesEcb(plaintext, key);
    const filekey = newFileKey();
    const rawMd5 = md5Hex(plaintext);
    const resp = await this.fetchImpl(`${this.apiBase}/ilink/bot/getuploadurl`, {
      method: "POST",
      headers: this.businessHeaders(),
      body: JSON.stringify({
        filekey,
        media_type: mediaType,
        to_user_id: toUserId,
        rawsize: plaintext.length,
        rawfilemd5: rawMd5,
        filesize: cipher.length,
        no_need_thumb: true,
        aeskey: key.toString("hex"),
        ...this.baseInfo(),
      }),
    });
    if (!resp.ok) throw new Error(`GETUPLOADURL_HTTP_${resp.status}`);
    const info = (await resp.json().catch(() => ({}))) as GetUploadUrlResp;
    this.checkRet(info);
    if (!info.upload_param) throw new Error("GETUPLOADURL_NO_PARAM");

    const uploadUrl =
      `${this.cdnUrl}/upload?encrypted_query_param=${encodeURIComponent(info.upload_param)}` +
      `&filekey=${encodeURIComponent(filekey)}`;
    const uploadResp = await this.fetchImpl(uploadUrl, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: cipher,
    });
    if (!uploadResp.ok) throw new Error(`CDN_UPLOAD_HTTP_${uploadResp.status}`);
    const encryptedParam = uploadResp.headers.get("x-encrypted-param");
    if (!encryptedParam) throw new Error("CDN_UPLOAD_NO_PARAM");

    return {
      media: { encrypt_query_param: encryptedParam, aes_key: encodeAesKey(key), encrypt_type: 1 },
      cipherSize: cipherSize(plaintext.length),
    };
  }
}

/** 按 Unicode 字符（码点）分片，优先在换行/空格处切。 */
export function splitText(text: string, maxChars = 2000): string[] {
  if (!text) return [""];
  if (text.length <= maxChars) return [text];
  const out: string[] = [];
  let rest = text;
  while (rest.length > maxChars) {
    const window = rest.slice(0, maxChars);
    let cut = window.lastIndexOf("\n\n");
    if (cut < maxChars / 2) cut = window.lastIndexOf("\n");
    if (cut < maxChars / 2) cut = window.lastIndexOf(" ");
    if (cut < 1) cut = maxChars;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, "");
  }
  if (rest) out.push(rest);
  return out;
}

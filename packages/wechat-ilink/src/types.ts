/** 微信 iLink Bot API 协议类型。仅描述传输结构，不依赖任何宿主模块。 */

export const ILINK_BASE_URL = "https://ilinkai.weixin.qq.com";
export const ILINK_CDN_URL = "https://novac2c.cdn.weixin.qq.com/c2c";
export const CHANNEL_VERSION = "1.0.0";

export type MessageItemType = 1 | 2 | 3 | 4 | 5; // TEXT IMAGE VOICE FILE VIDEO

export interface CDNMedia {
  encrypt_query_param?: string;
  aes_key?: string;
  encrypt_type?: number;
}

export interface TextItem {
  text?: string;
}

export interface ImageItem {
  media?: CDNMedia;
  thumb_media?: CDNMedia;
  aeskey?: string;
  mid_size?: number;
  thumb_size?: number;
  thumb_width?: number;
  thumb_height?: number;
  hd_size?: number;
}

export interface VoiceItem {
  media?: CDNMedia;
  encode_type?: number;
  bits_per_sample?: number;
  sample_rate?: number;
  playtime?: number;
  text?: string;
}

export interface FileItem {
  media?: CDNMedia;
  file_name?: string;
  md5?: string;
  len?: string;
}

export interface VideoItem {
  media?: CDNMedia;
  video_size?: number;
  play_length?: number;
  video_md5?: string;
  thumb_media?: CDNMedia;
  thumb_size?: number;
  thumb_width?: number;
  thumb_height?: number;
}

export interface RefMessage {
  title?: string;
  message_item?: MessageItem;
}

export interface MessageItem {
  type?: MessageItemType;
  create_time_ms?: number;
  update_time_ms?: number;
  is_completed?: boolean;
  msg_id?: string;
  ref_msg?: RefMessage;
  text_item?: TextItem;
  image_item?: ImageItem;
  voice_item?: VoiceItem;
  file_item?: FileItem;
  video_item?: VideoItem;
}

/** 入站/出站消息。message_type: 1=USER 2=BOT；message_state: 0=NEW 1=GENERATING 2=FINISH */
export interface WeixinMessage {
  seq?: number;
  message_id?: number;
  from_user_id?: string;
  to_user_id?: string;
  client_id?: string;
  create_time_ms?: number;
  update_time_ms?: number;
  delete_time_ms?: number;
  session_id?: string;
  group_id?: string;
  message_type?: number;
  message_state?: number;
  item_list?: MessageItem[];
  context_token?: string;
}

export interface Credentials {
  token: string;
  baseUrl: string;
  /** ilink_bot_id，形如 xxx@im.bot */
  accountId: string;
  /** ilink_user_id，形如 xxx@im.wechat */
  userId: string;
  savedAt: number;
}

export type QrStatus = "wait" | "scaned" | "confirmed" | "expired";

export interface QrStart {
  qrcode: string;
  qrcodeImgContent: string;
}

export interface QrResult {
  status: QrStatus;
  credentials?: Credentials;
}

export interface ILinkState {
  schemaVersion: 1;
  credentials?: Credentials;
  /** getupdates 游标，不透明 blob，按账号隔离 */
  getUpdatesBuf: string;
  /** 按 userId 缓存最近 context_token */
  contextTokens: Record<string, string>;
  /** 按 userId 缓存 typing_ticket */
  typingTickets: Record<string, string>;
}

export interface GetUpdatesResp {
  ret?: number;
  msgs?: WeixinMessage[];
  get_updates_buf?: string;
  longpolling_timeout_ms?: number;
  errcode?: number;
  errmsg?: string;
}

export interface GetConfigResp {
  ret?: number;
  typing_ticket?: string;
  errcode?: number;
  errmsg?: string;
}

export interface SimpleResp {
  ret?: number;
  errcode?: number;
  errmsg?: string;
}

export interface GetUploadUrlResp {
  ret?: number;
  upload_param?: string;
  thumb_upload_param?: string;
  errcode?: number;
  errmsg?: string;
}

/** 出站媒体类型：1 图片 2 视频 3 文件 4 语音 */
export type MediaType = 1 | 2 | 3 | 4;

export interface UploadedMedia {
  /** 写入 sendmessage 的 CDNMedia；aes_key 为 base64(hex string) */
  media: CDNMedia;
  /** CDN 返回的密文大小 */
  cipherSize: number;
}

export interface Logger {
  (event: Record<string, unknown>): void;
}

export interface ILinkClientOptions {
  /** 状态文件路径，建议放 ~/.hl/web/wechat/state.json */
  statePath: string;
  logger?: Logger;
  /** 测试可注入自定义 fetch */
  fetchImpl?: typeof fetch;
  /** 覆盖默认 API 基址（测试用） */
  baseUrl?: string;
  /** 覆盖默认 CDN 基址（测试用） */
  cdnUrl?: string;
}

/**
 * Agent-first 浏览器的共享协议类型。
 *
 * Space 只隔离页面、焦点与运行状态；它不保证账号或 Cookie 隔离。
 * 调用方身份、权限与审计字段必须随每次 runtime 调用传递。
 */

export type BrowserRisk = "read" | "write" | "admin";

export type BrowserSpaceStatus = "idle" | "running" | "waiting_human" | "paused" | "closed";

export interface BrowserRuntimePolicy {
  allowedHosts?: string[];
  denyHosts?: string[];
  allowPrivateNetwork?: boolean;
  /** 默认在 isolated world 执行脚本；进入页面主世界需显式开启。 */
  allowMainWorld?: boolean;
  /** CDP 默认禁用；开启后仍受 cdpMethods 白名单约束。 */
  allowCdp?: boolean;
  cdpMethods?: string[];
  maxSpacesPerBot?: number;
  maxScriptMs?: number;
  requireApprovalFor?: BrowserRisk[];
}

export interface BrowserRuntimeContext {
  botId: string;
  turnId: string;
  workspace?: string;
  signal?: AbortSignal;
  policy?: BrowserRuntimePolicy;
}

export interface BrowserSpaceCreateInput {
  name?: string;
  persistent?: boolean;
  profileId?: string;
  ttlMs?: number;
}

export interface BrowserSpaceView {
  id: string;
  ownerBotId: string;
  name?: string;
  status: BrowserSpaceStatus;
  profileId?: string;
  pageIds: string[];
  activePageId?: string;
  ownerTurnId?: string;
  createdAt: number;
  updatedAt: number;
}

export interface BrowserPageView {
  id: string;
  spaceId: string;
  url: string;
  title: string;
  loading: boolean;
  frameIds: string[];
}

export interface BrowserPageOpenInput {
  newTab?: boolean;
  waitUntil?: "load" | "domcontentloaded" | "networkIdle";
  timeoutMs?: number;
}

export interface BrowserSnapshotRef {
  ref: string;
  role: string;
  name: string;
  flags?: string[];
  frameId?: string;
  shadow?: boolean;
  backendNodeId?: number;
}

export interface BrowserSnapshotOptions {
  compact?: boolean;
  maxChars?: number;
  frameId?: string;
  includeText?: boolean;
}

export interface BrowserSnapshotView {
  version: number;
  pageId: string;
  url: string;
  title: string;
  text: string;
  refs: BrowserSnapshotRef[];
  truncated?: boolean;
}

export interface BrowserScriptVaultRef {
  ref: string;
  field?: string;
}

export interface BrowserScriptRequest {
  spaceId?: string;
  pageId?: string;
  script: string;
  timeoutMs?: number;
  risk?: BrowserRisk;
  allowMainWorld?: boolean;
  allowCdp?: boolean;
  cdpMethods?: string[];
  vaultRefs?: BrowserScriptVaultRef[];
}

export interface BrowserAuditEvent {
  at: number;
  botId: string;
  turnId: string;
  spaceId?: string;
  pageId?: string;
  action: string;
  risk: BrowserRisk;
  target?: string;
  ok: boolean;
  detail?: string;
}

export interface BrowserHandoffResult {
  ok: boolean;
  id: string;
  reason: string;
}

export interface BrowserSiteAccountView {
  id: string;
  botId: string;
  domain: string;
  siteName: string;
  loginUrl?: string;
  username?: string;
  /** 仅保存 vault:// 引用，不返回/保存明文密码 */
  passwordRef?: string;
  totpRef?: string;
  notes?: string;
  createdAt: number;
  updatedAt: number;
  lastLoginAt?: number;
}

export interface BrowserSiteAccountInput {
  botId?: string;
  domain: string;
  siteName?: string;
  loginUrl?: string;
  username?: string;
  passwordRef?: string;
  totpRef?: string;
  notes?: string;
}

export interface BrowserStorageState {
  cookies?: Array<Record<string, unknown>>;
  origins?: Array<{
    origin: string;
    localStorage?: Record<string, string>;
    sessionStorage?: Record<string, string>;
  }>;
}

export type BrowserEvent =
  | { type: "navigation"; pageId: string; url: string }
  | { type: "console"; pageId: string; level: string; message: string }
  | { type: "network"; pageId: string; status: number; url: string }
  | { type: "dialog"; pageId: string; kind: string; message: string }
  | { type: "download"; pageId: string; path: string }
  | { type: "handoff"; spaceId: string; id: string; reason: string }
  | { type: "space"; spaceId: string; status: BrowserSpaceStatus }
  | { type: "pause"; spaceId: string }
  | { type: "resume"; spaceId: string }
  | { type: "audit"; event: BrowserAuditEvent };

export interface BrowserScriptResult {
  ok: boolean;
  content: string;
  data?: unknown;
  snapshot?: BrowserSnapshotView;
  events?: BrowserEvent[];
  error?: { code: string; message: string };
  meta?: Record<string, unknown>;
}

/**
 * Agent-first 浏览器的类型化运行时。
 *
 * invoke 是临时 transport 逃逸口：现有 browser_* 工具仍通过它调用底层控制，
 * 新工具应优先使用上面的类型化方法，以便自动携带 botId / turnId / signal / policy。
 */
export interface BrowserRuntime {
  invoke(method: string, args?: Record<string, unknown>): Promise<unknown>;

  createSpace(ctx: BrowserRuntimeContext, input?: BrowserSpaceCreateInput): Promise<BrowserSpaceView>;
  listSpaces(ctx: BrowserRuntimeContext): Promise<BrowserSpaceView[]>;
  selectSpace(ctx: BrowserRuntimeContext, spaceId: string): Promise<BrowserSpaceView>;
  closeSpace(ctx: BrowserRuntimeContext, spaceId: string): Promise<boolean>;

  openPage(
    ctx: BrowserRuntimeContext,
    spaceId: string,
    url: string,
    input?: BrowserPageOpenInput,
  ): Promise<BrowserPageView>;
  snapshot(
    ctx: BrowserRuntimeContext,
    pageId: string,
    input?: BrowserSnapshotOptions,
  ): Promise<BrowserSnapshotView>;

  runScript(ctx: BrowserRuntimeContext, input: BrowserScriptRequest): Promise<BrowserScriptResult>;
  events(ctx: BrowserRuntimeContext, spaceId?: string): Promise<BrowserEvent[]>;

  pause(ctx: BrowserRuntimeContext, spaceId: string): Promise<void>;
  resume(ctx: BrowserRuntimeContext, spaceId: string): Promise<void>;
  takeover(ctx: BrowserRuntimeContext, spaceId: string): Promise<void>;

  handoff(
    ctx: BrowserRuntimeContext,
    spaceId: string,
    reason: string,
  ): Promise<BrowserHandoffResult>;
  resolveHandoff(ctx: BrowserRuntimeContext, id: string): Promise<boolean>;
  cancelHandoff(ctx: BrowserRuntimeContext, id: string): Promise<boolean>;

  exportStorage(ctx: BrowserRuntimeContext, spaceId: string): Promise<BrowserStorageState>;
  importStorage(
    ctx: BrowserRuntimeContext,
    spaceId: string,
    state: BrowserStorageState,
  ): Promise<boolean>;
}

import {
  session,
  shell,
  WebContentsView,
  type BrowserWindow,
  type ProxyConfig,
  type WebContents,
} from "electron";
import {
  redactSecrets,
  VERIFICATION_PROBE_EXPRESSION,
  parseVerificationProbe,
  type BrowserVerificationInfo,
  type BrowserVerificationProbe,
} from "@hl/harness";
import type {
  BrowserEvent,
  BrowserPageView,
  BrowserSnapshotRef,
  BrowserSnapshotView,
  BrowserSpaceStatus,
  BrowserSpaceView,
  BrowserStorageState,
} from "@hl/contracts";

export interface BrowserBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface BrowserTabView {
  id: string;
  title: string;
  url: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  active: boolean;
}

export interface BrowserState {
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  open: boolean;
  tabs: BrowserTabView[];
  activeTabId: string;
  spaceId?: string;
  verification?: BrowserVerificationInfo;
  error?: string;
}

export interface BrowserHandoff {
  id: string;
  reason: string;
}

export interface BrowserObserveResult {
  console: string[];
  network: string[];
}

const INTERACTIVE_ROLES = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "textarea",
  "combobox",
  "checkbox",
  "radio",
  "switch",
  "slider",
  "spinbutton",
  "menuitem",
  "tab",
  "option",
]);
const ACTIONABLE_SELECTOR =
  "a,button,input,textarea,select,[role=button],[role=link],[role=textbox],[contenteditable=true]";

function isHttpUrl(url: string): boolean {
  try {
    return ["http:", "https:"].includes(new URL(url).protocol);
  } catch {
    return false;
  }
}

function isLocalOrigin(origin: string): boolean {
  try {
    const url = new URL(origin);
    const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    return url.protocol === "http:" && ["localhost", "127.0.0.1", "::1"].includes(host);
  } catch {
    return false;
  }
}

/**
 * 内置浏览器代理：direct（默认，直连）/ system / auto / http(s) 或 socks 代理地址 / Chromium 规则串。
 * 本地开发地址始终绕过代理；配置由桌面端偏好提供，旧环境变量仅在未保存设置时兜底。
 */
function browserProxyConfig(proxy: string, bypass: string): ProxyConfig {
  const raw = proxy.trim();
  if (!raw || raw.toLowerCase() === "direct") return { mode: "direct" };
  const extra = bypass.trim();
  const proxyBypassRules = extra ? `<local>,127.0.0.1,${extra}` : "<local>,127.0.0.1";
  const lower = raw.toLowerCase();
  if (lower === "system") return { mode: "system", proxyBypassRules };
  if (lower === "auto" || lower === "autodetect") return { mode: "auto_detect", proxyBypassRules };
  if (/[=;]/.test(raw)) return { mode: "fixed_servers", proxyRules: raw, proxyBypassRules };
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`内置浏览器代理不是有效地址：${raw}`);
  }
  if (!["http:", "https:", "socks4:", "socks5:"].includes(parsed.protocol)) {
    throw new Error(`内置浏览器代理不支持的协议：${parsed.protocol}`);
  }
  return { mode: "fixed_servers", proxyRules: raw, proxyBypassRules };
}

/** WebContents 自己允许的导航；工具层仍只允许 http/https。 */
function isAllowedUrl(url: string): boolean {
  return url === "about:blank" || isHttpUrl(url);
}

function compact(value: string, limit = 90): string {
  return value.replace(/\s+/g, " ").trim().slice(0, limit);
}

const KEY_MAP: Record<string, { key: string; code: string; vk: number; text?: string }> = {
  Enter: { key: "Enter", code: "Enter", vk: 13, text: "\r" },
  Tab: { key: "Tab", code: "Tab", vk: 9 },
  Escape: { key: "Escape", code: "Escape", vk: 27 },
  Esc: { key: "Escape", code: "Escape", vk: 27 },
  Backspace: { key: "Backspace", code: "Backspace", vk: 8 },
  Delete: { key: "Delete", code: "Delete", vk: 46 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", vk: 40 },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", vk: 38 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", vk: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", vk: 39 },
  Space: { key: " ", code: "Space", vk: 32, text: " " },
  Home: { key: "Home", code: "Home", vk: 36 },
  End: { key: "End", code: "End", vk: 35 },
  PageUp: { key: "PageUp", code: "PageUp", vk: 33 },
  PageDown: { key: "PageDown", code: "PageDown", vk: 34 },
};

function keyDescriptor(raw: string): {
  key: string;
  code: string;
  vk: number;
  text?: string;
  modifiers: number;
} {
  const parts = raw
    .split("+")
    .map((part) => part.trim())
    .filter(Boolean);
  const base = parts.pop() ?? "Enter";
  let modifiers = 0;
  for (const part of parts) {
    const name = part.toLowerCase();
    if (name === "ctrl" || name === "control") modifiers |= 2;
    else if (name === "alt") modifiers |= 1;
    else if (name === "meta" || name === "cmd") modifiers |= 4;
    else if (name === "shift") modifiers |= 8;
  }
  const mapped = KEY_MAP[base];
  if (mapped) return { ...mapped, modifiers };
  if (/^[a-z]$/i.test(base)) {
    const upper = base.toUpperCase();
    return {
      key: base.toLowerCase(),
      code: `Key${upper}`,
      vk: upper.charCodeAt(0),
      text: base.toLowerCase(),
      modifiers,
    };
  }
  if (/^\d$/.test(base)) {
    return { key: base, code: `Digit${base}`, vk: base.charCodeAt(0), text: base, modifiers };
  }
  return { key: base, code: base, vk: 0, text: base, modifiers };
}

interface BrowserTab {
  id: string;
  spaceId: string;
  view: WebContentsView;
  title: string;
  url: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  error?: string;
  attached: boolean;
  debuggerAttached: boolean;
  debuggerAttaching: Promise<void> | null;
  debuggerListener: ((event: unknown, method: string, params: unknown) => void) | null;
  refs: Map<string, number>;
  refSelectors: Map<string, string>;
  consoleLines: string[];
  networkLines: string[];
  /** 最近一次人机验证自动处理结果；随快照/状态回传给工具层 */
  verification?: BrowserVerificationInfo;
  verificationAttempts: number;
  verificationRunning: boolean;
}

interface BrowserSpace {
  id: string;
  name?: string;
  ownerBotId: string;
  ownerTurnId?: string;
  status: BrowserSpaceStatus;
  persistent: boolean;
  profileId?: string;
  tabs: Map<string, BrowserTab>;
  tabOrder: string[];
  activeTabId: string;
  createdAt: number;
  updatedAt: number;
}

const DEFAULT_SPACE_ID = "s-default";

function callerOf(args: Record<string, unknown>): { botId?: string; turnId?: string } {
  const raw = args.caller;
  if (!raw || typeof raw !== "object") return {};
  const value = raw as { botId?: unknown; turnId?: unknown };
  return {
    ...(typeof value.botId === "string" ? { botId: value.botId } : {}),
    ...(typeof value.turnId === "string" ? { turnId: value.turnId } : {}),
  };
}

const SCRIPT_CDP_ALLOWLIST = new Set([
  "DOM.getDocument",
  "DOM.querySelectorAll",
  "DOM.resolveNode",
  "DOM.getBoxModel",
  "Page.captureScreenshot",
  "Page.getFrameTree",
  "Runtime.evaluate",
]);

function redactScriptValue(value: unknown, secrets: readonly string[], depth = 0): unknown {
  if (depth > 8) return "[truncated]";
  if (typeof value === "string") return redactSecrets(value, secrets);
  if (Array.isArray(value)) return value.map((item) => redactScriptValue(item, secrets, depth + 1));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [
        key,
        redactScriptValue(item, secrets, depth + 1),
      ]),
    );
  }
  return value;
}

function scriptHelperSource(bindingName: string, scriptId: string): string {
  return `
(() => {
  const pending = new Map();
  let seq = 0;
  const invoke = (action, payload) => new Promise((resolve, reject) => {
    const id = ${JSON.stringify(scriptId)} + ':c' + (++seq);
    pending.set(id, { resolve, reject });
    ${bindingName}(JSON.stringify({ callId: id, action, payload: payload || {} }));
  });
  globalThis.__hlResolve = (id, json) => {
    const item = pending.get(id);
    if (!item) return;
    pending.delete(id);
    try { item.resolve(JSON.parse(json)); } catch (error) { item.reject(error); }
  };
  globalThis.__hlReject = (id, message) => {
    const item = pending.get(id);
    if (!item) return;
    pending.delete(id);
    item.reject(new Error(String(message || 'browser helper failed')));
  };
  const target = (value) => typeof value === 'string' && /^e\\d+$/.test(value) ? { ref: value } : { selector: String(value) };
  const page = {
    goto: (url, opts) => invoke('goto', { url: String(url), ...(opts || {}) }),
    snapshot: (opts) => invoke('snapshot', opts || {}),
    read: (opts) => invoke('read', opts || {}),
    click: (value, opts) => invoke('click', { ...target(value), ...(opts || {}) }),
    fill: (value, text) => invoke('fill', { ...target(value), value: String(text ?? '') }),
    fillVault: (value, placeholder) => invoke('fillVault', { ...target(value), placeholder: String(placeholder) }),
    press: (key, opts) => invoke('press', { key: String(key), ...(opts || {}) }),
    select: (value, text) => invoke('select', { ...target(value), value: String(text ?? '') }),
    scroll: (deltaY, opts) => invoke('scroll', { deltaY: Number(deltaY) || 600, ...(opts || {}) }),
    hover: (value) => invoke('hover', target(value)),
    wait: (condition) => invoke('wait', condition || {}),
    capture: (opts) => invoke('capture', opts || {}),
    evaluate: (expression) => invoke('evaluate', { expression: String(expression) }),
    cdp: (method, params) => invoke('cdp', { method: String(method), params: params || {} }),
    title: () => invoke('title', {}),
    url: () => invoke('url', {}),
  };
  const browser = {
    handoff: (reason) => invoke('handoff', { reason: String(reason || '需要人工操作') }),
    space: async (idOrName) => {
      const info = await invoke('space', { space: String(idOrName) });
      return {
        id: info.id,
        open: (url, opts) => invoke('goto', { url: String(url), spaceId: info.id, ...(opts || {}) }),
        snapshot: (opts) => invoke('snapshot', { spaceId: info.id, ...(opts || {}) }),
      };
    },
  };
  globalThis.page = page;
  globalThis.browser = browser;
})();
`;
}

interface ScriptSession {
  scriptId: string;
  tabId: string;
  spaceId: string;
  timeoutMs: number;
  executionContextId?: number;
  bindingName: string;
  risk: "read" | "write";
  allowMainWorld: boolean;
  allowCdp: boolean;
  cdpMethods: Set<string>;
  vaultValues: Array<{ placeholder: string; value: string }>;
  listener: (event: unknown, method: string, params: unknown) => void;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const NETWORK_ERROR_LABELS: Record<string, string> = {
  ERR_CONNECTION_CLOSED: "连接被关闭",
  ERR_CONNECTION_REFUSED: "连接被拒绝",
  ERR_NAME_NOT_RESOLVED: "域名无法解析",
  ERR_TIMED_OUT: "连接超时",
  ERR_INTERNET_DISCONNECTED: "网络未连接",
  ERR_PROXY_CONNECTION_FAILED: "代理连接失败",
  ERR_SSL_PROTOCOL_ERROR: "HTTPS/SSL 协议错误",
  ERR_CERT_AUTHORITY_INVALID: "证书不受信任",
  ERR_ADDRESS_UNREACHABLE: "地址不可达",
};

function friendlyNavigationError(url: string, error: unknown): string {
  const raw = errorMessage(error);
  const code = raw.match(/ERR_[A-Z_]+/)?.[0];
  const reason = code
    ? NETWORK_ERROR_LABELS[code] ?? code
    : raw
        .replace(/^Error invoking remote method[^:]+:\s*/i, "")
        .replace(/^Error:\s*/i, "")
        .slice(0, 160);
  return `无法打开 ${compact(url, 120)}：${reason}。请检查网络、代理或地址是否正确；本地服务可用 http://127.0.0.1:端口。`;
}

class BrowserController {
  private browserSessionRef: ReturnType<typeof session.fromPartition> | null = null;
  private proxyReady: Promise<void> | null = null;
  private proxyKey = "";
  private proxyPreferences = {
    proxy: process.env.HL_BROWSER_PROXY ?? "direct",
    bypass: process.env.HL_BROWSER_PROXY_BYPASS ?? "",
  };
  private window: BrowserWindow | null = null;
  private spaces = new Map<string, BrowserSpace>();
  private currentSpaceId = DEFAULT_SPACE_ID;
  private spaceSeq = 0;
  private attachedTab: BrowserTab | null = null;
  private tabSeq = 0;
  private bounds: BrowserBounds = { x: 0, y: 0, width: 0, height: 0 };
  private open = false;
  private snapshotVersion = 0;
  private scriptSessions = new Map<string, ScriptSession>();
  private pendingHandoff: {
    id: string;
    spaceId: string;
    resolve: (result: { ok: boolean; id: string; reason: string }) => void;
    timer: NodeJS.Timeout;
  } | null = null;
  private handoffSeq = 0;

  constructor() {
    this.ensureDefaultSpace();
  }

  private ensureDefaultSpace(): BrowserSpace {
    const existing = this.spaces.get(DEFAULT_SPACE_ID);
    if (existing) return existing;
    const space: BrowserSpace = {
      id: DEFAULT_SPACE_ID,
      ownerBotId: "default",
      status: "idle",
      persistent: true,
      tabs: new Map(),
      tabOrder: [],
      activeTabId: "",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    this.spaces.set(space.id, space);
    return space;
  }

  private get currentSpace(): BrowserSpace {
    return this.spaces.get(this.currentSpaceId) ?? this.ensureDefaultSpace();
  }

  private get tabs(): Map<string, BrowserTab> {
    return this.currentSpace.tabs;
  }

  private get tabOrder(): string[] {
    return this.currentSpace.tabOrder;
  }

  private get activeTabId(): string {
    return this.currentSpace.activeTabId;
  }

  private set activeTabId(value: string) {
    this.currentSpace.activeTabId = value;
    this.currentSpace.updatedAt = Date.now();
  }

  private get browserSession(): ReturnType<typeof session.fromPartition> {
    if (!this.browserSessionRef) {
      this.browserSessionRef = session.fromPartition("persist:hl-browser");
    }
    return this.browserSessionRef;
  }

  /** 更新内置浏览器代理配置；下一次导航 ensureProxyConfigured 会按新配置重新应用。 */
  setProxyPreferences(preferences: { proxy: string; bypass: string }): void {
    this.proxyPreferences = { proxy: preferences.proxy, bypass: preferences.bypass };
  }

  /** 默认直连；偏好变化时下一次导航即重新应用，无需重启。 */
  private async ensureProxyConfigured(): Promise<void> {
    const config = browserProxyConfig(this.proxyPreferences.proxy, this.proxyPreferences.bypass);
    const key = JSON.stringify(config);
    if (this.proxyReady && this.proxyKey === key) {
      await this.proxyReady;
      return;
    }
    this.proxyKey = key;
    this.proxyReady = this.browserSession.setProxy(config).catch((caught: unknown) => {
      this.proxyReady = null;
      this.proxyKey = "";
      throw caught;
    });
    await this.proxyReady;
  }

  bindWindow(win: BrowserWindow): void {
    this.window = win;
  }

  unbindWindow(win: BrowserWindow): void {
    if (this.window === win) this.window = null;
    for (const space of this.spaces.values()) {
      for (const tab of [...space.tabs.values()]) this.destroyTab(tab);
      space.tabs.clear();
      space.tabOrder = [];
      space.activeTabId = "";
    }
    this.spaces.clear();
    this.currentSpaceId = DEFAULT_SPACE_ID;
    this.ensureDefaultSpace();
    this.attachedTab = null;
    this.open = false;
    const pending = this.pendingHandoff;
    if (pending) {
      clearTimeout(pending.timer);
      this.pendingHandoff = null;
      pending.resolve({ ok: false, id: pending.id, reason: "浏览器面板已关闭" });
    }
  }

  private isTabAlive(tab: BrowserTab): boolean {
    try {
      return !tab.view.webContents.isDestroyed();
    } catch {
      return false;
    }
  }

  private forgetTab(tab: BrowserTab): void {
    for (const space of this.spaces.values()) {
      if (!space.tabs.has(tab.id)) continue;
      space.tabs.delete(tab.id);
      space.tabOrder = space.tabOrder.filter((id) => id !== tab.id);
      if (space.activeTabId === tab.id) space.activeTabId = "";
      space.updatedAt = Date.now();
    }
    if (this.attachedTab === tab) this.attachedTab = null;
  }

  private destroyTab(tab: BrowserTab): void {
    if (tab.attached && this.window && !this.window.isDestroyed()) {
      try {
        this.window.contentView.removeChildView(tab.view);
      } catch {
        // 窗口正在销毁时忽略
      }
    }
    tab.attached = false;
    try {
      const debuggerApi = tab.view.webContents.debugger;
      if (tab.debuggerListener) {
        try {
          debuggerApi.removeListener("message", tab.debuggerListener);
        } catch {
          // renderer 已销毁时忽略
        }
        tab.debuggerListener = null;
      }
      if (tab.debuggerAttached) {
        try {
          debuggerApi.detach();
        } catch {
          // renderer 已销毁时忽略
        }
        tab.debuggerAttached = false;
      }
    } catch {
      tab.debuggerListener = null;
      tab.debuggerAttached = false;
    }
    try {
      tab.view.webContents.close();
    } catch {
      // renderer 已销毁时忽略
    }
    if (this.attachedTab === tab) this.attachedTab = null;
  }

  private createTab(url?: string): BrowserTab {
    if (!this.window || this.window.isDestroyed()) {
      throw new Error("主窗口尚未就绪，无法打开浏览器面板");
    }
    const view = new WebContentsView({
      webPreferences: {
        session: this.browserSession,
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true,
        allowRunningInsecureContent: false,
      },
    });
    const tab: BrowserTab = {
      id: `t${++this.tabSeq}`,
      spaceId: this.currentSpaceId,
      view,
      title: "新标签页",
      url: "about:blank",
      loading: false,
      canGoBack: false,
      canGoForward: false,
      attached: false,
      debuggerAttached: false,
      debuggerAttaching: null,
      debuggerListener: null,
      refs: new Map(),
      refSelectors: new Map(),
      consoleLines: [],
      networkLines: [],
      verificationAttempts: 0,
      verificationRunning: false,
    };
    this.wire(tab);
    this.tabs.set(tab.id, tab);
    this.tabOrder.push(tab.id);
    this.currentSpace.updatedAt = Date.now();
    this.currentSpace.status = "running";
    this.selectTab(tab.id);
    if (url) void this.loadTab(tab, url).catch((caught: unknown) => this.setTabError(tab, caught));
    return tab;
  }

  private ensureTab(): BrowserTab {
    const active = this.activeTab();
    if (active) {
      if (this.isTabAlive(active)) return active;
      // 视图已被销毁（用户关窗/渲染进程崩溃）时清掉旧标签，重建一个同地址标签恢复现场
      const recoverUrl = isHttpUrl(active.url) ? active.url : undefined;
      this.destroyTab(active);
      this.forgetTab(active);
      return this.createTab(recoverUrl);
    }
    return this.createTab();
  }

  private activeTab(): BrowserTab | null {
    return (this.activeTabId && this.tabs.get(this.activeTabId)) || null;
  }

  private findTab(tabId: string): { space: BrowserSpace; tab: BrowserTab } | null {
    for (const space of this.spaces.values()) {
      const tab = space.tabs.get(tabId);
      if (tab) return { space, tab };
    }
    return null;
  }

  private spaceOfTab(tabId: string): BrowserSpace | null {
    return this.findTab(tabId)?.space ?? null;
  }

  private requireTab(tabId?: string): BrowserTab {
    if (tabId) {
      const found = this.findTab(tabId);
      if (!found) throw new Error(`找不到标签页 ${tabId}`);
      if (!this.isTabAlive(found.tab)) {
        const url = isHttpUrl(found.tab.url) ? found.tab.url : "";
        this.destroyTab(found.tab);
        this.forgetTab(found.tab);
        throw new Error(
          `目标标签页已关闭或销毁（target closed${url ? `: ${url}` : ""}），请重新打开页面`,
        );
      }
      return found.tab;
    }
    return this.ensureTab();
  }

  private activateSpace(spaceId: string): BrowserSpace {
    const space = this.spaces.get(spaceId);
    if (!space) throw new Error(`找不到浏览器 Space：${spaceId}`);
    if (this.currentSpaceId === spaceId) return space;
    const attached = this.attachedTab;
    if (attached && attached.spaceId !== spaceId && this.window && !this.window.isDestroyed()) {
      try {
        this.window.contentView.removeChildView(attached.view);
      } catch {
        // 窗口正在销毁时忽略
      }
      attached.attached = false;
      this.attachedTab = null;
    }
    this.currentSpaceId = spaceId;
    const active = space.tabs.get(space.activeTabId);
    if (active) this.attachTab(active);
    else this.createTab();
    this.applyBounds();
    this.pushState();
    return space;
  }

  private attachTab(tab: BrowserTab): void {
    if (this.attachedTab === tab) return;
    const attached = this.attachedTab;
    if (attached && this.window && !this.window.isDestroyed()) {
      try {
        this.window.contentView.removeChildView(attached.view);
      } catch {
        // 窗口正在销毁时忽略
      }
      attached.attached = false;
    }
    if (!this.window || this.window.isDestroyed()) return;
    if (!this.isTabAlive(tab)) {
      throw new Error("目标标签页已关闭或销毁（target closed），无法挂载视图");
    }
    this.window.contentView.addChildView(tab.view);
    tab.attached = true;
    this.attachedTab = tab;
  }

  private spaceView(space: BrowserSpace = this.currentSpace): BrowserSpaceView {
    return {
      id: space.id,
      ownerBotId: space.ownerBotId,
      ...(space.name ? { name: space.name } : {}),
      status: space.status,
      ...(space.profileId ? { profileId: space.profileId } : {}),
      pageIds: [...space.tabOrder],
      ...(space.tabs.has(space.activeTabId) ? { activePageId: space.activeTabId } : {}),
      ...(space.ownerTurnId ? { ownerTurnId: space.ownerTurnId } : {}),
      createdAt: space.createdAt,
      updatedAt: space.updatedAt,
    };
  }

  private pageView(tab: BrowserTab): BrowserPageView {
    return {
      id: tab.id,
      spaceId: tab.spaceId,
      url: tab.url,
      title: tab.title,
      loading: tab.loading,
      frameIds: [],
    };
  }

  private reveal(): void {
    const wasOpen = this.open;
    this.open = true;
    if (!wasOpen) this.window?.webContents.send("hl:browser-opened");
  }

  private wire(tab: BrowserTab): void {
    const webContents = tab.view.webContents;
    webContents.setWindowOpenHandler(({ url }) => {
      if (isHttpUrl(url)) this.createTab(url);
      return { action: "deny" };
    });
    webContents.on("will-navigate", (event, url) => {
      if (!isAllowedUrl(url)) event.preventDefault();
    });
    const clearRefs = (): void => {
      tab.refs.clear();
      tab.refSelectors.clear();
    };
    webContents.on("did-start-loading", () => {
      clearRefs();
      tab.loading = true;
      tab.error = undefined;
      this.pushState();
    });
    webContents.on("did-stop-loading", () => {
      tab.loading = false;
      tab.url = webContents.getURL() || tab.url;
      tab.canGoBack = webContents.canGoBack();
      tab.canGoForward = webContents.canGoForward();
      this.pushState();
    });
    webContents.on("did-navigate", (_event, url) => {
      clearRefs();
      tab.url = url;
      tab.loading = false;
      tab.canGoBack = webContents.canGoBack();
      tab.canGoForward = webContents.canGoForward();
      this.pushState();
    });
    webContents.on("did-navigate-in-page", (_event, url) => {
      clearRefs();
      tab.url = url;
      this.pushState();
    });
    webContents.on("page-title-updated", (_event, title) => {
      tab.title = title || "新标签页";
      this.pushState();
    });
    webContents.on(
      "did-fail-load",
      (_event, errorCode, errorDescription, validatedUrl, isMainFrame) => {
        if (!isMainFrame) return;
        this.setTabError(
          tab,
          friendlyNavigationError(validatedUrl || tab.url, `${errorDescription} (${errorCode})`),
        );
      },
    );
    webContents.on("console-message", (_event, level, message, line, source) => {
      if (tab.consoleLines.length >= 200) tab.consoleLines.shift();
      tab.consoleLines.push(`[${level}] ${redactSecrets(compact(message, 300))} (${compact(source)}:${line})`);
    });
  }

  private setTabError(tab: BrowserTab, error: unknown): void {
    tab.error = errorMessage(error);
    tab.loading = false;
    this.pushState();
  }

  private async attachDebugger(tab: BrowserTab): Promise<void> {
    if (!this.isTabAlive(tab)) {
      throw new Error("目标标签页已关闭或销毁（target closed），请重新打开页面");
    }
    if (tab.debuggerAttached) return;
    if (tab.debuggerAttaching) {
      await tab.debuggerAttaching;
      return;
    }
    const api = tab.view.webContents.debugger;
    tab.debuggerAttaching = (async () => {
      let attachedByUs = false;
      try {
        api.attach("1.3");
        attachedByUs = true;
      } catch (caught) {
        // 不接管别人的调试会话，否则关闭标签时会误 detach。
        throw new Error(`附加浏览器调试器失败：${errorMessage(caught)}`);
      }
      tab.debuggerAttached = true;
      if (!tab.debuggerListener) {
        const listener = (_event: unknown, method: string, params: unknown): void => {
          const data = (params ?? {}) as { response?: { url?: string; status?: number } };
          if (method === "Network.responseReceived" && data.response) {
            if (tab.networkLines.length >= 300) tab.networkLines.shift();
            tab.networkLines.push(
              `${data.response.status ?? 0} ${redactSecrets(compact(data.response.url ?? "", 180))}`,
            );
          }
          if (method === "Network.loadingFailed") {
            if (tab.networkLines.length >= 300) tab.networkLines.shift();
            tab.networkLines.push(`FAILED ${redactSecrets(compact(JSON.stringify(data), 180))}`);
          }
        };
        tab.debuggerListener = listener;
        api.on("message", listener);
      }
      const results = await Promise.allSettled([
        api.sendCommand("Runtime.enable"),
        api.sendCommand("DOM.enable"),
        api.sendCommand("Accessibility.enable"),
        api.sendCommand("Network.enable"),
        api.sendCommand("Page.enable"),
      ]);
      const requiredNames = ["Runtime", "DOM"];
      const failed = results
        .slice(0, 2)
        .map((result, index) => (result.status === "rejected" ? requiredNames[index] : ""))
        .filter(Boolean);
      if (failed.length > 0) {
        // 回滚，否则后续调用会因为 debuggerAttached=true 而永不重试。
        if (tab.debuggerListener) {
          api.removeListener("message", tab.debuggerListener);
          tab.debuggerListener = null;
        }
        if (attachedByUs) {
          try {
            api.detach();
          } catch {
            // renderer 已销毁时忽略
          }
        }
        tab.debuggerAttached = false;
        throw new Error(`启用浏览器调试域失败：${failed.join("、")}`);
      }
    })();
    try {
      await tab.debuggerAttaching;
    } finally {
      tab.debuggerAttaching = null;
    }
  }

  private async send<T = Record<string, unknown>>(
    tab: BrowserTab,
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<T> {
    await this.attachDebugger(tab);
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        tab.view.webContents.debugger.sendCommand(method, params) as Promise<T>,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error(`${method} 超时`)), 15_000);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private pushState(): void {
    const state = this.state();
    this.window?.webContents.send("hl:browser-state-changed", state);
    this.window?.webContents.send("hl:browser-spaces-changed", this.listSpaces({}));
  }

  state(tabId?: string): BrowserState {
    const found = tabId ? this.findTab(tabId) : null;
    const space = found?.space ?? this.currentSpace;
    const tab = found?.tab ?? (tabId ? null : this.activeTab());
    return {
      url: tab?.url ?? "",
      title: tab?.title ?? "新标签页",
      loading: tab?.loading ?? false,
      canGoBack: tab?.canGoBack ?? false,
      canGoForward: tab?.canGoForward ?? false,
      open: this.open,
      tabs: space.tabOrder
        .map((id) => space.tabs.get(id))
        .filter((item): item is BrowserTab => Boolean(item))
        .map((item) => ({
          id: item.id,
          title: item.title,
          url: item.url,
          loading: item.loading,
          canGoBack: item.canGoBack,
          canGoForward: item.canGoForward,
          active: item.id === space.activeTabId,
        })),
      activeTabId: space.activeTabId,
      spaceId: space.id,
      ...(tab?.verification ? { verification: tab.verification } : {}),
      ...(tab?.error ? { error: tab.error } : {}),
    };
  }

  show(): BrowserState {
    this.ensureTab();
    this.reveal();
    this.applyBounds();
    this.pushState();
    return this.state();
  }

  hide(): BrowserState {
    this.open = false;
    const pending = this.pendingHandoff;
    if (pending) {
      clearTimeout(pending.timer);
      this.pendingHandoff = null;
      pending.resolve({ ok: false, id: pending.id, reason: "浏览器面板已关闭" });
    }
    this.applyBounds();
    this.pushState();
    return this.state();
  }

  setBounds(bounds: BrowserBounds): void {
    this.bounds = bounds;
    if (this.attachedTab && this.open) this.applyBounds();
  }

  private applyBounds(): void {
    const tab = this.attachedTab;
    if (!tab || !this.window || this.window.isDestroyed()) return;
    if (!this.open || this.bounds.width <= 0 || this.bounds.height <= 0) {
      tab.view.setBounds({ x: 0, y: 0, width: 0, height: 0 });
      return;
    }
    const content = this.window.getContentBounds();
    const x = Math.max(0, Math.min(this.bounds.x, content.width - 1));
    const y = Math.max(0, Math.min(this.bounds.y, content.height - 1));
    const width = Math.max(1, Math.min(this.bounds.width, content.width - x));
    const height = Math.max(1, Math.min(this.bounds.height, content.height - y));
    tab.view.setBounds({ x, y, width, height });
  }

  selectTab(id: string): BrowserState {
    const found = this.findTab(id);
    if (!found) throw new Error(`找不到标签页 ${id}`);
    if (!this.window || this.window.isDestroyed()) throw new Error("主窗口尚未就绪");
    if (found.space.id !== this.currentSpaceId) this.currentSpaceId = found.space.id;
    this.attachTab(found.tab);
    found.space.activeTabId = id;
    found.space.updatedAt = Date.now();
    this.reveal();
    this.applyBounds();
    this.pushState();
    return this.state();
  }

  newTab(url?: string): BrowserState {
    if (url && !isHttpUrl(url)) throw new Error("仅支持 http/https 地址");
    this.createTab(url);
    return this.state();
  }

  closeTab(id: string): BrowserState {
    const found = this.findTab(id);
    if (!found) throw new Error(`找不到标签页 ${id}`);
    const space = found.space;
    this.destroyTab(found.tab);
    space.tabs.delete(id);
    space.tabOrder = space.tabOrder.filter((item) => item !== id);
    space.updatedAt = Date.now();
    if (space.activeTabId === id) {
      space.activeTabId = "";
      const next = space.tabOrder[0];
      if (next) this.selectTab(next);
      else if (this.currentSpaceId === space.id) this.createTab();
      else {
        this.activateSpace(space.id);
        this.createTab();
      }
    }
    this.pushState();
    return this.state();
  }

  private async loadTab(tab: BrowserTab, url: string): Promise<void> {
    if (!isHttpUrl(url)) throw new Error("仅支持 http/https 地址");
    this.reveal();
    this.selectTab(tab.id);
    tab.error = undefined;
    tab.loading = true;
    tab.refs.clear();
    tab.refSelectors.clear();
    tab.verification = undefined;
    tab.verificationAttempts = 0;
    this.pushState();
    try {
      await this.ensureProxyConfigured();
      await tab.view.webContents.loadURL(url);
      tab.url = tab.view.webContents.getURL() || url;
      // 命中 Cloudflare 等「验证您是真人」复选框页时自动点击并等待通过；
      // 这是浏览器路径的一部分，模型只需要正常拿最终页面快照。
      try {
        await this.maybeSolveVerification(tab);
      } catch {
        // 人机验证自动处理失败不应让导航本身报错，保留验证页快照即可
      }
      tab.url = tab.view.webContents.getURL() || tab.url;
      try {
        const title = tab.view.webContents.getTitle();
        if (title) tab.title = title;
      } catch {
        // 页面已销毁时忽略
      }
    } catch (caught) {
      const message = friendlyNavigationError(url, caught);
      this.setTabError(tab, message);
      throw new Error(message);
    } finally {
      tab.loading = tab.view.webContents.isLoading();
      tab.url = tab.view.webContents.getURL() || tab.url;
      this.pushState();
    }
  }

  async navigate(url: string, tabId?: string): Promise<BrowserState> {
    if (!isHttpUrl(url)) throw new Error("仅支持 http/https 地址");
    const tab = tabId ? this.requireTab(tabId) : this.ensureTab();
    await this.loadTab(tab, url);
    return this.state();
  }

  back(tabId?: string): BrowserState {
    const tab = this.requireTab(tabId);
    if (tab.view.webContents.canGoBack()) tab.view.webContents.goBack();
    this.pushState();
    return this.state();
  }

  forward(tabId?: string): BrowserState {
    const tab = this.requireTab(tabId);
    if (tab.view.webContents.canGoForward()) tab.view.webContents.goForward();
    this.pushState();
    return this.state();
  }

  reload(tabId?: string): BrowserState {
    const tab = this.requireTab(tabId);
    tab.view.webContents.reload();
    this.pushState();
    return this.state();
  }

  async openExternal(url: string): Promise<boolean> {
    if (!isHttpUrl(url)) throw new Error("仅支持 http/https 地址");
    await shell.openExternal(url);
    return true;
  }

  private clearRefs(tab: BrowserTab): void {
    tab.refs.clear();
    tab.refSelectors.clear();
  }

  private axFlag(node: Record<string, unknown>, key: string): boolean {
    return Boolean((node[key] as { value?: boolean } | undefined)?.value);
  }

  private async probeHumanVerification(tab: BrowserTab): Promise<BrowserVerificationProbe | null> {
    try {
      const result = await this.send<{ result?: { value?: unknown } }>(tab, "Runtime.evaluate", {
        expression: VERIFICATION_PROBE_EXPRESSION,
        returnByValue: true,
      });
      return parseVerificationProbe(result.result?.value);
    } catch {
      // 页面正在导航（执行上下文已销毁）或标签已关闭
      return null;
    }
  }

  private async clickVerificationTarget(
    tab: BrowserTab,
    target: { x: number; y: number },
  ): Promise<void> {
    const x = Math.round(target.x * 10) / 10;
    const y = Math.round(target.y * 10) / 10;
    await this.send(tab, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    await delay(40);
    await this.send(tab, "Input.dispatchMouseEvent", {
      type: "mousePressed",
      x,
      y,
      button: "left",
      buttons: 1,
      clickCount: 1,
    });
    await delay(60);
    await this.send(tab, "Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x,
      y,
      button: "left",
      buttons: 0,
      clickCount: 1,
    });
  }

  private async waitVerificationCleared(tab: BrowserTab, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await delay(350);
      let loading = false;
      try {
        loading = tab.view.webContents.isLoading();
      } catch {
        loading = false;
      }
      if (loading) continue;
      const probe = await this.probeHumanVerification(tab);
      if (!probe) continue; // 正在跳转/执行上下文重建，继续等
      if (!probe.detected) return true;
    }
    return false;
  }

  /**
   * 自动识别并点击「验证您是真人 / Verify you are human」复选框。
   *
   * 每个页面最多尝试 3 次（优先 iframe 左侧复选框位置，重试时换候选点），
   * 点击后轮询直到验证消失；滑块/图片验证点不动时会保留失败状态，
   * 由工具层提示模型调用 browser_handoff 请用户处理。
   */
  private async maybeSolveVerification(tab: BrowserTab): Promise<void> {
    if (tab.verificationRunning) return;
    let url = "";
    try {
      url = tab.view.webContents.getURL();
    } catch {
      return;
    }
    if (!url || !isHttpUrl(url)) return;

    tab.verificationRunning = true;
    try {
      let probe = await this.probeHumanVerification(tab);
      if (!probe) return;
      if (!probe.detected) {
        // 先前失败后页面自行完成跳转/已离开验证页：把旧状态更新为已通过。
        if (tab.verification?.detected && !tab.verification.solved) {
          tab.verification = { ...tab.verification, solved: true };
          this.pushState();
        }
        return;
      }

      const maxAttempts = 3;
      let attempts = tab.verificationAttempts;
      const firstTarget = probe.clickTargets[0];
      let method = firstTarget?.source ?? "";
      let kind = probe.kind;
      let reason = probe.reason;
      let solved = false;

      while (attempts < maxAttempts) {
        if (!probe) probe = await this.probeHumanVerification(tab);
        if (!probe) {
          // 执行上下文在跳转中：继续观测页面，等待验证消失
          if (await this.waitVerificationCleared(tab, 4000)) {
            solved = true;
            break;
          }
          probe = await this.probeHumanVerification(tab);
          if (!probe) break; // 仍无法探测：保留未通过状态，交给模型决定等待或交接
          if (!probe.detected) {
            solved = true;
            break;
          }
        }
        if (!probe.detected) {
          solved = true;
          break;
        }
        kind = probe.kind ?? kind;
        reason = probe.reason ?? reason;
        if (probe.clickTargets.length === 0) break;
        const target = probe.clickTargets[Math.min(attempts, probe.clickTargets.length - 1)];
        if (target) method = target.source;
        attempts += 1;
        tab.verificationAttempts = attempts;
        tab.verification = {
          detected: true,
          solved: false,
          attempts,
          ...(kind ? { kind } : {}),
          ...(method ? { method } : {}),
          ...(reason ? { reason } : {}),
        };
        try {
          await this.clickVerificationTarget(tab, target);
        } catch {
          // 点击可能触发跳转导致 CDP 调用中断，后续以页面探测结果为准
        }
        const cleared = await this.waitVerificationCleared(tab, 5000);
        if (cleared) {
          solved = true;
          break;
        }
        probe = await this.probeHumanVerification(tab);
        if (!probe) break; // 页面持续跳转/已关闭，无法确认结果
        if (!probe.detected) {
          solved = true;
          break;
        }
        await delay(450);
      }

      tab.verification = {
        detected: true,
        solved,
        attempts,
        ...(kind ? { kind } : {}),
        ...(method ? { method } : {}),
        ...(reason ? { reason } : {}),
      };
      try {
        tab.url = tab.view.webContents.getURL() || tab.url;
        const title = tab.view.webContents.getTitle();
        if (title) tab.title = title;
      } catch {
        // 忽略已销毁标签
      }
      this.pushState();
    } finally {
      tab.verificationRunning = false;
    }
  }

  async snapshot(
    tabId?: string,
  ): Promise<{ snapshot: string; url: string; title: string; verification?: BrowserVerificationInfo }> {
    const tab = this.requireTab(tabId);
    // 页面在打开后又跳转/弹出验证页时（例如点击后触发风控），快照前再自动处理一次。
    await this.maybeSolveVerification(tab);
    // 读取后台标签不应抢走用户当前正在看的页面。
    this.clearRefs(tab);
    await this.send(tab, "Runtime.evaluate", {
      expression: "document.querySelectorAll('[data-hl-ref]').forEach(function(el){delete el.dataset.hlRef;});",
    });

    let lines: string[] = [];
    try {
      const tree = await this.send<{ nodes?: Array<Record<string, unknown>> }>(
        tab,
        "Accessibility.getFullAXTree",
      );
      const nodes = tree.nodes ?? [];
      for (const node of nodes) {
        if (node.ignored === true) continue;
        const role = String((node.role as { value?: string } | undefined)?.value ?? "");
        const name = compact(String((node.name as { value?: string } | undefined)?.value ?? ""));
        if (!(INTERACTIVE_ROLES.has(role) || role === "heading") || !name) continue;
        const backendId = Number(node.backendDOMNodeId ?? 0);
        if (!Number.isFinite(backendId) || backendId <= 0) continue;
        const ref = `e${tab.refs.size + 1}`;
        tab.refs.set(ref, backendId);
        const flags = [
          this.axFlag(node, "disabled") ? "disabled" : "",
          this.axFlag(node, "checked") ? "checked" : "",
          this.axFlag(node, "expanded") ? "expanded" : "",
        ]
          .filter(Boolean)
          .join(" ");
        lines.push(`[${ref}] ${role}${flags ? ` ${flags}` : ""} "${name}"`);
        if (tab.refs.size >= 120) break;
      }
    } catch {
      lines = [];
    }

    if (lines.length === 0) {
      const fallback = await this.send<{ result?: { value?: Array<Record<string, unknown>> } }>(
        tab,
        "Runtime.evaluate",
        {
          expression: `(() => {
            const els = [...document.querySelectorAll(${JSON.stringify(ACTIONABLE_SELECTOR)})]
              .filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; })
              .slice(0, 100);
            return els.map((el, i) => {
              const ref = 'e' + (i + 1);
              el.dataset.hlRef = ref;
              var sensitive = el.type === 'password' || String(el.autocomplete || '').indexOf('one-time-code') >= 0;
              var name = sensitive ? '[hidden]' : String(el.getAttribute('aria-label') || el.value || el.textContent || '').trim().slice(0, 90);
              var value = sensitive ? '' : String(el.value || '').slice(0, 80);
              var flags = [];
              if (el.disabled) flags.push('disabled');
              if (el.checked) flags.push('checked');
              return {
                ref,
                tag: el.tagName.toLowerCase(),
                role: el.getAttribute('role') || el.tagName.toLowerCase(),
                name,
                value,
                flags,
              };
            });
          })()`,
          returnByValue: true,
        },
      );
      for (const item of fallback.result?.value ?? []) {
        const ref = String(item.ref ?? "");
        if (!ref) continue;
        tab.refSelectors.set(ref, `[data-hl-ref="${ref}"]`);
        const flags = Array.isArray(item.flags) ? (item.flags as string[]).join(" ") : "";
        const label = compact(String(item.name ?? ""));
        const value = compact(String(item.value ?? ""), 80);
        lines.push(
          `[${ref}] ${String(item.role ?? item.tag ?? "element")}${flags ? ` ${flags}` : ""} "${label}"${value && value !== label ? ` value="${value}"` : ""}`,
        );
      }
    }

    const textResult = await this.send<{ result?: { value?: string } }>(tab, "Runtime.evaluate", {
      expression: "document.body ? document.body.innerText.slice(0, 6000) : ''",
      returnByValue: true,
    });
    const state = this.state(tab.id);
    return {
      snapshot: redactSecrets(
        `url: ${state.url}\ntitle: ${state.title}\n\n` +
          (lines.length > 0 ? `可交互元素：\n${lines.join("\n")}\n\n` : "未识别到可交互元素（可直接用 selector 操作）\n\n") +
          `可见文本：\n${textResult.result?.value ?? ""}`,
      ),
      url: redactSecrets(state.url),
      title: state.title,
      ...(tab.verification ? { verification: tab.verification } : {}),
    };
  }

  private async resolveObject(
    tab: BrowserTab,
    ref?: string,
    selector?: string,
  ): Promise<{ objectId?: string } | null> {
    if (ref) {
      const backendNodeId = tab.refs.get(ref);
      if (backendNodeId) {
        const resolved = await this.send<{ object?: { objectId?: string } }>(tab, "DOM.resolveNode", {
          backendNodeId,
        });
        if (resolved.object?.objectId) return resolved.object;
      }
      const css = tab.refSelectors.get(ref);
      if (css) return await this.resolveSelector(tab, css);
    }
    if (selector) return await this.resolveSelector(tab, selector);
    return null;
  }

  private async resolveSelector(tab: BrowserTab, selector: string): Promise<{ objectId?: string } | null> {
    const document = await this.send<{ root?: { nodeId?: number } }>(tab, "DOM.getDocument", { depth: 0 });
    if (!document.root?.nodeId) return null;
    const found = await this.send<{ nodeId?: number }>(tab, "DOM.querySelector", {
      nodeId: document.root.nodeId,
      selector,
    });
    if (!found.nodeId) return null;
    const resolved = await this.send<{ object?: { objectId?: string } }>(tab, "DOM.resolveNode", {
      nodeId: found.nodeId,
    });
    return resolved.object ?? null;
  }

  private async callOn(
    tab: BrowserTab,
    objectId: string,
    functionDeclaration: string,
    args: Array<{ value: unknown }> = [],
  ): Promise<Record<string, unknown>> {
    const result = await this.send<{ result?: { value?: Record<string, unknown> } }>(
      tab,
      "Runtime.callFunctionOn",
      { objectId, functionDeclaration, arguments: args, returnByValue: true },
    );
    return result.result?.value ?? {};
  }

  private async clickCenter(tab: BrowserTab, objectId: string): Promise<boolean> {
    await this.callOn(
      tab,
      objectId,
      "function(){ if(this.scrollIntoView) this.scrollIntoView({block:'center',inline:'center'}); return {}; }",
    );
    try {
      const box = await this.send<{ model?: { content?: number[] } }>(tab, "DOM.getBoxModel", { objectId });
      const quad = box.model?.content;
      if (quad && quad.length >= 8) {
        const x = (quad[0] + quad[2] + quad[4] + quad[6]) / 4;
        const y = (quad[1] + quad[3] + quad[5] + quad[7]) / 4;
        for (const [type, buttons] of [
          ["mousePressed", 1],
          ["mouseReleased", 0],
        ] as const) {
          await this.send(tab, "Input.dispatchMouseEvent", {
            type,
            x,
            y,
            button: "left",
            buttons,
            clickCount: 1,
          });
        }
        return true;
      }
    } catch {
      // 没有布局盒模型时退回到 DOM click
    }
    return false;
  }

  async act(input: {
    action: "click" | "fill" | "press" | "scroll" | "select" | "hover";
    ref?: string;
    selector?: string;
    value?: string;
    key?: string;
    direction?: "up" | "down";
    deltaY?: number;
    tabId?: string;
    /** 由保管库解析出的值：允许填入敏感字段，且结果中不回显。 */
    secret?: boolean;
    /** 注入前复核目标来源（协议+主机+端口），避免解析后标签页已被导航到其它站点。 */
    expectedOrigin?: string;
  }): Promise<{ ok: boolean; detail: Record<string, unknown>; snapshot: string }> {
    const tab = this.requireTab(input.tabId);
    if (input.secret) {
      if (!input.expectedOrigin || !isHttpUrl(`${input.expectedOrigin}/`)) {
        throw new Error("缺少有效的凭证注入目标来源，拒绝注入");
      }
      let currentOrigin = "";
      try {
        currentOrigin = new URL(tab.view.webContents.getURL()).origin;
      } catch {
        currentOrigin = "";
      }
      if (currentOrigin !== input.expectedOrigin) {
        throw new Error(`目标标签页已离开 ${input.expectedOrigin}，拒绝注入凭证`);
      }
      if (currentOrigin.startsWith("http://") && !isLocalOrigin(currentOrigin)) {
        throw new Error("拒绝向 http 页面注入凭证，请使用 https 或本地开发地址");
      }
    }
    let object = await this.resolveObject(tab, input.ref, input.selector);
    // ref 过期（页面局部刷新/上一次快照被清空）时自动刷新一次快照再解析，避免低级失败
    if (!object?.objectId && input.ref) {
      try {
        await this.snapshot(tab.id);
        object = await this.resolveObject(tab, input.ref, input.selector);
      } catch {
        // 快照失败保持原错误语义
      }
    }
    let detail: Record<string, unknown> = {};

    if (input.action === "press") {
      if ((input.ref || input.selector) && !object?.objectId) {
        throw new Error("找不到目标元素：请重新 snapshot，或提供 selector");
      }
      if (object?.objectId) {
        await this.callOn(tab, object.objectId, "function(){ if(this.focus) this.focus(); return {}; }");
      }
      const descriptor = keyDescriptor(input.key || "Enter");
      const common: Record<string, unknown> = {
        key: descriptor.key,
        code: descriptor.code,
        windowsVirtualKeyCode: descriptor.vk,
        nativeVirtualKeyCode: descriptor.vk,
        modifiers: descriptor.modifiers,
      };
      await this.send(tab, "Input.dispatchKeyEvent", {
        type: "keyDown",
        ...common,
        ...(descriptor.text && descriptor.modifiers === 0 ? { text: descriptor.text } : {}),
      });
      await this.send(tab, "Input.dispatchKeyEvent", { type: "keyUp", ...common });
      detail = { pressed: input.key || "Enter" };
    } else if (input.action === "scroll" && !object?.objectId) {
      const amount = Number.isFinite(input.deltaY) ? Number(input.deltaY) : 600;
      const signed = input.direction === "up" ? -Math.abs(amount) : Math.abs(amount);
      await this.send(tab, "Runtime.evaluate", {
        expression: `window.scrollBy(0, ${signed});`,
      });
      detail = { scrolled: signed };
    } else if (!object?.objectId) {
      throw new Error("找不到目标元素：请重新 snapshot，或提供 selector");
    } else if (input.action === "click") {
      const trusted = await this.clickCenter(tab, object.objectId);
      detail = trusted
        ? { trusted: true }
        : await this.callOn(
            tab,
            object.objectId,
            `function(){ var el=this; if(el.scrollIntoView) el.scrollIntoView({block:'center'}); if(typeof el.click==='function') el.click(); return { tag:el.tagName, text:String(el.innerText||el.value||'').slice(0,120), href:el.href||'' }; }`,
          );
    } else if (input.action === "fill") {
      const prepared = await this.callOn(
        tab,
        object.objectId,
        `function(allowSensitive){ var el=this; var sensitive=el.type==='password' || String(el.autocomplete||'').indexOf('one-time-code')>=0; if(sensitive && !allowSensitive) return { blocked:true, reason:'password or one-time-code field; use browser_act.vaultRef or ask the user to enter it manually', tag:el.tagName }; if(el.focus) el.focus(); if(el.isContentEditable){ if(document.execCommand) document.execCommand('selectAll'); } else if(el.select) el.select(); else if(el.setSelectionRange && typeof el.value==='string') el.setSelectionRange(0, el.value.length); return { tag:el.tagName, contentEditable: !!el.isContentEditable }; }`,
        [{ value: input.secret === true }],
      );
      if (prepared.blocked === true) {
        detail = prepared;
      } else {
        await this.send(tab, "Input.insertText", { text: input.value ?? "" });
        detail = await this.callOn(
          tab,
          object.objectId,
          `function(hideValue){ var el=this; el.dispatchEvent(new Event('input',{bubbles:true})); el.dispatchEvent(new Event('change',{bubbles:true})); return hideValue ? { tag:el.tagName, filled:true } : { tag:el.tagName, value:String(el.value||el.textContent||'').slice(0,120) }; }`,
          [{ value: input.secret === true }],
        );
      }
    } else if (input.action === "select") {
      detail = await this.callOn(
        tab,
        object.objectId,
        `function(v){ var el=this; var matched=false; for(var i=0;i<el.options.length;i++){ var opt=el.options[i]; if(opt.value===v || opt.textContent.trim()===v){ el.selectedIndex=i; matched=true; break; } } if(!matched) return { matched:false, value:v }; el.dispatchEvent(new Event('input',{bubbles:true})); el.dispatchEvent(new Event('change',{bubbles:true})); return { matched:true, value:String(el.value||'') }; }`,
        [{ value: input.value ?? "" }],
      );
    } else if (input.action === "hover") {
      await this.callOn(
        tab,
        object.objectId,
        "function(){ if(this.scrollIntoView) this.scrollIntoView({block:'center'}); return {}; }",
      );
      const box = await this.send<{ model?: { content?: number[] } }>(tab, "DOM.getBoxModel", {
        objectId: object.objectId,
      });
      const quad = box.model?.content;
      if (quad && quad.length >= 8) {
        const x = (quad[0] + quad[2] + quad[4] + quad[6]) / 4;
        const y = (quad[1] + quad[3] + quad[5] + quad[7]) / 4;
        await this.send(tab, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
        detail = { hovered: true };
      } else {
        detail = { hovered: false };
      }
    } else {
      detail = await this.callOn(
        tab,
        object.objectId,
        "function(){ this.scrollIntoView({block:'center'}); return { tag:this.tagName }; }",
      );
    }

    const snap = await this.snapshot(tab.id);
    let snapshot = snap.snapshot;
    if (input.secret && input.value) {
      snapshot = snapshot.split(input.value).join("[redacted]");
    }
    return { ok: detail.blocked !== true, detail, snapshot };
  }

  async read(input: {
    selector?: string;
    maxChars?: number;
    tabId?: string;
  }): Promise<{ text: string; url: string; title: string }> {
    const tab = this.requireTab(input.tabId);
    const maxChars = Math.min(Math.max(input.maxChars ?? 8000, 200), 50000);
    const expression = `(() => {
      var el = ${input.selector ? `document.querySelector(${JSON.stringify(input.selector)})` : "document.body"};
      if (!el) return '';
      if (el.type === 'password' || String(el.autocomplete || '').indexOf('one-time-code') >= 0) return '[hidden]';
      return String(el.innerText || el.value || '').slice(0, ${maxChars});
    })()`;
    const result = await this.send<{ result?: { value?: string } }>(tab, "Runtime.evaluate", {
      expression,
      returnByValue: true,
    });
    const state = this.state(tab.id);
    return {
      text: redactSecrets(result.result?.value ?? ""),
      url: redactSecrets(state.url),
      title: state.title,
    };
  }

  async screenshot(input: {
    tabId?: string;
    fullPage?: boolean;
  }): Promise<{ data: string; url: string; title: string; width: number; height: number }> {
    const tab = this.requireTab(input.tabId);
    const viewport = await this.send<{ result?: { value?: number[] } }>(tab, "Runtime.evaluate", {
      expression: "[window.innerWidth, window.innerHeight]",
      returnByValue: true,
    });
    let width = Number(viewport.result?.value?.[0] ?? 0);
    let height = Number(viewport.result?.value?.[1] ?? 0);
    let clip: Record<string, number> | undefined;
    if (input.fullPage) {
      const metrics = await this.send<{
        cssContentSize?: { width?: number; height?: number };
        contentSize?: { width?: number; height?: number };
      }>(tab, "Page.getLayoutMetrics");
      const size = metrics.cssContentSize ?? metrics.contentSize;
      width = Math.max(1, Math.min(Math.round(size?.width ?? width), 8000));
      height = Math.max(1, Math.min(Math.round(size?.height ?? height), 8000));
      clip = { x: 0, y: 0, width, height, scale: 1 };
    }
    const captured = await this.send<{ data?: string }>(tab, "Page.captureScreenshot", {
      format: "png",
      fromSurface: true,
      captureBeyondViewport: Boolean(input.fullPage),
      ...(clip ? { clip } : {}),
    });
    if (!captured.data) throw new Error("浏览器截图失败：没有返回图片数据");
    const state = this.state(tab.id);
    return {
      data: captured.data,
      url: redactSecrets(state.url),
      title: state.title,
      width,
      height,
    };
  }

  async wait(input: {
    selector?: string;
    text?: string;
    timeoutMs?: number;
    tabId?: string;
  }): Promise<{ ok: boolean; snapshot: string }> {
    const tab = this.requireTab(input.tabId);
    const timeoutMs = Math.min(Math.max(input.timeoutMs ?? 8000, 100), 30_000);
    await this.maybeSolveVerification(tab);
    const deadline = Date.now() + timeoutMs;
    const selector = input.selector ? JSON.stringify(input.selector) : "null";
    const text = input.text ? JSON.stringify(input.text) : "null";
    while (Date.now() < deadline) {
      const result = await this.send<{ result?: { value?: boolean } }>(tab, "Runtime.evaluate", {
        expression: `(() => {
          if (!${selector}) return document.readyState === 'complete';
          var el = document.querySelector(${selector});
          if (!el) return false;
          if (!${text}) return true;
          return String(el.innerText || el.value || '').indexOf(${text}) >= 0;
        })()`,
        returnByValue: true,
      });
      if (result.result?.value) return { ok: true, snapshot: (await this.snapshot(tab.id)).snapshot };
      await delay(200);
    }
    throw new Error(`等待条件超时（${timeoutMs}ms）`);
  }

  observe(tabId?: string): BrowserObserveResult {
    const tab = this.requireTab(tabId);
    return {
      console: tab.consoleLines.splice(0),
      network: tab.networkLines.splice(0),
    };
  }

  private snapshotRefsFromText(snapshot: string): BrowserSnapshotRef[] {
    const refs: BrowserSnapshotRef[] = [];
    const linePattern = /^\[(e\d+)\]\s+([a-z]+)((?:\s+[a-z]+)*)\s+"([^"]*)"/i;
    for (const line of snapshot.split("\n")) {
      const match = linePattern.exec(line.trim());
      if (!match) continue;
      refs.push({
        ref: match[1] ?? "",
        role: match[2] ?? "",
        name: match[4] ?? "",
        flags: (match[3] ?? "").trim().split(/\s+/).filter(Boolean),
      });
    }
    return refs.filter((item) => item.ref && item.role);
  }

  async snapshotV2(tabId?: string): Promise<BrowserSnapshotView> {
    const tab = this.requireTab(tabId);
    const snapshot = await this.snapshot(tab.id);
    return {
      version: ++this.snapshotVersion,
      pageId: tab.id,
      url: snapshot.url,
      title: snapshot.title,
      text: snapshot.snapshot,
      refs: this.snapshotRefsFromText(snapshot.snapshot),
      truncated: snapshot.snapshot.length >= 16_000,
    };
  }

  eventsForTab(tabId?: string): BrowserEvent[] {
    const tab = this.requireTab(tabId);
    const observed = this.observe(tab.id);
    return [
      ...observed.console.map((message) => ({
        type: "console" as const,
        pageId: tab.id,
        level: message.startsWith("[") ? (message.slice(1, message.indexOf("]")) || "info") : "info",
        message,
      })),
      ...observed.network.map((line) => ({
        type: "network" as const,
        pageId: tab.id,
        status: Number.parseInt(line, 10) || 0,
        url: line,
      })),
    ];
  }

  createSpace(input: { name?: string; persistent?: boolean; profileId?: string }, caller: { botId?: string; turnId?: string }): BrowserSpaceView {
    const space: BrowserSpace = {
      id: `s${++this.spaceSeq}`,
      name: input.name,
      ownerBotId: caller.botId ?? "default",
      ...(caller.turnId ? { ownerTurnId: caller.turnId } : {}),
      status: "idle",
      persistent: input.persistent === true,
      ...(input.profileId ? { profileId: input.profileId } : {}),
      tabs: new Map(),
      tabOrder: [],
      activeTabId: "",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    this.spaces.set(space.id, space);
    this.activateSpace(space.id);
    this.pushState();
    return this.spaceView(space);
  }

  listSpaces(caller: { botId?: string }): BrowserSpaceView[] {
    return [...this.spaces.values()]
      .filter((space) => !caller.botId || space.ownerBotId === "default" || space.ownerBotId === caller.botId)
      .map((space) => this.spaceView(space));
  }

  selectSpace(spaceId: string): BrowserState {
    this.activateSpace(spaceId);
    return this.state();
  }

  pauseSpace(spaceId: string): boolean {
    this.setSpaceStatus(spaceId, "paused");
    return true;
  }

  resumeSpace(spaceId: string): boolean {
    this.setSpaceStatus(spaceId, "running");
    return true;
  }

  takeoverSpace(spaceId: string): boolean {
    const space = this.activateSpace(spaceId);
    if (!this.open) this.show();
    this.setSpaceStatus(space.id, "waiting_human");
    return true;
  }

  closeSpace(spaceId: string, caller: { botId?: string }): boolean {
    const space = this.spaces.get(spaceId);
    if (!space) throw new Error(`找不到浏览器 Space：${spaceId}`);
    if (spaceId === DEFAULT_SPACE_ID) throw new Error("默认 Space 不能关闭");
    if (caller.botId && space.ownerBotId !== caller.botId && space.ownerBotId !== "default") {
      throw new Error(`无权关闭其他 Bot 的 Space：${spaceId}`);
    }
    for (const tab of [...space.tabs.values()]) this.destroyTab(tab);
    space.tabs.clear();
    space.tabOrder = [];
    space.activeTabId = "";
    space.status = "closed";
    this.spaces.delete(spaceId);
    if (this.currentSpaceId === spaceId) {
      this.currentSpaceId = DEFAULT_SPACE_ID;
      const fallback = this.ensureDefaultSpace();
      if (!fallback.activeTabId) this.createTab();
      else this.selectTab(fallback.activeTabId);
    }
    this.pushState();
    return true;
  }

  private setSpaceStatus(spaceId: string, status: BrowserSpaceStatus): BrowserSpaceView {
    const space = this.spaces.get(spaceId);
    if (!space) throw new Error(`找不到浏览器 Space：${spaceId}`);
    space.status = status;
    space.updatedAt = Date.now();
    this.pushState();
    return this.spaceView(space);
  }

  private async waitForSpaceRunnable(spaceId: string, timeoutMs: number): Promise<BrowserSpace> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const space = this.spaces.get(spaceId);
      if (!space || space.status === "closed") throw new Error(`Space ${spaceId} 已关闭`);
      if (space.status === "idle" || space.status === "running") {
        if (space.status === "idle") {
          space.status = "running";
          space.updatedAt = Date.now();
          this.pushState();
        }
        return space;
      }
      await delay(200);
    }
    throw new Error(`Space ${spaceId} 等待继续执行超时`);
  }

  async exportStorage(tabId?: string): Promise<BrowserStorageState> {
    const tab = this.requireTab(tabId);
    const result = await this.send<{ cookies?: Array<Record<string, unknown>> }>(tab, "Storage.getCookies", {});
    return { cookies: result.cookies ?? [] };
  }

  async importStorage(state: BrowserStorageState, tabId?: string): Promise<boolean> {
    const tab = this.requireTab(tabId);
    const cookies = Array.isArray(state.cookies) ? state.cookies : [];
    if (cookies.length > 0) {
      await this.send(tab, "Storage.setCookies", { cookies });
    }
    return true;
  }

  private scriptTarget(payload: Record<string, unknown>): { ref?: string; selector?: string } {
    const raw = payload.ref ?? payload.selector;
    if (typeof raw !== "string") return {};
    return /^e\d+$/.test(raw) ? { ref: raw } : { selector: raw };
  }

  private async answerScriptBinding(
    tab: BrowserTab,
    session: ScriptSession,
    callId: string,
    ok: boolean,
    value: unknown,
  ): Promise<void> {
    const expression = ok
      ? `globalThis.__hlResolve(${JSON.stringify(callId)}, ${JSON.stringify(JSON.stringify(value ?? null))})`
      : `globalThis.__hlReject(${JSON.stringify(callId)}, ${JSON.stringify(String(value ?? "browser helper failed"))})`;
    await this.send(tab, "Runtime.evaluate", {
      expression,
      returnByValue: true,
      ...(session.executionContextId ? { executionContextId: session.executionContextId } : {}),
    });
  }

  private async runScriptHelper(
    tab: BrowserTab,
    session: ScriptSession,
    action: string,
    payload: Record<string, unknown>,
  ): Promise<unknown> {
    await this.waitForSpaceRunnable(session.spaceId, session.timeoutMs);
    const target = this.scriptTarget(payload);
    const requireWrite = (): void => {
      if (session.risk === "read") throw new Error("read 风险脚本禁止写操作");
    };
    switch (action) {
      case "goto": {
        const url = String(payload.url ?? "");
        const targetSpaceId = typeof payload.spaceId === "string" ? payload.spaceId : undefined;
        if (targetSpaceId && targetSpaceId !== tab.spaceId) {
          const space = this.spaces.get(targetSpaceId);
          if (!space) throw new Error(`找不到浏览器 Space：${targetSpaceId}`);
          const targetTab = space.tabs.get(space.activeTabId) ?? tab;
          await this.navigate(url, targetTab.id);
          return this.pageView(targetTab);
        }
        await this.navigate(url, tab.id);
        return this.pageView(tab);
      }
      case "snapshot":
        return await this.snapshotV2(tab.id);
      case "read":
        return await this.read({
          ...(typeof payload.selector === "string" ? { selector: payload.selector } : {}),
          ...(typeof payload.maxChars === "number" ? { maxChars: payload.maxChars } : {}),
          tabId: tab.id,
        });
      case "click":
        requireWrite();
        return await this.act({ action: "click", ...target, tabId: tab.id });
      case "fill":
        requireWrite();
        return await this.act({ action: "fill", ...target, value: String(payload.value ?? ""), tabId: tab.id });
      case "fillVault": {
        requireWrite();
        const placeholder = String(payload.placeholder ?? "");
        const binding = session.vaultValues.find((item) => item.placeholder === placeholder);
        if (!binding) throw new Error("未知的 vault 占位符");
        return await this.act({ action: "fill", ...target, value: binding.value, secret: true, tabId: tab.id });
      }
      case "press":
        requireWrite();
        return await this.act({ action: "press", ...target, key: String(payload.key ?? "Enter"), tabId: tab.id });
      case "select":
        requireWrite();
        return await this.act({ action: "select", ...target, value: String(payload.value ?? ""), tabId: tab.id });
      case "scroll":
        requireWrite();
        return await this.act({
          action: "scroll",
          ...(payload.direction === "up" ? { direction: "up" as const } : {}),
          ...(typeof payload.deltaY === "number" ? { deltaY: payload.deltaY } : {}),
          tabId: tab.id,
        });
      case "hover":
        requireWrite();
        return await this.act({ action: "hover", ...target, tabId: tab.id });
      case "wait":
        return await this.wait({
          ...(typeof payload.selector === "string" ? { selector: payload.selector } : {}),
          ...(typeof payload.text === "string" ? { text: payload.text } : {}),
          ...(typeof payload.timeoutMs === "number" ? { timeoutMs: payload.timeoutMs } : {}),
          tabId: tab.id,
        });
      case "capture": {
        const shot = await this.screenshot({
          tabId: tab.id,
          fullPage: payload.fullPage === true,
        });
        return {
          width: shot.width,
          height: shot.height,
          bytes: Buffer.from(shot.data, "base64").length,
        };
      }
      case "evaluate": {
        if (!session.allowMainWorld) throw new Error("page.evaluate 需要 allowMainWorld=true");
        const evaluated = await this.send<{
          result?: { value?: unknown };
          exceptionDetails?: { text?: string; exception?: { description?: string } };
        }>(tab, "Runtime.evaluate", {
          expression: String(payload.expression ?? ""),
          awaitPromise: true,
          returnByValue: true,
        });
        if (evaluated.exceptionDetails) {
          throw new Error(
            evaluated.exceptionDetails.exception?.description ??
              evaluated.exceptionDetails.text ??
              "evaluate 执行失败",
          );
        }
        return evaluated.result?.value ?? null;
      }
      case "cdp": {
        if (!session.allowCdp) throw new Error("page.cdp 需要 allowCdp=true");
        const method = String(payload.method ?? "");
        if (!SCRIPT_CDP_ALLOWLIST.has(method) && !session.cdpMethods.has(method)) {
          throw new Error(`CDP 方法未授权：${method}`);
        }
        return await this.send(tab, method, (payload.params ?? {}) as Record<string, unknown>);
      }
      case "space": {
        const wanted = String(payload.space ?? "");
        const found =
          this.spaces.get(wanted) ?? [...this.spaces.values()].find((space) => space.name === wanted);
        if (!found) throw new Error(`找不到浏览器 Space：${wanted}`);
        this.activateSpace(found.id);
        return this.spaceView(found);
      }
      case "handoff":
        return await this.handoff(String(payload.reason ?? "需要人工操作"), session.spaceId);
      case "title":
        return this.state(tab.id).title;
      case "url":
        return this.state(tab.id).url;
      default:
        throw new Error(`未知的脚本 helper：${action}`);
    }
  }

  async runScript(input: {
    scriptId?: string;
    script?: string;
    spaceId?: string;
    pageId?: string;
    timeoutMs?: number;
    risk?: string;
    allowMainWorld?: boolean;
    allowCdp?: boolean;
    cdpMethods?: string[];
    vaultValues?: Array<{ placeholder: string; value: string }>;
  }): Promise<{
    ok: boolean;
    content: string;
    data?: unknown;
    snapshot?: BrowserSnapshotView;
    error?: { code: string; message: string };
    meta?: Record<string, unknown>;
  }> {
    const scriptId = String(input.scriptId ?? `js-${Date.now()}`);
    const scriptText = String(input.script ?? "");
    const timeoutMs = Math.min(Math.max(Number(input.timeoutMs ?? 60_000) || 60_000, 1_000), 300_000);
    const risk: "read" | "write" = input.risk === "read" ? "read" : "write";
    const allowMainWorld = input.allowMainWorld === true;
    const allowCdp = input.allowCdp === true;
    const cdpMethods = new Set(
      Array.isArray(input.cdpMethods) ? input.cdpMethods.filter((item) => typeof item === "string") : [],
    );
    const vaultValues = Array.isArray(input.vaultValues)
      ? input.vaultValues.filter(
          (item): item is { placeholder: string; value: string } =>
            Boolean(item && typeof item.placeholder === "string" && typeof item.value === "string"),
        )
      : [];
    let session: ScriptSession | null = null;
    let timer: NodeJS.Timeout | undefined;
    try {
      if (input.spaceId) this.activateSpace(input.spaceId);
      const tab = input.pageId ? this.requireTab(input.pageId) : this.ensureTab();
      if (tab.spaceId !== this.currentSpaceId) this.activateSpace(tab.spaceId);
      await this.waitForSpaceRunnable(tab.spaceId, timeoutMs);

      const frameTree = await this.send<{ frameTree?: { frame?: { id?: string } } }>(
        tab,
        "Page.getFrameTree",
        {},
      );
      const frameId = frameTree.frameTree?.frame?.id;
      let executionContextId: number | undefined;
      if (!allowMainWorld) {
        if (!frameId) throw new Error("无法创建 isolated world：找不到主 frame");
        const world = await this.send<{ executionContextId?: number }>(tab, "Page.createIsolatedWorld", {
          frameId,
          worldName: `hl-script-${scriptId}`,
          grantUniversalAccess: false,
        });
        executionContextId = world.executionContextId;
        if (!executionContextId) throw new Error("无法创建 isolated world：缺少执行上下文");
      }

      const bindingName = `__hlInvoke_${scriptId.replace(/[^A-Za-z0-9_]/g, "_")}`;
      await this.send(tab, "Runtime.addBinding", {
        name: bindingName,
        ...(executionContextId ? { executionContextId } : {}),
      });

      const currentSession: ScriptSession = {
        scriptId,
        tabId: tab.id,
        spaceId: tab.spaceId,
        timeoutMs,
        executionContextId,
        bindingName,
        risk,
        allowMainWorld,
        allowCdp,
        cdpMethods,
        vaultValues,
        listener: () => undefined,
      };
      currentSession.listener = (_event: unknown, method: string, params: unknown): void => {
        if (method !== "Runtime.bindingCalled") return;
        const data = (params ?? {}) as { name?: string; payload?: string };
        if (data.name !== bindingName || typeof data.payload !== "string") return;
        let callId = "";
        let action = "";
        let payload: Record<string, unknown> = {};
        try {
          const decoded = JSON.parse(data.payload) as unknown;
          const parsed = (Array.isArray(decoded) ? decoded[0] : decoded) as {
            callId?: string;
            action?: string;
            payload?: unknown;
          };
          callId = String(parsed.callId ?? "");
          action = String(parsed.action ?? "");
          if (parsed.payload && typeof parsed.payload === "object" && !Array.isArray(parsed.payload)) {
            payload = parsed.payload as Record<string, unknown>;
          }
        } catch {
          return;
        }
        if (!callId || !action) return;
        void this.runScriptHelper(tab, currentSession, action, payload).then(
          (value) => void this.answerScriptBinding(tab, currentSession, callId, true, value).catch(() => undefined),
          (error: unknown) =>
            void this.answerScriptBinding(tab, currentSession, callId, false, errorMessage(error)).catch(
              () => undefined,
            ),
        );
      };
      session = currentSession;
      this.scriptSessions.set(scriptId, currentSession);
      tab.view.webContents.debugger.on("message", currentSession.listener);

      const secrets = vaultValues.map((item) => item.value);
      const expression = `${scriptHelperSource(bindingName, scriptId)}\n(async () => {\n${scriptText}\n})()`;
      const startedAt = Date.now();
      const evaluatePromise = this.send<{
        result?: { value?: unknown };
        exceptionDetails?: { text?: string; exception?: { description?: string } };
      }>(tab, "Runtime.evaluate", {
        expression,
        awaitPromise: true,
        returnByValue: true,
        userGesture: true,
        timeout: timeoutMs,
        ...(executionContextId ? { executionContextId } : {}),
      });
      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          void this.send(tab, "Runtime.terminateExecution", {}).catch(() => undefined);
          reject(new Error(`脚本执行超时（${timeoutMs}ms）`));
        }, timeoutMs);
      });
      const evaluated = await Promise.race([evaluatePromise, timeoutPromise]);
      if (evaluated.exceptionDetails) {
        throw new Error(
          evaluated.exceptionDetails.exception?.description ??
            evaluated.exceptionDetails.text ??
            "脚本执行异常",
        );
      }
      const redacted = redactScriptValue(evaluated.result?.value ?? null, secrets);
      let data = redacted;
      let truncated = false;
      try {
        const serialized = JSON.stringify(redacted);
        if (serialized.length > 50_000) {
          data = serialized.slice(0, 50_000);
          truncated = true;
        }
      } catch {
        data = "[unserializable result]";
      }
      let snapshot: BrowserSnapshotView | undefined;
      try {
        snapshot = await this.snapshotV2(tab.id);
      } catch {
        snapshot = undefined;
      }
      return {
        ok: true,
        content: "脚本执行完成",
        data,
        ...(snapshot ? { snapshot } : {}),
        meta: {
          scriptId,
          durationMs: Date.now() - startedAt,
          truncated,
          spaceId: tab.spaceId,
          pageId: tab.id,
        },
      };
    } catch (caught) {
      const message = errorMessage(caught);
      return {
        ok: false,
        content: message,
        error: { code: "BROWSER_SCRIPT_FAILED", message },
      };
    } finally {
      if (timer) clearTimeout(timer);
      if (session) {
        const tab = this.tabs.get(session.tabId) ?? this.findTab(session.tabId)?.tab;
        if (tab) {
          try {
            tab.view.webContents.debugger.removeListener("message", session.listener);
          } catch {
            // renderer 已销毁时忽略
          }
          try {
            await this.send(tab, "Runtime.removeBinding", { name: session.bindingName });
          } catch {
            // renderer 已销毁时忽略
          }
        }
        this.scriptSessions.delete(scriptId);
      }
    }
  }

  async cancelScript(scriptId: string): Promise<boolean> {
    const session = this.scriptSessions.get(scriptId);
    if (!session) return false;
    const tab = this.tabs.get(session.tabId) ?? this.findTab(session.tabId)?.tab;
    if (!tab) return false;
    try {
      await this.send(tab, "Runtime.terminateExecution", {});
      return true;
    } catch {
      return false;
    }
  }

  async handoff(reason: string, spaceId?: string): Promise<{ ok: boolean; id: string; reason: string }> {
    if (!this.window || this.window.isDestroyed()) throw new Error("主窗口尚未就绪");
    const space = spaceId ? this.spaces.get(spaceId) : this.currentSpace;
    if (!space) throw new Error(`找不到浏览器 Space：${spaceId}`);
    if (space.id !== this.currentSpaceId) this.activateSpace(space.id);
    if (!this.open) this.show();
    if (!this.activeTab()) throw new Error("浏览器面板未打开，无法交接");
    if (this.pendingHandoff) throw new Error("已有等待中的交接，请先完成或取消");
    const id = `h${++this.handoffSeq}`;
    space.status = "waiting_human";
    space.updatedAt = Date.now();
    this.pushState();
    this.window.webContents.send("hl:browser-handoff", { id, reason } satisfies BrowserHandoff);
    return await new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingHandoff = null;
        space.status = "running";
        space.updatedAt = Date.now();
        this.pushState();
        resolve({ ok: false, id, reason: "交接超时（5 分钟）" });
      }, 5 * 60 * 1000);
      this.pendingHandoff = { id, spaceId: space.id, resolve, timer };
    });
  }

  private finishHandoff(id: string, ok: boolean, reason: string): boolean {
    const pending = this.pendingHandoff;
    if (!pending || (id && pending.id !== id)) return false;
    clearTimeout(pending.timer);
    this.pendingHandoff = null;
    const space = this.spaces.get(pending.spaceId);
    if (space) {
      space.status = ok ? "running" : "paused";
      space.updatedAt = Date.now();
    }
    this.pushState();
    pending.resolve({ ok, id: pending.id, reason });
    return true;
  }

  resolveHandoff(id: string): boolean {
    return this.finishHandoff(id, true, "用户已确认");
  }

  cancelHandoff(id?: string): boolean {
    return this.finishHandoff(id ?? "", false, "用户已取消");
  }

  async invoke(method: string, args: Record<string, unknown> = {}): Promise<unknown> {
    const tabId = typeof args.tabId === "string" ? args.tabId : undefined;
    const pageId = typeof args.pageId === "string" ? args.pageId : undefined;
    const spaceId = typeof args.spaceId === "string" ? args.spaceId : undefined;
    const idArg = typeof args.id === "string" ? args.id : tabId;
    const caller = callerOf(args);
    switch (method) {
      case "space.create":
        return this.createSpace(
          {
            ...(typeof args.name === "string" ? { name: args.name } : {}),
            persistent: args.persistent === true,
            ...(typeof args.profileId === "string" ? { profileId: args.profileId } : {}),
          },
          caller,
        );
      case "space.list":
        return this.listSpaces(caller);
      case "space.select":
        return this.selectSpace(String(args.spaceId ?? ""));
      case "space.close":
        return this.closeSpace(String(args.spaceId ?? ""), caller);
      case "space.pause":
        return this.setSpaceStatus(String(args.spaceId ?? ""), "paused");
      case "space.resume":
        return this.setSpaceStatus(String(args.spaceId ?? ""), "running");
      case "space.takeover": {
        const space = this.activateSpace(String(args.spaceId ?? ""));
        if (!this.open) this.show();
        return this.setSpaceStatus(space.id, "waiting_human");
      }
      case "page.open": {
        if (spaceId) this.activateSpace(spaceId);
        const url = String(args.url ?? "");
        if (args.newTab === true && pageId) throw new Error("newTab 和 pageId 不能同时使用");
        const tab = args.newTab === true ? this.createTab() : pageId ? this.requireTab(pageId) : this.ensureTab();
        if (tab.spaceId !== this.currentSpaceId) this.activateSpace(tab.spaceId);
        await this.navigate(url, tab.id);
        return this.pageView(tab);
      }
      case "snapshot.v2":
        return await this.snapshotV2(pageId);
      case "events.read": {
        let targetId = pageId;
        if (!targetId && spaceId) targetId = this.spaces.get(spaceId)?.activeTabId;
        return this.eventsForTab(targetId);
      }
      case "storage.export":
        return await this.exportStorage(pageId);
      case "storage.import":
        return await this.importStorage((args.state ?? {}) as BrowserStorageState, pageId);
      case "script.run":
        return await this.runScript(args as Parameters<BrowserController["runScript"]>[0]);
      case "script.cancel":
        return await this.cancelScript(String(args.scriptId ?? ""));
      case "open": {
        const url = String(args.url ?? "");
        if (args.newTab === true && tabId) throw new Error("newTab 和 tabId 不能同时使用");
        if (args.newTab === true) {
          const tab = this.createTab();
          return await this.navigate(url, tab.id);
        }
        return await this.navigate(url, tabId);
      }
      case "tabs": {
        const action = String(args.action ?? "list");
        if (action === "new") this.newTab(args.url === undefined ? undefined : String(args.url));
        else if (action === "select") this.selectTab(String(idArg ?? ""));
        else if (action === "close") this.closeTab(String(idArg ?? ""));
        return this.state().tabs;
      }
      case "newTab":
        return this.newTab(args.url === undefined ? undefined : String(args.url));
      case "selectTab":
        return this.selectTab(String(idArg ?? ""));
      case "closeTab":
        return this.closeTab(String(idArg ?? ""));
      case "back":
        return this.back(tabId);
      case "forward":
        return this.forward(tabId);
      case "reload":
        return this.reload(tabId);
      case "openExternal":
        return await this.openExternal(String(args.url ?? ""));
      case "state":
        return this.state(tabId);
      case "snapshot":
        return await this.snapshot(tabId);
      case "act":
        return await this.act(args as Parameters<BrowserController["act"]>[0]);
      case "screenshot":
        return await this.screenshot(args as Parameters<BrowserController["screenshot"]>[0]);
      case "read":
        return await this.read(args as Parameters<BrowserController["read"]>[0]);
      case "wait":
        return await this.wait(args as Parameters<BrowserController["wait"]>[0]);
      case "observe":
        return this.observe(tabId);
      case "handoff":
        return await this.handoff(String(args.reason ?? "需要人工操作"), spaceId);
      case "handoff.resolve":
        return this.resolveHandoff(String(idArg ?? ""));
      case "handoffCancel":
      case "handoff.cancel":
        return this.cancelHandoff(idArg);
      default:
        throw new Error(`未知的浏览器方法：${method}`);
    }
  }
}

export const browserController = new BrowserController();

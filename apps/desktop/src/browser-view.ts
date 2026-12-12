import {
  session,
  shell,
  WebContentsView,
  type BrowserWindow,
  type ProxyConfig,
  type WebContents,
} from "electron";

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
 * HL_BROWSER_PROXY：direct（默认，保持原有直连行为）/ system / auto / http(s) 或 socks 代理地址 / Chromium 规则串。
 * 本地开发地址始终绕过代理。
 */
function browserProxyConfig(): ProxyConfig {
  const raw = (process.env.HL_BROWSER_PROXY ?? "direct").trim();
  if (!raw || raw.toLowerCase() === "direct") return { mode: "direct" };
  const extra = process.env.HL_BROWSER_PROXY_BYPASS?.trim();
  const proxyBypassRules = extra ? `<local>,127.0.0.1,${extra}` : "<local>,127.0.0.1";
  const lower = raw.toLowerCase();
  if (lower === "system") return { mode: "system", proxyBypassRules };
  if (lower === "auto" || lower === "autodetect") return { mode: "auto_detect", proxyBypassRules };
  if (/[=;]/.test(raw)) return { mode: "fixed_servers", proxyRules: raw, proxyBypassRules };
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`HL_BROWSER_PROXY 不是有效地址：${raw}`);
  }
  if (!["http:", "https:", "socks4:", "socks5:"].includes(parsed.protocol)) {
    throw new Error(`HL_BROWSER_PROXY 不支持的协议：${parsed.protocol}`);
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

const SENSITIVE_PATTERN =
  /(authorization|api[-_]?key|token|password|passwd|secret|otp|one[-_]?time[-_]?code)([=:]\s*)([^\s&,;"']+)/gi;

function redact(value: string): string {
  return value
    .replace(SENSITIVE_PATTERN, (_match, key: string, separator: string) => `${key}${separator}[redacted]`)
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]");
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
  private window: BrowserWindow | null = null;
  private tabs = new Map<string, BrowserTab>();
  private tabOrder: string[] = [];
  private activeTabId = "";
  private attachedTab: BrowserTab | null = null;
  private tabSeq = 0;
  private bounds: BrowserBounds = { x: 0, y: 0, width: 0, height: 0 };
  private open = false;
  private pendingHandoff: {
    id: string;
    resolve: (result: { ok: boolean; id: string; reason: string }) => void;
    timer: NodeJS.Timeout;
  } | null = null;
  private handoffSeq = 0;

  private get browserSession(): ReturnType<typeof session.fromPartition> {
    if (!this.browserSessionRef) {
      this.browserSessionRef = session.fromPartition("persist:hl-browser");
    }
    return this.browserSessionRef;
  }

  /** 默认直连以保持原有行为；HL_BROWSER_PROXY 可切到系统代理或指定代理服务器。 */
  private async ensureProxyConfigured(): Promise<void> {
    if (!this.proxyReady) {
      const config = browserProxyConfig();
      this.proxyReady = this.browserSession.setProxy(config).catch((caught: unknown) => {
        this.proxyReady = null;
        throw caught;
      });
    }
    await this.proxyReady;
  }

  bindWindow(win: BrowserWindow): void {
    this.window = win;
  }

  unbindWindow(win: BrowserWindow): void {
    if (this.window === win) this.window = null;
    for (const tab of [...this.tabs.values()]) this.destroyTab(tab);
    this.tabs.clear();
    this.tabOrder = [];
    this.activeTabId = "";
    this.attachedTab = null;
    this.open = false;
    const pending = this.pendingHandoff;
    if (pending) {
      clearTimeout(pending.timer);
      this.pendingHandoff = null;
      pending.resolve({ ok: false, id: pending.id, reason: "浏览器面板已关闭" });
    }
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
    };
    this.wire(tab);
    this.tabs.set(tab.id, tab);
    this.tabOrder.push(tab.id);
    this.selectTab(tab.id);
    if (url) void this.loadTab(tab, url).catch((caught: unknown) => this.setTabError(tab, caught));
    return tab;
  }

  private ensureTab(): BrowserTab {
    const active = this.activeTab();
    if (active) return active;
    return this.createTab();
  }

  private activeTab(): BrowserTab | null {
    return (this.activeTabId && this.tabs.get(this.activeTabId)) || null;
  }

  private requireTab(tabId?: string): BrowserTab {
    if (tabId) {
      const tab = this.tabs.get(tabId);
      if (!tab) throw new Error(`找不到标签页 ${tabId}`);
      return tab;
    }
    return this.ensureTab();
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
      tab.consoleLines.push(`[${level}] ${redact(compact(message, 300))} (${compact(source)}:${line})`);
    });
  }

  private setTabError(tab: BrowserTab, error: unknown): void {
    tab.error = errorMessage(error);
    tab.loading = false;
    this.pushState();
  }

  private async attachDebugger(tab: BrowserTab): Promise<void> {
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
              `${data.response.status ?? 0} ${redact(compact(data.response.url ?? "", 180))}`,
            );
          }
          if (method === "Network.loadingFailed") {
            if (tab.networkLines.length >= 300) tab.networkLines.shift();
            tab.networkLines.push(`FAILED ${redact(compact(JSON.stringify(data), 180))}`);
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
  }

  state(tabId?: string): BrowserState {
    const tab = tabId ? this.tabs.get(tabId) ?? null : this.activeTab();
    return {
      url: tab?.url ?? "",
      title: tab?.title ?? "新标签页",
      loading: tab?.loading ?? false,
      canGoBack: tab?.canGoBack ?? false,
      canGoForward: tab?.canGoForward ?? false,
      open: this.open,
      tabs: this.tabOrder
        .map((id) => this.tabs.get(id))
        .filter((item): item is BrowserTab => Boolean(item))
        .map((item) => ({
          id: item.id,
          title: item.title,
          url: item.url,
          loading: item.loading,
          canGoBack: item.canGoBack,
          canGoForward: item.canGoForward,
          active: item.id === this.activeTabId,
        })),
      activeTabId: this.activeTabId,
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
    const tab = this.tabs.get(id);
    if (!tab) throw new Error(`找不到标签页 ${id}`);
    if (!this.window || this.window.isDestroyed()) throw new Error("主窗口尚未就绪");
    if (this.attachedTab !== tab) {
      if (this.attachedTab) {
        try {
          this.window.contentView.removeChildView(this.attachedTab.view);
        } catch {
          // 窗口正在销毁时忽略
        }
        this.attachedTab.attached = false;
      }
      this.window.contentView.addChildView(tab.view);
      tab.attached = true;
      this.attachedTab = tab;
    }
    this.activeTabId = id;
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
    const tab = this.tabs.get(id);
    if (!tab) throw new Error(`找不到标签页 ${id}`);
    this.destroyTab(tab);
    this.tabs.delete(id);
    this.tabOrder = this.tabOrder.filter((item) => item !== id);
    if (this.activeTabId === id) {
      this.activeTabId = "";
      const next = this.tabOrder[0];
      if (next) this.selectTab(next);
      else this.createTab();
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
    this.pushState();
    try {
      await this.ensureProxyConfigured();
      await tab.view.webContents.loadURL(url);
      tab.url = tab.view.webContents.getURL() || url;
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

  async snapshot(tabId?: string): Promise<{ snapshot: string; url: string; title: string }> {
    const tab = this.requireTab(tabId);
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
    const state = this.state();
    return {
      snapshot: redact(
        `url: ${state.url}\ntitle: ${state.title}\n\n` +
          (lines.length > 0 ? `可交互元素：\n${lines.join("\n")}\n\n` : "未识别到可交互元素（可直接用 selector 操作）\n\n") +
          `可见文本：\n${textResult.result?.value ?? ""}`,
      ),
      url: redact(state.url),
      title: state.title,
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
    const object = await this.resolveObject(tab, input.ref, input.selector);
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
    const state = this.state();
    return {
      text: redact(result.result?.value ?? ""),
      url: redact(state.url),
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
      url: redact(state.url),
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

  async handoff(reason: string): Promise<{ ok: boolean; id: string; reason: string }> {
    if (!this.window || this.window.isDestroyed()) throw new Error("主窗口尚未就绪");
    if (!this.open) this.show();
    if (!this.activeTab()) throw new Error("浏览器面板未打开，无法交接");
    if (this.pendingHandoff) throw new Error("已有等待中的交接，请先完成或取消");
    const id = `h${++this.handoffSeq}`;
    this.window.webContents.send("hl:browser-handoff", { id, reason } satisfies BrowserHandoff);
    return await new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingHandoff = null;
        resolve({ ok: false, id, reason: "交接超时（5 分钟）" });
      }, 5 * 60 * 1000);
      this.pendingHandoff = { id, resolve, timer };
    });
  }

  private finishHandoff(id: string, ok: boolean, reason: string): boolean {
    const pending = this.pendingHandoff;
    if (!pending || (id && pending.id !== id)) return false;
    clearTimeout(pending.timer);
    this.pendingHandoff = null;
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
    const idArg = typeof args.id === "string" ? args.id : tabId;
    switch (method) {
      case "open": {
        const url = String(args.url ?? "");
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
        return await this.handoff(String(args.reason ?? "需要人工操作"));
      case "handoffCancel":
        return this.cancelHandoff(idArg);
      default:
        throw new Error(`未知的浏览器方法：${method}`);
    }
  }
}

export const browserController = new BrowserController();

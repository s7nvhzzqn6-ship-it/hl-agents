import { session, WebContentsView, type BrowserWindow, type WebContents } from "electron";

export interface BrowserBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface BrowserState {
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  open: boolean;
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

class BrowserController {
  private window: BrowserWindow | null = null;
  private attachedTo: BrowserWindow | null = null;
  private view: WebContentsView | null = null;
  private bounds: BrowserBounds = { x: 0, y: 0, width: 0, height: 0 };
  private open = false;
  private debuggerAttached = false;
  private debuggerListener: ((event: unknown, method: string, params: unknown) => void) | null = null;
  private refs = new Map<string, number>();
  private refSelectors = new Map<string, string>();
  private consoleLines: string[] = [];
  private networkLines: string[] = [];
  private pendingHandoff: {
    id: string;
    resolve: (result: { ok: boolean; id: string; reason: string }) => void;
    timer: NodeJS.Timeout;
  } | null = null;
  private handoffSeq = 0;

  bindWindow(win: BrowserWindow): void {
    this.window = win;
  }

  unbindWindow(win: BrowserWindow): void {
    if (this.window === win) this.window = null;
    if (this.attachedTo === win) {
      try {
        if (!win.isDestroyed() && this.view) win.contentView.removeChildView(this.view);
      } catch {
        // 窗口正在销毁时忽略
      }
      this.attachedTo = null;
    }
    if (this.view) {
      const debuggerApi = this.view.webContents.debugger;
      if (this.debuggerListener) {
        debuggerApi.removeListener("message", this.debuggerListener);
        this.debuggerListener = null;
      }
      if (this.debuggerAttached) {
        try {
          debuggerApi.detach();
        } catch {
          // renderer 已销毁时忽略
        }
      }
    }
    this.view = null;
    this.open = false;
    this.debuggerAttached = false;
    this.refs.clear();
    this.refSelectors.clear();
    this.consoleLines = [];
    this.networkLines = [];
    const pending = this.pendingHandoff;
    if (pending) {
      clearTimeout(pending.timer);
      this.pendingHandoff = null;
      pending.resolve({ ok: false, id: pending.id, reason: "浏览器面板已关闭" });
    }
  }

  private ensureView(): WebContentsView {
    if (!this.window || this.window.isDestroyed()) {
      throw new Error("主窗口尚未就绪，无法打开浏览器面板");
    }
    if (!this.view) {
      this.view = new WebContentsView({
        webPreferences: {
          session: session.fromPartition("persist:hl-browser"),
          nodeIntegration: false,
          contextIsolation: true,
          sandbox: true,
          webSecurity: true,
          allowRunningInsecureContent: false,
        },
      });
      this.wire(this.view.webContents);
    }
    if (this.attachedTo !== this.window) {
      this.window.contentView.addChildView(this.view);
      this.attachedTo = this.window;
    }
    return this.view;
  }

  private wire(webContents: WebContents): void {
    webContents.setWindowOpenHandler(({ url }) => {
      if (isHttpUrl(url)) void this.navigate(url);
      return { action: "deny" };
    });
    webContents.on("will-navigate", (event, url) => {
      if (!isHttpUrl(url)) event.preventDefault();
    });
    const notify = (): void => {
      this.refs.clear();
      this.refSelectors.clear();
      this.pushState();
    };
    webContents.on("did-navigate", notify);
    webContents.on("did-navigate-in-page", notify);
    webContents.on("did-start-loading", notify);
    webContents.on("did-stop-loading", notify);
    webContents.on("page-title-updated", notify);
    webContents.on("console-message", (_event, level, message, line, source) => {
      if (this.consoleLines.length >= 200) this.consoleLines.shift();
      this.consoleLines.push(`[${level}] ${redact(compact(message, 300))} (${compact(source)}:${line})`);
    });
  }

  private attachDebugger(): void {
    if (this.debuggerAttached || !this.view) return;
    const debuggerApi = this.view.webContents.debugger;
    this.debuggerAttached = true;
    try {
      debuggerApi.attach("1.3");
    } catch {
      // 其它调试器已附着时复用现有会话
    }
    this.debuggerListener = (_event, method, params) => {
      const data = (params ?? {}) as { response?: { url?: string; status?: number } };
      if (method === "Network.responseReceived" && data.response) {
        if (this.networkLines.length >= 300) this.networkLines.shift();
        this.networkLines.push(
          `${data.response.status ?? 0} ${redact(compact(data.response.url ?? "", 180))}`,
        );
      }
      if (method === "Network.loadingFailed") {
        this.networkLines.push(`FAILED ${redact(JSON.stringify(data).slice(0, 180))}`);
      }
    };
    debuggerApi.on("message", this.debuggerListener);
    void debuggerApi.sendCommand("Accessibility.enable").catch(() => undefined);
    void debuggerApi.sendCommand("Runtime.enable").catch(() => undefined);
    void debuggerApi.sendCommand("DOM.enable").catch(() => undefined);
    void debuggerApi.sendCommand("Network.enable").catch(() => undefined);
  }

  private async send<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<T> {
    if (!this.view) throw new Error("浏览器尚未打开");
    this.attachDebugger();
    return (await this.view.webContents.debugger.sendCommand(method, params)) as T;
  }

  private pushState(): void {
    const state = this.state();
    this.window?.webContents.send("hl:browser-state-changed", state);
  }

  state(): BrowserState {
    const webContents = this.view?.webContents;
    return {
      url: webContents?.getURL() ?? "",
      title: webContents?.getTitle() ?? "新标签页",
      loading: webContents?.isLoading() ?? false,
      canGoBack: webContents?.canGoBack() ?? false,
      canGoForward: webContents?.canGoForward() ?? false,
      open: this.open,
    };
  }

  show(): BrowserState {
    this.ensureView();
    this.open = true;
    this.applyBounds();
    this.window?.webContents.send("hl:browser-opened");
    this.pushState();
    return this.state();
  }

  hide(): BrowserState {
    this.open = false;
    this.applyBounds();
    this.pushState();
    return this.state();
  }

  setBounds(bounds: BrowserBounds): void {
    this.bounds = bounds;
    if (this.view && this.open) this.applyBounds();
  }

  private applyBounds(): void {
    if (!this.view || !this.attachedTo || this.attachedTo.isDestroyed()) return;
    if (!this.open || this.bounds.width <= 0 || this.bounds.height <= 0) {
      this.view.setBounds({ x: 0, y: 0, width: 0, height: 0 });
      return;
    }
    const win = this.attachedTo.getContentBounds();
    const x = Math.max(0, Math.min(this.bounds.x, win.width - 1));
    const y = Math.max(0, Math.min(this.bounds.y, win.height - 1));
    const width = Math.max(1, Math.min(this.bounds.width, win.width - x));
    const height = Math.max(1, Math.min(this.bounds.height, win.height - y));
    this.view.setBounds({ x, y, width, height });
  }

  async navigate(url: string): Promise<BrowserState> {
    if (!isHttpUrl(url)) throw new Error("仅支持 http/https 地址");
    const webContents = this.ensureView().webContents;
    const wasOpen = this.open;
    this.open = true;
    if (!wasOpen) this.window?.webContents.send("hl:browser-opened");
    this.applyBounds();
    await webContents.loadURL(url);
    this.pushState();
    return this.state();
  }

  back(): BrowserState {
    const webContents = this.view?.webContents;
    if (webContents?.canGoBack()) webContents.goBack();
    this.pushState();
    return this.state();
  }

  forward(): BrowserState {
    const webContents = this.view?.webContents;
    if (webContents?.canGoForward()) webContents.goForward();
    this.pushState();
    return this.state();
  }

  reload(): BrowserState {
    this.view?.webContents.reload();
    this.pushState();
    return this.state();
  }

  async snapshot(): Promise<{ snapshot: string; url: string; title: string }> {
    this.ensureView();
    this.attachDebugger();
    this.refs.clear();
    this.refSelectors.clear();
    await this.send("Runtime.evaluate", {
      expression: "document.querySelectorAll('[data-hl-ref]').forEach(function(el){delete el.dataset.hlRef;});",
    });

    let lines: string[] = [];
    try {
      const tree = await this.send<{ nodes?: Array<Record<string, unknown>> }>(
        "Accessibility.getFullAXTree",
      );
      const nodes = tree.nodes ?? [];
      const byId = new Map(nodes.map((node) => [String(node.nodeId), node]));
      for (const node of nodes) {
        if (node.ignored === true) continue;
        const role = String((node.role as { value?: string } | undefined)?.value ?? "");
        const name = compact(String((node.name as { value?: string } | undefined)?.value ?? ""));
        if (!(INTERACTIVE_ROLES.has(role) || role === "heading") || !name) continue;
        const backendId = Number(node.backendDOMNodeId ?? 0);
        if (!Number.isFinite(backendId) || backendId <= 0) continue;
        const ref = `e${this.refs.size + 1}`;
        this.refs.set(ref, backendId);
        lines.push(`[${ref}] ${role} "${name}"`);
      }
    } catch {
      lines = [];
    }

    if (lines.length === 0) {
      const fallback = await this.send<{ result?: { value?: Array<Record<string, unknown>> } }>(
        "Runtime.evaluate",
        {
          expression: `(() => {
            const els = [...document.querySelectorAll(${JSON.stringify(ACTIONABLE_SELECTOR)})]
              .filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; })
              .slice(0, 80);
            return els.map((el, i) => {
              const ref = 'e' + (i + 1);
              el.dataset.hlRef = ref;
              var sensitive = el.type === 'password' || String(el.autocomplete || '').indexOf('one-time-code') >= 0;
              var name = sensitive ? '[hidden]' : String(el.getAttribute('aria-label') || el.value || el.textContent || '').trim().slice(0, 90);
              return { ref, tag: el.tagName.toLowerCase(), name };
            });
          })()`,
          returnByValue: true,
        },
      );
      for (const item of fallback.result?.value ?? []) {
        const ref = String(item.ref ?? "");
        if (!ref) continue;
        this.refSelectors.set(ref, `[data-hl-ref="${ref}"]`);
        lines.push(`[${ref}] ${String(item.tag ?? "element")} "${compact(String(item.name ?? ""))}"`);
      }
    }

    const textResult = await this.send<{ result?: { value?: string } }>("Runtime.evaluate", {
      expression: "document.body ? document.body.innerText.slice(0, 4000) : ''",
      returnByValue: true,
    });
    const state = this.state();
    return {
      snapshot: redact(
        `url: ${state.url}\ntitle: ${state.title}\n\n` +
          (lines.length > 0 ? `可交互元素：\n${lines.join("\n")}\n\n` : "未识别到可交互元素\n\n") +
          `可见文本：\n${textResult.result?.value ?? ""}`,
      ),
      url: redact(state.url),
      title: state.title,
    };
  }

  private async resolveObject(
    ref?: string,
    selector?: string,
  ): Promise<{ objectId?: string } | null> {
    if (ref) {
      const backendNodeId = this.refs.get(ref);
      if (backendNodeId) {
        const resolved = await this.send<{ object?: { objectId?: string } }>("DOM.resolveNode", {
          backendNodeId,
        });
        return resolved.object ?? null;
      }
      const css = this.refSelectors.get(ref);
      if (css) return await this.resolveSelector(css);
    }
    if (selector) return await this.resolveSelector(selector);
    return null;
  }

  private async resolveSelector(selector: string): Promise<{ objectId?: string } | null> {
    const document = await this.send<{ root?: { nodeId?: number } }>("DOM.getDocument", { depth: 0 });
    if (!document.root?.nodeId) return null;
    const found = await this.send<{ nodeId?: number }>("DOM.querySelector", {
      nodeId: document.root.nodeId,
      selector,
    });
    if (!found.nodeId) return null;
    const resolved = await this.send<{ object?: { objectId?: string } }>("DOM.resolveNode", {
      nodeId: found.nodeId,
    });
    return resolved.object ?? null;
  }

  private async callOn(
    objectId: string,
    functionDeclaration: string,
    args: Array<{ value: unknown }> = [],
  ): Promise<Record<string, unknown>> {
    const result = await this.send<{ result?: { value?: Record<string, unknown> } }>(
      "Runtime.callFunctionOn",
      { objectId, functionDeclaration, arguments: args, returnByValue: true },
    );
    return result.result?.value ?? {};
  }

  async act(input: {
    action: "click" | "fill" | "press" | "scroll";
    ref?: string;
    selector?: string;
    value?: string;
    key?: string;
  }): Promise<{ ok: boolean; detail: Record<string, unknown>; snapshot: string }> {
    this.ensureView();
    const object = await this.resolveObject(input.ref, input.selector);
    let detail: Record<string, unknown> = {};

    if (input.action === "press") {
      if ((input.ref || input.selector) && !object?.objectId) {
        throw new Error("找不到目标元素：请重新 snapshot，或提供 selector");
      }
      if (object?.objectId) {
        await this.callOn(object.objectId, "function(){ if(this.focus) this.focus(); return {}; }");
      }
      const key = input.key === "Tab" ? "Tab" : "Enter";
      const code = key === "Tab" ? "Tab" : "Enter";
      const keyCode = key === "Tab" ? 9 : 13;
      await this.send("Input.dispatchKeyEvent", {
        type: "keyDown",
        key,
        code,
        windowsVirtualKeyCode: keyCode,
        nativeVirtualKeyCode: keyCode,
      });
      await this.send("Input.dispatchKeyEvent", {
        type: "keyUp",
        key,
        code,
        windowsVirtualKeyCode: keyCode,
        nativeVirtualKeyCode: keyCode,
      });
      detail = { pressed: key };
    } else if (!object?.objectId) {
      throw new Error("找不到目标元素：请重新 snapshot，或提供 selector");
    } else if (input.action === "click") {
      detail = await this.callOn(
        object.objectId,
        `function(){ var el=this; if(el.scrollIntoView) el.scrollIntoView({block:'center'}); if(typeof el.click==='function') el.click(); return { tag:el.tagName, text:String(el.innerText||el.value||'').slice(0,120), href:el.href||'' }; }`,
      );
    } else if (input.action === "fill") {
      detail = await this.callOn(
        object.objectId,
        `function(v){ var el=this; if(el.type==='password' || String(el.autocomplete||'').indexOf('one-time-code')>=0){ return { blocked:true, reason:'password or one-time-code field; use browser_handoff', tag:el.tagName }; } if(el.focus) el.focus(); if(el.isContentEditable){ el.textContent = v; } else { var proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype; var setter = Object.getOwnPropertyDescriptor(proto, 'value'); if(setter && setter.set) setter.set.call(el, v); else el.value = v; } el.dispatchEvent(new Event('input',{bubbles:true})); el.dispatchEvent(new Event('change',{bubbles:true})); return { tag:el.tagName, value:String(el.value||el.textContent||'').slice(0,120) }; }`,
        [{ value: input.value ?? "" }],
      );
    } else {
      detail = await this.callOn(
        object.objectId,
        `function(){ this.scrollIntoView({block:'center'}); return { tag:this.tagName }; }`,
      );
    }

    const snap = await this.snapshot();
    return { ok: detail.blocked !== true, detail, snapshot: snap.snapshot };
  }

  async read(input: { selector?: string; maxChars?: number }): Promise<{
    text: string;
    url: string;
    title: string;
  }> {
    this.ensureView();
    const maxChars = Math.min(Math.max(input.maxChars ?? 8000, 200), 50000);
    const expression = `(() => {
      var el = ${input.selector ? `document.querySelector(${JSON.stringify(input.selector)})` : "document.body"};
      if (!el) return '';
      if (el.type === 'password' || String(el.autocomplete || '').indexOf('one-time-code') >= 0) return '[hidden]';
      return String(el.innerText || el.value || '').slice(0, ${maxChars});
    })()`;
    const result = await this.send<{ result?: { value?: string } }>("Runtime.evaluate", {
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

  observe(): BrowserObserveResult {
    return {
      console: this.consoleLines.splice(0),
      network: this.networkLines.splice(0),
    };
  }

  async handoff(reason: string): Promise<{ ok: boolean; id: string; reason: string }> {
    if (!this.window || this.window.isDestroyed()) throw new Error("主窗口尚未就绪");
    if (!this.open || !this.view) throw new Error("浏览器面板未打开，无法交接");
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

  resolveHandoff(id: string): boolean {
    const pending = this.pendingHandoff;
    if (!pending || pending.id !== id) return false;
    clearTimeout(pending.timer);
    this.pendingHandoff = null;
    pending.resolve({ ok: true, id, reason: "用户已确认" });
    return true;
  }

  async invoke(method: string, args: Record<string, unknown> = {}): Promise<unknown> {
    switch (method) {
      case "open":
        return this.navigate(String(args.url ?? ""));
      case "snapshot":
        return this.snapshot();
      case "act":
        return this.act(args as Parameters<BrowserController["act"]>[0]);
      case "read":
        return this.read(args as Parameters<BrowserController["read"]>[0]);
      case "observe":
        return this.observe();
      case "handoff":
        return this.handoff(String(args.reason ?? "需要人工操作"));
      default:
        throw new Error(`未知的浏览器方法：${method}`);
    }
  }
}

export const browserController = new BrowserController();

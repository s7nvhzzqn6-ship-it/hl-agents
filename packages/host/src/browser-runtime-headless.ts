import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import {
  redactSecrets,
  VERIFICATION_PROBE_EXPRESSION,
  parseVerificationProbe,
  type BrowserControl,
  type BrowserVerificationInfo,
  type BrowserVerificationProbe,
} from "@hl/harness";
import type { BrowserSpaceStatus, BrowserSpaceView } from "@hl/contracts";

const DEFAULT_SPACE_ID = "s-default";
const ACTIONABLE_SELECTOR =
  "a,button,input,textarea,select,[role=button],[role=link],[role=textbox],[contenteditable=true]";

interface HeadlessPage {
  id: string;
  spaceId: string;
  page: Page;
  consoleLines: string[];
  networkLines: string[];
  verification?: BrowserVerificationInfo;
  verificationAttempts: number;
  verificationRunning: boolean;
}

interface HeadlessSpace {
  id: string;
  name?: string;
  ownerBotId: string;
  ownerTurnId?: string;
  status: BrowserSpaceStatus;
  persistent: boolean;
  profileId?: string;
  context: BrowserContext;
  pages: Map<string, HeadlessPage>;
  tabOrder: string[];
  activePageId: string;
  createdAt: number;
  updatedAt: number;
}

function compact(value: string, limit = 90): string {
  return value.replace(/\s+/g, " ").trim().slice(0, limit);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isHttpUrl(url: string): boolean {
  try {
    return ["http:", "https:"].includes(new URL(url).protocol);
  } catch {
    return false;
  }
}

function parseTarget(value: unknown): { ref?: string; selector?: string } {
  if (typeof value !== "string") return {};
  return /^e\d+$/.test(value) ? { ref: value } : { selector: value };
}

function selectorFor(page: HeadlessPage, target: { ref?: string; selector?: string }): string | null {
  if (target.ref) return `[data-hl-ref="${target.ref}"]`;
  return target.selector ?? null;
}

export interface HeadlessBrowserOptions {
  profileDir?: string;
  headless?: boolean;
  defaultViewport?: { width: number; height: number };
}

export interface HeadlessBrowserHandle {
  control: BrowserControl;
  close(): Promise<void>;
}

export function createHeadlessBrowserControl(options: HeadlessBrowserOptions = {}): HeadlessBrowserHandle {
  let browserRef: Browser | null = null;
  let contextRef: BrowserContext | null = null;
  let tempProfile: string | null = null;
  let closing: Promise<void> | null = null;
  let pageSeq = 0;
  let spaceSeq = 0;
  const spaces = new Map<string, HeadlessSpace>();
  const handoffs = new Map<string, { id: string; spaceId: string; reason: string }>();

  const ensureBrowser = async (): Promise<Browser> => {
    if (browserRef) return browserRef;
    const profileDir = options.profileDir ?? (tempProfile = await mkdtemp(path.join(os.tmpdir(), "hl-headless-browser-")));
    contextRef = await chromium.launchPersistentContext(profileDir, {
      headless: options.headless !== false,
      viewport: options.defaultViewport ?? { width: 1280, height: 720 },
    });
    const browser = contextRef.browser();
    if (!browser) throw new Error("无法获取无头浏览器实例");
    browserRef = browser;
    return browser;
  };

  const ensureSpace = async (spaceId = DEFAULT_SPACE_ID): Promise<HeadlessSpace> => {
    const existing = spaces.get(spaceId);
    if (existing) return existing;
    const browser = await ensureBrowser();
    const baseContext = contextRef;
    if (!baseContext) throw new Error("无头浏览器上下文未就绪");
    const context =
      spaceId === DEFAULT_SPACE_ID
        ? baseContext
        : await browser.newContext({
            storageState: await baseContext.storageState(),
            viewport: options.defaultViewport ?? { width: 1280, height: 720 },
          });
    const space: HeadlessSpace = {
      id: spaceId,
      ownerBotId: spaceId === DEFAULT_SPACE_ID ? "default" : "headless",
      status: "idle",
      persistent: spaceId === DEFAULT_SPACE_ID,
      context,
      pages: new Map(),
      tabOrder: [],
      activePageId: "",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    spaces.set(spaceId, space);
    return space;
  };

  const wirePage = (space: HeadlessSpace, entry: HeadlessPage): void => {
    entry.page.on("console", (message) => {
      if (entry.consoleLines.length >= 200) entry.consoleLines.shift();
      entry.consoleLines.push(`[${message.type()}] ${redactSecrets(compact(message.text(), 300))}`);
    });
    entry.page.on("response", (response) => {
      if (entry.networkLines.length >= 300) entry.networkLines.shift();
      entry.networkLines.push(`${response.status()} ${redactSecrets(compact(response.url(), 180))}`);
    });
    entry.page.on("framenavigated", (frame) => {
      if (frame !== entry.page.mainFrame()) return;
      entry.page
        .evaluate(
          `(function(selector){ document.querySelectorAll(selector).forEach(function(el){ el.removeAttribute("data-hl-ref"); }); })(${JSON.stringify(ACTIONABLE_SELECTOR)})`,
        )
        .catch(() => undefined);
    });
    space.context.on("close", () => {
      for (const [id, item] of space.pages) {
        if (item === entry) {
          space.pages.delete(id);
          space.tabOrder = space.tabOrder.filter((tab) => tab !== id);
          if (space.activePageId === id) space.activePageId = space.tabOrder[0] ?? "";
        }
      }
    });
  };

  const createPage = async (space: HeadlessSpace, url?: string): Promise<HeadlessPage> => {
    const page = await space.context.newPage();
    const entry: HeadlessPage = {
      id: `t${++pageSeq}`,
      spaceId: space.id,
      page,
      consoleLines: [],
      networkLines: [],
      verificationAttempts: 0,
      verificationRunning: false,
    };
    space.pages.set(entry.id, entry);
    space.tabOrder.push(entry.id);
    space.activePageId = entry.id;
    space.status = "running";
    space.updatedAt = Date.now();
    wirePage(space, entry);
    if (url) await page.goto(url, { waitUntil: "domcontentloaded" });
    return entry;
  };

  const ensurePage = async (space: HeadlessSpace, tabId?: string): Promise<HeadlessPage> => {
    const found = tabId ? space.pages.get(tabId) : space.pages.get(space.activePageId);
    if (found) return found;
    if (tabId) throw new Error(`找不到标签页 ${tabId}`);
    return await createPage(space);
  };

  const findPageAnywhere = (tabId: string): { space: HeadlessSpace; entry: HeadlessPage } | null => {
    for (const space of spaces.values()) {
      const entry = space.pages.get(tabId);
      if (entry) return { space, entry };
    }
    return null;
  };

  const spaceView = (space: HeadlessSpace): BrowserSpaceView => ({
    id: space.id,
    ownerBotId: space.ownerBotId,
    ...(space.name ? { name: space.name } : {}),
    status: space.status,
    ...(space.profileId ? { profileId: space.profileId } : {}),
    pageIds: [...space.tabOrder],
    ...(space.pages.has(space.activePageId) ? { activePageId: space.activePageId } : {}),
    ...(space.ownerTurnId ? { ownerTurnId: space.ownerTurnId } : {}),
    createdAt: space.createdAt,
    updatedAt: space.updatedAt,
  });

  const state = async (tabId?: string): Promise<Record<string, unknown>> => {
    const found = tabId ? findPageAnywhere(tabId) : null;
    const space = found?.space ?? (await ensureSpace());
    const entry = found?.entry ?? space.pages.get(space.activePageId);
    return {
      url: entry?.page.url() ?? "",
      title: entry ? await entry.page.title().catch(() => "") : "新标签页",
      loading: false,
      canGoBack: false,
      canGoForward: false,
      open: true,
      tabs: space.tabOrder
        .map((id) => space.pages.get(id))
        .filter((item): item is HeadlessPage => Boolean(item))
        .map((item) => ({
          id: item.id,
          title: "",
          url: item.page.url(),
          loading: false,
          canGoBack: false,
          canGoForward: false,
          active: item.id === space.activePageId,
        })),
      activeTabId: space.activePageId,
      spaceId: space.id,
      ...(entry?.verification ? { verification: entry.verification } : {}),
    };
  };

  const probeHumanVerification = async (
    entry: HeadlessPage,
  ): Promise<BrowserVerificationProbe | null> => {
    try {
      const value = await entry.page.evaluate(VERIFICATION_PROBE_EXPRESSION);
      return parseVerificationProbe(value);
    } catch {
      // 页面正在导航（执行上下文销毁）或已关闭
      return null;
    }
  };

  const waitVerificationCleared = async (entry: HeadlessPage, timeoutMs: number): Promise<boolean> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 350));
      if (entry.page.isClosed()) return false;
      const probe = await probeHumanVerification(entry);
      if (!probe) continue;
      if (!probe.detected) return true;
    }
    return false;
  };

  /** 自动识别并点击「验证您是真人」复选框（与桌面共享浏览器同一套探测/点击逻辑）。 */
  const maybeSolveVerification = async (entry: HeadlessPage): Promise<void> => {
    if (entry.verificationRunning) return;
    if (entry.page.isClosed()) return;
    entry.verificationRunning = true;
    try {
      let probe = await probeHumanVerification(entry);
      if (!probe) return;
      if (!probe.detected) {
        if (entry.verification?.detected && !entry.verification.solved) {
          entry.verification = { ...entry.verification, solved: true };
        }
        return;
      }
      const maxAttempts = 3;
      let attempts = entry.verificationAttempts;
      const firstTarget = probe.clickTargets[0];
      let method = firstTarget?.source ?? "";
      let kind = probe.kind;
      let reason = probe.reason;
      let solved = false;
      while (attempts < maxAttempts) {
        if (!probe) probe = await probeHumanVerification(entry);
        if (!probe) break; // 页面持续跳转/已关闭：保留未通过状态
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
        entry.verificationAttempts = attempts;
        entry.verification = {
          detected: true,
          solved: false,
          attempts,
          ...(kind ? { kind } : {}),
          ...(method ? { method } : {}),
          ...(reason ? { reason } : {}),
        };
        try {
          if (target) {
            await entry.page.mouse.move(target.x, target.y);
            await new Promise((resolve) => setTimeout(resolve, 40));
            await entry.page.mouse.click(target.x, target.y);
          }
        } catch {
          // 点击可能触发跳转
        }
        if (await waitVerificationCleared(entry, 5000)) {
          solved = true;
          break;
        }
        probe = await probeHumanVerification(entry);
        if (!probe) break; // 页面持续跳转/已关闭，无法确认结果
        if (!probe.detected) {
          solved = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 450));
      }
      entry.verification = {
        detected: true,
        solved,
        attempts,
        ...(kind ? { kind } : {}),
        ...(method ? { method } : {}),
        ...(reason ? { reason } : {}),
      };
    } finally {
      entry.verificationRunning = false;
    }
  };

  const snapshot = async (
    tabId?: string,
  ): Promise<{ snapshot: string; url: string; title: string; verification?: BrowserVerificationInfo }> => {
    const space = await ensureSpace();
    const entry = await ensurePage(space, tabId);
    await maybeSolveVerification(entry);
    await entry.page.evaluate(
      `(function(selector){ document.querySelectorAll(selector).forEach(function(el){ el.removeAttribute("data-hl-ref"); }); })(${JSON.stringify(ACTIONABLE_SELECTOR)})`,
    );
    const refs = (await entry.page.evaluate(
      `(function(selector){
        var nodes = Array.prototype.slice.call(document.querySelectorAll(selector)).filter(function(el){
          var rect = el.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        });
        return nodes.slice(0, 100).map(function(el, index){
          var ref = "e" + (index + 1);
          el.setAttribute("data-hl-ref", ref);
          var sensitive = el.type === "password" || String(el.autocomplete || "").indexOf("one-time-code") >= 0;
          return {
            ref: ref,
            role: el.getAttribute("role") || el.tagName.toLowerCase(),
            name: sensitive ? "[hidden]" : String(el.getAttribute("aria-label") || el.value || el.textContent || "").trim().slice(0, 90)
          };
        });
      })(${JSON.stringify(ACTIONABLE_SELECTOR)})`,
    )) as Array<{ ref: string; role: string; name: string }>;
    const bodyText = String(
      await entry.page.evaluate(`document.body ? document.body.innerText.slice(0, 6000) : ""`),
    );
    const lines = refs.map((item) => `[${item.ref}] ${item.role} "${item.name}"`);
    const url = entry.page.url();
    const title = await entry.page.title().catch(() => "");
    return {
      snapshot: redactSecrets(
        `url: ${url}\ntitle: ${title}\n\n可交互元素：\n${lines.join("\n") || "未识别到可交互元素"}\n\n可见文本：\n${bodyText}`,
      ),
      url: redactSecrets(url),
      title,
      ...(entry.verification ? { verification: entry.verification } : {}),
    };
  };

  const act = async (input: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const space = await ensureSpace(String(input.spaceId ?? "") || undefined);
    const entry = await ensurePage(space, typeof input.tabId === "string" ? input.tabId : undefined);
    const action = String(input.action ?? "");
    const target = parseTarget(input.ref ?? input.selector);
    const selector = selectorFor(entry, target);
    const locator = selector ? entry.page.locator(selector).first() : null;
    let detail: Record<string, unknown> = {};
    switch (action) {
      case "click":
        if (!locator) throw new Error("click 需要 ref 或 selector");
        await locator.click({ timeout: 10_000 });
        detail = { clicked: true };
        break;
      case "fill": {
        if (!locator) throw new Error("fill 需要 ref 或 selector");
        const value = String(input.value ?? "");
        await locator.fill(value, { timeout: 10_000 });
        detail = { filled: input.secret === true };
        break;
      }
      case "press":
        if (locator) await locator.press(String(input.key ?? "Enter"), { timeout: 10_000 });
        else await entry.page.keyboard.press(String(input.key ?? "Enter"));
        detail = { pressed: input.key ?? "Enter" };
        break;
      case "select":
        if (!locator) throw new Error("select 需要 ref 或 selector");
        await locator.selectOption(String(input.value ?? ""), { timeout: 10_000 });
        detail = { selected: true };
        break;
      case "hover":
        if (!locator) throw new Error("hover 需要 ref 或 selector");
        await locator.hover({ timeout: 10_000 });
        detail = { hovered: true };
        break;
      case "scroll":
        await entry.page.mouse.wheel(0, Number(input.deltaY ?? 600));
        detail = { scrolled: Number(input.deltaY ?? 600) };
        break;
      default:
        throw new Error(`不支持的 headless act：${action}`);
    }
    await maybeSolveVerification(entry);
    return { ok: true, detail, snapshot: (await snapshot(entry.id)).snapshot };
  };

  const read = async (input: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const space = await ensureSpace();
    const entry = await ensurePage(space, typeof input.tabId === "string" ? input.tabId : undefined);
    const selector = typeof input.selector === "string" ? input.selector : null;
    const text = selector
      ? await entry.page.locator(selector).first().innerText().catch(() => "")
      : await entry.page.evaluate(`document.body ? document.body.innerText : ""`);
    return {
      text: redactSecrets(String(text).slice(0, Math.min(Number(input.maxChars ?? 8000), 50_000))),
      url: redactSecrets(entry.page.url()),
      title: await entry.page.title().catch(() => ""),
    };
  };

  const wait = async (input: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const space = await ensureSpace();
    const entry = await ensurePage(space, typeof input.tabId === "string" ? input.tabId : undefined);
    const timeout = Math.min(Math.max(Number(input.timeoutMs ?? 8000), 100), 30_000);
    await maybeSolveVerification(entry);
    if (typeof input.selector === "string") {
      await entry.page.locator(input.selector).first().waitFor({ timeout });
    } else {
      await entry.page.waitForFunction(`document.readyState === "complete"`, undefined, { timeout });
    }
    if (typeof input.text === "string" && input.text) {
      await entry.page.getByText(input.text).first().waitFor({ timeout });
    }
    return { ok: true, snapshot: (await snapshot(entry.id)).snapshot };
  };

  const waitForHeadlessSpaceRunnable = async (space: HeadlessSpace, timeoutMs: number): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!spaces.has(space.id) || space.status === "closed") {
        throw new Error(`Space ${space.id} 已关闭`);
      }
      if (space.status === "idle" || space.status === "running") {
        if (space.status === "idle") {
          space.status = "running";
          space.updatedAt = Date.now();
        }
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new Error(`Space ${space.id} 等待继续执行超时`);
  };

  const runScript = async (args: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const space = await ensureSpace(typeof args.spaceId === "string" ? args.spaceId : undefined);
    const entry = await ensurePage(space, typeof args.pageId === "string" ? args.pageId : undefined);
    const source = String(args.script ?? "");
    const timeout = Math.min(Math.max(Number(args.timeoutMs ?? 60_000), 1_000), 300_000);
    const vaultValues = Array.isArray(args.vaultValues)
      ? new Map(
          args.vaultValues
            .filter((item): item is { placeholder: string; value: string } =>
              Boolean(item && typeof item === "object" && typeof (item as { placeholder?: unknown }).placeholder === "string"),
            )
            .map((item) => [item.placeholder, item.value]),
        )
      : new Map<string, string>();
    await waitForHeadlessSpaceRunnable(space, timeout);
    const guarded = <A extends unknown[], R>(fn: (...args: A) => R | Promise<R>) =>
      async (...args: A): Promise<Awaited<R>> => {
        await waitForHeadlessSpaceRunnable(space, timeout);
        return await fn(...args);
      };
    const target = (value: unknown): { ref?: string; selector?: string } => parseTarget(value);
    const locatorFor = (value: unknown) => {
      const selector = selectorFor(entry, target(value));
      return selector ? entry.page.locator(selector).first() : null;
    };
    const pageHelpers = {
      goto: guarded((url: string) => entry.page.goto(String(url), { waitUntil: "domcontentloaded" })),
      snapshot: guarded(() => snapshot(entry.id)),
      read: guarded((opts: Record<string, unknown> = {}) => read({ ...opts, tabId: entry.id })),
      click: guarded((value: unknown) => locatorFor(value)?.click({ timeout: 10_000 })),
      fill: guarded((value: unknown, text: string) =>
        locatorFor(value)?.fill(String(text ?? ""), { timeout: 10_000 }),
      ),
      fillVault: guarded((value: unknown, placeholder: string) => {
        const secret = vaultValues.get(String(placeholder));
        if (!secret) throw new Error("未知的 vault 占位符");
        return locatorFor(value)?.fill(secret, { timeout: 10_000 });
      }),
      press: guarded((key: string) => entry.page.keyboard.press(String(key))),
      select: guarded((value: unknown, text: string) =>
        locatorFor(value)?.selectOption(String(text ?? ""), { timeout: 10_000 }),
      ),
      scroll: guarded((deltaY = 600) => entry.page.mouse.wheel(0, Number(deltaY))),
      hover: guarded((value: unknown) => locatorFor(value)?.hover({ timeout: 10_000 })),
      wait: guarded((condition: Record<string, unknown> = {}) => wait({ ...condition, tabId: entry.id })),
      capture: guarded(async (opts: Record<string, unknown> = {}) => {
        const data = await entry.page.screenshot({ fullPage: opts.fullPage === true });
        return { bytes: data.length, width: 1280, height: 720 };
      }),
      evaluate: guarded((expression: string) => entry.page.evaluate(String(expression))),
      cdp: guarded(async () => {
        throw new Error("headless 运行时暂不支持 page.cdp");
      }),
      title: guarded(() => entry.page.title()),
      url: guarded(() => entry.page.url()),
    };
    const browserHelpers = {
      handoff: guarded(async (reason: string) => ({
        ok: false,
        id: "",
        reason: `headless 无法人工交接：${reason}`,
      })),
      space: guarded(async (idOrName: string) => ({
        id: idOrName === space.id || idOrName === space.name ? space.id : String(idOrName),
        open: guarded((url: string) => entry.page.goto(String(url), { waitUntil: "domcontentloaded" })),
      })),
    };
    const context = vm.createContext({
      page: pageHelpers,
      browser: browserHelpers,
      console,
      JSON,
      Math,
      Date,
      String,
      Number,
      Boolean,
      Array,
      Object,
    });
    const script = new vm.Script(`(async () => {\n${source}\n})()`);
    const started = Date.now();
    const value = await Promise.race([
      script.runInContext(context) as Promise<unknown>,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`脚本执行超时（${timeout}ms）`)), timeout)),
    ]);
    const serialized = JSON.stringify(value ?? null);
    return {
      ok: true,
      content: "脚本执行完成",
      data: serialized.length > 50_000 ? serialized.slice(0, 50_000) : value ?? null,
      snapshot: await snapshot(entry.id),
      meta: { scriptId: args.scriptId ?? randomUUID(), durationMs: Date.now() - started, truncated: serialized.length > 50_000 },
    };
  };

  const invoke = async (method: string, args: Record<string, unknown> = {}): Promise<unknown> => {
    const tabId = typeof args.tabId === "string" ? args.tabId : undefined;
    const pageId = typeof args.pageId === "string" ? args.pageId : undefined;
    const spaceId = typeof args.spaceId === "string" ? args.spaceId : undefined;
    switch (method) {
      case "state":
        return await state(tabId);
      case "open":
      case "page.open": {
        const space = await ensureSpace(spaceId);
        const entry = pageId ? await ensurePage(space, pageId) : await ensurePage(space);
        const url = String(args.url ?? "");
        if (!isHttpUrl(url)) throw new Error("仅支持 http/https 地址");
        entry.verification = undefined;
        entry.verificationAttempts = 0;
        await entry.page.goto(url, { waitUntil: "domcontentloaded" });
        await maybeSolveVerification(entry);
        return method === "open" ? await state(entry.id) : { id: entry.id, spaceId: space.id, url, title: "", loading: false, frameIds: [] };
      }
      case "tabs":
      case "space.list":
      case "space.select": {
        if (method === "space.list") return [...spaces.values()].map(spaceView);
        if (method === "space.select") {
          const target = spaces.get(String(args.spaceId ?? ""));
          if (!target) throw new Error("找不到 Space");
          target.activePageId = target.tabOrder[0] ?? "";
          target.status = "running";
          target.updatedAt = Date.now();
          return spaceView(target);
        }
        const space = await ensureSpace(spaceId);
        return (await state()).tabs;
      }
      case "newTab": {
        const space = await ensureSpace(spaceId);
        const url = typeof args.url === "string" && args.url ? args.url : undefined;
        const entry = await createPage(space, url);
        return await state(entry.id);
      }
      case "selectTab":
      case "closeTab": {
        const found = findPageAnywhere(String(args.id ?? args.tabId ?? ""));
        if (!found) throw new Error("找不到标签页");
        if (method === "closeTab") {
          await found.entry.page.close();
          found.space.pages.delete(found.entry.id);
          found.space.tabOrder = found.space.tabOrder.filter((id) => id !== found.entry.id);
          if (found.space.activePageId === found.entry.id) found.space.activePageId = found.space.tabOrder[0] ?? "";
        } else {
          found.space.activePageId = found.entry.id;
          found.space.updatedAt = Date.now();
        }
        return await state();
      }
      case "back":
      case "forward":
      case "reload": {
        const space = await ensureSpace(spaceId);
        const entry = await ensurePage(space, tabId);
        if (method === "back") await entry.page.goBack().catch(() => undefined);
        else if (method === "forward") await entry.page.goForward().catch(() => undefined);
        else await entry.page.reload().catch(() => undefined);
        return await state(entry.id);
      }
      case "openExternal":
        throw new Error("headless 运行时不支持在系统浏览器打开");
      case "snapshot":
      case "snapshot.v2": {
        const snap = await snapshot(tabId ?? pageId);
        if (method === "snapshot") return snap;
        return {
          version: Date.now(),
          pageId: pageId ?? tabId ?? "",
          url: snap.url,
          title: snap.title,
          text: snap.snapshot,
          refs: [],
        };
      }
      case "act":
        return await act(args);
      case "screenshot": {
        const space = await ensureSpace(spaceId);
        const entry = await ensurePage(space, tabId);
        const data = await entry.page.screenshot({ fullPage: args.fullPage === true });
        return {
          data: data.toString("base64"),
          url: redactSecrets(entry.page.url()),
          title: await entry.page.title().catch(() => ""),
          width: 1280,
          height: 720,
        };
      }
      case "read":
        return await read(args);
      case "wait":
        return await wait(args);
      case "observe": {
        const space = await ensureSpace(spaceId);
        const entry = await ensurePage(space, tabId);
        const consoleLines = entry.consoleLines.splice(0);
        const networkLines = entry.networkLines.splice(0);
        return { console: consoleLines, network: networkLines };
      }
      case "events.read": {
        const observed = (await invoke("observe", args)) as { console: string[]; network: string[] };
        return [
          ...observed.console.map((message) => ({ type: "console", pageId: pageId ?? "", level: "info", message })),
          ...observed.network.map((line) => ({ type: "network", pageId: pageId ?? "", status: Number.parseInt(line, 10) || 0, url: line })),
        ];
      }
      case "space.create": {
        const id = `s${++spaceSeq}`;
        const space = await ensureSpace(id);
        space.name = typeof args.name === "string" ? args.name : undefined;
        space.ownerBotId = typeof args.caller === "object" && args.caller && typeof (args.caller as { botId?: unknown }).botId === "string"
          ? String((args.caller as { botId: string }).botId)
          : "headless";
        await createPage(space);
        return spaceView(space);
      }
      case "space.close": {
        const space = spaces.get(String(args.spaceId ?? ""));
        if (!space) throw new Error("找不到 Space");
        if (space.id === DEFAULT_SPACE_ID) throw new Error("默认 Space 不能关闭");
        await space.context.close();
        spaces.delete(space.id);
        return true;
      }
      case "space.pause":
      case "space.resume":
      case "space.takeover": {
        const space = spaces.get(String(args.spaceId ?? ""));
        if (!space) throw new Error("找不到 Space");
        space.status = method === "space.pause" ? "paused" : method === "space.resume" ? "running" : "waiting_human";
        space.updatedAt = Date.now();
        return spaceView(space);
      }
      case "handoff": {
        const space = await ensureSpace(spaceId);
        const id = randomUUID();
        const reason = String(args.reason ?? "需要人工操作");
        handoffs.set(id, { id, spaceId: space.id, reason });
        space.status = "waiting_human";
        space.updatedAt = Date.now();
        return { ok: true, id, reason, spaceId: space.id };
      }
      case "handoff.resolve":
      case "handoff.cancel":
      case "handoffCancel": {
        const id = String(args.id ?? "");
        const pending = handoffs.get(id);
        if (!pending) return false;
        handoffs.delete(id);
        const space = spaces.get(pending.spaceId);
        if (space) {
          space.status = "running";
          space.updatedAt = Date.now();
        }
        return true;
      }
      case "script.run":
        return await runScript(args);
      case "script.cancel":
        return false;
      case "storage.export":
        return { cookies: await (await ensureSpace()).context.storageState() };
      case "storage.import":
        return true;
      default:
        throw new Error(`未知的浏览器方法：${method}`);
    }
  };

  const close = async (): Promise<void> => {
    if (closing) return closing;
    closing = (async () => {
      for (const space of spaces.values()) {
        await space.context.close().catch(() => undefined);
      }
      spaces.clear();
      browserRef = null;
      contextRef = null;
      if (tempProfile) await rm(tempProfile, { recursive: true, force: true }).catch(() => undefined);
      tempProfile = null;
    })();
    return closing;
  };

  return { control: { invoke }, close };
}

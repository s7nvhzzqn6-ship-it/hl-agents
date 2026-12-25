import type { Tool, ToolContext, ToolResult } from "@hl/agent-core";
import { normalizeBrowserUrl, type BrowserSpaceView } from "@hl/contracts";
import type { VaultResolver } from "./bash.ts";
import {
  asObject,
  fail,
  InputError,
  optionalBoolean,
  optionalNumber,
  requiredString,
  truncateUtf8,
} from "./input.ts";
import { redactSecrets } from "./redact.ts";
import { verificationSummary, type BrowserVerificationInfo } from "./browser-verification.ts";
import { detectBrowserAuthChallenge, detectPromptInjectionRisk } from "../browser-auth.ts";

export { normalizeBrowserUrl };

/** 桌面壳提供的浏览器控制入口；Web 端没有该依赖，工具组不会被注册。 */
export interface BrowserControl {
  invoke(method: string, args?: Record<string, unknown>): Promise<unknown>;
}

type BrowserStateView = {
  url?: string;
  title?: string;
  loading?: boolean;
  activeTabId?: string;
  tabs?: BrowserTabView[];
  verification?: BrowserVerificationInfo;
};

type SnapshotView = {
  snapshot?: string;
  url?: string;
  title?: string;
  verification?: BrowserVerificationInfo;
};

type BrowserTabView = {
  id?: string;
  title?: string;
  url?: string;
  active?: boolean;
};

type ScreenshotView = {
  data?: string;
  url?: string;
  title?: string;
  width?: number;
  height?: number;
};

type HandoffResultView = {
  ok?: boolean;
  id?: string;
  reason?: string;
};

type ScriptResultView = {
  ok?: boolean;
  content?: string;
  data?: unknown;
  snapshot?: { version?: number; text?: string };
  error?: { code?: string; message?: string };
  meta?: Record<string, unknown>;
};

const MAX_SCREENSHOT_BYTES = 8 * 1024 * 1024;

function okResult(text: string, meta?: Record<string, unknown>): ToolResult {
  const capped = truncateUtf8(redactSecrets(text), 16_000);
  return { ok: true, content: capped.text, truncated: capped.truncated, meta };
}

function decodeScreenshot(data: string): Buffer | null {
  if (!data || data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return null;
  const bytes = Buffer.from(data, "base64");
  return bytes.length > 0 && bytes.toString("base64") === data ? bytes : null;
}

function optionalString(input: Record<string, unknown>, key: string): string | undefined {
  const value = input[key];
  if (value === undefined) return undefined;
  const text = requiredString(input, key);
  return text || undefined;
}

function formatTabs(tabs: BrowserTabView[]): string {
  if (tabs.length === 0) return "(没有标签页)";
  return tabs
    .map(
      (tab, index) =>
        `${tab.active ? "*" : " "} [${tab.id ?? `t${index + 1}`}] ${tab.title || "新标签页"} — ${tab.url || "about:blank"}`,
    )
    .join("\n");
}

function formatSpaces(spaces: BrowserSpaceView[]): string {
  if (spaces.length === 0) return "(没有 Space)";
  return spaces
    .map(
      (space, index) =>
        `${space.id === "s-default" ? "*" : " "} [${index + 1}] ${space.name || space.id} (${space.id}) — ${space.status} — ${space.pageIds.length} 个页面`,
    )
    .join("\n");
}

export function createBrowserUiTools(
  control: BrowserControl,
  options: { resolveVault?: VaultResolver } = {},
): Tool[] {
  /** 最近一次成功导航的地址，用于浏览器标签页/视图失效时自动重新打开恢复现场 */
  let lastPageUrl = "";
  const rememberUrl = (value: unknown): void => {
    if (typeof value === "string" && /^https?:\/\//i.test(value)) lastPageUrl = value;
  };
  const errorMessageOf = (error: unknown): string =>
    error instanceof Error ? error.message : String(error);
  const isStaleRefError = (message: string): boolean =>
    /找不到目标元素|请重新 snapshot|DOM Error while querying/i.test(message);
  const isContextLostError = (message: string): boolean =>
    /target closed|已销毁|destroyed|Cannot read properties of undefined \(reading '(debugger|isLoading|webContents|isDestroyed)'\)|Can't add a destroyed child view|启用浏览器调试域失败|open 已取消|找不到标签页/i.test(
      message,
    );
  const reopenLastPage = async (
    ctx: ToolContext,
  ): Promise<{ tabId?: string; url: string } | null> => {
    if (!lastPageUrl) return null;
    try {
      const state = await call<BrowserStateView>(
        "open",
        { url: lastPageUrl, newTab: true },
        ctx,
      );
      rememberUrl(state.url ?? lastPageUrl);
      return { tabId: state.activeTabId, url: state.url ?? lastPageUrl };
    } catch {
      return null;
    }
  };
  const callPage = async <T>(
    method: string,
    args: Record<string, unknown>,
    ctx: ToolContext,
    tabKey: "tabId" | "pageId" = "tabId",
  ): Promise<{ result: T; recovered: boolean }> => {
    try {
      const result = await call<T>(method, args, ctx);
      const record = result as Record<string, unknown> | null;
      if (record) rememberUrl(record.url);
      return { result, recovered: false };
    } catch (error) {
      const message = errorMessageOf(error);
      if (!isContextLostError(message)) throw error;
      const reopened = await reopenLastPage(ctx);
      if (!reopened) throw error;
      const retryArgs = { ...args, [tabKey]: reopened.tabId };
      const result = await call<T>(method, retryArgs, ctx);
      const record = result as Record<string, unknown> | null;
      if (record) rememberUrl(record.url);
      return { result, recovered: true };
    }
  };
  const withRecoveryNote = (text: string, recovered: boolean): string =>
    recovered ? "[已自动恢复浏览器会话]\n" + text : text;
  const resolveVaultValue = async (
    ref: string,
    target: string,
    purpose: "browser" | "browserUrl" = "browser",
  ): Promise<string> => {
    if (!/^vault:\/\/cred-[A-Za-z0-9_-]+(?:\/[a-z][a-z0-9_]{0,39})?$/.test(ref)) {
      throw new InputError("vaultRef must look like vault://cred-<id>/<field>");
    }
    if (!options.resolveVault) throw new InputError("此环境未启用保管库注入");
    const resolved = await options.resolveVault({ ref }, { purpose, target });
    if (!resolved.ok) throw new InputError(`${resolved.code}: ${resolved.message}`);
    return resolved.value;
  };

  const resolveVaultUrl = async (ref: string): Promise<string> => {
    const raw = (await resolveVaultValue(ref, "", "browserUrl")).trim();
    const url = normalizeBrowserUrl(raw);
    if (!url) throw new InputError("保管库里的地址字段不是有效的 http/https 地址");
    // 地址来自保管库先取出，再用真实 URL 复核 allowedHosts。
    await resolveVaultValue(ref, url, "browser");
    return url;
  };

  const call = async <T>(
    method: string,
    args: Record<string, unknown>,
    ctx?: ToolContext,
  ): Promise<T> => {
    const scriptTimeout = Math.min(310_000, Math.max(10_000, Number(args.timeoutMs ?? 60_000) + 10_000));
    const timeoutMs =
      method === "handoff"
        ? 5 * 60_000 + 10_000
        : method === "script.run"
          ? scriptTimeout
          : method === "wait"
            ? 40_000
            : 30_000;
    return await new Promise<T>((resolve, reject) => {
      let settled = false;
      const finish = (callback: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        ctx?.signal.removeEventListener("abort", onAbort);
        callback();
      };
      const timer = setTimeout(
        () => finish(() => reject(new Error(`浏览器方法 ${method} 超时`))),
        timeoutMs,
      );
      const onAbort = (): void => finish(() => reject(new Error(`${method} 已取消`)));
      ctx?.signal.addEventListener("abort", onAbort, { once: true });
      if (ctx?.signal.aborted) {
        onAbort();
        return;
      }
      void control.invoke(method, args).then(
        (value) => finish(() => resolve(value as T)),
        (error: unknown) =>
          finish(() => reject(error instanceof Error ? error : new Error(String(error)))),
      );
    });
  };

  const open: Tool = {
    name: "browser_open",
    risk: "read",
    idempotent: false,
    description:
      "在共享浏览器打开网页，返回当前页面的语义快照；可用 newTab 保留原页面。url 可直接给，或用 vaultRef 从保管库解析登录地址。遇到「验证您是真人 / Verify you are human」复选框会自动点击并等待通过。",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "目标网址，支持裸域名和 localhost" },
        vaultRef: { type: "string", description: "vault://<id>/<field>；从保管库读取目标地址" },
        newTab: { type: "boolean", description: "是否在新标签页打开" },
        tabId: { type: "string", description: "在指定标签页打开" },
      },
      additionalProperties: false,
    },
    async run(raw, ctx: ToolContext): Promise<ToolResult> {
      try {
        const input = asObject(raw);
        const rawUrl = optionalString(input, "url");
        const vaultRef = optionalString(input, "vaultRef");
        if (rawUrl && vaultRef) throw new InputError("use either url or vaultRef, not both");
        if (!rawUrl && !vaultRef) throw new InputError("url or vaultRef is required");
        const newTab = optionalBoolean(input, "newTab");
        const tabId = optionalString(input, "tabId");
        if (newTab && tabId) throw new InputError("newTab 和 tabId 不能同时使用");
        const url = vaultRef
          ? await resolveVaultUrl(vaultRef)
          : normalizeBrowserUrl(rawUrl ?? "");
        if (!url) throw new InputError("url 必须是有效的 http/https 地址或域名");
        let recovered = false;
        let state: BrowserStateView;
        try {
          state = await call<BrowserStateView>("open", { url, newTab, tabId }, ctx);
        } catch (error) {
          const message = errorMessageOf(error);
          if (!isContextLostError(message)) throw error;
          // 旧标签页/视图已销毁时，用新标签重开目标地址一次
          state = await call<BrowserStateView>("open", { url, newTab: true }, ctx);
          recovered = true;
        }
        rememberUrl(state.url ?? url);
        const snapResult = await callPage<SnapshotView>(
          "snapshot",
          { tabId: state.activeTabId },
          ctx,
        );
        const snap = snapResult.result;
        rememberUrl(snap.url);
        let displayUrl = state.url ?? url;
        if (vaultRef) {
          try {
            const parsed = new URL(displayUrl);
            displayUrl = `${parsed.protocol}//${parsed.hostname}`;
          } catch {
            displayUrl = "(保管库地址)";
          }
        }
        const verification = snap.verification ?? state.verification;
        const note = verificationSummary(verification);
        return okResult(
          withRecoveryNote(
            `已打开 ${displayUrl}\n标题：${state.title ?? ""}\n标签页：${state.activeTabId ?? ""}` +
              (note ? `\n\n[人机验证] ${note}` : "") +
              `\n\n${snap.snapshot ?? ""}`,
            recovered || snapResult.recovered,
          ),
          {
            url: displayUrl,
            activeTabId: state.activeTabId,
            ...(verification ? { verification } : {}),
            ...(recovered || snapResult.recovered ? { recovered: true } : {}),
          },
        );
      } catch (error) {
        return fail("BROWSER_ERROR", error instanceof Error ? error.message : String(error));
      }
    },
  };

  const snapshot: Tool = {
    name: "browser_snapshot",
    description:
      "读取当前（或指定）标签页的可交互元素、状态与可见文本，返回可用于操作的 e 编号。",
    risk: "read",
    idempotent: true,
    inputSchema: {
      type: "object",
      properties: { tabId: { type: "string", description: "可选：指定标签页 ID" } },
      additionalProperties: false,
    },
    async run(raw, ctx: ToolContext): Promise<ToolResult> {
      try {
        const input = asObject(raw);
        const tabId = optionalString(input, "tabId");
        const { result, recovered } = await callPage<SnapshotView>("snapshot", { tabId }, ctx);
        rememberUrl(result.url);
        const note = verificationSummary(result.verification);
        return okResult(
          withRecoveryNote(
            (note ? `[人机验证] ${note}\n\n` : "") + (result.snapshot ?? ""),
            recovered,
          ),
          {
            url: result.url ?? "",
            title: result.title ?? "",
            ...(result.verification ? { verification: result.verification } : {}),
            ...(recovered ? { recovered: true } : {}),
          },
        );
      } catch (error) {
        return fail("BROWSER_ERROR", error instanceof Error ? error.message : String(error));
      }
    },
  };

  const screenshot: Tool = {
    name: "browser_screenshot",
    description:
      "截取当前（或指定）标签页的可见画面并作为图像返回，用于分析图表、布局、报错和页面状态",
    risk: "read",
    idempotent: true,
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "string", description: "可选：指定标签页 ID" },
        fullPage: { type: "boolean", description: "是否截取整页，默认只截可视区域" },
      },
      additionalProperties: false,
    },
    async run(raw, ctx: ToolContext): Promise<ToolResult> {
      try {
        const input = asObject(raw);
        const tabId = optionalString(input, "tabId");
        const fullPage = optionalBoolean(input, "fullPage") ?? false;
        const { result, recovered } = await callPage<ScreenshotView>(
          "screenshot",
          { tabId, fullPage },
          ctx,
        );
        rememberUrl(result.url);
        const decoded = decodeScreenshot(result.data ?? "");
        if (!decoded) return fail("BROWSER_ERROR", "截图数据不是有效的 base64 PNG");
        const bytes = decoded.length;
        if (bytes > MAX_SCREENSHOT_BYTES) {
          return fail(
            "TOO_LARGE",
            `截图超过 8MB（${bytes} 字节），请改用可视区域截图或缩小窗口后再试`,
          );
        }
        const data = decoded.toString("base64");
        return {
          ok: true,
          content: `已截取页面图像：${result.title ?? ""} ${redactSecrets(result.url ?? "")}（${result.width ?? 0}×${result.height ?? 0}，${bytes} 字节）。`,
          images: [{ url: `data:image/png;base64,${data}`, detail: "auto" }],
          meta: {
            url: redactSecrets(result.url ?? ""),
            title: result.title ?? "",
            width: result.width ?? 0,
            height: result.height ?? 0,
            bytes,
            fullPage,
            ...(recovered ? { recovered: true } : {}),
          },
        };
      } catch (error) {
        return fail("BROWSER_ERROR", error instanceof Error ? error.message : String(error));
      }
    },
  };

  const act: Tool = {
    name: "browser_act",
    description:
      "在共享浏览器上执行点击、输入、按键、滚动、选择或悬停；优先使用 snapshot 返回的 e 编号。fill 可传 vaultRef，由工具在宿主侧解析保管库值并填入，模型不会看到明文。",
    risk: "write",
    idempotent: false,
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["click", "fill", "press", "scroll", "select", "hover"],
        },
        ref: { type: "string", description: "snapshot 返回的 e 编号" },
        selector: { type: "string", description: "CSS 选择器，作为 ref 的备选" },
        value: { type: "string", description: "fill/select 的值；fill 时可改用 vaultRef" },
        vaultRef: {
          type: "string",
          description: "vault://<id>/<field>；仅 fill 可用，明文不进入对话或工具结果",
        },
        key: { type: "string", description: "press 的键名，如 Enter、Tab、Escape、Ctrl+Enter" },
        direction: { type: "string", enum: ["up", "down"], description: "scroll 方向" },
        deltaY: { type: "number", description: "scroll 像素，默认 600" },
        tabId: { type: "string", description: "可选：指定标签页 ID" },
      },
      required: ["action"],
      additionalProperties: false,
    },
    async run(raw, ctx: ToolContext): Promise<ToolResult> {
      try {
        const input = asObject(raw);
        const action = requiredString(input, "action");
        if (!["click", "fill", "press", "scroll", "select", "hover"].includes(action)) {
          throw new InputError("action must be click / fill / press / scroll / select / hover");
        }
        const ref = optionalString(input, "ref");
        const selector = optionalString(input, "selector");
        const value = input.value === undefined ? undefined : requiredString(input, "value");
        const vaultRef = optionalString(input, "vaultRef");
        const key = optionalString(input, "key");
        let tabId = optionalString(input, "tabId");
        const direction = optionalString(input, "direction");
        const deltaY = optionalNumber(input, "deltaY");
        if (!ref && !selector && !["press", "scroll"].includes(action)) {
          throw new InputError("provide ref or selector for this action");
        }
        if (vaultRef && action !== "fill") {
          throw new InputError("vaultRef is only supported by fill");
        }
        if (vaultRef && value !== undefined) {
          throw new InputError("use either value or vaultRef, not both");
        }
        if (action === "select" && value === undefined) {
          throw new InputError("select requires value");
        }
        if (action === "fill" && value === undefined && !vaultRef) {
          throw new InputError("fill requires value or vaultRef");
        }
        if (direction !== undefined && !["up", "down"].includes(direction)) {
          throw new InputError("direction must be up or down");
        }
        let fillValue = value;
        let expectedOrigin: string | undefined;
        let recovered = false;
        if (vaultRef) {
          let state: { url?: string };
          try {
            state = await call<{ url?: string }>("state", { tabId }, ctx);
          } catch (error) {
            const message = errorMessageOf(error);
            if (!isContextLostError(message)) throw error;
            const reopened = await reopenLastPage(ctx);
            if (!reopened) throw error;
            tabId = reopened.tabId;
            recovered = true;
            state = await call<{ url?: string }>("state", { tabId }, ctx);
          }
          const target = state.url ?? "";
          rememberUrl(target);
          if (!target) throw new InputError("目标标签页还没有可用地址，无法校验保管库来源");
          let parsedTarget: URL;
          try {
            parsedTarget = new URL(target);
          } catch {
            throw new InputError("目标标签页地址无效，无法校验保管库来源");
          }
          if (!["http:", "https:"].includes(parsedTarget.protocol)) {
            throw new InputError("保管库凭证只能注入 http/https 页面");
          }
          expectedOrigin = parsedTarget.origin;
          fillValue = await resolveVaultValue(vaultRef, target);
        }
        const actArgs = {
          action,
          ref,
          selector,
          value: fillValue,
          secret: Boolean(vaultRef),
          expectedOrigin,
          key,
          direction,
          deltaY,
          tabId,
        };
        const freshSnapshot = async (): Promise<string> => {
          const snap = await call<SnapshotView>("snapshot", { tabId }, ctx).catch(() => null);
          if (!snap) return "";
          rememberUrl(snap.url);
          return snap.snapshot ?? "";
        };
        let result: {
          ok?: boolean;
          detail?: Record<string, unknown>;
          snapshot?: string;
        };
        try {
          result = await call("act", actArgs, ctx);
        } catch (error) {
          const message = errorMessageOf(error);
          if (isStaleRefError(message)) {
            // ref 过期：自动刷新快照后再试一次；仍失败则把最新快照带回去让模型按新编号操作
            const snapshot = await freshSnapshot();
            if (!snapshot) throw error;
            try {
              result = await call("act", actArgs, ctx);
              recovered = true;
            } catch (retryError) {
              return fail(
                "BROWSER_ERROR",
                `${errorMessageOf(retryError)}\n\n已自动刷新页面快照，请用最新编号重试：\n${snapshot}`,
              );
            }
          } else if (isContextLostError(message)) {
            const reopened = await reopenLastPage(ctx);
            if (!reopened) throw error;
            tabId = reopened.tabId;
            recovered = true;
            if (vaultRef) {
              const state = await call<{ url?: string }>("state", { tabId }, ctx);
              const target = state.url ?? "";
              if (!target) throw new InputError("目标标签页还没有可用地址，无法校验保管库来源");
              const parsedTarget = new URL(target);
              if (!["http:", "https:"].includes(parsedTarget.protocol)) {
                throw new InputError("保管库凭证只能注入 http/https 页面");
              }
              if (parsedTarget.origin !== expectedOrigin) {
                throw new InputError("自动恢复后页面来源已变化，拒绝注入保管库凭证");
              }
            }
            result = await call("act", { ...actArgs, tabId }, ctx);
          } else {
            throw error;
          }
        }
        if (result.ok === false || result.detail?.blocked === true) {
          return fail(
            "BROWSER_BLOCKED",
            String(result.detail?.reason ?? "浏览器拒绝执行该操作"),
          );
        }
        let text = `操作完成：${action}\n结果：${JSON.stringify(result.detail ?? {})}\n\n${result.snapshot ?? ""}`;
        if (vaultRef && fillValue) text = text.split(fillValue).join("[redacted]");
        return okResult(withRecoveryNote(text, recovered), {
          action,
          detail: result.detail ?? {},
          ...(recovered ? { recovered: true } : {}),
        });
      } catch (error) {
        return fail("BROWSER_ERROR", errorMessageOf(error));
      }
    },
  };

  const read: Tool = {
    name: "browser_read",
    description:
      "读取当前（或指定）标签页或指定元素的可见文本，用于提取结果和验证页面状态。",
    risk: "read",
    idempotent: true,
    inputSchema: {
      type: "object",
      properties: {
        selector: { type: "string" },
        maxChars: { type: "number" },
        tabId: { type: "string" },
      },
      additionalProperties: false,
    },
    async run(raw, ctx: ToolContext): Promise<ToolResult> {
      try {
        const input = asObject(raw);
        const selector = optionalString(input, "selector");
        const tabId = optionalString(input, "tabId");
        const requested = optionalNumber(input, "maxChars");
        const maxChars =
          requested === undefined
            ? 8000
            : Math.min(Math.max(Math.floor(requested), 200), 50_000);
        const { result, recovered } = await callPage<{
          text?: string;
          url?: string;
          title?: string;
        }>("read", { selector, maxChars, tabId }, ctx);
        rememberUrl(result.url);
        return okResult(
          withRecoveryNote(
            `url: ${result.url ?? ""}\ntitle: ${result.title ?? ""}\n\n${result.text ?? ""}`,
            recovered,
          ),
          {
            url: result.url ?? "",
            title: result.title ?? "",
            ...(recovered ? { recovered: true } : {}),
          },
        );
      } catch (error) {
        return fail("BROWSER_ERROR", error instanceof Error ? error.message : String(error));
      }
    },
  };

  const observe: Tool = {
    name: "browser_observe",
    description:
      "读取自上次调用以来的浏览器 console 日志和网络请求记录（状态码 + URL，不含响应体；凭据已按名称脱敏，但不保证绝不出现敏感值）。适合验证前端生成结果。",
    risk: "read",
    idempotent: false,
    inputSchema: {
      type: "object",
      properties: { tabId: { type: "string" } },
      additionalProperties: false,
    },
    async run(raw, ctx: ToolContext): Promise<ToolResult> {
      try {
        const input = asObject(raw);
        const tabId = optionalString(input, "tabId");
        const { result, recovered } = await callPage<{
          console?: string[];
          network?: string[];
        }>("observe", { tabId }, ctx);
        return okResult(
          withRecoveryNote(
            `console:\n${(result.console ?? []).join("\n") || "(none)"}\n\nnetwork:\n${(result.network ?? []).join("\n") || "(none)"}`,
            recovered,
          ),
          {
            consoleCount: result.console?.length ?? 0,
            networkCount: result.network?.length ?? 0,
            ...(recovered ? { recovered: true } : {}),
          },
        );
      } catch (error) {
        return fail("BROWSER_ERROR", error instanceof Error ? error.message : String(error));
      }
    },
  };

  const wait: Tool = {
    name: "browser_wait",
    description:
      "等待页面加载完成、某个元素出现，或元素包含指定文本；避免用固定 sleep 猜测时机。",
    risk: "read",
    idempotent: false,
    inputSchema: {
      type: "object",
      properties: {
        selector: { type: "string", description: "要等待的 CSS 选择器" },
        text: { type: "string", description: "元素需要包含的文本" },
        timeoutMs: { type: "number", description: "超时毫秒，默认 8000，最大 30000" },
        tabId: { type: "string" },
      },
      additionalProperties: false,
    },
    async run(raw, ctx: ToolContext): Promise<ToolResult> {
      try {
        const input = asObject(raw);
        const selector = optionalString(input, "selector");
        const text = optionalString(input, "text");
        const requested = optionalNumber(input, "timeoutMs");
        const timeoutMs =
          requested === undefined
            ? undefined
            : Math.min(Math.max(Math.floor(requested), 100), 30_000);
        const tabId = optionalString(input, "tabId");
        const { result, recovered } = await callPage<{ ok?: boolean; snapshot?: string }>(
          "wait",
          { selector, text, timeoutMs, tabId },
          ctx,
        );
        return okResult(withRecoveryNote(result.snapshot ?? "等待完成", recovered), {
          ok: result.ok ?? true,
          ...(recovered ? { recovered: true } : {}),
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return fail(/超时|timeout/i.test(message) ? "BROWSER_WAIT_TIMEOUT" : "BROWSER_ERROR", message);
      }
    },
  };

  const tabs: Tool = {
    name: "browser_tabs",
    description:
      "列出、新建、切换或关闭内置浏览器的标签页，用户与 Agent 操作的是同一组标签页。",
    risk: "write",
    idempotent: false,
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "new", "select", "close"] },
        tabId: { type: "string", description: "select/close 的目标标签页 ID" },
        url: { type: "string", description: "new 时可选：要打开的 http/https 地址" },
      },
      required: ["action"],
      additionalProperties: false,
    },
    async run(raw, ctx: ToolContext): Promise<ToolResult> {
      try {
        const input = asObject(raw);
        const action = requiredString(input, "action");
        if (!["list", "new", "select", "close"].includes(action)) {
          throw new InputError("action must be list / new / select / close");
        }
        const tabId = optionalString(input, "tabId");
        if ((action === "select" || action === "close") && !tabId) {
          throw new InputError("select / close requires tabId");
        }
        let url: string | undefined;
        if (action === "new" && input.url !== undefined) {
          url = normalizeBrowserUrl(requiredString(input, "url")) ?? undefined;
          if (!url) throw new InputError("url must be an http/https address");
        }
        let result: BrowserTabView[];
        let recovered = false;
        try {
          result = await call<BrowserTabView[]>("tabs", { action, tabId, url }, ctx);
        } catch (error) {
          const message = errorMessageOf(error);
          if (!isContextLostError(message)) throw error;
          // 视图销毁后新建标签页 / 重列列表通常可恢复；选择或关闭已失效标签交给调用方重试
          if (action === "select" || action === "close") throw error;
          result = await call<BrowserTabView[]>(
            "tabs",
            { action: action === "new" ? "new" : "list", tabId, url },
            ctx,
          );
          recovered = true;
        }
        return okResult(withRecoveryNote(`标签页：\n${formatTabs(result ?? [])}`, recovered), {
          tabs: result ?? [],
          action,
          ...(recovered ? { recovered: true } : {}),
        });
      } catch (error) {
        return fail("BROWSER_ERROR", errorMessageOf(error));
      }
    },
  };

  const handoff: Tool = {
    name: "browser_handoff",
    risk: "write",
    idempotent: false,
    description:
      "当自动化验证超过3次都无法成功之后，请求用户亲自操作共享浏览器，等待用户确认后继续。",
    inputSchema: {
      type: "object",
      properties: {
        reason: { type: "string", description: "告诉用户需要做什么，例如“请先完成登录”" },
      },
      additionalProperties: false,
    },
    async run(raw, ctx: ToolContext): Promise<ToolResult> {
      try {
        const input = asObject(raw);
        const reason = optionalString(input, "reason") ?? "需要人工操作浏览器";
        const result = await call<HandoffResultView>("handoff", { reason }, ctx);
        if (result.ok === false) {
          const detail = result.reason ?? "人工交接未完成";
          return fail(/超时|timeout/i.test(detail) ? "BROWSER_HANDOFF_TIMEOUT" : "BROWSER_HANDOFF_FAILED", detail);
        }
        return okResult(`用户已完成浏览器操作：${result.reason ?? reason}`, {
          handoffId: result.id ?? "",
          ok: true,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return fail(/超时|timeout/i.test(message) ? "BROWSER_HANDOFF_TIMEOUT" : "BROWSER_ERROR", message);
      }
    },
  };

  const script: Tool = {
    name: "browser_script",
    risk: "write",
    idempotent: false,
    description:
      "在共享浏览器中一次执行多步脚本。默认在 isolated world 中运行并只能调用 page/browser helpers；evaluate 与 cdp 需显式开启。vaultRefs 解析为占位符，用 page.fillVault(ref, placeholder) 注入，明文不进入脚本。",
    inputSchema: {
      type: "object",
      properties: {
        script: { type: "string", description: "JavaScript 脚本；可调用 page.click/fill/wait/snapshot 等 helper" },
        spaceId: { type: "string", description: "可选：目标 Space" },
        pageId: { type: "string", description: "可选：目标标签页" },
        timeoutMs: { type: "number", description: "脚本超时，默认 60000，最大 300000" },
        risk: { type: "string", enum: ["read", "write"], description: "read 时禁止写操作 helper" },
        allowMainWorld: { type: "boolean", description: "允许进入页面主世界执行；默认 false" },
        allowCdp: { type: "boolean", description: "允许 page.cdp；默认 false" },
        cdpMethods: { type: "array", items: { type: "string" }, description: "额外开放的 CDP 方法白名单" },
        vaultRefs: {
          type: "array",
          description: "vault:// 引用；解析后用占位符传给脚本，配合 page.fillVault 使用",
          items: {
            type: "object",
            properties: {
              ref: { type: "string" },
              field: { type: "string" },
            },
            required: ["ref"],
            additionalProperties: false,
          },
        },
      },
      required: ["script"],
      additionalProperties: false,
    },
    async run(raw, ctx: ToolContext): Promise<ToolResult> {
      let onAbort: (() => void) | undefined;
      try {
        const input = asObject(raw);
        const scriptText = requiredString(input, "script");
        if (!scriptText.trim()) throw new InputError("script 不能为空");
        const requested = optionalNumber(input, "timeoutMs");
        const timeoutMs = Math.min(Math.max(Math.floor(requested ?? 60_000), 1_000), 300_000);
        const risk = optionalString(input, "risk") ?? "write";
        if (risk !== "read" && risk !== "write") throw new InputError("risk 只能是 read 或 write");
        const spaceId = optionalString(input, "spaceId");
        const pageId = optionalString(input, "pageId");
        const allowMainWorld = optionalBoolean(input, "allowMainWorld") === true;
        const allowCdp = optionalBoolean(input, "allowCdp") === true;
        const cdpMethods = Array.isArray(input.cdpMethods)
          ? input.cdpMethods.filter((item): item is string => typeof item === "string")
          : [];
        const rawRefs = input.vaultRefs;
        if (rawRefs !== undefined && !Array.isArray(rawRefs)) {
          throw new InputError("vaultRefs 必须是数组");
        }

        const state = await call<BrowserStateView>("state", { tabId: pageId }, ctx);
        const target = state.url ?? "";
        const vaultValues: Array<{ placeholder: string; value: string }> = [];
        for (const [index, entry] of (rawRefs ?? []).entries()) {
          if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
            throw new InputError("vaultRefs[] 必须是对象");
          }
          const ref = requiredString(entry as Record<string, unknown>, "ref");
          const value = await resolveVaultValue(ref, target);
          vaultValues.push({ placeholder: `__HL_VAULT_${index}__`, value });
        }

        const scriptId = `js-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
        onAbort = (): void => {
          void control.invoke("script.cancel", { scriptId }).catch(() => undefined);
        };
        ctx?.signal.addEventListener("abort", onAbort, { once: true });

        const result = await call<ScriptResultView>(
          "script.run",
          {
            scriptId,
            script: scriptText,
            spaceId,
            pageId,
            timeoutMs,
            risk,
            allowMainWorld,
            allowCdp,
            cdpMethods,
            vaultValues,
          },
          ctx,
        );
        if (result.ok === false) {
          const detail = result.error?.message ?? result.content ?? result.error?.code ?? "脚本执行失败";
          return fail(result.error?.code ?? "BROWSER_SCRIPT_FAILED", detail);
        }

        const secrets = vaultValues.map((item) => item.value);
        let dataText = "";
        if (result.data !== undefined) {
          try {
            dataText = JSON.stringify(result.data, null, 2);
          } catch {
            dataText = String(result.data);
          }
          if (dataText.length > 12_000) dataText = `${dataText.slice(0, 12_000)}\n[truncated]`;
        }
        const content = [
          result.content ?? "脚本执行完成",
          result.snapshot?.text ? `快照 v${result.snapshot.version ?? 0}：\n${result.snapshot.text}` : "",
          dataText ? `返回数据：\n${dataText}` : "",
        ]
          .filter(Boolean)
          .join("\n\n");
        const capped = truncateUtf8(redactSecrets(content, secrets), 16_000);
        return {
          ok: true,
          content: capped.text,
          truncated: capped.truncated || result.meta?.truncated === true,
          meta: {
            scriptId: result.meta?.scriptId ?? scriptId,
            durationMs: result.meta?.durationMs ?? 0,
            truncated: capped.truncated || result.meta?.truncated === true,
            snapshotVersion: result.snapshot?.version,
            ...(spaceId ? { spaceId } : {}),
            ...(pageId ? { pageId } : {}),
          },
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const code = /已取消/.test(message) ? "BROWSER_SCRIPT_CANCELLED" : "BROWSER_ERROR";
        return fail(code, message);
      } finally {
        if (onAbort && ctx) ctx.signal.removeEventListener("abort", onAbort);
      }
    },
  };

  const spaceCreate: Tool = {
    name: "browser_space_create",
    risk: "write",
    idempotent: false,
    description: "创建独立的浏览器任务 Space；Space 隔离页面与焦点，但共享当前浏览器登录态。",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Space 名称" },
        persistent: { type: "boolean", description: "是否保留该 Space；默认临时 Space" },
      },
      additionalProperties: false,
    },
    async run(raw, ctx: ToolContext): Promise<ToolResult> {
      try {
        const input = asObject(raw);
        const result = await call<BrowserSpaceView>(
          "space.create",
          {
            ...(optionalString(input, "name") ? { name: optionalString(input, "name") } : {}),
            persistent: optionalBoolean(input, "persistent") === true,
          },
          ctx,
        );
        return okResult(`已创建 Space ${result.name || result.id}（${result.id}）`, { space: result });
      } catch (error) {
        return fail("BROWSER_ERROR", error instanceof Error ? error.message : String(error));
      }
    },
  };

  const spaceList: Tool = {
    name: "browser_space_list",
    risk: "read",
    idempotent: true,
    description: "列出当前可用的浏览器 Space、状态与页面数量。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    async run(_raw, ctx: ToolContext): Promise<ToolResult> {
      try {
        const result = await call<BrowserSpaceView[]>("space.list", {}, ctx);
        return okResult(`Space：\n${formatSpaces(result ?? [])}`, { spaces: result ?? [] });
      } catch (error) {
        return fail("BROWSER_ERROR", error instanceof Error ? error.message : String(error));
      }
    },
  };

  const spaceSelect: Tool = {
    name: "browser_space_select",
    risk: "write",
    idempotent: false,
    description: "切换 Agent 当前操作的浏览器 Space。",
    inputSchema: {
      type: "object",
      properties: { spaceId: { type: "string", description: "目标 Space ID" } },
      required: ["spaceId"],
      additionalProperties: false,
    },
    async run(raw, ctx: ToolContext): Promise<ToolResult> {
      try {
        const input = asObject(raw);
        const spaceId = requiredString(input, "spaceId");
        const result = await call<BrowserStateView>("space.select", { spaceId }, ctx);
        return okResult(`已切换到 Space ${spaceId}\n标题：${result.title ?? ""}`, {
          spaceId,
          activeTabId: result.activeTabId ?? "",
        });
      } catch (error) {
        return fail("BROWSER_ERROR", error instanceof Error ? error.message : String(error));
      }
    },
  };

  const spaceClose: Tool = {
    name: "browser_space_close",
    risk: "write",
    idempotent: false,
    description: "关闭一个非默认浏览器 Space，并释放其页面。",
    inputSchema: {
      type: "object",
      properties: { spaceId: { type: "string", description: "要关闭的 Space ID" } },
      required: ["spaceId"],
      additionalProperties: false,
    },
    async run(raw, ctx: ToolContext): Promise<ToolResult> {
      try {
        const input = asObject(raw);
        const spaceId = requiredString(input, "spaceId");
        const result = await call<boolean>("space.close", { spaceId }, ctx);
        return okResult(result ? `已关闭 Space ${spaceId}` : `Space ${spaceId} 未关闭`, {
          spaceId,
          closed: result === true,
        });
      } catch (error) {
        return fail("BROWSER_ERROR", error instanceof Error ? error.message : String(error));
      }
    },
  };

  const spaceControl: Tool = {
    name: "browser_space_control",
    risk: "write",
    idempotent: false,
    description: "暂停、继续或请求用户接管指定 Space；暂停/接管会阻止后续脚本 helper 继续执行。",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["pause", "resume", "takeover"] },
        spaceId: { type: "string", description: "目标 Space ID" },
      },
      required: ["action", "spaceId"],
      additionalProperties: false,
    },
    async run(raw, ctx: ToolContext): Promise<ToolResult> {
      try {
        const input = asObject(raw);
        const action = requiredString(input, "action");
        if (!["pause", "resume", "takeover"].includes(action)) {
          throw new InputError("action 只能是 pause / resume / takeover");
        }
        const spaceId = requiredString(input, "spaceId");
        const result = await call<BrowserSpaceView>(`space.${action}`, { spaceId }, ctx);
        return okResult(`Space ${spaceId} 已${action === "pause" ? "暂停" : action === "resume" ? "继续" : "进入人工接管"}`, {
          space: result,
          action,
        });
      } catch (error) {
        return fail("BROWSER_ERROR", error instanceof Error ? error.message : String(error));
      }
    },
  };

  const authDetect: Tool = {
    name: "browser_auth_detect",
    description:
      "检测当前网页是否处于登录、短信/邮箱验证码、图片验证码、扫码登录或滑块/行为验证阶段；" +
      "对图片验证码返回页面截图供你识别并填写；对滑块/点选类验证会暂停当前 Space 并请求用户接管，完成后继续。",
    risk: "read",
    idempotent: true,
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "string", description: "可选：指定标签页 ID" },
        includeScreenshot: { type: "boolean", description: "是否附带页面截图（默认附带）" },
        autoHandoff: { type: "boolean", description: "遇到滑块/扫码等人工验证时是否自动请求接管（默认 true）" },
      },
      additionalProperties: false,
    },
    async run(raw, ctx): Promise<ToolResult> {
      try {
        const input = asObject(raw);
        const tabId = optionalString(input, "tabId");
        const includeScreenshot = optionalBoolean(input, "includeScreenshot") ?? true;
        const autoHandoff = optionalBoolean(input, "autoHandoff") ?? true;
        const { result: snap } = await callPage<SnapshotView>("snapshot", { tabId }, ctx);
        const detection = detectBrowserAuthChallenge({
          url: snap.url,
          title: snap.title,
          text: snap.snapshot ?? "",
        });
        const injectionRisk = detectPromptInjectionRisk(`${snap.title ?? ""}\n${snap.snapshot ?? ""}`);
        let handoff: { ok?: boolean; id?: string; reason?: string } | undefined;
        if (detection.needsHuman && autoHandoff) {
          handoff = await call<{ ok?: boolean; id?: string; reason?: string }>(
            "handoff",
            { reason: detection.guidance },
            ctx,
          );
        }
        let images: Array<{ url: string; detail?: "auto" }> | undefined;
        if (includeScreenshot && (!detection.needsHuman || detection.kind === "static_captcha")) {
          try {
            const shot = await call<ScreenshotView>("screenshot", { tabId }, ctx);
            const decoded = decodeScreenshot(shot.data ?? "");
            if (decoded && decoded.length <= MAX_SCREENSHOT_BYTES) {
              images = [{ url: `data:image/png;base64,${decoded.toString("base64")}`, detail: "auto" }];
            }
          } catch {
            // 截图失败不影响分类结果
          }
        }
        const detail =
          `登录/验证检测：${detection.kind}\n` +
          `自动可处理：${detection.autoSolvable ? "是" : "否"}；需要用户接管：${detection.needsHuman ? "是" : "否"}\n` +
          `建议：${detection.guidance}` +
          (injectionRisk.suspicious ? `\n[安全提示] ${injectionRisk.guidance}` : "") +
          (handoff ? `\n已请求人工接管：${handoff.id ?? "(未返回 id)"}${handoff.reason ? "（" + handoff.reason + "）" : ""}` : "");
        return {
          ok: true,
          content: detail,
          ...(images ? { images } : {}),
          meta: {
            detection,
            injectionRisk,
            ...(handoff ? { handoff } : {}),
            ...(snap.url ? { url: redactSecrets(snap.url) } : {}),
            ...(snap.title ? { title: snap.title } : {}),
          },
        };
      } catch (error) {
        return fail("BROWSER_ERROR", error instanceof Error ? error.message : String(error));
      }
    },
  };

  return [
    open,
    snapshot,
    screenshot,
    authDetect,
    act,
    read,
    observe,
    wait,
    tabs,
    handoff,
    script,
    spaceCreate,
    spaceList,
    spaceSelect,
    spaceClose,
    spaceControl,
  ];
}

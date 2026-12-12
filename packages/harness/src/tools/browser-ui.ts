import type { Tool, ToolContext, ToolResult } from "@hl/agent-core";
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
};

type SnapshotView = {
  snapshot?: string;
  url?: string;
  title?: string;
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

const MAX_SCREENSHOT_BYTES = 8 * 1024 * 1024;

function redactText(value: string): string {
  return value
    .replace(
      /(authorization|api[-_]?key|token|password|passwd|secret|otp|one[-_]?time[-_]?code)([=:]\s*)([^\s&,;"']+)/gi,
      (_match, key: string, separator: string) => `${key}${separator}[redacted]`,
    )
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]");
}

function okResult(text: string, meta?: Record<string, unknown>): ToolResult {
  const capped = truncateUtf8(redactText(text), 16_000);
  return { ok: true, content: capped.text, truncated: capped.truncated, meta };
}

/**
 * 把域名、localhost 或完整 URL 规范化为可导航地址。
 * 桌面端内置浏览器明确支持本地开发服务预览，因此这里允许 loopback；这是与 fetch 型 browser 工具不同的信任边界。
 */
export function normalizeBrowserUrl(raw: string): string | null {
  const value = raw.trim();
  if (!value) return null;
  if (/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(value)) return `http://${value}`;
  try {
    const parsed = new URL(value);
    return ["http:", "https:"].includes(parsed.protocol) ? parsed.toString() : null;
  } catch {
    if (/^[^\s/?#]+\.[^\s/?#]+/.test(value)) return `https://${value}`;
    return null;
  }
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

export function createBrowserUiTools(
  control: BrowserControl,
  options: { resolveVault?: VaultResolver } = {},
): Tool[] {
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
    const timeoutMs =
      method === "handoff" ? 5 * 60_000 + 10_000 : method === "wait" ? 40_000 : 30_000;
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
      "在共享浏览器打开网页，返回当前页面的语义快照；可用 newTab 保留原页面。url 可直接给，或用 vaultRef 从保管库解析登录地址。",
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
        const url = vaultRef
          ? await resolveVaultUrl(vaultRef)
          : normalizeBrowserUrl(rawUrl ?? "");
        if (!url) throw new InputError("url 必须是有效的 http/https 地址或域名");
        const state = await call<BrowserStateView>(
          "open",
          { url, newTab: optionalBoolean(input, "newTab"), tabId: optionalString(input, "tabId") },
          ctx,
        );
        const snap = await call<SnapshotView>("snapshot", { tabId: state.activeTabId }, ctx);
        let displayUrl = state.url ?? url;
        if (vaultRef) {
          try {
            const parsed = new URL(displayUrl);
            displayUrl = `${parsed.protocol}//${parsed.hostname}`;
          } catch {
            displayUrl = "(保管库地址)";
          }
        }
        return okResult(
          `已打开 ${displayUrl}\n标题：${state.title ?? ""}\n标签页：${state.activeTabId ?? ""}\n\n${snap.snapshot ?? ""}`,
          { url: displayUrl, activeTabId: state.activeTabId },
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
        const result = await call<SnapshotView>("snapshot", { tabId }, ctx);
        return okResult(result.snapshot ?? "", {
          url: result.url ?? "",
          title: result.title ?? "",
        });
      } catch (error) {
        return fail("BROWSER_ERROR", error instanceof Error ? error.message : String(error));
      }
    },
  };

  const screenshot: Tool = {
    name: "browser_screenshot",
    description:
      "截取当前（或指定）标签页的可见画面并作为图像返回，用于分析图表、布局、报错和页面状态；不要用于识别或绕过图形验证码、滑块等访问控制。",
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
        const result = await call<ScreenshotView>("screenshot", { tabId, fullPage }, ctx);
        const bytes = Buffer.from(result.data ?? "", "base64").length;
        if (bytes === 0) return fail("BROWSER_ERROR", "截图为空");
        if (bytes > MAX_SCREENSHOT_BYTES) {
          return fail(
            "TOO_LARGE",
            `截图超过 8MB（${bytes} 字节），请改用可视区域截图或缩小窗口后再试`,
          );
        }
        return {
          ok: true,
          content: `已截取页面图像：${result.title ?? ""} ${redactText(result.url ?? "")}（${result.width ?? 0}×${result.height ?? 0}，${bytes} 字节）。`,
          images: [{ url: `data:image/png;base64,${result.data}`, detail: "auto" }],
          meta: {
            url: redactText(result.url ?? ""),
            title: result.title ?? "",
            width: result.width ?? 0,
            height: result.height ?? 0,
            bytes,
            fullPage,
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
        const tabId = optionalString(input, "tabId");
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
        if (vaultRef) {
          const state = await call<{ url?: string }>("state", { tabId }, ctx);
          const target = state.url ?? "";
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
        const result = await call<{
          ok?: boolean;
          detail?: Record<string, unknown>;
          snapshot?: string;
        }>(
          "act",
          {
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
          },
          ctx,
        );
        if (result.ok === false || result.detail?.blocked === true) {
          return fail(
            "BROWSER_BLOCKED",
            String(result.detail?.reason ?? "浏览器拒绝执行该操作"),
          );
        }
        let text = `操作完成：${action}\n结果：${JSON.stringify(result.detail ?? {})}\n\n${result.snapshot ?? ""}`;
        if (vaultRef && fillValue) text = text.split(fillValue).join("[redacted]");
        return okResult(text, { action, detail: result.detail ?? {} });
      } catch (error) {
        return fail("BROWSER_ERROR", error instanceof Error ? error.message : String(error));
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
        const result = await call<{ text?: string; url?: string; title?: string }>(
          "read",
          { selector, maxChars, tabId },
          ctx,
        );
        return okResult(
          `url: ${result.url ?? ""}\ntitle: ${result.title ?? ""}\n\n${result.text ?? ""}`,
          { url: result.url ?? "", title: result.title ?? "" },
        );
      } catch (error) {
        return fail("BROWSER_ERROR", error instanceof Error ? error.message : String(error));
      }
    },
  };

  const observe: Tool = {
    name: "browser_observe",
    description:
      "读取自上次调用以来的浏览器 console 日志和网络响应（凭据已按名称脱敏，但不保证绝不出现敏感值）。适合验证前端生成结果。",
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
        const result = await call<{ console?: string[]; network?: string[] }>(
          "observe",
          { tabId },
          ctx,
        );
        return okResult(
          `console:\n${(result.console ?? []).join("\n") || "(none)"}\n\nnetwork:\n${(result.network ?? []).join("\n") || "(none)"}`,
          {
            consoleCount: result.console?.length ?? 0,
            networkCount: result.network?.length ?? 0,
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
        const result = await call<{ ok?: boolean; snapshot?: string }>(
          "wait",
          { selector, text, timeoutMs, tabId },
          ctx,
        );
        return okResult(result.snapshot ?? "等待完成", { ok: result.ok ?? true });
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
        const result = await call<BrowserTabView[]>("tabs", { action, tabId, url }, ctx);
        return okResult(`标签页：\n${formatTabs(result ?? [])}`, { tabs: result ?? [], action });
      } catch (error) {
        return fail("BROWSER_ERROR", error instanceof Error ? error.message : String(error));
      }
    },
  };

  const handoff: Tool = {
    name: "browser_handoff",
    risk: "read",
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

  return [open, snapshot, screenshot, act, read, observe, wait, tabs, handoff];
}

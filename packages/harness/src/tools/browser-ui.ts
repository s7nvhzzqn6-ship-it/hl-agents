import type { Tool, ToolContext, ToolResult } from "@hl/agent-core";
import { asObject, fail, InputError, optionalNumber, requiredString, truncateUtf8 } from "./input.ts";

/** 桌面壳提供的浏览器控制入口；Web 端没有该依赖，工具组不会被注册。 */
export interface BrowserControl {
  invoke(method: string, args?: Record<string, unknown>): Promise<unknown>;
}

type BrowserStateView = {
  url?: string;
  title?: string;
  loading?: boolean;
};

type SnapshotView = {
  snapshot?: string;
  url?: string;
  title?: string;
};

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

export function createBrowserUiTools(control: BrowserControl): Tool[] {
  const call = async <T>(
    method: string,
    args: Record<string, unknown>,
    ctx?: ToolContext,
  ): Promise<T> => {
    const timeoutMs = method === "handoff" ? 5 * 60 * 1000 : 30_000;
    return await new Promise<T>((resolve, reject) => {
      let settled = false;
      const finish = (callback: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        ctx?.signal.removeEventListener("abort", onAbort);
        callback();
      };
      const timer = setTimeout(() => finish(() => reject(new Error(`${method} timed out`))), timeoutMs);
      const onAbort = (): void => finish(() => reject(new Error(`${method} aborted`)));
      ctx?.signal.addEventListener("abort", onAbort, { once: true });
      void control.invoke(method, args).then(
        (value) => finish(() => resolve(value as T)),
        (error: unknown) =>
          finish(() => reject(error instanceof Error ? error : new Error(String(error)))),
      );
    });
  };

  const open: Tool = {
    name: "browser_open",
    description:
      "在桌面端右侧浏览器面板打开一个网页，返回带编号的语义快照。使用 http/https 地址；登录、验证码和支付步骤应交给用户完成。",
    risk: "read",
    idempotent: false,
    inputSchema: {
      type: "object",
      properties: { url: { type: "string" } },
      required: ["url"],
      additionalProperties: false,
    },
    async run(raw, ctx: ToolContext): Promise<ToolResult> {
      try {
        const input = asObject(raw);
        const url = requiredString(input, "url");
        if (!/^https?:\/\//i.test(url)) return fail("INVALID_ARGS", "url must start with http:// or https://");
        const state = await call<BrowserStateView>("open", { url }, ctx);
        const snap = await call<SnapshotView>("snapshot", {}, ctx);
        return okResult(
          `已打开 ${state.url ?? url}\n标题：${state.title ?? ""}\n\n${snap.snapshot ?? ""}`,
          { url: state.url ?? url, title: state.title ?? "" },
        );
      } catch (error) {
        return fail("BROWSER_ERROR", error instanceof Error ? error.message : String(error));
      }
    },
  };

  const snapshot: Tool = {
    name: "browser_snapshot",
    description:
      "读取当前网页的紧凑语义快照：可交互元素带 [e1]/[e2] 编号，并附可见文本。点击和填写应优先使用这里的 ref。",
    risk: "read",
    idempotent: true,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    async run(_raw: unknown, ctx: ToolContext): Promise<ToolResult> {
      try {
        const snap = await call<SnapshotView>("snapshot", {}, ctx);
        return okResult(snap.snapshot ?? "(empty snapshot)", {
          url: snap.url ?? "",
          title: snap.title ?? "",
        });
      } catch (error) {
        return fail("BROWSER_ERROR", error instanceof Error ? error.message : String(error));
      }
    },
  };

  const act: Tool = {
    name: "browser_act",
    description:
      "在右侧浏览器中执行一步操作。优先用 browser_snapshot 给出的 ref；ref 失效时可用 selector。fill 不要用于密码或验证码。",
    risk: "write",
    idempotent: false,
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["click", "fill", "press", "scroll"] },
        ref: { type: "string" },
        selector: { type: "string" },
        value: { type: "string" },
        key: { type: "string", enum: ["Enter", "Tab"] },
      },
      required: ["action"],
      additionalProperties: false,
    },
    async run(raw, ctx: ToolContext): Promise<ToolResult> {
      try {
        const input = asObject(raw);
        const action = requiredString(input, "action");
        if (!["click", "fill", "press", "scroll"].includes(action)) {
          throw new InputError("action must be click / fill / press / scroll");
        }
        const ref = input.ref === undefined ? undefined : requiredString(input, "ref");
        const selector = input.selector === undefined ? undefined : requiredString(input, "selector");
        const value = input.value === undefined ? undefined : requiredString(input, "value");
        const key = input.key === undefined ? undefined : requiredString(input, "key");
        if (!ref && !selector && action !== "press") {
          throw new InputError("provide ref or selector for this action");
        }
        if (action === "fill" && value === undefined) {
          throw new InputError("fill requires value");
        }
        const result = await call<{ ok?: boolean; detail?: Record<string, unknown>; snapshot?: string }>(
          "act",
          { action, ref, selector, value, key },
          ctx,
        );
        if (result.ok === false || result.detail?.blocked === true) {
          return fail(
            "BROWSER_BLOCKED",
            String(result.detail?.reason ?? "浏览器拒绝执行该操作"),
          );
        }
        return okResult(
          `操作完成：${action}\n结果：${JSON.stringify(result.detail ?? {})}\n\n${result.snapshot ?? ""}`,
          { action, detail: result.detail ?? {} },
        );
      } catch (error) {
        return fail("BROWSER_ERROR", error instanceof Error ? error.message : String(error));
      }
    },
  };

  const read: Tool = {
    name: "browser_read",
    description: "读取当前网页或指定元素的可见文本，用于提取结果和验证页面状态。",
    risk: "read",
    idempotent: true,
    inputSchema: {
      type: "object",
      properties: {
        selector: { type: "string" },
        maxChars: { type: "number" },
      },
      additionalProperties: false,
    },
    async run(raw, ctx: ToolContext): Promise<ToolResult> {
      try {
        const input = asObject(raw);
        const selector = input.selector === undefined ? undefined : requiredString(input, "selector");
        const requested = optionalNumber(input, "maxChars");
        const maxChars = requested === undefined ? 8000 : Math.min(Math.max(Math.floor(requested), 200), 50_000);
        const result = await call<{ text?: string; url?: string; title?: string }>(
          "read",
          { selector, maxChars },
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
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    async run(_raw: unknown, ctx: ToolContext): Promise<ToolResult> {
      try {
        const result = await call<{ console?: string[]; network?: string[] }>("observe", {}, ctx);
        return okResult(
          `console:\n${(result.console ?? []).join("\n") || "(none)"}\n\nnetwork:\n${(result.network ?? []).join("\n") || "(none)"}`,
          { consoleCount: result.console?.length ?? 0, networkCount: result.network?.length ?? 0 },
        );
      } catch (error) {
        return fail("BROWSER_ERROR", error instanceof Error ? error.message : String(error));
      }
    },
  };

  const handoff: Tool = {
    name: "browser_handoff",
    description:
      "把浏览器交给用户完成登录、2FA、支付、验证码等只有人能做的步骤。用户点击『完成后继续』后工具才返回；不要自己猜测验证码。",
    risk: "write",
    idempotent: false,
    inputSchema: {
      type: "object",
      properties: { reason: { type: "string" } },
      required: ["reason"],
      additionalProperties: false,
    },
    async run(raw, ctx: ToolContext): Promise<ToolResult> {
      try {
        const input = asObject(raw);
        const reason = requiredString(input, "reason");
        const result = await call<{ ok?: boolean; reason?: string }>("handoff", { reason }, ctx);
        if (!result.ok) return fail("HANDOFF_TIMEOUT", result.reason ?? "交接超时");
        return okResult(`用户已完成人工步骤：${reason}`, { reason });
      } catch (error) {
        return fail("BROWSER_ERROR", error instanceof Error ? error.message : String(error));
      }
    },
  };

  return [open, snapshot, act, read, observe, handoff];
}

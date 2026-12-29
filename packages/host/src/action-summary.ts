/**
 * 把动作/审批的原始工具名与参数转成用户能读懂的中文摘要；
 * 原始参数仍保留在记录里，仅在技术详情中按需展示。
 */

export interface DescribedAction {
  title: string;
  detail?: string;
}

function truncate(value: string, max: number): string {
  const text = value.replace(/\s+/g, " ").trim();
  return text.length > max ? text.slice(0, max) + "…" : text;
}

function textOf(input: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = input[key];
    if (typeof value === "string" && value.trim()) return value.trim();
    if (typeof value === "number" || typeof value === "boolean") return String(value);
  }
  return undefined;
}

function scalarText(value: unknown): string | undefined {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    const parts = value.map((entry) => scalarText(entry)).filter((entry): entry is string => Boolean(entry));
    return parts.length ? parts.join("、") : undefined;
  }
  if (value && typeof value === "object") {
    try {
      const json = JSON.stringify(value);
      return json.length > 120 ? json.slice(0, 120) + "…" : json;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function flattenFields(input: unknown, skip: string[] = []): string | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return scalarText(input);
  }
  const skipSet = new Set(skip);
  const parts: string[] = [];
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (skipSet.has(key)) continue;
    const text = scalarText(value);
    if (!text) continue;
    parts.push(`${key}：${truncate(text, 80)}`);
    if (parts.length >= 4) break;
  }
  return parts.length ? truncate(parts.join("；"), 240) : undefined;
}

const EMAIL_TOOLS = new Set(["send_email", "mail_send", "send_mail", "email_send"]);
const WRITE_TOOLS = new Set(["write", "write_file", "edit", "edit_file", "create_file", "append_file", "str_replace_editor"]);
const SHELL_TOOLS = new Set(["bash", "shell", "run_command", "exec", "terminal"]);

export function describeToolAction(toolName: string, input: unknown): DescribedAction {
  const name = toolName.trim();
  const lower = name.toLowerCase();
  const args =
    input && typeof input === "object" && !Array.isArray(input)
      ? (input as Record<string, unknown>)
      : {};
  if (EMAIL_TOOLS.has(lower)) {
    const to = textOf(args, ["to", "recipient", "recipients", "email"]);
    const subject = textOf(args, ["subject", "title"]);
    const body = textOf(args, ["body", "text", "content", "message"]);
    const cc = textOf(args, ["cc"]);
    const title = `发送邮件${subject ? `《${truncate(subject, 40)}》` : ""}${to ? `给 ${truncate(to, 40)}` : ""}`;
    const detail = [body ? truncate(body, 120) : "", cc ? `抄送 ${truncate(cc, 40)}` : ""].filter(Boolean).join(" · ");
    return { title, ...(detail ? { detail } : {}) };
  }
  if (lower === "http_request") {
    const method = (textOf(args, ["method"]) ?? "GET").toUpperCase();
    const url = textOf(args, ["url", "endpoint"]) ?? "";
    const title = `对外请求：${method} ${truncate(url || "未填写地址", 60)}`;
    const detail = flattenFields(args, ["method", "url"]);
    return { title, ...(detail ? { detail: `发送请求${detail ? ` · ${detail}` : ""}` } : {}) };
  }
  if (WRITE_TOOLS.has(lower)) {
    const path = textOf(args, ["path", "file_path", "file", "filename", "target"]);
    const content = textOf(args, ["content", "newText", "new_string", "text"]);
    const title = `${lower.includes("edit") ? "编辑文件" : "写入文件"}${path ? ` ${truncate(path, 80)}` : ""}`;
    const detail = content ? `内容：${truncate(content, 100)}` : flattenFields(args, ["path", "file_path", "file", "filename", "target"]);
    return { title, ...(detail ? { detail } : {}) };
  }
  if (/^(delete|remove)/.test(lower)) {
    const target = textOf(args, ["path", "file_path", "id", "name", "target", "url"]);
    return {
      title: `删除${target ? ` ${truncate(target, 60)}` : "资源"}`,
      ...(flattenFields(args, ["path", "file_path", "id", "name", "target", "url"])
        ? { detail: flattenFields(args, ["path", "file_path", "id", "name", "target", "url"])! }
        : {}),
    };
  }
  if (SHELL_TOOLS.has(lower)) {
    const command = textOf(args, ["command", "cmd", "script", "input"]);
    const title = `执行命令：${truncate(command ?? "（未填写命令）", 80)}`;
    const cwd = textOf(args, ["cwd", "workdir"]);
    return { title, ...(cwd ? { detail: `工作目录：${truncate(cwd, 80)}` } : {}) };
  }
  const detail = flattenFields(args);
  return {
    title: `执行操作：${name}`,
    ...(detail ? { detail } : {}),
  };
}

/**
 * 工作流运行上下文通常是 { event:{}, vars:{}, steps:{}, approvals:{} }：
 * 过滤空对象与纯内部键，只展示用户关心的变量与步骤摘要。
 */
export function summarizeWorkflowContext(context?: string): string | undefined {
  const raw = context?.trim();
  if (!raw) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return raw === "{}" || raw === "[]" ? undefined : truncate(raw, 300);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  const parts: string[] = [];
  const pushObject = (label: string, value: unknown, skipKeys: string[] = []) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    const entries = Object.entries(value as Record<string, unknown>).filter(
      ([key, entry]) => !skipKeys.includes(key) && scalarText(entry) !== undefined,
    );
    for (const [key, entry] of entries.slice(0, 5)) {
      const text = scalarText(entry);
      if (text) parts.push(`${label}${key}：${truncate(text, 100)}`);
    }
  };
  const vars = record.vars;
  if (vars && typeof vars === "object" && !Array.isArray(vars)) {
    pushObject("变量 ", vars);
  }
  const steps = record.steps;
  if (steps && typeof steps === "object" && !Array.isArray(steps)) {
    for (const [stepId, entry] of Object.entries(steps as Record<string, unknown>).slice(0, 5)) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const step = entry as Record<string, unknown>;
      const status = typeof step.status === "string" ? step.status : "";
      const summary = typeof step.summary === "string" && step.summary.trim() ? truncate(step.summary, 80) : "";
      const output = !summary && typeof step.output === "string" && step.output.trim() ? truncate(step.output, 80) : "";
      const text = [status, summary || output].filter(Boolean).join(" · ");
      if (text) parts.push(`步骤 ${stepId}：${text}`);
    }
  }
  for (const [key, value] of Object.entries(record)) {
    if (["vars", "steps", "approvals", "event", "notifications"].includes(key)) continue;
    const text = scalarText(value);
    if (text && text !== "{}" && text !== "[]") parts.push(`${key}：${truncate(text, 80)}`);
  }
  if (parts.length === 0) return undefined;
  return truncate(parts.join("；"), 300);
}

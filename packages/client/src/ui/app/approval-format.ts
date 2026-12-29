/** 审批弹窗展示格式化与“稍后处理”本地持久化。 */

const DISMISSED_KEY = "hl.approvals.dismissed.v1";
const MAX_DISMISSED = 200;

function truncate(value: string, max: number): string {
  const text = value.replace(/\s+/g, " ").trim();
  return text.length > max ? text.slice(0, max) + "…" : text;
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

/** 把工作流上下文/工具参数转成可读说明；全是空对象或内部占位时返回 undefined。 */
export function approvalDetailText(raw?: string): string | undefined {
  const text = raw?.trim();
  if (!text) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return text === "{}" || text === "[]" ? undefined : truncate(text, 300);
  }
  if (parsed === null || parsed === undefined) return undefined;
  if (typeof parsed !== "object") return truncate(String(parsed), 300);
  if (Array.isArray(parsed)) {
    const parts = parsed.map((entry) => scalarText(entry)).filter((entry): entry is string => Boolean(entry));
    return parts.length ? truncate(parts.join("；"), 300) : undefined;
  }
  const record = parsed as Record<string, unknown>;
  const parts: string[] = [];
  const vars = record.vars;
  if (vars && typeof vars === "object" && !Array.isArray(vars)) {
    for (const [key, value] of Object.entries(vars as Record<string, unknown>).slice(0, 5)) {
      const rendered = scalarText(value);
      if (rendered) parts.push(`变量 ${key}：${truncate(rendered, 100)}`);
    }
  }
  const steps = record.steps;
  if (steps && typeof steps === "object" && !Array.isArray(steps)) {
    for (const [stepId, value] of Object.entries(steps as Record<string, unknown>).slice(0, 5)) {
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      const step = value as Record<string, unknown>;
      const status = typeof step.status === "string" ? step.status : "";
      const summary = typeof step.summary === "string" && step.summary.trim() ? truncate(step.summary, 80) : "";
      const output = !summary && typeof step.output === "string" && step.output.trim() ? truncate(step.output, 80) : "";
      const line = [status, summary || output].filter(Boolean).join(" · ");
      if (line) parts.push(`步骤 ${stepId}：${line}`);
    }
  }
  for (const [key, value] of Object.entries(record)) {
    if (["vars", "steps", "approvals", "event", "notifications"].includes(key)) continue;
    const rendered = scalarText(value);
    if (rendered && rendered !== "{}" && rendered !== "[]") parts.push(`${key}：${truncate(rendered, 80)}`);
  }
  if (parts.length === 0) return undefined;
  return truncate(parts.join("；"), 300);
}

/** 技术详情只在有实际内容时展示；格式化 JSON 便于排查。 */
export function approvalTechnicalText(raw?: string): string | undefined {
  if (!raw?.trim() || !approvalDetailText(raw)) return undefined;
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw.trim();
  }
}

function storage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

export function loadDismissedApprovalIds(): Set<string> {
  const store = storage();
  if (!store) return new Set();
  try {
    const raw = JSON.parse(store.getItem(DISMISSED_KEY) ?? "[]") as unknown;
    if (!Array.isArray(raw)) return new Set();
    return new Set(raw.filter((entry): entry is string => typeof entry === "string" && entry.length > 0));
  } catch {
    return new Set();
  }
}

function saveDismissed(ids: Set<string>): void {
  const store = storage();
  if (!store) return;
  try {
    store.setItem(DISMISSED_KEY, JSON.stringify([...ids].slice(-MAX_DISMISSED)));
  } catch {
    // 存储不可用时退化为仅当前页面隐藏
  }
}

export function markApprovalDismissed(id: string): void {
  const ids = loadDismissedApprovalIds();
  ids.add(id);
  saveDismissed(ids);
}

export function forgetDismissedApproval(id: string): void {
  const ids = loadDismissedApprovalIds();
  if (!ids.delete(id)) return;
  saveDismissed(ids);
}

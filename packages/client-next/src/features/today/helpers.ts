import type {
  BotSummary,
  Matter,
  MatterEvent,
  MatterStatus,
  NeedsYouSource,
} from "@hl/contracts";

export type BadgeTone = "neutral" | "info" | "success" | "warning" | "danger" | "brand" | "outline";

export type TodayTabKey = "needs" | "following" | "suggestions" | "notices";

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return "操作失败，请稍后重试";
}

export function formatDateTime(ts: number | undefined): string {
  if (!ts) return "—";
  try {
    return new Date(ts).toLocaleString("zh-CN", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
  } catch {
    return "—";
  }
}

export function formatRelativeTime(ts: number, now = Date.now()): string {
  const diff = now - ts;
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return formatDateTime(ts);
}

export function tomorrowMorning(): number {
  const date = new Date();
  date.setDate(date.getDate() + 1);
  date.setHours(9, 0, 0, 0);
  return date.getTime();
}

export const STATUS_LABEL: Record<MatterStatus, string> = {
  planned: "计划中",
  working: "跟进中",
  waiting: "等结果",
  needs_you: "等你决定",
  done: "已完成",
  canceled: "已放下",
};

export const STATUS_TONE: Record<MatterStatus, BadgeTone> = {
  planned: "neutral",
  working: "brand",
  waiting: "neutral",
  needs_you: "warning",
  done: "success",
  canceled: "neutral",
};

export function botOf(bots: BotSummary[], botId: string | undefined): BotSummary | undefined {
  return botId ? bots.find((bot) => bot.id === botId) : undefined;
}

export function botLabel(bots: BotSummary[], botId: string | undefined, fallback?: string): string {
  return fallback || botOf(bots, botId)?.name || botId || "助理";
}

export function isDue(item: Matter, now = Date.now()): boolean {
  return item.followUpAt !== undefined && item.followUpAt <= now;
}

export function eventText(event: MatterEvent): string {
  const data = event.data ?? {};
  switch (event.type) {
    case "created":
      return "创建了这件事";
    case "status_changed":
      return `状态：${
        STATUS_LABEL[(data.from as MatterStatus) ?? "planned"] ?? String(data.from ?? "")
      } → ${STATUS_LABEL[(data.to as MatterStatus) ?? "working"] ?? String(data.to ?? "")}`;
    case "commented":
      return typeof data.text === "string" ? data.text : "补充了一条说明";
    case "question_asked":
      return typeof data.prompts === "object" && Array.isArray(data.prompts)
        ? `问了你：${(data.prompts as unknown[]).map(String).join(" / ")}`
        : "有一个问题等你决定";
    case "answered":
      return data.completed ? "已回答，负责助理继续跟进" : "回答了一部分问题";
    case "closed":
      return data.to === "done" ? "标记为已完成" : "先放下了";
    case "reopened":
      return "重新打开";
    case "snoozed":
      return "先放一放，稍后再提醒";
    case "reassigned":
      return "更换了负责助理";
    case "delegated":
      return "交给了一位助理处理";
    case "delegation_result": {
      const targetName = typeof data.targetName === "string" ? data.targetName : "助理";
      const done = data.done === true;
      const summary = typeof data.summary === "string" ? data.summary.trim() : "";
      return `${targetName} ${done ? "已完成" : "未完成"}：${summary || "（无文字结论）"}`;
    }
    case "action_requested":
      return typeof data.toolName === "string" ? `请求你确认：${data.toolName}` : "有一个动作等你确认";
    case "action_resolved":
      return data.approved === true ? "确认了该动作" : "暂未同意该动作";
    case "follow_up_due":
      return "到了约定跟进的时间";
    case "linked":
      return "关联了新的进展/产出";
    default:
      return typeof data.reason === "string" ? data.reason : "更新了这件事";
  }
}

export function actorLabel(event: MatterEvent, bots: BotSummary[]): string {
  if (event.actor.kind === "owner") return "你";
  if (event.actor.kind === "system") return "系统";
  return botLabel(bots, event.actor.botId);
}

export function eventDisplayText(event: MatterEvent): string {
  const text = eventText(event);
  if (event.actor.kind !== "bot") {
    if (event.type === "question_asked" && text.startsWith("问了你：")) {
      return "发起了提问：" + text.slice(4);
    }
  }
  return text;
}

export function needsSourceLabel(source: NeedsYouSource): string {
  switch (source) {
    case "matter":
      return "决定";
    case "action":
      return "动作确认";
    case "approval":
    case "workflow_approval":
      return "审批";
    case "fact_proposal":
    case "vault_proposal":
    case "profile_proposal":
      return "提案";
    case "suggestion":
      return "建议";
    case "web_job":
      return "网页任务";
    case "inbox":
      return "消息";
    default:
      return "待处理";
  }
}

export function needsSourceTone(source: NeedsYouSource): BadgeTone {
  if (source === "matter") return "warning";
  if (source === "profile_proposal" || source === "fact_proposal" || source === "vault_proposal") {
    return "brand";
  }
  if (source === "approval" || source === "workflow_approval" || source === "action") return "info";
  return "neutral";
}

/** 将时间戳格式化为 `<input type="datetime-local">` 的本地值。 */
export function toLocalDateTimeInput(ts?: number): string {
  if (!ts) return "";
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}`;
}

export function fromLocalDateTimeInput(value: string): number | undefined {
  if (!value) return undefined;
  const ts = new Date(value).getTime();
  return Number.isNaN(ts) ? undefined : ts;
}

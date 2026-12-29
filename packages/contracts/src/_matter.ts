/**
 * 个人助理的“事项 / 待跟进”与“今天”聚合视图。
 *
 * 事项不是工单：它是跨 Turn、跨委派、跨自动化的一条持续跟进线索。
 * 执行态（Turn/TaskView）与工作态（Matter）分离；失败/停在不改变事项状态。
 */
import type { InboxEntryView, ProactiveSuggestionView } from "./_automation.ts";

export type MatterStatus =
  | "planned"
  | "working"
  | "waiting"
  | "needs_you"
  | "done"
  | "canceled";

export const MATTER_STATUSES: readonly MatterStatus[] = [
  "planned",
  "working",
  "waiting",
  "needs_you",
  "done",
  "canceled",
];

export const MATTER_OPEN_STATUSES: readonly MatterStatus[] = [
  "planned",
  "working",
  "waiting",
  "needs_you",
];

export type MatterVisibility = "listed" | "background";
export type MatterOrigin = "user" | "assistant" | "automation" | "specialist";

export type MatterActor =
  | { kind: "owner" }
  | { kind: "bot"; botId: string; turnId?: string }
  | { kind: "system"; reason?: string };

export type MatterAssignee =
  | { kind: "bot"; botId: string }
  | { kind: "owner" };

export interface MatterQuestionOption {
  label: string;
  detail?: string;
  recommended?: boolean;
}

export interface MatterQuestionItem {
  id: string;
  prompt: string;
  options: MatterQuestionOption[];
  multi?: boolean;
}

export interface MatterQuestionAnswer {
  picks: number[];
  text?: string;
  answeredAt: number;
  answeredBy?: MatterActor;
}

export interface MatterQuestion {
  id: string;
  context?: string;
  questions: MatterQuestionItem[];
  askedAt: number;
  askedBy?: MatterActor;
  /** key = MatterQuestionItem.id；支持部分作答，全部回答后才离开 needs_you */
  answers?: Record<string, MatterQuestionAnswer>;
  answeredAt?: number;
}

export interface MatterArtifactLink {
  kind: "url" | "file" | "doc" | "web_job";
  ref: string;
  label?: string;
}

export interface MatterLinks {
  turns: string[];
  delegations: string[];
  actions: string[];
  scheduleIds: string[];
  workflowRunIds: string[];
  artifacts: MatterArtifactLink[];
}

export interface Matter {
  id: string;
  /** 按 owner 递增的展示编号，#12 */
  number: number;
  ownerBotId: string;
  assignee: MatterAssignee;
  madeBy: MatterActor;
  origin: MatterOrigin;
  visibility: MatterVisibility;
  title: string;
  description?: string;
  /** “要办成什么样” */
  doneMeans?: string;
  status: MatterStatus;
  wait?: { reason: string; since: number };
  followUpAt?: number;
  snoozedUntil?: number;
  question?: MatterQuestion;
  links: MatterLinks;
  lastActivityAt: number;
  createdAt: number;
  updatedAt: number;
  closedAt?: number;
  version: number;
  lastEventId: string;
  /** 列表/详情视图派生的停滞天数（不落盘） */
  staleDays?: number;
}

export type MatterEventType =
  | "created"
  | "updated"
  | "status_changed"
  | "commented"
  | "question_asked"
  | "answered"
  | "delegated"
  | "delegation_result"
  | "action_requested"
  | "action_resolved"
  | "follow_up_due"
  | "reassigned"
  | "snoozed"
  | "linked"
  | "closed"
  | "reopened";

export interface MatterEvent {
  id: string;
  matterId: string;
  type: MatterEventType;
  actor: MatterActor;
  at: number;
  data?: Record<string, unknown>;
  /** 来自其他 Bot/外部内容的结果标记为不可信 */
  untrusted?: boolean;
}

export interface MatterDetailView {
  matter: Matter;
  events: MatterEvent[];
  hasMoreEvents?: boolean;
}

export interface MatterCounts {
  planned: number;
  working: number;
  waiting: number;
  needs_you: number;
  done: number;
  canceled: number;
  /** 前台列表中仍在跟进的（planned/working/waiting） */
  following: number;
  total: number;
}

export interface MatterListView {
  matters: Matter[];
  counts: MatterCounts;
  nextCursor?: string;
}

export interface MatterAnswerInput {
  /** key = question item id */
  answers: Record<string, { picks?: number[]; text?: string }>;
  /** 客户端幂等键：同一次回答重复提交只生效一次 */
  answerId?: string;
}

export interface MatterAnswerResult {
  matter: Matter;
  completed: boolean;
  /** 仅当全部问题答完且负责 Bot 活跃时返回新唤醒的 Turn id */
  wakeTurnId?: string;
  /** 已回答但负责 Bot 暂停/归档，未唤醒 */
  wakeSkipped?: "paused" | "retired" | "owner" | "missing";
}

export interface MatterPatchInput {
  title?: string;
  description?: string;
  doneMeans?: string;
  status?: MatterStatus;
  waitReason?: string;
  followUpAt?: number | null;
  snoozedUntil?: number | null;
  assignee?: MatterAssignee;
  visibility?: MatterVisibility;
  expectedVersion?: number;
  force?: boolean;
  reason?: string;
}

export interface MatterCreateInput {
  title: string;
  description?: string;
  doneMeans?: string;
  ownerBotId?: string;
  assignee?: MatterAssignee;
  origin?: MatterOrigin;
  visibility?: MatterVisibility;
  followUpAt?: number;
  turnId?: string;
}

export interface MatterQuestionInput {
  context?: string;
  questions: Array<{
    prompt: string;
    options?: Array<{ label: string; detail?: string; recommended?: boolean }>;
    multi?: boolean;
  }>;
}

/** “今天”统一待处理条目：来自事项或现有审批/提案/建议/收件箱等域 */
export type NeedsYouSource =
  | "matter"
  | "action"
  | "approval"
  | "workflow_approval"
  | "fact_proposal"
  | "vault_proposal"
  | "profile_proposal"
  | "suggestion"
  | "web_job"
  | "inbox";

export interface NeedsYouAction {
  id: string;
  label: string;
  kind: "open" | "answer" | "approve" | "deny" | "snooze" | "accept" | "dismiss";
  tone?: "primary" | "secondary" | "danger";
}

export interface NeedsYouEntry {
  id: string;
  source: NeedsYouSource;
  sourceId: string;
  botId?: string;
  botName?: string;
  matterId?: string;
  title: string;
  summary?: string;
  risk?: string;
  createdAt: number;
  expiresAt?: number;
  actions: NeedsYouAction[];
  /** 事项问题的结构化内容，供卡片直接渲染快捷选项 */
  question?: MatterQuestion;
}

export interface TodayDigest {
  date: string;
  generatedAt: number;
  needsYou: number;
  dueFollowUps: number;
  following: number;
  completedToday: number;
  summary?: string;
}

export interface DigestSettingsView {
  digestTime: string;
  quietStart: string;
  quietEnd: string;
  narrative: boolean;
}

export interface TodayView {
  generatedAt: number;
  digestSettings: DigestSettingsView;
  counts: {
    needsYou: number;
    following: number;
    waiting: number;
    suggestions: number;
    unreadNotices: number;
  };
  needsYou: NeedsYouEntry[];
  following: Matter[];
  digest: TodayDigest;
  suggestions: ProactiveSuggestionView[];
  notifications: InboxEntryView[];
}

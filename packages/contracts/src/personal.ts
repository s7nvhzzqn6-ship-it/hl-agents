/**
 * 个人助理工作台契约：文档工作区、网页任务、站点账号手册、本人代理活动与动作策略。
 * 这些能力服务于单一用户的个人助理团队，不含企业/多租户治理。
 */

export type WebJobStatus =
  | "queued"
  | "running"
  | "waiting_human"
  | "waiting_approval"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "interrupted";

export interface WebJobStep {
  id: string;
  title: string;
  status: "pending" | "running" | "done" | "failed" | "skipped";
  note?: string;
  screenshot?: string;
  startedAt?: number;
  endedAt?: number;
}

export interface WebJobCheckpoint {
  url?: string;
  spaceId?: string;
  tabId?: string;
  note?: string;
  at: number;
}

export interface WebJobView {
  id: string;
  botId: string;
  title: string;
  goal: string;
  domain?: string;
  accountId?: string;
  url?: string;
  status: WebJobStatus;
  currentStepId?: string;
  steps: WebJobStep[];
  checkpoint?: WebJobCheckpoint;
  handoffId?: string;
  error?: string;
  turnId?: string;
  createdAt: number;
  updatedAt: number;
  startedAt?: number;
  endedAt?: number;
}

export interface SitePlaybookStep {
  title: string;
  detail?: string;
  selector?: string;
  risk?: "read" | "write" | "admin";
}

export interface SitePlaybookView {
  id: string;
  domain: string;
  name: string;
  loginType?: "password" | "sms" | "email" | "totp" | "qr" | "unknown";
  notes?: string;
  steps: SitePlaybookStep[];
  risk: "read" | "write" | "admin";
  usageCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface DocumentVersionView {
  id: string;
  name: string;
  size: number;
  createdAt: number;
}

export interface DocumentView {
  id: string;
  name: string;
  title: string;
  mime: string;
  size: number;
  tags: string[];
  createdAt: number;
  updatedAt: number;
  versions: DocumentVersionView[];
}

export interface DocumentTextResultView {
  document: DocumentView;
  text: string;
  truncated: boolean;
}

export type ActivityKind =
  | "browser"
  | "webjob"
  | "document"
  | "site-account"
  | "team"
  | "system";

export interface ActivityEntry {
  id: string;
  ts: number;
  kind: ActivityKind;
  action: string;
  title: string;
  detail?: string;
  target?: string;
  botId?: string;
  ok: boolean;
  meta?: Record<string, string | number | boolean>;
}

export type ActionDecision = "allow" | "confirm" | "deny";
export type PolicyAction = "read" | "write" | "message" | "payment" | "delete" | "admin";

export interface ActionPolicyRule {
  action: PolicyAction;
  domain?: string;
  decision: ActionDecision;
}

export interface ActionPolicyView {
  mode: "personal-agent" | "confirm-all-writes";
  rules: ActionPolicyRule[];
  updatedAt: number;
}

export interface JournalView {
  records: Array<{
    id: string;
    topic: string;
    body: string;
    occurredAt: string;
    evidenceIds: string[];
    relatedKeys?: string[];
    createdAt: string;
    date?: string;
  }>;
}

export interface JournalRecordInput {
  text: string;
  date?: string;
  title?: string;
}

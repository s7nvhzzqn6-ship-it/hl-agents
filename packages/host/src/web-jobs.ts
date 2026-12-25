/**
 * 持久化网页任务与站点操作手册：
 * - WebJob 记录带检查点的浏览器任务，Host 重启后可恢复为 interrupted/waiting 状态；
 * - SitePlaybook 沉淀某站点的登录方式、常用步骤与风险提示，下次同站点任务复用。
 */
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { atomicWriteJson, loadJsonState } from "@hl/harness";
import { HttpError } from "@hl/contracts";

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

interface WebJobState {
  jobs: WebJobView[];
  playbooks: SitePlaybookView[];
}

const MAX_JOBS = 300;

function normalizeDomain(raw: string): string | undefined {
  const value = raw.trim().toLowerCase();
  if (!value) return undefined;
  let host = value;
  if (/^https?:\/\//i.test(value)) {
    try {
      host = new URL(value).hostname;
    } catch {
      return undefined;
    }
  }
  host = host.replace(/^www\./, "").replace(/\.$/, "");
  return host || undefined;
}

export class WebJobStore {
  private readonly file: string;
  private readonly dataDir: string;
  private state: WebJobState = { jobs: [], playbooks: [] };
  private chain: Promise<void> = Promise.resolve();

  constructor(dataDir: string) {
    this.dataDir = dataDir;
    this.file = path.join(dataDir, "web-jobs.json");
  }

  async load(): Promise<void> {
    const loaded = await loadJsonState<Partial<WebJobState>>(
      this.file,
      (raw) => (raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Partial<WebJobState>) : null),
    );
    this.state = {
      jobs: Array.isArray(loaded.data?.jobs) ? loaded.data!.jobs : [],
      playbooks: Array.isArray(loaded.data?.playbooks) ? loaded.data!.playbooks : [],
    };
    // Host 重启：未结束的 running 任务无法自动证明仍在浏览器里继续，标记为 interrupted 等待人工或 Agent 恢复。
    let changed = false;
    for (const job of this.state.jobs) {
      if (job.status === "running" || job.status === "queued") {
        job.status = "interrupted";
        job.updatedAt = Date.now();
        job.error = job.error ?? "Host 重启导致任务中断，可检查断点后继续";
        changed = true;
      }
    }
    if (changed) await this.persist();
  }

  private persist(): Promise<void> {
    const snapshot = JSON.parse(JSON.stringify(this.state)) as WebJobState;
    const run = this.chain.then(async () => {
      await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
      await atomicWriteJson(this.file, snapshot);
    });
    this.chain = run.catch(() => undefined);
    return run;
  }

  listJobs(filter: { botId?: string; status?: string; limit?: number } = {}): WebJobView[] {
    const limit = Math.max(1, Math.min(filter.limit ?? 100, 300));
    return this.state.jobs
      .filter((job) => (!filter.botId || job.botId === filter.botId) && (!filter.status || job.status === filter.status))
      .slice()
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, limit);
  }

  getJob(id: string): WebJobView | null {
    const job = this.state.jobs.find((entry) => entry.id === id);
    return job ? JSON.parse(JSON.stringify(job)) as WebJobView : null;
  }

  async createJob(input: {
    botId: string;
    title: string;
    goal: string;
    domain?: string;
    accountId?: string;
    url?: string;
    turnId?: string;
    steps?: Array<{ title: string }>;
  }): Promise<WebJobView> {
    const title = input.title.trim().slice(0, 120);
    const goal = input.goal.trim().slice(0, 4000);
    if (!title || !goal) throw new HttpError(422, "INVALID_INPUT", "title 和 goal 不能为空");
    const now = Date.now();
    const steps: WebJobStep[] = (input.steps ?? []).slice(0, 40).map((step, index) => ({
      id: `step-${index + 1}`,
      title: step.title.trim().slice(0, 200) || `步骤 ${index + 1}`,
      status: "pending",
    }));
    const job: WebJobView = {
      id: "wjob-" + randomUUID(),
      botId: input.botId.trim() || "main",
      title,
      goal,
      ...(input.domain && normalizeDomain(input.domain) ? { domain: normalizeDomain(input.domain) } : {}),
      ...(input.accountId ? { accountId: input.accountId.trim().slice(0, 100) } : {}),
      ...(input.url ? { url: input.url.trim().slice(0, 2000) } : {}),
      status: "queued",
      steps,
      ...(steps[0] ? { currentStepId: steps[0].id } : {}),
      ...(input.turnId ? { turnId: input.turnId.slice(0, 120) } : {}),
      createdAt: now,
      updatedAt: now,
    };
    this.state.jobs.push(job);
    if (this.state.jobs.length > MAX_JOBS) {
      const finished = this.state.jobs
        .filter((entry) => ["succeeded", "failed", "cancelled"].includes(entry.status))
        .sort((a, b) => a.updatedAt - b.updatedAt);
      while (this.state.jobs.length > MAX_JOBS && finished.length > 0) {
        const victim = finished.shift()!;
        this.state.jobs = this.state.jobs.filter((entry) => entry.id !== victim.id);
      }
    }
    await this.persist();
    return JSON.parse(JSON.stringify(job)) as WebJobView;
  }

  async updateJob(
    id: string,
    patch: Partial<Pick<WebJobView, "title" | "goal" | "domain" | "accountId" | "url" | "status" | "currentStepId" | "checkpoint" | "handoffId" | "error" | "turnId">> & {
      steps?: Array<Partial<WebJobStep> & { id?: string; title?: string }>;
    },
  ): Promise<WebJobView> {
    const job = this.state.jobs.find((entry) => entry.id === id);
    if (!job) throw new HttpError(404, "WEB_JOB_NOT_FOUND", "网页任务不存在");
    const now = Date.now();
    if (patch.title !== undefined) job.title = patch.title.trim().slice(0, 120) || job.title;
    if (patch.goal !== undefined) job.goal = patch.goal.trim().slice(0, 4000) || job.goal;
    if (patch.domain !== undefined) job.domain = normalizeDomain(patch.domain);
    if (patch.accountId !== undefined) job.accountId = patch.accountId.trim().slice(0, 100) || undefined;
    if (patch.url !== undefined) job.url = patch.url.trim().slice(0, 2000) || undefined;
    if (patch.currentStepId !== undefined) job.currentStepId = patch.currentStepId || undefined;
    if (patch.checkpoint !== undefined) job.checkpoint = patch.checkpoint;
    if (patch.handoffId !== undefined) job.handoffId = patch.handoffId || undefined;
    if (patch.error !== undefined) job.error = patch.error || undefined;
    if (patch.turnId !== undefined) job.turnId = patch.turnId || undefined;
    if (patch.status !== undefined) {
      const allowed: WebJobStatus[] = [
        "queued",
        "running",
        "waiting_human",
        "waiting_approval",
        "succeeded",
        "failed",
        "cancelled",
        "interrupted",
      ];
      if (!allowed.includes(patch.status)) throw new HttpError(422, "INVALID_STATUS", "任务状态无效");
      job.status = patch.status;
      if (patch.status === "running" && !job.startedAt) job.startedAt = now;
      if (["succeeded", "failed", "cancelled"].includes(patch.status)) job.endedAt = now;
    }
    if (Array.isArray(patch.steps)) {
      for (const step of patch.steps.slice(0, 40)) {
        if (step.id) {
          const existing = job.steps.find((entry) => entry.id === step.id);
          if (!existing) continue;
          if (step.title) existing.title = step.title.trim().slice(0, 200) || existing.title;
          if (step.status && ["pending", "running", "done", "failed", "skipped"].includes(step.status)) {
            existing.status = step.status;
            if (step.status === "running" && !existing.startedAt) existing.startedAt = now;
            if (["done", "failed", "skipped"].includes(step.status)) existing.endedAt = now;
          }
          if (typeof step.note === "string") existing.note = step.note.slice(0, 1000);
          if (typeof step.screenshot === "string") existing.screenshot = step.screenshot.slice(0, 300);
        } else if (step.title) {
          const nextId = `step-${job.steps.length + 1}`;
          job.steps.push({
            id: nextId,
            title: step.title.trim().slice(0, 200),
            status: step.status && ["pending", "running", "done", "failed", "skipped"].includes(step.status) ? step.status : "pending",
            ...(typeof step.note === "string" ? { note: step.note.slice(0, 1000) } : {}),
          });
        }
      }
    }
    job.updatedAt = now;
    await this.persist();
    return JSON.parse(JSON.stringify(job)) as WebJobView;
  }

  async cancelJob(id: string): Promise<WebJobView> {
    const job = this.state.jobs.find((entry) => entry.id === id);
    if (!job) throw new HttpError(404, "WEB_JOB_NOT_FOUND", "网页任务不存在");
    if (["succeeded", "failed", "cancelled"].includes(job.status)) {
      return JSON.parse(JSON.stringify(job)) as WebJobView;
    }
    job.status = "cancelled";
    job.endedAt = Date.now();
    job.updatedAt = job.endedAt;
    await this.persist();
    return JSON.parse(JSON.stringify(job)) as WebJobView;
  }

  listPlaybooks(domain?: string): SitePlaybookView[] {
    const normalized = domain ? normalizeDomain(domain) : undefined;
    return this.state.playbooks
      .filter((entry) => !normalized || entry.domain === normalized)
      .slice()
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async savePlaybook(input: {
    id?: string;
    domain: string;
    name: string;
    loginType?: SitePlaybookView["loginType"];
    notes?: string;
    steps?: SitePlaybookStep[];
    risk?: SitePlaybookView["risk"];
  }): Promise<SitePlaybookView> {
    const domain = normalizeDomain(input.domain);
    if (!domain) throw new HttpError(422, "INVALID_DOMAIN", "站点域名无效");
    const name = input.name.trim().slice(0, 120) || domain;
    const now = Date.now();
    const existing = input.id ? this.state.playbooks.find((entry) => entry.id === input.id) : undefined;
    if (input.id && !existing) throw new HttpError(404, "PLAYBOOK_NOT_FOUND", "站点手册不存在");
    const steps = (input.steps ?? existing?.steps ?? [])
      .filter((step) => step && typeof step.title === "string" && step.title.trim())
      .slice(0, 50)
      .map((step) => ({
        title: step.title.trim().slice(0, 200),
        ...(typeof step.detail === "string" && step.detail.trim() ? { detail: step.detail.trim().slice(0, 1500) } : {}),
        ...(typeof step.selector === "string" && step.selector.trim() ? { selector: step.selector.trim().slice(0, 300) } : {}),
        ...(step.risk === "read" || step.risk === "write" || step.risk === "admin" ? { risk: step.risk } : {}),
      }));
    const risk = input.risk === "write" || input.risk === "admin" ? input.risk : input.risk === "read" ? "read" : existing?.risk ?? "read";
    const record: SitePlaybookView = {
      id: existing?.id ?? "spb-" + randomUUID(),
      domain,
      name,
      ...(input.loginType ? { loginType: input.loginType } : existing?.loginType ? { loginType: existing.loginType } : {}),
      ...(typeof input.notes === "string" ? { notes: input.notes.slice(0, 4000) } : existing?.notes ? { notes: existing.notes } : {}),
      steps,
      risk,
      usageCount: existing?.usageCount ?? 0,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    if (existing) {
      this.state.playbooks[this.state.playbooks.findIndex((entry) => entry.id === existing.id)] = record;
    } else {
      this.state.playbooks.push(record);
    }
    await this.persist();
    return JSON.parse(JSON.stringify(record)) as SitePlaybookView;
  }

  async deletePlaybook(id: string): Promise<boolean> {
    const before = this.state.playbooks.length;
    this.state.playbooks = this.state.playbooks.filter((entry) => entry.id !== id);
    if (before === this.state.playbooks.length) return false;
    await this.persist();
    return true;
  }
}

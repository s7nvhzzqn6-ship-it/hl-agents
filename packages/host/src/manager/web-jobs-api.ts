import type { Tool } from "@hl/agent-core";
import type {
  SitePlaybookStep,
  SitePlaybookView,
  WebJobStep,
  WebJobView,
} from "../web-jobs.ts";
import type { WebJobStore } from "../web-jobs.ts";
import type { ActivityStore } from "../activity-log.ts";

interface Ctx {
  webJobs: WebJobStore;
  activity?: ActivityStore;
}

const ok = (content: string, meta?: Record<string, unknown>) => ({
  ok: true,
  content,
  ...(meta ? { meta } : {}),
});

const fail = (message: string) => ({
  ok: false,
  content: message,
  error: { code: "WEB_JOB_ERROR", message, retryable: false },
});

function asObject(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
}

function stringField(input: Record<string, unknown>, key: string): string | undefined {
  return typeof input[key] === "string" && input[key].trim() ? input[key].trim() : undefined;
}

export const webJobsApi = {
  listWebJobs(
    this: Ctx,
    filter: { botId?: string; status?: string; limit?: number } = {},
  ): WebJobView[] {
    return this.webJobs.listJobs(filter);
  },

  getWebJob(this: Ctx, id: string): WebJobView | null {
    return this.webJobs.getJob(id);
  },

  async createWebJob(
    this: Ctx,
    botId: string,
    input: {
      title: string;
      goal: string;
      domain?: string;
      accountId?: string;
      url?: string;
      turnId?: string;
      steps?: Array<{ title: string }>;
    },
  ): Promise<WebJobView> {
    const job = await this.webJobs.createJob({ ...input, botId });
    await this.activity?.append({
      kind: "webjob",
      action: "create",
      title: `新建网页任务：${job.title}`,
      detail: job.goal,
      target: job.domain ?? job.url,
      botId,
      meta: { jobId: job.id },
    });
    return job;
  },

  async updateWebJob(
    this: Ctx,
    id: string,
    patch: Parameters<WebJobStore["updateJob"]>[1],
  ): Promise<WebJobView> {
    const job = await this.webJobs.updateJob(id, patch);
    if (patch.status) {
      await this.activity?.append({
        kind: "webjob",
        action: `status:${patch.status}`,
        title: `网页任务更新：${job.title}`,
        detail: job.error ?? job.checkpoint?.note,
        target: job.domain ?? job.url,
        botId: job.botId,
        ok: patch.status !== "failed",
        meta: { jobId: job.id, status: patch.status },
      });
    }
    return job;
  },

  async cancelWebJob(this: Ctx, id: string): Promise<WebJobView> {
    const job = await this.webJobs.cancelJob(id);
    await this.activity?.append({
      kind: "webjob",
      action: "cancel",
      title: `取消网页任务：${job.title}`,
      target: job.domain ?? job.url,
      botId: job.botId,
      meta: { jobId: job.id },
    });
    return job;
  },

  async cancelAllWebJobs(this: Ctx, reason = "emergency-stop"): Promise<number> {
    let count = 0;
    for (const job of this.webJobs.listJobs({ limit: 300 })) {
      if (!["queued", "running", "waiting_human", "waiting_approval"].includes(job.status)) continue;
      await this.webJobs.cancelJob(job.id);
      count += 1;
    }
    if (count > 0) {
      await this.activity?.append({
        kind: "system",
        action: "emergency_stop",
        title: `急停：取消 ${count} 个进行中的网页任务`,
        detail: reason,
        ok: true,
      });
    }
    return count;
  },

  listSitePlaybooks(this: Ctx, domain?: string): SitePlaybookView[] {
    return this.webJobs.listPlaybooks(domain);
  },

  async saveSitePlaybook(
    this: Ctx,
    input: Parameters<WebJobStore["savePlaybook"]>[0],
  ): Promise<SitePlaybookView> {
    const playbook = await this.webJobs.savePlaybook(input);
    await this.activity?.append({
      kind: "browser",
      action: "playbook_save",
      title: `保存站点手册：${playbook.name}`,
      target: playbook.domain,
      meta: { playbookId: playbook.id },
    });
    return playbook;
  },

  async deleteSitePlaybook(this: Ctx, id: string): Promise<boolean> {
    const removed = await this.webJobs.deletePlaybook(id);
    if (removed) {
      await this.activity?.append({
        kind: "browser",
        action: "playbook_delete",
        title: `删除站点手册：${id}`,
        target: id,
      });
    }
    return removed;
  },
};

export type WebJobsApi = {
  [K in keyof typeof webJobsApi]: (...args: Parameters<(typeof webJobsApi)[K]>) => ReturnType<(typeof webJobsApi)[K]>;
};

/** 所有 Bot 可用的网页任务/站点手册工具：让长任务在对话之间有持久记录与断点。 */
export function createWebJobTools(store: WebJobStore, botId: string): Tool[] {
  return [
    {
      name: "web_job_create",
      description:
        "Create a persistent web job for a multi-step browser task. Record the goal, site domain/account and optional checklist so it survives restarts and waits for human handoff.",
      risk: "read",
      idempotent: false,
      inputSchema: {
        type: "object",
        properties: {
          title: { type: "string" },
          goal: { type: "string" },
          domain: { type: "string" },
          accountId: { type: "string" },
          url: { type: "string" },
          steps: { type: "array", items: { type: "string" } },
        },
        required: ["title", "goal"],
        additionalProperties: false,
      },
      run: async (raw) => {
        try {
          const input = asObject(raw);
          const title = stringField(input, "title") ?? "";
          const goal = stringField(input, "goal") ?? "";
          if (!title || !goal) return fail("title 和 goal 不能为空");
          const steps = Array.isArray(input.steps)
            ? input.steps
                .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
                .slice(0, 40)
                .map((title) => ({ title }))
            : undefined;
          const job = await store.createJob({
            botId,
            title,
            goal,
            ...(stringField(input, "domain") ? { domain: stringField(input, "domain") } : {}),
            ...(stringField(input, "accountId") ? { accountId: stringField(input, "accountId") } : {}),
            ...(stringField(input, "url") ? { url: stringField(input, "url") } : {}),
            ...(steps ? { steps } : {}),
          });
          return ok(JSON.stringify(job, null, 2), { jobId: job.id });
        } catch (error) {
          return fail(error instanceof Error ? error.message : String(error));
        }
      },
    },
    {
      name: "web_job_update",
      description:
        "Update a persistent web job: status, current step, checkpoint (url/spaceId/tabId/note), handoffId, error, or checklist step statuses.",
      risk: "write",
      idempotent: true,
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string" },
          status: {
            type: "string",
            enum: [
              "queued",
              "running",
              "waiting_human",
              "waiting_approval",
              "succeeded",
              "failed",
              "cancelled",
              "interrupted",
            ],
          },
          currentStepId: { type: "string" },
          url: { type: "string" },
          checkpoint: {
            type: "object",
            properties: {
              url: { type: "string" },
              spaceId: { type: "string" },
              tabId: { type: "string" },
              note: { type: "string" },
            },
            additionalProperties: false,
          },
          handoffId: { type: "string" },
          error: { type: "string" },
          steps: {
            type: "array",
            items: {
              type: "object",
              properties: {
                id: { type: "string" },
                title: { type: "string" },
                status: { type: "string", enum: ["pending", "running", "done", "failed", "skipped"] },
                note: { type: "string" },
              },
              additionalProperties: false,
            },
          },
        },
        required: ["id"],
        additionalProperties: false,
      },
      run: async (raw) => {
        try {
          const input = asObject(raw);
          const id = stringField(input, "id");
          if (!id) return fail("id 不能为空");
          const patch: Parameters<WebJobStore["updateJob"]>[1] = {};
          if (typeof input.status === "string") patch.status = input.status as WebJobView["status"];
          if (typeof input.currentStepId === "string") patch.currentStepId = input.currentStepId;
          if (typeof input.url === "string") patch.url = input.url;
          if (typeof input.handoffId === "string") patch.handoffId = input.handoffId;
          if (typeof input.error === "string") patch.error = input.error;
          if (input.checkpoint && typeof input.checkpoint === "object") {
            const cp = input.checkpoint as Record<string, unknown>;
            patch.checkpoint = {
              ...(typeof cp.url === "string" ? { url: cp.url } : {}),
              ...(typeof cp.spaceId === "string" ? { spaceId: cp.spaceId } : {}),
              ...(typeof cp.tabId === "string" ? { tabId: cp.tabId } : {}),
              ...(typeof cp.note === "string" ? { note: cp.note } : {}),
              at: Date.now(),
            };
          }
          if (Array.isArray(input.steps)) {
            patch.steps = input.steps
              .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
              .map((item) => ({
                ...(typeof item.id === "string" ? { id: item.id } : {}),
                ...(typeof item.title === "string" ? { title: item.title } : {}),
                ...(typeof item.status === "string" ? { status: item.status as WebJobStep["status"] } : {}),
                ...(typeof item.note === "string" ? { note: item.note } : {}),
              }));
          }
          const job = await store.updateJob(id, patch);
          return ok(JSON.stringify(job, null, 2), { jobId: job.id });
        } catch (error) {
          return fail(error instanceof Error ? error.message : String(error));
        }
      },
    },
    {
      name: "web_job_list",
      description: "List persistent web jobs for this bot, optionally filtered by status.",
      risk: "read",
      idempotent: true,
      inputSchema: {
        type: "object",
        properties: {
          status: { type: "string" },
          limit: { type: "number" },
        },
        additionalProperties: false,
      },
      run: async (raw) => {
        const input = asObject(raw);
        const status = stringField(input, "status");
        const limit = typeof input.limit === "number" && input.limit > 0 ? Math.min(Math.floor(input.limit), 100) : 20;
        const jobs = store.listJobs({ botId, ...(status ? { status } : {}), limit });
        return ok(JSON.stringify({ jobs }, null, 2));
      },
    },
    {
      name: "web_job_cancel",
      description: "Cancel a persistent web job by id.",
      risk: "write",
      idempotent: true,
      inputSchema: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
        additionalProperties: false,
      },
      run: async (raw) => {
        try {
          const input = asObject(raw);
          const id = stringField(input, "id");
          if (!id) return fail("id 不能为空");
          const job = await store.cancelJob(id);
          return ok(JSON.stringify(job, null, 2), { jobId: job.id });
        } catch (error) {
          return fail(error instanceof Error ? error.message : String(error));
        }
      },
    },
    {
      name: "site_playbook_list",
      description: "List saved website playbooks (login type, steps, risk notes), optionally filtered by domain.",
      risk: "read",
      idempotent: true,
      inputSchema: {
        type: "object",
        properties: { domain: { type: "string" } },
        additionalProperties: false,
      },
      run: async (raw) => {
        const input = asObject(raw);
        const domain = stringField(input, "domain");
        return ok(JSON.stringify({ playbooks: store.listPlaybooks(domain) }, null, 2));
      },
    },
    {
      name: "site_playbook_save",
      description:
        "Save or update reusable website playbook after a successful browsing task: domain, login type, reusable steps and risk notes.",
      risk: "write",
      idempotent: true,
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string" },
          domain: { type: "string" },
          name: { type: "string" },
          loginType: { type: "string", enum: ["password", "sms", "email", "totp", "qr", "unknown"] },
          notes: { type: "string" },
          risk: { type: "string", enum: ["read", "write", "admin"] },
          steps: {
            type: "array",
            items: {
              type: "object",
              properties: {
                title: { type: "string" },
                detail: { type: "string" },
                selector: { type: "string" },
                risk: { type: "string", enum: ["read", "write", "admin"] },
              },
              required: ["title"],
              additionalProperties: false,
            },
          },
        },
        required: ["domain", "name"],
        additionalProperties: false,
      },
      run: async (raw) => {
        try {
          const input = asObject(raw);
          const domain = stringField(input, "domain");
          const name = stringField(input, "name");
          if (!domain || !name) return fail("domain 和 name 不能为空");
          const steps = Array.isArray(input.steps)
            ? input.steps
                .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
                .map((item) => ({
                  title: String(item.title ?? "").trim(),
                  ...(typeof item.detail === "string" ? { detail: item.detail } : {}),
                  ...(typeof item.selector === "string" ? { selector: item.selector } : {}),
                  ...(item.risk === "read" || item.risk === "write" || item.risk === "admin" ? { risk: item.risk } : {}),
                }))
                .filter((step): step is SitePlaybookStep => Boolean(step.title))
            : undefined;
          const playbook = await store.savePlaybook({
            ...(stringField(input, "id") ? { id: stringField(input, "id") } : {}),
            domain,
            name,
            ...(typeof input.loginType === "string" ? { loginType: input.loginType as SitePlaybookView["loginType"] } : {}),
            ...(typeof input.notes === "string" ? { notes: input.notes } : {}),
            ...(input.risk === "read" || input.risk === "write" || input.risk === "admin" ? { risk: input.risk } : {}),
            ...(steps ? { steps } : {}),
          });
          return ok(JSON.stringify(playbook, null, 2), { playbookId: playbook.id });
        } catch (error) {
          return fail(error instanceof Error ? error.message : String(error));
        }
      },
    },
  ];
}

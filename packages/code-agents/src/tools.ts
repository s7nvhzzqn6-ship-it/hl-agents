import { randomUUID } from "node:crypto";
import type { Tool, ToolContext, ToolResult } from "@hl/agent-core";
import type { CodeAgentSettings } from "@hl/protocol";
import { adapterFor } from "./adapters.ts";
import { AuthRequiredError, CodeAgentClient, type CodeAgentClientOptions } from "./acp/client.ts";
import { allowAllPolicy, readOnlyPolicy, type ApprovalPolicy } from "./acp/permission.ts";
import { collectChanges, ensureGitRepo, snapshotRepo } from "./git.ts";
import { markAuthOk, markNeedsAuth } from "./install.ts";
import { CodeAgentSessionStore } from "./session.ts";

const DEFAULT_TASK_TIMEOUT_MS = 10 * 60_000;
/** 上下文占用超过这个比例就放弃续聊，下一轮换新 session */
const COMPACT_THRESHOLD = 0.7;

export interface CodeAgentClientLike {
  session: { sessionId: string };
  prompt(text: string): Promise<{ stopReason: string; usage?: unknown; text: string }>;
  cancel(): Promise<void>;
  close(): void;
}

export interface CodeAgentToolsOptions {
  botId: string;
  workspace: string;
  settings: CodeAgentSettings;
  store: CodeAgentSessionStore;
  policy?: ApprovalPolicy;
  onEvent?: (event: Record<string, unknown>) => void;
  onCreateClient?: (options: CodeAgentClientOptions) => Promise<CodeAgentClientLike>;
  /** 宿主注入的凭据与配置目录，透传给执行手进程 */
  extraEnv?: Record<string, string>;
  /** 会话级配置项（thinking / sandbox 等） */
  configOptions?: Record<string, string>;
  /** 启动前解析宿主注入的参数与环境（按 Bot 生成的 MCP 配置、pi 包装脚本等） */
  prepare?: () => Promise<{ args?: string[]; env?: Record<string, string> }>;
  /** 配置版本号；与会话里记录的不一致时不续聊，避免用旧配置接着跑 */
  configRevision?: number;
  taskTimeoutMs?: number;
  now?: () => number;
  /** 执行手运行环境；wsl 时在 WSL Linux 中启动 */
  runtime?: import("./wsl-runtime.ts").AgentRuntimeEnv;
}

interface ActiveTask {
  taskId: string;
  botId: string;
  workspace: string;
  goal: string;
  startedAt: number;
  status: "running" | "timedOut" | "done" | "failed";
  client?: CodeAgentClientLike;
  files?: string[];
  stat?: string;
}

/**
 * 互斥锁按 workspace 绝对路径，而不是 botId。
 * 多个子 Bot 可能指向同一个 git 仓库，按 bot 加锁挡不住互相污染。
 */
const activeByWorkspace = new Map<string, ActiveTask>();

export function activeTaskFor(workspace: string): ActiveTask | undefined {
  return activeByWorkspace.get(workspace);
}

export function resetCodeAgentLocks(): void {
  for (const [, task] of activeByWorkspace) task.client?.close();
  activeByWorkspace.clear();
  attachedWorkspaces.clear();
}

/** 终端接管占用 workspace：占用期间 code_task 直接返回 BUSY */
const attachedWorkspaces = new Set<string>();

export function isWorkspaceAttached(workspace: string): boolean {
  return attachedWorkspaces.has(workspace);
}

export function acquireWorkspaceAttach(workspace: string): boolean {
  const existing = activeByWorkspace.get(workspace);
  // timedOut 的任务可能仍在后台跑；有存活 client 时也不能接管同一 workspace。
  if (existing?.status === "running" || existing?.client || attachedWorkspaces.has(workspace)) {
    return false;
  }
  attachedWorkspaces.add(workspace);
  return true;
}

export function releaseWorkspaceAttach(workspace: string): void {
  attachedWorkspaces.delete(workspace);
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function buildBrief(input: Record<string, unknown>, priorSummary?: string): string {
  const sections: string[] = [];
  if (priorSummary) {
    sections.push("## 上一轮任务摘要（会话已重建，仅供参考）\n" + priorSummary.slice(0, 1500));
  }
  sections.push("## 目标\n" + (text(input.goal) || "（未提供）"));
  sections.push("## 验收标准\n" + (text(input.acceptance) || "（未提供）"));
  const constraints = text(input.constraints);
  if (constraints) sections.push("## 约束\n" + constraints);
  const doNot = text(input.do_not);
  if (doNot) sections.push("## 禁止事项\n" + doNot);
  const materials = text(input.materials);
  if (materials) sections.push("## 材料\n" + materials);
  sections.push("## 要求\n只在该仓库内改动。完成后用简短说明总结改了什么，不要贴大段代码。");
  sections.push(
    "## 执行方式\n" +
      "- 先判断缺哪些信息，能一次读完/搜完就不要反复试探。\n" +
      "- 相关的多条命令合并进一次 bash 调用，减少往返轮次。\n" +
      "- 不要展示逐步推理或复述计划；只在最后给结论、改动和验证结果。\n" +
      "- 验证通过就停止，不做任务之外的额外检查。",
  );
  return sections.join("\n\n");
}

function okResult(content: string, meta: Record<string, unknown> = {}): ToolResult {
  return { ok: true, content, meta };
}

function failResult(
  code: string,
  message: string,
  retryable = false,
  meta: Record<string, unknown> = {},
): ToolResult {
  return { ok: false, content: message, error: { code, message, retryable }, meta };
}

export function createCodeAgentTools(options: CodeAgentToolsOptions): Tool[] {
  const { botId, workspace, settings, store } = options;
  const adapter = adapterFor(settings.provider);
  if (!adapter) return [];
  const timeoutMs = options.taskTimeoutMs ?? DEFAULT_TASK_TIMEOUT_MS;
  const now = options.now ?? (() => Date.now());
  const policy =
    options.policy ??
    (settings.permission === "read-only" ? readOnlyPolicy() : allowAllPolicy());

  const createClient =
    options.onCreateClient ??
    (async (clientOptions: CodeAgentClientOptions) => await CodeAgentClient.start(clientOptions));

  const auditPolicy: ApprovalPolicy = {
    decide: async (request) => {
      const started = now();
      const decision = await policy.decide(request);
      const taskId = activeByWorkspace.get(workspace)?.taskId;
      if (taskId) {
        await store
          .appendApproval(botId, taskId, {
            at: started,
            tier: 0,
            request: request.toolCall ? JSON.stringify(request.toolCall).slice(0, 300) : "unknown",
            decision: decision.allow ? "allow" : "deny",
            reason: decision.reason,
            latencyMs: now() - started,
          })
          .catch(() => undefined);
      }
      return decision;
    },
  };

  const codeTask: Tool = {
    name: "code_task",
    description:
      "编码任务优先交给执行手：写代码、改代码、跑构建或测试时，用这个工具把目标与验收标准写清楚派给它。" +
      "read/write/edit/bash 仍在，但编码活尽量别自己做；执行手会在当前 workspace 内读写文件并运行命令，返回改动摘要。",
    risk: "destructive",
    idempotent: false,
    inputSchema: {
      type: "object",
      properties: {
        goal: { type: "string", description: "要达成的结果" },
        acceptance: { type: "string", description: "怎样算完成，可验证" },
        materials: { type: "string", description: "需要的背景、文件路径、已有结论" },
        constraints: { type: "string", description: "技术或风格约束" },
        do_not: { type: "string", description: "明确不许做的事" },
      },
      required: ["goal", "acceptance"],
      additionalProperties: false,
    },
    run: async (input, ctx: ToolContext): Promise<ToolResult> => {
      const record = (input ?? {}) as Record<string, unknown>;
      const goal = text(record.goal);
      const acceptance = text(record.acceptance);
      if (!goal) return failResult("INVALID_INPUT", "goal 不能为空");
      if (!acceptance) return failResult("INVALID_INPUT", "acceptance 不能为空");

      if (isWorkspaceAttached(workspace)) {
        return failResult(
          "BUSY",
          "该 workspace 正被终端接管。关闭接管面板后才能派活。",
          true,
        );
      }
      const existing = activeByWorkspace.get(workspace);
      if (existing && existing.status === "running") {
        return failResult(
          "BUSY",
          `该 workspace 已有任务在跑（${existing.taskId}）。等它结束或先 code_cancel。`,
          true,
          { taskId: existing.taskId },
        );
      }
      if (existing && existing.status === "timedOut" && existing.client) {
        // 上一轮超时留下的后台任务还占着锁：先收掉，避免越积越多
        existing.client.close();
        activeByWorkspace.delete(workspace);
      }

      if (!(await ensureGitRepo(workspace, options.runtime))) {
        return failResult("GIT_INIT_FAILED", `无法初始化 git 仓库：${workspace}`);
      }

      const taskId = `code-${randomUUID().slice(0, 8)}`;
      const before = await snapshotRepo(workspace, options.runtime);
      const task: ActiveTask = {
        taskId,
        botId,
        workspace,
        goal,
        startedAt: now(),
        status: "running",
      };
      activeByWorkspace.set(workspace, task);

      const stored = await store.read(botId);
      const sameSession =
        stored &&
        stored.provider === settings.provider &&
        stored.workspace === workspace &&
        stored.configRevision === options.configRevision
          ? stored
          : undefined;
      // 达到阈值后已标记 resumeDisabled：不再续聊，只把摘要带进新会话
      const resumeSessionId = sameSession && !sameSession.resumeDisabled ? sameSession.sessionId : undefined;
      const priorSummary = sameSession?.resumeDisabled ? sameSession.summary : undefined;

      // ACP 的 session_info_update.title 会被执行手截断，完整 brief 必须自己写进日志，
      // 否则界面只能显示半截任务。首行是结构化 JSON，前端解析器优先读它。
      const brief = buildBrief(record, priorSummary);
      const logLines: string[] = [
        JSON.stringify({ sessionUpdate: "task_brief", text: brief, at: new Date().toISOString() }),
      ];
      let usage: { used: number; size: number } | undefined;
      let client: CodeAgentClientLike | undefined;
      try {
        const launch = options.prepare ? await options.prepare() : {};
        client = await createClient({
          adapter,
          workspace,
          permission: settings.permission,
          model: settings.model,
          policy: auditPolicy,
          resumeSessionId,
          extraEnv: { ...(options.extraEnv ?? {}), ...(launch.env ?? {}) },
          agentArgs: launch.args,
          configOptions: options.configOptions,
          runtime: options.runtime,
          onUpdate: (update) => {
            logLines.push(JSON.stringify(update));
            if (update.sessionUpdate === "usage_update") {
              const used = Number(update.used);
              const size = Number(update.size);
              if (Number.isFinite(used) && Number.isFinite(size) && size > 0) {
                usage = { used, size };
              }
            }
            options.onEvent?.({ type: "code_agent.update", taskId, update });
          },
          onStderr: (line) => logLines.push(line.trimEnd()),
        });
        task.client = client;

        const started = now();
        const result = await withTimeout(client.prompt(brief), timeoutMs);
        const durationMs = now() - started;

        if (result === TIMEOUT) {
          task.status = "timedOut";
          // 超时不能只把工具调用返回给模型、把执行手留在后台继续烧 token。
          // 先尽力发 cancel，然后立刻关闭进程，确保不再产生后续模型调用。
          void client.cancel().catch(() => undefined);
          client.close();
          client = undefined;
          task.client = undefined;
          activeByWorkspace.delete(workspace);
          await store.appendRunLog(
            botId,
            taskId,
            `${logLines.join("\n")}\n[timeout] ${timeoutMs}ms cancelled\n`,
            settings.provider,
          );
          return okResult(
            [
              `任务 ${taskId} 超过 ${Math.round(timeoutMs / 60000)} 分钟仍未结束，已取消，避免继续消耗 token。`,
              `不要自动重跑或做长时间自验：先把已产出的文件和关键结论告诉用户，需要继续时请用户确认后再派活。`,
            ].join("\n"),
            { taskId, timedOut: true, cancelled: true, durationMs },
          );
        }

        const changes = await collectChanges(workspace, before, options.runtime);
        task.files = changes?.files ?? [];
        task.stat = changes?.stat ?? "";

        const ratio = usage && usage.size > 0 ? usage.used / usage.size : 0;
        await store.write(botId, {
          provider: settings.provider,
          sessionId: client.session.sessionId,
          workspace,
          updatedAt: now(),
          summary: result.text.slice(0, 2_000),
          ...(options.configRevision !== undefined
            ? { configRevision: options.configRevision }
            : {}),
          ...(usage ? { usage } : {}),
          ...(ratio > COMPACT_THRESHOLD ? { resumeDisabled: true } : {}),
        });
        await store.appendRunLog(botId, taskId, `${logLines.join("\n")}\n`, settings.provider);
        markAuthOk(settings.provider);

        task.status = "done";
        activeByWorkspace.delete(workspace);
        const sessionId = client.session.sessionId;
        client.close();
        client = undefined;

        const summary = result.text || "（执行手没有返回文字总结）";
        const fileList = task.files.length > 0 ? task.files.join("\n  ") : "无";
        return okResult(
          [
            summary,
            "",
            `改动文件（${task.files.length}）：`,
            task.files.length > 0 ? `  ${fileList}` : "  无",
            task.stat ? `\n${task.stat}` : "",
          ]
            .filter((line) => line !== undefined)
            .join("\n")
            .trim(),
          {
            taskId,
            provider: settings.provider,
            sessionId,
            filesChanged: task.files,
            diffStat: task.stat,
            durationMs,
            timedOut: false,
          },
        );
      } catch (error) {
        task.status = "failed";
        activeByWorkspace.delete(workspace);
        client?.close();
        await store
          .appendRunLog(botId, taskId, `${logLines.join("\n")}\n[error] ${String(error)}\n`, settings.provider)
          .catch(() => undefined);

        if (error instanceof AuthRequiredError) {
          markNeedsAuth(settings.provider, `需要在终端完成登录后才能使用 ${adapter.label}`);
          return failResult(
            "AUTH_REQUIRED",
            `${adapter.label} 尚未登录：${error.message}。请在终端完成登录后重试。`,
            false,
            { taskId, provider: settings.provider },
          );
        }
        return failResult(
          "AGENT_FAILED",
          `执行手执行失败：${error instanceof Error ? error.message : String(error)}`,
          true,
          { taskId },
        );
      } finally {
        if (task.status !== "timedOut") client?.close();
      }
    },
  };

  const codeStatus: Tool = {
    name: "code_status",
    description: "查看当前 workspace 上编码执行手的任务状态。没有任务时返回 none。",
    risk: "read",
    idempotent: true,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    run: async (): Promise<ToolResult> => {
      const task = activeByWorkspace.get(workspace);
      if (!task) return okResult("none", { status: "none" });
      const elapsed = now() - task.startedAt;
      return okResult(
        JSON.stringify(
          {
            taskId: task.taskId,
            status: task.status,
            provider: settings.provider,
            elapsedMs: elapsed,
            goal: task.goal,
          },
          null,
          2,
        ),
        { taskId: task.taskId, status: task.status, elapsedMs: elapsed },
      );
    },
  };

  const codeCancel: Tool = {
    name: "code_cancel",
    description: "终止当前 workspace 上正在运行的编码任务。",
    risk: "write",
    idempotent: false,
    inputSchema: {
      type: "object",
      properties: { reason: { type: "string" } },
      additionalProperties: false,
    },
    run: async (input): Promise<ToolResult> => {
      const task = activeByWorkspace.get(workspace);
      if (!task) return failResult("NO_ACTIVE_TASK", "当前没有正在运行的编码任务");
      const reason = text((input as Record<string, unknown>)?.reason);
      try {
        await task.client?.cancel();
      } catch {
        // 取消失败也继续清理
      }
      task.client?.close();
      task.status = "failed";
      activeByWorkspace.delete(workspace);
      return okResult(`已终止任务 ${task.taskId}${reason ? `：${reason}` : ""}`, {
        taskId: task.taskId,
      });
    },
  };

  const codeRedirect: Tool = {
    name: "code_redirect",
    description:
      "当前不支持在运行中追加指令：ACP 没有原生 steer。需要先 code_cancel 再重新 code_task。",
    risk: "write",
    idempotent: false,
    inputSchema: {
      type: "object",
      properties: { message: { type: "string" } },
      required: ["message"],
      additionalProperties: false,
    },
    run: async (input): Promise<ToolResult> => {
      const task = activeByWorkspace.get(workspace);
      if (!task?.client) return failResult("NO_ACTIVE_TASK", "当前没有可追加指令的后台任务");
      const message = text((input as Record<string, unknown>)?.message);
      if (!message) return failResult("INVALID_INPUT", "message 不能为空");
      return failResult(
        "NOT_SUPPORTED_YET",
        `ACP 没有原生 steer，无法在运行中追加指令。请 code_cancel 后重新 code_task。`,
        false,
        { taskId: task.taskId },
      );
    },
  };

  return [codeTask, codeStatus, codeRedirect, codeCancel];
}

const TIMEOUT = Symbol("timeout");

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | typeof TIMEOUT> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(TIMEOUT), ms);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export { CodeAgentSessionStore };

import { randomUUID } from "node:crypto";
import type { Tool, ToolContext, ToolResult } from "@hl/agent-core";
import type { CodeAgentSettings } from "@hl/contracts";
import { adapterFor } from "./adapters.ts";
import { AuthRequiredError, CodeAgentClient, type CodeAgentClientOptions } from "./acp/client.ts";
import { allowAllPolicy, readOnlyPolicy, type ApprovalPolicy } from "./acp/permission.ts";
import { collectChanges, ensureGitRepo, snapshotRepo, type RepoSnapshot } from "./git.ts";
import {
  markAuthOk,
  markNeedsAuth,
  preflightCodeAgent,
  type CodeAgentPreflightResult,
} from "./install.ts";
import { CodeAgentSessionStore } from "./session.ts";

const DEFAULT_TASK_TIMEOUT_MS = 10 * 60_000;
/**
 * 执行手「没有新进展」的上限。模型请求偶尔会挂住十几分钟且不报错，
 * 固定 10 分钟总超时会一直等到钱和时间都浪费完；180 秒无任何 ACP 更新
 * 且没有工具在执行时直接判定为卡死。
 */
const DEFAULT_IDLE_TIMEOUT_MS = 180_000;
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
  /** 自定义前置体检（测试/宿主覆盖用）；未提供且未注入 onCreateClient 时走默认安装与登录检查 */
  preflight?: () => Promise<CodeAgentPreflightResult>;
  /** 宿主注入的凭据与配置目录，透传给执行手进程 */
  extraEnv?: Record<string, string>;
  /** 会话级配置项（thinking / sandbox 等） */
  configOptions?: Record<string, string>;
  /** 启动前解析宿主注入的参数与环境（按 Bot 生成的 MCP 配置、pi 包装脚本等） */
  prepare?: () => Promise<{ args?: string[]; env?: Record<string, string> }>;
  /** 配置版本号；与会话里记录的不一致时不续聊，避免用旧配置接着跑 */
  configRevision?: number;
  taskTimeoutMs?: number;
  /** 模型/协议层连续无进展的容忍时间；默认 180 秒 */
  idleTimeoutMs?: number;
  now?: () => number;
  /** 执行手运行环境；wsl 时在 WSL Linux 中启动 */
  runtime?: import("./wsl-runtime.ts").AgentRuntimeEnv;
  /** remote 环境按需解析运行时（凭证在派活时才从 vault 解析） */
  resolveRuntime?: () => Promise<import("./wsl-runtime.ts").AgentRuntimeEnv | undefined>;
}

type ActiveTaskRuntime = import("./wsl-runtime.ts").AgentRuntimeEnv;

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
  /** 任务前快照与运行环境，供取消/失败时回传残留改动 */
  before?: RepoSnapshot | null;
  runtime?: ActiveTaskRuntime;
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
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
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
      if (ctx.signal?.aborted) return failResult("ABORTED", "任务已取消", false);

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

      // remote 环境的运行时（含已解析凭证）只在派活时解析，避免明文进入 runtime 快照
      const runtime =
        (options.resolveRuntime ? await options.resolveRuntime() : undefined) ?? options.runtime;

      // 前置体检：缺安装/缺 CLI 本体/未登录直接给出可操作错误，不启动执行手也不写 git
      const preflight =
        options.preflight ??
        (options.onCreateClient ? undefined : () => preflightCodeAgent(adapter, runtime));
      if (preflight) {
        const checked = await preflight();
        if (!checked.ok) {
          return failResult(
            checked.code ?? "AGENT_FAILED",
            checked.message ?? `执行手 ${adapter.label} 不可用`,
            false,
            { provider: settings.provider, ...(checked.meta ?? {}) },
          );
        }
      }

      if (!(await ensureGitRepo(workspace, runtime))) {
        const envLabel =
          runtime?.environment === "wsl"
            ? "WSL"
            : runtime?.environment === "remote"
              ? "远端环境"
              : "本机环境";
        return failResult(
          "GIT_INIT_FAILED",
          `无法初始化 git 仓库：${workspace}（${envLabel}）。请确认目录存在且该环境已安装 git（可在该环境执行 git --version 验证）。`,
          false,
          { provider: settings.provider, environment: runtime?.environment ?? "windows" },
        );
      }

      const taskId = `code-${randomUUID().slice(0, 8)}`;
      const before = await snapshotRepo(workspace, runtime);
      const task: ActiveTask = {
        taskId,
        botId,
        workspace,
        goal,
        startedAt: now(),
        status: "running",
        before,
        runtime,
      };
      activeByWorkspace.set(workspace, task);

      const stored = await store.read(botId);
      const sameSession =
        stored &&
        stored.provider === settings.provider &&
        stored.workspace === workspace &&
        stored.configRevision === options.configRevision &&
        stored.model === settings.model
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
      let lastActivityAt = now();
      const activeToolCalls = new Set<string>();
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
          runtime,
          onUpdate: (update) => {
            lastActivityAt = now();
            logLines.push(JSON.stringify(update));
            const callId = typeof update.toolCallId === "string" ? update.toolCallId : "";
            if (update.sessionUpdate === "tool_call" && callId) {
              activeToolCalls.add(callId);
            } else if (update.sessionUpdate === "tool_call_update" && callId) {
              const status = typeof update.status === "string" ? update.status : "";
              if (status === "completed" || status === "failed") activeToolCalls.delete(callId);
              else if (status === "in_progress") activeToolCalls.add(callId);
            }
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
        lastActivityAt = started;
        const outcome = await waitForPrompt(client.prompt(brief), {
          totalMs: timeoutMs,
          idleMs: idleTimeoutMs,
          now,
          lastActivity: () => lastActivityAt,
          busy: () => activeToolCalls.size > 0,
          signal: ctx.signal,
        });
        const durationMs = outcome.kind === "ok" ? now() - started : outcome.elapsedMs;

        if (outcome.kind === "aborted") {
          task.status = "failed";
          // 停止按钮 / 取消回合：立刻通知 ACP 取消并关闭执行手进程，不能继续在后台烧 token。
          const abortedClient = client;
          void abortedClient.cancel().catch(() => undefined);
          abortedClient.close();
          client = undefined;
          task.client = undefined;
          activeByWorkspace.delete(workspace);
          const partial = await collectChanges(workspace, before, runtime).catch(() => null);
          task.files = partial?.files ?? [];
          task.stat = partial?.stat ?? "";
          await store
            .appendRunLog(botId, taskId, `${logLines.join("\n")}\n[aborted] cancelled\n`, settings.provider)
            .catch(() => undefined);
          return failResult(
            "ABORTED",
            `任务 ${taskId} 已被停止。`,
            false,
            {
              taskId,
              provider: settings.provider,
              cancelled: true,
              durationMs,
              filesChanged: task.files,
              diffStat: task.stat,
            },
          );
        }

        if (outcome.kind === "timeout") {
          task.status = "timedOut";
          const stalledSessionId = client.session.sessionId;
          // 超时不能只把工具调用返回给模型、把执行手留在后台继续烧 token。
          // 先尽力发 cancel，然后立刻关闭进程，确保不再产生后续模型调用。
          void client.cancel().catch(() => undefined);
          client.close();
          client = undefined;
          task.client = undefined;
          activeByWorkspace.delete(workspace);
          // 模型卡住的会话再续聊大概率继续卡，标记 resumeDisabled，下一次只带摘要重开会话。
          if (outcome.reason === "idle") {
            await store
              .write(botId, {
                provider: settings.provider,
                sessionId: stalledSessionId,
                workspace,
                updatedAt: now(),
                summary: "执行手连续无进展被取消，下一轮重新建立会话",
                ...(options.configRevision !== undefined
                  ? { configRevision: options.configRevision }
                  : {}),
                ...(usage ? { usage } : {}),
                resumeDisabled: true,
              })
              .catch(() => undefined);
          }
          const reason =
            outcome.reason === "idle"
              ? `idle ${outcome.idleMs}ms`
              : `total ${timeoutMs}ms`;
          // 卡住前可能已经产出了文件：把改动一起返回，避免上层再反复探索验证。
          const partial = await collectChanges(workspace, before, runtime).catch(
            () => null,
          );
          task.files = partial?.files ?? [];
          task.stat = partial?.stat ?? "";
          await store.appendRunLog(
            botId,
            taskId,
            `${logLines.join("\n")}\n[timeout] ${reason} cancelled\n`,
            settings.provider,
          );
          const label =
            outcome.reason === "idle"
              ? `执行手连续 ${Math.round(idleTimeoutMs / 1000)} 秒没有新进展（模型请求卡住）`
              : `任务超过 ${Math.round(timeoutMs / 60000)} 分钟仍未结束`;
          const fileLine =
            task.files.length > 0
              ? `卡住前已产出的文件（${task.files.length}）：\n  ${task.files.join("\n  ")}`
              : "卡住前没有检测到新的文件改动。";
          return okResult(
            [
              `任务 ${taskId} ${label}，已取消，避免继续消耗 token。`,
              fileLine,
              `不要自动重跑或做长时间自验：先把上述文件和关键结论告诉用户，需要继续时请用户确认后再派活。`,
            ].join("\n"),
            {
              taskId,
              timedOut: true,
              cancelled: true,
              reason: outcome.reason,
              durationMs,
              filesChanged: task.files,
              diffStat: task.stat,
            },
          );
        }
        const result = outcome.result;

        const changes = await collectChanges(workspace, before, runtime);
        task.files = changes?.files ?? [];
        task.stat = changes?.stat ?? "";

        // 既没有文字总结、也没有文件改动视为失败：执行手静默空转不能再当成“完成”。
        const hasSummary = Boolean(result.text.trim());
        const hasChanges = task.files.length > 0;
        const emptyResult = !hasSummary && !hasChanges;
        const ratio = usage && usage.size > 0 ? usage.used / usage.size : 0;
        await store.write(botId, {
          provider: settings.provider,
          sessionId: client.session.sessionId,
          workspace,
          updatedAt: now(),
          summary: result.text.slice(0, 2_000),
          ...(settings.model ? { model: settings.model } : {}),
          ...(options.configRevision !== undefined
            ? { configRevision: options.configRevision }
            : {}),
          ...(usage ? { usage } : {}),
          // 空结果的会话没有可续接的内容，下一轮直接重建，避免把空转上下文带下去
          ...(ratio > COMPACT_THRESHOLD || emptyResult ? { resumeDisabled: true } : {}),
        });
        await store.appendRunLog(botId, taskId, `${logLines.join("\n")}\n`, settings.provider);
        markAuthOk(settings.provider);

        task.status = emptyResult ? "failed" : "done";
        activeByWorkspace.delete(workspace);
        const sessionId = client.session.sessionId;
        client.close();
        client = undefined;

        if (emptyResult) {
          return failResult(
            "EMPTY_RESULT",
            `任务 ${taskId} 执行手返回空结果：既没有文字总结，也没有文件改动。已判为失败，请检查目标与验收标准后重试。`,
            true,
            {
              taskId,
              provider: settings.provider,
              sessionId,
              filesChanged: task.files,
              diffStat: task.stat,
              durationMs,
              emptyResult: true,
            },
          );
        }

        const summary = result.text || "（执行手没有返回文字总结，但有文件改动）";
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

        // 失败前可能已经改过文件：把残留改动一起回传，用户不必自己跑 git status 核对。
        const partial = await collectChanges(workspace, before, runtime).catch(() => null);
        const residualFiles = partial?.files ?? [];
        const residualStat = partial?.stat ?? "";
        const residualLine = residualFiles.length
          ? `\n\n失败前已产生的文件改动（${residualFiles.length}）：\n  ${residualFiles.join("\n  ")}${residualStat ? "\n" + residualStat : ""}`
          : "\n\n未检测到文件改动。";
        const residualMeta = { filesChanged: residualFiles, diffStat: residualStat };

        const errorMessage = error instanceof Error ? error.message : String(error);
        // 401/鉴权失败往往发生在 session/prompt 阶段，不是 AuthRequiredError；同样映射为不可重试的 AUTH_REQUIRED
        const authFailure =
          error instanceof AuthRequiredError ||
          /401|authentication\s+(?:required|fail)|api\s*key.{0,20}(?:invalid|invalidated|fails)|unauthorized|not logged in|尚未登录/i.test(
            errorMessage,
          );
        if (authFailure) {
          markNeedsAuth(settings.provider, `需要在终端完成登录/更新有效凭据后才能使用 ${adapter.label}`);
          return failResult(
            "AUTH_REQUIRED",
            `${adapter.label} 尚未登录或凭据已失效：${errorMessage}。请在终端完成登录/更新 API key 后重试。${residualLine}`,
            false,
            { taskId, provider: settings.provider, ...residualMeta },
          );
        }
        return failResult(
          "AGENT_FAILED",
          `执行手执行失败：${errorMessage}${residualLine}`,
          true,
          { taskId, ...residualMeta },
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
      // 被手动终止时同样核对残留改动，用户不必自己跑 git status。
      const residual = await collectChanges(workspace, task.before ?? null, task.runtime).catch(
        () => null,
      );
      const residualFiles = residual?.files ?? [];
      const residualStat = residual?.stat ?? "";
      const residualLine = residualFiles.length
        ? `\n\n终止前已产生的文件改动（${residualFiles.length}）：\n  ${residualFiles.join("\n  ")}${residualStat ? "\n" + residualStat : ""}`
        : "\n\n未检测到文件改动。";
      return okResult(
        `已终止任务 ${task.taskId}${reason ? `：${reason}` : ""}${residualLine}`,
        {
          taskId: task.taskId,
          filesChanged: residualFiles,
          diffStat: residualStat,
        },
      );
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

type PromptOutcome =
  | { kind: "ok"; result: Awaited<ReturnType<CodeAgentClientLike["prompt"]>> }
  | { kind: "timeout"; reason: "idle" | "total"; idleMs: number; elapsedMs: number }
  | { kind: "aborted"; elapsedMs: number };

/**
 * 同时看两个指标：
 * - totalMs：整轮任务的最长执行时间；
 * - idleMs：连续没有任何 ACP 更新、且当前没有工具在执行的时间。
 * 模型请求卡住时不会有任何更新，用 idle 指标可以提前止损；工具执行期间
 * 可能长时间没有输出，所以 activeToolCalls 非空时不触发 idle。
 */
function waitForPrompt(
  prompt: Promise<Awaited<ReturnType<CodeAgentClientLike["prompt"]>>>,
  options: {
    totalMs: number;
    idleMs: number;
    now: () => number;
    lastActivity: () => number;
    busy: () => boolean;
    signal?: AbortSignal;
  },
): Promise<PromptOutcome> {
  return new Promise((resolve, reject) => {
    const started = options.now();
    let settled = false;
    let timer: NodeJS.Timeout | null = null;
    const cleanup = (): void => {
      if (timer) clearInterval(timer);
      timer = null;
      options.signal?.removeEventListener("abort", onAbort);
    };
    const finish = (outcome: PromptOutcome): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(outcome);
    };
    const onAbort = (): void => {
      finish({ kind: "aborted", elapsedMs: Math.max(0, options.now() - started) });
    };
    if (options.signal?.aborted) {
      finish({ kind: "aborted", elapsedMs: 0 });
      return;
    }
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const shortest = Math.max(20, Math.min(options.totalMs, options.idleMs));
    const pollMs = Math.max(20, Math.min(500, Math.floor(shortest / 4)));
    timer = setInterval(() => {
      if (settled) return;
      const at = options.now();
      const elapsedMs = at - started;
      const idleMs = at - options.lastActivity();
      if (!options.busy() && idleMs >= options.idleMs) {
        finish({ kind: "timeout", reason: "idle", idleMs, elapsedMs });
      } else if (elapsedMs >= options.totalMs) {
        finish({ kind: "timeout", reason: "total", idleMs, elapsedMs });
      }
    }, pollMs);
    // 这是兜底定时器：即使提示词 Promise 永不 settle，也必须保持事件循环存活以便超时触发。
    prompt.then(
      (result) => finish({ kind: "ok", result }),
      (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      },
    );
  });
}

export { CodeAgentSessionStore };

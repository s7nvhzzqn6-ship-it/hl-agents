import { randomBytes } from "node:crypto";
import type { Provider, ReasoningEffort } from "@hl/ai";
import type { AgentRuntime, RunEvent, Tool, ToolContext, ToolResult } from "@hl/agent-core";
import { DELEGATE_TASK_TOOL_NAME, type DelegateTaskStatus } from "@hl/contracts";

/**
 * 通用执行子代理（delegate_task）：
 * 主（思考）模型把具体工作写成自包含任务说明交给子代理；子代理用自己的 Provider/模型
 * 在独立上下文里运行完整工具循环，只把精简结果返回主模型，过程不进入主对话历史。
 * 思路上复用 computer_task 的隔离子代理模式（独立 AgentRuntime、独立预算、用量并账、消息丢弃），
 * 但这里不绑定具体领域，执行读/写/调研任务都可以。
 */

export type DelegateMode = "research" | "execute";
export type DelegateTier = "fast" | "strong";

export interface DelegateTaskModel {
  provider: Provider;
  model: string;
  /** 模型条目名（用量/日志/单价按它记录）；缺省用 model */
  modelName?: string;
  fallbackProvider?: Provider;
  fallbackModel?: string;
  fallbackModelName?: string;
  authFallbackProvider?: Provider;
}

export interface DelegateWorkerParams {
  model: DelegateTaskModel;
  mode: DelegateMode;
  systemPrompt: string;
  maxSteps: number;
  maxToolCalls: number;
  maxContextChars: number;
}

export interface DelegateTaskToolOptions {
  /** 执行模型（默认 tier=fast） */
  execution: DelegateTaskModel;
  /** 思考/强模型（tier=strong 升级时使用） */
  strong: DelegateTaskModel;
  /** 由 harness 注入：用同一套工具/工作区配置创建隔离的 worker runtime */
  createWorker: (params: DelegateWorkerParams) => AgentRuntime;
  workspace: string;
  botId?: string;
  logger?: (event: Record<string, unknown>) => void;
  temperature?: number;
  reasoningEffort?: ReasoningEffort;
  /** 可用技能菜单，注入 worker 提示词 */
  skillMenu?: string;
  maxSteps?: number;
  maxToolCalls?: number;
  maxContextChars?: number;
  maxDurationMs?: number;
}

export const DELEGATE_WORKER_MAX_STEPS = 20;
export const DELEGATE_WORKER_MAX_TOOL_CALLS = 40;
export const DELEGATE_WORKER_MAX_DURATION_MS = 10 * 60_000;
export const DELEGATE_WORKER_MAX_CONTEXT_CHARS = 120_000;
export const DELEGATE_MAX_CONCURRENT_RESEARCH = 3;
export const DELEGATE_MAX_CONTINUATIONS = 3;
export const DELEGATE_MAX_SESSIONS = 8;
export const DELEGATE_MAX_SUMMARY_CHARS = 4_000;
const DELEGATE_SESSION_TTL_MS = 30 * 60_000;
const DELEGATE_MAX_TASK_CHARS = 8_000;

interface WorkerSession {
  runtime: AgentRuntime;
  workerId: string;
  mode: DelegateMode;
  tier: DelegateTier;
  modelLabel: string;
  turns: number;
  turnId: string;
  createdAt: number;
}

function parseMode(raw: unknown): DelegateMode {
  return raw === "execute" ? "execute" : "research";
}

function parseTier(raw: unknown): DelegateTier {
  return raw === "strong" ? "strong" : "fast";
}

function parseFiles(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const files: string[] = [];
  for (const item of raw.slice(0, 20)) {
    if (typeof item !== "string") continue;
    const value = item.trim();
    if (value) files.push(value.slice(0, 500));
  }
  return files;
}

function artifactPathOf(name: string, rawArgs: string): string | undefined {
  if (name !== "write" && name !== "edit") return undefined;
  try {
    const parsed = JSON.parse(rawArgs) as { path?: unknown };
    return typeof parsed.path === "string" && parsed.path.trim() ? parsed.path.trim() : undefined;
  } catch {
    return undefined;
  }
}

function truncateSummary(text: string, max = DELEGATE_MAX_SUMMARY_CHARS): string {
  const trimmed = text.trim();
  if (trimmed.length <= max) return trimmed;
  return trimmed.slice(0, max - 1).trimEnd() + "…";
}

function failWith(
  code: string,
  message: string,
  meta?: Record<string, unknown>,
): ToolResult {
  return {
    ok: false,
    content: message,
    error: { code, message, retryable: false },
    ...(meta ? { meta } : {}),
  };
}

export interface DelegatePromptOptions {
  mode: DelegateMode;
  workspace: string;
  skillMenu?: string;
}

/** 执行子代理专用系统提示词：与主（思考）模型提示词分开，任务导向、不面向用户提问。 */
export function buildDelegateSystemPrompt(options: DelegatePromptOptions): string {
  const lines: string[] = [
    "你是主助手委派的执行子代理，只负责完成交给你的这一项任务，最后返回简洁、可核对的结果。",
    `工作区：${options.workspace}`,
    options.mode === "research"
      ? "当前为只读调研模式：只允许使用只读工具，不要修改文件、不要执行有副作用的命令。"
      : "当前为执行模式：可以使用读写、命令等工具完成任务，但只做任务范围内的事，不要顺手改动无关内容。",
    "",
    "## 工作规则",
    "- 不要向用户提问；缺少必要信息、权限不足或连续两次尝试仍无法推进时停止，最终回复第一行写 `BLOCKED: 原因`，后面说明已确认的事实、已尝试的做法和需要什么。",
    "- 同一问题连续两次失败必须换思路或停止，不要原样重复同一调用；不要反复清场或重复验证已经成功的结果。",
    "- 完成后用简短文字总结：做了什么、结果/证据、产物路径、未解决问题；不要编造未执行或未验证的操作。",
    "- 工具输出只保留判定所需的关键片段；不要粘贴大段日志或整页正文。",
    "- 有现成的技能/脚本/工具优先复用；操作不熟悉的应用或命令前先查已有知识或帮助。",
    "- 只返回结论与关键证据，主助手会把你的结果直接用于验收和回复用户。",
  ];
  if (options.skillMenu?.trim()) {
    lines.push(
      "",
      "## 可用技能（skills）",
      "命中技能时按技能正文和封装命令执行；不要重写底层调用或另写一次性驱动脚本。",
      options.skillMenu.trim().slice(0, 4_000),
    );
  }
  return lines.join("\n");
}

export function createDelegateTaskTool(options: DelegateTaskToolOptions): Tool {
  const maxSteps = Math.max(1, Math.floor(options.maxSteps ?? DELEGATE_WORKER_MAX_STEPS));
  const maxToolCalls = Math.max(1, Math.floor(options.maxToolCalls ?? DELEGATE_WORKER_MAX_TOOL_CALLS));
  const maxContextChars = Math.max(
    16_000,
    Math.floor(options.maxContextChars ?? DELEGATE_WORKER_MAX_CONTEXT_CHARS),
  );
  const maxDurationMs = Math.max(30_000, Math.floor(options.maxDurationMs ?? DELEGATE_WORKER_MAX_DURATION_MS));
  const sessions = new Map<string, WorkerSession>();
  let activeResearch = 0;
  const researchWaiters: Array<() => void> = [];

  const acquireResearchSlot = async (): Promise<void> => {
    if (activeResearch < DELEGATE_MAX_CONCURRENT_RESEARCH) {
      activeResearch += 1;
      return;
    }
    await new Promise<void>((resolve) => researchWaiters.push(resolve));
    activeResearch += 1;
  };
  const releaseResearchSlot = (): void => {
    activeResearch = Math.max(0, activeResearch - 1);
    const next = researchWaiters.shift();
    if (next) next();
  };

  // 写执行子代理全局串行：同一时刻只允许一个 execute worker（防止经 parallel 等嵌套路径并发写）
  let executeBusy = false;
  const executeWaiters: Array<() => void> = [];
  const acquireExecuteSlot = async (): Promise<void> => {
    if (!executeBusy) {
      executeBusy = true;
      return;
    }
    await new Promise<void>((resolve) => executeWaiters.push(resolve));
  };
  const releaseExecuteSlot = (): void => {
    const next = executeWaiters.shift();
    if (next) {
      next();
      return;
    }
    executeBusy = false;
  };

  const pruneSessions = (turnId: string): void => {
    const now = Date.now();
    for (const [id, session] of sessions) {
      if (session.turnId !== turnId || now - session.createdAt > DELEGATE_SESSION_TTL_MS) {
        sessions.delete(id);
      }
    }
    while (sessions.size >= DELEGATE_MAX_SESSIONS) {
      const oldest = sessions.keys().next().value as string | undefined;
      if (!oldest) break;
      sessions.delete(oldest);
    }
  };

  return {
    name: DELEGATE_TASK_TOOL_NAME,
    description:
      "把具体工作委派给独立子代理（执行模型）完成：子代理拥有独立上下文与执行工具，只把精简结果返回给你，中间过程不进入当前对话。" +
      "不需要工具的纯问答请直接回答；需要读文件/搜索/查询/改代码/跑命令/分析数据时用本工具。" +
      "mode=research 表示只读调研（默认，可一次并行派发多个）；mode=execute 表示读写/命令执行（串行，同一时间只允许一个执行任务）；" +
      "tier=strong 可升级用强模型执行（默认 fast 用执行模型）。" +
      "task 必须自包含：写清目标、背景、约束、允许改动的范围、验收标准和期望输出；不要假设子代理知道当前对话。" +
      "子代理返回后先核对验收标准；不通过或需补充时用 continueWorker 带具体反馈打回重做；无法推进或预算耗尽时如实告知用户。",
    risk: "read",
    idempotent: false,
    parallelSafeForInput: (input) => parseMode((input as { mode?: unknown } | null)?.mode) !== "execute",
    parallelKey: (input) =>
      parseMode((input as { mode?: unknown } | null)?.mode) === "execute"
        ? "delegate:execute"
        : undefined,
    inputSchema: {
      type: "object",
      properties: {
        task: {
          type: "string",
          description:
            "自包含任务说明：目标、背景、约束、允许修改的范围、验收标准、期望输出格式；续聊时写具体反馈或补充要求。",
        },
        mode: {
          type: "string",
          enum: ["research", "execute"],
          description: "research=只读调研（默认，可并行）；execute=读写/命令执行（串行）。",
        },
        tier: {
          type: "string",
          enum: ["fast", "strong"],
          description: "fast=执行模型（默认）；strong=升级用强模型执行。",
        },
        continueWorker: {
          type: "string",
          description: "上一次返回的 workerId：继续同一个子代理会话，带上具体反馈或补充要求。",
        },
        files: {
          type: "array",
          items: { type: "string" },
          description: "相关文件或目录路径（只传路径，子代理自己读取）。",
        },
      },
      required: ["task"],
      additionalProperties: false,
    },
    async run(raw, ctx: ToolContext): Promise<ToolResult> {
      let task = "";
      let rawMode: unknown;
      let rawTier: unknown;
      let continueWorker = "";
      let files: string[] = [];
      try {
        const input =
          raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
        task = typeof input.task === "string" ? input.task.trim() : "";
        rawMode = input.mode;
        rawTier = input.tier;
        continueWorker = typeof input.continueWorker === "string" ? input.continueWorker.trim() : "";
        files = parseFiles(input.files);
      } catch (error) {
        return failWith("INVALID_ARGS", error instanceof Error ? error.message : String(error));
      }
      if (!task) return failWith("INVALID_ARGS", "task must be a non-empty string");
      if (task.length > DELEGATE_MAX_TASK_CHARS) {
        task = task.slice(0, DELEGATE_MAX_TASK_CHARS);
      }
      pruneSessions(ctx.turnId);

      let session: WorkerSession | undefined;
      let isContinuation = false;
      let mode: DelegateMode;
      let tier: DelegateTier;
      if (continueWorker) {
        session = sessions.get(continueWorker);
        if (!session) {
          return failWith(
            "NOT_FOUND",
            `子代理会话 ${continueWorker} 不存在或已过期；请用新的 delegate_task 重新派发任务。`,
          );
        }
        mode = session.mode;
        tier = session.tier;
        if (rawMode !== undefined && parseMode(rawMode) !== mode) {
          return failWith("INVALID_ARGS", "继续已有子代理时不能修改 mode；请新建任务。");
        }
        if (rawTier !== undefined && parseTier(rawTier) !== tier) {
          return failWith("INVALID_ARGS", "继续已有子代理时不能修改 tier；请新建任务。");
        }
        if (session.turns - 1 >= DELEGATE_MAX_CONTINUATIONS) {
          return failWith(
            "DELEGATE_CONTINUATION_LIMIT",
            `子代理 ${continueWorker} 已达续聊上限（${DELEGATE_MAX_CONTINUATIONS} 次）；请新建任务或由主助手直接收尾。`,
          );
        }
        isContinuation = true;
      } else {
        mode = parseMode(rawMode);
        tier = parseTier(rawTier);
        const model = tier === "strong" ? options.strong : options.execution;
        const workerId = `w-${randomBytes(5).toString("hex")}`;
        const systemPrompt = buildDelegateSystemPrompt({
          mode,
          workspace: options.workspace,
          ...(options.skillMenu ? { skillMenu: options.skillMenu } : {}),
        });
        let runtime: AgentRuntime;
        try {
          runtime = options.createWorker({
            model,
            mode,
            systemPrompt,
            maxSteps,
            maxToolCalls,
            maxContextChars,
          });
        } catch (error) {
          return failWith(
            "SUBAGENT_CREATE_FAILED",
            `创建子代理失败：${error instanceof Error ? error.message : String(error)}`,
          );
        }
        session = {
          runtime,
          workerId,
          mode,
          tier,
          modelLabel: model.modelName ?? model.model,
          turns: 0,
          turnId: ctx.turnId,
          createdAt: Date.now(),
        };
        sessions.set(workerId, session);
      }

      const modelLabel = session.modelLabel;
      const workerId = session.workerId;
      const prompt = isContinuation
        ? `主助手对上一次结果的补充/反馈：\n${task}` +
          (files.length ? `\n\n相关文件/目录：\n${files.map((file) => `- ${file}`).join("\n")}` : "")
        : task + (files.length ? `\n\n相关文件/目录：\n${files.map((file) => `- ${file}`).join("\n")}` : "");

      const started = Date.now();
      options.logger?.({
        event: "subagent.start",
        ...(options.botId ? { botId: options.botId } : {}),
        parentTurnId: ctx.turnId,
        workerId,
        mode,
        tier,
        model: modelLabel,
        continuation: isContinuation,
      });

      const controller = new AbortController();
      const onParentAbort = (): void => controller.abort();
      if (ctx.signal.aborted) controller.abort();
      else ctx.signal.addEventListener("abort", onParentAbort, { once: true });
      const timer = setTimeout(() => controller.abort(), maxDurationMs);
      (timer as unknown as { unref?: () => void }).unref?.();

      let steps = 0;
      let toolCalls = 0;
      let currentStepText = "";
      let lastText = "";
      let errorInfo: { code?: string; message: string } | undefined;
      let timedOut = false;
      const artifacts = new Set<string>();
      const artifactByCall = new Map<string, string>();
      session.turns += 1;
      session.createdAt = Date.now();

      const runMode = mode;
      const useExecuteSlot = runMode === "execute";
      const useResearchSlot = !isContinuation && runMode === "research";
      if (useExecuteSlot) await acquireExecuteSlot();
      if (useResearchSlot) await acquireResearchSlot();
      try {
        for await (const event of session.runtime.run(prompt, controller.signal) as AsyncIterable<RunEvent>) {
          if (event.type === "step") {
            if (currentStepText.trim()) lastText = currentStepText;
            currentStepText = "";
            steps += 1;
          } else if (event.type === "text") {
            currentStepText += event.delta;
          } else if (event.type === "tool_call") {
            toolCalls += 1;
            const path = artifactPathOf(event.call.name, event.call.arguments);
            if (path) artifactByCall.set(event.call.id, path);
          } else if (event.type === "tool_result") {
            const path = artifactByCall.get(event.call.id);
            if (path) {
              artifactByCall.delete(event.call.id);
              if (event.result.ok) artifacts.add(path);
            }
          } else if (event.type === "done") {
            if (currentStepText.trim()) lastText = currentStepText;
            break;
          } else if (event.type === "error") {
            if (currentStepText.trim()) lastText = currentStepText;
            if (event.code === "ABORTED" || event.code === "INTERRUPTED") timedOut = !ctx.signal.aborted;
            errorInfo = {
              ...(event.code ? { code: event.code } : {}),
              message: event.message,
            };
            break;
          }
        }
      } catch (error) {
        errorInfo = {
          code: "SUBAGENT_FAILED",
          message: error instanceof Error ? error.message : String(error),
        };
      } finally {
        clearTimeout(timer);
        ctx.signal.removeEventListener("abort", onParentAbort);
        if (useResearchSlot) releaseResearchSlot();
        if (useExecuteSlot) releaseExecuteSlot();
      }

      const durationMs = Date.now() - started;
      const finishLog = (status: DelegateTaskStatus, extra?: Record<string, unknown>): void => {
        options.logger?.({
          event: "subagent.finish",
          ...(options.botId ? { botId: options.botId } : {}),
          parentTurnId: ctx.turnId,
          workerId,
          mode,
          tier,
          model: modelLabel,
          status,
          steps,
          toolCalls,
          durationMs,
          ...(extra ?? {}),
        });
      };

      const metaOf = (status: DelegateTaskStatus, extra?: Record<string, unknown>): Record<string, unknown> => ({
        delegate: {
          workerId,
          status,
          mode,
          tier,
          model: modelLabel,
          steps,
          toolCalls,
          continuations: Math.max(0, session.turns - 1),
          ...(artifacts.size > 0 ? { artifacts: [...artifacts] } : {}),
          ...(extra ?? {}),
        },
      });

      if (ctx.signal.aborted) {
        sessions.delete(workerId);
        finishLog("error", { code: "DELEGATE_TASK_ABORTED" });
        return failWith("DELEGATE_TASK_ABORTED", "子代理已中止：本轮已取消。", metaOf("error", { errorCode: "DELEGATE_TASK_ABORTED" }));
      }
      if (timedOut) {
        sessions.delete(workerId);
        finishLog("error", { code: "DELEGATE_TIMEOUT" });
        return failWith(
          "DELEGATE_TIMEOUT",
          `子代理超时（${Math.round(durationMs / 1000)}s）已停止；可缩小任务范围或拆成更小任务重试。`,
          metaOf("error", { errorCode: "DELEGATE_TIMEOUT" }),
        );
      }

      const summary = truncateSummary(lastText);
      const budgetCode =
        errorInfo?.code === "MAX_STEPS" ||
        errorInfo?.code === "TOOL_BUDGET" ||
        errorInfo?.code === "MAX_TOOL_CALLS";
      if (budgetCode) {
        finishLog("budget", { code: errorInfo?.code });
        const content =
          (summary ? summary + "\n\n" : "") +
          `（子代理达到预算上限停止：${steps} 步 / ${toolCalls} 次工具调用；可缩小任务范围、拆成小任务或续聊继续。）`;
        return {
          ok: true,
          content,
          meta: metaOf("budget", { errorCode: errorInfo?.code }),
        };
      }
      if (errorInfo) {
        const code = errorInfo.code ?? "SUBAGENT_FAILED";
        finishLog("error", { code });
        const content =
          (summary ? summary + "\n\n" : "") +
          `子代理执行失败（${code}）：${errorInfo.message}`;
        return failWith(
          code === "MAX_TOOL_CALLS" ? "SUBAGENT_FAILED" : code,
          content,
          metaOf("error", { errorCode: code }),
        );
      }

      const blocked = /^\s*BLOCKED\s*[:：]/i.test(summary);
      const status: DelegateTaskStatus = blocked ? "blocked" : "done";
      finishLog(status);
      const content = summary || `子代理已完成（${steps} 步 / ${toolCalls} 次工具调用），但没有返回文字总结。`;
      return {
        ok: true,
        content,
        meta: metaOf(status),
      };
    },
  };
}

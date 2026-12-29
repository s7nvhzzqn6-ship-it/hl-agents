import type { AttachmentView, ConversationSnapshot, ServerEvent, TurnView } from "@hl/contracts";
import { normalizePlan, normalizeToolSteps, summarizeToolArgs } from "@hl/contracts";

export type RunPayload = Extract<ServerEvent, { type: "run" }>["event"];

export type PendingAttachment = AttachmentView & {
  uploading?: boolean;
  previewUrl?: string;
};

export const MAX_ATTACHMENTS = 8;
export const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;
export const INPUT_HISTORY_LIMIT = 100;

function inputHistoryKey(botId: string): string {
  return "hl.inputHistory." + botId;
}

export function loadInputHistory(botId: string): string[] {
  try {
    const raw = localStorage.getItem(inputHistoryKey(botId));
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      .slice(-INPUT_HISTORY_LIMIT);
  } catch {
    return [];
  }
}

export function saveInputHistory(botId: string, entries: string[]): void {
  try {
    localStorage.setItem(inputHistoryKey(botId), JSON.stringify(entries));
  } catch {
    // 隐私模式或存储满时忽略
  }
}

export function formatBytes(size: number): string {
  if (size < 1024) return size + " B";
  if (size < 1024 * 1024) return (size / 1024).toFixed(1) + " KB";
  return (size / (1024 * 1024)).toFixed(1) + " MB";
}

/** 给用户看的输入：优先用系统回合的 displayInput 摘要，其次才是原始用户输入 */
export function turnUserText(turn: Pick<TurnView, "displayInput" | "user">): string {
  return turn.displayInput?.trim() || turn.user?.content || "";
}

export function errorLabel(code: string): string {
  if (!code) return "执行失败";
  return `执行失败（${code}）`;
}

/** 与旧执行视图保持一致：收到 step(round) 事件后推进轮次与步数。 */
function advanceRound(
  current: { steps?: number; rounds?: number },
  index?: unknown,
): { steps: number; rounds: number } {
  const steps = (current.steps ?? 0) + 1;
  const normalized =
    typeof index === "number" && Number.isFinite(index)
      ? Math.max(1, Math.round(index))
      : steps;
  return { steps, rounds: Math.max(current.rounds ?? 0, normalized) };
}

/** 把单个 run 事件合并进活动 Turn（纯函数，便于流式事件按序落地）。 */
export function applyRun(turn: TurnView, event: RunPayload): TurnView {
  if (event.type === "step") {
    return { ...turn, ...advanceRound(turn, event.index) };
  }
  if (event.type === "text" && turn.assistant) {
    return {
      ...turn,
      assistant: { ...turn.assistant, content: (turn.assistant.content ?? "") + event.delta },
    };
  }
  if (event.type === "thinking" && turn.assistant) {
    return {
      ...turn,
      assistant: { ...turn.assistant, thinking: (turn.assistant.thinking ?? "") + event.delta },
    };
  }
  if (event.type === "tool_call") {
    if (turn.tools.some((tool) => tool.callId === event.call.id)) return turn;
    const round = turn.rounds ?? 1;
    return {
      ...turn,
      ...(turn.rounds ? {} : { rounds: round }),
      tools: [
        ...turn.tools,
        {
          callId: event.call.id,
          name: event.call.name,
          state: "running",
          round,
          summary: summarizeToolArgs(event.call.name, event.call.arguments),
        },
      ],
    };
  }
  if (event.type === "tool_result") {
    const plan = normalizePlan(event.result.meta?.plan);
    const steps = normalizeToolSteps(event.result.meta?.computerSteps);
    return {
      ...turn,
      plan: plan ?? turn.plan,
      tools: turn.tools.map((tool) =>
        tool.callId === event.call.id
          ? {
              ...tool,
              state: event.result.ok ? "done" : "error",
              preview: preview(event.result.content),
              errorCode: event.result.error?.code,
              ...(steps ? { steps } : {}),
            }
          : tool,
      ),
    };
  }
  return turn;
}

/** 用户发出消息后立即出现的本地占位 Turn，等 turn.start 用服务端 id 替换。 */
export function pendingTurn(
  clientTurnId: string,
  input: string,
  botId: string,
  attachments: AttachmentView[] = [],
): TurnView {
  const now = Date.now();
  return {
    id: "pending-" + clientTurnId,
    botId,
    clientTurnId,
    status: "running",
    startedAt: now,
    user: {
      id: "pending-user-" + clientTurnId,
      role: "user",
      content: input,
      attachments: attachments.length > 0 ? attachments : undefined,
      createdAt: now,
    },
    assistant: {
      id: "pending-assistant-" + clientTurnId,
      role: "assistant",
      content: "",
      thinking: "",
      deliveryStatus: "streaming",
      createdAt: now,
    },
    tools: [],
  };
}

export function preview(content: string): string {
  return content.trim().split("\n").slice(0, 6).join("\n").slice(0, 1200);
}

export function newClientTurnId(): string {
  const cryptoApi = globalThis.crypto;
  if (cryptoApi && "randomUUID" in cryptoApi) return "ct-" + cryptoApi.randomUUID();
  return "ct-" + Date.now() + "-" + Math.random().toString(16).slice(2);
}

export function formatClock(value: number): string {
  return new Date(value).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export function isMobileClient(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(max-width: 768px), (pointer: coarse)").matches;
}

/** 复用内容未变的 Turn 引用，避免快照刷新导致整页 Markdown 重解析。 */
export function reconcileSnapshot(
  previous: ConversationSnapshot | null | undefined,
  next: ConversationSnapshot,
): ConversationSnapshot {
  if (!previous || previous.conversation.botId !== next.conversation.botId) return next;
  if (previous.turns.length === 0 || next.turns.length === 0) return next;
  const previousById = new Map(previous.turns.map((turn) => [turn.id, turn]));
  let reused = 0;
  const turns = next.turns.map((turn) => {
    const prior = previousById.get(turn.id);
    if (!prior) return turn;
    if (prior === turn) {
      reused += 1;
      return prior;
    }
    if (JSON.stringify(prior) === JSON.stringify(turn)) {
      reused += 1;
      return prior;
    }
    return turn;
  });
  if (reused === 0) return next;
  return { ...next, turns };
}

export function errorMessage(caught: unknown): string {
  if (caught instanceof Error) return caught.message;
  return String(caught);
}

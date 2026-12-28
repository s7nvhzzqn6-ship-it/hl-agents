import type { ToolView, TurnView } from "@hl/contracts";

/** 一轮 AI 请求下的工具步骤分组；round 为 null 表示旧记录未保存轮次信息。 */
export interface ExecutionRoundGroup {
  round: number | null;
  tools: ToolView[];
  errorCount: number;
  legacy: boolean;
}

export interface ExecutionGroupsView {
  groups: ExecutionRoundGroup[];
  /** AI 请求轮数；旧记录可能来自 turn.steps，无法确定时为 undefined */
  rounds?: number;
  /** 顶层工具操作步数 */
  steps: number;
  errorCount: number;
  /** 是否存在未记录轮次的旧步骤 */
  legacy: boolean;
  /** 最后一个包含工具的轮次；用于判断是否需要补“最终回复”轮 */
  lastToolRound: number;
}

function positiveInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  const rounded = Math.round(value);
  return rounded > 0 ? rounded : undefined;
}

/** 收到一次 step(round) 事件后更新 steps/rounds；兼容旧 event 没有 index 的情况。 */
export function advanceRound(
  current: { steps?: number; rounds?: number },
  index?: unknown,
): { steps: number; rounds: number } {
  const steps = (current.steps ?? 0) + 1;
  const normalized =
    typeof index === "number" && Number.isFinite(index) ? Math.max(1, Math.round(index)) : steps;
  return { steps, rounds: Math.max(current.rounds ?? 0, normalized) };
}

export function executionRoundCount(turn: Pick<TurnView, "rounds" | "steps">): number | undefined {
  return positiveInt(turn.rounds) ?? positiveInt(turn.steps);
}

export function groupExecutionTools(
  turn: Pick<TurnView, "tools" | "rounds" | "steps">,
): ExecutionGroupsView {
  const tools = turn.tools ?? [];
  const rounds = executionRoundCount(turn);
  const steps = tools.length;
  const errorCount = tools.filter((tool) => tool.state === "error").length;
  if (tools.length === 0) {
    return {
      groups: [],
      ...(rounds !== undefined ? { rounds } : {}),
      steps: 0,
      errorCount: 0,
      legacy: false,
      lastToolRound: 0,
    };
  }
  const hasRound = tools.some((tool) => positiveInt(tool.round) !== undefined);
  if (!hasRound) {
    return {
      groups: [{ round: null, tools, errorCount, legacy: true }],
      ...(rounds !== undefined ? { rounds } : {}),
      steps,
      errorCount,
      legacy: true,
      lastToolRound: 0,
    };
  }
  const buckets = new Map<number, ToolView[]>();
  for (const tool of tools) {
    const round = positiveInt(tool.round) ?? 1;
    const list = buckets.get(round);
    if (list) list.push(tool);
    else buckets.set(round, [tool]);
  }
  const sorted = [...buckets.entries()].sort(([a], [b]) => a - b);
  const groups: ExecutionRoundGroup[] = sorted.map(([round, list]) => ({
    round,
    tools: list,
    errorCount: list.filter((tool) => tool.state === "error").length,
    legacy: false,
  }));
  return {
    groups,
    ...(rounds !== undefined ? { rounds } : {}),
    steps,
    errorCount,
    legacy: false,
    lastToolRound: sorted[sorted.length - 1]?.[0] ?? 0,
  };
}

/** 简洁的执行计数：例如 "116 轮 · 189 步操作"；没有工具的空对话返回 undefined。 */
export function executionSummaryText(
  turn: Pick<TurnView, "tools" | "rounds" | "steps">,
): string | undefined {
  const rounds = executionRoundCount(turn);
  const steps = turn.tools?.length ?? 0;
  if (steps > 0) {
    return rounds !== undefined ? `${rounds} 轮 · ${steps} 步操作` : `${steps} 步操作`;
  }
  if (rounds !== undefined && rounds > 1) return `${rounds} 轮`;
  return undefined;
}

/** 某个轮次的短标签；旧记录缺少轮次时只显示通用标题 */
export function executionRoundLabel(round: number | null): string {
  return round === null ? "执行步骤" : `第 ${round} 轮`;
}

/** 旧记录步骤首屏显示数量与每次展开数量（执行详情与轨迹共用） */
export const LEGACY_STEPS_INITIAL = 8;
export const LEGACY_STEPS_PAGE = 40;
export const LEGACY_DETAILS_INITIAL = 20;
export const LEGACY_DETAILS_PAGE = 30;

/** 旧记录按执行顺序平铺时的可见步数：首屏 initial，每次多显示 page 步。 */
export function legacyVisibleSteps(current: number, total: number, page: number): number {
  if (total <= 0) return 0;
  return Math.min(total, Math.max(1, current) + Math.max(1, page));
}

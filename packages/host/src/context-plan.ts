/** 模型在当前轮顺带写下的上下文管理决策，下一轮开始时由宿主消费。 */
export interface ContextPlan {
  /** 当前工作焦点，注入下一轮动态上下文 */
  focus: string;
  /** 压缩时必须保留的要点；注入摘要器，防止被摘要吞掉 */
  keep: string[];
  /** 下一轮需要的检索线索（事实 key / 历史主题等），注入动态上下文 */
  need: string[];
  /** 是否建议压缩；宿主结合预算决定，不强制 */
  compact: boolean;
}

/** 把 plan 转成注入下一轮动态上下文的片段。 */
export function contextPlanSections(plan: ContextPlan): string[] {
  const sections: string[] = [];
  if (plan.focus) {
    sections.push("Context focus carried from the previous turn (model-managed):\n" + plan.focus);
  }
  if (plan.need.length > 0) {
    sections.push(
      "Context the model asked to carry into this turn (model-managed):\n" +
        plan.need.map((item) => "- " + item).join("\n"),
    );
  }
  return sections;
}

/** 供 summarizeHistory 提示词使用：明确要求保留模型点名的要点。 */
export function contextKeepInstruction(keep: readonly string[]): string {
  if (keep.length === 0) return "";
  return (
    "The model explicitly asked to preserve these points verbatim in the summary:\n" +
    keep.map((item) => "- " + item).join("\n")
  );
}

/** 模型点名要带回来的线索，拼进检索 query，让 need 真正驱动召回。 */
export function contextNeedQuery(plan: ContextPlan): string {
  return plan.need.join(" ");
}

/** 压缩冷却判断所需的运行时状态。 */
export interface CompactGuardInput {
  /** 当前轮次（turns.length） */
  turn: number;
  /** 上次压缩时的轮次；从未压缩为 undefined */
  lastCompactTurn?: number;
  /** 当前上下文占用比例 0–1 */
  ratio: number;
}

/**
 * 模型建议压缩时，只有满足护栏才 honor，防止它一点风吹草动就强制压缩、把对话压没：
 * 1. 距上次压缩至少 3 轮；
 * 2. 上下文占用达到软阈值 40%（太短就压缩没有意义，还会丢信息）。
 */
export const COMPACT_COOLDOWN_TURNS = 3;
export const COMPACT_SOFT_RATIO = 0.4;

export function shouldHonorCompact(plan: ContextPlan, state: CompactGuardInput): boolean {
  if (!plan.compact) return false;
  const since = state.lastCompactTurn === undefined
    ? state.turn
    : state.turn - state.lastCompactTurn;
  if (since < COMPACT_COOLDOWN_TURNS) return false;
  return state.ratio >= COMPACT_SOFT_RATIO;
}

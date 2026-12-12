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

/**
 * 学习条目的任务相关性打分：英文词 + 中文相邻双字。
 * 不收中文单字：「在」「用」这类高频字会让无关任务误命中。
 * 触发词命中权重高于正文，命中触发词才说明这条经验适用于当前任务。
 */

export function learningTokens(text: string): Set<string> {
  const tokens = new Set<string>();
  const lower = text.toLowerCase();
  for (const word of lower.match(/[a-z][a-z0-9_]{2,}/g) ?? []) tokens.add(word);
  for (const run of text.match(/[\u4e00-\u9fff]+/g) ?? []) {
    for (let index = 0; index + 1 < run.length; index += 1) {
      tokens.add(run.slice(index, index + 2));
    }
  }
  return tokens;
}

export function learningRelevance(
  trigger: string,
  body: string,
  queryTokens: ReadonlySet<string>,
): number {
  const triggerTokens = learningTokens(trigger);
  const bodyTokens = learningTokens(body);
  let score = 0;
  for (const token of queryTokens) {
    if (triggerTokens.has(token)) score += 3;
    if (bodyTokens.has(token)) score += 1;
  }
  return score;
}

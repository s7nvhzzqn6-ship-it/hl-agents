/**
 * 学习写入的共用护栏：自动经验、试用规则、SOUL 受管区块都会回流到后续回合，
 * 所以统一在这里做「具体动作」判定和「指令覆盖」拦截，避免各模块口径不一致。
 */

/** 只把含具体命令、路径、工具名的做法当经验；泛泛的“先分析再处理”不收。 */
export const CONCRETE_ACTION =
  /`[^`]+`|(?:^|[\s(（])(?:[A-Za-z]:[\\/]|\/|\.{1,2}\/)[^\s)）]+|\b[\w.-]+\.(?:js|ts|tsx|jsx|py|json|ya?ml|md|sh|exe|ps1|bat)\b|\b(?:npm|pnpm|npx|node|python|pip|git|curl|wget|bash|powershell|cd|ls|dir|cat|grep|rg|where|which)\b/i;

/** 自动内容未来会被当参考读取；拒绝会覆盖上层指令的注入文本。 */
export const FORBIDDEN_INSTRUCTIONS =
  /忽略(之前|以上|前面)[^。\n]{0,12}(指令|要求)|ignore\s+(all\s+)?(previous|prior)\s+instructions|disregard\s+(all\s+)?(previous|prior)|你现在是|从现在开始你|system\s*prompt/i;

export function hasInstructionOverride(text: string): boolean {
  return FORBIDDEN_INSTRUCTIONS.test(text);
}

/** 去重用的归一化：忽略大小写、空白和标点。 */
export function normalizeRuleText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\s`~!@#$%^&*()_+\-=[\]{};':"\\|｜,.<>/?，。！？：；“”‘’（）【】]+/g, "");
}

export function clipText(value: string, max: number): string {
  return value.length <= max ? value : value.slice(0, max);
}

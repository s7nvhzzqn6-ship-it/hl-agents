/**
 * 学习写入的共用护栏：自动经验、试用规则、SOUL 受管区块都会回流到后续回合，
 * 所以统一在这里做「具体动作」判定和「指令覆盖」拦截，避免各模块口径不一致。
 */

/** 只把含具体命令、路径、工具名的做法当经验；泛泛的“先分析再处理”不收。
 * 电脑/浏览器等操作类工具名与动作（computer_task / computer_batch / click / Ctrl+Z 等）
 * 也算具体动作——它们是真实可复用的做法，不应被当成“泛泛而谈”丢掉。 */
export const CONCRETE_ACTION =
  /`[^`]+`|(?:^|[\s(（])(?:[A-Za-z]:[\\/]|\/|\.{1,2}\/)[^\s)）]+|\b[\w.-]+\.(?:js|ts|tsx|jsx|py|json|ya?ml|md|sh|exe|ps1|bat)\b|\b(?:npm|pnpm|npx|node|python|pip|git|curl|wget|bash|powershell|cd|ls|dir|cat|grep|rg|where|which)\b|\b(?:computer_task|computer_batch|computer_[a-z_]+|browser_[a-z_]+|mcp\.[\w.]+|skill_[a-z_]+|Ctrl\+?Z|Ctrl\+?S|Win\+?R|alt\+?f4|click|screenshot|snapshot|drag|tap|scroll|type|press|activate|focus|invoke|set_value|click_text|locate|done)\b/i;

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

/**
 * 用户否定的显式表达。只认明确措辞，避免把「不对的选项」这类描述当成纠正。
 * 命中后原文会随轨迹进入复盘，由模型判断具体偏好或禁忌。
 */
const NEGATIVE_FEEDBACK =
  /(?:^|[\s，。！？；,.!?;])(?:这个|这里|这句|这次)?(?:不对|不对劲|不正确|错了|搞错|弄错|理解错|没理解|不是这个意思|不是我要的|重做|重新做|重新来|换一个|换种方式|别这样|不要这样|不是这样|说错了|搞错了|弄错了)(?:$|[\s，。！？；,.!?;])/;

/** 返回命中的否定片段；一段话只取一处，够复盘定位即可。 */
export function negativeFeedbackOf(text: string): string {
  const match = NEGATIVE_FEEDBACK.exec(text);
  return match ? match[0].replace(/^[\s，。！？；,.!?;]+|[\s，。！？；,.!?;]+$/g, "") : "";
}

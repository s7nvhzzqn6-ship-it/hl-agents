import {
  MODEL_PROVIDER_PRESETS,
  type ModelProvider,
  type ReasoningEffortSetting,
} from "@hl/contracts";

export function providerPreset(id: ModelProvider) {
  return MODEL_PROVIDER_PRESETS.find((preset) => preset.id === id) ?? MODEL_PROVIDER_PRESETS[0]!;
}

export function providerLabel(provider: string): string {
  return MODEL_PROVIDER_PRESETS.find((preset) => preset.id === provider)?.label ?? "自定义";
}

export function prettyModel(name: string): string {
  if (!name) return "模型";
  return name
    .split(/[-_]/)
    .filter(Boolean)
    .map((part) =>
      part.length <= 4 && /^[a-z]+$/.test(part)
        ? part.toUpperCase()
        : part.charAt(0).toUpperCase() + part.slice(1),
    )
    .join("-");
}

// 界面四档：自适应 / Low / High / Max；自适应按步骤在 high/low 间切换
export const EFFORT_LEVELS: Array<{ value: ReasoningEffortSetting; label: string }> = [
  { value: "adaptive", label: "自适应" },
  { value: "low", label: "Low" },
  { value: "medium", label: "High" },
  { value: "high", label: "Max" },
];

/** 上下文预算预设：到达 70% 触发自动摘要 */
export const CONTEXT_PRESETS = [128_000, 200_000, 400_000, 600_000, 1_000_000];
/** 模型多时先渲染一部分，剩下的靠搜索缩小范围 */
export const MODEL_RENDER_LIMIT = 80;

export function formatChars(value: number): string {
  const chars = Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
  if (chars >= 1_000_000)
    return (chars / 1_000_000).toFixed(chars % 1_000_000 === 0 ? 0 : 1) + "M";
  if (chars >= 1_000) return Math.round(chars / 1_000) + "K";
  return String(chars);
}


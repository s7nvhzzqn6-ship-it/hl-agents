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

// 界面四档：自适应 / Low / High / Max；自适应按整轮任务难度在 high/low 间选择
export const EFFORT_LEVELS: Array<{
  value: ReasoningEffortSetting;
  label: string;
  description: string;
}> = [
  {
    value: "adaptive",
    label: "自适应",
    description: "按整轮任务自动选择强度：简单问题快速回复，复杂任务更深入思考。",
  },
  {
    value: "low",
    label: "Low",
    description: "响应最快，适合闲聊、简单问答与轻量改写。",
  },
  {
    value: "medium",
    label: "High",
    description: "兼顾速度与推理，适合日常编码和多步骤任务。",
  },
  {
    value: "high",
    label: "Max",
    description: "最大推理强度，适合复杂排障、架构设计与方案权衡。",
  },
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


import type { Tool } from "@hl/agent-core";
import { redactSecrets } from "@hl/harness";
import type { ConversationState } from "../../manager.ts";
import type { ContextPlan } from "../../context-plan.ts";
import { hasInstructionOverride } from "../../learning-guard.ts";

interface Ctx {
  states: Map<string, ConversationState>;
}

const MAX_LIST = 8;
const MAX_ITEM_CHARS = 160;

function asStringList(value: unknown, max: number): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    .slice(0, max)
    .map((item) => item.trim().slice(0, MAX_ITEM_CHARS));
}

/**
 * 上下文自管理工具：模型在正常回复的工具批次里顺带调用，把“怎么压缩、下轮带什么”
 * 写进 state.contextPlan；不立刻改消息，避免在当前 Turn 中间破坏 runtime 消息序列。
 * 下一轮 turn-start 消费该计划，搭已有工具往返的便车，不额外请求模型。
 */
export const contextTools = {
  buildContextTool(this: Ctx, botId: string): Tool {
    return {
      name: "context_manage",
      description:
        "在本轮工作结束后顺带记录下一轮需要的上下文与压缩要点，通常与其他工具在同一条消息里一起调用。" +
        "focus 写当前焦点；need 写下轮要用到的事实 key 或历史主题；keep 写压缩时必须原样保留的要点；" +
        "compact 表示建议压缩当前历史。只在上下文确实变长或任务换阶段时调用，简单任务不必调用。",
      risk: "read",
      idempotent: true,
      inputSchema: {
        type: "object",
        properties: {
          focus: { type: "string", description: "当前工作焦点，一句话" },
          need: {
            type: "array",
            items: { type: "string" },
            description: "下一轮需要的事实 key 或历史检索主题",
          },
          keep: {
            type: "array",
            items: { type: "string" },
            description: "压缩时必须保留的要点",
          },
          compact: { type: "boolean", description: "是否建议压缩当前历史" },
        },
        additionalProperties: false,
      },
      run: async (raw) => {
        const input = (raw ?? {}) as Record<string, unknown>;
        const focus = typeof input.focus === "string" ? input.focus.trim().slice(0, 400) : "";
        const need = asStringList(input.need, MAX_LIST);
        const keep = asStringList(input.keep, MAX_LIST);
        const compact = input.compact === true;
        // 这些字段会进下一轮动态块与长期摘要，必须与外环同口径脱敏并拦截覆盖指令。
        const clean = (items: string[]): string[] => items.map((item) => redactSecrets(item));
        const safeFocus = redactSecrets(focus);
        const safeNeed = clean(need);
        const safeKeep = clean(keep);
        if (hasInstructionOverride([safeFocus, ...safeNeed, ...safeKeep].join("\n"))) {
          return {
            ok: false,
            content: "上下文决策包含不合法内容",
            error: {
              code: "INVALID_CONTEXT_PLAN",
              message: "上下文决策包含不合法内容",
              retryable: false,
            },
          };
        }
        const state = this.states.get(botId);
        if (!state) {
          return {
            ok: false,
            content: "会话状态不可用",
            error: { code: "NO_STATE", message: "会话状态不可用", retryable: false },
          };
        }
        if (!safeFocus && safeNeed.length === 0 && safeKeep.length === 0 && !compact) {
          return {
            ok: false,
            content: "没有需要记录的上下文决策",
            error: { code: "EMPTY_PLAN", message: "没有需要记录的上下文决策", retryable: false },
          };
        }
        state.contextPlan = { focus: safeFocus, keep: safeKeep, need: safeNeed, compact };
        return { ok: true, content: "已记录上下文决策，下一轮生效" };
      },
    };
  },
};

export type ContextTools = {
  [K in keyof typeof contextTools]: (...args: Parameters<(typeof contextTools)[K]>) => ReturnType<(typeof contextTools)[K]>;
};

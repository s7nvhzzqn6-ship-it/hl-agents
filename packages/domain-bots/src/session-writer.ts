import { mergeUsage } from "@hl/ai";
import type { Message, Provider, ReasoningEffort, Usage } from "@hl/ai";
import { normalizeSessionState } from "./session-state.ts";
import type { SessionState } from "./state-types.ts";
import { formatForSummary } from "./compact.ts";
import { parseJsonObject } from "@hl/domain-intelligence";

/** 工作窗口预算的检查点比例；压缩前先把当前事务写进会话状态 */
export const CHECKPOINT_RATIOS = [0.2, 0.45, 0.7];

/**
 * 在线 Writer：只更新会话状态，不做长期事实提升。
 * 输入是上一次状态 + 上次检查点之后的新消息；输出完整的新状态。
 */
export async function updateSessionState(
  provider: Provider,
  model: string,
  previous: SessionState | null,
  messages: readonly Message[],
  signal?: AbortSignal,
  reasoningEffort?: ReasoningEffort,
  /** Writer 模型调用的 usage 回调（含调用时间），供宿主记账 */
  onUsage?: (usage: Usage, at: number) => void,
): Promise<SessionState> {
  const transcript = formatForSummary(messages);
  if (!transcript.trim()) {
    return previous ?? normalizeSessionState({})!;
  }

  const prompt = [
    "Previous state:",
    previous ? JSON.stringify(previous, null, 2) : "(empty)",
    "",
    "New transcript:",
    transcript,
    "",
    "Return the complete updated state as JSON only.",
  ].join("\n");

  let text = "";
  let usage: Usage | undefined;
  const callAt = Date.now();
  for await (const event of provider.complete({
    model,
    messages: [
      {
        role: "system",
        content: [
          'You maintain the structured session state of an ongoing personal-assistant conversation ("structured session state").',
          "Return JSON only, without markdown fences, with exactly these fields:",
          '{"currentTopic":string,"openCommitments":[{"text":string,"due"?:string}],"constraints":string[],"decisions":string[],"pendingQuestions":string[],"corrections":[{"key"?:string,"oldText":string,"newText":string}],"nextAction":string}',
          "Rules:",
          "- Update the previous state with the new transcript; keep the user's wording for commitments and corrections.",
          "- Only record explicit user corrections in corrections, and include the fact key when it is obvious.",
          "- Do not invent facts. Remove finished commitments and answered questions.",
          "- Keep at most 20 items per list and write in the language the user mostly uses.",
        ].join("\n"),
      },
      { role: "user", content: prompt },
    ],
    tools: [],
    maxTokens: 2_400,
    ...(reasoningEffort ? { reasoningEffort } : {}),
    signal,
  })) {
    if (event.type === "text") text += event.delta;
    if (event.type === "usage") usage = mergeUsage(usage, event.usage);
  }
  if (usage) onUsage?.(usage, callAt);

  const parsed = parseJsonObject(text);
  const next = normalizeSessionState(parsed);
  if (!next) throw new Error("session writer returned invalid state");
  next.updatedAt = new Date().toISOString();
  return next;
}

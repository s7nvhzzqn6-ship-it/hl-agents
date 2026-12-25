import { mergeUsage } from "@hl/ai";
import type { Provider, Usage } from "@hl/ai";
import { isValidFactKey, type FactRecord, type Volatility } from "./facts.ts";
import { parseJsonObject } from "@hl/domain-intelligence";

export interface FactProposal {
  key: string;
  body: string;
  volatility: Volatility;
}

/** 只有用户明确要求记住时才进入提取，避免把一次闲聊当成长期事实 */
const REMEMBER_CUE =
  /(记住|记一下|记下来|记录下来|别忘了|帮我记着|remember that|please remember|remember this)/i;

export function hasRememberCue(text: string): boolean {
  return REMEMBER_CUE.test(text);
}

/**
 * 把用户明确要求记住的内容提取成 FactProposal。
 * 只读用户原话与现有生效事实，不把助手自述或推测写进长期库。
 */
export async function extractFactProposals(
  provider: Provider,
  model: string,
  input: { userText: string; activeFacts: readonly FactRecord[] },
  signal?: AbortSignal,
  /** 事实提取模型调用的 usage 回调（含调用时间），供宿主记账 */
  onUsage?: (usage: Usage, at: number) => void,
): Promise<FactProposal[]> {
  const known = input.activeFacts
    .slice(0, 40)
    .map((fact) => "- " + fact.key + " = " + fact.body)
    .join("\n");

  let text = "";
  let usage: Usage | undefined;
  const callAt = Date.now();
  for await (const event of provider.complete({
    model,
    messages: [
      {
        role: "system",
        content: [
          'You extract durable fact proposals from a user message in a personal-assistant conversation ("fact proposals").',
          "Return JSON only, without markdown fences:",
          '{"facts":[{"key":string,"body":string,"volatility":"persistent"|"evolving"}]}',
          "Rules:",
          "- Only extract facts the user explicitly asked to remember. Never infer from the assistant's text.",
          "- Durable facts include the user's profile, relationships, ongoing projects, and tool preferences, as well as identifiers the user asks to remember (project code, account alias, preference).",
          "- Return at least one fact for every explicit remember request, unless the content is purely a one-off event, todo, or meeting time.",
          "- Do not record one-off events, todos, meeting times, or transient states.",
          '- Example: 记住：我的项目代号是 ORION-7 -> {"key":"project.code","body":"ORION-7","volatility":"persistent"}',
          "- key: 2-4 lowercase dot-separated segments, first segment is user / contact / project / tool. Examples: user.job, user.preferred_language, contact.sister.relation.",
          "- Reuse the key of an existing fact when the user corrects it.",
          "- volatility: persistent for identity, relationships, language, timezone; evolving for job, city, status, changeable preferences.",
          "- body: concise, keep the user's wording. At most 5 facts; return an empty array when nothing qualifies.",
        ].join("\n"),
      },
      {
        role: "user",
        content: [
          "Existing active facts:",
          known || "(none)",
          "",
          "User message:",
          input.userText,
        ].join("\n"),
      },
    ],
    tools: [],
    maxTokens: 800,
    signal,
  })) {
    if (event.type === "text") text += event.delta;
    if (event.type === "usage") usage = mergeUsage(usage, event.usage);
  }
  if (usage) onUsage?.(usage, callAt);

  const parsed = parseJsonObject(text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
  const rawFacts = (parsed as { facts?: unknown }).facts;
  if (!Array.isArray(rawFacts)) return [];

  const proposals = new Map<string, FactProposal>();
  for (const entry of rawFacts) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const value = entry as Record<string, unknown>;
    const key = typeof value.key === "string" ? value.key.trim() : "";
    const body = typeof value.body === "string" ? value.body.trim().slice(0, 800) : "";
    if (!isValidFactKey(key) || !body) continue;
    const volatility: Volatility = value.volatility === "evolving" ? "evolving" : "persistent";
    proposals.set(key, { key, body, volatility });
    if (proposals.size >= 5) break;
  }
  return [...proposals.values()];
}

import { redactSecrets } from "@hl/harness";
import { hasInstructionOverride, normalizeRuleText } from "@hl/domain-intelligence";
import type { LearningStore, LearningStats } from "@hl/domain-intelligence";
import type { KnowledgeDocView } from "@hl/contracts";
import type { KnowledgeStore } from "./knowledge.ts";

const MAX_SHARES_PER_RUN = 6;
const MIN_SUCCESSES = 2;
const MAX_SHARED_BODY = 8_000;
const MIN_SHARED_BODY = 80;

export interface CrossBotShareInput {
  sourceBotId: string;
  targetBotIds: readonly string[];
  knowledge: KnowledgeStore;
  learning: Pick<LearningStore, "readStats">;
  /** 来源 Bot 工作区路径：分享前替换为 <workspace>，避免把本机路径带给其他 Bot */
  sourceWorkspace?: string;
  logger?: (event: Record<string, unknown>) => void;
}

export interface CrossBotShareResult {
  shared: Array<{ fromBotId: string; toBotId: string; docId: string; title: string }>;
}

function shareableBody(doc: KnowledgeDocView, sourceWorkspace?: string): string {
  // 去掉复盘证据段（含 turn id / 工具调用 id），只保留可复用正文；再做密钥脱敏。
  let body = doc.body.replace(/\r\n/g, "\n");
  const evidence = body.indexOf("\n## 证据");
  if (evidence >= 0) body = body.slice(0, evidence);
  body = redactSecrets(body.trim());
  if (sourceWorkspace && sourceWorkspace.length >= 3) {
    body = body.split(sourceWorkspace).join("<workspace>");
  }
  return body.trim();
}

function shareableTags(doc: KnowledgeDocView): string[] {
  const tags = doc.tags.filter((tag) => /^[a-z0-9_.:-]{1,32}$/i.test(tag));
  return [...new Set([...tags.slice(0, 12), "shared"])];
}

/**
 * 跨 Bot 通用经验自动共享：
 * 只把来源 Bot 中「自动沉淀、已转 active、high confidence、未被用户修改、至少成功召回 2 次且无失败」
 * 的 pitfall/runbook，去证据段、脱敏、替换本机工作区路径后，复制为目标 Bot 的 draft（带 shared 标签）。
 * 目标 Bot 仍需经过自己的召回/成功验证才会转正，不会直接注入为高置信规则。
 * 同一标题已存在（含用户手写文档）不覆盖；带 shared 标签的文档不再二次扩散，避免循环共享。
 */
export async function shareVerifiedKnowledge(
  input: CrossBotShareInput,
): Promise<CrossBotShareResult> {
  const result: CrossBotShareResult = { shared: [] };
  if (input.targetBotIds.length === 0) return result;
  const [sourceView, stats] = await Promise.all([
    input.knowledge.view(input.sourceBotId).catch(() => null),
    input.learning
      .readStats(input.sourceBotId)
      .catch((): LearningStats => ({ version: 1, docs: {} })),
  ]);
  if (!sourceView) return result;

  const candidates = sourceView.docs
    .filter(
      (doc) =>
        doc.status === "active" &&
        (doc.type === "pitfall" || doc.type === "runbook") &&
        doc.tags.includes("auto") &&
        !doc.tags.includes("shared") &&
        doc.confidence === "high" &&
        !doc.userEdited &&
        !doc.lockedByUser,
    )
    .map((doc) => ({
      doc,
      stat: stats.docs[doc.id],
    }))
    .filter(
      (entry) =>
        Boolean(entry.stat) &&
        (entry.stat?.successes ?? 0) >= MIN_SUCCESSES &&
        (entry.stat?.failures ?? 1) === 0,
    )
    .sort((a, b) => (b.stat?.successes ?? 0) - (a.stat?.successes ?? 0));

  if (candidates.length === 0) return result;

  for (const targetBotId of input.targetBotIds) {
    if (targetBotId === input.sourceBotId) continue;
    const targetView = await input.knowledge.view(targetBotId).catch(() => null);
    if (!targetView) continue;
    const seenTitles = new Set(
      targetView.docs.map((doc) => normalizeRuleText(doc.title)),
    );
    for (const { doc } of candidates) {
      if (result.shared.length >= MAX_SHARES_PER_RUN) return result;
      const normalizedTitle = normalizeRuleText(doc.title);
      if (!normalizedTitle || seenTitles.has(normalizedTitle)) continue;
      const body = shareableBody(doc, input.sourceWorkspace);
      if (
        body.length < MIN_SHARED_BODY ||
        body.length > MAX_SHARED_BODY ||
        hasInstructionOverride(body)
      ) {
        continue;
      }
      try {
        const written = await input.knowledge.write(targetBotId, {
          title: doc.title,
          type: doc.type,
          tags: shareableTags(doc),
          body,
          mode: "create",
          actor: "bot",
          status: "draft",
          confidence: "high",
        });
        seenTitles.add(normalizedTitle);
        result.shared.push({
          fromBotId: input.sourceBotId,
          toBotId: targetBotId,
          docId: written.id,
          title: doc.title,
        });
        input.logger?.({
          event: "web.learning.cross_bot_shared",
          fromBotId: input.sourceBotId,
          toBotId: targetBotId,
          docId: written.id,
          title: doc.title,
        });
      } catch (error) {
        input.logger?.({
          event: "web.learning.cross_bot_share_skipped",
          fromBotId: input.sourceBotId,
          toBotId: targetBotId,
          docId: doc.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
  return result;
}

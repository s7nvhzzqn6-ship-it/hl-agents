import type { MemoryScope } from "@hl/contracts";
import type { FactRecord } from "@hl/domain-memory";
import type { EpisodeRecord } from "@hl/domain-memory";

/** 键是否落在 scope 允许的命名空间内：精确匹配或按点分层级匹配 */
export function keyInScope(key: string, scopes: readonly string[]): boolean {
  return scopes.some((scope) => key === scope || key.startsWith(scope + "."));
}

/** 同键共享事实覆盖私有事实，避免旧私有值压过已审核值 */
export function mergeSharedFacts(
  privateFacts: readonly FactRecord[],
  sharedFacts: readonly FactRecord[],
): FactRecord[] {
  const byKey = new Map<string, FactRecord>();
  for (const fact of privateFacts) {
    if (fact.status === "active") byKey.set(fact.key, fact);
  }
  for (const fact of sharedFacts) {
    if (fact.status === "active") byKey.set(fact.key, fact);
  }
  return [...byKey.values()];
}

/** 只返回 memoryScope.readKeys 内的生效事实；没有 scope 时返回全部 */
export function filterFactsByScope(
  facts: readonly FactRecord[],
  scope: MemoryScope | undefined,
): FactRecord[] {
  if (!scope) return [...facts];
  return facts.filter(
    (fact) => fact.status === "active" && keyInScope(fact.key, scope.readKeys),
  );
}

/**
 * 情景事件按 relatedKeys 过滤；没有关联键的事件在受控 scope 下不可见。
 * 这比“猜内容属于哪个领域”更保守。
 */
export function filterEpisodesByScope(
  episodes: readonly EpisodeRecord[],
  scope: MemoryScope | undefined,
): EpisodeRecord[] {
  if (!scope) return [...episodes];
  return episodes.filter((episode) =>
    (episode.relatedKeys ?? []).some((key) => keyInScope(key, scope.readKeys)),
  );
}

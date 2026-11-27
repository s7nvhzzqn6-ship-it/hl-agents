import type { MemoryScope } from "@hl/protocol";
import type { FactRecord } from "./facts.ts";
import type { EpisodeRecord } from "./episodes.ts";

/** 键是否落在 scope 允许的命名空间内：精确匹配或按点分层级匹配 */
export function keyInScope(key: string, scopes: readonly string[]): boolean {
  return scopes.some((scope) => key === scope || key.startsWith(scope + "."));
}

/** 专助手只看到 memoryScope.readKeys 内的生效事实；主助手没有 scope 时看全部 */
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

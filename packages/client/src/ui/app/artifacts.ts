import type { ConversationSnapshot, TurnFileView, TurnView } from "@hl/protocol";

/** 产物引用：在 TurnFileView 上补上所属 Bot / Turn，供浮窗打开预览与下载 */
export interface ArtifactRef extends TurnFileView {
  botId: string;
  turnId?: string;
  startedAt?: number;
}

export function artifactKey(file: ArtifactRef): string {
  return file.botId + "\u0000" + file.path;
}

/**
 * 产物 URL 里带的是真正持有该文件的 Bot（@ 委托时和当前对话的 botId 不同）。
 * 预览必须按这个 Bot 找工作区，否则会去主对话的工作区取文件而 404。
 */
export function botIdFromArtifactUrl(
  file: Pick<TurnFileView, "url">,
  fallback: string,
): string {
  const match = /^\/api\/bots\/([^/]+)\/workspace\//.exec(file.url ?? "");
  if (!match) return fallback;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

/** 从会话快照与已加载的历史聚合产物；同一 Bot 的同一路径只保留一次，按时间倒序 */
export function collectArtifacts(
  snapshot: ConversationSnapshot | null,
  active: TurnView | null,
  olderTurns: TurnView[] = [],
): ArtifactRef[] {
  const turns = snapshot?.turns ?? [];
  const recent = active && !turns.some((turn) => turn.id === active.id) ? [...turns, active] : turns;
  const seenTurns = new Set(recent.map((turn) => turn.id));
  const all = [...recent, ...olderTurns.filter((turn) => !seenTurns.has(turn.id))];
  const files: ArtifactRef[] = [];
  for (const turn of all) {
    for (const file of turn.files ?? []) {
      files.push({
        ...file,
        botId: botIdFromArtifactUrl(file, turn.botId),
        turnId: turn.id,
        startedAt: turn.startedAt,
      });
    }
  }
  files.sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
  const seen = new Set<string>();
  return files.filter((file) => {
    const key = artifactKey(file);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

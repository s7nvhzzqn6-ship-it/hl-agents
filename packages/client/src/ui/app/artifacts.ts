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

/** 从会话快照聚合出全部产物；同一 Bot 的同一路径只保留一次，按时间倒序 */
export function collectArtifacts(
  snapshot: ConversationSnapshot | null,
  active: TurnView | null,
): ArtifactRef[] {
  const turns = snapshot?.turns ?? [];
  const all = active && !turns.some((turn) => turn.id === active.id) ? [...turns, active] : turns;
  const files: ArtifactRef[] = [];
  for (const turn of all) {
    for (const file of turn.files ?? []) {
      files.push({
        ...file,
        botId: turn.botId,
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

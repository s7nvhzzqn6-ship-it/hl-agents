import { api } from "../../core/index.ts";
import { readViewCache, writeViewCache } from "./view-cache.ts";

/**
 * 登录后（以及切换 Bot 后）的空闲预热：把常用面板的数据提前写进视图缓存。
 * 页面挂载时先用缓存出内容，再在后台拉一次最新。
 * 只做读取、失败静默；保管库不缓存任何数据。
 */
export function prefetchData(botId: string): () => void {
  let cancelled = false;
  let timer = 0;
  const jobs: Array<() => Promise<void>> = [
    async () => {
      if (readViewCache("skills")) return;
      writeViewCache("skills", await api.skills());
    },
    async () => {
      if (readViewCache("connectors")) return;
      writeViewCache("connectors", await api.connectors());
    },
    async () => {
      if (readViewCache("mcp")) return;
      const result = await api.mcpList();
      writeViewCache("mcp", result.servers);
    },
    async () => {
      if (readViewCache("scheduled:" + botId)) return;
      writeViewCache("scheduled:" + botId, await api.scheduledTasks(botId));
    },
    async () => {
      if (readViewCache("workflows:" + botId)) return;
      writeViewCache("workflows:" + botId, await api.workflows(botId));
    },
    async () => {
      if (readViewCache("knowledge:" + botId)) return;
      writeViewCache("knowledge:" + botId, await api.knowledge(botId));
    },
    async () => {
      if (readViewCache("memory:" + botId)) return;
      const [factsView, episodesView, memoryContent, commitsView] = await Promise.all([
        api.botMemoryFacts(botId),
        api.botMemoryEpisodes(botId, 50),
        api.botMemoryContent(botId),
        api.botMemoryCommits(botId),
      ]);
      writeViewCache("memory:" + botId, {
        facts: factsView.facts,
        pendingCount: factsView.pendingCount,
        episodes: episodesView.episodes,
        content: memoryContent.content,
        commits: commitsView.commits,
      });
    },
  ];
  const next = (): void => {
    if (cancelled) return;
    const job = jobs.shift();
    if (!job) return;
    void job()
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) timer = window.setTimeout(next, 60);
      });
  };
  timer = window.setTimeout(next, 1500);
  return () => {
    cancelled = true;
    window.clearTimeout(timer);
  };
}

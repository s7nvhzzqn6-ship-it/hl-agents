import type { QueryClient } from "@tanstack/react-query";

export function invalidateMemory(queryClient: QueryClient, botId: string | null) {
  if (!botId) return;
  for (const key of [
    ["memory-content", botId],
    ["memory-facts", botId],
    ["memory-episodes", botId],
    ["memory-timeline", botId],
    ["memory-history", botId],
    ["memory-categories", botId],
    ["memory-tidy", botId],
    ["library-count", "memory", botId],
  ] as const) {
    void queryClient.invalidateQueries({ queryKey: key });
  }
}

import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { api } from "../../core/index.ts";

export interface RelatedTurn {
  id: string;
  user: string;
  reply: string;
  at: number;
}

/** 今天页相关的所有查询统一失效，确保侧栏徽标、事项与提案同步。 */
export function invalidateToday(client: QueryClient): Promise<unknown> {
  return Promise.all([
    client.invalidateQueries({ queryKey: ["today"] }),
    client.invalidateQueries({ queryKey: ["action-gate"] }),
    client.invalidateQueries({ queryKey: ["action-requests"] }),
    client.invalidateQueries({ queryKey: ["bot-proposals"] }),
    client.invalidateQueries({ queryKey: ["matters"] }),
    client.invalidateQueries({ queryKey: ["inbox"] }),
  ]);
}

export function useTodayQueries() {
  const queryClient = useQueryClient();
  const today = useQuery({
    queryKey: ["today"],
    queryFn: () => api.today(),
  });
  const gate = useQuery({
    queryKey: ["action-gate"],
    queryFn: () => api.actionGateStatus(),
    retry: false,
  });
  const actionRequests = useQuery({
    queryKey: ["action-requests"],
    queryFn: () => api.actionRequests(),
    retry: false,
  });
  const botProposals = useQuery({
    queryKey: ["bot-proposals"],
    queryFn: () => api.botProposals(),
    retry: false,
  });
  const matters = useQuery({
    queryKey: ["matters", "today"],
    queryFn: () => api.matters({ includeClosed: true, limit: 100 }),
    retry: false,
  });
  const bots = useQuery({
    queryKey: ["bots"],
    queryFn: () => api.bots(),
    staleTime: 10_000,
    retry: false,
  });

  const refresh = async () => {
    await invalidateToday(queryClient);
  };

  return { today, gate, actionRequests, botProposals, matters, bots, queryClient, refresh };
}

export function useMatterDetail(matterId: string | null) {
  const detail = useQuery({
    queryKey: ["matter", matterId],
    queryFn: () => api.matter(matterId as string),
    enabled: Boolean(matterId),
  });
  const matter = detail.data?.matter;
  const targetBotId =
    matter?.assignee.kind === "bot" ? matter.assignee.botId : matter?.ownerBotId;

  const turns = useQuery({
    queryKey: ["matter-turns", matterId, targetBotId],
    enabled: Boolean(matterId && matter && targetBotId),
    queryFn: async (): Promise<RelatedTurn[]> => {
      if (!matterId || !targetBotId || !matter) return [];
      const snapshot = await api.conversation(targetBotId, 50).catch(() => null);
      if (!snapshot) return [];
      const linked = new Set(matter.links.turns);
      return (snapshot.turns ?? [])
        .filter((turn) => turn.matterId === matterId || linked.has(turn.id))
        .slice(-8)
        .map((turn) => ({
          id: turn.id,
          user: (turn.displayInput ?? turn.user?.content ?? "").replace(/\s+/g, " ").trim().slice(0, 180),
          reply: (turn.assistant?.content ?? "").replace(/\s+/g, " ").trim().slice(0, 360),
          at: turn.startedAt,
        }));
    },
  });

  return {
    detail,
    matter: matter ?? null,
    events: detail.data?.events ?? [],
    relatedTurns: turns.data ?? [],
  };
}

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../../../core/index.ts";
import { toast } from "../../../ui/overlays/index.ts";
import { errorMessage } from "../shared.tsx";

export function useAgentProposals() {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: ["bot-proposals"],
    queryFn: () => api.botProposals(),
    staleTime: 10_000,
  });

  const decideMutation = useMutation({
    mutationFn: async ({ id, accept }: { id: string; accept: boolean }): Promise<{ botName?: string }> => {
      if (!accept) {
        await api.declineBotProposal(id);
        return {};
      }
      const result = await api.acceptBotProposal(id);
      return { botName: result.bot.name };
    },
    onSuccess: (result, variables) => {
      void queryClient.invalidateQueries({ queryKey: ["bot-proposals"] });
      if (variables.accept) {
        void queryClient.invalidateQueries({ queryKey: ["bots"] });
        void queryClient.invalidateQueries({ queryKey: ["archived-bots"] });
        void queryClient.invalidateQueries({ queryKey: ["meta"] });
        toast.success(result.botName ? `已创建助理 ${result.botName}` : "已创建助理");
      } else {
        toast.success("已忽略创建建议");
      }
    },
    onError: (error) => {
      toast.error(`处理失败：${errorMessage(error)}`);
    },
  });

  const proposals = (query.data?.proposals ?? []).filter((proposal) => proposal.status === "pending");

  return {
    proposals,
    isLoading: query.isLoading,
    isError: query.isError,
    error: query.error,
    retry: () => void query.refetch(),
    decide: (id: string, accept: boolean) => decideMutation.mutate({ id, accept }),
    decidingId: decideMutation.isPending ? (decideMutation.variables?.id ?? null) : null,
  };
}

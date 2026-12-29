import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../../../core/index.ts";
import { toast } from "../../../ui/overlays/index.ts";
import { errorMessage } from "../shared.tsx";

export function useBotDeploymentQuery(botId: string) {
  return useQuery({
    queryKey: ["bot-deployment", botId],
    queryFn: () => api.botDeployment(botId),
    enabled: Boolean(botId),
  });
}

export function useNodesQuery() {
  return useQuery({
    queryKey: ["nodes"],
    queryFn: () => api.nodes(),
    staleTime: 10_000,
  });
}

export function useMeQuery() {
  return useQuery({
    queryKey: ["me"],
    queryFn: () => api.me(),
    staleTime: 30_000,
  });
}

export function useBindDeployment(botId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { instanceId: string; workspace: string }) =>
      api.bindBotDeployment(botId, input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["bot-deployment", botId] });
      void queryClient.invalidateQueries({ queryKey: ["bot", botId] });
      void queryClient.invalidateQueries({ queryKey: ["bots"] });
      void queryClient.invalidateQueries({ queryKey: ["archived-bots"] });
      toast.success("已绑定远端部署");
    },
    onError: (error) => {
      toast.error(`绑定远端失败：${errorMessage(error)}`);
    },
  });
}

export function useUndeployBot(botId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => api.undeployBot(botId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["bot-deployment", botId] });
      void queryClient.invalidateQueries({ queryKey: ["bot", botId] });
      void queryClient.invalidateQueries({ queryKey: ["bots"] });
      void queryClient.invalidateQueries({ queryKey: ["archived-bots"] });
      toast.success("已撤回远端部署");
    },
    onError: (error) => {
      toast.error(`撤回失败：${errorMessage(error)}`);
    },
  });
}

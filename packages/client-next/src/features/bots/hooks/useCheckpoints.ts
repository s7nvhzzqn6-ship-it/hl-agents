import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../../../core/index.ts";
import { toast } from "../../../ui/overlays/index.ts";
import { errorMessage } from "../shared.tsx";

export function useCheckpointsQuery(botId: string) {
  return useQuery({
    queryKey: ["bot-checkpoints", botId],
    queryFn: () => api.listCheckpoints(botId),
    enabled: Boolean(botId),
  });
}

export function useCreateCheckpoint(botId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { turnIndex: number; source?: "manual" | "turn" }) =>
      api.createCheckpoint(botId, input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["bot-checkpoints", botId] });
      toast.success("检查点已创建");
    },
    onError: (error) => {
      toast.error(`创建检查点失败：${errorMessage(error)}`);
    },
  });
}

export function useRestoreCheckpoint(botId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.restoreCheckpoint(botId, id),
    onSuccess: (result) => {
      void queryClient.invalidateQueries({ queryKey: ["bot-checkpoints", botId] });
      void queryClient.invalidateQueries({ queryKey: ["bot", botId] });
      void queryClient.invalidateQueries({ queryKey: ["bot-settings", botId] });
      void queryClient.invalidateQueries({ queryKey: ["bots"] });
      const skipped = result.skippedFiles > 0 ? `，跳过 ${result.skippedFiles} 个文件` : "";
      toast.success(`已恢复到第 ${result.turnIndex} 轮（恢复 ${result.restoredFiles} 个文件${skipped}）`);
    },
    onError: (error) => {
      toast.error(`恢复检查点失败：${errorMessage(error)}`);
    },
  });
}

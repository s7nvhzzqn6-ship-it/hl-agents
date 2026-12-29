import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../../../core/index.ts";
import { toast } from "../../../ui/overlays/index.ts";
import { errorMessage } from "../shared.tsx";

export function useBotTemplatesQuery() {
  return useQuery({
    queryKey: ["bot-templates"],
    queryFn: () => api.botTemplates(),
    staleTime: 10_000,
  });
}

export function useSaveBotTemplate(botId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { name: string; description?: string }) => api.saveBotTemplate(botId, input),
    onSuccess: (result) => {
      void queryClient.invalidateQueries({ queryKey: ["bot-templates"] });
      toast.success(`已保存模板「${result.template.name}」`);
    },
    onError: (error) => {
      toast.error(`保存模板失败：${errorMessage(error)}`);
    },
  });
}

export function useDeleteBotTemplate() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.deleteBotTemplate(id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["bot-templates"] });
      toast.success("模板已删除");
    },
    onError: (error) => {
      toast.error(`删除模板失败：${errorMessage(error)}`);
    },
  });
}

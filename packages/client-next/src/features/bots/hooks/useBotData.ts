import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { BotCapabilityPack, BotDetail, BotSettingsView } from "@hl/contracts";
import { api } from "../../../core/index.ts";
import { toast } from "../../../ui/overlays/index.ts";
import { errorMessage } from "../shared.tsx";

/** API 传输层类型尚未声明 capability，但设置接口支持该字段；在本地扩展类型，不修改共享文件。 */
export type UpdateBotSettingsInput = Parameters<typeof api.updateBotSettings>[1] & {
  capability?: BotCapabilityPack;
};

export function useBotQuery(botId: string) {
  return useQuery<BotDetail>({
    queryKey: ["bot", botId],
    queryFn: () => api.bot(botId),
    enabled: Boolean(botId),
  });
}

export function useBotSettingsQuery(botId: string) {
  return useQuery<BotSettingsView>({
    queryKey: ["bot-settings", botId],
    queryFn: () => api.botSettings(botId),
    enabled: Boolean(botId),
  });
}

export function useRemoteConnectionsQuery() {
  return useQuery({
    queryKey: ["remote-connections"],
    queryFn: () => api.remoteConnections(),
    staleTime: 30_000,
  });
}

/**
 * 统一 PATCH Bot 设置：成功后写回缓存并刷新 Bot 列表与详情，失败弹出 toast。
 * 返回 null 表示失败，方便调用方决定是否清空草稿。
 */
export function useBotSettingsPatch(botId: string) {
  const queryClient = useQueryClient();
  const mutation = useMutation({
    mutationFn: (input: UpdateBotSettingsInput) => api.updateBotSettings(botId, input),
    onSuccess: (updated) => {
      queryClient.setQueryData(["bot-settings", botId], updated);
      void queryClient.invalidateQueries({ queryKey: ["bot", botId] });
      void queryClient.invalidateQueries({ queryKey: ["bots"] });
      void queryClient.invalidateQueries({ queryKey: ["archived-bots"] });
    },
  });

  const patch = async (
    input: UpdateBotSettingsInput,
    successMessage = "配置已保存",
    errorPrefix = "保存失败",
  ): Promise<BotSettingsView | null> => {
    try {
      const updated = await mutation.mutateAsync(input);
      if (successMessage) toast.success(successMessage);
      return updated;
    } catch (error) {
      toast.error(`${errorPrefix}：${errorMessage(error)}`);
      return null;
    }
  };

  return { patch, isPending: mutation.isPending, error: mutation.error };
}

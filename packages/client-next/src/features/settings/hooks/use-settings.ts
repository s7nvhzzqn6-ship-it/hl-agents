import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { SettingsView } from "@hl/contracts";
import { api } from "../../../core/index.ts";
import { toast } from "../../../ui/overlays/index.ts";
import { errorMessage } from "../schema.ts";
import type { SavePatch, SettingsUpdateInput } from "../shared.tsx";

export const SETTINGS_KEY = ["settings"] as const;
export const META_KEY = ["meta"] as const;

export function useSettingsData() {
  const queryClient = useQueryClient();

  const settingsQuery = useQuery({
    queryKey: SETTINGS_KEY,
    queryFn: () => api.settings(),
    retry: false,
  });

  const mutation = useMutation({
    mutationFn: (input: SettingsUpdateInput) => api.updateSettings(input),
    onError: (caught) => {
      toast.error(`保存失败：${errorMessage(caught)}`);
    },
  });

  async function savePatch(input: SettingsUpdateInput): Promise<SettingsView> {
    const updated = await mutation.mutateAsync(input);
    queryClient.setQueryData(SETTINGS_KEY, updated);
    void queryClient.invalidateQueries({ queryKey: SETTINGS_KEY });
    void queryClient.invalidateQueries({ queryKey: META_KEY });
    toast.success("设置已保存");
    return updated;
  }

  const save: SavePatch = savePatch;

  return {
    settingsQuery,
    mutation,
    saving: mutation.isPending,
    savePatch: save,
  };
}

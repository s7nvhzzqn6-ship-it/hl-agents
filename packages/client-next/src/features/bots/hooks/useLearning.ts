import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { LearningConfigView, LearningTraceDetailView, LearningView } from "@hl/contracts";
import { api } from "../../../core/index.ts";
import { toast } from "../../../ui/overlays/index.ts";
import { errorMessage } from "../shared.tsx";

export type LearningAction =
  | { kind: "retireRule"; id: string }
  | { kind: "retirePreference"; id: string }
  | { kind: "retryDead"; id: string }
  | { kind: "deleteDead"; id: string }
  | { kind: "rollbackSoul" }
  | { kind: "rollbackSkill"; name: string }
  | { kind: "dismissGap"; id: string }
  | {
      kind: "saveDraft";
      id: string;
      input: { name?: string; description?: string; triggers?: string[]; body?: string };
    }
  | {
      kind: "approveDraft";
      id: string;
      input: { name?: string; description?: string; triggers?: string[]; body?: string };
    }
  | { kind: "dismissDraft"; id: string };

export function useLearningQuery(botId: string) {
  return useQuery<LearningView>({
    queryKey: ["bot-learning", botId],
    queryFn: () => api.learning(botId),
    enabled: Boolean(botId),
  });
}

export function useLearningTraceQuery(botId: string, turnId: string | null) {
  return useQuery<LearningTraceDetailView | null>({
    queryKey: ["bot-learning-trace", botId, turnId],
    queryFn: async () => (await api.learningTrace(botId, turnId!)).trace,
    enabled: Boolean(botId && turnId),
  });
}

export function useLearningConfigMutation(botId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (patch: Partial<LearningConfigView>) => api.updateLearningConfig(botId, patch),
    onSuccess: (config) => {
      queryClient.setQueryData<LearningView>(["bot-learning", botId], (current) =>
        current ? { ...current, config } : current,
      );
      void queryClient.invalidateQueries({ queryKey: ["bot-learning", botId] });
      toast.success("学习配置已保存");
    },
    onError: (error) => {
      toast.error(`保存学习配置失败：${errorMessage(error)}`);
    },
  });
}

export function useLearningActionMutation(botId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (action: LearningAction): Promise<unknown> => {
      switch (action.kind) {
        case "retireRule":
          return api.retireLearningRule(botId, action.id);
        case "retirePreference":
          return api.retireLearningPreference(botId, action.id);
        case "retryDead":
          return api.retryLearningDeadLetter(botId, action.id);
        case "deleteDead":
          return api.deleteLearningDeadLetter(botId, action.id);
        case "rollbackSoul":
          return api.rollbackLearningSoul(botId);
        case "rollbackSkill":
          return api.skillRollback(action.name);
        case "dismissGap":
          return api.dismissLearningCapabilityGap(botId, action.id);
        case "saveDraft":
          return api.updateLearningSkillDraft(botId, action.id, action.input);
        case "approveDraft":
          return api.approveLearningSkillDraft(botId, action.id, action.input);
        case "dismissDraft":
          return api.dismissLearningSkillDraft(botId, action.id);
      }
    },
    onSuccess: (_result, action) => {
      void queryClient.invalidateQueries({ queryKey: ["bot-learning", botId] });
      if (action.kind === "rollbackSoul") {
        void queryClient.invalidateQueries({ queryKey: ["bot-settings", botId] });
        void queryClient.invalidateQueries({ queryKey: ["bot", botId] });
        toast.success("人格受管区块已回滚");
        return;
      }
      if (action.kind === "retireRule") toast.success("规则已淘汰");
      else if (action.kind === "retirePreference") toast.success("偏好已淘汰");
      else if (action.kind === "retryDead") toast.success("已重试死信条目");
      else if (action.kind === "deleteDead") toast.success("已删除死信条目");
      else if (action.kind === "dismissGap") toast.success("已忽略该能力缺口");
      else if (action.kind === "saveDraft") toast.success("已保存技能草稿");
      else if (action.kind === "approveDraft") toast.success("已发布技能草稿");
      else if (action.kind === "dismissDraft") toast.success("已忽略技能草稿");
      else toast.success("技能已回滚");
    },
    onError: (error) => {
      toast.error(`操作失败：${errorMessage(error)}`);
    },
  });
}

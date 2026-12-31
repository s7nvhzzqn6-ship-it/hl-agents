import { useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import type { LearningConfigView, LearningView } from "@hl/contracts";
import {
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  ErrorState,
  Input,
  LoadingState,
  Select,
  Switch,
} from "../../../ui/kit/index.ts";
import { errorMessage } from "../shared.tsx";
import {
  useLearningActionMutation,
  useLearningConfigMutation,
  useLearningQuery,
  useLearningTraceQuery,
} from "../hooks/useLearning.ts";
import {
  LearningAudit,
  LearningCapabilityGaps,
  LearningDeadLetters,
  LearningDiagnosis,
  LearningHelperAssets,
  LearningImprovements,
  LearningSkillDrafts,
  LearningPreferences,
  LearningPromotions,
  LearningRules,
  LearningSkillOutcomes,
  LearningSoul,
  LearningTraces,
} from "./LearningDetails.tsx";

function limitText(value: number): string {
  return value < 0 ? "不限" : value.toLocaleString("zh-CN");
}

const CONFIG_TOGGLES: Array<{
  key: "knowledge" | "rules" | "autoSkills";
  label: string;
  hint: string;
}> = [
  {
    key: "knowledge",
    label: "经验沉淀",
    hint: "复盘失败并召回 pitfall / runbook；关闭后不再积累或召回经验",
  },
  {
    key: "rules",
    label: "行为规则",
    hint: "客观重复失败后才进入试用，验证通过才写入人格",
  },
  {
    key: "autoSkills",
    label: "技能自动升级",
    hint: "成功复用的 runbook 可升级为自建技能并继续改写",
  },
];

export function LearningSection({ botId, models }: { botId: string; models: string[] }) {
  const learningQuery = useLearningQuery(botId);
  const configMutation = useLearningConfigMutation(botId);
  const actionMutation = useLearningActionMutation(botId);
  const [callDraft, setCallDraft] = useState("20");
  const [tokenDraft, setTokenDraft] = useState("100000");
  const [selectedTurnId, setSelectedTurnId] = useState<string | null>(null);
  const traceQuery = useLearningTraceQuery(botId, selectedTurnId);

  const view: LearningView | undefined = learningQuery.data;
  const busy = configMutation.isPending || actionMutation.isPending;

  useEffect(() => {
    if (!view) return;
    setCallDraft(String(view.config.callBudget));
    setTokenDraft(String(view.config.tokenBudget));
  }, [view?.config.callBudget, view?.config.tokenBudget]);

  if (learningQuery.isLoading && !view) return <LoadingState label="正在加载学习状态…" />;
  if (learningQuery.isError && !view) {
    return (
      <ErrorState
        title="加载学习状态失败"
        message={errorMessage(learningQuery.error)}
        onRetry={() => void learningQuery.refetch()}
        className="mx-0 max-w-none"
      />
    );
  }
  if (!view) return <ErrorState title="暂无学习数据" message="未获取到该 Bot 的学习状态。" className="mx-0 max-w-none" />;

  const patchConfig = (partial: Partial<LearningConfigView>) => {
    if (!busy) configMutation.mutate(partial);
  };

  const commitBudget = (kind: "call" | "token") => {
    const draft = kind === "call" ? callDraft : tokenDraft;
    const parsed = Number.parseInt(draft, 10);
    const current = kind === "call" ? view.config.callBudget : view.config.tokenBudget;
    const min = kind === "call" ? 1 : 1_000;
    const setDraft = kind === "call" ? setCallDraft : setTokenDraft;
    if (!Number.isFinite(parsed) || (parsed !== -1 && parsed < min)) {
      setDraft(String(current));
      return;
    }
    if (parsed !== current) patchConfig(kind === "call" ? { callBudget: parsed } : { tokenBudget: parsed });
  };

  const setUnlimited = (kind: "call" | "token") => {
    if (busy) return;
    const current = kind === "call" ? view.config.callBudget : view.config.tokenBudget;
    const setDraft = kind === "call" ? setCallDraft : setTokenDraft;
    setDraft("-1");
    if (current !== -1) patchConfig(kind === "call" ? { callBudget: -1 } : { tokenBudget: -1 });
  };

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader className="flex-wrap gap-y-2">
          <div className="min-w-0 flex-1">
            <CardTitle>自学习（Bot 级）</CardTitle>
            <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
              学习过程不会出现在对话里；这里只用于查看和回滚。
            </p>
          </div>
          <Button
            size="sm"
            variant="secondary"
            icon={<RefreshCw size={13} />}
            loading={learningQuery.isFetching}
            disabled={busy}
            onClick={() => void learningQuery.refetch()}
          >
            刷新
          </Button>
        </CardHeader>
        <CardContent className="space-y-4">
          {learningQuery.isError ? (
            <div className="rounded-lg border border-[var(--danger)]/30 px-3 py-2 text-[12px] text-[var(--danger)]">
              刷新失败：{errorMessage(learningQuery.error)}
            </div>
          ) : null}

          <div className="space-y-2">
            {CONFIG_TOGGLES.map((toggle) => (
              <div
                key={toggle.key}
                className="flex items-start justify-between gap-3 rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-2.5"
              >
                <div className="min-w-0">
                  <div className="text-[12px] font-medium text-[var(--text-1)]">{toggle.label}</div>
                  <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">{toggle.hint}</p>
                </div>
                <Switch
                  checked={view.config[toggle.key]}
                  disabled={busy}
                  aria-label={toggle.label}
                  onCheckedChange={(checked) => patchConfig({ [toggle.key]: checked })}
                />
              </div>
            ))}
          </div>

          <div className="grid gap-3 rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-3 sm:grid-cols-2">
            <div>
              <div className="text-[12px] font-medium text-[var(--text-1)]">每日复盘次数</div>
              <div className="mt-0.5 text-[11.5px] text-[var(--text-3)]">
                今日 {view.budget.count} / {limitText(view.budget.callLimit)}
              </div>
              <div className="mt-2 flex items-center gap-2">
                <Input
                  aria-label="每日复盘次数"
                  value={callDraft}
                  onChange={(event) => setCallDraft(event.target.value)}
                  onBlur={() => commitBudget("call")}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") event.currentTarget.blur();
                  }}
                  disabled={busy}
                  inputMode="numeric"
                  className="h-8 w-24 text-right tabular-nums"
                />
                <Button
                  size="xs"
                  variant="secondary"
                  disabled={busy || view.config.callBudget === -1}
                  onClick={() => setUnlimited("call")}
                >
                  不限
                </Button>
              </div>
            </div>
            <div>
              <div className="text-[12px] font-medium text-[var(--text-1)]">每日 token 预算</div>
              <div className="mt-0.5 text-[11.5px] text-[var(--text-3)]">
                今日已用 {view.budget.tokens.toLocaleString("zh-CN")} / {limitText(view.budget.tokenLimit)}
              </div>
              <div className="mt-2 flex items-center gap-2">
                <Input
                  aria-label="每日 token 预算"
                  value={tokenDraft}
                  onChange={(event) => setTokenDraft(event.target.value)}
                  onBlur={() => commitBudget("token")}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") event.currentTarget.blur();
                  }}
                  disabled={busy}
                  inputMode="numeric"
                  className="h-8 w-28 text-right tabular-nums"
                />
                <Button
                  size="xs"
                  variant="secondary"
                  disabled={busy || view.config.tokenBudget === -1}
                  onClick={() => setUnlimited("token")}
                >
                  不限
                </Button>
              </div>
            </div>
            <div className="sm:col-span-2">
              <div className="text-[12px] font-medium text-[var(--text-1)]">复盘模型</div>
              <p className="mt-0.5 text-[11.5px] text-[var(--text-3)]">
                留空表示跟随该 Bot 当前模型；只影响后台学习，不改变对话模型。
              </p>
              <Select
                aria-label="复盘模型"
                value={view.config.model}
                disabled={busy}
                onChange={(event) => patchConfig({ model: event.target.value })}
                className="mt-2 max-w-[280px] text-[12px]"
              >
                <option value="">跟随 Bot 模型</option>
                {models.map((name) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
              </Select>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {(
              [
                ["试用规则", view.rules.length],
                ["技能升级", view.promotions.length],
                ["人格规则", view.soul.managed],
                ["死信条目", view.deadLetters.length],
              ] as const
            ).map(([label, value]) => (
              <div
                key={label}
                className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] p-3"
              >
                <div className="text-[11.5px] text-[var(--text-3)]">{label}</div>
                <div className="mt-1 text-[17px] font-medium tabular-nums text-[var(--text-1)]">{value}</div>
              </div>
            ))}
          </div>

          <div>
            <div className="mb-2 text-[12px] font-medium text-[var(--text-2)]">
              效果统计 <span className="font-normal text-[var(--text-3)]">（召回后的粗粒度回收，不代表严格因果）</span>
            </div>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
              {(
                [
                  ["自动文档", view.effect.docs],
                  ["已转正", view.effect.active],
                  ["草稿", view.effect.draft],
                  ["召回次数", view.effect.recalls],
                  ["伴随成功", view.effect.successes],
                  ["伴随失败", view.effect.failures],
                ] as const
              ).map(([label, value]) => (
                <div
                  key={label}
                  className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-2"
                >
                  <div className="text-[11.5px] text-[var(--text-3)]">{label}</div>
                  <div className="mt-0.5 text-[15px] tabular-nums text-[var(--text-1)]">{value}</div>
                </div>
              ))}
            </div>
          </div>

          {view.effect.comparison ? (
            <div>
              <div className="mb-2 text-[12px] font-medium text-[var(--text-2)]">
                召回前后效率对比
                <span className="font-normal text-[var(--text-3)]">
                  {" "}
                  （最近 100 轮轨迹的粗粒度统计，非严格因果）
                </span>
              </div>
              <div className="grid gap-2 sm:grid-cols-2">
                {(
                  [
                    ["有召回/规则注入", view.effect.comparison.withRecall],
                    ["无召回/规则注入", view.effect.comparison.withoutRecall],
                  ] as const
                ).map(([label, stat]) => (
                  <div
                    key={label}
                    className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-2"
                  >
                    <div className="text-[11.5px] text-[var(--text-3)]">{label}（{stat.turns} 轮）</div>
                    {stat.turns === 0 ? (
                      <div className="mt-1 text-[11.5px] text-[var(--text-3)]">暂无轨迹</div>
                    ) : (
                      <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-[11.5px] tabular-nums text-[var(--text-2)]">
                        <span>平均 {stat.avgSteps} 步</span>
                        <span>{stat.avgToolCalls} 次工具</span>
                        <span>{(stat.avgDurationMs / 1000).toFixed(1)} 秒</span>
                        <span>{stat.avgTokens} tokens</span>
                        {stat.avgCost > 0 ? <span>费用 {stat.avgCost.toFixed(4)}</span> : null}
                        <span>成功率 {Math.round(stat.successRate * 100)}%</span>
                      </div>
                    )}
                  </div>
                ))}
              </div>
              {view.effect.comparison.groups && view.effect.comparison.groups.length > 0 ? (
                <div className="mt-2 space-y-1">
                  {view.effect.comparison.groups.slice(0, 8).map((group) => (
                    <div
                      key={group.kind + ":" + group.id}
                      className="flex flex-wrap items-center gap-x-3 gap-y-0.5 rounded-lg border border-[var(--hairline)] bg-[var(--surface-2)] px-2.5 py-1.5 text-[11px] tabular-nums text-[var(--text-2)]"
                    >
                      <span className="font-medium text-[var(--text-1)]">
                        {group.kind === "rule" ? "规则" : group.kind === "preference" ? "偏好" : "技能"} {group.id}
                      </span>
                      <span>使用 {group.with.turns} 轮</span>
                      <span>
                        {group.with.avgSteps} 步 / {group.with.avgToolCalls} 工具 /{" "}
                        {(group.with.avgDurationMs / 1000).toFixed(1)}s / {group.with.avgTokens} tokens / 成功率{" "}
                        {Math.round(group.with.successRate * 100)}%
                      </span>
                      <span className="text-[var(--text-3)]">
                        未使用 {group.without.turns} 轮：{group.without.avgSteps} 步 /{" "}
                        {group.without.avgTokens} tokens / 成功率{" "}
                        {Math.round(group.without.successRate * 100)}%
                      </span>
                    </div>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}
        </CardContent>
      </Card>

      <LearningCapabilityGaps
        items={view.capabilityGaps ?? []}
        busy={busy}
        onDismiss={(id) => actionMutation.mutate({ kind: "dismissGap", id })}
      />
      <LearningSkillDrafts
        items={view.skillDrafts ?? []}
        busy={busy}
        onSave={(id, input) => actionMutation.mutate({ kind: "saveDraft", id, input })}
        onApprove={(id, input) => actionMutation.mutate({ kind: "approveDraft", id, input })}
        onDismiss={(id) => actionMutation.mutate({ kind: "dismissDraft", id })}
      />
      <LearningHelperAssets items={view.helperAssets ?? []} />
      <LearningImprovements items={view.improvements} />
      <LearningDiagnosis items={view.diagnosis} />
      <LearningRules
        rules={view.rules}
        busy={busy}
        onRetire={(id) => actionMutation.mutate({ kind: "retireRule", id })}
      />
      <LearningPreferences
        preferences={view.preferences}
        busy={busy}
        onRetire={(id) => actionMutation.mutate({ kind: "retirePreference", id })}
      />
      <LearningSkillOutcomes items={view.skillOutcomes} />
      <LearningPromotions
        items={view.promotions}
        busy={busy}
        onRollback={(name) => actionMutation.mutate({ kind: "rollbackSkill", name })}
      />
      <LearningSoul soul={view.soul} busy={busy} onRollback={() => actionMutation.mutate({ kind: "rollbackSoul" })} />
      <LearningTraces
        traces={view.traces}
        trace={traceQuery.data}
        selectedTurnId={selectedTurnId}
        busy={busy}
        onSelectTurn={setSelectedTurnId}
      />
      <LearningAudit items={view.audit} />
      <LearningDeadLetters
        items={view.deadLetters}
        busy={busy}
        onRetry={(id) => actionMutation.mutate({ kind: "retryDead", id })}
        onDelete={(id) => actionMutation.mutate({ kind: "deleteDead", id })}
      />
    </div>
  );
}

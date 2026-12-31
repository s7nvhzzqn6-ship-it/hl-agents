import { useState, type ReactNode } from "react";
import type {
  CapabilityGapView,
  DiagnosisView,
  LearningAuditView,
  LearningDeadLetterView,
  LearningHelperAssetView,
  LearningSkillDraftView,
  LearningImprovementView,
  LearningPreferenceView,
  LearningPromotionView,
  LearningRuleView,
  LearningSkillOutcomeView,
  LearningSoulView,
  LearningTraceDetailView,
  LearningTraceView,
} from "@hl/contracts";
import { Badge, Button, Card, CardContent, CardHeader, CardTitle, Input } from "../../../ui/kit/index.ts";
import { ConfirmDialog } from "../../../ui/overlays/index.ts";
import { formatDateTime } from "../helpers/botHelpers.ts";
import { errorLabel } from "../helpers/toolLabels.ts";

function SectionCard({
  title,
  hint,
  count,
  children,
}: {
  title: string;
  hint?: string;
  count?: number;
  children: ReactNode;
}) {
  return (
    <Card>
      <CardHeader className="flex-wrap gap-y-1">
        <div className="min-w-0 flex-1">
          <CardTitle>{title}</CardTitle>
          {hint ? <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">{hint}</p> : null}
        </div>
        {count !== undefined ? (
          <span className="shrink-0 text-[11.5px] text-[var(--text-3)]">{count} 条</span>
        ) : null}
      </CardHeader>
      <CardContent>{children}</CardContent>
    </Card>
  );
}

function EmptyLine({ text }: { text: string }) {
  return <p className="py-2 text-[11.5px] text-[var(--text-3)]">{text}</p>;
}

const IMPROVEMENT_KIND: Record<string, string> = {
  rule: "规则",
  preference: "偏好",
  skill: "技能",
  knowledge: "知识",
};

const IMPROVEMENT_TONE: Record<string, "neutral" | "warning" | "success" | "danger"> = {
  candidate: "neutral",
  trial: "warning",
  active: "success",
  rejected: "neutral",
  rolled_back: "danger",
};

const IMPROVEMENT_LABEL: Record<string, string> = {
  candidate: "候选",
  trial: "试用",
  active: "已生效",
  rejected: "已拒绝",
  rolled_back: "已回滚",
};

export function LearningCapabilityGaps({
  items,
  onDismiss,
  busy = false,
}: {
  items: CapabilityGapView[];
  onDismiss?: (id: string) => void;
  busy?: boolean;
}) {
  const open = items.filter((item) => item.status === "open");
  return (
    <SectionCard
      title="能力缺口"
      hint="复盘发现反复失败或绕行时缺少的可复用能力；可据此补齐技能或工具"
      count={open.length}
    >
      {open.length === 0 ? (
        <EmptyLine text="暂未发现能力缺口。反复失败或被迫写一次性脚本时，复盘会记录下来。" />
      ) : (
        <div className="space-y-1.5">
          {open.map((gap) => (
            <div
              key={gap.id}
              className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-2"
            >
              <div className="flex flex-wrap items-center gap-2">
                <span className="min-w-0 flex-1 break-words text-[12px] font-medium text-[var(--text-1)]">
                  {gap.summary}
                </span>
                {gap.suggestedSkill ? (
                  <Badge tone="info">技能建议 {gap.suggestedSkill}</Badge>
                ) : null}
                {gap.draftedSkill ? (
                  <Badge tone="success">已生成技能草稿 {gap.draftedSkill}</Badge>
                ) : null}
                {onDismiss ? (
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => onDismiss(gap.id)}
                  >
                    忽略
                  </Button>
                ) : null}
              </div>
              <div className="mt-1 whitespace-pre-wrap break-words text-[11.5px] leading-5 text-[var(--text-2)]">
                缺少：{gap.missingCapability}
              </div>
              <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] tabular-nums text-[var(--text-3)]">
                <span>出现 {gap.count} 次</span>
                <span>最近 {formatDateTime(gap.lastSeenAt)}</span>
              </div>
            </div>
          ))}
        </div>
      )}
    </SectionCard>
  );
}

export function LearningSkillDrafts({
  items,
  busy = false,
  onSave,
  onApprove,
  onDismiss,
}: {
  items: LearningSkillDraftView[];
  busy?: boolean;
  onSave: (
    id: string,
    input: { name: string; description: string; triggers: string[]; body: string },
  ) => void;
  onApprove: (
    id: string,
    input: { name: string; description: string; triggers: string[]; body: string },
  ) => void;
  onDismiss: (id: string) => void;
}) {
  const pending = items.filter((item) => item.status === "pending");
  const recentResolved = items
    .filter((item) => item.status !== "pending")
    .slice(0, 3);
  return (
    <SectionCard
      title="技能草稿"
      hint="能力缺口或反复被技能门禁误拦时自动生成改进草稿；可编辑后发布/更新自建技能，或忽略"
      count={pending.length}
    >
      {pending.length === 0 && recentResolved.length === 0 ? (
        <EmptyLine text="暂无技能草稿。能力缺口重复出现会自动生成待确认草稿。" />
      ) : (
        <div className="space-y-2">
          {pending.map((draft) => (
            <SkillDraftEditor
              key={draft.id}
              draft={draft}
              busy={busy}
              onSave={onSave}
              onApprove={onApprove}
              onDismiss={onDismiss}
            />
          ))}
          {recentResolved.length > 0 ? (
            <div className="text-[11px] text-[var(--text-3)]">
              最近处理：
              {recentResolved
                .map(
                  (draft) =>
                    `${draft.name}（${draft.status === "approved" ? "已发布" + (draft.skill ? " → " + draft.skill : "") : "已忽略"}）`,
                )
                .join("；")}
            </div>
          ) : null}
        </div>
      )}
    </SectionCard>
  );
}

function SkillDraftEditor({
  draft,
  busy,
  onSave,
  onApprove,
  onDismiss,
}: {
  draft: LearningSkillDraftView;
  busy: boolean;
  onSave: (id: string, input: { name: string; description: string; triggers: string[]; body: string }) => void;
  onApprove: (id: string, input: { name: string; description: string; triggers: string[]; body: string }) => void;
  onDismiss: (id: string) => void;
}) {
  const [name, setName] = useState(draft.name);
  const [description, setDescription] = useState(draft.description);
  const [triggers, setTriggers] = useState(draft.triggers.join("、"));
  const [body, setBody] = useState(draft.body);
  const input = () => ({
    name: name.trim(),
    description: description.trim(),
    triggers: triggers
      .split(/[、,，\n]/)
      .map((item) => item.trim())
      .filter(Boolean),
    body,
  });
  return (
    <div className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-2">
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone="warning">待确认草稿</Badge>
        {draft.kind === "improve" ? (
          <Badge tone="info">改进技能 {draft.targetSkill ?? draft.name}</Badge>
        ) : null}
        {draft.assets && draft.assets.length > 0 ? (
          <Badge tone="info">附带 {draft.assets.length} 个资产</Badge>
        ) : null}
      </div>
      <div className="mt-2 grid gap-2">
        <Input
          aria-label="技能名"
          value={name}
          disabled={busy}
          onChange={(event) => setName(event.target.value)}
          placeholder="技能名（小写英文/数字/点/下划线/连字符）"
        />
        <Input
          aria-label="技能描述"
          value={description}
          disabled={busy}
          onChange={(event) => setDescription(event.target.value)}
          placeholder="技能描述"
        />
        <Input
          aria-label="触发条件"
          value={triggers}
          disabled={busy}
          onChange={(event) => setTriggers(event.target.value)}
          placeholder="触发条件（用顿号或逗号分隔）"
        />
        <textarea
          aria-label="技能正文"
          value={body}
          disabled={busy}
          onChange={(event) => setBody(event.target.value)}
          rows={9}
          className="w-full resize-y rounded-lg border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5 py-1.5 font-mono text-[11.5px] leading-5 text-[var(--text-1)] outline-none focus:border-[var(--accent)] disabled:opacity-50"
        />
        <div className="flex flex-wrap gap-2">
          <Button size="xs" variant="ghost" disabled={busy} onClick={() => onSave(draft.id, input())}>
            保存修改
          </Button>
          <Button size="xs" disabled={busy} onClick={() => onApprove(draft.id, input())}>
            {draft.kind === "improve" ? "更新技能" : "发布技能"}
          </Button>
          <Button size="xs" variant="ghost" disabled={busy} onClick={() => onDismiss(draft.id)}>
            忽略
          </Button>
        </div>
      </div>
    </div>
  );
}

export function LearningHelperAssets({ items }: { items: LearningHelperAssetView[] }) {
  return (
    <SectionCard
      title="可复用脚本资产"
      hint="子代理多次写出的同类脚本会自动沉淀为 helper 资产；可在能力缺口生成技能草稿时附带"
      count={items.length}
    >
      {items.length === 0 ? (
        <EmptyLine text="暂无可复用脚本。子代理重复写出同一脚本并成功完成后会自动记录。" />
      ) : (
        <div className="space-y-1.5">
          {items.map((asset) => (
            <div
              key={asset.name + ":" + asset.path}
              className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-2"
            >
              <div className="flex flex-wrap items-center gap-2">
                <span className="min-w-0 flex-1 break-all text-[12px] font-medium text-[var(--text-1)]">
                  {asset.name}
                </span>
                <Badge tone="info">出现 {asset.count} 次</Badge>
              </div>
              <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] tabular-nums text-[var(--text-3)]">
                <span className="break-all">{asset.path}</span>
                <span>{asset.chars} 字符</span>
                {asset.updatedAt ? <span>最近 {formatDateTime(asset.updatedAt)}</span> : null}
              </div>
            </div>
          ))}
        </div>
      )}
    </SectionCard>
  );
}

export function LearningImprovements({ items }: { items: LearningImprovementView[] }) {
  return (
    <SectionCard
      title="改进账本"
      hint="候选来源、回放评测、试用净收益与自动回滚；负收益会自动撤下"
      count={items.length}
    >
      {items.length === 0 ? (
        <EmptyLine text="暂无改进记录。后台会从失败/纠正中自动产生候选并记录评测与试用结果。" />
      ) : (
        <div className="space-y-1.5">
          {items.map((entry) => (
            <div
              key={entry.id}
              className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-2"
            >
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone="outline">{IMPROVEMENT_KIND[entry.kind] ?? entry.kind}</Badge>
                <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-[var(--text-1)]">
                  {entry.title}
                </span>
                <Badge tone={IMPROVEMENT_TONE[entry.status] ?? "neutral"}>
                  {IMPROVEMENT_LABEL[entry.status] ?? entry.status}
                </Badge>
              </div>
              <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] tabular-nums text-[var(--text-3)]">
                {entry.evaluation ? (
                  <span>
                    {entry.evaluation.source === "model"
                      ? "模型证据"
                      : entry.evaluation.source === "preflight"
                        ? "预检"
                        : "回放"}{" "}
                    {entry.evaluation.before} → {entry.evaluation.after}（{entry.evaluation.cases} 例，
                    {entry.evaluation.passed ? "通过" : "未通过"}）
                  </span>
                ) : (
                  <span>无回放评测</span>
                )}
                {entry.trial ? (
                  <span>
                    试用 成功 {entry.trial.successes} / 失败 {entry.trial.failures} · 净值 {entry.trial.netScore}
                  </span>
                ) : null}
                <span>更新于 {formatDateTime(entry.updatedAt)}</span>
              </div>
              {entry.retiredReason ? (
                <div className="mt-0.5 break-words text-[11px] text-[var(--danger)]">{entry.retiredReason}</div>
              ) : null}
            </div>
          ))}
        </div>
      )}
    </SectionCard>
  );
}

const DIAGNOSIS_VERDICT: Record<string, { label: string; tone: "success" | "danger" | "warning" }> = {
  good: { label: "通过", tone: "success" },
  bad: { label: "异常", tone: "danger" },
  failed: { label: "无法判定", tone: "warning" },
};

const DIAGNOSIS_DEPTH: Record<string, string> = {
  screen: "规则快筛",
  light: "轻度诊断",
  deep: "深度复盘",
};

const VERIFICATION_LABEL: Record<string, string> = {
  pending: "待验证",
  confirmed: "已验证有效",
  rejected: "已回滚",
};

export function LearningDiagnosis({ items }: { items: DiagnosisView[] }) {
  return (
    <SectionCard
      title="AI 诊断"
      hint="规则快筛 → 轻度诊断 → 深度复盘；用户重跑会让该轮诊断自动回滚"
      count={items.length}
    >
      {items.length === 0 ? (
        <EmptyLine text="暂无诊断记录。有工具失败、用户纠正或复杂任务时，AI 会自动诊断。" />
      ) : (
        <div className="space-y-2">
          {items.map((item) => {
            const verdict = DIAGNOSIS_VERDICT[item.verdict] ?? DIAGNOSIS_VERDICT.failed!;
            const depth = DIAGNOSIS_DEPTH[item.depth] ?? item.depth;
            const route = item.routes.map((entry) => DIAGNOSIS_DEPTH[entry.to] ?? entry.to).join(" → ");
            return (
              <div
                key={item.turnId}
                className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-2"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <Badge tone={verdict.tone}>{verdict.label}</Badge>
                  <span className="text-[12px] font-medium text-[var(--text-1)]">{depth}</span>
                  <span className="text-[11px] text-[var(--text-3)]">
                    {VERIFICATION_LABEL[item.verification] ?? item.verification}
                  </span>
                  <span className="ml-auto text-[11px] tabular-nums text-[var(--text-3)]">
                    {formatDateTime(item.at)}
                  </span>
                </div>
                <div className="mt-1 break-words text-[11.5px] leading-relaxed text-[var(--text-2)]">
                  {item.reason || "无摘要"}
                </div>
                <div className="mt-1 break-words text-[11px] text-[var(--text-3)]">
                  路径 {route || depth} · {item.metrics.length} 项判定 · {item.writes.length} 项写入
                  {item.usage.inputTokens + item.usage.outputTokens > 0
                    ? ` · ${(item.usage.inputTokens + item.usage.outputTokens).toLocaleString("zh-CN")} token`
                    : ""}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </SectionCard>
  );
}

export function LearningRules({
  rules,
  busy,
  onRetire,
}: {
  rules: LearningRuleView[];
  busy: boolean;
  onRetire: (id: string) => void;
}) {
  return (
    <SectionCard title="试用规则" hint="写入人格前必须满足客观重复与连续成功" count={rules.length}>
      {rules.length === 0 ? (
        <EmptyLine text="暂无规则。规则只从客观失败或纠正中产生，自评不会单独触发。" />
      ) : (
        <div className="space-y-2">
          {rules.map((rule) => (
            <div key={rule.id} className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0 break-words text-[12px] font-medium text-[var(--text-1)]">
                  {rule.trigger}
                </div>
                <Badge tone="outline">{rule.status}</Badge>
              </div>
              <div className="mt-1 whitespace-pre-wrap break-words text-[11.5px] leading-5 text-[var(--text-2)]">
                {rule.action}
              </div>
              <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 [&_button]:min-h-9 sm:[&_button]:min-h-7">
                <div className="min-w-0 text-[11.5px] tabular-nums text-[var(--text-3)]">
                  证据 {rule.evidence} · 成功 {rule.successes} · 失败 {rule.failures} · 更新于 {formatDateTime(rule.lastAt)}
                </div>
                {rule.status !== "retired" ? (
                  <Button size="xs" variant="secondary" disabled={busy} onClick={() => onRetire(rule.id)}>
                    淘汰
                  </Button>
                ) : null}
              </div>
            </div>
          ))}
        </div>
      )}
    </SectionCard>
  );
}

export function LearningPreferences({
  preferences,
  busy,
  onRetire,
}: {
  preferences: LearningPreferenceView[];
  busy: boolean;
  onRetire: (id: string) => void;
}) {
  return (
    <SectionCard
      title="偏好与禁忌"
      hint="来自用户纠正/重跑；注入后连续失败会自动退役，也可手动淘汰"
      count={preferences.length}
    >
      {preferences.length === 0 ? (
        <EmptyLine text="暂无偏好。用户纠正或改写重跑后会自动提炼。" />
      ) : (
        <div className="space-y-2">
          {preferences.map((preference) => (
            <div
              key={preference.id}
              className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] p-3"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Badge tone={preference.kind === "avoid" ? "warning" : "info"}>
                  {preference.kind === "avoid" ? "禁忌" : "偏好"}
                </Badge>
                <Badge tone="outline">{preference.status}</Badge>
              </div>
              <div className="mt-1 whitespace-pre-wrap break-words text-[12px] leading-5 text-[var(--text-2)]">
                {preference.text}
              </div>
              <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 [&_button]:min-h-9 sm:[&_button]:min-h-7">
                <div className="min-w-0 text-[11.5px] tabular-nums text-[var(--text-3)]">
                  证据 {preference.evidence} · 成功 {preference.successes} · 失败 {preference.failures} · 更新于{" "}
                  {formatDateTime(preference.lastAt)}
                </div>
                {preference.status !== "retired" ? (
                  <Button size="xs" variant="secondary" disabled={busy} onClick={() => onRetire(preference.id)}>
                    淘汰
                  </Button>
                ) : null}
              </div>
            </div>
          ))}
        </div>
      )}
    </SectionCard>
  );
}

export function LearningSkillOutcomes({ items }: { items: LearningSkillOutcomeView[] }) {
  return (
    <SectionCard
      title="技能效果"
      hint="加载技能后的任务结果统计；连续失败且从未成功会暂停自动升级"
      count={items.length}
    >
      {items.length === 0 ? (
        <EmptyLine text="暂无技能使用记录。" />
      ) : (
        <div className="flex flex-wrap gap-2">
          {items.map((item) => (
            <div
              key={item.skill}
              className="max-w-full min-w-0 rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-2"
            >
              <span className="break-all font-mono text-[11.5px] text-[var(--text-1)]">{item.skill}</span>
              <span className="ml-2 text-[11px] tabular-nums text-[var(--text-3)]">
                成功 {item.successes} · 失败 {item.failures}
              </span>
              <Badge tone={item.status === "retired" ? "danger" : "success"} className="ml-2">
                {item.status}
              </Badge>
            </div>
          ))}
        </div>
      )}
    </SectionCard>
  );
}

export function LearningPromotions({
  items,
  busy,
  onRollback,
}: {
  items: LearningPromotionView[];
  busy: boolean;
  onRollback: (name: string) => void;
}) {
  return (
    <SectionCard title="技能升级" hint="runbook 被成功复用后升级为自建技能" count={items.length}>
      {items.length === 0 ? (
        <EmptyLine text="暂无升级记录。" />
      ) : (
        <div className="space-y-1.5">
          {items.map((promotion) => (
            <div
              key={promotion.docId}
              className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-2"
            >
              <span className="min-w-0 truncate text-[12px] text-[var(--text-1)]">{promotion.skill}</span>
              <div className="flex flex-wrap items-center gap-2 [&_button]:min-h-9 sm:[&_button]:min-h-7">
                <span className="text-[11.5px] tabular-nums text-[var(--text-3)]">
                  改写 {promotion.revisions} 次 · {formatDateTime(promotion.at)}
                </span>
                {promotion.snapshots > 0 ? (
                  <Button size="xs" variant="secondary" disabled={busy} onClick={() => onRollback(promotion.skill)}>
                    回滚快照
                  </Button>
                ) : null}
              </div>
            </div>
          ))}
        </div>
      )}
    </SectionCard>
  );
}

export function LearningSoul({
  soul,
  busy,
  onRollback,
}: {
  soul: LearningSoulView;
  busy: boolean;
  onRollback: () => void;
}) {
  const [confirmOpen, setConfirmOpen] = useState(false);
  return (
    <SectionCard title="人格受管区块" hint="只改 SOUL.md 的系统维护区块，不碰人格正文">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-2.5 [&_button]:min-h-9 sm:[&_button]:min-h-7">
        <div className="min-w-0 text-[11.5px] text-[var(--text-2)]">
          已物化 {soul.managed} 条 · 快照 {soul.snapshots} 份
          {soul.malformed ? <span className="ml-2 text-[var(--warning)]">区块标记异常</span> : null}
        </div>
        <Button
          size="xs"
          variant="secondary"
          disabled={busy || soul.snapshots === 0}
          onClick={() => setConfirmOpen(true)}
        >
          回滚最近一次
        </Button>
      </div>
      {soul.rules.length > 0 ? (
        <div className="mt-2 space-y-1.5">
          {soul.rules.map((rule, index) => (
            <div
              key={`${rule.trigger}-${index}`}
              className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-2"
            >
              <div className="text-[11.5px] font-medium text-[var(--text-1)]">{rule.trigger}</div>
              <div className="mt-0.5 break-words text-[12px] text-[var(--text-2)]">{rule.action}</div>
              <div className="mt-0.5 text-[11.5px] tabular-nums text-[var(--text-3)]">证据 {rule.evidence}</div>
            </div>
          ))}
        </div>
      ) : (
        <EmptyLine text="受管区块暂无已物化规则。" />
      )}
      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title="回滚人格受管区块"
        description="将 SOUL.md 的受管区块恢复到最近一次快照，并淘汰对应自动规则。"
        confirmLabel="确认回滚"
        destructive
        busy={busy}
        onConfirm={() => {
          setConfirmOpen(false);
          onRollback();
        }}
      />
    </SectionCard>
  );
}

export function LearningTraces({
  traces,
  trace,
  selectedTurnId,
  busy,
  onSelectTurn,
}: {
  traces: LearningTraceView[];
  trace: LearningTraceDetailView | null | undefined;
  selectedTurnId: string | null;
  busy: boolean;
  onSelectTurn: (turnId: string) => void;
}) {
  return (
    <SectionCard title="学习轨迹" hint="最近 10 轮脱敏轨迹；点击查看详情" count={traces.length}>
      {traces.length === 0 ? (
        <EmptyLine text="暂无轨迹。" />
      ) : (
        <div className="space-y-1.5">
          {traces.map((item) => (
            <button
              key={item.turnId}
              type="button"
              disabled={busy}
              onClick={() => onSelectTurn(item.turnId)}
              className={
                "min-h-11 w-full rounded-xl border px-3 py-2 text-left transition disabled:opacity-40 " +
                (selectedTurnId === item.turnId
                  ? "border-[var(--accent)] bg-[var(--surface-1)]"
                  : "border-[var(--hairline)] bg-[var(--surface-2)] hover:bg-[var(--surface-1)]")
              }
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-mono text-[11.5px] text-[var(--text-2)]">
                  {item.status} · {item.steps} 轮 · {item.toolErrors} 错
                </span>
                <span className="text-[11.5px] tabular-nums text-[var(--text-3)]">{formatDateTime(item.at)}</span>
              </div>
              <div className="mt-0.5 break-words text-[11.5px] text-[var(--text-3)]">
                工具 {item.toolCalls} · 召回 {item.recallHits} · 规则 {item.ruleHits} ·{" "}
                {item.signals.join(" / ") || "无信号"}
              </div>
            </button>
          ))}
        </div>
      )}
      {selectedTurnId ? (
        <div className="mt-3 rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] p-3">
          {trace ? (
            <>
              <div className="break-all font-mono text-[12px] font-medium text-[var(--text-1)]">
                {trace.turnId}
              </div>
              <div className="mt-1 whitespace-pre-wrap break-words text-[12px] leading-5 text-[var(--text-2)]">
                用户：{trace.user || "（空）"}
              </div>
              <div className="mt-1 whitespace-pre-wrap break-words text-[12px] leading-5 text-[var(--text-2)]">
                回复：{trace.assistant || "（空）"}
              </div>
              {trace.correctionInstructionsText.length > 0 ? (
                <div className="mt-1 whitespace-pre-wrap break-words text-[12px] leading-5 text-[var(--warning)]">
                  用户纠正要求：{trace.correctionInstructionsText.join(" / ")}
                </div>
              ) : trace.correctionsText.length > 0 ? (
                <div className="mt-1 break-words text-[12px] leading-5 text-[var(--warning)]">
                  用户否定：{trace.correctionsText.join(" / ")}
                </div>
              ) : null}
              {trace.verification ? (
                <div className="mt-1 break-words text-[12px] leading-5 text-[var(--text-2)]">
                  客观验证：
                  {trace.verification.source === "mdrun"
                    ? `mdrun · PASS ${trace.verification.passedSteps ?? 0} / FAIL ${trace.verification.failedSteps ?? 0} / ABORT ${trace.verification.abortedSteps ?? 0}${trace.verification.reportDone ? " · 已生成报告" : ""}`
                    : `测试命令 · ${trace.verification.ok ? "exit 0" : "非 0 失败"}`}
                  {trace.verification.reportPath ? ` · ${trace.verification.reportPath}` : ""}
                </div>
              ) : null}
              {trace.tools.length > 0 ? (
                <div className="mt-2 space-y-1">
                  {trace.tools.map((tool, index) => (
                    <div key={index} className="break-words text-[11.5px] text-[var(--text-2)]">
                      {tool.state} · {tool.name} ·{" "}
                      {tool.errorCode ? errorLabel(tool.errorCode) : (tool.summary ?? "-")}
                    </div>
                  ))}
                </div>
              ) : null}
            </>
          ) : (
            <p className="text-[11.5px] text-[var(--text-3)]">正在加载轨迹详情…</p>
          )}
        </div>
      ) : null}
    </SectionCard>
  );
}

export function LearningAudit({ items }: { items: LearningAuditView[] }) {
  return (
    <SectionCard title="学习审计" hint="只记动作与证据，不记正文" count={items.length}>
      {items.length === 0 ? (
        <EmptyLine text="暂无审计记录。" />
      ) : (
        <div className="space-y-1.5">
          {items.map((entry, index) => (
            <div
              key={`${entry.at}-${entry.action}-${index}`}
              className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-2"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="min-w-0 break-all font-mono text-[11.5px] text-[var(--text-2)]">
                  {entry.action}
                </span>
                <span className="text-[11.5px] tabular-nums text-[var(--text-3)]">{formatDateTime(entry.at)}</span>
              </div>
              <div className="mt-0.5 break-words text-[12px] text-[var(--text-2)]">
                {entry.title ?? entry.target ?? entry.reason ?? entry.turnId}
              </div>
              {entry.reason && (entry.title || entry.target) ? (
                <div className="mt-0.5 break-words text-[11.5px] text-[var(--text-3)]">{entry.reason}</div>
              ) : null}
            </div>
          ))}
        </div>
      )}
    </SectionCard>
  );
}

export function LearningDeadLetters({
  items,
  busy,
  onRetry,
  onDelete,
}: {
  items: LearningDeadLetterView[];
  busy: boolean;
  onRetry: (id: string) => void;
  onDelete: (id: string) => void;
}) {
  return (
    <SectionCard title="死信队列" hint="连续失败 5 次的整合条目，保留但不再自动消费" count={items.length}>
      {items.length === 0 ? (
        <EmptyLine text="暂无死信条目。" />
      ) : (
        <div className="space-y-1.5">
          {items.map((item) => (
            <div
              key={item.id}
              className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-2"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="min-w-0 max-w-full break-all font-mono text-[11.5px] text-[var(--text-2)]">
                  {item.type} · {item.detail ?? "-"}
                </span>
                <span className="text-[11.5px] tabular-nums text-[var(--text-3)]">
                  尝试 {item.attempts} 次 · {formatDateTime(item.createdAt)}
                </span>
              </div>
              {item.lastError ? (
                <div className="mt-0.5 break-words text-[11.5px] text-[var(--danger)]">{item.lastError}</div>
              ) : null}
              <div className="mt-1.5 flex flex-wrap gap-2 [&_button]:min-h-9 sm:[&_button]:min-h-7">
                <Button size="xs" variant="secondary" disabled={busy} onClick={() => onRetry(item.id)}>
                  重试
                </Button>
                <Button size="xs" variant="danger-ghost" disabled={busy} onClick={() => onDelete(item.id)}>
                  删除
                </Button>
              </div>
            </div>
          ))}
        </div>
      )}
    </SectionCard>
  );
}

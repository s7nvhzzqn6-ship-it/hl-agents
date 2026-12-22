/** Bot 自学习状态：规则、技能升级、SOUL、审计与死信；不在对话里展示学习过程。 */
import { useEffect, useState, type ReactNode } from "react";
import type {
  DiagnosisView,
  LearningConfigView,
  LearningTraceDetailView,
  LearningView,
} from "@hl/contracts";
import { Toggle } from "../dialog-shell.tsx";
import { errorLabel } from "./tool-labels.ts";

function formatAt(value: string): string {
  const numeric = /^\d+$/.test(value) ? Number(value) : null;
  const at = numeric === null ? new Date(value) : new Date(numeric);
  return Number.isFinite(at.getTime()) ? at.toLocaleString("zh-CN", { hour12: false }) : value;
}

function Empty({ text }: { text: string }) {
  return <div className="px-1 py-3 text-[11.5px] text-zinc-500">{text}</div>;
}

const DIAGNOSIS_VERDICT: Record<string, { label: string; cls: string }> = {
  good: { label: "通过", cls: "bg-emerald-500/10 text-emerald-700" },
  bad: { label: "异常", cls: "bg-rose-500/10 text-rose-700" },
  failed: { label: "无法判定", cls: "bg-amber-500/10 text-amber-700" },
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

const IMPROVEMENT_KIND: Record<string, string> = {
  rule: "规则",
  preference: "偏好",
  skill: "技能",
  knowledge: "知识",
};

const IMPROVEMENT_STATUS: Record<string, { label: string; cls: string }> = {
  candidate: { label: "候选", cls: "bg-slate-500/10 text-slate-600" },
  trial: { label: "试用", cls: "bg-amber-500/10 text-amber-700" },
  active: { label: "已生效", cls: "bg-emerald-500/10 text-emerald-700" },
  rejected: { label: "已拒绝", cls: "bg-zinc-500/10 text-zinc-600" },
  rolled_back: { label: "已回滚", cls: "bg-rose-500/10 text-rose-700" },
};

function DiagnosisRow({ item }: { item: DiagnosisView }) {
  const verdict = DIAGNOSIS_VERDICT[item.verdict] ?? DIAGNOSIS_VERDICT.failed!;
  const depth = DIAGNOSIS_DEPTH[item.depth] ?? item.depth;
  const route = item.routes
    .map((entry) => DIAGNOSIS_DEPTH[entry.to] ?? entry.to)
    .join(" → ");
  return (
    <div className="rounded-xl bg-white/60 px-3 py-2 ring-1 ring-black/[0.05]">
      <div className="flex flex-wrap items-center gap-2">
        <span className={`rounded-md px-1.5 py-0.5 text-[11px] ${verdict.cls}`}>{verdict.label}</span>
        <span className="text-[12px] font-medium text-zinc-800">{depth}</span>
        <span className="text-[11px] text-zinc-500">{VERIFICATION_LABEL[item.verification] ?? item.verification}</span>
        <span className="ml-auto text-[11px] tabular-nums text-zinc-400">{formatAt(String(item.at))}</span>
      </div>
      <div className="mt-1 text-[11.5px] leading-relaxed text-zinc-600">{item.reason || "无摘要"}</div>
      <div className="mt-1 text-[11px] text-zinc-400">
        路径 {route || depth} · {item.metrics.length} 项判定 · {item.writes.length} 项写入
        {item.usage.inputTokens + item.usage.outputTokens > 0
          ? ` · ${(item.usage.inputTokens + item.usage.outputTokens).toLocaleString("zh-CN")} token`
          : ""}
      </div>
    </div>
  );
}

function Section({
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
    <section className="rounded-2xl bg-black/[0.04] p-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div className="min-w-0">
          <div className="text-[13px] font-medium text-zinc-900">{title}</div>
          {hint ? <div className="mt-0.5 text-[12px] text-zinc-500">{hint}</div> : null}
        </div>
        {count !== undefined ? (
          <span className="text-[12px] tabular-nums text-zinc-500">{count} 条</span>
        ) : null}
      </div>
      <div className="mt-3">{children}</div>
    </section>
  );
}

export function LearningTab({
  view,
  models,
  trace,
  loading,
  busy,
  error,
  onRefresh,
  onConfig,
  onRollback,
  onTrace,
  onRetireRule,
  onRetirePreference,
  onRetryDead,
  onDeleteDead,
  onRollbackSkill,
}: {
  view: LearningView | null;
  models: string[];
  trace: LearningTraceDetailView | null;
  loading: boolean;
  busy: boolean;
  error: string | null;
  onRefresh: () => void;
  onConfig: (patch: Partial<LearningConfigView>) => void;
  onRollback: () => void;
  onTrace: (turnId: string) => void;
  onRetireRule: (id: string) => void;
  onRetirePreference: (id: string) => void;
  onRetryDead: (id: string) => void;
  onDeleteDead: (id: string) => void;
  onRollbackSkill: (name: string) => void;
}) {
  const [confirmRollback, setConfirmRollback] = useState(false);
  const [callDraft, setCallDraft] = useState("");
  const [tokenDraft, setTokenDraft] = useState("");

  useEffect(() => {
    if (view) {
      setCallDraft(String(view.config.callBudget));
      setTokenDraft(String(view.config.tokenBudget));
    }
  }, [view?.config.callBudget, view?.config.tokenBudget]);

  function commitBudget(kind: "call" | "token"): void {
    const draft = kind === "call" ? callDraft : tokenDraft;
    const parsed = Number.parseInt(draft, 10);
    const current = view
      ? kind === "call"
        ? view.config.callBudget
        : view.config.tokenBudget
      : kind === "call"
        ? 20
        : 100_000;
    const min = kind === "call" ? 1 : 1_000;
    const setDraft = kind === "call" ? setCallDraft : setTokenDraft;
    if (!Number.isFinite(parsed) || (parsed !== -1 && parsed < min)) {
      setDraft(String(current));
      return;
    }
    if (view && parsed !== current) {
      onConfig(kind === "call" ? { callBudget: parsed } : { tokenBudget: parsed });
    }
  }

  function limitText(value: number): string {
    return value < 0 ? "不限" : value.toLocaleString("zh-CN");
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="text-[13px] font-medium text-zinc-900">自学习（Bot 级）</div>
          <div className="mt-0.5 text-[12px] text-zinc-500">
            学习过程不会出现在对话里；这里只用于查看和回滚。
          </div>
        </div>
        <button
          type="button"
          onClick={onRefresh}
          disabled={loading || busy}
          className="h-8 rounded-lg bg-white/70 px-3 text-[12px] text-zinc-700 ring-1 ring-black/[0.06] transition hover:bg-white disabled:cursor-not-allowed disabled:opacity-40"
        >
          {loading ? "刷新中" : "刷新"}
        </button>
      </div>

      {error ? (
        <div className="rounded-xl border border-rose-500/25 bg-rose-500/10 px-3 py-2 text-[12px] text-rose-700">
          {error}
        </div>
      ) : null}

      {!view && loading ? (
        <p className="py-10 text-center text-[12px] text-zinc-500">正在加载学习状态…</p>
      ) : null}

      {view ? (
        <>
          <Section title="开关" hint="关闭后该 Bot 不再生成规则或自动升级技能">
            <div className="space-y-2">
              {(
                [
                  ["knowledge", "经验沉淀", "复盘失败并召回 pitfall / runbook；关闭后不再积累或召回经验"],
                  ["rules", "行为规则", "客观重复失败后才进入试用，验证通过才写入人格"],
                  ["autoSkills", "技能自动升级", "成功复用的 runbook 可升级为自建技能并继续改写"],
                ] as const
              ).map(([key, label, hint]) => (
                <div
                  key={key}
                  className="flex items-center justify-between gap-3 rounded-xl bg-white/60 px-3 py-2.5 ring-1 ring-black/[0.05]"
                >
                  <div className="min-w-0">
                    <div className="text-[12px] text-zinc-800">{label}</div>
                    <div className="mt-0.5 text-[11.5px] text-zinc-500">{hint}</div>
                  </div>
                  <Toggle
                    checked={view.config[key]}
                    disabled={busy}
                    label={label}
                    onChange={(next) => onConfig({ [key]: next } as Partial<LearningConfigView>)}
                  />
                </div>
              ))}
              <div className="grid gap-3 rounded-xl bg-white/60 px-3 py-2.5 ring-1 ring-black/[0.05] sm:grid-cols-2">
                <div className="min-w-0">
                  <div className="text-[12px] text-zinc-800">每日复盘次数</div>
                  <div className="mt-0.5 text-[11.5px] text-zinc-500">
                    今日 {view.budget.count} / {limitText(view.budget.callLimit)}
                  </div>
                  <div className="mt-1.5 flex items-center gap-2">
                    <input
                      aria-label="每日复盘次数"
                      value={callDraft}
                      onChange={(event) => setCallDraft(event.target.value)}
                      onBlur={() => commitBudget("call")}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") event.currentTarget.blur();
                      }}
                      disabled={busy}
                      className="h-8 w-24 rounded-lg bg-white px-2.5 text-right text-[12px] tabular-nums text-zinc-800 ring-1 ring-black/[0.08] focus:outline-none disabled:opacity-40"
                    />
                    <button
                      type="button"
                      disabled={busy || view.config.callBudget === -1}
                      onClick={() => {
                        setCallDraft("-1");
                        if (view.config.callBudget !== -1) onConfig({ callBudget: -1 });
                      }}
                      className="h-8 rounded-lg bg-white px-2.5 text-[12px] text-zinc-700 ring-1 ring-black/[0.08] transition hover:bg-zinc-50 disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      不限
                    </button>
                  </div>
                </div>
                <div className="min-w-0">
                  <div className="text-[12px] text-zinc-800">每日 token 预算</div>
                  <div className="mt-0.5 text-[11.5px] text-zinc-500">
                    今日已用 {view.budget.tokens.toLocaleString("zh-CN")} /{" "}
                    {limitText(view.budget.tokenLimit)}
                  </div>
                  <div className="mt-1.5 flex items-center gap-2">
                    <input
                      aria-label="每日 token 预算"
                      value={tokenDraft}
                      onChange={(event) => setTokenDraft(event.target.value)}
                      onBlur={() => commitBudget("token")}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") event.currentTarget.blur();
                      }}
                      disabled={busy}
                      className="h-8 w-24 rounded-lg bg-white px-2.5 text-right text-[12px] tabular-nums text-zinc-800 ring-1 ring-black/[0.08] focus:outline-none disabled:opacity-40"
                    />
                    <button
                      type="button"
                      disabled={busy || view.config.tokenBudget === -1}
                      onClick={() => {
                        setTokenDraft("-1");
                        if (view.config.tokenBudget !== -1) onConfig({ tokenBudget: -1 });
                      }}
                      className="h-8 rounded-lg bg-white px-2.5 text-[12px] text-zinc-700 ring-1 ring-black/[0.08] transition hover:bg-zinc-50 disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      不限
                    </button>
                  </div>
                </div>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-white/60 px-3 py-2.5 ring-1 ring-black/[0.05]">
                <div className="min-w-0">
                  <div className="text-[12px] text-zinc-800">复盘模型</div>
                  <div className="mt-0.5 text-[11.5px] text-zinc-500">
                    留空表示跟随该 Bot 当前模型；只影响后台学习，不改变对话模型
                  </div>
                </div>
                <select
                  aria-label="复盘模型"
                  value={view.config.model}
                  onChange={(event) => onConfig({ model: event.target.value })}
                  disabled={busy}
                  className="h-8 max-w-[220px] rounded-lg bg-white px-2.5 text-[12px] text-zinc-800 ring-1 ring-black/[0.08] focus:outline-none disabled:opacity-40"
                >
                  <option value="">跟随 Bot 模型</option>
                  {models.map((name) => (
                    <option key={name} value={name}>
                      {name}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          </Section>

          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {[
              ["试用规则", view.rules.length],
              ["技能升级", view.promotions.length],
              ["人格规则", view.soul.managed],
              ["死信条目", view.deadLetters.length],
            ].map(([label, value]) => (
              <div key={String(label)} className="rounded-xl bg-black/[0.04] p-3 ring-1 ring-black/[0.05]">
                <div className="text-[11.5px] text-zinc-500">{label}</div>
                <div className="mt-1 text-[17px] font-medium tabular-nums text-zinc-900">{value}</div>
              </div>
            ))}
          </div>

          <Section title="效果统计" hint="召回后的粗粒度回收，不代表严格因果">
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
              {[
                ["自动文档", view.effect.docs],
                ["已转正", view.effect.active],
                ["草稿", view.effect.draft],
                ["召回次数", view.effect.recalls],
                ["伴随成功", view.effect.successes],
                ["伴随失败", view.effect.failures],
              ].map(([label, value]) => (
                <div
                  key={String(label)}
                  className="rounded-xl bg-white/60 px-3 py-2 ring-1 ring-black/[0.05]"
                >
                  <div className="text-[11.5px] text-zinc-500">{label}</div>
                  <div className="mt-0.5 text-[15px] tabular-nums text-zinc-900">{value}</div>
                </div>
              ))}
            </div>
          </Section>

          <Section
            title="改进账本"
            hint="候选来源、回放评测、试用净收益与自动回滚；负收益会自动撤下"
            count={view.improvements.length}
          >
            {view.improvements.length === 0 ? (
              <Empty text="暂无改进记录。后台会从失败/纠正中自动产生候选并记录评测与试用结果。" />
            ) : (
              <div className="space-y-1.5">
                {view.improvements.map((entry) => {
                  const status = IMPROVEMENT_STATUS[entry.status] ?? {
                    label: entry.status,
                    cls: "bg-zinc-500/10 text-zinc-600",
                  };
                  return (
                    <div
                      key={entry.id}
                      className="rounded-xl bg-white/60 px-3 py-2 ring-1 ring-black/[0.05]"
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="rounded-md bg-zinc-900/[0.06] px-1.5 py-0.5 text-[10.5px] text-zinc-600">
                          {IMPROVEMENT_KIND[entry.kind] ?? entry.kind}
                        </span>
                        <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-zinc-800">
                          {entry.title}
                        </span>
                        <span className={`rounded-md px-1.5 py-0.5 text-[10.5px] ${status.cls}`}>
                          {status.label}
                        </span>
                      </div>
                      <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] tabular-nums text-zinc-500">
                        {entry.evaluation ? (
                          <span>
                            {entry.evaluation.source === "model"
                              ? "模型证据"
                              : entry.evaluation.source === "preflight"
                                ? "预检"
                                : "回放"}{" "}
                            {entry.evaluation.before} → {entry.evaluation.after}（
                            {entry.evaluation.cases} 例，{entry.evaluation.passed ? "通过" : "未通过"}）
                          </span>
                        ) : (
                          <span>无回放评测</span>
                        )}
                        {entry.trial ? (
                          <span>
                            试用 成功 {entry.trial.successes} / 失败 {entry.trial.failures} · 净值{" "}
                            {entry.trial.netScore}
                          </span>
                        ) : null}
                        <span>更新于 {formatAt(entry.updatedAt)}</span>
                      </div>
                      {entry.retiredReason ? (
                        <div className="mt-0.5 break-words text-[11px] text-rose-600">
                          {entry.retiredReason}
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            )}
          </Section>

          <Section
            title="AI 诊断"
            hint="规则快筛 → 轻度诊断 → 深度复盘；用户重跑会让该轮诊断自动回滚"
            count={view.diagnosis.length}
          >
            {view.diagnosis.length === 0 ? (
              <Empty text="暂无诊断记录。有工具失败、用户纠正或复杂任务时，AI 会自动诊断。" />
            ) : (
              <div className="space-y-2">
                {view.diagnosis.map((item) => (
                  <DiagnosisRow key={item.turnId} item={item} />
                ))}
              </div>
            )}
          </Section>

          <Section title="试用规则" hint="写入人格前必须满足客观重复与连续成功" count={view.rules.length}>
            {view.rules.length === 0 ? (
              <Empty text="暂无规则。规则只从客观失败或纠正中产生，自评不会单独触发。" />
            ) : (
              <div className="space-y-2">
                {view.rules.map((rule) => (
                  <div
                    key={rule.id}
                    className="rounded-xl bg-white/60 p-3 ring-1 ring-black/[0.05]"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="text-[12px] font-medium text-zinc-800">{rule.trigger}</div>
                      <span className="rounded-full bg-zinc-900/[0.06] px-2 py-0.5 text-[11.5px] text-zinc-600">
                        {rule.status}
                      </span>
                    </div>
                    <div className="mt-1 whitespace-pre-wrap break-words text-[11.5px] leading-5 text-zinc-700">
                      {rule.action}
                    </div>
                    <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2">
                      <div className="text-[11.5px] tabular-nums text-zinc-500">
                        证据 {rule.evidence} · 成功 {rule.successes} · 失败 {rule.failures} · 更新于{" "}
                        {formatAt(rule.lastAt)}
                      </div>
                      {rule.status !== "retired" ? (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => onRetireRule(rule.id)}
                          className="h-7 rounded-lg bg-white px-2.5 text-[11.5px] text-zinc-600 ring-1 ring-black/[0.08] transition hover:text-rose-700 disabled:opacity-40"
                        >
                          淘汰
                        </button>
                      ) : null}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </Section>

          <Section title="偏好与禁忌" hint="来自用户纠正/重跑；注入后连续失败会自动退役，也可手动淘汰" count={view.preferences.length}>
            {view.preferences.length === 0 ? (
              <Empty text="暂无偏好。用户纠正或改写重跑后会自动提炼。" />
            ) : (
              <div className="space-y-2">
                {view.preferences.map((preference) => (
                  <div
                    key={preference.id}
                    className="rounded-xl bg-white/60 p-3 ring-1 ring-black/[0.05]"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="rounded-md bg-zinc-900/[0.06] px-1.5 py-0.5 text-[11px] text-zinc-600">
                        {preference.kind === "avoid" ? "禁忌" : "偏好"}
                      </span>
                      <span className="rounded-full bg-zinc-900/[0.06] px-2 py-0.5 text-[11.5px] text-zinc-600">
                        {preference.status}
                      </span>
                    </div>
                    <div className="mt-1 whitespace-pre-wrap break-words text-[12px] leading-5 text-zinc-700">
                      {preference.text}
                    </div>
                    <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2">
                      <div className="text-[11.5px] tabular-nums text-zinc-500">
                        证据 {preference.evidence} · 成功 {preference.successes} · 失败{" "}
                        {preference.failures} · 更新于 {formatAt(preference.lastAt)}
                      </div>
                      {preference.status !== "retired" ? (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => onRetirePreference(preference.id)}
                          className="h-7 rounded-lg bg-white px-2.5 text-[11.5px] text-zinc-600 ring-1 ring-black/[0.08] transition hover:text-rose-700 disabled:opacity-40"
                        >
                          淘汰
                        </button>
                      ) : null}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </Section>

          <Section title="技能效果" hint="加载技能后的任务结果统计；连续失败且从未成功会暂停自动升级" count={view.skillOutcomes.length}>
            {view.skillOutcomes.length === 0 ? (
              <Empty text="暂无技能使用记录。" />
            ) : (
              <div className="flex flex-wrap gap-2">
                {view.skillOutcomes.map((item) => (
                  <div
                    key={item.skill}
                    className="rounded-xl bg-white/60 px-3 py-2 ring-1 ring-black/[0.05]"
                  >
                    <span className="font-mono text-[11.5px] text-zinc-800">{item.skill}</span>
                    <span className="ml-2 text-[11px] tabular-nums text-zinc-500">
                      成功 {item.successes} · 失败 {item.failures}
                    </span>
                    <span
                      className={
                        "ml-2 rounded-md px-1.5 py-0.5 text-[10.5px] " +
                        (item.status === "retired"
                          ? "bg-rose-500/10 text-rose-700"
                          : "bg-emerald-500/10 text-emerald-700")
                      }
                    >
                      {item.status}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </Section>

          <Section title="技能升级" hint="runbook 被成功复用后升级为自建技能" count={view.promotions.length}>
            {view.promotions.length === 0 ? (
              <Empty text="暂无升级记录。" />
            ) : (
              <div className="space-y-1.5">
                {view.promotions.map((promotion) => (
                  <div
                    key={promotion.docId}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-white/60 px-3 py-2 ring-1 ring-black/[0.05]"
                  >
                    <span className="min-w-0 truncate text-[12px] text-zinc-800">
                      {promotion.skill}
                    </span>
                    <div className="flex items-center gap-2">
                      <span className="text-[11.5px] tabular-nums text-zinc-500">
                        改写 {promotion.revisions} 次 · {formatAt(promotion.at)}
                      </span>
                      {promotion.snapshots > 0 ? (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => onRollbackSkill(promotion.skill)}
                          className="h-7 rounded-lg bg-white px-2.5 text-[11.5px] text-zinc-600 ring-1 ring-black/[0.08] transition hover:text-rose-700 disabled:opacity-40"
                        >
                          回滚快照
                        </button>
                      ) : null}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </Section>

          <Section title="人格受管区块" hint="只改 SOUL.md 的系统维护区块，不碰人格正文">
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-white/60 px-3 py-2.5 ring-1 ring-black/[0.05]">
              <div className="text-[11.5px] text-zinc-700">
                已物化 {view.soul.managed} 条 · 快照 {view.soul.snapshots} 份
                {view.soul.malformed ? (
                  <span className="ml-2 text-amber-700">区块标记异常</span>
                ) : null}
              </div>
              {confirmRollback ? (
                <div className="flex items-center gap-2">
                  <span className="text-[12px] text-zinc-600">确认回滚？</span>
                  <button
                    type="button"
                    onClick={() => {
                      setConfirmRollback(false);
                      onRollback();
                    }}
                    disabled={busy}
                    className="h-7 rounded-lg bg-zinc-900 px-2.5 text-[12px] text-white disabled:opacity-40"
                  >
                    确认
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmRollback(false)}
                    className="h-7 rounded-lg px-2 text-[12px] text-zinc-600 hover:text-zinc-900"
                  >
                    取消
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirmRollback(true)}
                  disabled={busy || view.soul.snapshots === 0}
                  className="h-7 rounded-lg bg-white px-2.5 text-[12px] text-zinc-700 ring-1 ring-black/[0.08] transition hover:bg-zinc-50 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  回滚最近一次
                </button>
              )}
            </div>
            {view.soul.rules.length > 0 ? (
              <div className="mt-2 space-y-1.5">
                {view.soul.rules.map((rule, index) => (
                  <div
                    key={`${rule.trigger}-${index}`}
                    className="rounded-xl bg-white/60 px-3 py-2 ring-1 ring-black/[0.05]"
                  >
                    <div className="text-[11.5px] text-zinc-800">{rule.trigger}</div>
                    <div className="mt-0.5 break-words text-[12px] text-zinc-600">{rule.action}</div>
                    <div className="mt-0.5 text-[11.5px] tabular-nums text-zinc-500">
                      证据 {rule.evidence}
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <Empty text="受管区块暂无已物化规则。" />
            )}
          </Section>

          <Section title="学习轨迹" hint="最近 10 轮脱敏轨迹；点击查看详情" count={view.traces.length}>
            {view.traces.length === 0 ? (
              <Empty text="暂无轨迹。" />
            ) : (
              <div className="space-y-1.5">
                {view.traces.map((item) => (
                  <button
                    key={item.turnId}
                    type="button"
                    disabled={busy}
                    onClick={() => onTrace(item.turnId)}
                    className="w-full rounded-xl bg-white/60 px-3 py-2 text-left ring-1 ring-black/[0.05] transition hover:bg-white disabled:opacity-40"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-mono text-[11.5px] text-zinc-700">
                        {item.status} · {item.steps} 步 · {item.toolErrors} 错
                      </span>
                      <span className="text-[11.5px] tabular-nums text-zinc-500">
                        {formatAt(String(item.at))}
                      </span>
                    </div>
                    <div className="mt-0.5 text-[11.5px] text-zinc-500">
                      工具 {item.toolCalls} · 召回 {item.recallHits} · 规则 {item.ruleHits} ·{" "}
                      {item.signals.join(" / ") || "无信号"}
                    </div>
                  </button>
                ))}
              </div>
            )}
            {trace ? (
              <div className="mt-3 rounded-xl bg-white/70 p-3 ring-1 ring-black/[0.06]">
                <div className="text-[12px] font-medium text-zinc-800">{trace.turnId}</div>
                <div className="mt-1 whitespace-pre-wrap break-words text-[12px] leading-5 text-zinc-700">
                  用户：{trace.user || "（空）"}
                </div>
                <div className="mt-1 whitespace-pre-wrap break-words text-[12px] leading-5 text-zinc-700">
                  回复：{trace.assistant || "（空）"}
                </div>
                {trace.correctionInstructionsText.length > 0 ? (
                  <div className="mt-1 whitespace-pre-wrap break-words text-[12px] leading-5 text-amber-800">
                    用户纠正要求：{trace.correctionInstructionsText.join(" / ")}
                  </div>
                ) : trace.correctionsText.length > 0 ? (
                  <div className="mt-1 text-[12px] leading-5 text-amber-800">
                    用户否定：{trace.correctionsText.join(" / ")}
                  </div>
                ) : null}
                {trace.verification ? (
                  <div className="mt-1 text-[12px] leading-5 text-zinc-600">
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
                      <div key={index} className="text-[11.5px] text-zinc-600">
                        {tool.state} · {tool.name} ·{" "}
                        {tool.errorCode ? errorLabel(tool.errorCode) : (tool.summary ?? "-")}
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : null}
          </Section>

          <Section title="学习审计" hint="只记动作与证据，不记正文" count={view.audit.length}>
            {view.audit.length === 0 ? (
              <Empty text="暂无审计记录。" />
            ) : (
              <div className="space-y-1.5">
                {view.audit.map((entry, index) => (
                  <div
                    key={`${entry.at}-${entry.action}-${index}`}
                    className="rounded-xl bg-white/60 px-3 py-2 ring-1 ring-black/[0.05]"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-mono text-[11.5px] text-zinc-700">{entry.action}</span>
                      <span className="text-[11.5px] tabular-nums text-zinc-500">{formatAt(entry.at)}</span>
                    </div>
                    <div className="mt-0.5 text-[12px] text-zinc-600">
                      {entry.title ?? entry.target ?? entry.reason ?? entry.turnId}
                    </div>
                    {entry.reason && (entry.title || entry.target) ? (
                      <div className="mt-0.5 text-[11.5px] text-zinc-500">{entry.reason}</div>
                    ) : null}
                  </div>
                ))}
              </div>
            )}
          </Section>

          <Section title="死信队列" hint="连续失败 5 次的整合条目，保留但不再自动消费" count={view.deadLetters.length}>
            {view.deadLetters.length === 0 ? (
              <Empty text="暂无死信条目。" />
            ) : (
              <div className="space-y-1.5">
                {view.deadLetters.map((item) => (
                  <div
                    key={item.id}
                    className="rounded-xl bg-white/60 px-3 py-2 ring-1 ring-black/[0.05]"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-mono text-[11.5px] text-zinc-700">
                        {item.type} · {item.detail ?? "-"}
                      </span>
                      <span className="text-[11.5px] tabular-nums text-zinc-500">
                        尝试 {item.attempts} 次 · {formatAt(item.createdAt)}
                      </span>
                    </div>
                    {item.lastError ? (
                      <div className="mt-0.5 break-words text-[11.5px] text-rose-700">
                        {item.lastError}
                      </div>
                    ) : null}
                    <div className="mt-1.5 flex gap-2">
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => onRetryDead(item.id)}
                        className="h-7 rounded-lg bg-white px-2.5 text-[11.5px] text-zinc-600 ring-1 ring-black/[0.08] transition hover:text-zinc-900 disabled:opacity-40"
                      >
                        重试
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => onDeleteDead(item.id)}
                        className="h-7 rounded-lg bg-white px-2.5 text-[11.5px] text-zinc-600 ring-1 ring-black/[0.08] transition hover:text-rose-700 disabled:opacity-40"
                      >
                        删除
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </Section>
        </>
      ) : null}
    </div>
  );
}

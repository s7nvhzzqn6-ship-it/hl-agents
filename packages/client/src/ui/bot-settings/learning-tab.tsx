/** Bot 自学习状态：规则、技能升级、SOUL、审计与死信；不在对话里展示学习过程。 */
import { useEffect, useState, type ReactNode } from "react";
import type { LearningConfigView, LearningView } from "@hl/protocol";
import { Toggle } from "../dialog-shell.tsx";

function formatAt(value: string): string {
  const at = new Date(value);
  return Number.isFinite(at.getTime()) ? at.toLocaleString("zh-CN", { hour12: false }) : value;
}

function Empty({ text }: { text: string }) {
  return <div className="px-1 py-3 text-[11.5px] text-zinc-500">{text}</div>;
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
          {hint ? <div className="mt-0.5 text-[11px] text-zinc-500">{hint}</div> : null}
        </div>
        {count !== undefined ? (
          <span className="text-[11px] tabular-nums text-zinc-500">{count} 条</span>
        ) : null}
      </div>
      <div className="mt-3">{children}</div>
    </section>
  );
}

export function LearningTab({
  view,
  models,
  loading,
  busy,
  error,
  onRefresh,
  onConfig,
  onRollback,
}: {
  view: LearningView | null;
  models: string[];
  loading: boolean;
  busy: boolean;
  error: string | null;
  onRefresh: () => void;
  onConfig: (patch: Partial<LearningConfigView>) => void;
  onRollback: () => void;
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
          <div className="mt-0.5 text-[11px] text-zinc-500">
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
                    <div className="mt-0.5 text-[10.5px] text-zinc-500">{hint}</div>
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
                  <div className="mt-0.5 text-[10.5px] text-zinc-500">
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
                      className="h-8 rounded-lg bg-white px-2.5 text-[11px] text-zinc-700 ring-1 ring-black/[0.08] transition hover:bg-zinc-50 disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      不限
                    </button>
                  </div>
                </div>
                <div className="min-w-0">
                  <div className="text-[12px] text-zinc-800">每日 token 预算</div>
                  <div className="mt-0.5 text-[10.5px] text-zinc-500">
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
                      className="h-8 rounded-lg bg-white px-2.5 text-[11px] text-zinc-700 ring-1 ring-black/[0.08] transition hover:bg-zinc-50 disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      不限
                    </button>
                  </div>
                </div>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-white/60 px-3 py-2.5 ring-1 ring-black/[0.05]">
                <div className="min-w-0">
                  <div className="text-[12px] text-zinc-800">复盘模型</div>
                  <div className="mt-0.5 text-[10.5px] text-zinc-500">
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
                <div className="text-[10px] text-zinc-500">{label}</div>
                <div className="mt-1 text-[17px] font-medium tabular-nums text-zinc-900">{value}</div>
              </div>
            ))}
          </div>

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
                      <span className="rounded-full bg-zinc-900/[0.06] px-2 py-0.5 text-[10px] text-zinc-600">
                        {rule.status}
                      </span>
                    </div>
                    <div className="mt-1 whitespace-pre-wrap break-words text-[11.5px] leading-5 text-zinc-700">
                      {rule.action}
                    </div>
                    <div className="mt-1.5 text-[10.5px] tabular-nums text-zinc-500">
                      证据 {rule.evidence} · 成功 {rule.successes} · 失败 {rule.failures} · 更新于{" "}
                      {formatAt(rule.lastAt)}
                    </div>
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
                    <span className="text-[10.5px] tabular-nums text-zinc-500">
                      改写 {promotion.revisions} 次 · {formatAt(promotion.at)}
                    </span>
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
                  <span className="text-[11px] text-zinc-600">确认回滚？</span>
                  <button
                    type="button"
                    onClick={() => {
                      setConfirmRollback(false);
                      onRollback();
                    }}
                    disabled={busy}
                    className="h-7 rounded-lg bg-zinc-900 px-2.5 text-[11px] text-white disabled:opacity-40"
                  >
                    确认
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmRollback(false)}
                    className="h-7 rounded-lg px-2 text-[11px] text-zinc-600 hover:text-zinc-900"
                  >
                    取消
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirmRollback(true)}
                  disabled={busy || view.soul.snapshots === 0}
                  className="h-7 rounded-lg bg-white px-2.5 text-[11px] text-zinc-700 ring-1 ring-black/[0.08] transition hover:bg-zinc-50 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  回滚最近一次
                </button>
              )}
            </div>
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
                      <span className="font-mono text-[10.5px] text-zinc-700">{entry.action}</span>
                      <span className="text-[10px] tabular-nums text-zinc-500">{formatAt(entry.at)}</span>
                    </div>
                    <div className="mt-0.5 text-[11px] text-zinc-600">
                      {entry.title ?? entry.target ?? entry.reason ?? entry.turnId}
                    </div>
                    {entry.reason && (entry.title || entry.target) ? (
                      <div className="mt-0.5 text-[10.5px] text-zinc-500">{entry.reason}</div>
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
                      <span className="font-mono text-[10.5px] text-zinc-700">
                        {item.type} · {item.detail ?? "-"}
                      </span>
                      <span className="text-[10px] tabular-nums text-zinc-500">
                        尝试 {item.attempts} 次 · {formatAt(item.createdAt)}
                      </span>
                    </div>
                    {item.lastError ? (
                      <div className="mt-0.5 break-words text-[10.5px] text-rose-700">
                        {item.lastError}
                      </div>
                    ) : null}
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

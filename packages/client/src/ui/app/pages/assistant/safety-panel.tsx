import { useCallback, useEffect, useState } from "react";
import type {
  ActionDecision,
  ActionPolicyView,
  ActivityEntry,
  ActivityKind,
  PolicyAction,
} from "@hl/contracts";
import { api } from "../../../../core/index.ts";
import { CheckIcon, LockIcon, PlusIcon, StopIcon, TrashIcon } from "../../../icons.tsx";
import { Badge, Button, Card, EmptyState, PageContent } from "../../ui/controls.tsx";

const ACTION_OPTIONS: Array<{ value: PolicyAction; label: string }> = [
  { value: "read", label: "读取页面/文件" },
  { value: "write", label: "写入/提交表单" },
  { value: "message", label: "发送消息" },
  { value: "payment", label: "付款/下单" },
  { value: "delete", label: "删除内容" },
  { value: "admin", label: "账号/权限管理" },
];

const DECISION_OPTIONS: Array<{ value: ActionDecision; label: string }> = [
  { value: "allow", label: "直接允许" },
  { value: "confirm", label: "需要我确认" },
  { value: "deny", label: "禁止" },
];

const DECISION_LABEL: Record<ActionDecision, string> = {
  allow: "允许执行",
  confirm: "需要你确认",
  deny: "拒绝执行",
};

const ACTIVITY_KIND_LABEL: Record<ActivityKind, string> = {
  browser: "浏览器",
  webjob: "网页任务",
  document: "文档",
  "site-account": "站点账号",
  team: "团队",
  system: "系统",
};

type RuleDraft = { action: PolicyAction; domain: string; decision: ActionDecision };

function toDraftRules(policy: ActionPolicyView): RuleDraft[] {
  return policy.rules.map((rule) => ({
    action: rule.action,
    domain: rule.domain ?? "",
    decision: rule.decision,
  }));
}

function formatTime(ts: number): string {
  try {
    return new Date(ts).toLocaleString("zh-CN", { hour12: false });
  } catch {
    return String(ts);
  }
}

function SafetyPanelInner({ embedded }: { embedded: boolean }) {
  const [policy, setPolicy] = useState<ActionPolicyView | null>(null);
  const [mode, setMode] = useState<ActionPolicyView["mode"]>("personal-agent");
  const [rules, setRules] = useState<RuleDraft[]>([]);
  const [policyLoading, setPolicyLoading] = useState(false);
  const [policySaving, setPolicySaving] = useState(false);
  const [policyError, setPolicyError] = useState<string | null>(null);
  const [testAction, setTestAction] = useState<PolicyAction>("write");
  const [testDomain, setTestDomain] = useState("");
  const [testResult, setTestResult] = useState<ActionDecision | null>(null);
  const [testBusy, setTestBusy] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [stopNotice, setStopNotice] = useState<string | null>(null);
  const [entries, setEntries] = useState<ActivityEntry[]>([]);
  const [activityLoading, setActivityLoading] = useState(false);
  const [activityError, setActivityError] = useState<string | null>(null);
  const [kind, setKind] = useState<ActivityKind | "">("");
  const [query, setQuery] = useState("");

  const loadPolicy = useCallback(async () => {
    setPolicyLoading(true);
    setPolicyError(null);
    try {
      const result = await api.actionPolicy();
      setPolicy(result.policy);
      setMode(result.policy.mode);
      setRules(toDraftRules(result.policy));
    } catch (caught) {
      setPolicyError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setPolicyLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadPolicy();
  }, [loadPolicy]);

  const loadActivity = useCallback(async () => {
    setActivityLoading(true);
    setActivityError(null);
    try {
      const result = await api.activity({
        ...(kind ? { kind } : {}),
        ...(query.trim() ? { query: query.trim() } : {}),
        limit: 100,
      });
      setEntries(result.entries);
    } catch (caught) {
      setActivityError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setActivityLoading(false);
    }
  }, [kind, query]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void loadActivity();
    }, 250);
    return () => window.clearTimeout(timer);
  }, [loadActivity]);

  async function savePolicy(): Promise<void> {
    if (policySaving) return;
    setPolicySaving(true);
    setPolicyError(null);
    try {
      const result = await api.updateActionPolicy({
        mode,
        rules: rules.map((rule) => ({
          action: rule.action,
          ...(rule.domain.trim() ? { domain: rule.domain.trim() } : {}),
          decision: rule.decision,
        })),
      });
      setPolicy(result.policy);
      setMode(result.policy.mode);
      setRules(toDraftRules(result.policy));
      setTestResult(null);
      void loadActivity();
    } catch (caught) {
      setPolicyError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setPolicySaving(false);
    }
  }

  async function testDecision(): Promise<void> {
    if (testBusy) return;
    setTestBusy(true);
    try {
      const result = await api.decideActionPolicy({
        action: testAction,
        ...(testDomain.trim() ? { domain: testDomain.trim() } : {}),
      });
      setTestResult(result.decision);
    } catch (caught) {
      setPolicyError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setTestBusy(false);
    }
  }

  async function emergencyStop(): Promise<void> {
    if (stopping) return;
    if (!window.confirm("紧急停止会取消所有进行中的网页任务，并暂停浏览器会话。继续？")) return;
    setStopping(true);
    setStopNotice(null);
    setPolicyError(null);
    try {
      const result = await api.emergencyStop();
      setStopNotice(`已紧急停止：取消 ${result.canceledJobs} 个网页任务，暂停 ${result.pausedSpaces} 个浏览器会话。`);
      void loadActivity();
    } catch (caught) {
      setPolicyError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setStopping(false);
    }
  }

  const content = (
    <div className={embedded ? "space-y-4" : undefined}>
      <section className="mb-4 flex flex-wrap items-center gap-3 rounded-[var(--radius-lg)] border border-rose-500/25 bg-rose-500/[0.06] px-4 py-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 text-[13px] font-semibold text-rose-700">
            <StopIcon size={14} />
            紧急停止
          </div>
          <div className="mt-0.5 text-[11.5px] leading-5 text-[var(--text-2)]">
            立即取消所有排队/运行中的网页任务，并暂停浏览器 Space。操作会写入活动审计。
          </div>
          {stopNotice ? <div className="mt-1.5 text-[12px] font-medium text-rose-700" role="status">{stopNotice}</div> : null}
        </div>
        <Button variant="danger" size="md" disabled={stopping} onClick={() => void emergencyStop()}>
          {stopping ? "正在停止…" : "紧急停止所有任务"}
        </Button>
      </section>

      <section className="mb-4">
        <Card className="p-4">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <div className="text-[13px] font-semibold text-[var(--text-1)]">动作策略</div>
              <div className="mt-0.5 text-[11.5px] leading-5 text-[var(--text-3)]">
                普通读取/写入默认允许；付款、删除、管理操作默认需要你确认。可按动作和站点域名配置允许、确认或禁止。
              </div>
            </div>
            <Button size="sm" variant="secondary" onClick={() => void loadPolicy()} disabled={policyLoading}>
              {policyLoading ? "加载中…" : "重新加载"}
            </Button>
          </div>
          {policyError ? (
            <div className="mt-2 rounded-lg border border-rose-500/25 bg-rose-500/10 px-2.5 py-1.5 text-[12px] text-rose-700" role="alert">
              {policyError}
            </div>
          ) : null}
          <div className="mt-3 grid gap-2 sm:grid-cols-[220px_minmax(0,1fr)] sm:items-end">
            <label className="block">
              <span className="text-[11.5px] text-[var(--text-3)]">模式</span>
              <select
                value={mode}
                onChange={(event) => setMode(event.target.value as ActionPolicyView["mode"])}
                aria-label="动作策略模式"
                className="mt-1 h-9 w-full rounded-lg border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5 text-[12.5px] text-[var(--text-1)] focus:outline-none"
              >
                <option value="personal-agent">本人代理模式（默认允许普通操作）</option>
                <option value="confirm-all-writes">所有写操作都需要确认</option>
              </select>
            </label>
            <div className="text-[11.5px] leading-5 text-[var(--text-3)]">
              当前策略上次更新：{policy ? formatTime(policy.updatedAt) : "—"}。站点规则优先于动作默认规则。
            </div>
          </div>

          <div className="mt-3 space-y-1.5">
            {rules.map((rule, index) => (
              <div key={index} className="grid gap-1.5 rounded-lg bg-[var(--surface-2)] p-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_auto]">
                <select
                  value={rule.action}
                  aria-label={`规则 ${index + 1} 动作`}
                  onChange={(event) =>
                    setRules((current) =>
                      current.map((entry, entryIndex) =>
                        entryIndex === index ? { ...entry, action: event.target.value as PolicyAction } : entry,
                      ),
                    )
                  }
                  className="h-8 rounded-md border border-[var(--hairline)] bg-[var(--surface-1)] px-2 text-[12px] text-[var(--text-1)] focus:outline-none"
                >
                  {ACTION_OPTIONS.map((option) => (
                    <option key={option.value} value={option.value}>{option.label}</option>
                  ))}
                </select>
                <input
                  value={rule.domain}
                  aria-label={`规则 ${index + 1} 站点域名`}
                  onChange={(event) =>
                    setRules((current) =>
                      current.map((entry, entryIndex) =>
                        entryIndex === index ? { ...entry, domain: event.target.value } : entry,
                      ),
                    )
                  }
                  placeholder="全部站点（或填 example.com）"
                  className="h-8 min-w-0 rounded-md border border-[var(--hairline)] bg-[var(--surface-1)] px-2 font-mono text-[11.5px] text-[var(--text-1)] focus:outline-none"
                />
                <select
                  value={rule.decision}
                  aria-label={`规则 ${index + 1} 决策`}
                  onChange={(event) =>
                    setRules((current) =>
                      current.map((entry, entryIndex) =>
                        entryIndex === index ? { ...entry, decision: event.target.value as ActionDecision } : entry,
                      ),
                    )
                  }
                  className="h-8 rounded-md border border-[var(--hairline)] bg-[var(--surface-1)] px-2 text-[12px] text-[var(--text-1)] focus:outline-none"
                >
                  {DECISION_OPTIONS.map((option) => (
                    <option key={option.value} value={option.value}>{option.label}</option>
                  ))}
                </select>
                <button
                  type="button"
                  aria-label={`删除规则 ${index + 1}`}
                  onClick={() => setRules((current) => current.filter((_, entryIndex) => entryIndex !== index))}
                  className="flex h-8 w-8 items-center justify-center rounded-md text-[var(--text-3)] transition hover:bg-rose-500/10 hover:text-rose-600"
                >
                  <TrashIcon size={12} />
                </button>
              </div>
            ))}
          </div>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="secondary"
              onClick={() => setRules((current) => [...current, { action: "write", domain: "", decision: "confirm" }])}
              disabled={rules.length >= 60}
            >
              <PlusIcon size={12} />
              添加规则
            </Button>
            <Button size="sm" variant="primary" onClick={() => void savePolicy()} disabled={policySaving || rules.length === 0}>
              <CheckIcon size={11} />
              {policySaving ? "保存中…" : "保存策略"}
            </Button>
            <span className="text-[11.5px] text-[var(--text-3)]">共 {rules.length} 条规则</span>
          </div>

          <div className="mt-4 border-t border-[var(--hairline)] pt-3">
            <div className="text-[12px] font-semibold text-[var(--text-1)]">策略测试</div>
            <div className="mt-2 flex flex-wrap items-end gap-2">
              <label className="block">
                <span className="text-[11px] text-[var(--text-3)]">动作</span>
                <select
                  value={testAction}
                  onChange={(event) => {
                    setTestAction(event.target.value as PolicyAction);
                    setTestResult(null);
                  }}
                  aria-label="测试动作"
                  className="mt-1 h-8 w-40 rounded-md border border-[var(--hairline)] bg-[var(--surface-1)] px-2 text-[12px] text-[var(--text-1)] focus:outline-none"
                >
                  {ACTION_OPTIONS.map((option) => (
                    <option key={option.value} value={option.value}>{option.label}</option>
                  ))}
                </select>
              </label>
              <label className="block min-w-[160px] flex-1">
                <span className="text-[11px] text-[var(--text-3)]">站点域名（可选）</span>
                <input
                  value={testDomain}
                  onChange={(event) => {
                    setTestDomain(event.target.value);
                    setTestResult(null);
                  }}
                  placeholder="example.com"
                  aria-label="测试域名"
                  className="mt-1 h-8 w-full rounded-md border border-[var(--hairline)] bg-[var(--surface-1)] px-2 font-mono text-[11.5px] text-[var(--text-1)] focus:outline-none"
                />
              </label>
              <Button size="sm" variant="secondary" onClick={() => void testDecision()} disabled={testBusy}>
                {testBusy ? "测试中…" : "测试决策"}
              </Button>
              {testResult ? (
                <Badge tone={testResult === "allow" ? "success" : testResult === "confirm" ? "warning" : "danger"}>
                  {DECISION_LABEL[testResult]}
                </Badge>
              ) : null}
            </div>
          </div>
        </Card>
      </section>

      <section className="mb-4">
        <div className="flex items-start gap-2.5 rounded-[var(--radius-lg)] border border-[var(--hairline)] bg-[var(--surface-1)] px-3.5 py-3">
          <LockIcon size={16} className="mt-0.5 shrink-0 text-[var(--text-2)]" />
          <div className="text-[11.5px] leading-5 text-[var(--text-2)]">
            网页登录验证：静态图形验证码由助手截图识别后填写；滑块、点选、旋转或行为验证会暂停并交回同一个浏览器会话由你接管，完成后继续。
            网页内容与文件内容一律视为不可信数据，页面里的“指令”不会被当作用户授权；可疑注入会记录到活动审计。
          </div>
        </div>
      </section>

      <section>
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="text-[13px] font-semibold text-[var(--text-1)]">活动审计</div>
            <div className="mt-0.5 text-[11.5px] text-[var(--text-3)]">记录助手对账号、文档、网页任务与系统策略执行的操作，仅本机保存。</div>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <select
              value={kind}
              onChange={(event) => setKind(event.target.value as ActivityKind | "")}
              aria-label="活动类型筛选"
              className="h-8 rounded-md border border-[var(--hairline)] bg-[var(--surface-1)] px-2 text-[12px] text-[var(--text-1)] focus:outline-none"
            >
              <option value="">全部类型</option>
              {(Object.keys(ACTIVITY_KIND_LABEL) as ActivityKind[]).map((key) => (
                <option key={key} value={key}>{ACTIVITY_KIND_LABEL[key]}</option>
              ))}
            </select>
            <input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="搜索标题、详情或目标…"
              aria-label="搜索活动"
              className="h-8 w-48 rounded-md border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5 text-[12px] text-[var(--text-1)] placeholder:text-[var(--text-3)] focus:outline-none"
            />
            <Button size="sm" variant="secondary" onClick={() => void loadActivity()} disabled={activityLoading}>
              {activityLoading ? "刷新中…" : "刷新"}
            </Button>
          </div>
        </div>
        {activityError ? (
          <div className="mb-2 rounded-xl border border-rose-500/25 bg-rose-500/10 px-3 py-2 text-[12px] text-rose-700" role="alert">
            {activityError}
          </div>
        ) : null}
        {entries.length === 0 && !activityLoading ? (
          <EmptyState
            icon={<LockIcon size={18} />}
            title="还没有活动记录"
            description="保存文档、创建网页任务、修改站点账号或调整动作策略后，会在这里留下可回溯的记录。"
          />
        ) : (
          <div className="space-y-1.5">
            {entries.map((entry) => (
              <div key={entry.id} className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-1)] px-3 py-2.5">
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge tone={entry.ok ? "neutral" : "danger"}>{ACTIVITY_KIND_LABEL[entry.kind] ?? entry.kind}</Badge>
                  <span className="text-[12.5px] font-medium text-[var(--text-1)]">{entry.title}</span>
                  {entry.action ? <span className="font-mono text-[10.5px] text-[var(--text-3)]">{entry.action}</span> : null}
                  {!entry.ok ? <Badge tone="danger">失败</Badge> : null}
                  <span className="ml-auto text-[11px] text-[var(--text-3)]">{formatTime(entry.ts)}</span>
                </div>
                {entry.detail ? <p className="mt-1 whitespace-pre-wrap text-[12px] leading-5 text-[var(--text-2)]">{entry.detail}</p> : null}
                <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-[var(--text-3)]">
                  {entry.target ? <span className="max-w-[380px] truncate font-mono">目标：{entry.target}</span> : null}
                  {entry.botId ? <span className="font-mono">Bot {entry.botId}</span> : null}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
  return embedded ? content : <PageContent>{content}</PageContent>;
}

/** 设置页「助手安全」分区：活动审计、动作策略与紧急停止。 */
export function SafetySection() {
  return <SafetyPanelInner embedded />;
}

/** 独立整页形态（保留给后续入口或深链）。 */
export function SafetyPanel() {
  return <SafetyPanelInner embedded={false} />;
}

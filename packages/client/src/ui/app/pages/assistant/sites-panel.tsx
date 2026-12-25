import { useCallback, useEffect, useState } from "react";
import type {
  BrowserSiteAccountView,
  BotSummary,
  SitePlaybookStep,
  SitePlaybookView,
} from "@hl/contracts";
import { api } from "../../../../core/index.ts";
import { CheckIcon, KeyIcon, LinkIcon, PlusIcon, TrashIcon, XIcon } from "../../../icons.tsx";
import { Badge, Button, Card, EmptyState, PageContent } from "../../ui/controls.tsx";

type AccountDraft = {
  botId: string;
  domain: string;
  siteName: string;
  loginUrl: string;
  username: string;
  passwordRef: string;
  totpRef: string;
  notes: string;
};

type PlaybookDraft = {
  domain: string;
  name: string;
  loginType: NonNullable<SitePlaybookView["loginType"]> | "";
  risk: SitePlaybookView["risk"];
  notes: string;
  stepsText: string;
};

function emptyAccount(botId: string): AccountDraft {
  return {
    botId,
    domain: "",
    siteName: "",
    loginUrl: "",
    username: "",
    passwordRef: "",
    totpRef: "",
    notes: "",
  };
}

function emptyPlaybook(): PlaybookDraft {
  return { domain: "", name: "", loginType: "password", risk: "read", notes: "", stepsText: "" };
}

function accountToDraft(account: BrowserSiteAccountView): AccountDraft {
  return {
    botId: account.botId,
    domain: account.domain,
    siteName: account.siteName,
    loginUrl: account.loginUrl ?? "",
    username: account.username ?? "",
    passwordRef: account.passwordRef ?? "",
    totpRef: account.totpRef ?? "",
    notes: account.notes ?? "",
  };
}

function playbookToDraft(playbook: SitePlaybookView): PlaybookDraft {
  return {
    domain: playbook.domain,
    name: playbook.name,
    loginType: playbook.loginType ?? "",
    risk: playbook.risk,
    notes: playbook.notes ?? "",
    stepsText: playbook.steps
      .map((step) => [step.title, step.detail ?? "", step.selector ?? ""].join(" | ").replace(/\s*\|\s*$/, ""))
      .join("\n"),
  };
}

function parsePlaybookSteps(raw: string): SitePlaybookStep[] {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 50)
    .map((line) => {
      const [title = "", detail = "", selector = ""] = line.split("|").map((part) => part.trim());
      return {
        title,
        ...(detail ? { detail } : {}),
        ...(selector ? { selector } : {}),
      };
    })
    .filter((step) => step.title);
}

function formatTime(ts: number): string {
  try {
    return new Date(ts).toLocaleString("zh-CN", { hour12: false });
  } catch {
    return String(ts);
  }
}

export function SitesPanel({
  bots,
  activeBotId,
}: {
  bots: BotSummary[];
  activeBotId: string;
}) {
  const [accounts, setAccounts] = useState<BrowserSiteAccountView[]>([]);
  const [playbooks, setPlaybooks] = useState<SitePlaybookView[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [accountOpen, setAccountOpen] = useState(false);
  const [accountEditId, setAccountEditId] = useState<string | null>(null);
  const [accountDraft, setAccountDraft] = useState<AccountDraft>(() => emptyAccount(activeBotId));
  const [playbookOpen, setPlaybookOpen] = useState(false);
  const [playbookEditId, setPlaybookEditId] = useState<string | null>(null);
  const [playbookDraft, setPlaybookDraft] = useState<PlaybookDraft>(emptyPlaybook);

  const load = useCallback(async () => {
    setBusy("load");
    setError(null);
    try {
      const [accountView, playbookView] = await Promise.all([
        api.siteAccounts(),
        api.sitePlaybooks(),
      ]);
      setAccounts(accountView.accounts);
      setPlaybooks(playbookView.playbooks);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(null);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  function openNewAccount(): void {
    setAccountEditId(null);
    setAccountDraft(emptyAccount(activeBotId));
    setAccountOpen(true);
  }

  function openEditAccount(account: BrowserSiteAccountView): void {
    setAccountEditId(account.id);
    setAccountDraft(accountToDraft(account));
    setAccountOpen(true);
  }

  async function saveAccount(): Promise<void> {
    if (busy) return;
    if (!accountDraft.domain.trim()) {
      setError("请填写站点域名");
      return;
    }
    setBusy("account");
    setError(null);
    try {
      const payload = {
        botId: accountDraft.botId,
        domain: accountDraft.domain.trim(),
        siteName: accountDraft.siteName.trim(),
        loginUrl: accountDraft.loginUrl.trim(),
        username: accountDraft.username.trim(),
        passwordRef: accountDraft.passwordRef.trim(),
        totpRef: accountDraft.totpRef.trim(),
        notes: accountDraft.notes.trim(),
      };
      if (accountEditId) await api.updateSiteAccount(accountEditId, payload);
      else await api.saveSiteAccount(payload);
      setAccountOpen(false);
      setAccountEditId(null);
      setAccountDraft(emptyAccount(activeBotId));
      await load();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(null);
    }
  }

  async function removeAccount(account: BrowserSiteAccountView): Promise<void> {
    if (busy) return;
    if (!window.confirm(`删除站点账号「${account.siteName}」？`)) return;
    setBusy("account-del");
    setError(null);
    try {
      await api.deleteSiteAccount(account.id);
      await load();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(null);
    }
  }

  function openNewPlaybook(): void {
    setPlaybookEditId(null);
    setPlaybookDraft(emptyPlaybook());
    setPlaybookOpen(true);
  }

  function openEditPlaybook(playbook: SitePlaybookView): void {
    setPlaybookEditId(playbook.id);
    setPlaybookDraft(playbookToDraft(playbook));
    setPlaybookOpen(true);
  }

  async function savePlaybook(): Promise<void> {
    if (busy) return;
    if (!playbookDraft.domain.trim() || !playbookDraft.name.trim()) {
      setError("请填写站点域名与手册名称");
      return;
    }
    setBusy("playbook");
    setError(null);
    try {
      await api.saveSitePlaybook({
        ...(playbookEditId ? { id: playbookEditId } : {}),
        domain: playbookDraft.domain.trim(),
        name: playbookDraft.name.trim(),
        risk: playbookDraft.risk,
        ...(playbookDraft.loginType ? { loginType: playbookDraft.loginType } : {}),
        ...(playbookDraft.notes.trim() ? { notes: playbookDraft.notes.trim() } : {}),
        steps: parsePlaybookSteps(playbookDraft.stepsText),
      });
      setPlaybookOpen(false);
      setPlaybookEditId(null);
      setPlaybookDraft(emptyPlaybook());
      await load();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(null);
    }
  }

  async function removePlaybook(playbook: SitePlaybookView): Promise<void> {
    if (busy) return;
    if (!window.confirm(`删除站点手册「${playbook.name}」？`)) return;
    setBusy("playbook-del");
    setError(null);
    try {
      await api.deleteSitePlaybook(playbook.id);
      await load();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(null);
    }
  }

  return (
    <PageContent>
      {error ? (
        <div className="mb-3 rounded-xl border border-rose-500/25 bg-rose-500/10 px-3 py-2 text-[12px] text-rose-700" role="alert">
          {error}
        </div>
      ) : null}

      <section className="mb-6">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="text-[13px] font-semibold text-[var(--text-1)]">站点账号</div>
            <div className="mt-0.5 text-[11.5px] leading-5 text-[var(--text-3)]">
              只保存域名、用户名与 Vault 引用（vault://…），不保存明文密码；浏览器登录态由 Space 持久化。
            </div>
          </div>
          <div className="flex items-center gap-1.5">
            <Button size="sm" variant="secondary" onClick={() => void load()} disabled={busy !== null}>
              {busy === "load" ? "刷新中…" : "刷新"}
            </Button>
            <Button size="sm" variant="primary" onClick={openNewAccount}>
              <PlusIcon size={13} />
              新增站点账号
            </Button>
          </div>
        </div>

        {accountOpen ? (
          <Card className="mb-3 p-4">
            <div className="flex items-center justify-between">
              <div className="text-[13px] font-semibold text-[var(--text-1)]">
                {accountEditId ? "编辑站点账号" : "新增站点账号"}
              </div>
              <button
                type="button"
                aria-label="关闭站点账号表单"
                onClick={() => {
                  setAccountOpen(false);
                  setAccountEditId(null);
                }}
                className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--text-3)] hover:bg-[var(--surface-2)]"
              >
                <XIcon size={12} />
              </button>
            </div>
            <div className="mt-3 grid gap-2 sm:grid-cols-2">
              <label className="block">
                <span className="text-[11.5px] text-[var(--text-3)]">归属 Bot</span>
                <select
                  value={accountDraft.botId}
                  onChange={(event) => setAccountDraft((prev) => ({ ...prev, botId: event.target.value }))}
                  aria-label="站点账号归属 Bot"
                  className="mt-1 h-9 w-full rounded-lg border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5 text-[12.5px] text-[var(--text-1)] focus:outline-none"
                >
                  {bots.map((bot) => (
                    <option key={bot.id} value={bot.id}>{bot.name}（{bot.id}）</option>
                  ))}
                </select>
              </label>
              <label className="block">
                <span className="text-[11.5px] text-[var(--text-3)]">域名</span>
                <input
                  value={accountDraft.domain}
                  onChange={(event) => setAccountDraft((prev) => ({ ...prev, domain: event.target.value }))}
                  placeholder="example.com"
                  aria-label="站点账号域名"
                  className="mt-1 h-9 w-full rounded-lg border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5 font-mono text-[12px] text-[var(--text-1)] focus:outline-none"
                />
              </label>
              <label className="block">
                <span className="text-[11.5px] text-[var(--text-3)]">站点名称</span>
                <input
                  value={accountDraft.siteName}
                  onChange={(event) => setAccountDraft((prev) => ({ ...prev, siteName: event.target.value }))}
                  placeholder="例如：医院预约"
                  aria-label="站点名称"
                  className="mt-1 h-9 w-full rounded-lg border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5 text-[12.5px] text-[var(--text-1)] focus:outline-none"
                />
              </label>
              <label className="block">
                <span className="text-[11.5px] text-[var(--text-3)]">登录页 URL（可选）</span>
                <input
                  value={accountDraft.loginUrl}
                  onChange={(event) => setAccountDraft((prev) => ({ ...prev, loginUrl: event.target.value }))}
                  placeholder="https://example.com/login"
                  aria-label="站点登录页"
                  className="mt-1 h-9 w-full rounded-lg border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5 font-mono text-[12px] text-[var(--text-1)] focus:outline-none"
                />
              </label>
              <label className="block">
                <span className="text-[11.5px] text-[var(--text-3)]">用户名（可选）</span>
                <input
                  value={accountDraft.username}
                  onChange={(event) => setAccountDraft((prev) => ({ ...prev, username: event.target.value }))}
                  aria-label="站点用户名"
                  className="mt-1 h-9 w-full rounded-lg border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5 text-[12.5px] text-[var(--text-1)] focus:outline-none"
                />
              </label>
              <label className="block">
                <span className="text-[11.5px] text-[var(--text-3)]">密码 Vault 引用（可选）</span>
                <input
                  value={accountDraft.passwordRef}
                  onChange={(event) => setAccountDraft((prev) => ({ ...prev, passwordRef: event.target.value }))}
                  placeholder="vault://…"
                  aria-label="密码 Vault 引用"
                  className="mt-1 h-9 w-full rounded-lg border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5 font-mono text-[12px] text-[var(--text-1)] focus:outline-none"
                />
              </label>
              <label className="block">
                <span className="text-[11.5px] text-[var(--text-3)]">TOTP Vault 引用（可选）</span>
                <input
                  value={accountDraft.totpRef}
                  onChange={(event) => setAccountDraft((prev) => ({ ...prev, totpRef: event.target.value }))}
                  placeholder="vault://…"
                  aria-label="TOTP Vault 引用"
                  className="mt-1 h-9 w-full rounded-lg border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5 font-mono text-[12px] text-[var(--text-1)] focus:outline-none"
                />
              </label>
              <label className="block sm:col-span-2">
                <span className="text-[11.5px] text-[var(--text-3)]">备注（可选）</span>
                <input
                  value={accountDraft.notes}
                  onChange={(event) => setAccountDraft((prev) => ({ ...prev, notes: event.target.value }))}
                  aria-label="站点账号备注"
                  className="mt-1 h-9 w-full rounded-lg border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5 text-[12.5px] text-[var(--text-1)] focus:outline-none"
                />
              </label>
            </div>
            <div className="mt-3 flex justify-end gap-2">
              <Button size="sm" variant="ghost" onClick={() => setAccountOpen(false)}>取消</Button>
              <Button size="sm" variant="primary" onClick={() => void saveAccount()} disabled={busy !== null}>
                <CheckIcon size={11} />
                {busy === "account" ? "保存中…" : "保存账号"}
              </Button>
            </div>
          </Card>
        ) : null}

        {accounts.length === 0 ? (
          <EmptyState
            icon={<KeyIcon size={18} />}
            title="还没有站点账号"
            description="记录常用站点的用户名和 Vault 引用，助手登录时就知道去哪个站、用哪个账号。"
            action={<Button variant="primary" onClick={openNewAccount}><PlusIcon size={13} />新增站点账号</Button>}
          />
        ) : (
          <div className="grid gap-2 md:grid-cols-2">
            {accounts.map((account) => (
              <Card key={account.id} className="p-3.5">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate text-[13px] font-semibold text-[var(--text-1)]">{account.siteName}</span>
                      <Badge tone="neutral">{account.domain}</Badge>
                      <span className="font-mono text-[10.5px] text-[var(--text-3)]">Bot {account.botId}</span>
                    </div>
                    {account.loginUrl ? (
                      <div className="mt-1 truncate font-mono text-[11px] text-[var(--text-3)]">{account.loginUrl}</div>
                    ) : null}
                    {account.username ? (
                      <div className="mt-1 text-[12px] text-[var(--text-2)]">用户名：{account.username}</div>
                    ) : null}
                    <div className="mt-1.5 flex flex-wrap gap-1.5 text-[11px] text-[var(--text-3)]">
                      {account.passwordRef ? (
                        <span className="rounded-full bg-[var(--surface-2)] px-2 py-0.5 font-mono">密码引用已配置</span>
                      ) : null}
                      {account.totpRef ? (
                        <span className="rounded-full bg-[var(--surface-2)] px-2 py-0.5 font-mono">TOTP 引用已配置</span>
                      ) : null}
                      {!account.passwordRef && !account.totpRef ? <span>未配置凭证引用</span> : null}
                    </div>
                    {account.notes ? <p className="mt-1.5 text-[11.5px] leading-4 text-[var(--text-3)]">{account.notes}</p> : null}
                    <div className="mt-1.5 text-[10.5px] text-[var(--text-3)]">更新 {formatTime(account.updatedAt)}</div>
                  </div>
                  <div className="flex shrink-0 flex-col gap-1">
                    <Button size="sm" variant="secondary" onClick={() => openEditAccount(account)}>编辑</Button>
                    <Button size="sm" variant="ghost" onClick={() => void removeAccount(account)} disabled={busy !== null}>
                      <TrashIcon size={12} />
                    </Button>
                  </div>
                </div>
              </Card>
            ))}
          </div>
        )}
      </section>

      <section>
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="text-[13px] font-semibold text-[var(--text-1)]">站点操作手册</div>
            <div className="mt-0.5 text-[11.5px] leading-5 text-[var(--text-3)]">
              沉淀某个站点的登录方式、常用步骤与风险提示，下次同站点任务复用。
            </div>
          </div>
          <Button size="sm" variant="primary" onClick={openNewPlaybook}>
            <PlusIcon size={13} />
            新增站点手册
          </Button>
        </div>

        {playbookOpen ? (
          <Card className="mb-3 p-4">
            <div className="flex items-center justify-between">
              <div className="text-[13px] font-semibold text-[var(--text-1)]">
                {playbookEditId ? "编辑站点手册" : "新增站点手册"}
              </div>
              <button
                type="button"
                aria-label="关闭站点手册表单"
                onClick={() => {
                  setPlaybookOpen(false);
                  setPlaybookEditId(null);
                }}
                className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--text-3)] hover:bg-[var(--surface-2)]"
              >
                <XIcon size={12} />
              </button>
            </div>
            <div className="mt-3 grid gap-2 sm:grid-cols-2">
              <label className="block">
                <span className="text-[11.5px] text-[var(--text-3)]">域名</span>
                <input
                  value={playbookDraft.domain}
                  onChange={(event) => setPlaybookDraft((prev) => ({ ...prev, domain: event.target.value }))}
                  placeholder="example.com"
                  aria-label="手册站点域名"
                  className="mt-1 h-9 w-full rounded-lg border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5 font-mono text-[12px] text-[var(--text-1)] focus:outline-none"
                />
              </label>
              <label className="block">
                <span className="text-[11.5px] text-[var(--text-3)]">手册名称</span>
                <input
                  value={playbookDraft.name}
                  onChange={(event) => setPlaybookDraft((prev) => ({ ...prev, name: event.target.value }))}
                  placeholder="例如：预约挂号流程"
                  aria-label="站点手册名称"
                  className="mt-1 h-9 w-full rounded-lg border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5 text-[12.5px] text-[var(--text-1)] focus:outline-none"
                />
              </label>
              <label className="block">
                <span className="text-[11.5px] text-[var(--text-3)]">登录方式</span>
                <select
                  value={playbookDraft.loginType}
                  onChange={(event) => setPlaybookDraft((prev) => ({ ...prev, loginType: event.target.value as PlaybookDraft["loginType"] }))}
                  aria-label="手册登录方式"
                  className="mt-1 h-9 w-full rounded-lg border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5 text-[12.5px] text-[var(--text-1)] focus:outline-none"
                >
                  <option value="">未知</option>
                  <option value="password">密码</option>
                  <option value="sms">短信验证码</option>
                  <option value="email">邮箱验证码</option>
                  <option value="totp">TOTP 验证器</option>
                  <option value="qr">扫码登录</option>
                  <option value="unknown">其他</option>
                </select>
              </label>
              <label className="block">
                <span className="text-[11.5px] text-[var(--text-3)]">风险等级</span>
                <select
                  value={playbookDraft.risk}
                  onChange={(event) => setPlaybookDraft((prev) => ({ ...prev, risk: event.target.value as PlaybookDraft["risk"] }))}
                  aria-label="手册风险等级"
                  className="mt-1 h-9 w-full rounded-lg border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5 text-[12.5px] text-[var(--text-1)] focus:outline-none"
                >
                  <option value="read">只读</option>
                  <option value="write">写入/提交</option>
                  <option value="admin">管理操作</option>
                </select>
              </label>
              <label className="block sm:col-span-2">
                <span className="text-[11.5px] text-[var(--text-3)]">备注</span>
                <input
                  value={playbookDraft.notes}
                  onChange={(event) => setPlaybookDraft((prev) => ({ ...prev, notes: event.target.value }))}
                  aria-label="手册备注"
                  className="mt-1 h-9 w-full rounded-lg border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5 text-[12.5px] text-[var(--text-1)] focus:outline-none"
                />
              </label>
              <label className="block sm:col-span-2">
                <span className="text-[11.5px] text-[var(--text-3)]">步骤（每行一步：标题 | 说明 | 选择器，后两项可选）</span>
                <textarea
                  value={playbookDraft.stepsText}
                  onChange={(event) => setPlaybookDraft((prev) => ({ ...prev, stepsText: event.target.value }))}
                  rows={4}
                  placeholder={"打开登录页 | https://example.com/login\n输入用户名密码 | 使用 Vault 引用"}
                  aria-label="手册步骤"
                  className="mt-1 w-full resize-y rounded-lg border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5 py-2 font-mono text-[12px] leading-5 text-[var(--text-1)] focus:outline-none"
                />
              </label>
            </div>
            <div className="mt-3 flex justify-end gap-2">
              <Button size="sm" variant="ghost" onClick={() => setPlaybookOpen(false)}>取消</Button>
              <Button size="sm" variant="primary" onClick={() => void savePlaybook()} disabled={busy !== null}>
                <CheckIcon size={11} />
                {busy === "playbook" ? "保存中…" : "保存手册"}
              </Button>
            </div>
          </Card>
        ) : null}

        {playbooks.length === 0 ? (
          <EmptyState
            icon={<LinkIcon size={18} />}
            title="还没有站点手册"
            description="把常用站点的登录方式与操作步骤记下来，下次同类任务可以直接复用。"
            action={<Button variant="primary" onClick={openNewPlaybook}><PlusIcon size={13} />新增站点手册</Button>}
          />
        ) : (
          <div className="space-y-2">
            {playbooks.map((playbook) => (
              <Card key={playbook.id} className="p-3.5">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-[13px] font-semibold text-[var(--text-1)]">{playbook.name}</span>
                      <Badge tone="neutral">{playbook.domain}</Badge>
                      {playbook.loginType ? <Badge tone="neutral">{playbook.loginType}</Badge> : null}
                      <Badge tone={playbook.risk === "read" ? "success" : playbook.risk === "write" ? "warning" : "danger"}>
                        {playbook.risk === "read" ? "只读" : playbook.risk === "write" ? "需写入" : "管理"}
                      </Badge>
                      <span className="text-[11px] text-[var(--text-3)]">使用 {playbook.usageCount} 次</span>
                    </div>
                    {playbook.notes ? <p className="mt-1 text-[12px] leading-5 text-[var(--text-2)]">{playbook.notes}</p> : null}
                    {playbook.steps.length > 0 ? (
                      <ol className="mt-2 space-y-1">
                        {playbook.steps.map((step, index) => (
                          <li key={index} className="rounded-lg bg-[var(--surface-2)] px-2.5 py-1.5 text-[11.5px] text-[var(--text-2)]">
                            <span className="font-medium text-[var(--text-1)]">{index + 1}. {step.title}</span>
                            {step.detail ? <span className="ml-2 text-[var(--text-3)]">{step.detail}</span> : null}
                          </li>
                        ))}
                      </ol>
                    ) : null}
                    <div className="mt-1.5 text-[10.5px] text-[var(--text-3)]">更新 {formatTime(playbook.updatedAt)}</div>
                  </div>
                  <div className="flex shrink-0 gap-1">
                    <Button size="sm" variant="secondary" onClick={() => openEditPlaybook(playbook)}>编辑</Button>
                    <Button size="sm" variant="ghost" onClick={() => void removePlaybook(playbook)} disabled={busy !== null}>
                      <TrashIcon size={12} />
                    </Button>
                  </div>
                </div>
              </Card>
            ))}
          </div>
        )}
      </section>
    </PageContent>
  );
}

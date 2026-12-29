import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link2, Pencil, Plus, RefreshCw, Trash2 } from "lucide-react";
import type {
  BrowserSiteAccountView,
  SitePlaybookStep,
  SitePlaybookView,
} from "@hl/contracts";
import { api } from "../../core/index.ts";
import { PageHeader, PageLayout } from "../../ui/layout/index.ts";
import {
  Badge,
  Button,
  Card,
  EmptyState,
  ErrorState,
  FieldLabel,
  Input,
  LoadingState,
  Select,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Textarea,
} from "../../ui/kit/index.ts";
import { ConfirmDialog, Modal, toast } from "../../ui/overlays/index.ts";
import { BotSwitcher, errorMessage, formatDateTime } from "./shared.tsx";
import { useActiveBot } from "./useActiveBot.ts";

type SitesTab = "accounts" | "playbooks";
type PlaybookLoginType = NonNullable<SitePlaybookView["loginType"]> | "";

interface AccountDraft {
  botId: string;
  domain: string;
  siteName: string;
  loginUrl: string;
  username: string;
  passwordRef: string;
  totpRef: string;
  notes: string;
}

interface PlaybookDraft {
  domain: string;
  name: string;
  loginType: PlaybookLoginType;
  risk: SitePlaybookView["risk"];
  notes: string;
  stepsText: string;
}

const RISK_LABEL: Record<SitePlaybookView["risk"], string> = {
  read: "只读",
  write: "写入/提交",
  admin: "管理操作",
};

const LOGIN_LABEL: Record<Exclude<PlaybookLoginType, "">, string> = {
  password: "密码",
  sms: "短信验证码",
  email: "邮箱验证码",
  totp: "TOTP 验证器",
  qr: "扫码登录",
  unknown: "其他",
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

export function SitesPage() {
  const { bots, activeBot, activeBotId, botsQuery, setActiveBot } = useActiveBot();
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<SitesTab>("accounts");
  const [accountModal, setAccountModal] = useState<{
    mode: "new" | "edit";
    id?: string;
    draft: AccountDraft;
  } | null>(null);
  const [accountError, setAccountError] = useState<string | null>(null);
  const [playbookModal, setPlaybookModal] = useState<{
    mode: "new" | "edit";
    id?: string;
    draft: PlaybookDraft;
  } | null>(null);
  const [playbookError, setPlaybookError] = useState<string | null>(null);
  const [deleteAccount, setDeleteAccount] = useState<BrowserSiteAccountView | null>(null);
  const [deletePlaybook, setDeletePlaybook] = useState<SitePlaybookView | null>(null);

  useEffect(() => {
    setTab("accounts");
    setAccountModal(null);
    setPlaybookModal(null);
    setAccountError(null);
    setPlaybookError(null);
    setDeleteAccount(null);
    setDeletePlaybook(null);
  }, [activeBotId]);

  const accountsQuery = useQuery({
    queryKey: ["site-accounts", activeBotId],
    queryFn: () => api.siteAccounts(activeBotId!),
    enabled: Boolean(activeBotId),
  });

  const playbooksQuery = useQuery({
    queryKey: ["site-playbooks"],
    queryFn: () => api.sitePlaybooks(),
  });

  const invalidateAccounts = () => {
    void queryClient.invalidateQueries({ queryKey: ["site-accounts"] });
    void queryClient.invalidateQueries({ queryKey: ["library-count", "sites"] });
  };
  const invalidatePlaybooks = () => {
    void queryClient.invalidateQueries({ queryKey: ["site-playbooks"] });
  };

  const saveAccountMutation = useMutation({
    mutationFn: (modal: NonNullable<typeof accountModal>) => {
      const draft = modal.draft;
      const payload = {
        botId: draft.botId,
        domain: draft.domain.trim(),
        siteName: draft.siteName.trim() || draft.domain.trim(),
        loginUrl: draft.loginUrl.trim(),
        username: draft.username.trim(),
        passwordRef: draft.passwordRef.trim(),
        totpRef: draft.totpRef.trim(),
        notes: draft.notes.trim(),
      };
      if (modal.mode === "edit" && modal.id) {
        return api.updateSiteAccount(modal.id, payload);
      }
      return api.saveSiteAccount(payload);
    },
    onSuccess: (_, modal) => {
      toast.success(modal.mode === "edit" ? "站点账号已更新" : "站点账号已创建");
      setAccountModal(null);
      setAccountError(null);
      invalidateAccounts();
    },
    onError: (error) => {
      const message = errorMessage(error);
      setAccountError(message);
      toast.error(message);
    },
  });

  const deleteAccountMutation = useMutation({
    mutationFn: (id: string) => api.deleteSiteAccount(id),
    onSuccess: () => {
      toast.success("站点账号已删除");
      setDeleteAccount(null);
      invalidateAccounts();
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const savePlaybookMutation = useMutation({
    mutationFn: (modal: NonNullable<typeof playbookModal>) => {
      const draft = modal.draft;
      return api.saveSitePlaybook({
        ...(modal.mode === "edit" && modal.id ? { id: modal.id } : {}),
        domain: draft.domain.trim(),
        name: draft.name.trim(),
        risk: draft.risk,
        ...(draft.loginType ? { loginType: draft.loginType } : {}),
        ...(draft.notes.trim() ? { notes: draft.notes.trim() } : {}),
        steps: parsePlaybookSteps(draft.stepsText),
      });
    },
    onSuccess: (_, modal) => {
      toast.success(modal.mode === "edit" ? "站点手册已更新" : "站点手册已创建");
      setPlaybookModal(null);
      setPlaybookError(null);
      invalidatePlaybooks();
    },
    onError: (error) => {
      const message = errorMessage(error);
      setPlaybookError(message);
      toast.error(message);
    },
  });

  const deletePlaybookMutation = useMutation({
    mutationFn: (id: string) => api.deleteSitePlaybook(id),
    onSuccess: () => {
      toast.success("站点手册已删除");
      setDeletePlaybook(null);
      invalidatePlaybooks();
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const accounts = accountsQuery.data?.accounts ?? [];
  const playbooks = playbooksQuery.data?.playbooks ?? [];

  const openNewAccount = () => {
    if (!activeBotId) return;
    setAccountModal({ mode: "new", draft: emptyAccount(activeBotId) });
    setAccountError(null);
  };

  const openEditAccount = (account: BrowserSiteAccountView) => {
    setAccountModal({ mode: "edit", id: account.id, draft: accountToDraft(account) });
    setAccountError(null);
  };

  const submitAccount = () => {
    if (!accountModal || saveAccountMutation.isPending) return;
    if (!accountModal.draft.domain.trim()) {
      setAccountError("请填写站点域名");
      return;
    }
    setAccountError(null);
    saveAccountMutation.mutate(accountModal);
  };

  const openNewPlaybook = () => {
    setPlaybookModal({ mode: "new", draft: emptyPlaybook() });
    setPlaybookError(null);
  };

  const openEditPlaybook = (playbook: SitePlaybookView) => {
    setPlaybookModal({ mode: "edit", id: playbook.id, draft: playbookToDraft(playbook) });
    setPlaybookError(null);
  };

  const submitPlaybook = () => {
    if (!playbookModal || savePlaybookMutation.isPending) return;
    if (!playbookModal.draft.domain.trim() || !playbookModal.draft.name.trim()) {
      setPlaybookError("请填写站点域名与手册名称");
      return;
    }
    setPlaybookError(null);
    savePlaybookMutation.mutate(playbookModal);
  };

  const refresh = () => {
    if (activeBotId) void accountsQuery.refetch();
    void playbooksQuery.refetch();
  };
  const refreshing = accountsQuery.isFetching || playbooksQuery.isFetching;

  const header = (
    <PageHeader
      icon={<Link2 size={16} />}
      title="站点与手册"
      subtitle="站点账号只保存域名、用户名与 vault:// 引用；站点手册沉淀登录方式与常用操作步骤。"
      badges={<BotSwitcher bots={bots} activeBotId={activeBotId} onChange={setActiveBot} />}
      actions={
        <Button
          variant="secondary"
          size="sm"
          onClick={refresh}
          loading={refreshing}
          icon={<RefreshCw size={12} />}
        >
          刷新
        </Button>
      }
    />
  );

  if (botsQuery.isLoading && !botsQuery.data) {
    return (
      <PageLayout header={header}>
        <LoadingState label="正在加载 Bot…" />
      </PageLayout>
    );
  }

  if (botsQuery.isError && !botsQuery.data) {
    return (
      <PageLayout header={header}>
        <ErrorState
          title="无法加载 Bot 列表"
          message={errorMessage(botsQuery.error)}
          onRetry={() => void botsQuery.refetch()}
        />
      </PageLayout>
    );
  }

  if (!activeBot || !activeBotId) {
    return (
      <PageLayout header={header}>
        <EmptyState
          title="还没有 Bot"
          description="站点账号按 Bot 保存，请先创建或启用一个 Bot。"
        />
      </PageLayout>
    );
  }

  return (
    <PageLayout header={header}>
      <Tabs value={tab} onValueChange={(value) => setTab(value as SitesTab)}>
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <TabsList aria-label="站点与手册分区">
            <TabsTrigger value="accounts">
              站点账号
              {accounts.length > 0 ? (
                <span className="ml-1 text-[11px] tabular-nums text-[var(--text-3)]">
                  {accounts.length}
                </span>
              ) : null}
            </TabsTrigger>
            <TabsTrigger value="playbooks">
              操作手册
              {playbooks.length > 0 ? (
                <span className="ml-1 text-[11px] tabular-nums text-[var(--text-3)]">
                  {playbooks.length}
                </span>
              ) : null}
            </TabsTrigger>
          </TabsList>
          <span className="text-[11.5px] text-[var(--text-3)]">
            当前 Bot：{activeBot.name}
          </span>
        </div>

        <TabsContent value="accounts">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <p className="text-[12px] leading-5 text-[var(--text-3)]">
              只保存域名、用户名与 Vault 引用（vault://…），不保存明文密码。
            </p>
            <Button variant="primary" size="sm" onClick={openNewAccount} icon={<Plus size={12} />}>
              新增站点账号
            </Button>
          </div>
          {accountsQuery.isLoading && !accountsQuery.data ? (
            <LoadingState label="正在加载站点账号…" />
          ) : accountsQuery.isError && !accountsQuery.data ? (
            <ErrorState
              title="站点账号加载失败"
              message={errorMessage(accountsQuery.error)}
              onRetry={() => void accountsQuery.refetch()}
            />
          ) : accounts.length === 0 ? (
            <EmptyState
              icon={<Link2 size={18} />}
              title="还没有站点账号"
              description="记录常用站点的用户名和 Vault 引用，助手登录时就知道去哪个站、用哪个账号。"
              action={
                <Button variant="primary" onClick={openNewAccount} icon={<Plus size={12} />}>
                  新增站点账号
                </Button>
              }
            />
          ) : (
            <div className="grid gap-2 md:grid-cols-2">
              {accounts.map((account) => (
                <Card key={account.id} className="p-3.5">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate text-[13px] font-semibold text-[var(--text-1)]">
                          {account.siteName || account.domain}
                        </span>
                        <Badge tone="neutral">{account.domain}</Badge>
                      </div>
                      {account.loginUrl ? (
                        <div className="mt-1 truncate font-mono text-[11px] text-[var(--text-3)]">
                          {account.loginUrl}
                        </div>
                      ) : null}
                      {account.username ? (
                        <div className="mt-1 text-[12px] text-[var(--text-2)]">
                          用户名：{account.username}
                        </div>
                      ) : null}
                      <div className="mt-1.5 flex flex-wrap gap-1.5 text-[11px] text-[var(--text-3)]">
                        {account.passwordRef ? (
                          <span className="rounded-full bg-[var(--surface-2)] px-2 py-0.5 font-mono">
                            密码引用已配置
                          </span>
                        ) : null}
                        {account.totpRef ? (
                          <span className="rounded-full bg-[var(--surface-2)] px-2 py-0.5 font-mono">
                            TOTP 引用已配置
                          </span>
                        ) : null}
                        {!account.passwordRef && !account.totpRef ? (
                          <span>未配置凭证引用</span>
                        ) : null}
                      </div>
                      {account.notes ? (
                        <p className="mt-1.5 text-[11.5px] leading-4 text-[var(--text-3)]">
                          {account.notes}
                        </p>
                      ) : null}
                      <div className="mt-1.5 text-[10.5px] text-[var(--text-3)]">
                        更新 {formatDateTime(account.updatedAt)}
                      </div>
                    </div>
                    <div className="flex shrink-0 flex-col gap-1">
                      <Button
                        variant="secondary"
                        size="xs"
                        onClick={() => openEditAccount(account)}
                        icon={<Pencil size={11} />}
                      >
                        编辑
                      </Button>
                      <Button
                        variant="danger-ghost"
                        size="xs"
                        onClick={() => setDeleteAccount(account)}
                        icon={<Trash2 size={11} />}
                      >
                        删除
                      </Button>
                    </div>
                  </div>
                </Card>
              ))}
            </div>
          )}
        </TabsContent>

        <TabsContent value="playbooks">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <p className="text-[12px] leading-5 text-[var(--text-3)]">
              沉淀某个站点的登录方式、常用步骤与风险提示，下次同站点任务复用。
            </p>
            <Button variant="primary" size="sm" onClick={openNewPlaybook} icon={<Plus size={12} />}>
              新增站点手册
            </Button>
          </div>
          {playbooksQuery.isLoading && !playbooksQuery.data ? (
            <LoadingState label="正在加载站点手册…" />
          ) : playbooksQuery.isError && !playbooksQuery.data ? (
            <ErrorState
              title="站点手册加载失败"
              message={errorMessage(playbooksQuery.error)}
              onRetry={() => void playbooksQuery.refetch()}
            />
          ) : playbooks.length === 0 ? (
            <EmptyState
              icon={<Link2 size={18} />}
              title="还没有站点手册"
              description="把常用站点的登录方式与操作步骤记下来，下次同类任务可以直接复用。"
              action={
                <Button variant="primary" onClick={openNewPlaybook} icon={<Plus size={12} />}>
                  新增站点手册
                </Button>
              }
            />
          ) : (
            <div className="space-y-2">
              {playbooks.map((playbook) => (
                <Card key={playbook.id} className="p-3.5">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-[13px] font-semibold text-[var(--text-1)]">
                          {playbook.name}
                        </span>
                        <Badge tone="neutral">{playbook.domain}</Badge>
                        {playbook.loginType ? (
                          <Badge tone="outline">{LOGIN_LABEL[playbook.loginType]}</Badge>
                        ) : null}
                        <Badge
                          tone={
                            playbook.risk === "read"
                              ? "success"
                              : playbook.risk === "write"
                                ? "warning"
                                : "danger"
                          }
                        >
                          {RISK_LABEL[playbook.risk]}
                        </Badge>
                        <span className="text-[11px] text-[var(--text-3)]">
                          使用 {playbook.usageCount} 次
                        </span>
                      </div>
                      {playbook.notes ? (
                        <p className="mt-1 text-[12px] leading-5 text-[var(--text-2)]">
                          {playbook.notes}
                        </p>
                      ) : null}
                      {playbook.steps.length > 0 ? (
                        <ol className="mt-2 space-y-1">
                          {playbook.steps.map((step, index) => (
                            <li
                              key={index}
                              className="rounded-lg bg-[var(--surface-2)] px-2.5 py-1.5 text-[11.5px] text-[var(--text-2)]"
                            >
                              <span className="font-medium text-[var(--text-1)]">
                                {index + 1}. {step.title}
                              </span>
                              {step.detail ? (
                                <span className="ml-2 text-[var(--text-3)]">{step.detail}</span>
                              ) : null}
                              {step.selector ? (
                                <code className="ml-2 font-mono text-[10.5px] text-[var(--text-3)]">
                                  {step.selector}
                                </code>
                              ) : null}
                            </li>
                          ))}
                        </ol>
                      ) : null}
                      <div className="mt-1.5 text-[10.5px] text-[var(--text-3)]">
                        更新 {formatDateTime(playbook.updatedAt)}
                      </div>
                    </div>
                    <div className="flex shrink-0 gap-1">
                      <Button
                        variant="secondary"
                        size="xs"
                        onClick={() => openEditPlaybook(playbook)}
                        icon={<Pencil size={11} />}
                      >
                        编辑
                      </Button>
                      <Button
                        variant="danger-ghost"
                        size="xs"
                        onClick={() => setDeletePlaybook(playbook)}
                        icon={<Trash2 size={11} />}
                      >
                        删除
                      </Button>
                    </div>
                  </div>
                </Card>
              ))}
            </div>
          )}
        </TabsContent>
      </Tabs>

      <Modal
        open={accountModal !== null}
        onOpenChange={(open) => {
          if (!open && !saveAccountMutation.isPending) setAccountModal(null);
        }}
        title={accountModal?.mode === "edit" ? "编辑站点账号" : "新增站点账号"}
        description={`归属当前 Bot：${activeBot.name}（${activeBotId}）`}
        size="lg"
        footer={
          <>
            <Button
              variant="ghost"
              onClick={() => setAccountModal(null)}
              disabled={saveAccountMutation.isPending}
            >
              取消
            </Button>
            <Button
              variant="primary"
              onClick={submitAccount}
              loading={saveAccountMutation.isPending}
            >
              保存账号
            </Button>
          </>
        }
      >
        {accountModal ? (
          <div className="space-y-3">
            {accountError ? (
              <div
                role="alert"
                className="rounded-lg border border-[var(--danger)] bg-[color-mix(in_srgb,var(--danger)_10%,transparent)] px-3 py-2 text-[12px] text-[var(--danger)]"
              >
                {accountError}
              </div>
            ) : null}
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <FieldLabel htmlFor="site-domain">域名</FieldLabel>
                <Input
                  id="site-domain"
                  value={accountModal.draft.domain}
                  onChange={(event) =>
                    setAccountModal((current) =>
                      current
                        ? { ...current, draft: { ...current.draft, domain: event.target.value } }
                        : current,
                    )
                  }
                  placeholder="example.com"
                  autoFocus
                  className="font-mono text-[12px]"
                />
              </div>
              <div>
                <FieldLabel htmlFor="site-name">站点名称</FieldLabel>
                <Input
                  id="site-name"
                  value={accountModal.draft.siteName}
                  onChange={(event) =>
                    setAccountModal((current) =>
                      current
                        ? { ...current, draft: { ...current.draft, siteName: event.target.value } }
                        : current,
                    )
                  }
                  placeholder="例如：医院预约"
                />
              </div>
              <div>
                <FieldLabel htmlFor="site-login-url">登录页 URL（可选）</FieldLabel>
                <Input
                  id="site-login-url"
                  value={accountModal.draft.loginUrl}
                  onChange={(event) =>
                    setAccountModal((current) =>
                      current
                        ? { ...current, draft: { ...current.draft, loginUrl: event.target.value } }
                        : current,
                    )
                  }
                  placeholder="https://example.com/login"
                  className="font-mono text-[12px]"
                />
              </div>
              <div>
                <FieldLabel htmlFor="site-username">用户名（可选）</FieldLabel>
                <Input
                  id="site-username"
                  value={accountModal.draft.username}
                  onChange={(event) =>
                    setAccountModal((current) =>
                      current
                        ? { ...current, draft: { ...current.draft, username: event.target.value } }
                        : current,
                    )
                  }
                />
              </div>
              <div>
                <FieldLabel htmlFor="site-password-ref">密码 Vault 引用（可选）</FieldLabel>
                <Input
                  id="site-password-ref"
                  value={accountModal.draft.passwordRef}
                  onChange={(event) =>
                    setAccountModal((current) =>
                      current
                        ? { ...current, draft: { ...current.draft, passwordRef: event.target.value } }
                        : current,
                    )
                  }
                  placeholder="vault://…"
                  className="font-mono text-[12px]"
                />
              </div>
              <div>
                <FieldLabel htmlFor="site-totp-ref">TOTP Vault 引用（可选）</FieldLabel>
                <Input
                  id="site-totp-ref"
                  value={accountModal.draft.totpRef}
                  onChange={(event) =>
                    setAccountModal((current) =>
                      current
                        ? { ...current, draft: { ...current.draft, totpRef: event.target.value } }
                        : current,
                    )
                  }
                  placeholder="vault://…"
                  className="font-mono text-[12px]"
                />
              </div>
              <div className="sm:col-span-2">
                <FieldLabel htmlFor="site-notes">备注（可选）</FieldLabel>
                <Input
                  id="site-notes"
                  value={accountModal.draft.notes}
                  onChange={(event) =>
                    setAccountModal((current) =>
                      current
                        ? { ...current, draft: { ...current.draft, notes: event.target.value } }
                        : current,
                    )
                  }
                />
              </div>
            </div>
          </div>
        ) : null}
      </Modal>

      <Modal
        open={playbookModal !== null}
        onOpenChange={(open) => {
          if (!open && !savePlaybookMutation.isPending) setPlaybookModal(null);
        }}
        title={playbookModal?.mode === "edit" ? "编辑站点手册" : "新增站点手册"}
        description="步骤每行一条：标题 | 说明 | 选择器，后两项可选。"
        size="lg"
        footer={
          <>
            <Button
              variant="ghost"
              onClick={() => setPlaybookModal(null)}
              disabled={savePlaybookMutation.isPending}
            >
              取消
            </Button>
            <Button
              variant="primary"
              onClick={submitPlaybook}
              loading={savePlaybookMutation.isPending}
            >
              保存手册
            </Button>
          </>
        }
      >
        {playbookModal ? (
          <div className="space-y-3">
            {playbookError ? (
              <div
                role="alert"
                className="rounded-lg border border-[var(--danger)] bg-[color-mix(in_srgb,var(--danger)_10%,transparent)] px-3 py-2 text-[12px] text-[var(--danger)]"
              >
                {playbookError}
              </div>
            ) : null}
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <FieldLabel htmlFor="playbook-domain">域名</FieldLabel>
                <Input
                  id="playbook-domain"
                  value={playbookModal.draft.domain}
                  onChange={(event) =>
                    setPlaybookModal((current) =>
                      current
                        ? { ...current, draft: { ...current.draft, domain: event.target.value } }
                        : current,
                    )
                  }
                  placeholder="example.com"
                  autoFocus
                  className="font-mono text-[12px]"
                />
              </div>
              <div>
                <FieldLabel htmlFor="playbook-name">手册名称</FieldLabel>
                <Input
                  id="playbook-name"
                  value={playbookModal.draft.name}
                  onChange={(event) =>
                    setPlaybookModal((current) =>
                      current
                        ? { ...current, draft: { ...current.draft, name: event.target.value } }
                        : current,
                    )
                  }
                  placeholder="例如：预约挂号流程"
                />
              </div>
              <div>
                <FieldLabel htmlFor="playbook-login">登录方式</FieldLabel>
                <Select
                  id="playbook-login"
                  value={playbookModal.draft.loginType}
                  onChange={(event) =>
                    setPlaybookModal((current) =>
                      current
                        ? {
                            ...current,
                            draft: { ...current.draft, loginType: event.target.value as PlaybookLoginType },
                          }
                        : current,
                    )
                  }
                >
                  <option value="">未知</option>
                  <option value="password">密码</option>
                  <option value="sms">短信验证码</option>
                  <option value="email">邮箱验证码</option>
                  <option value="totp">TOTP 验证器</option>
                  <option value="qr">扫码登录</option>
                  <option value="unknown">其他</option>
                </Select>
              </div>
              <div>
                <FieldLabel htmlFor="playbook-risk">风险等级</FieldLabel>
                <Select
                  id="playbook-risk"
                  value={playbookModal.draft.risk}
                  onChange={(event) =>
                    setPlaybookModal((current) =>
                      current
                        ? {
                            ...current,
                            draft: { ...current.draft, risk: event.target.value as SitePlaybookView["risk"] },
                          }
                        : current,
                    )
                  }
                >
                  <option value="read">只读</option>
                  <option value="write">写入/提交</option>
                  <option value="admin">管理操作</option>
                </Select>
              </div>
              <div className="sm:col-span-2">
                <FieldLabel htmlFor="playbook-notes">备注（可选）</FieldLabel>
                <Input
                  id="playbook-notes"
                  value={playbookModal.draft.notes}
                  onChange={(event) =>
                    setPlaybookModal((current) =>
                      current
                        ? { ...current, draft: { ...current.draft, notes: event.target.value } }
                        : current,
                    )
                  }
                />
              </div>
              <div className="sm:col-span-2">
                <FieldLabel htmlFor="playbook-steps">步骤</FieldLabel>
                <Textarea
                  id="playbook-steps"
                  value={playbookModal.draft.stepsText}
                  onChange={(event) =>
                    setPlaybookModal((current) =>
                      current
                        ? { ...current, draft: { ...current.draft, stepsText: event.target.value } }
                        : current,
                    )
                  }
                  rows={5}
                  placeholder={"打开登录页 | https://example.com/login\n输入用户名密码 | 使用 Vault 引用"}
                  className="thin-scroll min-h-[120px] font-mono text-[12px] leading-5"
                />
              </div>
            </div>
          </div>
        ) : null}
      </Modal>

      <ConfirmDialog
        open={deleteAccount !== null}
        onOpenChange={(open) => {
          if (!open && !deleteAccountMutation.isPending) setDeleteAccount(null);
        }}
        title="删除站点账号？"
        description={
          deleteAccount
            ? `「${deleteAccount.siteName || deleteAccount.domain}」的站点账号记录会被删除，关联的 Vault 条目不会被删除。`
            : undefined
        }
        confirmLabel="删除"
        destructive
        busy={deleteAccountMutation.isPending}
        onConfirm={() => {
          if (deleteAccount) deleteAccountMutation.mutate(deleteAccount.id);
        }}
      />

      <ConfirmDialog
        open={deletePlaybook !== null}
        onOpenChange={(open) => {
          if (!open && !deletePlaybookMutation.isPending) setDeletePlaybook(null);
        }}
        title="删除站点手册？"
        description={
          deletePlaybook
            ? `「${deletePlaybook.name}」的登录方式与操作步骤会被删除，且无法恢复。`
            : undefined
        }
        confirmLabel="删除"
        destructive
        busy={deletePlaybookMutation.isPending}
        onConfirm={() => {
          if (deletePlaybook) deletePlaybookMutation.mutate(deletePlaybook.id);
        }}
      />
    </PageLayout>
  );
}

import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link2, RefreshCw } from "lucide-react";
import type { BrowserSiteAccountView, SitePlaybookView } from "@hl/contracts";
import { api } from "../../core/index.ts";
import { PageHeader, PageLayout } from "../../ui/layout/index.ts";
import {
  Button,
  ConfirmDialog,
  EmptyState,
  ErrorState,
  LoadingState,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  toast,
} from "../../ui/index.ts";
import { BotSwitcher, errorMessage } from "./shared.tsx";
import { useActiveBot } from "./useActiveBot.ts";
import {
  accountToDraft,
  emptyAccount,
  emptyPlaybook,
  parsePlaybookSteps,
  playbookToDraft,
  type AccountDraft,
  type PlaybookDraft,
} from "./sites/helpers.ts";
import { SitesAccountsTab } from "./sites/SitesAccountsTab.tsx";
import { SitesPlaybooksTab } from "./sites/SitesPlaybooksTab.tsx";
import { SiteAccountModal } from "./sites/SiteAccountModal.tsx";
import { SitePlaybookModal } from "./sites/SitePlaybookModal.tsx";

type SitesTab = "accounts" | "playbooks";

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
        botId: draft.botId || activeBotId || undefined,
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
    if (!accountModal.draft.botId) {
      setAccountError("请选择归属 Bot");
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
      actions={
        <>
          <BotSwitcher bots={bots} activeBotId={activeBotId} onChange={setActiveBot} />
          <Button
            variant="secondary"
            size="sm"
            onClick={refresh}
            loading={refreshing}
            icon={<RefreshCw size={12} />}
            aria-label="刷新"
            title="刷新"
          >
            <span className="hidden sm:inline">刷新</span>
          </Button>
        </>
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
          <TabsList
            aria-label="站点与手册分区"
            className="thin-scroll max-w-full overflow-x-auto overflow-y-hidden whitespace-nowrap"
          >
            <TabsTrigger value="accounts" className="shrink-0 whitespace-nowrap">
              站点账号
              {accounts.length > 0 ? (
                <span className="ml-1 text-[11px] tabular-nums text-[var(--text-3)]">
                  {accounts.length}
                </span>
              ) : null}
            </TabsTrigger>
            <TabsTrigger value="playbooks" className="shrink-0 whitespace-nowrap">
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
          <SitesAccountsTab
            accounts={accounts}
            loading={accountsQuery.isLoading && !accountsQuery.data}
            error={
              accountsQuery.isError && !accountsQuery.data
                ? errorMessage(accountsQuery.error)
                : null
            }
            onRetry={() => void accountsQuery.refetch()}
            onNew={openNewAccount}
            onEdit={openEditAccount}
            onDelete={setDeleteAccount}
          />
        </TabsContent>

        <TabsContent value="playbooks">
          <SitesPlaybooksTab
            playbooks={playbooks}
            loading={playbooksQuery.isLoading && !playbooksQuery.data}
            error={
              playbooksQuery.isError && !playbooksQuery.data
                ? errorMessage(playbooksQuery.error)
                : null
            }
            onRetry={() => void playbooksQuery.refetch()}
            onNew={openNewPlaybook}
            onEdit={openEditPlaybook}
            onDelete={setDeletePlaybook}
          />
        </TabsContent>
      </Tabs>

      <SiteAccountModal
        open={accountModal !== null}
        mode={accountModal?.mode ?? "new"}
        draft={accountModal?.draft ?? null}
        bots={bots}
        activeBotId={activeBotId}
        error={accountError}
        busy={saveAccountMutation.isPending}
        onChange={(patch) =>
          setAccountModal((current) =>
            current ? { ...current, draft: { ...current.draft, ...patch } } : current,
          )
        }
        onClose={() => {
          if (!saveAccountMutation.isPending) {
            setAccountModal(null);
            setAccountError(null);
          }
        }}
        onSubmit={submitAccount}
      />

      <SitePlaybookModal
        open={playbookModal !== null}
        mode={playbookModal?.mode ?? "new"}
        draft={playbookModal?.draft ?? null}
        error={playbookError}
        busy={savePlaybookMutation.isPending}
        onChange={(patch) =>
          setPlaybookModal((current) =>
            current ? { ...current, draft: { ...current.draft, ...patch } } : current,
          )
        }
        onClose={() => {
          if (!savePlaybookMutation.isPending) {
            setPlaybookModal(null);
            setPlaybookError(null);
          }
        }}
        onSubmit={submitPlaybook}
      />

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

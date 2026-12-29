import { useCallback, useEffect, useState } from "react";
import { Plus, RefreshCw, Terminal } from "lucide-react";
import type { RemoteConnection, RemoteConnectionView, VaultItemView } from "@hl/contracts";
import { api } from "../../core/index.ts";
import { Badge, Button, Card, EmptyState, ErrorState, LoadingState } from "../../ui/kit/index.ts";
import { ConfirmDialog, toast } from "../../ui/overlays/index.ts";
import { PageHeader, PageLayout } from "../../ui/layout/index.ts";
import { RemoteHostDialog } from "./RemoteHostDialog.tsx";
import { authLabel, type TestStatus } from "./remote-host-shared.ts";
import { errorMessage } from "./utils.ts";

export function RemoteHostsPage() {
  const [connections, setConnections] = useState<RemoteConnectionView[]>([]);
  const [vaultItems, setVaultItems] = useState<VaultItemView[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [testStatus, setTestStatus] = useState<Record<string, TestStatus>>({});
  const [modalTarget, setModalTarget] = useState<RemoteConnectionView | "new" | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<RemoteConnectionView | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [connResult, vaultResult] = await Promise.all([
        api.remoteConnections(),
        api.vaultList().catch(() => ({ items: [] as VaultItemView[] })),
      ]);
      setConnections(Array.isArray(connResult.connections) ? connResult.connections : []);
      setVaultItems(Array.isArray(vaultResult.items) ? vaultResult.items : []);
    } catch (caught) {
      setError(errorMessage(caught, "无法读取远端主机"));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const testSaved = async (conn: RemoteConnectionView): Promise<void> => {
    if (busy) return;
    setBusy(`test-${conn.id}`);
    try {
      const result = await api.testRemoteConnection({
        id: conn.id,
        name: conn.name,
        host: conn.host,
        port: conn.port,
        user: conn.user,
        auth: conn.auth,
        ...(conn.credentialRef ? { credentialRef: conn.credentialRef } : {}),
        ...(conn.passphraseRef ? { passphraseRef: conn.passphraseRef } : {}),
        ...(conn.timeoutSeconds ? { timeoutSeconds: conn.timeoutSeconds } : {}),
        ...(conn.hostFingerprint ? { hostFingerprint: conn.hostFingerprint } : {}),
      });
      setTestStatus((status) => ({
        ...status,
        [conn.id]: { ok: result.ok, message: result.message },
      }));
      if (result.ok) {
        toast.success(
          `${conn.name} 已连接：${result.platform ?? "unknown"} · ${result.home ?? "~"}`,
        );
      } else {
        toast.warning(`${conn.name} 连接失败：${result.message ?? "未知错误"}`);
      }
    } catch (caught) {
      const message = errorMessage(caught, "未知错误");
      setTestStatus((status) => ({
        ...status,
        [conn.id]: { ok: false, message },
      }));
      toast.error(`${conn.name} 连接失败：${message}`);
    } finally {
      setBusy(null);
    }
  };

  const confirmDelete = async (): Promise<void> => {
    if (!deleteTarget || busy) return;
    const target = deleteTarget;
    setBusy(`delete-${target.id}`);
    try {
      await api.deleteRemoteConnection(target.id);
      setDeleteTarget(null);
      toast.success("已删除远端主机");
      await load();
    } catch (caught) {
      toast.error(errorMessage(caught, "删除失败"));
    } finally {
      setBusy(null);
    }
  };

  const header = (
    <PageHeader
      title="远端主机"
      subtitle="管理用于远程执行与远端 Bot 部署的 SSH 主机连接。"
      actions={
        <div className="flex items-center gap-1">
          <Button
            variant="secondary"
            size="sm"
            icon={<RefreshCw size={13} />}
            aria-label="刷新"
            title="刷新"
            onClick={() => void load()}
            disabled={loading || busy !== null}
          >
            <span className="hidden sm:inline">刷新</span>
          </Button>
          <Button
            variant="primary"
            size="sm"
            icon={<Plus size={13} />}
            aria-label="新增远端"
            title="新增远端"
            onClick={() => setModalTarget("new")}
            disabled={busy !== null}
          >
            <span className="hidden sm:inline">新增远端</span>
          </Button>
        </div>
      }
    />
  );

  let content;
  if (loading && connections.length === 0) {
    content = <LoadingState label="正在读取远端主机…" />;
  } else if (error && connections.length === 0) {
    content = (
      <ErrorState title="无法读取远端主机" message={error} onRetry={() => void load()} />
    );
  } else {
    content = (
      <div className="space-y-4">
        {error ? (
          <div className="rounded-xl border border-[color-mix(in_srgb,var(--danger)_25%,transparent)] bg-[color-mix(in_srgb,var(--danger)_8%,transparent)] px-3 py-2 text-[12px] text-[var(--danger)]">
            {error}
          </div>
        ) : null}
        {connections.length === 0 ? (
          <EmptyState
            fill
            icon={<Terminal size={20} />}
            title="还没有远端主机"
            description="添加一个 SSH 目标后，Bot 的工作区、技能与执行手都可以放到远端运行。"
            action={
              <Button variant="primary" onClick={() => setModalTarget("new")}>
                新增远端主机
              </Button>
            }
          />
        ) : (
          <Card>
            <div className="divide-y divide-[var(--hairline)]">
              {connections.map((conn) => {
                const status = testStatus[conn.id];
                return (
                  <div key={conn.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
                    <span
                      className={
                        "h-2.5 w-2.5 shrink-0 rounded-full " +
                        (status
                          ? status.ok
                            ? "bg-[var(--success)]"
                            : "bg-[var(--danger)]"
                          : "bg-[var(--surface-3)]")
                      }
                      title={status?.message ?? "尚未测试"}
                    />
                    <div className="min-w-[160px] flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate text-[13px] font-medium text-[var(--text-1)]">
                          {conn.name}
                        </span>
                        <Badge tone="neutral">{authLabel(conn.auth)}</Badge>
                        <Badge tone={status ? (status.ok ? "success" : "danger") : "neutral"}>
                          {status ? (status.ok ? "已连接" : "连接失败") : "未测试"}
                        </Badge>
                      </div>
                      <div className="truncate font-mono text-[11.5px] text-[var(--text-3)]">
                        {conn.user}@{conn.host}:{conn.port}
                      </div>
                      {status?.message ? (
                        <div
                          className={
                            "mt-0.5 break-words text-[11px] " +
                            (status.ok ? "text-[var(--text-3)]" : "text-[var(--danger)]")
                          }
                        >
                          {status.message}
                        </div>
                      ) : null}
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <Button
                        variant="secondary"
                        size="xs"
                        loading={busy === `test-${conn.id}`}
                        disabled={busy !== null}
                        onClick={() => void testSaved(conn)}
                      >
                        测试
                      </Button>
                      <Button
                        variant="secondary"
                        size="xs"
                        disabled={busy !== null}
                        onClick={() => setModalTarget(conn)}
                      >
                        编辑
                      </Button>
                      <Button
                        variant="danger-ghost"
                        size="xs"
                        disabled={busy !== null}
                        onClick={() => setDeleteTarget(conn)}
                      >
                        删除
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
          </Card>
        )}
      </div>
    );
  }

  return (
    <PageLayout header={header}>
      {content}

      {modalTarget !== null ? (
        <RemoteHostDialog
          key={modalTarget === "new" ? "new" : modalTarget.id}
          target={modalTarget}
          vaultItems={vaultItems}
          onVaultItemsChange={setVaultItems}
          onClose={() => setModalTarget(null)}
          onSaved={async (payload: RemoteConnection, result) => {
            if (result) {
              setTestStatus((status) => ({
                ...status,
                [payload.id]: { ok: result.ok, message: result.message },
              }));
            }
            setModalTarget(null);
            await load();
          }}
        />
      ) : null}

      <ConfirmDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open && busy === null) setDeleteTarget(null);
        }}
        title={`删除远端主机「${deleteTarget?.name ?? ""}」？`}
        description="删除后无法再使用该主机执行远端任务或部署 Bot；已绑定到它上面运行的实例不会自动移除。"
        confirmLabel="删除"
        destructive
        busy={deleteTarget ? busy === `delete-${deleteTarget.id}` : false}
        onConfirm={confirmDelete}
      />
    </PageLayout>
  );
}

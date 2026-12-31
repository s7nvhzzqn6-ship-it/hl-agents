import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Download, LogOut, RefreshCw, RotateCw } from "lucide-react";
import type { UpdateStatusView } from "@hl/contracts";
import { api } from "../../../core/index.ts";
import { Button, Card, CardContent, CardHeader, CardTitle } from "../../../ui/kit/index.ts";
import { ConfirmDialog, toast } from "../../../ui/overlays/index.ts";
import { META_KEY } from "../hooks/use-settings.ts";
import { errorMessage, providerLabel } from "../schema.ts";
import { InfoTile, Notice, type SectionProps } from "../shared.tsx";

export function AccountSection({ view }: Pick<SectionProps, "view">) {
  const queryClient = useQueryClient();
  const [updateState, setUpdateState] = useState<UpdateStatusView | null>(null);
  const [updateBusy, setUpdateBusy] = useState(false);
  const [logoutOpen, setLogoutOpen] = useState(false);
  const [logoutBusy, setLogoutBusy] = useState(false);
  const [relaunchOpen, setRelaunchOpen] = useState(false);
  const [relaunchBusy, setRelaunchBusy] = useState(false);

  const metaQuery = useQuery({
    queryKey: META_KEY,
    queryFn: () => api.meta(),
    retry: false,
  });
  const meta = metaQuery.data;
  const version = meta?.host?.version ?? "0.0.0";

  async function checkUpdate(): Promise<void> {
    if (updateBusy) return;
    setUpdateBusy(true);
    setUpdateState(null);
    try {
      setUpdateState(await api.updateCheck());
    } catch (caught) {
      setUpdateState({ status: "error", current: version, message: errorMessage(caught) });
    } finally {
      setUpdateBusy(false);
    }
  }

  async function downloadUpdate(): Promise<void> {
    if (updateBusy) return;
    setUpdateBusy(true);
    try {
      const result = await api.updateDownload();
      const message = result.message ?? "已开始下载";
      setUpdateState((prev) => (prev ? { ...prev, message } : prev));
      toast.success(message);
    } catch (caught) {
      const message = errorMessage(caught);
      setUpdateState((prev) => (prev ? { ...prev, status: "error", message } : prev));
      toast.error(`下载更新失败：${message}`);
    } finally {
      setUpdateBusy(false);
    }
  }

  async function relaunch(): Promise<void> {
    if (relaunchBusy) return;
    setRelaunchBusy(true);
    try {
      await api.relaunch();
      toast.success("已请求重启应用");
      setRelaunchOpen(false);
      void queryClient.invalidateQueries({ queryKey: META_KEY });
    } catch (caught) {
      toast.error(`重启失败：${errorMessage(caught)}`);
    } finally {
      setRelaunchBusy(false);
    }
  }

  async function logout(): Promise<void> {
    if (logoutBusy) return;
    setLogoutBusy(true);
    try {
      await api.logout();
      window.location.replace("/");
    } catch (caught) {
      toast.error(`退出失败：${errorMessage(caught)}`);
      setLogoutOpen(false);
      setLogoutBusy(false);
    }
  }

  const updateTone =
    updateState?.status === "latest"
      ? "success"
      : updateState?.status === "available"
        ? "info"
        : updateState?.status === "unsupported"
          ? "warning"
          : "danger";

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <div>
            <CardTitle>版本与运行信息</CardTitle>
            <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
              当前 Host 版本、API 版本与运行环境；版本信息来自 /api/meta。
            </p>
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
            <InfoTile label="版本" value={`v${version}`} mono />
            <InfoTile
              label="API 版本"
              value={meta ? `v${meta.apiVersion}` : "—"}
              mono
            />
            <InfoTile label="供应商" value={providerLabel(view.provider)} />
            <InfoTile label="主机名称" value={view.hostName || "—"} />
            <InfoTile label="运行平台" value={meta?.host?.os || "—"} />
            <InfoTile label="上下文策略" value="自动摘要" />
          </div>
          {metaQuery.isError ? (
            <Notice tone="danger">读取运行信息失败：{errorMessage(metaQuery.error)}</Notice>
          ) : null}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="flex-wrap gap-y-2">
          <div className="min-w-0 flex-1">
            <CardTitle>版本更新</CardTitle>
            <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
              当前 v{version}；检查新版本并在支持时下载更新。
            </p>
          </div>
          <div className="flex w-full flex-wrap items-center gap-1.5 sm:w-auto sm:shrink-0">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              loading={updateBusy && updateState === null}
              disabled={updateBusy}
              icon={<RefreshCw size={13} />}
              onClick={() => void checkUpdate()}
            >
              {updateBusy && updateState === null ? "检查中…" : "检查更新"}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              icon={<RotateCw size={13} />}
              onClick={() => setRelaunchOpen(true)}
            >
              重启应用
            </Button>
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          {updateState ? (
            <Notice tone={updateTone}>
              <div className="flex flex-wrap items-center gap-2">
                <span className="min-w-0 flex-1">
                  {updateState.status === "latest"
                    ? `已是最新版本（v${updateState.current}）`
                    : updateState.status === "available"
                      ? `发现新版本 v${updateState.latest ?? ""}（当前 v${updateState.current}）`
                      : updateState.status === "unsupported"
                        ? updateState.message ?? "当前运行方式不支持自动更新"
                        : `检查失败：${updateState.message ?? "未知错误"}`}
                  {updateState.status === "available" && updateState.message ? (
                    <span className="mt-0.5 block">{updateState.message}</span>
                  ) : null}
                </span>
                {updateState.status === "available" ? (
                  <Button
                    type="button"
                    variant="primary"
                    size="xs"
                    loading={updateBusy}
                    disabled={updateBusy}
                    icon={<Download size={12} />}
                    onClick={() => void downloadUpdate()}
                  >
                    下载更新
                  </Button>
                ) : null}
              </div>
            </Notice>
          ) : (
            <p className="text-[12px] leading-5 text-[var(--text-3)]">
              点击「检查更新」查询是否有新版本；不支持自动更新的运行方式会给出说明。
            </p>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <div>
            <CardTitle>账号与登录</CardTitle>
            <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
              退出当前本机登录状态，需要使用账号密码重新登录。
            </p>
          </div>
        </CardHeader>
        <CardContent className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="text-[12.5px] font-medium text-[var(--text-1)]">退出登录</div>
            <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
              退出后不会删除任何本地数据。
            </p>
          </div>
          <Button
            type="button"
            variant="danger"
            size="sm"
            icon={<LogOut size={13} />}
            onClick={() => setLogoutOpen(true)}
          >
            退出登录
          </Button>
        </CardContent>
      </Card>

      <ConfirmDialog
        open={logoutOpen}
        onOpenChange={(open) => {
          if (!logoutBusy) setLogoutOpen(open);
        }}
        title="退出登录？"
        description="退出后需要重新登录才能访问个人助手。"
        confirmLabel="退出登录"
        destructive
        busy={logoutBusy}
        onConfirm={logout}
      />

      <ConfirmDialog
        open={relaunchOpen}
        onOpenChange={(open) => {
          if (!relaunchBusy) setRelaunchOpen(open);
        }}
        title="重启应用？"
        description="重启会中断正在进行的对话与任务，已保存的数据不会丢失。"
        confirmLabel="立即重启"
        destructive
        busy={relaunchBusy}
        onConfirm={relaunch}
      />
    </div>
  );
}

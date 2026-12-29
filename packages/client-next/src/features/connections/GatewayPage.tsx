import { useCallback, useEffect, useState, type ReactNode } from "react";
import type { FriendPrivacyView, User, WebMeta } from "@hl/contracts";
import { LogIn, WifiOff } from "lucide-react";
import { api, gatewayApi, queryClient, useGatewayConnection } from "../../core/index.ts";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  EmptyState,
  ErrorState,
  LoadingState,
} from "../../ui/kit/index.ts";
import { ConfirmDialog, toast } from "../../ui/overlays/index.ts";
import { PageHeader, PageLayout } from "../../ui/layout/index.ts";
import { GatewayHostsSection } from "./GatewayHostsSection.tsx";
import { classifyGatewayError, errorMessage, roleLabel, type GatewayStatus } from "./utils.ts";

function InfoTile({
  label,
  value,
  hint,
}: {
  label: string;
  value: ReactNode;
  hint?: ReactNode;
}) {
  return (
    <div className="min-w-0 rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-2.5">
      <div className="text-[11px] text-[var(--text-3)]">{label}</div>
      <div className="mt-0.5 min-w-0 break-words text-[13px] font-medium text-[var(--text-1)]">
        {value}
      </div>
      {hint ? (
        <div className="mt-1 text-[11px] leading-4 text-[var(--text-3)]">{hint}</div>
      ) : null}
    </div>
  );
}

const REQUEST_POLICY_LABEL: Record<FriendPrivacyView["requestPolicy"], string> = {
  everyone: "所有人",
  "link-only": "仅邀请链接",
  nobody: "不允许",
};

export function GatewayPage() {
  const [meta, setMeta] = useState<WebMeta | null>(null);
  const [account, setAccount] = useState<{ user: User; privacy: FriendPrivacyView } | null>(null);
  const [gatewayState, setGatewayState] = useState<GatewayStatus>("loading");
  const [gatewayMessage, setGatewayMessage] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmLogout, setConfirmLogout] = useState(false);
  const connection = useGatewayConnection();

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    let metaRes: WebMeta;
    try {
      metaRes = await api.meta();
      setMeta(metaRes);
    } catch (caught) {
      setError(errorMessage(caught, "无法读取 Host 信息"));
      setLoading(false);
      return;
    }

    if (metaRes.gatewayMode === false) {
      setAccount(null);
      setGatewayState("unconfigured");
      setGatewayMessage("当前 Host 以本地匿名模式运行，未配置 Gateway 账号。");
      setLoading(false);
      return;
    }

    try {
      const me = await gatewayApi.me();
      setAccount(me);
      setGatewayState("ready");
      setGatewayMessage(null);
    } catch (caught) {
      setAccount(null);
      const failure = classifyGatewayError(caught);
      if (failure) {
        setGatewayState(failure.kind);
        setGatewayMessage(failure.message);
      } else {
        setGatewayState("error");
        setGatewayMessage(errorMessage(caught, "无法读取 Gateway 账号"));
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const logout = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    try {
      await api.logout().catch(() => undefined);
      await gatewayApi.logout().catch(() => undefined);
      setConfirmLogout(false);
      toast.success("已退出登录");
      queryClient.clear();
      if (typeof window !== "undefined") window.location.reload();
    } catch (caught) {
      toast.error(errorMessage(caught, "退出登录失败"));
    } finally {
      setBusy(false);
    }
  };

  const header = (
    <PageHeader
      title="Gateway 账号"
      subtitle="查看 Gateway 账号、Host 绑定状态与好友隐私设置，也可以退出当前登录。"
      badges={
        <Badge
          tone={
            gatewayState === "ready"
              ? "success"
              : gatewayState === "loading"
                ? "neutral"
                : gatewayState === "error"
                  ? "danger"
                  : "warning"
          }
        >
          {gatewayState === "ready"
            ? "已连接"
            : gatewayState === "loading"
              ? "读取中"
              : gatewayState === "error"
                ? "连接异常"
                : gatewayState === "signed-out"
                  ? "未登录"
                  : "未配置"}
        </Badge>
      }
      actions={
        <Button variant="secondary" size="sm" onClick={() => void load()} disabled={loading}>
          刷新
        </Button>
      }
    />
  );

  if (loading && !meta) {
    return (
      <PageLayout header={header}>
        <LoadingState label="正在读取 Gateway 账号…" />
      </PageLayout>
    );
  }

  if (error && !meta) {
    return (
      <PageLayout header={header}>
        <ErrorState title="无法读取 Host 信息" message={error} onRetry={() => void load()} />
      </PageLayout>
    );
  }

  if (!meta) return null;

  const connectionLabel =
    connection === "connected" ? "已连接" : connection === "disconnected" ? "已断开" : "空闲 / 连接中";

  return (
    <PageLayout header={header}>
      <div className="space-y-4">
        <Card>
          <CardHeader>
            <div>
              <CardTitle>Gateway 账号</CardTitle>
              <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
                账号统一在 Gateway 管理；桌面端登录后会自动注册并绑定当前 Host。
              </p>
            </div>
            <Badge
              tone={
                gatewayState === "ready"
                  ? "success"
                  : gatewayState === "error"
                    ? "danger"
                    : "neutral"
              }
            >
              {account ? account.user.name : "未登录 / 不可用"}
            </Badge>
          </CardHeader>
          <CardContent className="space-y-3">
            {gatewayState === "unconfigured" ? (
              <div className="flex items-start gap-2.5 rounded-xl border border-[color-mix(in_srgb,var(--warning)_28%,transparent)] bg-[color-mix(in_srgb,var(--warning)_8%,transparent)] px-3 py-2.5 text-[12px] leading-5 text-[var(--warning)]">
                <WifiOff size={16} className="mt-0.5 shrink-0" />
                <div className="min-w-0">
                  <div className="font-medium">尚未连接 Gateway</div>
                  <div className="mt-0.5">
                    {gatewayMessage ??
                      "本地聊天和桌面功能仍可正常使用；可在桌面端配置 Gateway 地址并登录后重新绑定。"}
                  </div>
                </div>
              </div>
            ) : null}
            {gatewayState === "signed-out" ? (
              <div className="flex items-start gap-2.5 rounded-xl border border-[color-mix(in_srgb,var(--warning)_28%,transparent)] bg-[color-mix(in_srgb,var(--warning)_8%,transparent)] px-3 py-2.5 text-[12px] leading-5 text-[var(--warning)]">
                <LogIn size={16} className="mt-0.5 shrink-0" />
                <div className="min-w-0">
                  <div className="font-medium">当前未登录 Gateway 账号</div>
                  <div className="mt-0.5">
                    登录状态已过期或尚未登录，请使用 Gateway 账号登录后刷新本页。
                  </div>
                </div>
              </div>
            ) : null}
            {gatewayState === "error" ? (
              <div className="rounded-xl border border-[color-mix(in_srgb,var(--danger)_25%,transparent)] bg-[color-mix(in_srgb,var(--danger)_8%,transparent)] px-3 py-2.5 text-[12px] leading-5 text-[var(--danger)]">
                {gatewayMessage ?? "无法读取 Gateway 账号，请稍后重试。"}
              </div>
            ) : null}

            <div className="grid gap-2 sm:grid-cols-2">
              <InfoTile
                label="当前账号"
                value={account ? account.user.name : "未登录 / 不可用"}
                hint={account ? `用户 ID：${account.user.id}` : undefined}
              />
              <InfoTile
                label="账号角色"
                value={account ? roleLabel(account.user.role) : "—"}
              />
              <InfoTile
                label="Gateway 模式"
                value={meta.gatewayMode === false ? "本地匿名模式" : "Gateway 统一账号"}
              />
              <InfoTile label="用户事件流" value={connectionLabel} />
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <div>
              <CardTitle>本机 Host 绑定</CardTitle>
              <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
                当前 Host 的基本信息，用于 Gateway 识别与事件同步。
              </p>
            </div>
            <Badge tone={meta.gatewayMode === false ? "neutral" : "info"}>
              {meta.gatewayMode === false ? "本地模式" : "已开启 Gateway"}
            </Badge>
          </CardHeader>
          <CardContent className="grid gap-2 sm:grid-cols-2">
            <InfoTile label="Host 名称" value={meta.host.name} />
            <InfoTile
              label="Host ID"
              value={<code className="font-mono text-[12px]">{meta.host.id}</code>}
            />
            <InfoTile label="版本 / 系统" value={`${meta.host.version} · ${meta.host.os}`} />
            <InfoTile label="访问地址" value={meta.host.publicUrl ?? "未配置"} />
          </CardContent>
        </Card>

        {account ? <GatewayHostsSection /> : null}

        {account ? (
          <Card>
            <CardHeader>
              <div>
                <CardTitle>好友隐私设置</CardTitle>
                <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
                  控制别人如何找到你，以及好友能否看到你的在线状态。
                </p>
              </div>
            </CardHeader>
            <CardContent className="grid gap-2 sm:grid-cols-3">
              <InfoTile
                label="精确用户名可搜索"
                value={account.privacy.searchableByHandle ? "允许" : "关闭"}
              />
              <InfoTile
                label="谁可以加我好友"
                value={REQUEST_POLICY_LABEL[account.privacy.requestPolicy] ?? account.privacy.requestPolicy}
              />
              <InfoTile
                label="向好友展示在线状态"
                value={account.privacy.showOnline ? "显示" : "隐藏"}
              />
            </CardContent>
          </Card>
        ) : (
          <EmptyState
            icon={gatewayState === "signed-out" ? <LogIn size={20} /> : <WifiOff size={20} />}
            title={gatewayState === "signed-out" ? "登录后查看隐私设置" : "暂无 Gateway 账号信息"}
            description="登录 Gateway 账号后，会在这里展示好友搜索与在线状态等隐私选项。"
          />
        )}

        <Card>
          <CardHeader>
            <div>
              <CardTitle>登录与绑定</CardTitle>
              <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
                退出登录会清除当前浏览器与 Host 的 Gateway 会话，不会删除本机 Bot 与数据。
              </p>
            </div>
          </CardHeader>
          <CardContent className="flex flex-wrap items-center justify-between gap-3">
            <div className="text-[12px] leading-5 text-[var(--text-3)]">
              需要切换账号时，请退出登录后使用新的 Gateway 账号登录。
            </div>
            <Button variant="secondary" onClick={() => setConfirmLogout(true)} disabled={busy}>
              退出登录
            </Button>
          </CardContent>
        </Card>
      </div>

      <ConfirmDialog
        open={confirmLogout}
        onOpenChange={(open) => {
          if (!busy) setConfirmLogout(open);
        }}
        title="退出登录？"
        description="退出后会清除当前登录会话，需要重新登录才能继续使用 Gateway 功能。"
        confirmLabel="退出登录"
        destructive
        busy={busy}
        onConfirm={logout}
      />
    </PageLayout>
  );
}


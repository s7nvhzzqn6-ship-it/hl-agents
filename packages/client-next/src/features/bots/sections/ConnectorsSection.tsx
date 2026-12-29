import { Link } from "react-router-dom";
import { Card, CardContent, CardHeader, CardTitle, EmptyState, ErrorState, LoadingState, Switch, buttonVariants } from "../../../ui/kit/index.ts";
import { errorMessage } from "../shared.tsx";
import { useBotSettingsPatch, useBotSettingsQuery } from "../hooks/useBotData.ts";

export function ConnectorsSection({ botId }: { botId: string }) {
  const settingsQuery = useBotSettingsQuery(botId);
  const { patch, isPending } = useBotSettingsPatch(botId);
  const settings = settingsQuery.data;

  if (settingsQuery.isLoading && !settings) return <LoadingState label="正在加载连接器配置…" />;
  if (settingsQuery.isError && !settings) {
    return (
      <ErrorState
        title="加载连接器配置失败"
        message={errorMessage(settingsQuery.error)}
        onRetry={() => void settingsQuery.refetch()}
        className="mx-0 max-w-none"
      />
    );
  }
  if (!settings) return <EmptyState title="暂无配置" description="未获取到该 Bot 的连接器配置。" />;

  const connectors = settings.availableConnectors ?? [];
  const enabledSet = new Set(
    (settings.enabledConnectors as string[] | undefined) ?? connectors.map((connector) => connector.id),
  );

  const toggleConnector = (id: string, next: boolean) => {
    const current =
      (settings.enabledConnectors as string[] | undefined) ?? connectors.map((connector) => connector.id);
    const updated = next ? Array.from(new Set([...current, id])) : current.filter((entry) => entry !== id);
    void patch({ enabledConnectors: updated }, "连接器设置已更新");
  };

  return (
    <Card>
      <CardHeader className="flex-wrap gap-y-2">
        <div className="min-w-0 flex-1">
          <CardTitle>连接器</CardTitle>
          <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
            选择该 Bot 可用的连接器；关闭后其工具不注入该 Bot 的 runtime。
          </p>
        </div>
        <Link to="/connectors" className={buttonVariants({ variant: "secondary", size: "xs" })}>
          全局管理
        </Link>
      </CardHeader>
      <CardContent>
        {connectors.length === 0 ? (
          <p className="rounded-xl border border-dashed border-[var(--hairline-strong)] px-3 py-6 text-center text-[12px] text-[var(--text-3)]">
            全局没有启用中的连接器；在「连接器」页安装并信任启用后即可在此选择。
          </p>
        ) : (
          <div className="space-y-1.5">
            {connectors.map((connector) => {
              const enabled = enabledSet.has(connector.id);
              return (
                <div
                  key={connector.id}
                  className="flex items-center gap-3 rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-2.5"
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[12.5px] font-medium text-[var(--text-1)]">
                      {connector.title}
                    </div>
                    <div className="mt-0.5 truncate text-[11.5px] text-[var(--text-3)]">
                      {connector.description || "—"} · {connector.tools.length} 个工具
                    </div>
                  </div>
                  <Switch
                    checked={enabled}
                    disabled={isPending}
                    aria-label={`${enabled ? "停用" : "启用"}连接器 ${connector.title}`}
                    onCheckedChange={(checked) => toggleConnector(connector.id, checked)}
                  />
                </div>
              );
            })}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

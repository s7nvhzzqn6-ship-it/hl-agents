import { useEffect, useState } from "react";
import type { PluginView } from "@hl/contracts";
import { Button, ErrorState, LoadingState } from "../../ui/kit/index.ts";
import { Modal } from "../../ui/overlays/index.ts";
import { errorMessage, pluginApi, pluginDisplayName } from "./shared.tsx";

/** 插件日志弹窗：按需拉取 api.pluginLogs(id)，失败时可重试。 */
export function PluginLogsModal({
  plugin,
  onOpenChange,
}: {
  plugin: PluginView | null;
  onOpenChange: (open: boolean) => void;
}) {
  const [logs, setLogs] = useState<string[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  const pluginId = plugin?.id ?? null;

  useEffect(() => {
    if (!pluginId) return;
    let cancelled = false;
    setLogs(null);
    setError(null);
    setLoading(true);
    pluginApi
      .pluginLogs(pluginId)
      .then((data) => {
        if (!cancelled) setLogs(data.logs);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(errorMessage(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [pluginId, reloadToken]);

  return (
    <Modal
      open={Boolean(plugin)}
      onOpenChange={onOpenChange}
      title={plugin ? `插件日志 · ${pluginDisplayName(plugin)}` : "插件日志"}
      size="lg"
      footer={
        <Button variant="secondary" size="sm" onClick={() => onOpenChange(false)}>
          关闭
        </Button>
      }
    >
      {loading ? (
        <LoadingState label="正在读取日志…" />
      ) : error ? (
        <ErrorState
          title="无法读取插件日志"
          message={error}
          onRetry={() => setReloadToken((token) => token + 1)}
        />
      ) : logs && logs.length > 0 ? (
        <pre className="thin-scroll max-h-[50dvh] overflow-auto whitespace-pre-wrap break-words rounded-lg border border-[var(--hairline)] bg-[var(--surface-2)] p-3 font-mono text-[11.5px] leading-5 text-[var(--text-2)]">
          {logs.join("\n")}
        </pre>
      ) : (
        <div className="py-6 text-center text-[12px] text-[var(--text-3)]">暂无日志</div>
      )}
    </Modal>
  );
}

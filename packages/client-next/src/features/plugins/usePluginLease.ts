import { useEffect } from "react";
import type { PluginView } from "@hl/contracts";
import { pluginApi } from "./shared.tsx";

const RENEW_INTERVAL_MS = 10_000;

/**
 * 前台插件存活租约：插件界面打开期间每 10s 续约一次，离开/卸载时释放。
 * 租约失败（如 404 已过期）时静默重试一次 acquire；任何错误都不得影响界面。
 */
export function usePluginLease(plugin: PluginView | null): void {
  const id = plugin?.id ?? null;
  const trusted = plugin?.trusted ?? false;
  const error = plugin?.error ?? null;
  const disabled = plugin?.disabled ?? false;
  const kind = plugin?.kind ?? null;
  const manuallyStopped =
    plugin?.kind !== "legacy" &&
    plugin?.status === "stopped" &&
    plugin?.stoppedReason === "manual";
  const leaseActive =
    id !== null && trusted && !error && !disabled && kind !== "legacy" && !manuallyStopped;

  useEffect(() => {
    if (!id || !leaseActive) return;
    let mounted = true;
    let leaseId: string | null = null;
    let renewTimer: ReturnType<typeof setInterval> | null = null;
    let renewing = false;

    const clearTimer = () => {
      if (renewTimer !== null) {
        clearInterval(renewTimer);
        renewTimer = null;
      }
    };

    const acquire = async () => {
      try {
        const res = await pluginApi.pluginLease(id, "acquire");
        if (!("leaseId" in res) || !res.leaseId) return;
        if (!mounted) {
          // 组件已卸载才拿到租约：立即释放，避免泄漏。
          void pluginApi.pluginLease(id, "release", res.leaseId).catch(() => undefined);
          return;
        }
        leaseId = res.leaseId;
        startTimer();
      } catch {
        // 租约失败静默忽略，不影响插件界面。
      }
    };

    const renew = async () => {
      if (!mounted || !leaseId || renewing) return;
      renewing = true;
      try {
        await pluginApi.pluginLease(id, "renew", leaseId);
      } catch {
        if (!mounted) return;
        clearTimer();
        try {
          const res = await pluginApi.pluginLease(id, "acquire");
          if (!mounted) {
            if ("leaseId" in res && res.leaseId) {
              void pluginApi.pluginLease(id, "release", res.leaseId).catch(() => undefined);
            }
            return;
          }
          if ("leaseId" in res && res.leaseId) {
            leaseId = res.leaseId;
            startTimer();
          }
        } catch {
          // 重试 acquire 失败：停止续约，等待下次进入页面。
        }
      } finally {
        renewing = false;
      }
    };

    function startTimer() {
      clearTimer();
      renewTimer = setInterval(() => {
        void renew();
      }, RENEW_INTERVAL_MS);
    }

    void acquire();

    return () => {
      mounted = false;
      clearTimer();
      const current = leaseId;
      leaseId = null;
      if (current) {
        void pluginApi.pluginLease(id, "release", current).catch(() => undefined);
      }
    };
  }, [id, trusted, error, disabled, kind, leaseActive, manuallyStopped]);
}

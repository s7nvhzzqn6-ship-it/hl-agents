/**
 * M4：Bot 部署目标区块（general tab 内）。
 * 选择远端 SSH 连接触发下发；显示部署归属与节点在线状态。
 */
import { useEffect, useState } from "react";
import type { RemoteConnectionView } from "@hl/contracts";
import { api } from "../core/api";

interface DeploymentView {
  deployment: { ownerNodeId?: string; connectionId?: string };
  nodeOnline: boolean;
}

export function BotDeploySection({ botId, connections }: { botId: string; connections: RemoteConnectionView[] }) {
  const [view, setView] = useState<DeploymentView | null>(null);
  const [connectionId, setConnectionId] = useState("");
  const [instanceId, setInstanceId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let alive = true;
    void api.botDeployment(botId).then((v) => {
      if (!alive) return;
      setView(v);
      setConnectionId(v.deployment.connectionId ?? "");
    }).catch(() => undefined);
    return () => { alive = false; };
  }, [botId]);

  const deploy = async () => {
    if (!connectionId) { setError("请先选择远端连接"); return; }
    setBusy(true); setError("");
    try {
      const result = await api.deployBot(botId, { connectionId, instanceId: instanceId.trim() || undefined });
      if (!result.ok) setError(result.error ?? "部署失败");
      setView(await api.botDeployment(botId));
    } catch (e) {
      setError(e instanceof Error ? e.message : "部署失败");
    } finally {
      setBusy(false);
    }
  };

  const ownerNodeId = view?.deployment.ownerNodeId;
  return (
    <section className="rounded-2xl bg-black/[0.04] p-4">
      <div className="text-[11.5px] font-medium text-zinc-500">部署目标</div>
      {ownerNodeId ? (
        <div className="mt-2 flex items-center gap-2 text-[12px] text-zinc-600">
          <span className="font-mono">{ownerNodeId}</span>
          <span className={view?.nodeOnline ? "text-emerald-600" : "text-amber-600"}>
            {view?.nodeOnline ? "在线" : "离线"}
          </span>
        </div>
      ) : (
        <p className="mt-2 text-[12px] leading-5 text-zinc-500">
          当前为本机执行。选择远端连接可把该 Bot 下发到节点运行。
        </p>
      )}
      <div className="mt-3 space-y-2">
        <select
          aria-label="部署目标连接"
          value={connectionId}
          onChange={(e) => setConnectionId(e.target.value)}
          className="h-9 w-full rounded-lg border border-black/[0.08] bg-white px-2 text-[12px] text-zinc-900"
        >
          <option value="">选择远端连接…</option>
          {connections.map((c) => (
            <option key={c.id} value={c.id}>{c.name} · {c.user}@{c.host}:{c.port}</option>
          ))}
        </select>
        <input
          aria-label="节点实例 ID"
          value={instanceId}
          onChange={(e) => setInstanceId(e.target.value)}
          placeholder="节点实例 ID（留空自动生成）"
          className="h-9 w-full rounded-lg border border-black/[0.08] bg-white px-2 text-[12px] text-zinc-900"
        />
        <button
          type="button"
          onClick={() => void deploy()}
          disabled={busy || !connectionId}
          className="h-9 w-full rounded-lg bg-zinc-900 px-3 text-[12px] font-medium text-white transition hover:bg-zinc-700 disabled:opacity-40"
        >
          {busy ? "部署中…" : "部署到远端节点"}
        </button>
        {error ? <p className="text-[12px] text-red-600">{error}</p> : null}
      </div>
    </section>
  );
}
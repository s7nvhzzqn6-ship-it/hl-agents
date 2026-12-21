/**
 * 全局设置 → 远端 Bot 实例：选 SSH 主机 + 端口下发 HTTP worker，查看访问地址与在线状态、撤销凭证。
 * 部署后可直接通过 服务器IP:端口 调用远端子程序；也保留手动签发凭证用于接入已有节点。
 * 管理操作需 owner/admin；后端会再次校验 node:manage 权限。
 */
import { useCallback, useEffect, useState } from "react";
import type { RemoteConnectionView, RemoteBotTemplate } from "@hl/contracts";
import { api, ApiError } from "../../core/index.ts";
import { CheckIcon, CopyIcon, TrashIcon } from "../icons.tsx";

type NodeInstance = { instanceId: string; online: boolean; endpoint?: string; port?: number; remoteHost?: string; connectionId?: string; modelName?: string; deployTemplateId?: string; deployTemplateName?: string };
type DeployResult = {
  ok: boolean;
  instanceId: string;
  remoteHome: string;
  remoteHost: string;
  endpoint: string;
  started: boolean;
  error?: string;
};

const inputCls = "h-9 w-full rounded-lg border border-black/[0.08] bg-white px-2 font-mono text-[12px] text-zinc-900 outline-none focus:border-black/30";
const selectCls = "h-9 w-full rounded-lg border border-black/[0.08] bg-white px-2 text-[12px] text-zinc-900 outline-none focus:border-black/30";
const btnCls = "h-9 shrink-0 whitespace-nowrap rounded-lg bg-zinc-900 px-3 text-[12px] font-medium text-white transition hover:bg-zinc-700 disabled:opacity-40";
const ghostBtnCls = "h-9 shrink-0 whitespace-nowrap rounded-lg border border-black/[0.08] bg-white px-3 text-[12px] text-zinc-700 transition hover:bg-black/[0.04] disabled:opacity-40";

function errMessage(e: unknown): string {
  if (e instanceof ApiError) {
    const map: Record<string, string> = {
      FORBIDDEN: "需要管理员权限",
      UNAUTHENTICATED: "登录已过期，请重新登录",
      AUTH_REQUIRED: "登录已过期，请重新登录",
      INVALID_ARGS: "实例 ID、端口或远端连接不合法",
    };
    return map[e.code] ?? e.message;
  }
  return e instanceof Error ? e.message : "操作失败";
}

const INSTANCE_ID_PATTERN = /^[a-z0-9-]+$/;
const DEFAULT_PORT = "18789";

export function RemoteBotInstancesSection() {
  const [instances, setInstances] = useState<NodeInstance[]>([]);
  const [connections, setConnections] = useState<RemoteConnectionView[]>([]);
  const [allowed, setAllowed] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [manualMode, setManualMode] = useState(false);
  const [connectionId, setConnectionId] = useState("");
  const [instanceId, setInstanceId] = useState("");
  const [port, setPort] = useState(DEFAULT_PORT);
  const [deployTemplates, setDeployTemplates] = useState<RemoteBotTemplate[]>([]);
  const [deployTemplateId, setDeployTemplateId] = useState("full");
  const [modelName, setModelName] = useState("");
  const [models, setModels] = useState<string[]>([]);
  const [deployed, setDeployed] = useState<DeployResult | null>(null);
  const [issued, setIssued] = useState<{ instanceId: string; token: string } | null>(null);
  const [confirmRevoke, setConfirmRevoke] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const me = await api.me();
      const role = me.principal?.role;
      const canManage = role === "owner" || role === "admin";
      setAllowed(canManage);
      if (!canManage) {
        setInstances([]);
        setConnections([]);
        return;
      }
      const [result, connResult, tplResult, settings] = await Promise.all([
        api.nodes(), api.remoteConnections(), api.remoteBotTemplates().catch(() => ({ templates: [] as RemoteBotTemplate[] })), api.settings(),
      ]);
      setInstances(result.instances);
      setConnections(connResult.connections);
      setDeployTemplates(tplResult.templates);
      setModels(settings.models.map((m) => m.name));
      setModelName((prev) => prev || settings.model || "");
      setConnectionId((prev) => prev || connResult.connections[0]?.id || "");
    } catch (e) {
      setAllowed(false);
      setError(errMessage(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  /** 主流程：选 SSH 主机 + 端口 → 下发 HTTP worker → 通过 IP:端口 调用 */
  async function deploy(): Promise<void> {
    const id = instanceId.trim();
    if (!INSTANCE_ID_PATTERN.test(id)) {
      setError("实例 ID 只能包含小写字母、数字和连字符，例如 node-mybot");
      return;
    }
    if (!connectionId) {
      setError("请先选择远端主机；若还没有，到「远端主机 (SSH)」添加");
      return;
    }
    const parsedPort = Number(port);
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      setError("端口必须是 1-65535 的整数");
      return;
    }
    setBusy("deploy");
    setError(null);
    setNotice(null);
    setDeployed(null);
    try {
      const result = await api.deployNode({ connectionId, instanceId: id, port: parsedPort, templateId: deployTemplateId, modelName });
      setDeployed(result);
      setNotice(`已部署「${id}」，可通过 ${result.endpoint} 调用`);
      setInstanceId("");
      await load();
    } catch (e) {
      setError(errMessage(e));
    } finally {
      setBusy(null);
    }
  }

  /** 次要流程：节点已在远端自行启动，只需签发凭证 */
  async function issue(): Promise<void> {
    const id = instanceId.trim();
    if (!INSTANCE_ID_PATTERN.test(id)) {
      setError("实例 ID 只能包含小写字母、数字和连字符，例如 node-mybot");
      return;
    }
    setBusy("issue");
    setError(null);
    setNotice(null);
    setIssued(null);
    try {
      const result = await api.issueNodeToken(id);
      setIssued(result);
      setNotice(`已为「${id}」生成接入凭证，明文仅显示一次`);
      setInstanceId("");
      await load();
    } catch (e) {
      setError(errMessage(e));
    } finally {
      setBusy(null);
    }
  }

  async function revoke(id: string): Promise<void> {
    setBusy("revoke:" + id);
    setError(null);
    setNotice(null);
    try {
      await api.revokeNodeToken(id);
      setNotice(`已撤销「${id}」的接入凭证`);
      setConfirmRevoke(null);
      await load();
    } catch (e) {
      setError(errMessage(e));
    } finally {
      setBusy(null);
    }
  }

  async function copy(text: string, key: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(key);
      window.setTimeout(() => setCopied(null), 1500);
    } catch {
      setError("复制失败，请手动选择文本");
    }
  }

  return (
    <div className="space-y-4">
      <section className="rounded-2xl bg-black/[0.04] p-4">
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="text-[13px] font-medium text-zinc-900">远端 Bot 实例</div>
            <p className="mt-1 text-[12px] leading-5 text-zinc-500">
              选一台远程主机和端口，把 HTTP worker 下发过去并启动。部署后通过「服务器 IP + 端口」即可调用远端子程序，不需要控制面地址或云端映射。
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <button type="button" onClick={() => void load()} disabled={busy !== null || loading} className={ghostBtnCls}>刷新</button>
            <button
              type="button"
              onClick={() => { setShowForm((v) => !v); setError(null); setNotice(null); }}
              disabled={!allowed}
              className={btnCls}
            >
              {showForm ? "收起" : "新增实例"}
            </button>
          </div>
        </div>

        {loading ? <p className="mt-3 text-[12px] text-zinc-500">加载中…</p> : null}
        {!loading && !allowed ? (
          <p className="mt-3 text-[12px] text-amber-700">仅所有者和管理员可以管理远端 Bot 实例。</p>
        ) : null}
        {error ? <p className="mt-3 text-[12px] text-red-600">{error}</p> : null}
        {notice ? <p className="mt-3 text-[12px] text-emerald-700">{notice}</p> : null}

        {allowed && showForm ? (
          <div className="mt-4 rounded-xl border border-black/[0.08] bg-white p-3">
            {!manualMode ? (
              <>
                <label className="text-[12px] font-medium text-zinc-600" htmlFor="remote-bot-host">
                  远程主机 (SSH)
                </label>
                <select
                  id="remote-bot-host"
                  value={connectionId}
                  onChange={(event) => setConnectionId(event.target.value)}
                  className={"mt-1 " + selectCls}
                >
                  {connections.length === 0 ? (
                    <option value="">请先在「远端主机 (SSH)」添加服务器</option>
                  ) : (
                    connections.map((conn) => (
                      <option key={conn.id} value={conn.id}>
                        {conn.name} · {conn.user}@{conn.host}:{conn.port}
                      </option>
                    ))
                  )}
                </select>

                <label className="mt-3 block text-[12px] font-medium text-zinc-600" htmlFor="remote-bot-port">
                  监听端口
                </label>
                <input
                  id="remote-bot-port"
                  value={port}
                  onChange={(event) => setPort(event.target.value)}
                  inputMode="numeric"
                  placeholder="18789"
                  className={"mt-1 " + inputCls}
                />
                <p className="mt-1.5 text-[11px] leading-4 text-zinc-500">
                  worker 在远端监听该端口；请确保服务器防火墙放行，且只让可信网络访问。
                </p>

                <label className="mt-3 block text-[12px] font-medium text-zinc-600" htmlFor="remote-bot-template">
                  部署模板
                </label>
                <select
                  id="remote-bot-template"
                  value={deployTemplateId}
                  onChange={(event) => setDeployTemplateId(event.target.value)}
                  className={"mt-1 " + selectCls}
                >
                  {deployTemplates.length === 0 ? <option value="full">全功能（默认）</option> : deployTemplates.map((t) => (
                    <option key={t.id} value={t.id}>{t.name}{t.capabilities.length ? " · " + t.capabilities.join("/") : ""}</option>
                  ))}
                </select>
                <p className="mt-1.5 text-[11px] leading-4 text-zinc-500">当前仅「工具」开关即时生效，其余能力随 worker 下发声明，待远端运行时完善后生效。</p>

                <label className="mt-3 block text-[12px] font-medium text-zinc-600" htmlFor="remote-bot-model">
                  使用模型
                </label>
                <select
                  id="remote-bot-model"
                  value={modelName}
                  onChange={(event) => setModelName(event.target.value)}
                  className={"mt-1 " + selectCls}
                >
                  {models.length === 0 ? <option value="">加载中…</option> : models.map((name) => (
                    <option key={name} value={name}>{name}</option>
                  ))}
                </select>
                <p className="mt-1.5 text-[11px] leading-4 text-zinc-500">远端实例使用此处选择的模型；部署后改模型需重新部署生效。内网地址（如 10.x）远端机器通常无法访问。</p>
              </>
            ) : null}

            <label className="mt-3 block text-[12px] font-medium text-zinc-600" htmlFor="remote-bot-instance-id">
              实例 ID
            </label>
            <div className="mt-1 flex gap-2">
              <input
                id="remote-bot-instance-id"
                value={instanceId}
                onChange={(event) => setInstanceId(event.target.value)}
                onKeyDown={(event) => { if (event.key === "Enter") void (manualMode ? issue() : deploy()); }}
                placeholder="例如 jd-001"
                spellCheck={false}
                disabled={busy !== null}
                className={inputCls}
              />
              <button
                type="button"
                onClick={() => void (manualMode ? issue() : deploy())}
                disabled={busy !== null || !instanceId.trim() || (!manualMode && (!connectionId || !port.trim()))}
                className={btnCls}
              >
                {busy === "deploy" ? "部署中…" : busy === "issue" ? "生成中…" : manualMode ? "生成接入凭证" : "部署到远端"}
              </button>
            </div>

            {deployed ? (
              <div className="mt-3 space-y-2 rounded-lg bg-emerald-50/60 p-3 text-[11.5px] leading-5 text-emerald-800">
                <div className="font-medium">部署完成：{deployed.instanceId}</div>
                <div className="flex items-start gap-2">
                  <code className="min-w-0 flex-1 break-all font-mono text-[11px]">{deployed.endpoint}</code>
                  <button
                    type="button"
                    onClick={() => void copy(deployed.endpoint, "endpoint")}
                    aria-label="复制访问地址"
                    className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-emerald-700 transition hover:bg-emerald-100"
                  >
                    {copied === "endpoint" ? <CheckIcon size={13} /> : <CopyIcon size={13} />}
                  </button>
                </div>
                <div className="break-all font-mono text-[11px]">{deployed.remoteHome}</div>
                <div>调用示例：POST {deployed.endpoint}/invoke，Bearer 凭证已写入远端 node-credential；若连不上请查看远端 worker.log。</div>
              </div>
            ) : null}
            {issued ? (
              <div className="mt-3 space-y-2 rounded-lg bg-black/[0.03] p-3">
                <div className="text-[11.5px] font-medium text-zinc-600">接入凭证（仅显示一次）</div>
                {[
                  { label: "HL_NODE_INSTANCE_ID", value: issued.instanceId, key: "id" },
                  { label: "HL_NODE_CREDENTIAL", value: issued.token, key: "token" },
                ].map((row) => (
                  <div key={row.key} className="flex items-start gap-2">
                    <code className="min-w-0 flex-1 break-all font-mono text-[11px] text-zinc-800">
                      {row.label}={row.value}
                    </code>
                    <button
                      type="button"
                      onClick={() => void copy(row.label + "=" + row.value, row.key)}
                      aria-label={"复制 " + row.label}
                      className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-zinc-500 transition hover:bg-black/[0.06] hover:text-zinc-900"
                    >
                      {copied === row.key ? <CheckIcon size={13} className="text-emerald-600" /> : <CopyIcon size={13} />}
                    </button>
                  </div>
                ))}
              </div>
            ) : null}

            <button
              type="button"
              onClick={() => {
                setManualMode((v) => !v);
                setError(null);
                setDeployed(null);
                setIssued(null);
              }}
              className="mt-3 text-[11.5px] text-zinc-600 underline decoration-black/20 underline-offset-2 transition hover:text-zinc-900"
            >
              {manualMode ? "返回部署到远端主机" : "节点已在远端启动？只要签发凭证"}
            </button>
          </div>
        ) : null}
      </section>

      <section className="rounded-2xl bg-black/[0.04] p-4">
        <div className="text-[13px] font-medium text-zinc-900">已登记实例</div>
        {instances.length === 0 ? (
          <p className="mt-2 text-[12px] leading-5 text-zinc-500">还没有远端 Bot 实例。点「新增实例」选远程主机和端口部署即可接入。</p>
        ) : (
          <div className="mt-3 space-y-2">
            {instances.map((instance) => (
              <div key={instance.instanceId} className="flex items-start gap-3 rounded-xl border border-black/[0.08] bg-white px-3 py-2.5">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <code className="min-w-0 truncate font-mono text-[12px] text-zinc-900">{instance.instanceId}</code>
                    <span className={"shrink-0 rounded-full px-1.5 py-0.5 text-[10px] " + (instance.online ? "bg-emerald-50 text-emerald-700" : "bg-zinc-100 text-zinc-500")}>
                      {instance.online ? "在线" : "离线"}
                    </span>
                    {instance.deployTemplateName ? <span className="shrink-0 rounded-full bg-black/[0.05] px-1.5 py-0.5 text-[10px] text-zinc-600">模板 {instance.deployTemplateName}</span> : null}
                    {instance.modelName ? <span className="shrink-0 rounded-full bg-black/[0.05] px-1.5 py-0.5 text-[10px] text-zinc-600">模型 {instance.modelName}</span> : null}
                  </div>
                  {instance.endpoint ? (
                    <div className="mt-1 flex items-center gap-2">
                      <code className="min-w-0 flex-1 break-all font-mono text-[11px] text-zinc-600">{instance.endpoint}</code>
                      <button
                        type="button"
                        onClick={() => void copy(instance.endpoint!, instance.instanceId)}
                        aria-label="复制访问地址"
                        className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-zinc-500 transition hover:bg-black/[0.06]"
                      >
                        {copied === instance.instanceId ? <CheckIcon size={12} className="text-emerald-600" /> : <CopyIcon size={12} />}
                      </button>
                    </div>
                  ) : (
                    <div className="mt-1 text-[11px] leading-4 text-zinc-500">尚未部署，等待节点启动</div>
                  )}
                </div>
                {confirmRevoke === instance.instanceId ? (
                  <div className="flex shrink-0 items-center gap-2">
                    <button
                      type="button"
                      onClick={() => void revoke(instance.instanceId)}
                      disabled={busy !== null}
                      className="h-8 rounded-lg bg-red-600 px-2.5 text-[11px] font-medium text-white transition hover:bg-red-700 disabled:opacity-40"
                    >
                      确认撤销
                    </button>
                    <button type="button" onClick={() => setConfirmRevoke(null)} className={ghostBtnCls + " h-8"}>取消</button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => setConfirmRevoke(instance.instanceId)}
                    disabled={!allowed || busy !== null}
                    title="撤销该实例的接入凭证"
                    className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-zinc-500 transition hover:bg-red-50 hover:text-red-600 disabled:opacity-40"
                  >
                    <TrashIcon size={13} />
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
        <p className="mt-3 text-[11px] leading-4 text-zinc-500">
          在 Bot 设置 → 基本 → 远端 Bot 中，选择已接入的实例即可绑定工作目录。撤销凭证不会自动撤回已绑定到该实例的 Bot。
        </p>
      </section>
    </div>
  );
}

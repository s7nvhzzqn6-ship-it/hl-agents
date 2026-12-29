import { useState } from "react";
import type { RemoteBotTemplate, RemoteConnectionView } from "@hl/contracts";
import { Bot, Check, Copy, KeyRound, Plus, Trash2 } from "lucide-react";
import { api } from "../../core/index.ts";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  EmptyState,
  FieldLabel,
  Input,
  Select,
} from "../../ui/kit/index.ts";
import { ConfirmDialog, Modal, toast } from "../../ui/overlays/index.ts";
import { copyText, friendlyError, type NodesResult } from "./remote-bots-shared.ts";

const INSTANCE_ID_PATTERN = /^[a-z0-9-]+$/;
const DEFAULT_PORT = "18789";

type DeployResult = Awaited<ReturnType<typeof api.deployNode>>;

export function RemoteBotInstancesSection({
  instances,
  connections,
  templates,
  models,
  error,
  onReload,
}: {
  instances: NodesResult["instances"];
  connections: RemoteConnectionView[];
  templates: RemoteBotTemplate[];
  models: string[];
  error: string | null;
  onReload: () => Promise<void>;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [manualMode, setManualMode] = useState(false);
  const [connectionId, setConnectionId] = useState(connections[0]?.id ?? "");
  const [instanceId, setInstanceId] = useState("");
  const [port, setPort] = useState(DEFAULT_PORT);
  const [templateId, setTemplateId] = useState("full");
  const [modelName, setModelName] = useState(models[0] ?? "");
  const [deployed, setDeployed] = useState<DeployResult | null>(null);
  const [issued, setIssued] = useState<{ instanceId: string; token: string } | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<string | null>(null);

  const onlineCount = instances.reduce((count, instance) => count + (instance.online ? 1 : 0), 0);

  const copy = async (text: string, key: string): Promise<void> => {
    try {
      await copyText(text);
      setCopied(key);
      window.setTimeout(() => setCopied((current) => (current === key ? null : current)), 1500);
      toast.success("已复制");
    } catch {
      toast.error("复制失败，请手动选择文本");
    }
  };

  const openForm = (): void => {
    setConnectionId((current) => current || connections[0]?.id || "");
    setModelName((current) => current || models[0] || "");
    setActionError(null);
    setStatusMessage(null);
    setDeployed(null);
    setIssued(null);
    setFormOpen(true);
  };

  const deploy = async (): Promise<void> => {
    if (busy) return;
    const id = instanceId.trim();
    if (!INSTANCE_ID_PATTERN.test(id)) {
      setActionError("实例 ID 只能包含小写字母、数字和连字符，例如 node-mybot");
      return;
    }
    if (!connectionId) {
      setActionError("请先选择远端主机；若还没有，请到「远端主机」添加");
      return;
    }
    const parsedPort = Number(port);
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      setActionError("端口必须是 1-65535 的整数");
      return;
    }
    setBusy("deploy");
    setActionError(null);
    setStatusMessage(null);
    setDeployed(null);
    try {
      const result = await api.deployNode({
        connectionId,
        instanceId: id,
        port: parsedPort,
        templateId,
        modelName,
      });
      setDeployed(result);
      setInstanceId("");
      setStatusMessage(`已部署「${id}」，可通过 ${result.endpoint} 调用`);
      toast.success("远端 Bot 实例已部署");
      await onReload();
    } catch (caught) {
      const message = friendlyError(caught, "部署失败");
      setActionError(message);
      toast.error(message);
    } finally {
      setBusy(null);
    }
  };

  const issue = async (): Promise<void> => {
    if (busy) return;
    const id = instanceId.trim();
    if (!INSTANCE_ID_PATTERN.test(id)) {
      setActionError("实例 ID 只能包含小写字母、数字和连字符，例如 node-mybot");
      return;
    }
    setBusy("issue");
    setActionError(null);
    setStatusMessage(null);
    setIssued(null);
    try {
      const result = await api.issueNodeToken(id);
      setIssued(result);
      setInstanceId("");
      setStatusMessage(`已为「${id}」生成接入凭证，明文仅显示一次`);
      toast.success("接入凭证已生成");
      await onReload();
    } catch (caught) {
      const message = friendlyError(caught, "生成接入凭证失败");
      setActionError(message);
      toast.error(message);
    } finally {
      setBusy(null);
    }
  };

  const confirmRevoke = async (): Promise<void> => {
    if (!revokeTarget || busy) return;
    const id = revokeTarget;
    setBusy(`revoke:${id}`);
    setActionError(null);
    try {
      await api.revokeNodeToken(id);
      setRevokeTarget(null);
      setStatusMessage(`已撤销「${id}」的接入凭证`);
      toast.success("已撤销接入凭证");
      await onReload();
    } catch (caught) {
      const message = friendlyError(caught, "撤销凭证失败");
      setActionError(message);
      toast.error(message);
    } finally {
      setBusy(null);
    }
  };

  const submitForm = (): void => {
    if (manualMode) void issue();
    else void deploy();
  };

  return (
    <Card>
      <CardHeader className="flex-wrap">
        <div>
          <CardTitle>已登记实例</CardTitle>
          <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
            通过 SSH 下发 worker 或签发凭证接入的远端 Bot 实例
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge tone={onlineCount > 0 ? "success" : "neutral"}>
            {onlineCount} 在线 / {instances.length}
          </Badge>
          <Button
            variant="primary"
            size="sm"
            icon={<Plus size={13} />}
            disabled={busy !== null}
            onClick={openForm}
          >
            部署 / 接入实例
          </Button>
        </div>
      </CardHeader>
      <CardContent className="space-y-3">
        {error ? (
          <EmptyState
            icon={<Bot size={20} />}
            title="无法读取远端 Bot 实例"
            description={error}
            action={
              <Button variant="secondary" size="sm" onClick={() => void onReload()}>
                重试
              </Button>
            }
          />
        ) : instances.length === 0 ? (
          <EmptyState
            icon={<Bot size={20} />}
            title="还没有远端 Bot 实例"
            description="通过「部署 / 接入实例」把 worker 下发到 SSH 主机，或为已有节点签发接入凭证。"
            action={
              <Button variant="primary" size="sm" onClick={openForm}>
                部署 / 接入实例
              </Button>
            }
          />
        ) : (
          <div className="space-y-2">
            {instances.map((instance) => {
              const endpoint = instance.endpoint;
              return (
                <div
                  key={instance.instanceId}
                  className="flex flex-wrap items-start gap-3 rounded-xl border border-[var(--hairline)] bg-[var(--surface-1)] px-3 py-2.5"
                >
                  <span
                    className={
                      "mt-1 h-2.5 w-2.5 shrink-0 rounded-full " +
                      (instance.online ? "bg-[var(--success)]" : "bg-[var(--surface-3)]")
                    }
                  />
                  <div className="min-w-[180px] flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <code className="min-w-0 truncate font-mono text-[12.5px] font-medium text-[var(--text-1)]">
                        {instance.instanceId}
                      </code>
                      <Badge tone={instance.online ? "success" : "neutral"}>
                        {instance.online ? "在线" : "离线"}
                      </Badge>
                      {instance.deployTemplateName ? (
                        <Badge tone="neutral">模板 {instance.deployTemplateName}</Badge>
                      ) : null}
                      {instance.modelName ? (
                        <Badge tone="info">模型 {instance.modelName}</Badge>
                      ) : null}
                    </div>
                    {endpoint ? (
                      <div className="mt-1 flex items-center gap-1.5">
                        <code className="min-w-0 flex-1 break-all font-mono text-[11px] text-[var(--text-3)]">
                          {endpoint}
                        </code>
                        <Button
                          variant="ghost"
                          size="xs"
                          onClick={() => void copy(endpoint, `endpoint-${instance.instanceId}`)}
                          icon={
                            copied === `endpoint-${instance.instanceId}` ? (
                              <Check size={11} />
                            ) : (
                              <Copy size={11} />
                            )
                          }
                        >
                          复制
                        </Button>
                      </div>
                    ) : (
                      <div className="mt-1 text-[11px] text-[var(--text-3)]">
                        尚未部署访问端点，等待节点启动
                      </div>
                    )}
                    <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-[var(--text-3)]">
                      {instance.remoteHost ? (
                        <span>
                          主机：{instance.remoteHost}
                          {instance.port ? `:${instance.port}` : ""}
                        </span>
                      ) : null}
                      {instance.connectionId ? <span>SSH 连接：{instance.connectionId}</span> : null}
                    </div>
                  </div>
                  <Button
                    variant="danger-ghost"
                    size="xs"
                    icon={<Trash2 size={11} />}
                    disabled={busy !== null}
                    onClick={() => setRevokeTarget(instance.instanceId)}
                  >
                    撤销凭证
                  </Button>
                </div>
              );
            })}
          </div>
        )}

        {statusMessage ? (
          <div className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-2 text-[12px] text-[var(--text-2)]">
            {statusMessage}
          </div>
        ) : null}
        {actionError ? (
          <div className="rounded-xl border border-[color-mix(in_srgb,var(--danger)_25%,transparent)] bg-[color-mix(in_srgb,var(--danger)_8%,transparent)] px-3 py-2 text-[12px] text-[var(--danger)]">
            {actionError}
          </div>
        ) : null}
      </CardContent>

      <Modal
        open={formOpen}
        onOpenChange={(open) => {
          if (!open && busy === null) setFormOpen(false);
        }}
        title={manualMode ? "签发接入凭证" : "部署远端 Bot 实例"}
        description={
          manualMode
            ? "节点已在远端自行启动时，只需签发一次性接入凭证。"
            : "选择 SSH 主机与端口，把 HTTP worker 下发过去并启动。"
        }
        size="lg"
        footer={
          <>
            <Button
              variant="ghost"
              onClick={() => {
                setFormOpen(false);
                setManualMode(false);
              }}
              disabled={busy !== null}
            >
              关闭
            </Button>
            <Button
              variant="primary"
              loading={busy === "deploy" || busy === "issue"}
              disabled={
                busy !== null ||
                !instanceId.trim() ||
                (!manualMode && (!connectionId || !port.trim()))
              }
              onClick={submitForm}
            >
              {manualMode ? "生成接入凭证" : "部署到远端"}
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          {!manualMode ? (
            <>
              <div>
                <FieldLabel htmlFor="remote-bot-host">远程主机 (SSH)</FieldLabel>
                <Select
                  id="remote-bot-host"
                  value={connectionId}
                  onChange={(event) => setConnectionId(event.target.value)}
                  disabled={busy !== null}
                >
                  {connections.length === 0 ? (
                    <option value="">请先在「远端主机」添加服务器</option>
                  ) : (
                    connections.map((conn) => (
                      <option key={conn.id} value={conn.id}>
                        {conn.name} · {conn.user}@{conn.host}:{conn.port}
                      </option>
                    ))
                  )}
                </Select>
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <FieldLabel htmlFor="remote-bot-port">监听端口</FieldLabel>
                  <Input
                    id="remote-bot-port"
                    value={port}
                    inputMode="numeric"
                    onChange={(event) => setPort(event.target.value)}
                    placeholder="18789"
                  />
                </div>
                <div>
                  <FieldLabel htmlFor="remote-bot-model">使用模型</FieldLabel>
                  <Select
                    id="remote-bot-model"
                    value={modelName}
                    onChange={(event) => setModelName(event.target.value)}
                    disabled={models.length === 0}
                  >
                    {models.length === 0 ? <option value="">暂无模型</option> : null}
                    {models.map((name) => (
                      <option key={name} value={name}>
                        {name}
                      </option>
                    ))}
                  </Select>
                </div>
              </div>
              <div>
                <FieldLabel htmlFor="remote-bot-template">部署模板</FieldLabel>
                <Select
                  id="remote-bot-template"
                  value={templateId}
                  onChange={(event) => setTemplateId(event.target.value)}
                >
                  {templates.length === 0 ? (
                    <option value="full">全功能（默认）</option>
                  ) : (
                    templates.map((template) => (
                      <option key={template.id} value={template.id}>
                        {template.name}
                        {template.capabilities.length
                          ? " · " + template.capabilities.join("/")
                          : ""}
                      </option>
                    ))
                  )}
                </Select>
              </div>
              <p className="text-[11px] leading-4 text-[var(--text-3)]">
                worker 在远端监听该端口；请确保服务器防火墙放行，且只让可信网络访问。内网地址（如
                10.x）远端机器通常无法访问。
              </p>
            </>
          ) : null}

          <div>
            <FieldLabel htmlFor="remote-bot-instance-id">实例 ID</FieldLabel>
            <Input
              id="remote-bot-instance-id"
              value={instanceId}
              onChange={(event) => setInstanceId(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") submitForm();
              }}
              placeholder="例如 node-mybot"
              spellCheck={false}
              disabled={busy !== null}
              className="font-mono"
            />
          </div>

          {deployed ? (
            <div className="space-y-1.5 rounded-xl border border-[color-mix(in_srgb,var(--success)_28%,transparent)] bg-[color-mix(in_srgb,var(--success)_8%,transparent)] p-3 text-[11.5px] leading-5 text-[var(--success)]">
              <div className="font-medium">部署完成：{deployed.instanceId}</div>
              <div className="flex items-start gap-2">
                <code className="min-w-0 flex-1 break-all font-mono text-[11px]">
                  {deployed.endpoint}
                </code>
                <Button
                  variant="ghost"
                  size="xs"
                  icon={copied === "deployed-endpoint" ? <Check size={11} /> : <Copy size={11} />}
                  onClick={() => void copy(deployed.endpoint, "deployed-endpoint")}
                >
                  复制
                </Button>
              </div>
              <div className="break-all font-mono text-[11px]">{deployed.remoteHome}</div>
              <div>
                调用示例：POST {deployed.endpoint}/invoke；Bearer 凭证已写入远端 node-credential。
              </div>
            </div>
          ) : null}

          {issued ? (
            <div className="space-y-2 rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] p-3">
              <div className="text-[11.5px] font-medium text-[var(--text-2)]">
                接入凭证（仅显示一次）
              </div>
              {[
                { label: "HL_NODE_INSTANCE_ID", value: issued.instanceId, key: "issued-id" },
                { label: "HL_NODE_CREDENTIAL", value: issued.token, key: "issued-token" },
              ].map((row) => (
                <div key={row.key} className="flex items-start gap-2">
                  <code className="min-w-0 flex-1 break-all font-mono text-[11px] text-[var(--text-1)]">
                    {row.label}={row.value}
                  </code>
                  <Button
                    variant="ghost"
                    size="xs"
                    icon={copied === row.key ? <Check size={11} /> : <Copy size={11} />}
                    onClick={() => void copy(row.label + "=" + row.value, row.key)}
                  >
                    复制
                  </Button>
                </div>
              ))}
            </div>
          ) : null}

          <Button
            variant="link"
            size="xs"
            icon={<KeyRound size={11} />}
            onClick={() => {
              setManualMode((value) => !value);
              setActionError(null);
              setDeployed(null);
              setIssued(null);
            }}
            disabled={busy !== null}
          >
            {manualMode ? "返回部署到远端主机" : "节点已在远端启动？只签发凭证"}
          </Button>
        </div>
      </Modal>

      <ConfirmDialog
        open={revokeTarget !== null}
        onOpenChange={(open) => {
          if (!open && busy === null) setRevokeTarget(null);
        }}
        title={`撤销「${revokeTarget ?? ""}」的接入凭证？`}
        description="撤销后该实例无法继续使用旧凭证接入；已绑定到它的 Bot 不会自动撤回。"
        confirmLabel="撤销凭证"
        destructive
        busy={revokeTarget ? busy === `revoke:${revokeTarget}` : false}
        onConfirm={confirmRevoke}
      />
    </Card>
  );
}


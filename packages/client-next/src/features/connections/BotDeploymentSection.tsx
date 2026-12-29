import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { BotSummary, RemoteConnectionView } from "@hl/contracts";
import { Cpu, Link2, Rocket, Unplug } from "lucide-react";
import { api } from "../../core/index.ts";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  FieldLabel,
  Input,
  LoadingState,
  Select,
} from "../../ui/kit/index.ts";
import { ConfirmDialog, toast } from "../../ui/overlays/index.ts";
import { friendlyError, type NodesResult } from "./remote-bots-shared.ts";

export function BotDeploymentSection({
  bots,
  connections,
  instances,
}: {
  bots: BotSummary[];
  connections: RemoteConnectionView[];
  instances: NodesResult["instances"];
}) {
  const queryClient = useQueryClient();
  const [botId, setBotId] = useState(
    bots.find((bot) => bot.status === "active")?.id ?? bots[0]?.id ?? "",
  );
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [connectionId, setConnectionId] = useState("");
  const [deployInstanceId, setDeployInstanceId] = useState("");
  const [bindInstanceId, setBindInstanceId] = useState("");
  const [workspace, setWorkspace] = useState("");
  const [confirmUndeploy, setConfirmUndeploy] = useState(false);

  useEffect(() => {
    if ((!botId || !bots.some((bot) => bot.id === botId)) && bots.length > 0) {
      setBotId(bots.find((bot) => bot.status === "active")?.id ?? bots[0]!.id);
    }
  }, [bots, botId]);

  useEffect(() => {
    if (!connectionId && connections.length > 0) setConnectionId(connections[0]!.id);
  }, [connections, connectionId]);

  useEffect(() => {
    if (!deployInstanceId && instances.length > 0) {
      setDeployInstanceId(instances[0]!.instanceId);
    }
    if (!bindInstanceId && instances.length > 0) {
      setBindInstanceId(instances[0]!.instanceId);
    }
  }, [instances, deployInstanceId, bindInstanceId]);

  const deploymentQuery = useQuery({
    queryKey: ["bot-deployment", botId],
    queryFn: () => api.botDeployment(botId),
    enabled: Boolean(botId),
  });

  const invalidate = () => queryClient.invalidateQueries({ queryKey: ["bot-deployment", botId] });

  const run = async (key: string, action: () => Promise<void>, success: string): Promise<void> => {
    if (busy) return;
    setBusy(key);
    setError(null);
    try {
      await action();
      await invalidate();
      toast.success(success);
    } catch (caught) {
      const message = friendlyError(caught, "操作失败");
      setError(message);
      toast.error(message);
    } finally {
      setBusy(null);
    }
  };

  const deploy = async (): Promise<void> => {
    if (!botId || !connectionId) return;
    await run(
      "deploy",
      async () => {
        const result = await api.deployBot(botId, {
          connectionId,
          ...(deployInstanceId ? { instanceId: deployInstanceId } : {}),
        });
        if (!result.ok || result.error) {
          throw new Error(result.error || "部署失败");
        }
      },
      "已下发 Bot 部署",
    );
  };

  const bind = async (): Promise<void> => {
    if (!botId || !bindInstanceId || !workspace.trim()) return;
    await run(
      "bind",
      async () => {
        await api.bindBotDeployment(botId, {
          instanceId: bindInstanceId,
          workspace: workspace.trim(),
        });
        setWorkspace("");
      },
      "已绑定到远端实例",
    );
  };

  const undeploy = async (): Promise<void> => {
    if (!botId) return;
    setBusy("undeploy");
    setError(null);
    try {
      await api.undeployBot(botId);
      setConfirmUndeploy(false);
      await invalidate();
      toast.success("已撤回远端部署");
    } catch (caught) {
      const message = friendlyError(caught, "撤回部署失败");
      setError(message);
      toast.error(message);
    } finally {
      setBusy(null);
    }
  };

  const deployment = deploymentQuery.data?.deployment;
  const hasDeployment = Boolean(deployment?.ownerNodeId || deployment?.connectionId);
  const bot = bots.find((item) => item.id === botId);

  return (
    <Card>
      <CardHeader className="flex-wrap">
        <div>
          <CardTitle>Bot 部署绑定</CardTitle>
          <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
            把 Bot 的执行归属部署或绑定到远端节点；撤回后回到本机执行。
          </p>
        </div>
        <Badge tone={hasDeployment ? "info" : "neutral"}>
          {hasDeployment ? "远端部署" : "本机执行"}
        </Badge>
      </CardHeader>
      <CardContent className="space-y-3">
        {bots.length === 0 ? (
          <p className="text-[12px] text-[var(--text-3)]">还没有可部署的 Bot。</p>
        ) : (
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <FieldLabel htmlFor="deploy-bot-select">选择 Bot</FieldLabel>
              <Select
                id="deploy-bot-select"
                value={botId}
                onChange={(event) => setBotId(event.target.value)}
                disabled={busy !== null}
              >
                {bots.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}（{item.id}）
                  </option>
                ))}
              </Select>
            </div>
            <div className="flex items-end">
              <div className="w-full rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-2 text-[12px]">
                {deploymentQuery.isLoading ? (
                  <LoadingState label="读取部署状态…" className="py-1" />
                ) : deploymentQuery.error ? (
                  <span className="text-[var(--danger)]">
                    {friendlyError(deploymentQuery.error, "无法读取部署状态")}
                  </span>
                ) : (
                  <>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-medium text-[var(--text-1)]">
                        {bot?.name ?? botId}
                      </span>
                      <Badge
                        tone={
                          hasDeployment
                            ? deploymentQuery.data?.nodeOnline
                              ? "success"
                              : "warning"
                            : "neutral"
                        }
                      >
                        {hasDeployment
                          ? deploymentQuery.data?.nodeOnline
                            ? "节点在线"
                            : "节点离线"
                          : "本机"}
                      </Badge>
                    </div>
                    {hasDeployment ? (
                      <div className="mt-1 space-y-0.5 text-[11px] text-[var(--text-3)]">
                        {deployment?.ownerNodeId ? (
                          <div>节点：{deployment.ownerNodeId}</div>
                        ) : null}
                        {deployment?.connectionId ? (
                          <div>SSH 连接：{deployment.connectionId}</div>
                        ) : null}
                        {deployment?.workspace ? (
                          <div className="break-all font-mono">目录：{deployment.workspace}</div>
                        ) : null}
                      </div>
                    ) : null}
                  </>
                )}
              </div>
            </div>
          </div>
        )}

        {error ? (
          <div className="rounded-xl border border-[color-mix(in_srgb,var(--danger)_25%,transparent)] bg-[color-mix(in_srgb,var(--danger)_8%,transparent)] px-3 py-2 text-[12px] text-[var(--danger)]">
            {error}
          </div>
        ) : null}

        {hasDeployment ? (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[color-mix(in_srgb,var(--warning)_28%,transparent)] bg-[color-mix(in_srgb,var(--warning)_8%,transparent)] px-3 py-2">
            <span className="text-[12px] text-[var(--warning)]">
              当前 Bot 已部署 / 绑定到远端节点。
            </span>
            <Button
              variant="secondary"
              size="xs"
              icon={<Unplug size={11} />}
              disabled={busy !== null}
              onClick={() => setConfirmUndeploy(true)}
            >
              撤回远端部署
            </Button>
          </div>
        ) : null}

        <div className="grid gap-3 lg:grid-cols-2">
          <div className="space-y-2 rounded-xl border border-[var(--hairline)] p-3">
            <div className="flex items-center gap-1.5 text-[12px] font-semibold text-[var(--text-1)]">
              <Rocket size={13} />
              部署到远端
            </div>
            <div>
              <FieldLabel htmlFor="bot-deploy-connection">SSH 主机连接</FieldLabel>
              <Select
                id="bot-deploy-connection"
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
            <div>
              <FieldLabel htmlFor="bot-deploy-instance">目标实例（可选）</FieldLabel>
              <Select
                id="bot-deploy-instance"
                value={deployInstanceId}
                onChange={(event) => setDeployInstanceId(event.target.value)}
                disabled={busy !== null}
              >
                <option value="">自动（按连接默认）</option>
                {instances.map((instance) => (
                  <option key={instance.instanceId} value={instance.instanceId}>
                    {instance.instanceId}
                    {instance.online ? " · 在线" : " · 离线"}
                  </option>
                ))}
              </Select>
            </div>
            <Button
              variant="primary"
              size="sm"
              icon={<Rocket size={12} />}
              loading={busy === "deploy"}
              disabled={busy !== null || !botId || !connectionId}
              onClick={() => void deploy()}
            >
              部署到远端
            </Button>
          </div>

          <div className="space-y-2 rounded-xl border border-[var(--hairline)] p-3">
            <div className="flex items-center gap-1.5 text-[12px] font-semibold text-[var(--text-1)]">
              <Link2 size={13} />
              绑定已有实例
            </div>
            <div>
              <FieldLabel htmlFor="bot-bind-instance">远端 Bot 实例</FieldLabel>
              <Select
                id="bot-bind-instance"
                value={bindInstanceId}
                onChange={(event) => setBindInstanceId(event.target.value)}
                disabled={busy !== null}
              >
                {instances.length === 0 ? <option value="">暂无实例</option> : null}
                {instances.map((instance) => (
                  <option key={instance.instanceId} value={instance.instanceId}>
                    {instance.instanceId}
                    {instance.remoteHost ? ` · ${instance.remoteHost}` : ""}
                  </option>
                ))}
              </Select>
            </div>
            <div>
              <FieldLabel htmlFor="bot-bind-workspace">远端工作目录（绝对路径）</FieldLabel>
              <Input
                id="bot-bind-workspace"
                value={workspace}
                onChange={(event) => setWorkspace(event.target.value)}
                placeholder="/home/you/project"
                spellCheck={false}
                disabled={busy !== null}
                className="font-mono"
              />
            </div>
            <Button
              variant="secondary"
              size="sm"
              icon={<Cpu size={12} />}
              loading={busy === "bind"}
              disabled={busy !== null || !botId || !bindInstanceId || !workspace.trim()}
              onClick={() => void bind()}
            >
              绑定已有实例
            </Button>
          </div>
        </div>
      </CardContent>

      <ConfirmDialog
        open={confirmUndeploy}
        onOpenChange={(open) => {
          if (!open && busy === null) setConfirmUndeploy(false);
        }}
        title={`撤回「${bot?.name ?? botId}」的远端部署？`}
        description="撤回后 Bot 回到本机执行；远端节点上的文件不会自动清理。"
        confirmLabel="撤回部署"
        destructive
        busy={busy === "undeploy"}
        onConfirm={undeploy}
      />
    </Card>
  );
}

import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { Monitor, Server } from "lucide-react";
import type { BotDetail } from "@hl/contracts";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  ErrorState,
  FieldLabel,
  Input,
  LoadingState,
  Select,
  buttonVariants,
} from "../../../ui/kit/index.ts";
import { ConfirmDialog } from "../../../ui/overlays/index.ts";
import { DetailItem, errorMessage, formatRelativeTime, workspaceEnvLabel } from "../shared.tsx";
import {
  useBindDeployment,
  useBotDeploymentQuery,
  useMeQuery,
  useNodesQuery,
  useUndeployBot,
} from "../hooks/useBotDeployment.ts";

export function DeploymentSection({ bot }: { bot: BotDetail }) {
  const botId = bot.id;
  const deploymentQuery = useBotDeploymentQuery(botId);
  const nodesQuery = useNodesQuery();
  const meQuery = useMeQuery();
  const bindMutation = useBindDeployment(botId);
  const undeployMutation = useUndeployBot(botId);
  const [instanceId, setInstanceId] = useState("");
  const [workspace, setWorkspace] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [confirmUndeploy, setConfirmUndeploy] = useState(false);

  const deploymentData = deploymentQuery.data;
  const instances = nodesQuery.data?.instances ?? [];
  const role = meQuery.data?.principal?.role;
  const canManageNodes = role === "owner" || role === "admin";

  useEffect(() => {
    if (!deploymentData) return;
    if (deploymentData.deployment.ownerNodeId) {
      setInstanceId(deploymentData.deployment.ownerNodeId);
      setWorkspace(deploymentData.deployment.workspace ?? "");
    }
  }, [deploymentData?.deployment.ownerNodeId, deploymentData?.deployment.workspace]);

  useEffect(() => {
    if (instanceId || instances.length === 0) return;
    setInstanceId(instances[0]!.instanceId);
  }, [instances, instanceId]);

  if (deploymentQuery.isLoading && !deploymentData) return <LoadingState label="正在加载部署信息…" />;
  if (deploymentQuery.isError && !deploymentData) {
    return (
      <ErrorState
        title="加载部署信息失败"
        message={errorMessage(deploymentQuery.error)}
        onRetry={() => void deploymentQuery.refetch()}
        className="mx-0 max-w-none"
      />
    );
  }

  const deployment = {
    ...bot.deployment,
    ...(deploymentData?.deployment ?? {}),
  };
  const deployed = Boolean(deployment.ownerNodeId);

  const bind = () => {
    const dir = workspace.trim();
    if (!instanceId) {
      setFormError("请选择已接入的远端 Bot 实例");
      return;
    }
    if (!dir) {
      setFormError("请填写远端 Bot 目录地址");
      return;
    }
    if (!dir.startsWith("/")) {
      setFormError("远端 Bot 目录必须是绝对路径，例如 /home/you/project");
      return;
    }
    setFormError(null);
    bindMutation.mutate({ instanceId, workspace: dir });
  };

  const undeploy = async () => {
    try {
      await undeployMutation.mutateAsync();
      setConfirmUndeploy(false);
    } catch {
      // 错误提示由 mutation hook 统一弹出
    }
  };

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader className="flex-wrap gap-y-2">
          <div className="min-w-0 flex-1">
            <CardTitle className="flex items-center gap-1.5">
              <Monitor size={14} className="text-[var(--text-3)]" />
              当前部署归属
            </CardTitle>
            <p className="mt-0.5 text-[11.5px] text-[var(--text-3)]">
              远端 Bot：本机只安排任务，由远端 Bot 处理并返回结果；撤回后恢复原本机目录配置。
            </p>
          </div>
          <Badge tone={deployed ? (deploymentData?.nodeOnline ? "success" : "warning") : "neutral"}>
            {deployed ? (deploymentData?.nodeOnline ? "远端在线" : "远端离线") : "本机执行"}
          </Badge>
        </CardHeader>
        <CardContent className="space-y-4">
          {deployed ? (
            <>
              <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <DetailItem label="归属节点" mono>
                  {deployment.ownerNodeId || "—"}
                </DetailItem>
                <DetailItem label="远端连接" mono>
                  {deployment.connectionId || "—"}
                </DetailItem>
                <DetailItem label="部署目录" mono>
                  {deployment.workspace || "—"}
                </DetailItem>
                <DetailItem label="执行环境">
                  {workspaceEnvLabel(deployment.env ?? bot.computer?.env, undefined)}
                </DetailItem>
                <DetailItem label="部署模板">
                  {deployment.deployTemplateName || deployment.deployTemplateId || "—"}
                </DetailItem>
                <DetailItem label="模板版本">
                  {deployment.deployTemplateVersion !== undefined
                    ? `v${deployment.deployTemplateVersion}`
                    : "—"}
                </DetailItem>
                <DetailItem label="节点状态">
                  {deploymentData?.nodeOnline ? "在线" : "离线"}
                </DetailItem>
                <DetailItem label="最近活跃">{formatRelativeTime(bot.lastActiveAt)}</DetailItem>
              </dl>
              {deployment.deployTemplateCapabilities?.length ? (
                <div className="flex flex-wrap gap-1.5 border-t border-[var(--hairline)] pt-3">
                  {deployment.deployTemplateCapabilities.map((capability) => (
                    <Badge key={capability} tone="outline">
                      {capability}
                    </Badge>
                  ))}
                </div>
              ) : null}
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--hairline)] pt-3">
                <p className="min-w-0 flex-1 text-[11.5px] leading-4 text-[var(--text-3)]">
                  撤回后该 Bot 回到本机执行，远端节点上的归属登记会被清除。
                </p>
                <Button
                  size="sm"
                  variant="danger-ghost"
                  disabled={undeployMutation.isPending}
                  onClick={() => setConfirmUndeploy(true)}
                >
                  撤回远端部署
                </Button>
              </div>
            </>
          ) : (
            <p className="text-[12px] text-[var(--text-3)]">当前在本机执行，未绑定远端部署。</p>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="flex-wrap gap-y-2">
          <div className="min-w-0 flex-1">
            <CardTitle className="flex items-center gap-1.5">
              <Server size={14} className="text-[var(--text-3)]" />
              绑定远端 Bot 实例
            </CardTitle>
            <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
              将已有远端 Bot 实例绑定到当前 Bot，只登记归属与远端目录，不下发启动代码。
            </p>
          </div>
          <Link to="/remote-bots" className={buttonVariants({ variant: "secondary", size: "xs" })}>
            管理远端 Bot
          </Link>
        </CardHeader>
        <CardContent className="space-y-3">
          {meQuery.isLoading ? (
            <LoadingState label="正在检查权限…" />
          ) : !canManageNodes ? (
            <p className="rounded-xl border border-dashed border-[var(--hairline-strong)] px-3 py-5 text-center text-[12px] text-[var(--text-3)]">
              需要 owner/admin 权限才能绑定或撤回远端 Bot 部署。
            </p>
          ) : nodesQuery.isLoading ? (
            <LoadingState label="正在加载远端 Bot 实例…" />
          ) : nodesQuery.isError ? (
            <ErrorState
              title="加载远端 Bot 实例失败"
              message={errorMessage(nodesQuery.error)}
              onRetry={() => void nodesQuery.refetch()}
              className="mx-0 max-w-none"
            />
          ) : (
            <>
              <div>
                <FieldLabel htmlFor="bot-deploy-instance">远端 Bot 实例</FieldLabel>
                <Select
                  id="bot-deploy-instance"
                  value={instanceId}
                  disabled={instances.length === 0 || bindMutation.isPending}
                  onChange={(event) => {
                    setInstanceId(event.target.value);
                    setFormError(null);
                  }}
                >
                  <option value="">
                    {instances.length === 0 ? "暂无已接入的远端 Bot 实例" : "请选择远端 Bot 实例"}
                  </option>
                  {instances.map((instance) => (
                    <option key={instance.instanceId} value={instance.instanceId}>
                      {instance.instanceId} · {instance.online ? "在线" : "离线"}
                      {instance.remoteHost ? ` · ${instance.remoteHost}` : ""}
                    </option>
                  ))}
                </Select>
              </div>
              <div>
                <FieldLabel htmlFor="bot-deploy-workspace">远端目录地址</FieldLabel>
                <Input
                  id="bot-deploy-workspace"
                  value={workspace}
                  onChange={(event) => {
                    setWorkspace(event.target.value);
                    setFormError(null);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      bind();
                    }
                  }}
                  spellCheck={false}
                  placeholder="/home/you/project"
                  className="font-mono text-[12px]"
                  disabled={bindMutation.isPending}
                />
                <p className="mt-1 text-[11.5px] leading-4 text-[var(--text-3)]">
                  必须是远端服务器上的 POSIX 绝对路径。当前部署：{deployment.ownerNodeId || "本机"} ·{" "}
                  {deployment.workspace || "无远端目录"}。
                </p>
              </div>
              {formError ? (
                <div className="rounded-lg border border-[var(--danger)]/30 px-3 py-2 text-[12px] text-[var(--danger)]">
                  {formError}
                </div>
              ) : null}
              {instances.length === 0 ? (
                <p className="text-[11.5px] leading-4 text-[var(--text-3)]">
                  还没有已接入的远端 Bot 实例，请先到 <Link to="/remote-bots" className="text-[var(--link)] underline">远端 Bot</Link> 页面接入。
                </p>
              ) : null}
              <div className="flex justify-end">
                <Button
                  variant="primary"
                  icon={<Server size={14} />}
                  loading={bindMutation.isPending}
                  className="min-h-10 sm:min-h-9"
                  disabled={instances.length === 0 || !instanceId || !workspace.trim()}
                  onClick={bind}
                >
                  {deployed ? "更新绑定" : "绑定远端部署"}
                </Button>
              </div>
            </>
          )}
        </CardContent>
      </Card>

      <ConfirmDialog
        open={confirmUndeploy}
        onOpenChange={(open) => {
          if (!undeployMutation.isPending) setConfirmUndeploy(open);
        }}
        title="撤回远端部署"
        description={`确认撤回「${bot.name}」的远端部署？Bot 将恢复在本机执行。`}
        confirmLabel="撤回部署"
        destructive
        busy={undeployMutation.isPending}
        onConfirm={undeploy}
      />
    </div>
  );
}

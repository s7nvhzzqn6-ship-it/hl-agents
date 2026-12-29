import type { BotDetail, BotSettingsView } from "@hl/contracts";
import { Folder, Monitor, Wrench } from "lucide-react";
import { Badge, Card, CardContent, CardHeader, CardTitle } from "../../../ui/kit/index.ts";
import { runningOnLabel, toolRiskTone, trustLabel } from "../helpers/botHelpers.ts";
import { BotStatusBadge, DetailItem, formatRelativeTime, workspaceEnvLabel } from "../shared.tsx";

export function OverviewSection({
  bot,
  settings,
}: {
  bot: BotDetail;
  settings?: BotSettingsView;
}) {
  const enabledTools = new Set(settings?.enabledTools ?? []);
  const tools = bot.tools ?? [];
  const deployment = bot.deployment;
  const hasDeployment = Boolean(
    deployment &&
      (deployment.ownerNodeId ||
        deployment.connectionId ||
        deployment.workspace ||
        deployment.deployTemplateName),
  );
  const skillCount = settings
    ? settings.enabledSkills.length +
      settings.enabledSkillsWsl.length +
      settings.enabledSkillsRemote.length
    : 0;
  const availableSkillCount = settings
    ? settings.availableSkills.length +
      settings.availableSkillsWsl.length +
      settings.availableSkillsRemote.length
    : 0;
  const capability = settings?.capability ?? bot.capability;
  const examples = capability?.examples ?? [];
  const notFor = capability?.notFor ?? [];

  return (
    <div className="space-y-4">
      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>基本信息</CardTitle>
            <BotStatusBadge bot={bot} />
          </CardHeader>
          <CardContent>
            <dl className="grid gap-3 sm:grid-cols-2">
              <DetailItem label="名称">{bot.name}</DetailItem>
              <DetailItem label="Bot ID" mono>
                {bot.id}
              </DetailItem>
              <DetailItem label="分组">{bot.group?.trim() || "未分组"}</DetailItem>
              <DetailItem label="模型" mono>
                {bot.model?.trim() || settings?.model || "未设置"}
              </DetailItem>
              <DetailItem label="信任级别">{trustLabel(bot.trust)}</DetailItem>
              <DetailItem label="最近活跃">{formatRelativeTime(bot.lastActiveAt)}</DetailItem>
              <DetailItem label="职责说明" className="sm:col-span-2">
                {bot.purpose?.trim() || "暂无职责说明"}
              </DetailItem>
              {bot.specialties?.length ? (
                <DetailItem label="专长标签" className="sm:col-span-2">
                  <span className="flex flex-wrap gap-1.5">
                    {bot.specialties.map((tag) => (
                      <Badge key={tag} tone="outline">
                        {tag}
                      </Badge>
                    ))}
                  </span>
                </DetailItem>
              ) : null}
            </dl>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>工作区</CardTitle>
            <Folder size={15} className="text-[var(--text-3)]" />
          </CardHeader>
          <CardContent className="space-y-4">
            <dl className="grid gap-3">
              <DetailItem label="工作目录" mono>
                {settings?.workspace?.trim() || bot.workspace?.trim() || "未配置工作目录"}
              </DetailItem>
              <div className="grid gap-3 sm:grid-cols-2">
                <DetailItem label="运行环境">
                  {workspaceEnvLabel(settings?.workspaceEnv, settings?.hostPlatform)}
                </DetailItem>
                <DetailItem label="配置文件" mono>
                  {bot.configPath?.trim() || "—"}
                </DetailItem>
              </div>
            </dl>
            {settings ? (
              <div className="grid grid-cols-2 gap-2 border-t border-[var(--hairline)] pt-3 text-[11.5px] text-[var(--text-3)] sm:grid-cols-4">
                <div>
                  <div className="font-medium text-[var(--text-2)]">
                    {settings.enabledTools.length}/{settings.availableTools.length}
                  </div>
                  已启用工具
                </div>
                <div>
                  <div className="font-medium text-[var(--text-2)]">
                    {skillCount}/{availableSkillCount}
                  </div>
                  已启用技能
                </div>
                <div>
                  <div className="font-medium text-[var(--text-2)]">
                    {settings.enabledMcpServers.length}/{settings.availableMcpServers.length}
                  </div>
                  MCP 服务
                </div>
                <div>
                  <div className="font-medium text-[var(--text-2)]">
                    {settings.enabledConnectors.length}/{settings.availableConnectors.length}
                  </div>
                  连接器
                </div>
              </div>
            ) : null}
          </CardContent>
        </Card>
      </div>

      {capability ? (
        <Card>
          <CardHeader>
            <CardTitle>能力与边界</CardTitle>
            <span className="text-[11.5px] text-[var(--text-3)]">
              自主级别：{capability.autonomy === "cautious" ? "更谨慎" : "标准"}
            </span>
          </CardHeader>
          <CardContent className="grid gap-4 sm:grid-cols-2">
            <div>
              <div className="text-[11.5px] font-medium text-[var(--text-3)]">你可以这样找我</div>
              {examples.length ? (
                <div className="mt-1.5 flex flex-wrap gap-1.5">
                  {examples.map((example) => (
                    <Badge key={example} tone="outline">
                      {example}
                    </Badge>
                  ))}
                </div>
              ) : (
                <p className="mt-1 text-[12px] text-[var(--text-3)]">未填写典型求助示例。</p>
              )}
            </div>
            <div>
              <div className="text-[11.5px] font-medium text-[var(--text-3)]">不太适合找我</div>
              {notFor.length ? (
                <div className="mt-1.5 flex flex-wrap gap-1.5">
                  {notFor.map((item) => (
                    <Badge key={item} tone="neutral">
                      {item}
                    </Badge>
                  ))}
                </div>
              ) : (
                <p className="mt-1 text-[12px] text-[var(--text-3)]">未填写能力边界。</p>
              )}
            </div>
            <p className="text-[11.5px] leading-4 text-[var(--text-3)] sm:col-span-2">
              主动性：{capability.proactive.lookAround ? "只读巡视" : "关闭巡视"} ·{" "}
              {capability.proactive.followUps ? "到期跟进" : "关闭到期跟进"} · 个人档案范围：
              {capability.profileAccess === "full" ? "含敏感分区" : "仅基础信息"}
            </p>
          </CardContent>
        </Card>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle>电脑与部署</CardTitle>
          <Monitor size={15} className="text-[var(--text-3)]" />
        </CardHeader>
        <CardContent className="space-y-4">
          {bot.computer ? (
            <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <DetailItem label="运行位置">
                {runningOnLabel(bot.computer.runningOn)}
                {bot.computer.locationName ? (
                  <span className="text-[var(--text-3)]"> · {bot.computer.locationName}</span>
                ) : null}
              </DetailItem>
              <DetailItem label="环境">
                {workspaceEnvLabel(bot.computer.env, settings?.hostPlatform)}
              </DetailItem>
              <DetailItem label="远程桌面">{bot.computer.desktop ? "支持" : "不支持"}</DetailItem>
              <DetailItem label="模式" mono>
                {bot.computer.mode || "—"}
              </DetailItem>
            </dl>
          ) : (
            <p className="text-[12px] text-[var(--text-3)]">暂无电脑运行位置信息。</p>
          )}
          <div className="border-t border-[var(--hairline)] pt-3">
            {hasDeployment && deployment ? (
              <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <DetailItem label="归属节点" mono>
                  {deployment.ownerNodeId || "本机"}
                </DetailItem>
                <DetailItem label="远端连接" mono>
                  {deployment.connectionId || "—"}
                </DetailItem>
                <DetailItem label="部署目录" mono>
                  {deployment.workspace || "—"}
                </DetailItem>
                <DetailItem label="部署模板">
                  {deployment.deployTemplateName || deployment.deployTemplateId || "—"}
                </DetailItem>
              </dl>
            ) : (
              <p className="text-[12px] text-[var(--text-3)]">当前在本机执行，未绑定远端部署。</p>
            )}
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-1.5">
            <Wrench size={14} className="text-[var(--text-3)]" />
            工具
          </CardTitle>
          <span className="text-[11.5px] text-[var(--text-3)]">{tools.length} 个可用</span>
        </CardHeader>
        <CardContent>
          {tools.length === 0 ? (
            <p className="text-[12px] text-[var(--text-3)]">该 Bot 暂未列出可用工具。</p>
          ) : (
            <div className="grid gap-2 sm:grid-cols-2">
              {tools.map((tool) => (
                <div
                  key={tool.name}
                  className="flex min-w-0 items-start gap-2 rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-2"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate font-mono text-[12px] font-medium text-[var(--text-1)]">
                        {tool.name}
                      </span>
                      <Badge tone={toolRiskTone(tool.risk)}>{tool.risk}</Badge>
                      {settings && enabledTools.has(tool.name) ? (
                        <Badge tone="success">已启用</Badge>
                      ) : null}
                    </div>
                    {tool.description ? (
                      <p className="mt-1 line-clamp-2 text-[11.5px] leading-4 text-[var(--text-3)]">
                        {tool.description}
                      </p>
                    ) : null}
                  </div>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

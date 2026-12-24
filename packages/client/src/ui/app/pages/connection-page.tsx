import type { ReactNode } from "react";
import {
  BotIcon,
  LinkIcon,
  MessageSquareIcon,
  MonitorIcon,
  TerminalIcon,
} from "../../icons.tsx";
import { PageHeader } from "../primitives.tsx";
import { PageContent } from "../ui/controls.tsx";
import { GatewaySection } from "../../global-settings/gateway-section.tsx";
import { PwaSection } from "../../global-settings/pwa-section.tsx";
import { RemoteBotInstancesSection } from "../../global-settings/remote-bot-instances-section.tsx";
import { RemoteConnectionsSection } from "../../global-settings/remote-connections-section.tsx";
import { RemoteSection } from "../../global-settings/remote-section.tsx";
import { WechatSection } from "../../global-settings/wechat-section.tsx";

export type ConnectionPageKey =
  | "gateway"
  | "wechat"
  | "pwa"
  | "remote"
  | "remoteHosts"
  | "remoteBots";

const META: Record<ConnectionPageKey, { title: string; subtitle: string; icon: ReactNode }> = {
  gateway: {
    title: "Gateway 账号",
    subtitle: "配置 Gateway 地址、根证书，查看本机 Host 绑定/隧道状态，退出或切换账号并解绑本机。",
    icon: <LinkIcon size={16} />,
  },
  wechat: {
    title: "个人微信",
    subtitle: "通过微信 iLink 网关连接个人微信，接收消息与任务通知。",
    icon: <MessageSquareIcon size={16} />,
  },
  pwa: {
    title: "手机端与通知",
    subtitle: "把应用安装到手机主屏幕，并开启锁屏/后台的任务完成与审批通知。",
    icon: <MonitorIcon size={16} />,
  },
  remote: {
    title: "远程连接",
    subtitle: "配置云端映射与局域网访问，手机或其它浏览器通过 Gateway 用户入口连接本机。",
    icon: <LinkIcon size={16} />,
  },
  remoteHosts: {
    title: "远端主机 (SSH)",
    subtitle: "管理用于远程执行与远端 Bot 部署的 SSH 主机连接。",
    icon: <TerminalIcon size={16} />,
  },
  remoteBots: {
    title: "远端 Bot 实例",
    subtitle: "把 Bot worker 部署到远程主机，并管理运行中的远端实例。",
    icon: <BotIcon size={16} />,
  },
};

/** 连接分区的配置类页面：统一页头，内容复用设置里已有的独立区块组件。 */
export function ConnectionPage({ pageKey }: { pageKey: ConnectionPageKey }) {
  const meta = META[pageKey];
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid={`connection-${pageKey}-page`}>
      <PageHeader icon={meta.icon} title={meta.title} subtitle={meta.subtitle} />
      <PageContent>
        {pageKey === "gateway" ? <GatewaySection /> : null}
        {pageKey === "wechat" ? <WechatSection active /> : null}
        {pageKey === "pwa" ? <PwaSection active /> : null}
        {pageKey === "remote" ? <RemoteSection /> : null}
        {pageKey === "remoteHosts" ? <RemoteConnectionsSection /> : null}
        {pageKey === "remoteBots" ? <RemoteBotInstancesSection /> : null}
      </PageContent>
    </div>
  );
}

/**
 * Bot 部署归属声明（为后续远端部署预留，本次只定义类型、落盘可选字段）。
 * 拓扑为控制面统一编排，远端节点只跑 bot 执行；该字段标识 bot 归属的执行节点。
 */
import type { WorkspaceEnvironment } from "./index.ts";

export interface BotDeployment {
  /** 归属的执行节点 id；缺省表示本机 */
  ownerNodeId?: string;
  /** 执行环境 */
  env?: WorkspaceEnvironment;
  /** 远端工作区连接 id（复用现有 workspaceConnectionId 语义） */
  connectionId?: string;
  /** 远端 Bot 上的目录（POSIX 绝对路径）；仅 ownerNodeId 存在时有效 */
  workspace?: string;
  /** 部署时所用远端能力模板的快照（与 Bot 模板区分） */
  deployTemplateId?: string;
  deployTemplateName?: string;
  deployTemplateCapabilities?: string[];
  /** 已应用到远端子进程的版本；小于模板当前版本表示待更新 */
  deployTemplateVersion?: number;
}

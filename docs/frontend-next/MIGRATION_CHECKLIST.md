# 新前端迁移对照清单

状态：未开始 / 迁移中 / 已迁移 / 已验证

## 页面 / 路由

| 旧页面 | 新路由 | 新入口 | 状态 |
|---|---|---|---|
| 对话 / 主会话 | `/chats` | `features/chat/ChatPage` | 迁移中 |
| 助理团队 | `/agents` | `features/bots/AgentsPage` | 迁移中 |
| 助理概览 / 配置 | `/agents/:botId` | `features/bots/AgentDetailPage` | 迁移中 |
| 本地群聊 | `/rooms/local/:roomId` | `features/rooms/LocalRoomPage` | 迁移中 |
| 共享群聊 | `/rooms/shared/:roomId` | `features/rooms/SharedRoomPage` | 迁移中 |
| 好友与私聊 / 邀请中心 | `/connections` | `features/connections/ConnectionsPage` | 迁移中 |
| Gateway 账号 | `/gateway` | `features/connections/GatewayPage` | 迁移中 |
| 手机端与通知 | `/pwa` | `features/connections/PwaPage` | 迁移中 |
| 远端主机 (SSH) | `/remote-hosts` | `features/connections/RemoteHostsPage` | 迁移中 |
| 远端 Bot 实例 | `/remote-bots` | `features/connections/RemoteBotsPage` | 迁移中 |
| 能力总览 | `/capabilities` | `features/capabilities/CapabilitiesPage` | 迁移中 |
| 模板 | `/templates` | `features/capabilities/TemplatesPage` | 迁移中 |
| Skills | `/skills` | `features/capabilities/SkillsPage` | 迁移中 |
| MCP | `/mcp` | `features/capabilities/McpPage` | 迁移中 |
| 连接器 | `/connectors` | `features/capabilities/ConnectorsPage` | 迁移中 |
| 插件 | `/plugins` | `features/capabilities/PluginsPage` | 迁移中 |
| 资源库总览 | `/library` | `features/library/LibraryPage` | 迁移中 |
| 知识库 | `/knowledge` | `features/library/KnowledgePage` | 迁移中 |
| 记忆 | `/memory` | `features/library/MemoryPage` | 迁移中 |
| 文档 | `/documents` | `features/library/DocumentsPage` | 迁移中 |
| 保管库 | `/vault` | `features/library/VaultPage` | 迁移中 |
| 站点与手册 | `/sites` | `features/library/SitesPage` | 迁移中 |
| 例行任务总览 | `/routines` | `features/routines/RoutinesPage` | 迁移中 |
| 定时任务 | `/scheduled` | `features/routines/ScheduledPage` | 迁移中 |
| 工作流 | `/workflows` | `features/routines/WorkflowsPage` | 迁移中 |
| 网页任务 | `/webjobs` | `features/routines/WebJobsPage` | 迁移中 |
| 收件箱 | `/inbox` | `features/routines/InboxPage` | 迁移中 |
| 设置 | `/settings` | `features/settings/SettingsPage` | 迁移中 |
| 组件目录（新增） | `/ui-kit` | `app/UiKitPage` | 已迁移 |

## 全局能力

| 能力 | 新实现 | 状态 |
|---|---|---|
| 侧栏导航 / Bot / 本地群聊 / 共享群聊列表 | `app/Sidebar.tsx` | 已迁移 |
| 统一页面头部（侧栏开合 + 关闭 X） | `ui/layout/PageHeader.tsx` | 已迁移 |
| 弹窗/确认/浮层/Toast/命令面板 | `ui/overlays/*` | 已迁移 |
| 主题切换（浅色/深色/强调色） | `ui/theme.tsx` | 已迁移 |
| Gateway 用户级 SSE 单连接 | `core/GatewayEventsProvider.tsx` | 已迁移 |
| Host 级 SSE | `core/use-host-events.ts` | 已迁移 |
| 旧 hash / query 深链兼容 | `app/routes.tsx` | 已迁移 |
| 本地群聊创建 | `app/CreateLocalRoomModal.tsx` | 已迁移 |
| 语音通话 / 远程桌面 / 浏览器 / 终端面板 | 待评估（复杂引擎端口+包装） | 未开始 |
| PWA 推送 / Service Worker | 待评估（`features/connections/PwaPage` 基础状态） | 部分 |
| 桌面 bridge / DesktopOverlay | 待评估（新入口暂未挂载） | 未开始 |
| Checkpoint / 工作区 / 产物面板 | 待评估 | 未开始 |

## 验证记录

- [ ] `pnpm check:next`
- [ ] `pnpm test:next`
- [ ] `pnpm arch:check:next`
- [ ] `pnpm web:next:build`
- [ ] 新前端 Playwright 冒烟（登录、路由、群聊、移动端）
- [ ] 全量旧测试仍通过

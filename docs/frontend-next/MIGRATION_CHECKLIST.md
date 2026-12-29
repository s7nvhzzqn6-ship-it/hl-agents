# 新前端迁移对照清单

状态：未开始 / 迁移中 / 已迁移 / 已验证

## 入口切换

- [x] `apps/web` 生产入口已切换为 `@hl/client-next`（`apps/web/src/main.tsx` + `apps/web/src/styles.css`）
- [x] 旧 hash / query 深链兼容重定向已验证
- [x] 本地匿名模式不请求 Gateway 接口已验证
- [x] 旧 `packages/client/src/ui` 暂保留为 legacy（不再被新入口引用；旧纯函数单元测试与重型引擎仍引用，后续清理）

## 页面 / 路由

| 旧页面 | 新路由 | 新入口 | 状态 |
|---|---|---|---|
| 对话 / 主会话 | `/chats?bot=` | `features/chat/ChatPage` | 已验证（流式、发送、停止、重置、审批） |
| 助理团队 | `/agents` | `features/bots/AgentsPage` | 已验证 |
| 助理概览 / 配置 | `/agents/:botId` | `features/bots/AgentDetailPage` | 已验证 |
| 本地群聊 | `/rooms/local/:roomId` | `features/rooms/LocalRoomPage` | 已验证 |
| 共享群聊 | `/rooms/shared/:roomId` | `features/rooms/SharedRoomPage` | 已验证 |
| 好友与私聊 / 邀请中心 | `/connections` | `features/connections/ConnectionsPage` | 已验证 |
| Gateway 账号 | `/gateway` | `features/connections/GatewayPage` | 已验证 |
| 手机端与通知 | `/pwa` | `features/connections/PwaPage` | 已验证（基础） |
| 远端主机 (SSH) | `/remote-hosts` | `features/connections/RemoteHostsPage` | 已验证 |
| 远端 Bot 实例 | `/remote-bots` | `features/connections/RemoteBotsPage` | 已验证 |
| 能力总览 | `/capabilities` | `features/capabilities/CapabilitiesPage` | 已验证 |
| 模板 | `/templates` | `features/capabilities/TemplatesPage` | 已验证 |
| Skills | `/skills` | `features/capabilities/SkillsPage` | 已验证 |
| MCP | `/mcp` | `features/capabilities/McpPage` | 已验证 |
| 连接器 | `/connectors` | `features/capabilities/ConnectorsPage` | 已验证 |
| 插件 | `/plugins` | `features/capabilities/PluginsPage` | 已验证 |
| 资源库总览 | `/library` | `features/library/LibraryPage` | 已验证 |
| 知识库 | `/knowledge` | `features/library/KnowledgePage` | 已验证 |
| 记忆 | `/memory` | `features/library/MemoryPage` | 已验证 |
| 文档 | `/documents` | `features/library/DocumentsPage` | 已验证 |
| 保管库 | `/vault` | `features/library/VaultPage` | 已验证 |
| 站点与手册 | `/sites` | `features/library/SitesPage` | 已验证 |
| 例行任务总览 | `/routines` | `features/routines/RoutinesPage` | 已验证 |
| 定时任务 | `/scheduled` | `features/routines/ScheduledPage` | 已验证 |
| 工作流 | `/workflows` | `features/routines/WorkflowsPage` | 已验证 |
| 网页任务 | `/webjobs` | `features/routines/WebJobsPage` | 已验证 |
| 收件箱 | `/inbox` | `features/routines/InboxPage` | 已验证 |
| 设置 | `/settings` | `features/settings/SettingsPage` | 已验证 |
| 组件目录（新增） | `/ui-kit` | `app/UiKitPage` | 已验证 |

## 全局能力

| 能力 | 新实现 | 状态 |
|---|---|---|
| 侧栏导航 / Bot / 本地群聊 / 共享群聊列表 | `app/Sidebar.tsx` | 已验证 |
| 统一页面头部（侧栏开合 + 关闭 X） | `ui/layout/PageHeader.tsx` | 已验证 |
| 弹窗/确认/浮层/Toast/命令面板 | `ui/overlays/*` | 已验证 |
| 主题切换（浅色/深色/强调色） | `ui/theme.tsx` | 已验证 |
| Gateway 用户级 SSE 单连接 | `core/GatewayEventsProvider.tsx` | 已验证 |
| Host 级 SSE | `core/use-host-events.ts` | 已验证 |
| 旧 hash / query 深链兼容 | `app/routes.tsx` | 已验证 |
| 本地群聊创建 / 共享群聊创建 | `app/CreateLocalRoomModal.tsx` / `CreateSharedRoomModal.tsx` | 已验证 |
| PWA Service Worker 注册 | `apps/web/src/main.tsx` | 已迁移 |
| 语音通话 / 远程桌面 / 浏览器 / 终端面板 / 工作区 / 产物 / Checkpoint / 桌面 overlay | 尚未迁移到新架构（旧实现保留在 legacy 包） | 未开始 |

## 验证记录

- [x] `pnpm check:next`
- [x] `pnpm check` / `pnpm check:web`
- [x] `pnpm test:next`（Vitest/RTL 6 项）
- [x] `pnpm arch:check:next` / `pnpm arch:check`
- [x] `pnpm web:next:build` / `pnpm web:build` / `pnpm bundle:check:next`（总 gzip 467KB）
- [x] `pnpm test:next:ui`（3 项 Playwright：壳层、全路由、对话/建群流程）
- [x] 旧 UI 测试回归：`local-anonymous-ui.test.ts`、`memory-ui.test.ts`
- [x] 旧单元测试回归：`ui-modules.test.ts`、`router.test.ts`、`conversation-cache.test.ts`

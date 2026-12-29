# 新前端架构（frontend-next）

## 目录结构

```text
packages/client-next/src/
  app/            应用入口、Providers、路由注册表、AppShell 组合、侧栏
  ui/
    design/       设计令牌（tokens.css）
    kit/          基础视觉组件（Button/Badge/Avatar/Input/Feedback/Tabs/Tooltip/Checkbox/Switch）
    overlays/     Radix 封装：Modal、ConfirmDialog、Popover、DropdownMenu、CommandMenu、Toast
    layout/       AppShell、PageHeader、PageLayout、SidebarSection/Row、ShellContext
    patterns/     业务无关复合组件（MarkdownBody 等）
  core/           旧 Host API 复用、Gateway API、QueryClient、Gateway/Host SSE 事件总线
  features/       按领域拆分的页面与业务组件
apps/web-next/    并行预览与验证用 Vite 应用（端口 5174，代理 /api /gateway-api /auth）
```

## 依赖方向

```text
app → features → ui/patterns → ui/kit / ui/overlays / ui/layout → ui/design
              └→ core → @hl/contracts / @hl/client/core
```

- `ui/*` 不依赖 `features/*`、`core/*` 或业务类型。
- `core/*` 不依赖 React 组件（事件 Provider 除外）。
- `features/A` 只能通过 `features/B/index.ts` 公开出口引用其他 feature。
- 页面/feature 禁止直接引用旧前端 `packages/client/src/ui` 或 `@hl/client/ui`。
- 页面/feature 禁止直接引入 Radix、sonner、cmdk；必须走 `ui/overlays` / `ui/kit`。
- 页面/feature 禁止自行 `new EventSource`，统一用 `core` 的 Gateway/Host 事件 hooks。

## 开源组件策略

- 高难度交互用成熟开源组件：Radix UI 按需封装、sonner（Toast）、cmdk（命令面板）。
- 数据/路由/表单/虚拟列表：TanStack Query、React Router、react-hook-form + zod、TanStack Virtual。
- 视觉组件与业务模式由 `ui/kit`、`ui/patterns` 统一薄封装，保证视觉一致性和可替换性。
- 不引入 Ant Design / MUI / Mantine / Chakra 等整套重型 UI 框架。

## 路由与兼容

- 路由注册表在 `src/app/routes.tsx`，页面通过 `lazyNamed` 按需加载。
- 旧 hash 深链 `#?p=knowledge` 自动重定向到新路径；`?dm=` 重定向到 `/connections?dm=`。
- 活动 Bot 使用 `/chats?bot=<id>`（兼容旧 `?bot=` 链接）。
- 旧本地存储键（如 `hl.activeRoomId`、`hl.activeSharedRoomId`）在对应页面继续复用。

## 事件与数据

- 全局 Gateway SSE 由 `GatewayEventsProvider` 单连接维护，页面通过 `useGatewayEvent` 订阅。
- Host 级 SSE 由 `useHostEvents/useHostEvent` 单连接分发。
- 服务端状态使用 React Query；流式增量状态放在 feature 内部（按 turnId 分片），结束后刷新 Query。
- Query 默认策略：4xx 不重试、窗口聚焦不自动刷新、错误统一显示。

## 迁移状态

- 生产入口 `apps/web` 已切换到 `@hl/client-next`。
- 旧 `packages/client/src/ui` 已删除；`@hl/client` 仅保留 `src/core` 稳定传输层（由 `@hl/client-next` 复用）。
- 原重型引擎（工作区/产物/浏览器/终端/远程桌面/语音/Checkpoint/桌面 overlay/PWA）已迁入 `features/panels`、`features/voice`、`features/platform`、`features/chat`。
- `apps/web-next` 继续作为新前端并行预览/开发入口（端口 5174）。

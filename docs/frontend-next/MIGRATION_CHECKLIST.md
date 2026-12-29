# 新前端迁移对照清单（已完成）

旧 `packages/client/src/ui` 已从仓库移除，生产入口 `apps/web` 使用 `@hl/client-next`。

## 页面 / 路由

| 旧页面 | 新路由 | 新入口 | 状态 |
|---|---|---|---|
| 对话 / 主会话（附件、截图、富内容、工具步骤、搜索/历史/检查点、语音、侧边面板） | `/chats?bot=` | `features/chat/ChatPage` | 已完成 |
| 今天 / 待决定 / 跟进 / 建议 / 通知 / 档案 | `/today` | `features/today/TodayPage` | 已完成 |
| 我的助理 / 助理配置（完整设置 Tab、检查点、部署、学习、模板） | `/agents`、`/agents/:botId` | `features/bots/*` | 已完成 |
| 本地群聊 / 共享群聊 | `/rooms/local/:roomId`、`/rooms/shared/:roomId` | `features/rooms/*` | 已完成 |
| 好友与私聊 / 邀请中心 / Host 管理 | `/connections` | `features/connections/ConnectionsPage` | 已完成 |
| Gateway 账号 / PWA / 远端主机 / 远端 Bot / Code Agent | `/gateway`、`/pwa`、`/remote-hosts`、`/remote-bots` | `features/connections/*` | 已完成 |
| 能力总览 / 模板 / Skills / MCP / 连接器 / 插件 | `/capabilities`、`/templates`、`/skills`、`/mcp`、`/connectors`、`/plugins` | `features/capabilities/*` | 已完成 |
| 资源库 / 知识库 / 记忆 / 文档 / 保管库 / 站点与手册 | `/library`、`/knowledge`、`/memory`、`/documents`、`/vault`、`/sites` | `features/library/*` | 已完成 |
| 例行任务 / 定时任务 / 工作流 / 网页任务 / 收件箱 | `/routines`、`/scheduled`、`/workflows`、`/webjobs`、`/inbox` | `features/routines/*` | 已完成 |
| 设置（通用/外观/模型/运行/语音/Code Agent/简报/数据/账号更新） | `/settings` | `features/settings/*` | 已完成 |
| 组件目录（新增） | `/ui-kit` | `app/UiKitPage` | 已完成 |

## 全局能力 / 重型引擎

| 能力 | 新实现 | 状态 |
|---|---|---|
| 统一页面头部（侧栏开合 + 关闭 X） | `ui/layout/PageHeader.tsx` | 已完成 |
| Kit / Overlays / 主题 / 全局 SSE / Query | `ui/*`、`core/*` | 已完成 |
| 右侧面板宿主 + 工作区 / 产物 / 浏览器 / 终端 / 远程桌面 | `features/panels/*` | 已完成 |
| 语音通话（WebRTC/AudioWorklet） | `features/voice/*` | 已完成 |
| 桌面桥接 / DesktopOverlay / PWA 推送与安装/更新提示 / Debug 捕获 | `features/platform/*` | 已完成 |
| 桌面形象「悦悦」占位版（透明置顶桌宠窗口、拖动/托盘/右键/鼠标穿透/位置持久化、接入主助理状态与语音通话） | `features/avatar/*`、`apps/desktop/src/avatar*.ts` | 已完成（占位立绘使用 CC0 开源图，见 `assets/CREDITS.md`） |
| 纯模块 / i18n / 旧测试迁移 | `core/legacy/*`、`tests/unit/*` | 已完成 |
| 旧 `packages/client/src/ui` | 已删除；`@hl/client` 仅保留稳定 core 传输 | 已完成 |

## 验证记录

- [x] `pnpm check` / `pnpm check:web` / `pnpm check:next`
- [x] `pnpm test:next`（Vitest + RTL）
- [x] 旧单元测试迁移（43 项通过）
- [x] `pnpm arch:check` / `pnpm arch:check:next`
- [x] `pnpm web:build` / `pnpm web:next:build` / `pnpm bundle:check:next`
- [x] `pnpm test:next:ui`（Playwright：壳层、全部路由、对话/建群流程、UX 基线、逐页点击交互、Gateway 交互）
- [x] 侧栏 Bot 主 Bot 置顶 + 分组折叠/搜索/持久化、好友分组、移动端抽屉 Esc/关闭
- [x] 根页面关闭窗口（桌面 bridge）/子页面返回关闭、窗口最小化/最大化/关闭、登录页窗口控制
- [x] 右侧多标签工作区侧边栏（文件/终端/浏览器/产物/远程桌面统一标签切换、拖拽宽度持久化与旧键兼容、最大化/还原、Esc 焦点归还、移动端 Sheet）
- [x] 对话执行过程按 AI 轮次分组（轮数/步数/用时/异常摘要、首次工具调用预览、步骤详情按需展开、旧记录平铺分页）
- [x] 桌面形象「悦悦」占位版：透明置顶窗口、拖动与位置持久化、多显示器夹取、托盘/右键菜单、显示切换与鼠标穿透、语音/主助理状态联动、设置页外观卡片
- [x] 页面头部固定（滚动到底不消失）、无外层滚动、无横向溢出
- [x] 旧 UI 测试回归：`local-anonymous-ui`、`memory-ui`
- [x] `pnpm web:smoke`（新前端冒烟脚本）

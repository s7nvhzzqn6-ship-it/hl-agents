# Web 与桌面端

Web 与 Electron 桌面端共用 `packages/client` 的 React 界面；`packages/host` 提供 HTTP + SSE 服务，`apps/web` / `apps/desktop` 只是宿主壳。

## 启动

```bash
pnpm web          # host + 已构建 UI，127.0.0.1:8787
pnpm web:ui       # 另开终端：Vite 5173，代理 /api 与 /auth
pnpm web:lan      # 监听局域网
pnpm web:build    # 构建 apps/web/dist
pnpm desktop      # Electron 开发模式
pnpm desktop:build
```

首次打开终端打印的一次性 bootstrap URL 会设置 HttpOnly cookie；之后只认 cookie。手机连接需 HTTPS 反向代理或 `pnpm web:lan`，设置 → 远程连接显示地址、配对链接与二维码。

桌面端有可用配置时内嵌 host；没有配置则显示连接页，可粘贴 `pnpm web` 打印的 bootstrap URL。设置 `HL_DESKTOP_LAN=1` 让内嵌 host 监听局域网。

## 页面与入口

- 侧栏：Bot 列表、分组、@ 直连侧边对话；底部「定时任务」与「全局设置」。
- 聊天头部：「长期记忆」「知识库」按钮，分别打开对应 Bot 的独立页面。
- Bot 配置：基础信息、工具及 MCP、Skills、MCP、连接器、任务与记忆。
- 全局设置：模型池与默认模型、通用默认值、Skills、MCP、连接器、远程连接、运行信息。
- 定时任务：列表 / 筛选 / 搜索、启停、立即运行、编辑弹窗与运行记录；可指定主 Bot 或专助手。

## 主要交互

- 聊天：流式输出、刷新恢复、模型下拉切换、文件上传 / 拖拽 / 粘贴；单文件 50 MB，每条消息最多 8 个附件。
- 附件存到该 Bot 工作区的 `.hl/uploads/<日期>/`，路径随消息交给 Agent 读取。
- 任务面板展示 `TaskStore` 中的专助手任务与结果，按 `task.changed` 事件刷新。
- 记忆页展示 `MEMORY.md` 手写内容、结构化事实、情景时间线与 Git 提交历史；自动事实投影块只读。
- 知识库页展示每个 Bot 独立的文档与索引，和记忆完全分开。
- 保险库页管理 `vault://` 条目与域名 allowlist；工具只拿到注入值，不接触明文。

Bot 级开关语义：

- `enabledTools` / `enabledSkills` / `enabledConnectors` / `enabledMcpServers`：省略为全部启用，空数组为全部关闭。
- `enabledMcpTools`：省略为所选 server 的全部工具。
- MCP 工具由 MCP Tab 控制，不受 `enabledTools` 影响。

## API 概览

主要 REST 入口：`/api/meta`、`/api/host`、`/api/events`（SSE）、`/api/bots`、`/api/settings`、`/api/tasks`、`/api/inbox`、`/api/remote`、`/api/fact-proposals`、`/api/scheduled-tasks`。Skills、MCP、Connectors、记忆、知识库与 Vault 各有独立路由；以 `packages/host/src/server.ts` 为准。

数据目录 `~/.hl/web` 使用 0700/0600 权限，`host.lock` 保证同一目录只有一个 host。

## 验证

```bash
pnpm exec playwright install chromium
pnpm web:smoke
pnpm desktop:smoke
```
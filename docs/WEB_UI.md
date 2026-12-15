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

桌面端首次启动显示配置向导：填写 provider、模型、API Key、接口地址和工作目录后会写入 `~/.hl/config.yaml` 并启动内嵌 host。已有本地配置时直接内嵌 host；也可以从向导进入连接页，粘贴 `pnpm web` 打印的 bootstrap URL。设置 `HL_DESKTOP_LAN=1` 让内嵌 host 监听局域网。

## 页面与入口

- 侧栏：Bot 列表、分组、@ 直连侧边对话；底部仅保留「全局设置」。
- 聊天头部：「历史对话」「长期记忆」「知识库」「定时任务」按钮；历史对话按时间回看压缩前的全部交流，不会新建会话。
- Bot 配置：基础信息、工具及 MCP、Skills、MCP、连接器与记忆。
- 全局设置：模型池与默认模型、通用默认值、用量看板、数据备份、Skills、MCP、连接器、远程连接、运行信息。
- 全局设置 → 用量：按 7/30/90 天查看输入/输出/缓存 token、调用次数与预估费用，并按模型和 Bot 拆分；费用依赖「模型」里填写的每百万 token 单价。
- 定时任务：列表 / 筛选 / 搜索、启停、立即运行、编辑弹窗与运行记录；触发方式支持定时 / cron / 文件变化 / webhook，执行内容可选 Bot 指令或工作流，并可配置通知通道。新建任务自动归属当前 Bot，无需选择；编辑旧任务沿用原 Bot；列表与全局搜索只显示当前 Bot 的任务。
- 工作流：独立于 Bot 会话的固定流程；从定时任务页「工作流」按钮进入，页内可一键「返回定时任务」，另有编辑弹窗、模板空状态与运行时间线。新建流程自动归属当前 Bot，Bot 步骤默认继承该 Bot；列表与全局搜索只显示当前 Bot 的流程。步骤类型为 Bot / 条件 / 人工卡点 / 通知 / 等待，条件由宿主求值；运行实例保存定义快照，编辑定义不影响在途实例。审批走全局审批队列，工作流审批弹窗可跳转到运行记录；`Ctrl/⌘K` 可搜索工作流。

## 主要交互

- 聊天：流式输出、刷新恢复、模型下拉切换、文件上传 / 拖拽 / 粘贴；单文件 50 MB，每条消息最多 8 个附件。
- 附件存到该 Bot 工作区的 `.hl/uploads/<日期>/`，路径仍随消息给出；同时图片作为多模态输入，文本 / PDF / Word / Excel 会提取正文注入消息，不支持的格式明确提示按路径读取。
- 已完成的轮次可「编辑并重发」或「重新生成」：当前会话从该轮重跑，会话记录（audit log）仍保留旧轮次。
- `Ctrl/⌘K` 全局搜索会话记录、记忆、知识库、定时任务、工作流与 Bot；`Ctrl/⌘/` 查看快捷键并管理自定义快捷指令；输入框敲 `/` 插入模板。
- 全局设置 → 通用 → 界面主题支持浅色 / 深色 / 跟随系统，选中即保存。
- 记忆页展示 `MEMORY.md` 手写内容、结构化事实、情景时间线与 Git 提交历史；自动事实投影块只读。
- 知识库页展示每个 Bot 独立的文档与索引，和记忆完全分开。
- 保险库页管理 `vault://` 条目与域名 allowlist；工具只拿到注入值，不接触明文。
- 工具默认直接执行，不再逐次弹出确认框；`approveTool` 仅在显式启用审批时生效。同一轮里模型一次返回多个互不依赖的 `tool_calls` 时，运行时并行执行只读/幂等工具与显式声明可并行的 `bash`（写操作和需审批工具仍串行）。系统提示要求把独立网络探测合并并发、给请求设置短超时，避免串行等待多个超时。
- Bot 配置可挂载 pi / CodeBuddy 执行手；`read/write/edit/bash` 保留，提示词引导编码任务优先走 `code_task`。能力范围里的 Skills 改为列表 + 开关，默认全部关闭，逐项打开才会注入。
- 内置工具：`web_search` 联网搜索（默认依次尝试 Bing 与 DuckDuckGo，可用 `HL_SEARCH_BASE_URL` 换 SearXNG）、`workspace_search` 工作区全文检索、`image_generate` 生成图片并保存到 `.hl/generated/`、`parallel` PTC 风格并行批量调用（最多 8 个独立子调用；同一批多个 `tool_calls` 也会并发执行只读/幂等工具与 `bash`）。桌面端另有共享浏览器工具组（`browser_open` / `snapshot` / `screenshot` / `act` / `read` / `observe` / `wait` / `tabs` / `handoff`），代理由 `HL_BROWSER_PROXY` 配置；遇到「Verify you are human / 正在进行安全验证」复选框会自动识别并点击等待通过，失败时提示用 `browser_handoff` 请用户协助，详见 README。
- 全局设置 → 模型：可选 Ollama 本机模型，并指定备用模型；主模型失败且未输出内容时自动切换。
- 全局设置 → 通用：界面主题与语音输入 / 朗读开关；语音开关只保存在本机浏览器。
- 模型编辑弹窗支持「测试连接」，保存前验证 key、baseUrl 与模型 ID。
- 全局设置「数据」导出 host 数据、Bot 和技能为 JSON；导入后写入待恢复文件，重启 host 后生效。

Bot 级开关语义：

- `enabledTools` / `enabledSkills` / `enabledConnectors` / `enabledMcpServers`：省略为全部启用，空数组为全部关闭。
- Bot 配置 → Skills 的「专属扫描目录」只对当前 Bot 生效，与全局 Skills 扫描目录叠加；同名技能沿用全局优先。
- `enabledMcpTools`：省略为所选 server 的全部工具。
- MCP 工具由 MCP Tab 控制，不受 `enabledTools` 影响；连接器工具同时受 `enabledTools` 约束，工具 Tab 关闭后运行时不再注册。

## API 概览

主要 REST 入口：`/api/meta`、`/api/host`、`/api/events`（SSE）、`/api/bots`、`/api/settings`、`/api/inbox`、`/api/remote`、`/api/fact-proposals`、`/api/scheduled-tasks`。Skills、MCP、Connectors、记忆、知识库与 Vault 各有独立路由；以 `packages/host/src/server.ts` 为准。

数据目录 `~/.hl/web` 使用 0700/0600 权限，`host.lock` 保证同一目录只有一个 host。

## 验证

```bash
pnpm exec playwright install chromium
pnpm web:smoke
pnpm desktop:smoke
```
# 架构总览

本文只描述当前代码中的实现。未实现的 daemon、RPC、SQLite、外部日历与角色层不在范围内。

## 包与职责

> **结构重构说明（2026-12）**：`@hl/protocol` 已更名为 `@hl/contracts`（纯契约、零运行时依赖）；新增 `@hl/orchestration`（状态机内核接口）、`@hl/fabric`（节点通信契约）、`@hl/capabilities`（能力统一注册）、`@hl/domain-*`（6 个领域数据层包）。领域 store 已迁入对应 domain 包，host 侧保留重导出兼容。`@hl/contracts` 的 identity/envelope/capabilities/deployment/domain 契约为未来「用户登录 + 中心控制面 + 远端 bot 节点」铺路，本次不实现网络/账户。新增功能请用 `node scripts/generate-feature.mjs <domain> <name>`，并用 `pnpm arch:check` 校验结构。

| 路径 | 职责 |
|---|---|
| `packages/ai` | Provider 契约、每供应商独立适配器、流式输出与用量；`src/voice/` 为协议无关的语音适配（STT/TTS HTTP 与流式解析、OpenAI Realtime 事件映射与端点推导、分句/朗读文本处理），零运行时依赖 |
| `packages/agent-core` | Agent 循环、工具与事件类型 |
| `packages/harness` | 共享 Agent 运行时、配置解析、内置工具（`read/write/edit/bash`、`http_request`、`browser`、`web_search`、`workspace_search`、`image_generate` / `image_view`、`parallel`、`update_plan`）、远程工作区 SSH/SFTP 抽象、MCP / Skills / Connectors 客户端与电脑操作后端（`src/computer/`：本机 Windows PowerShell 脚本、远端 SSH Linux Python helper、21 个 `computer_*` 工具与门禁） |
| `packages/plugin-sdk` | 应用型插件协议（stdio NDJSON JSON-RPC）与插件侧 SDK（`runPlugin` / `definePlugin` / 原子 JSON 存储），零依赖 |
| `packages/plugin-smart-home` | 内置「智能家居」插件后端：独立 Node 进程、模拟户型与 22 个设备、3 个 `smart_home_*` 工具、`getState`/`setDevice` uiApi、`device.changed` 事件 |
| `packages/contracts` | host 与 client 共享的 Bot、Memory、Schedule、Workflow、Computer、Voice、Plugin 等类型与工具数据解析（原 `protocol`） |
| `packages/host` | HTTP/SSE 服务、BotManager、记忆 / 知识库 / 自学习 / 主动思考、MCP、Skills、Connectors、定时任务、工作流、用量与诊断存储；`src/voice/` 为语音通话会话状态机、WS 升级路由、级联/实时引擎与委托工具；`src/manager/` 存放按领域拆出的 API 门面层 |
| `packages/code-agents` | pi / CodeBuddy 执行手适配、`code_task` 等工具、执行手配置与会话日志存储 |
| `packages/client` | React UI：App、聊天、语音通话层（`ui/voice-call/`）、工作区面板（产物 / 浏览器 / 终端 / 远程桌面 / 审阅）、设置、记忆、知识库、技能、MCP、连接器、定时任务、工作流、收件箱与历史搜索 |
| `apps/web` | Vite 静态站点壳 |
| `apps/desktop` | Electron 桌面壳；有可用配置时内嵌 host 并启动独立进程，否则显示连接页；含内置浏览器桥接与文件打开关联 |

`packages/ai/src/providers/` 中 `openai-compatible.ts` 只放共享 SSE 客户端；`deepseek.ts`、`openai.ts`、`qwen.ts`、`kimi.ts`、`mimo.ts`、`claude.ts`、`google.ts`、`ollama.ts` 各放自己的请求差异；`createProvider()` 按 `ProviderKind` 选择适配器。

`packages/host/src/manager/` 是 `BotManager` 的分层门面，按领域拆到独立文件后通过原型装配挂回核心类，对外调用方式不变：

- 领域 CRUD 与视图：`knowledge-api.ts`、`vault-api.ts`、`skills-api.ts`、`mcp-api.ts`、`scheduled-api.ts`、`workflow-api.ts`、`connector-api.ts`、`code-agent-api.ts`、`memory-api.ts`、`settings-api.ts`、`usage-api.ts`、`history-api.ts`、`proactive-api.ts`、`inbox.ts`、`uploads.ts`、`directory-api.ts`、`workspace-api.ts`、`computer-api.ts`
- Bot 与会话编排：`bot-admin.ts`、`bot-lifecycle.ts`、`bot-views.ts`、`conversation-state.ts`、`turn-admission.ts`、`turn-start.ts`、`turn-runner.ts`、`delegation-backfill.ts`、`context-reload.ts`、`consolidation-runner.ts`、`runtime.ts`、`approvals.ts`、`shell-api.ts`、`workflow-glue.ts`
- `tools/`：按领域拆出的工具构建器（`admin-tools.ts` 管理、`automation-tools.ts` 定时任务与工作流、`collaboration-tools.ts` 委派与主 Bot 通知、`context-tools.ts` 上下文自管理、`diagnostics-tools.ts` 宿主日志、`knowledge-tools.ts`、`memory-tools.ts`、`vault-tools.ts`）
- `errors.ts`：统一的 `HttpError`

核心 `manager.ts` 只保留状态与编排：`init` / `close`、`ensureState`、runtime 构建、Turn 主链路与事件广播。新增领域逻辑优先放进 `manager/`，避免核心类继续膨胀。

`packages/client/src/ui/` 以 `App.tsx` 为壳：`ui/app/` 放通用展示组件、输入框与格式化工具，`ui/knowledge/`、`ui/mcp/`、`ui/code-agent/`、`ui/bot-settings/`、`ui/vault/`、`ui/global-settings/` 放对应面板的纯函数与子组件；`bot-avatar.tsx` 与 `avatar-shapes.ts` 是项目自研的声明式 SVG/CSS 头像系统。右侧工作区面板（`WorkspacePanel.tsx`、`BrowserPanel.tsx`、`terminal-panel.tsx`、`remote-desktop-panel.tsx` 等）与 `ArtifactPanel.tsx` 负责产物、浏览器、终端和远程桌面；面板本身只保留状态与编排；知识库、MCP、设置、Bot 配置、工作区子面板等通过 `React.lazy` 按需加载，首屏只带主对话壳。`ui/app/chunk-preload.ts` 集中登记这些 chunk，入口悬停/聚焦或 pointerdown 时预取，不做登录后全量空闲加载；`ui/app/view-cache.ts` 缓存面板上一次成功拉取的视图，二次进入先渲染缓存再后台刷新。

依赖方向：`client / desktop / web → protocol + host HTTP/SSE`；`host → protocol + harness + agent-core + ai + code-agents`；`harness → protocol + agent-core + ai`。

## 运行链路

### Web / 桌面

1. `pnpm web` 启动 host，默认监听 `127.0.0.1:8787`。桌面端首次启动先写本地配置，再启动内嵌 host；手机等远程访问走 Gateway 用户入口。
2. 连接 Gateway 后 REST 与 SSE 使用 Gateway 会话 cookie `hl_gw_session`；未连接 Gateway 的本地设备模式仅接受本机 loopback 并自动作为本机 owner。
3. React 客户端通过 `/api/events`（SSE）接收 Bot、Turn、Approval、MCP、连接器与定时任务事件，通过 REST 读取和修改状态。
4. `BotManager.startTurn` 组装上下文、注入工具、调用 Provider、执行工具并广播事件。同一批 `tool_calls` 中只读/幂等工具与显式 `parallelSafe` 的 `bash` 由 `AgentRuntime` 并发执行，写操作与需审批工具仍串行，结果消息按调用顺序写回；`parallel` 工具提供 PTC 风格的多子调用并发入口（最多 8 个）。工具默认直接执行；只有显式启用审批回调时才通过 `approval.requested` 等待用户确认。挂了执行手的 Bot 仍保留 `read/write/edit/bash`，由角色提示词引导编码任务优先走 `code_task`，不做代码层强制移除。主模型失败且尚未输出内容时自动降级到备用模型；模型条目可引用保管库备用 Key，401 时自动切换重试。上游内容审核/网关拦截（HTTP 400）时按改写规则做同义改写并重试一次。
5. 语音通话通过第三个 WebSocket 升级路由 `/api/voice/call/ws?botId=...` 接入（`host/src/voice/call-ws.ts`，复用 cookie + Origin + `canAccessBot`）。`call-session.ts` 管理单次通话状态机并选择 `cascade-engine.ts`（VAD/utterance → STT → 普通 `startTurn({channel:"voice"})` → 流式分句 TTS）或 `realtime-engine.ts`（上游 OpenAI 兼容 Realtime WS 双向桥接，工具调用 `delegate_to_bot` 经 `delegation.ts` 启动 `silent+background` 回合）。打断走 `manager.interruptTurn` 的干净中断路径，被打断 Turn 保留部分文本且不写失败摘要；相关协议与设置见 [VOICE.md](VOICE.md)。

### 定时任务

`BotManager` 的 15 秒 tick 扫描到期任务。先推进并持久化 `nextRunAt`，再对目标 Bot 调用 `startTurn`。结果写入任务运行记录；开启「静默运行」（`silent: true`）的任务使用静默 Turn，结果只进运行记录、不进入对话；事件广播到打开的 UI。

## 数据位置

host 数据默认在 `~/.hl/web`：

- `settings.json`：全局模型池、默认值、电脑操作设置、语音通话设置（`voice`，含上游语音服务 Key）与远端 SSH 连接
- `bots/<id>/`：每 Bot 运行设置 `settings.json`、会话 `conversation.json` 与只追加的 `log.jsonl`
- `inbox.json`、`notification-preferences.json`、`scheduled-tasks.json`、`workflows.json`、`fact-proposals.jsonl`
- `mcp.json`、`mcp.d/`、`mcp-catalog.json`：MCP 配置
- `plugins/`：旧版工具级插件记录 `<id>.json` 与内置/外置插件状态 `state.json`；`plugin-data/<id>/`：每个应用型插件的私有数据目录（如智能家居 `state.json`）。外置应用型插件位于 `~/.hl/plugins/<id>/`（`plugin.json` + 后端进程 + 可选 `ui/`），由宿主 `PluginService` + `PluginSupervisor` 以独立子进程托管，详见 [PLUGINS.md](PLUGINS.md)
- `code-agents/<botId>/`：执行手会话 `session.json` 与分 provider 的运行日志（`pi.log` / `codebuddy.log`，自动轮转）；`code-agents/configs/`：执行手全局配置
- `vault/`：保管库密文、条目与提案
- `connectors/`：连接器受管包、本地扫描目录与 manifest
- `usage/`：按天模型用量账本；`metrics/`：按轮 token/缓存指标与错误计数（`turns-*.jsonl`、`errors-*.jsonl`）
- `guard-rewrite.json`：内容审核拦截后的同义改写规则（可用 `HL_GUARD_REWRITE_CONFIG` 覆盖路径）
- `rooms/<roomId>/`：群聊时间线 `timeline.jsonl`、成员会话 `sessions/<sessionId>/session.json` 与房间附件 `uploads/`
- `host.lock`：单 host 锁

电脑操作的运行期状态不落在数据目录，而在系统临时目录 `%TEMP%\hl-computer`（可用 `HL_COMPUTER_STATE_DIR` 覆盖）：`stop.flag` 急停标记、`guard.pid` / `guard.json` 接管提示条进程、脚本副本 `scripts/*.ps1`。工作区为 SSH 远端的 Bot 使用远端 Linux 后端：helper 与状态放在远端 `/tmp/hl-computer`，截图拉回宿主后缓存在 `remote/<connectionId>/screenshots`。

备份导出 `~/.hl/web`、`~/.hl/bots`、`~/.hl/skills` 为 JSON；导入写入 `~/.hl/restore-pending.json`，下次 host 启动时在 store 初始化前应用。

Bot 身份与长期数据默认在 `~/.hl/bots/<id>`：

- `bot.json`：身份、名称、用途、状态与分组
- `SOUL.md`：人格 prompt
- `memory/`：Git 版本化记忆（`MEMORY.md` 与 `structured/` 下 `facts.jsonl`、`episodes.jsonl`、`pending.jsonl`、`session-state.json`）
- `knowledge/`：独立知识库
- `notes/`：该 Bot 的私有笔记
- `learning/`：脱敏轨迹、召回统计、试用期规则、技能升级记录与审计；SOUL 快照也在此目录。不进入备份。
- `proactive/`：主动思考的建议、配置、预算与审计；只在用户采纳后才回写对话。不进入备份。

文件采用 0600 原子写，目录 0700；同一数据目录只允许一个 host。

## 边界与限制

- Provider 统一走 OpenAI 兼容 chat/completions；内置实现覆盖 DeepSeek、OpenAI、千问、Kimi、MiMo、Claude、Gemini 与 Ollama，差异只在默认端点、key 环境变量与思考参数。
- 多用户共享同一 host，靠会话认证与按 ownerUserId 的可见性策略严格隔离（路由、搜索、收件箱、SSE、委派、节点均按租户过滤）；不引入 SQLite / Redis / 外部消息队列，任务 / 委派 / 节点状态用 JSON 原子写 + 进程内调度。
- 远端 Bot 部署采用「控制面 + 节点 agent + 每 Bot 独立子进程」：AgentRuntime 与模型调用留在控制面，节点子进程只做受控工具执行与工作区 FS RPC；单节点按租户归属、可托管同租户多个 Bot。协议与安全模型见 [REMOTE_NODES.md](REMOTE_NODES.md)。
- 群聊房间（`packages/host/src/rooms/` + `packages/domain-bots/src/room-*.ts`）：独立房间时间线与成员会话，共享 Bot 级执行权，自动接龙、停止边界、房间作用域审批；不变更私聊 `conversation.json`，详见 [GROUP_CHAT.md](GROUP_CHAT.md)。
- 任务中心从会话状态派生统一 TaskView，经 `task.changed` 增量推送；委派有持久化账本（先登记后启动、重启恢复、deadline 扫描、祖先链环检测），委派结果标记为不可信外部内容且不进入目标 Bot 长期记忆。
- 工具路径限制在 workspace；外部内容（网页、MCP 返回、文件）默认不可信。
- 模型条目可配 `fallbackApiKeyRef`（保管库备用 Key），主 Key 返回 401 时自动切换重试；内容网关拦截时按 `guard-rewrite.json` 规则同义改写后重试一次。
- 电脑操作（`computer_*`）默认禁用（不注册工具）；本机后端仅支持 Windows，工作区为 SSH 远端的 Bot 自动改走远端 Linux 后端（GNOME Wayland / X11、`gnome-screenshot`、uinput、AT-SPI）。模式与门禁在 `packages/harness/src/computer/tools.ts`，`/computer` 批准按 Bot 存内存（重启需重新批准），急停热键与提示条由独立进程负责（Windows PowerShell/WPF；远端桌面会话内 tkinter）；详见 [COMPUTER.md](COMPUTER.md)。
- MCP server 与连接器需要显式配置 / 信任；敏感值通过 Vault 引用注入，不进入上下文或日志。
- 定时任务按宿主本地时区计算；错过 24 小时内的触发点补跑一次并标记延迟，更早的记为 missed，避免开机集中补跑；静默运行的任务结果只写入运行记录、不进入对话。

## 验证

```bash
pnpm check
pnpm check:web
pnpm test
pnpm web:smoke
pnpm desktop:smoke
```
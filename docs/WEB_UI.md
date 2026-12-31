# Web 与桌面端

Web 与 Electron 桌面端共用 `packages/client` 的 React 界面；`packages/host` 提供 HTTP + SSE 服务，`apps/web` / `apps/desktop` 只是宿主壳。

## 启动

```bash
pnpm web          # host + 已构建 UI，127.0.0.1:8787
pnpm web:ui       # 另开终端：Vite 5173，代理 /api 与 /auth
pnpm web:build    # 构建 apps/web/dist
pnpm desktop      # Electron 开发模式
pnpm desktop:build
```

登录页只提供账号密码登录（不再展示 bootstrap 入口）；连接 Gateway 后账号统一使用 Gateway 账号；未连接 Gateway 的本地设备模式仅允许本机 loopback 访问并自动作为本机 owner，没有本地账号/登录，非 loopback 访问返回 `GATEWAY_REQUIRED`。手机等远程访问统一使用 Gateway 用户入口（2026 端口）。

桌面端首次启动显示配置向导：填写 provider、模型、API Key、接口地址和工作目录后会写入 `~/.hl/config.yaml` 并启动内嵌 host。已有本地配置时直接内嵌 host（独立进程，避免重复启动的数据目录锁冲突）；也可以从向导进入连接页，填写 Host 地址（如 `http://127.0.0.1:8787`）。

## Hermes 式工作台（新界面）

默认启用 Hermes 风格的工作台壳：最左侧 52px 导航轨依次是 **对话 / 智能体 / 连接 / 能力 / 资源库 / 例行任务**，设置固定在导航轨底部；其右侧是随分区切换的侧栏（对话/智能体显示 Bot 列表，其余分区显示子导航与当前 Bot 上下文）。顶栏跨页面统一，提供命令面板、语音通话、历史/面板入口与右侧工作区分屏开关。

- **智能体**：Bot 卡片列表 + 每个 Agent 的概览页（状态、默认模型、工作目录、最近对话、已启用能力）与独立配置页。
- **连接**：好友与私聊内嵌在总览（好友页签内含「电脑」页签：接受主机邀请、管理成员与邀请、指定桌面控制用户、轮换 hostSecret 等）；Gateway 账号、手机端与通知、远端主机（SSH）、远端 Bot 实例都是连接分区下的独立页面，不再借道全局设置。
- **能力 / 资源库 / 例行任务**：分区总览 + 已有 Skills / MCP / 连接器 / 插件 / 模板 / 知识库 / 记忆 / 保管库 / 定时任务 / 工作流 / 收件箱页面；这些页面始终带有当前 Bot 上下文。
- **设置**：全局设置与 Bot 配置都改为整页形态（复用原有表单与分区搜索），不再以弹窗堆叠；只保留偏好与系统项（通用 / 外观 / 模型 / 电脑操作 / 语音通话 / 用量 / 运行日志 / 数据 / 已归档 Bot / 关于）。设置 → 外观可切换界面模式、界面密度与强调色。
- **侧栏**：新壳只有一个「设置」主入口（导航轨底部）；Bot 侧栏不再放好友列表、全局设置按钮或折叠图标轨，分区侧栏只导航当前分区页面。
- **Simple / Advanced**：新用户默认 Simple（只保留导航、Bot 侧栏与对话）；Advanced 额外提供右侧工作区分屏、Bot 面板、历史按钮与更多顶栏动作。可在 设置 → 外观 随时切换，偏好保存在本机 localStorage。
- **回退开关**：设置 → 外观可切回「经典界面」，也可以临时用 `?shell=classic`（或 `?density=advanced`）覆盖；回退不迁移或破坏任何数据。
- **命令面板**：`Ctrl/⌘ K` 除了搜索对话/记忆/知识库/任务，还可以直接跳转七个分区、切换 Bot、打开当前 Bot 概览/配置与外观设置。
- **主题与强调色**：浅色 / 深色 / 跟随系统仍在 设置 → 通用；强调色支持暖铜（默认）/ 青绿 / 靛蓝 / 玫红。

## 页面与入口

- 侧栏（经典界面 / `?shell=classic`）：主 Bot（显示当前活动与未读徽标）、其他 Bot 与分组（可折叠）、好友、新建与搜索 Bot；底部为「全局设置」。新界面 Bot 侧栏只保留 Bot 列表。
- 顶栏：全局搜索、语音通话、历史对话、Bot 面板（Advanced）、工作区面板开关（Advanced）与窗口控制按钮；「更多」菜单只保留检查点 / Agent 概览等动作入口，导航统一走左侧导航轨和分区侧栏。
- 聊天输入框：`@` 提及其他 Bot 时把消息转发给目标 Bot，结果回填当前对话；任务执行中可以新开排队任务或对当前任务「插话」；支持点击输入框截图按钮或按全局快捷键 `Alt+A` 截图：桌面端为原生全屏冻结截图（铺满整个桌面直接框选、标注，不走 `getDisplayMedia`），浏览器端在页内框选、标注后作为图片发送；顶部和聊天输入框工具栏的麦克风按钮（`data-testid="open-voice-call"` / `open-voice-call-composer`）发起「语音通话」——当前所选引擎（级联的 STT+TTS 或原生实时）未配置完整时提示原因并直接打开 设置 → 语音通话，否则进入全屏通话层：持续开麦、流式字幕与语音播报、随时开口打断、手动打断（仅停播/停生成，不发起新回合）、静音与挂断。通话产生的回合带「语音通话」标识留在原 Bot 会话中；被打断回合保留已生成部分文本并标 `interrupted`。同一 Bot 同时只允许一个活动通话；浏览器麦克风需安全上下文（`localhost`/HTTPS/桌面端），局域网 HTTP 访问会提示去配置或改用 HTTPS。
- 右侧工作区面板：多标签，可新建审阅、浏览器、文件管理器、终端、远程桌面、**任务**（以及打开的产物文件）；启动时默认收起，由用户或 Agent 操作打开。同一时刻只显示一个面板，产物面板与工作区/浏览器面板互斥。
- 执行过程与执行详情：按「AI 请求轮次」分组展示，每轮下是单行紧凑的工具步骤（点击单步展开参数/输出）；顶部与底部摘要显示 `X 轮 · Y 步操作`，历史轮默认折叠，运行中自动展开当前轮并跟随最新。旧版本记录没有保存每步所属轮次时，不生成「历史步骤」伪分组，而是按执行顺序平铺步骤：轨迹里首屏显示 8 步并可继续展开，详情弹窗每次多显示 30 步。没有工具的简单回答不展示空执行区。
- 任务中心（工作区「任务」标签）：按 Bot 分组展示运行中 / 排队 / 等待审批 / 最近失败任务，显示来源、耗时、计划与工具进度、节点标识，支持取消、重试与跳转对应 Bot；数据来自 `GET /api/tasks/active` 并由 `task.changed` 事件实时刷新。侧栏每个 Bot 行显示运行任务标题与排队数。
- 路由：能力页通过 URL hash（如 `#?p=knowledge`）镜像，可深链分享、浏览器前进/后退；`?overlay=desktop`、`?workflowRun` 查询参数保持兼容。会话状态与 SSE 不受导航影响（页面常驻挂载）。
- 检查点（顶栏「更多」→ 检查点）：会话级快照，执行任务时自动创建，也可手动创建。恢复会把工作区文件与对话一并回退到该时点；快照存宿主数据目录，敏感文件（`.env`/密钥/Vault）自动跳过、内容脱敏，仅保留最近 10 个。
- 全局设置左侧分区搜索框只过滤真实设置项（10 个分区）；旧的 `settings&a=inbox / templates / skills / gateway …` 深链会自动重定向到对应一级分区页面。
- Bot 身份色：Bot 配置 → 基本页可设置身份色，覆盖按 id 哈希的默认头像色；Bot 的 `ui` 描述符还支持按类型裁剪配置 Tab（缺省全部显示）。
- Bot 配置（右键 Bot 卡片）：标签页为**基本 / 工具 / Skills / MCP / 连接器 / 编码助手 / 人格 / 自学习**。基本页包含头像、名字、模型、分组、上下文自动摘要状态、工作区与环境（Windows / WSL / 远端 · SSH）、最多 AI 轮数、最多操作步数、自动弹出远程桌面等；聊天区模型下拉可切换模型、思考强度与上下文预算。
- MCP 管理：全局设置 → MCP 页面与管理工具（`mcp_list` / `mcp_test` / `mcp_save` / `mcp_control`，仅 Host 所有者/管理员名下 Bot 可用）；支持 HTTP/stdio，敏感值不回显；任务运行中也可保存，新 MCP 工具从下一轮对话起生效。
- 全局设置：分为两组——常用（通用 / 外观 / 模型 / 电脑操作 / 语音通话）、管理与数据（用量 / 运行日志 / 数据 / 已归档 Bot / 关于）。连接配置在「连接」分区独立页面中维护：Gateway 账号可配置地址、CA 证书、查看隧道/绑定状态、退出登录或切换账号并解绑本机。
- 全局设置 → 语音通话：选择并配置两种通话引擎——级联（STT 批量/流式转写 + 任意文本模型 Bot + 流式 TTS，带 VAD 灵敏度/静音端点/最短语音参数；STT 可填 Base URL、模型、Key、语言、端点路径/WS 地址，TTS 可填 Base URL、模型、Key、音色、语速、音频格式含 `pcm`、采样率与「流式输出（优先）」；保存后可用「试录转写」「试听」验证，试听会显示实际生效的流式模式）或原生实时（OpenAI Realtime 兼容协议：Base URL、模型、Key、音色、VAD 模式与静音时长、输入/输出采样率、可选 WS 路径、是否启用 `delegate_to_bot`）。API Key 只存 Host `settings.json`，界面显示占位与“留空保留/清除”，不显示明文；未就绪时对应引擎不可用于通话。具体端点示例、隐私/成本与排障见 [VOICE.md](VOICE.md)。
- 全局设置 → 运行日志：本地诊断入口，可按宿主日志、每轮指标、错误统计、工具输出、执行手日志查看最近 15 分钟到 7 天的记录（数据来自 `~/.hl/logs` 与 `<dataDir>/metrics`）。
- 全局设置 → 已归档 Bot：查看、恢复或彻底删除归档 Bot；彻底删除会清理该 Bot 的人格、记忆、知识库、笔记、对话记录、定时任务与工作流，不删除用户工作区文件。
- 全局设置 → 用量：按 7/30/90 天查看输入/输出/缓存 token、调用次数与预估费用，并按模型和 Bot 拆分；费用依赖「模型」里填写的每百万 token 单价。
- 全局设置 → 远端 Bot 实例（仅所有者/管理员）：选 SSH 远程主机 + 端口（默认 18789）+ 部署模板 + 实例 ID 一键下发 HTTP worker（写入 `~/.hl/node`，凭证 0600，能力写入 `template.json`），部署后通过「服务器 IP + 端口」调用远端子程序（`GET /health` 探活并声明模板能力、`POST /invoke` 带 Bearer 凭证执行命令，部署模板关闭「工具」时返回 403），列表展示访问地址、模板与在线状态、可撤销凭证；节点已在远端启动时也可手动签发凭证。在 Bot 设置 → 基本 → 远端 Bot 里选择已接入实例即可绑定；部署时会下发打包好的完整 Agent worker（含模型对话与 bash/read/write/list 工具），由远端自己调用模型生成回复；模型配置不写盘，每次对话由控制面按界面选择的模型随 `/invoke` 临时下发给 worker，不再把用户消息当 shell 命令执行。
- 全局设置 → 模板：两类模板统一管理。**Bot 模板**（按用户隔离）从 Bot 设置 → 基本 →「另存为模板」创建，创建 Bot 时可选，套用模型、工具、Skills、MCP、连接器、人格等配置（不含名字/头像/目录/本机绝对路径）；**部署模板**（owner/admin 全局）声明远端实例能力（工具/Skills/MCP/连接器/编码助手/电脑操作/远程主机/自学习），内置全功能/编码强化/极简，可自定义。两类模板均可导出为 `.hltemplate.zip`（`manifest.json` 记录配置与资源清单，含引用的受管技能、连接器、MCP 配置与本地脚本；MCP 敏感字段默认脱敏），也可导入：先预览配置/资源/冲突/脱敏提示，再确认导入；导入的技能/连接器默认不参与远端更新，连接器与 MCP 默认停用，导入不执行任何脚本。
- 定时任务：列表 / 筛选 / 搜索、启停、立即运行、编辑弹窗与运行记录；触发方式支持定时 / cron / 文件变化 / webhook，执行内容可选 Bot 指令或工作流，并可配置通知通道与「静默运行」（结果只留运行记录、不进对话）。新建任务自动归属当前 Bot，无需选择；编辑旧任务沿用原 Bot；列表与全局搜索只显示当前 Bot 的任务。
- 工作流：独立于 Bot 会话的固定流程；从定时任务页「工作流」按钮进入，页内可一键「返回定时任务」，另有编辑弹窗、模板空状态与运行时间线。新建流程自动归属当前 Bot，Bot 步骤默认继承该 Bot；列表与全局搜索只显示当前 Bot 的流程。步骤类型为 Bot / 条件 / 人工卡点 / 通知 / 等待，条件由宿主求值；运行实例保存定义快照，编辑定义不影响在途实例。审批走全局审批队列，工作流审批弹窗可跳转到运行记录；`Ctrl/⌘K` 可搜索工作流。

## 主要交互

- 聊天：流式输出、刷新恢复、模型下拉切换、文件上传 / 拖拽 / 粘贴、输入框截图；单文件 50 MB，每条消息最多 8 个附件。同一 Bot 的多个任务按顺序排队，执行中可定向插话；用户消息可点击复制。
- 附件存到该 Bot 工作区的 `.hl/uploads/<日期>/`，路径仍随消息给出；同时图片作为多模态输入，文本 / PDF / Word / Excel 会提取正文注入消息，不支持的格式明确提示按路径读取。
- 已完成的轮次可「编辑并重发」或「重新生成」：当前会话从该轮重跑，会话记录（audit log）仍保留旧轮次。
- `Ctrl/⌘K` 全局搜索会话记录、记忆、知识库、定时任务、工作流与 Bot；`Ctrl/⌘/` 查看快捷键并管理自定义快捷指令；输入框敲 `/` 插入模板。
- 全局设置 → 通用 → 界面主题支持浅色 / 深色 / 跟随系统，选中即保存；配置目录、默认工作区、主机名与字号也在通用页。
- 记忆页分为时间线、记忆库、`MEMORY.md` 与变更记录：时间线按天合并事实/情景/每日记录并支持筛选、搜索、分页、批量操作与来源跳转；记忆库支持快速添加、分类管理、行内编辑、锁定与恢复；变更记录显示差异并支持撤销/重做；自动整理状态与每日预算在页头可见，可通过 `#?p=memory&a=library&f=<id>` 深链打开条目详情。自动事实投影块只读。
- 知识库页展示每个 Bot 独立的文档与索引，和记忆完全分开。
- 保管库页管理 `vault://` 条目、域名 allowlist 与待确认提案；工具只拿到注入值，不接触明文。
- 工具默认直接执行，不再逐次弹出确认框；`approveTool` 仅在显式启用审批时生效。同一轮里模型一次返回多个互不依赖的 `tool_calls` 时，运行时并行执行只读/幂等工具与显式声明可并行的 `bash`（写操作和需审批工具仍串行）。系统提示要求把独立网络探测合并并发、给请求设置短超时，避免串行等待多个超时。
- Bot 配置可挂载 pi / CodeBuddy 执行手（Windows / WSL / 远端环境分别安装与切换）；`read/write/edit/bash` 保留，提示词引导编码任务优先走 `code_task`。能力范围里的 Skills 改为列表 + 开关，默认全部关闭，逐项打开才会注入。
- 内置工具：`read/write/edit/bash`、`http_request`、`web_search`（支持 `queries` 一次提交最多 8 条独立查询并服务端并发返回压缩摘要；默认依次尝试 Bing 与 DuckDuckGo，可在「全局设置 → 运行环境」换 SearXNG）、`workspace_search`、`workspace_file_link`、`image_generate`（保存到 `.hl/generated/`）、`image_view`、`update_plan`、`parallel`（PTC 风格并行批量调用，最多 8 个独立子调用；同一批多个 `tool_calls` 也会并发执行只读/幂等工具与 `bash`）、`context_manage`、`history_search`、`skill_load` / `skill_search` / `skill_author`、`note_*`、`knowledge_*`、`vault_list` / `vault_propose`、`schedule_*`、`workflow_*`、`bot_delegate`、`bot_notify_main`；默认主 Bot 另有 `bot_list`、`bot_create`、`bot_configure`、`notification_mute`、`host_logs`。桌面端 / 无头运行时另有共享浏览器工具组（`browser`、`browser_open` / `snapshot` / `screenshot` / `act` / `read` / `observe` / `wait` / `tabs` / `handoff` / `script`、`browser_space_*`），代理由「全局设置 → 桌面端」配置；遇到「Verify you are human / 正在进行安全验证」复选框会自动识别并点击等待通过，失败时提示用 `browser_handoff` 请用户协助，详见 README。启用电脑操作后还会注入 21 个 `computer_*` 工具。
- 全局设置 → 模型：可选 Ollama 本机模型，并指定备用模型；主模型失败且未输出内容时自动切换，模型条目可配保管库备用 Key 在 401 时自动切换。
- 全局设置 → 通用：界面主题、配置目录与语音输入 / 朗读开关；这里的语音输入/朗读开关只保存在本机浏览器（文本聊天用），与「语音通话」区分配给独立。
- 模型编辑弹窗支持「测试连接」，保存前验证 key、baseUrl 与模型 ID。
- 全局设置「数据」导出 host 数据、Bot 和技能为 JSON；导入后写入待恢复文件，重启 host 后生效。

Bot 级开关语义：

- `enabledTools` / `enabledConnectors` / `enabledMcpServers`：省略为全部启用，空数组为全部关闭。
- `enabledSkills`（以及按环境分开的 WSL / 远端版本）：省略时只启用 `installed/` 中的受管技能（自建技能仅作者可见），空数组为全部关闭；本地扫描目录技能需手动开启。
- `enabledMcpTools`：省略为所选 server 的全部工具。
- MCP 工具由 MCP Tab 控制，不受 `enabledTools` 影响；连接器工具同时受 `enabledTools` 约束，工具 Tab 关闭后运行时不再注册。`workspace_file_link`、`context_manage`、`update_plan`、浏览器工具与执行手工具不因 `enabledTools` 白名单而隐藏。
- Bot 配置 → Skills 的「专属扫描目录」只对当前 Bot 生效，与全局 Skills 扫描目录叠加；同名技能沿用全局优先。

## API 概览

主要 REST 入口：`/api/meta`、`/api/host`、`/api/events`（SSE）、`/api/bots`、`/api/settings`（`PATCH` 支持 `voice` / `runtime` 合并）、`/api/voice/test/tts`、`/api/voice/test/stt`（需 `node:manage`，用已保存的 Host 语音配置）、`/api/inbox`、`/api/remote-connections`、`/api/usage`、`/api/diagnostics`、`/api/search`、`/api/backup`、`/api/computer/*`、`/api/fact-proposals`、`/api/scheduled-tasks`、`/api/workflows`、`/api/workflow-runs`、`/api/approvals/:id`。通话 WebSocket 为同源 `/api/voice/call/ws?botId=<id>`（cookie + Origin + Bot 归属校验，文本控制消息 + 二进制 PCM16；协议见 [VOICE.md](VOICE.md)）。Skills、MCP、Connectors、记忆、知识库、自学习与保管库（Vault）各有独立路由；以 `packages/host/src/server.ts` 为准。

数据目录 `~/.hl/web` 使用 0700/0600 权限，`host.lock` 保证同一目录只有一个 host。

## 验证

```bash
pnpm exec playwright install chromium
pnpm web:smoke
pnpm desktop:smoke
```
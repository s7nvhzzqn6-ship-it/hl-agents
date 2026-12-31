# hl-agents

个人助手 Harness：Web 与 Electron 桌面端共用一套 Agent 运行时；支持多 Bot 协作、长期记忆、MCP / Skills / Connectors 扩展和本地定时任务。

## 支持的端

- Web：`pnpm web` 启动 host + 前端。
- Electron 桌面端：`pnpm desktop`；首次启动显示配置向导，已有配置时内嵌 host，也可连接远程 host。
- 桌面安装包：Windows（`Setup.exe` / `Portable.exe`）与 macOS（`.dmg` / `.zip`，x64 与 arm64），见 Releases；支持应用内检查更新。
- 移动端 PWA（iOS / Android）：Web UI 可“添加到主屏幕”全屏运行，复用账号登录与 SSE 实时同步；iPhone 支持 Web Push 锁屏通知（通用文案），详见 [docs/PWA.md](docs/PWA.md)。

## 当前能力

- TypeScript / Node.js 22+；统一走 OpenAI 兼容 chat/completions，内置支持 DeepSeek、OpenAI、千问、Kimi、MiMo、Claude、Gemini 与 Ollama，模型可在「全局设置 → 模型」添加条目；全局设置可指定备用模型，模型条目可配保管库备用 Key（主 Key 返回 401 时自动切换重试）；上游内容审核拦截时按规则同义改写并重试一次。
- Web / 桌面端：HttpOnly cookie 认证、SSE 流式输出、附件上传与输入框截图、多 Bot 管理与侧栏分组、记忆 / 知识库面板、右侧工作区多标签（审阅 / 浏览器 / 文件管理器 / 终端 / 远程桌面 / 任务）与产物预览、运行日志与收件箱。
- 语音通话（电话式全双工语音）：Bot 聊天页顶部麦克风按钮进入全屏通话层，持续开麦、流式字幕与语音播报、随时开口打断（支持播放中与思考中打断，保留已生成部分回复且不污染上下文）、手动打断、静音与挂断，挂断后语音回合带“语音通话”标识留在原 Bot 会话。全局设置「语音通话」可选两种引擎：**级联**（流式/批量 STT + 现有任意文本模型 Bot + 句级流式 TTS，兼容本地与远端 executor Bot）与**原生实时**（OpenAI Realtime 兼容 WebSocket，支持 `delegate_to_bot` 把需要工具/工作区的任务委托给后台静默 Agent 并播报结果）。密钥只存 Host `settings.json`，音频不落盘，仅转写进入会话；浏览器麦克风需 `localhost`/HTTPS/桌面端。详见 [docs/VOICE.md](docs/VOICE.md)。
- 统一任务中心：右侧工作区「任务」标签汇总所有 Bot 的运行中 / 排队 / 等待审批 / 最近失败任务，支持取消、重试、跳转对应 Bot；侧栏每个 Bot 显示运行任务标题与排队数。运行态由回合状态机派生经 `task.changed` 增量推送，API 见 `GET /api/tasks/active` 等。
- 远端节点部署（可回滚）：可把 Bot 部署到 SSH 远端节点，单个节点以独立子进程托管多个 Bot（目录 / 端口 / 凭证 / 日志隔离），AgentRuntime 留在控制面、节点只做受控工具执行与工作区 FS RPC，模型密钥不下发。支持模板版本化、节点编辑 / 配额 / 维护模式 / drain、凭证零停机轮换、agent 升级回滚；节点按租户归属，禁止跨租户共享。协议与安全模型详见 [docs/REMOTE_NODES.md](docs/REMOTE_NODES.md)。
- 多 Bot 协作：所有 Bot 均可直接对话，通过 `@` 提及或 `bot_delegate` 后台委派协作；支持 **Bot 群聊（房间）**——多位 Bot 在共享时间线里并行回答，可 `@` 指定成员、配置默认回答规则与自动接龙（每成员一次 + 每根帖预算）、单独批准危险工具、随时停止；每个 Bot 在群里使用独立成员会话，不污染私聊与长期记忆，详见 [docs/GROUP_CHAT.md](docs/GROUP_CHAT.md)。
- 记忆分层：`MEMORY.md` 手写笔记、结构化事实、情景时间线与会话状态；明确要求记住的内容由后台整合写入事实（事实提案接口仅保留查看与审核历史提案）；知识库与记忆独立。
- 应用型插件（v2）：侧栏「插件」应用中心 → 全屏插件主界面；插件后端运行在独立子进程（stdio JSON-RPC，Supervisor 负责超时、心跳、崩溃熔断与自动重启，挂死不影响宿主），同时向 AI 贡献工具与提示词。内置「智能家居」插件（模拟 8 房间 / 22 设备，程序化 3D 户型；支持浏览/编辑模式：拖拽设备与房间手柄、添加/改名/删除设备与房间、X/Z 精确摆放、撤销/重做与快捷键、恢复默认户型；AI 工具调用与 3D 界面经 SSE 实时联动）；外置插件放 `~/.hl/plugins/<id>/`（`plugin.json` + 进程 + 可选 iframe UI），示例见 `examples/plugins/hello-iframe/`，详见 [docs/PLUGINS.md](docs/PLUGINS.md)。
- 扩展能力：MCP、Skills、Connectors 可在界面安装与配置，并按 Bot 选择启用；敏感信息通过 `vault://` 引用注入（保管库页管理条目、域名 allowlist 与待确认提案）。内置工具含 `read / write / edit / bash`、`http_request`、`web_search`（联网搜索）、`workspace_search`（工作区全文检索）、`workspace_file_link`（文件下载链接）、`image_generate` / `image_view`（图片生成与查看）、`parallel`（并发子调用）与 `update_plan`（步骤清单）等；默认主 Bot 另有 `bot_list`、`bot_create`、`bot_configure`、`notification_mute` 与 `host_logs`。桌面端 / 无头运行时另有共享浏览器工具组。
- 电脑操作：21 个 `computer_*` 工具让 Agent 看屏幕、操作鼠标键盘，并按控件名称操作桌面应用。本机 Bot 使用 Windows PowerShell + GDI + SendInput + UI Automation；工作区设为 SSH 远端的 Bot 经同一连接操作远端 Linux（GNOME Wayland / X11）桌面。截图直接作为图片交给模型（多屏、DPI 感知），支持键鼠输入、窗口控制、条件等待与控件级操作。默认**禁用**，到「全局设置 → 电脑操作」选择只读 / 手动批准 / 自动并启用；手动批准在对话输入 `/computer` 批准或撤销，接管时屏幕顶部显示提示条，默认 `Ctrl+Alt+Esc` 急停。右侧工作区面板的「远程桌面」标签（Bot 设置里可开启「自动弹出远程桌面」，调用 `computer_*` 时只读弹出画面）：连接前检测目标环境（60 秒短缓存，可手动重新检测），支持时通过 WebSocket 常驻推流实时查看 Bot 操作的画面（默认「均衡」，可切「流畅 / 高清」，全屏自动高清；远端 Linux 优先使用 WebCodecs 视频流：H.264 优先、VP8 兜底、JPEG 回退，需远端 `x264enc`/`h264parse` 或 `vp8enc`），并可显式接管键鼠、滚轮、文本与剪贴板**双向**同步（本机↔远端，终端自动用 Ctrl+Shift+V；仅接管期间、文本 ≤64KB），不支持时显示明确原因。无原生模块，详见 [docs/COMPUTER.md](docs/COMPUTER.md)。
- 知识检索：关键词检索始终可用；配置 embeddings 后自动对文档分块建向量缓存，语义命中参与排序，缓存不进知识库 Git 历史。
- 模型：支持 Ollama 本机模型预设；全局设置可指定备用模型，主模型失败且未输出内容时自动降级。语音输入与回复朗读可在通用设置中开启（浏览器本地开关，与「语音通话」的通话引擎设置互不影响）。
- 定时任务：聊天头部「更多」菜单里的「定时任务」入口支持一次 / 每天 / 每周 / cron 表达式，以及文件变化与 webhook 事件触发；执行内容可选 Bot 指令或工作流，自动归属当前 Bot，列表与搜索只显示当前 Bot 的任务，保留运行记录并支持通知通道；可勾选「静默运行」让结果只进运行记录、不进对话。Bot 也可用 `schedule_*` / `workflow_*` 工具创建与管理。宿主休眠或关机错过触发点时，24 小时内会补跑一次并标记延迟；更早的触发点记为「已错过」，不会在开机时集中补跑。
- 用量看板：全局设置「用量」按天、模型和 Bot 聚合输入/输出/缓存 token 与调用次数；在「模型」里填写每百万 token 单价后显示预估费用，未填单价的模型单独列出，不混入费用合计。
- 工作流：独立于 Bot 会话的固定步骤流程，支持 Bot 步骤、条件分支、人工卡点、通知与等待；从定时任务页的「工作流」按钮进入，自动归属当前 Bot，列表与搜索只显示当前 Bot 的流程，运行实例使用定义快照。
- 首次启动：桌面端可填写 provider、模型、API Key 与工作目录，直接创建本地配置并启动。
- 会话与数据：一个 Bot 只有一条持续会话，上下文压缩不会删除历史；「历史对话」可回看全部交流，`Ctrl/⌘K` 全局搜索对话、记忆、知识库、任务与 Bot；同一 Bot 的多个请求会排队执行，执行中可定向插话；Bot 可归档、恢复或彻底删除；全局设置「数据」支持导出/导入 JSON 备份。
- 消息编辑：任意已完成轮次可「编辑并重发」或「重新生成」，当前会话从该轮重跑，`log.jsonl` 保留完整审计记录。
- 附件理解：图片作为多模态内容交给模型，文本 / PDF / Word / Excel 提取正文注入消息；不支持的格式会明确提示按路径读取。
- 外观与快捷键：浅色 / 深色 / 跟随系统；`Ctrl/⌘/` 打开快捷键帮助，输入框敲 `/` 插入自定义快捷指令模板，`Ctrl/⌘Enter` 立即发送；输入框支持截图（框选、标注后作为图片发送），用户消息可点击复制。
- 桌面能力：托盘驻留、关闭到托盘、开机自启、Turn / 任务完成后的系统通知；支持用本程序打开常见文本 / 文档 / 图片 / 报文 / 视频并导入工作区预览；手机等远程访问统一使用 Gateway 用户入口（2026 端口）。
- 编码执行手：可为 Bot 挂载 pi / CodeBuddy（Windows / WSL / 远端环境分别安装），编码任务优先通过 `code_task` 派发；`read/write/edit/bash` 保留，只通过提示词引导而非代码强制移除。「全权委托」仅停止注入 Skills / MCP / 连接器。
- 工具执行：默认直接执行，不再逐次弹出危险操作确认框；审批回调仅在显式启用时生效。同一批互不依赖的 `tool_calls` 会并发执行只读/幂等工具与可并发的 `bash`，也可用 `parallel` 工具显式批量提交。
- 模型检查：设置页保存前可测试连接，区分鉴权失败、模型不存在和超时。
- 排查与日志：全局设置「运行日志」查看宿主日志、每轮 token/缓存指标、错误码统计、工具输出与执行手日志；主 Bot 也可用 `host_logs` 工具查询。

## 快速开始

```bash
pnpm bootstrap
mkdir -p .hl
cp config.example.yaml .hl/config.yaml
# 编辑 .hl/config.yaml，填入 api_key 或使用 api_key_env
export DEEPSEEK_API_KEY=sk-...
```

`pnpm bootstrap` 是唯一安装入口：先执行 pnpm 安装，再自动处理 Windows 上 pnpm workspace junction 无法被 Node 读取的问题。不要直接用 `pnpm install`，否则桌面端会因为 `@hl/*` 解析失败而启动不起来。

启动 Web 或桌面端：

```bash
pnpm web                 # http://127.0.0.1:8787，打开终端打印的 bootstrap 链接
pnpm desktop             # Electron 桌面端；有配置时内嵌 host
```

未配置 `workspace` 时，工具作用域就是当前目录；项目内的 `.hl/config.yaml` 覆盖全局配置。

### 桌面内置浏览器（仅 Electron）

桌面端提供与 Agent 共享的内置浏览器：工作区「浏览器」标签或 Agent 调用 `browser_open` 时显示，用户和 Agent 操作同一组标签页。

工具组包括 `browser`（抓取网页正文）、`browser_open`、`browser_snapshot`、`browser_screenshot`、`browser_act`、`browser_read`、`browser_observe`、`browser_wait`、`browser_tabs`、`browser_handoff`、`browser_script`，以及 `browser_space_create/list/select/close/control`。`browser_open.vaultRef`、`browser_act.vaultRef` 与 `browser_script.vaultRefs` 从保管库注入凭据，按完整 origin 复核来源；脚本里用占位符注入，明文不进入对话。`browser_space_control` 可暂停、继续或请求人工接管 Space，暂停/接管会阻止后续脚本操作。自动化多次失败后可用 `browser_handoff` 请求用户接手。

遇到 Cloudflare 等「Verify you are human / 正在进行安全验证」页面时，桌面浏览器与无头运行时都会自动识别并点击真人验证复选框、等待验证通过，并在工具结果里标注人机验证状态；滑块、图片验证码等无法自动通过的验证不尝试破解，仍调用 `browser_handoff` 请用户操作。

桌面端默认在截屏/录屏时隐藏主窗口和悬浮远程桌面窗，避免内置截图的递归镜像；可在「全局设置 → 桌面端 → 截屏时自动隐藏窗口」随时开关（立即生效）。旧环境变量 `HL_DESKTOP_ALLOW_CAPTURE=1` 仅在从未保存过桌面端配置时作为兜底。

内置浏览器代理默认直连。需要走系统或自定义代理时，在「全局设置 → 桌面端 → 内置浏览器代理」填写并保存，下次导航即生效，无需重启：

- 代理模式或地址：`direct`（默认）、`system`、`auto`、`http://127.0.0.1:7890`、`socks5://127.0.0.1:7890`，或 Chromium 规则串（如 `http=127.0.0.1:7890;https=127.0.0.1:7890`）；
- 追加绕过规则：可选，本地地址默认绕过。

旧环境变量 `HL_BROWSER_PROXY` / `HL_BROWSER_PROXY_BYPASS` 仅在未保存过桌面端配置时作为默认值；保存后以设置页为准。

### 无头浏览器运行时（Web / API）

桌面浏览器依赖 Electron；Web 端或外部程序可通过无头运行时使用同一套 `BrowserRuntime`。默认关闭，在「全局设置 → 运行环境 → 无头浏览器」开启并设置持久化 profile 目录，保存后重启宿主生效（首次需先 `pnpm exec playwright install chromium`）。旧环境变量 `HL_HEADLESS_BROWSER=1` / `HL_HEADLESS_BROWSER_PROFILE` 仍可作为未保存配置时的默认值。

无头模式的 Space 使用独立 BrowserContext，创建时复制当前登录态；它不提供可见界面，`browser_handoff` 会明确返回不支持人工交接。

启用后浏览器工具会注册到 Web Bot；外部程序也可以调用 host API（需要认证）：

```bash
curl -b cookies.txt http://127.0.0.1:8787/api/browser/spaces?botId=main
curl -b cookies.txt -H 'content-type: application/json' \
  -d '{"method":"script.run","botId":"main","args":{"script":"return await page.title()"}}' \
  http://127.0.0.1:8787/api/browser/invoke
```

`method` 与 `BrowserRuntime` 一致，例如 `space.create`、`page.open`、`snapshot.v2`、`script.run`。

## 常用命令

| 命令 | 作用 |
|---|---|
| `pnpm bootstrap` | 安装依赖并修复工作区链接（Windows 必用） |
| `pnpm web` | 启动 host + Web UI |
| `pnpm web:ui` | 单独启动 Vite 前端（另开终端） |
| `pnpm web:build` | 构建 Web 静态资源 |
| `pnpm desktop` | 启动 Electron 开发模式 |
| `pnpm desktop:build` | 构建桌面端 |
| `pnpm desktop:start` | 构建后直接启动 Electron |
| `pnpm desktop:dist` | 构建 Windows 安装包到 `apps/desktop/release/` |
| `pnpm version:set x.y.z` | 统一根包与所有子包版本号 |
| `pnpm check` / `pnpm check:web` | TypeScript 类型检查 |
| `pnpm lint` / `pnpm lint:fix` | oxlint 静态检查（含 React Hooks 与未处理 Promise 检查） |
| `pnpm gateway:build` / `pnpm gateway:deploy` | 构建 Gateway 单文件产物 / 部署到远端（见 `docs/GATEWAY.md`） |
| `pnpm test` / `pnpm test:serial` | 单元测试、契约测试与端到端测试（串行模式） |
| `pnpm web:smoke` / `pnpm desktop:smoke` | UI 冒烟测试 |
| `pnpm eval:memory` | 运行长期记忆评测 |
| `pnpm eval:self-improve` / `pnpm eval:self-improve:real` | 运行自学习评测 |
| `pnpm demo:mcp` | MCP 示例 server 自检 |

Web host 的参数见 `pnpm web --help`（`--config`、`--no-bash`、`--host`、`--port`、`--public-url`、`--no-bridge`、`--verbose`）；桌面端偏好与运行环境在设置页配置，旧环境变量仅作未保存时的默认值，完整列表见 `docs/CONFIG.md`。

## OpenUI 效果展示

聊天框输入 `/openui`（或 `/界面演示`）可以直接播放一段示例：工具返回 bug 单 JSON 数组，前端把它自动渲染成 OpenUI 数据列表，而不是 Markdown 表格或原始 `<pre>`。

工具只要返回以下内容之一，聊天消息里就会出现结构化列表：

```json
[{ "id": "BUG-1421", "title": "登录页偶发 500", "status": "待修复", "priority": "高" }]
```

```json
{ "bugs": [{ "id": "BUG-1421", "title": "登录页偶发 500", "status": "待修复" }] }
```

也支持 `data`、`items`、`issues`、`results`、`rows`、`records`、`list` 作为数组字段名。列表最多展示 50 行、10 列，单元格过长会截断；原始完整输出仍可在「执行详情 → 查看完整输出」里查看。

模型也可以自己生成自定义面板：在回复里输出 `openui` 代码块，前端会在气泡内渲染成 React 组件。看板类用 `Showcase`（根节点）、`MetricTile`、`ProgressBar`、`Insight`；表格 / 清单类直接用 `DataTable` 作为根节点：

````openui
root = Showcase("实时看板", "渠道增长周报", "过去 7 天新增用户与转化率同步提升。", [m1], [b1], [i1])
m1 = MetricTile("新增用户", "1,284", "+18.6%")
b1 = ProgressBar("移动端", 78, "主要增长来源")
i1 = Insight("建议", "把预算向高转化时段倾斜")
````

表格类输出示例：

````openui
root = DataTable("样本文件", "共 2 条", ["文件", "类型", "大小"], [["http-sample.pcap", "HTTP 会话", "1,147 B"], ["mpls-sample.pcap", "MPLS 双层标签", "195 B"]])
````

想让某个 Bot 自动使用自定义面板，把上述规则和组件说明加入它的 `SOUL.md`；完整提示词由 `packages/client/src/ui/app/openui-showcase.tsx` 中的 `openuiShowcasePrompt` 生成。工具数据列表不需要模型配合，自动生效。

## Windows

PowerShell 中可直接运行完整栈：

```powershell
pnpm install
Copy-Item config.example.yaml .hl/config.yaml
$env:DEEPSEEK_API_KEY = "sk-..."
pnpm web
pnpm desktop
```

- 全局配置：`C:\Users\<你>\.hl\config.yaml`；项目内 `.hl\config.yaml` 覆盖它。
- `bash` 工具使用 Git Bash（Windows 宿主环境）；会跳过 `C:\Windows\System32\bash.exe` 这类 WSL 启动器，找不到 `bash.exe` 时从 PATH 里的 `git.exe` 反推 `<Git>\bin\bash.exe`。可在「全局设置 → 运行环境」指定 Git Bash 路径、切换 bash 开关；旧环境变量 `HL_BASH_PATH` / `HL_DESKTOP_BASH=0` 仅作为未保存配置时的默认值。
- 工作目录支持选择运行环境：Windows（Git Bash）、WSL（Linux 环境）或远端 · SSH。在「Bot 设置 → 基本 → 工作区」或「全局设置 → 通用 → 默认工作区」切换；WSL 下需填写发行版内的 Linux 绝对路径（如 `/home/you/project`）。WSL 发行版与常驻保活可在「全局设置 → 运行环境」配置；旧环境变量 `HL_WSL_DISTRO` / `HL_WSL_KEEPALIVE=0` 仅作为未保存配置时的默认值。
  - `bash` 工具通过 `wsl.exe -d <发行版>` 在 Linux 里执行；文件工具经 `\\wsl$\<发行版>\...` UNC 路径访问同一目录。
  - 编码执行手（pi / CodeBuddy）也按 Bot 的环境切换：WSL 下 pi-acp 与 pi 在 WSL 里启动，MCP 配置、技能目录、`PI_ACP_PI_COMMAND` 脚本全部使用 Linux 路径。首次使用需在 WSL 内安装执行手：打开「Bot 设置 → 编码助手」，切到该 Bot 的 WSL 环境后点「安装」（会装到 WSL 的 `~/.hl/code-agents`）。WSL 里需有 `node`/`npm`；pi 本体可用 `npm i -g @earendil-works/pi-coding-agent` 安装。
  - 切换环境后请重新填写对应格式的路径；运行中不可切换。
- 手机等远程访问统一使用 Gateway 用户入口（2026 端口）：在「设置 → 连接 → Gateway 账号」完成登录与本机 Host 绑定，桌面端保持运行即可。

### 远端工作区（SSH）

Bot 的工作区可以指向远端服务器上的目录，让**工作目录、技能与编码执行手都在远端运行**，本机只负责界面和 SSH 桥接（思路参考 pi desktop 的远程连接，但复用本项目的 workspace 环境抽象）：

1. 添加连接：在「全局设置 → 远端主机 (SSH)」点「+ 新增远端」，分别填写**用户名、主机 IP / 域名、端口**（默认 22），名称可留空（默认用 `用户名@主机`）。认证方式一眼可选：
   - **账号密码**：直接输入密码即可，保存时自动加密存入保管库；
   - **私钥**：直接选本地私钥文件（`~/.ssh/id_ed25519` 等），程序读出 PEM 文本后自动加密存入保管库，连接里只留引用；也可切到「从保管库选」复用已有密钥。加密私钥的口令在「高级选项」里单独选。
   - **ssh-agent（高级）**：用本机 SSH 密钥代理，先在终端 `ssh-add` 加载密钥；应用不接触私钥，适合不想把密钥交给应用的场景。
   保管库条目本身支持标签。由这里保存的凭证会自动打上 `ssh-password` / `ssh-key` 标签，所以「从保管库选」的下拉里天然只列对应类型的凭证，不用再手动筛选。若想把已有条目纳入下拉，到「保管库 → 编辑条目」给它加上对应标签即可。保存时会做去重：当前连接已引用的、以及同名的条目会被直接覆盖更新，不会每次测试/保存都新建一条。
   点「添加并连接」保存后会立刻验证连通性；列表里每台服务器带状态点，可随时「测试 / 编辑 / 删除」。明文凭证不写进连接配置、不回显。
2. 在「Bot 设置 → 基本 → 工作区」把环境切到「远端 · SSH」，选择连接，填写或浏览远端绝对路径并保存。切换环境会清空路径（远端用 `/home/...` 这类 POSIX 路径）。
3. 技能：Bot 设置的「Skills」页同样有「远端」环境，可添加远端专属扫描目录、开关远端技能；默认扫描远端 `$HOME/.claude/skills`、`$HOME/.hl/skills`、`$HOME/.agents/skills`。远端技能只读。
4. 编码执行手：在「Bot 设置 → 编码助手」按「远端」环境点「安装」，pi / CodeBuddy 会装到远端的 `~/.hl/code-agents`，之后通过 SSH 启动；`code_task` 的全部文件操作经 SFTP、命令经 SSH 执行。MCP 下发与技能隔离目录暂沿用远端执行手自身配置。

实现要点：基于 `ssh2`（纯 JS，不依赖系统 OpenSSH），SSH 长连接复用 + 独立 SFTP 通道；文件工具通过 `WorkspaceFs` 抽象分别走本地 fs 或 SFTP，路径越界/符号链接校验与本地一致；命令超时、取消与凭证解析都收在连接管理层。运行中不可切换工作区环境的既有规则同样适用。REPL/终端接管等少数依赖本地进程树的执行手能力在远端环境下不可用。

## 配置与数据

下表以默认根目录 `~/.hl` 为例；可在桌面端「全局设置 → 通用 → 配置目录」直接修改，或在全局配置里写 `home: D:/hl-data`（环境变量 `HL_HOME` 兜底，配置优先），把 `web/`、`bots/`、`skills/`、`logs/` 整体迁到任意目录。改目录不会迁移旧数据，需要自行复制。

| 路径 | 内容 |
|---|---|
| `~/.hl/config.yaml` | host / 桌面端初始配置：provider、workspace、max_steps、mcp 等 |
| `<project>/.hl/config.yaml` | 项目覆盖配置 |
| `~/.hl/web/` | host 数据：settings、bots（每 Bot 运行设置 / `conversation.json` / `log.jsonl`）、scheduled-tasks、workflows、vault、inbox、connectors、`usage/` 用量账本、`metrics/` 按轮指标与错误计数 |
| `~/.hl/bots/<id>/` | Bot 身份、SOUL.md、memory、knowledge、notes、learning、proactive |
| `~/.hl/skills/` | 已安装技能、本地扫描目录与快照 |
| `~/.hl/logs/` | host / 桌面端运行日志（`hl-YYYY-MM-DD.jsonl`） |
| `~/.hl/web/mcp.json` | 界面管理的 MCP server |
| `~/.hl/web/mcp.d/*.json` | 目录化 MCP 配置，丢入文件即热生效 |

配置文件中的 API key 应放在 workspace 之外；推荐用 `api_key_env`。

## 发布

代码与版本发布都在 GitHub（公开仓库，Release 附件可匿名下载）：

- 仓库：<https://github.com/s7nvhzzqn6-ship-it/hl-agents>
- 发版页：<https://github.com/s7nvhzzqn6-ship-it/hl-agents/releases>

### 打包

```bash
pnpm version:set 0.0.1   # 统一根包与所有子包版本号
pnpm desktop:dist        # 先构建 Web 界面，再产出 Windows 安装包
```

产物在 `apps/desktop/release/`：

| 文件 | 说明 |
|---|---|
| `HLAgents-<version>-Portable.exe` | 免安装单文件版，约 109MB |
| `HLAgents-<version>-Setup.exe` | NSIS 安装版，可选安装目录，约 122MB |
| `HLAgents-<version>-<arch>.dmg` | macOS 安装镜像（x64 / arm64），未签名 |
| `HLAgents-<version>-<arch>.zip` | macOS 自动更新包 |

体积主要由 Electron 运行时决定，业务代码只占约 2MB。发行包保留完整运行时，WebGL、音视频解码、GPU 渲染均可用，只做两项无功能影响的优化：`compression: maximum` 和打包时排除 sourcemap。

打包时会把 `apps/web/dist` 放进 `resources/apps/web/dist`，桌面端从该路径加载界面；缺少界面产物会直接报错而不是白屏。Electron 二进制默认走 npmmirror（`ELECTRON_MIRROR`）。

### 发版

```bash
git tag v0.0.2 && git push origin v0.0.2
```

推送 tag 后 `.github/workflows/release.yml` 会在 `windows-latest` 和 `macos-latest` 上分别打包，并把 exe / dmg / zip 与 `latest*.yml` 自动挂到同一个 Release（应用内自动更新依赖这些 yml）。只构建当前平台时用 `pnpm desktop:dist`。

推送走 SSH：本机公钥已注册为该仓库的 Deploy Key（可写）。当前网络下 `github.com` 的 HTTPS 直连会超时，不要用 HTTPS 推送。单独补传附件可用 GitHub API：`POST /repos/<owner>/<repo>/releases` 创建，再向 `https://uploads.github.com/repos/<owner>/<repo>/releases/<id>/assets?name=<文件名>` 上传，单文件上限 2GB。

### 已知限制

- Windows 提供 x64 的 Setup（NSIS）与 Portable；macOS 提供 x64 / arm64 的 dmg 与 zip。均未做代码签名，Windows SmartScreen 会提示「未知发布者」，macOS 首次打开需右键「打开」或在隐私与安全性里放行。
- NSIS 安装版支持应用内检查更新并在重启后安装；Portable 免安装版不参与自动更新，需要手动下载新版本替换。
- 应用内自动更新依赖 Release 里的 `latest*.yml` 与安装包同时上传；只上传 exe 不会触发更新提示。

## 文档

| 文档 | 内容 |
|---|---|
| [docs/README.md](docs/README.md) | 文档索引与阅读顺序 |
| [ARCHITECTURE.md](docs/ARCHITECTURE.md) | 包结构、运行时链路、数据位置与当前边界 |
| [CONFIG.md](docs/CONFIG.md) | 本地配置、模型池与每 Bot 设置 |
| [WEB_UI.md](docs/WEB_UI.md) | Web / 桌面界面、认证与页面功能 |
| [MULTI_AGENT.md](docs/MULTI_AGENT.md) | 多 Bot 协作：主 Bot、可对话 Bot、分组与委派 |
| [GROUP_CHAT.md](docs/GROUP_CHAT.md) | Bot 群聊（Room）：房间规则、自动接龙、会话/工具边界、接口与界面 |
| [SCHEDULING.md](docs/SCHEDULING.md) | 本地定时任务存储、重复规则与执行路径 |
| [LONG_TERM_MEMORY.md](docs/LONG_TERM_MEMORY.md) | 记忆、知识库、自学习、主动思考、事实提案与保管库 |
| [MCP.md](docs/MCP.md) | MCP server 配置、工具选择与热加载 |
| [SKILLS.md](docs/SKILLS.md) | 技能安装、更新、回滚与 Bot 启用 |
| [CONNECTORS.md](docs/CONNECTORS.md) | 连接器安装、信任与启用 |
| [COMPUTER.md](docs/COMPUTER.md) | 电脑操作（computer_*）：桌面截图、UI Automation / AT-SPI 控件、键鼠输入、急停与右侧远程桌面 |
| [VOICE.md](docs/VOICE.md) | 语音通话（电话式全双工语音）：级联/原生实时双引擎、设置与端点配置、通话 WS 协议、干净中断、委托、隐私/成本与排障 |
| [CODE_AGENTS.md](docs/CODE_AGENTS.md) | 编码执行手挂载、派活提示词与全权委托 |
| [MEMORY_EVAL.md](docs/MEMORY_EVAL.md) | C1–C8 记忆评测快照 |
| [THIRD_PARTY.md](docs/THIRD_PARTY.md) | 第三方组件与许可 |

## 目录

```text
hl-agents/
├── packages/
│   ├── ai/           # Provider 契约与各供应商适配器
│   ├── agent-core/   # Agent 循环、上下文与工具契约
│   ├── harness/      # 配置、内置工具、远程 SSH、MCP/Skills/Connectors、共享 Agent 运行时与电脑操作后端
│   ├── protocol/     # host 与 client 共享类型
│   ├── host/         # HTTP/SSE、BotManager、自学习/主动思考、各类存储与网关
│   │   └── manager/  # 分领域门面：API、工具、会话编排、定时/执行手/设置/附件/电脑操作
│   ├── code-agents/  # pi / CodeBuddy 执行手适配与工具
│   └── client/       # React UI：ui/App 壳、ui/app 通用组件、各领域 panel（按需加载）
├── apps/
│   ├── web/          # Vite Web 壳
│   └── desktop/      # Electron 桌面壳
├── scripts/          # 冒烟与评测脚本
├── tests/            # contract / e2e（含 web 分组）/ unit / fixtures / replay
└── docs/             # README.md 为文档索引
```

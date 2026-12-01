# hl-agents

个人助手 Harness —— 多个主 Bot 各自带着子 Bot，把「杂事、时间、工具」跑成一个可审计、可定时、可干预的联邦组织。

## 现状

**Phase 0 · M0 已跑通；Web W1 纵切已跑通；多智能体 Phase 0/1 已落地。** 技术栈 TypeScript（Node 22+），首个模型 DeepSeek。`hl` 可启动，能通过 read / write / edit / bash 完成文件任务；终端是全屏自绘界面：会话滚动区、滚轮/键盘回看、点击折叠行、Claude Code 风格输入框、流式 markdown、语法高亮与状态行。Web 端提供 `hl-web`：HttpOnly cookie 认证、Bot 会话、流式 SSE、工具卡与刷新恢复。主助手已可通过 `task_assign` / `task_report` 把任务交给专助手并把结果转告用户；`needs_user` 后可用 `task_resume` 续跑，未结案补充用 `task_followup`，换领域用 `task_switch` 并记录 `followUpOf`；任务记录落在 `~/.hl/web/tasks/`。专助手任务的事实注入与历史检索按 `memoryScope` 过滤，越界事实提案会被丢弃；`factsToRemember` 进入待审核队列，接受后写入主助手事实库，并在后续专助手任务中按 scope 合并读取（共享事实覆盖同键私有值），拒绝则不落库。凭证只以 `vault://` 引用进入任务与记忆，保险库密文落盘且 API 不返回明文；`bash`、`http_request`、`browser` 与 MCP 工具支持 `vaultRefs`，保险库条目可按目标域 allowlist 限权，在子进程环境变量或请求头中注入 secret，并按 Bot/任务权限校验、对输出与响应体脱敏；HTTP 默认阻断回环与私有地址。专助手私有笔记有独立目录与专用工具，写入前拒绝密码、验证码等 secret。140 个测试通过（CLI / TUI / Web HTTP，含附件全链路、模型切换与任务闭环）。

## 全局使用（像 pi 一样）

~~~bash
./scripts/install-global.sh        # 链接 hl 到 /usr/local/bin
mkdir -p ~/.hl
cat > ~/.hl/config.yaml <<'EOF'
provider:
  kind: deepseek
  base_url: https://api.deepseek.com
  model: deepseek-v4-flash
  api_key: sk-...
max_steps: 16
EOF
chmod 600 ~/.hl/config.yaml
~~~

之后任意项目目录：

~~~bash
cd ~/projects/foo
hl
~~~

- 全局配置不写 `workspace` 时，工具作用域就是当前目录；项目里的 `.hl/config.yaml` 会覆盖全局配置。
- `hl` 拒绝在 `/` 或 `$HOME` 根目录启动，避免把整个家目录当工作区。
- key 放在 `~/.hl/config.yaml`（权限 600）；bash 默认可读该文件，所以只在可信目录使用。更看重隔离可改用 `api_key_env` 并在 shell export。

## 仓库内运行

~~~bash
pnpm install
mkdir -p .hl
cp config.example.yaml .hl/config.yaml
export DEEPSEEK_API_KEY=sk-...
pnpm hl
~~~

bash 默认开启；需要关闭时用 `hl --no-bash`。工作区由配置里的 `workspace` 决定，工具只能在这个目录内读写。

### Windows（纯 Windows，无需 WSL）

PowerShell 里同样跑完整栈，host 和 Electron 桌面壳都是原生 Windows 进程：

~~~powershell
pnpm install
Copy-Item config.example.yaml .hl/config.yaml
$env:DEEPSEEK_API_KEY = "sk-..."
pnpm web                      # http://127.0.0.1:8787，打开终端打印的 bootstrap 链接
pnpm desktop                  # 另开窗口：Electron 内嵌 host + 同一份 Web UI
~~~

- 全局配置放 `C:\Users\<你>\.hl\config.yaml`；项目内 `.hl\config.yaml` 覆盖它。
- `pnpm desktop` 在本机有可用配置时默认内嵌 host；没有配置会打开连接页，粘贴 `pnpm web` 打印的 bootstrap 链接即可当客户端用。
- `bash` 工具使用 PATH 里的 Git Bash；没装 bash 时桌面内嵌模式会自动关闭该工具（`HL_DESKTOP_BASH=0` 可强制关闭）。
- 装 Electron 二进制若走代理/镜像：`$env:NODE_USE_ENV_PROXY = "1"`；`.npmrc` 已把 `electron_mirror` 指向 npmmirror。
- 桌面冒烟：`pnpm desktop:smoke`（会自行创建临时 profile，不需要 WSL）。
- 手机扫码连接：启动桌面壳前设 `$env:HL_DESKTOP_LAN = "1"`，内嵌 host 会监听局域网；手机连同一 Wi-Fi，扫描「设置 → 远程连接」里的二维码即可。不设置时 host 只监听 `127.0.0.1`，远程连接页会显示不可用。

## Web 界面（W1）

~~~bash
pnpm web                     # 监听 127.0.0.1:8787
pnpm web:ui                  # 另开终端：Vite 5173，代理 /api 与 /auth
pnpm web -- --public-url https://<host>   # 手机/远程可达地址
pnpm web:build               # 构建到 apps/web/dist，由 hl-web 直接服务
~~~

- 启动后终端会打印一次性 bootstrap URL；浏览器打开一次即设置 HttpOnly cookie，之后只认 cookie。
- 开发模式先跑 `pnpm web`，再跑 `pnpm web:ui`，打开 `http://localhost:5173`。
- 数据目录 `~/.hl/web`（0700/0600）：会话 JSON、tool 输出与 `host.lock`；同一目录只允许一个 host。
- W1 只有默认 `main` Bot；会话属于 Bot，聊天区显示 streaming / provisional delivered。
- 输入框可直接切换当前 Bot 的模型（下拉来自全局模型池），也可上传文件/图片（点击回形针、拖拽或粘贴）；附件存到该 Bot 工作区的 `.hl/uploads/<日期>/`，随消息把路径交给 Agent 读取，单文件上限 50 MB、每条最多 8 个。
- 非 loopback 必须经 HTTPS 反向代理（Caddy / Nginx / Tailscale Serve）；`/auth` 在 SPA 回退之前注册。
- 全局设置新增「Skills」：可从 GitHub 仓库/子目录、通用 Git、zip/tar.gz 直链或单个 `SKILL.md` 安装，也可只读扫描本地目录（默认含 `~/.codebuddy/skills/`）；支持检查更新、一键升级、快照回滚、卸载与正文编辑。每个 Bot 在「Bot 配置 → Skills」单独开关，默认只启用已安装技能，本地目录技能需手动开启。
- 全局设置新增「MCP」管理页：新增/编辑/删除 stdio 与 HTTP server，启停、测试连接、重启，展示连接状态、工具与错误；页面配置存 `~/.hl/web/mcp.json`，与 `config.yaml` 同名时覆盖。新增 stdio 默认停用且需确认会在本机执行命令；HTTP 默认只允许公网与本机回环。增删改与启停即时重连并重建 runtime，不需要重启 host；直接改 `config.yaml` 的 `mcp.servers` 也会热加载。
- Bot 配置的「MCP」Tab 按 server 选择该 Bot 使用哪些 MCP（`enabledMcpServers`，省略=全部），可展开逐工具开关（`enabledMcpTools`）；MCP 工具不受 `enabledTools` 白名单影响。
- 想快速试：`pnpm demo:mcp` 自检内置示例 server（`now` / `calc` / `roll_dice`），再到全局设置 → MCP 点「添加示例」即可一键接入，详见 [docs/MCP.md](docs/MCP.md) §2.2。
- 加 MCP 不用改代码：页面「预设」填参数、或「导入」Claude Desktop / Cursor / CodeBuddy / Codex 的已有配置；也可以把 server JSON 丢进 `~/.hl/web/mcp.d/*.json`，或写自定义预设到 `~/.hl/web/mcp-catalog.json`。目录与配置文件改动都会热生效，详见 [docs/MCP.md](docs/MCP.md) §2.3。
- 侧栏「定时任务」：支持一次 / 每天 / 每周执行，可设时间与截止日期、启停与「立即运行」，并**指定执行 Bot**（主助手或专助手，专助手走内部任务契约）；运行记录显示每次执行的结果摘要。任务存 `~/.hl/web/scheduled-tasks.json`，host 重启后继续生效，错过的触发点不补跑。
- UI 冒烟：`pnpm exec playwright install chromium` 后运行 `pnpm web:smoke`（FakeProvider，截图在 `/tmp/hl-web-*.png`）；无显示器时可用 `HL_CHROME_PATH` 指向已有 Chromium。

## 终端界面

启动后先显示模型、工作区、工具与配置路径，然后进入对话：

~~~text
  ◆ hl — personal assistant harness

  model      deepseek-v4-flash
  workspace  ~/projects/foo
  tools      read · write · edit · bash
  config     ~/.hl/config.yaml

  / 查看命令 · Tab 补全 · Ctrl+C 中断 · Ctrl+D 退出
~~~

对话过程中的输出：

- 输入区使用上下横线包围，`>` 提示符，支持多行、自动换行、历史（↑/↓）
- 输入 `/` 弹出命令面板：↑/↓ 选择、Tab 补全、Enter 运行、Esc 关闭；继续输入按前缀过滤
- 提交后输入框只留两条横线和内容，不保留快捷提示；助手回复不再打印 `◆ hl` 标题行
- 等待模型时显示 spinner 与耗时；收到内容后立即切换为流式输出
- markdown 实时渲染：标题、列表、任务框、行内代码、代码块
- 代码块按语言高亮：TS/JS、Python、Bash、Go、Rust、SQL、JSON、YAML、CSS、HTML、diff
- 超过 10 行的代码块、多行工具输出自动折叠
- 主界面是全屏自绘滚动区：滚轮、PgUp/PgDn、Shift+↑↓、Ctrl+Home/End 回看；上翻时新输出不抢视口，状态行显示 `↓ N lines below`，回到底部自动跟随
- **点击工具结果行**打开应用内查看层：内容覆盖整个界面，不追加到滚动区；关闭后回到原视口
- **Ctrl+O** 打开最新折叠的查看层；查看层内滚轮/↑↓/PgUp/PgDn 滚动，`q`、Esc 或点击关闭
- 鼠标默认开启以支持滚轮与点击；原生拖选用 **Shift+拖选**；需要完全释放鼠标时用 `/mouse off`（滚轮停用，用 PgUp/PgDn 回看）
- `/expand` 把内容打印到会话缓冲，`/raw` 看原文；查看层只是临时阅读
- 界面运行在 alternate screen，`/exit` 或 Ctrl+D 退出后恢复启动前的终端画面
- 工具调用是一行卡片：`⏺ write  notes/plan.md  1.2kB`，结果只显示一条有意义的摘要（`ls` 显示文件名、`write` 显示 ok）
- 工具轨迹与回答之间自动空行，避免混在一起
- 长循环自动折叠：超过 3 步或 5 次工具后，后续轨迹收成一行摘要，`/expand` 或 Ctrl+O 查看
- 每轮结束显示状态行：步数、工具次数、token 用量、总耗时
- 输出统一两空格缩进；输入框与输出区用边框明显区分

| 命令 | 作用 |
|---|---|
| `/help` | 命令列表 |
| `/tools` | 当前可用工具 |
| `/model` | 当前模型 |
| `/workspace` | 当前工作区 |
| `/cost` | 本次会话 token 用量 |
| `/expand [id]` | 展开折叠的代码或输出；`/expand list` 查看列表 |
| `/raw [id|last]` | 查看原始内容，不做渲染；`last` 为上一轮回复 |
| `/mouse [on|off]` | 开关鼠标上报；选择模式可直接拖选复制 |
| `/reset` | 清空会话上下文 |
| `/clear` | 清屏并重绘横幅 |
| `/exit` | 退出（也可 Ctrl+D） |

- 运行日志默认写入 `~/.hl/logs/hl-YYYY-MM-DD.jsonl`，不再污染终端
- 需要把日志打到 stderr 时加 `--verbose`
- 终端不支持颜色时自动降级；`NO_COLOR=1` 或 `HL_ASCII=1` 可强制纯文本
- 默认鼠标模式：滚轮滚动、点击展开，Shift+拖选复制；`/mouse off` 释放鼠标后可直接拖选，PgUp/PgDn 回看

## 架构主张

单 agent 的瓶颈不是模型不够大，而是上下文污染、注意力摊薄、错误无人复核、长任务无法并行。

所以采用**主从多智能体 + 分层记忆**：

- **一个主助手** 对用户负责：澄清、拆解、分派、验收、汇总；默认只有它一个对话入口。
- **专助手按领域分工**：主助手用完整任务简报把工作交给恰好一名专助手；专助手只向主助手回报，不直接面向用户，也不互发消息。
- **所有 Bot 运行时同构**：main 与 sub 都有自己的循环、工作台、收件箱与记忆；kind 只表示组织关系。
- **协作通过共享产物与记忆 scope**：文件、产物、看板显式发布；共享空间不是共享上下文。
- 彼此靠**TaskBrief / TaskResult**协作，而不是共享一段不断膨胀的对话。
- 组织规则是显式数据：角色、汇报线、验收标准、预算，全部可配置、可审计。
- **每个角色自带技能、工具、模型配置**：有内置默认值，可按角色覆盖；改动下一次 Run 生效并留痕。
- **长期记忆分层**：工作窗口、会话状态、按键事实、情景时间线，另加完整历史底座；按键事实可撤销，找不到证据时明确拒答。

当前代码仍保留多 main Bot 与 `@` 直连作为过渡能力；目标形态与迁移顺序见 [docs/MULTI_AGENT.md](docs/MULTI_AGENT.md)，记忆方案见 [docs/LONG_TERM_MEMORY.md](docs/LONG_TERM_MEMORY.md)。

用结构换智能，同时用治理换可控：深度、扇出、预算、超时、审批全部有硬上限。

## 四个模块

| 包 | 只负责 |
|---|---|
| @hl/ai | 怎么跟各家模型服务商说话：协议、流式、工具 schema、用量 |
| @hl/agent-core | Agent 循环怎么跑：模型调用 → 工具调用 → 结果回填 → 继续判断 |
| @hl/harness | 组合出个人助手产品：内置工具、MCP、调度、组织、记忆、状态、CLI |
| @hl/tui | 终端界面：全屏自绘滚动区、差分重绘、彩色 REPL、流式 markdown、工具卡片、状态行 |

依赖单向：harness → core → ai；tui 只依赖 core 的事件与端口。详见 [MODULES.md](docs/MODULES.md)。

## 三个命题

1. **杂事代办**：把「帮我约一下 / 查一下 / 改一下」变成可拆解、可执行、可回看的任务。
2. **时间管理**：待办、排期、截止、提醒四种语义分开建模；助手主动规划、到点推动。
3. **工具协同**：邮件、日历、笔记、IM、文件系统统一经 MCP 接入，由组织内不同角色分担与编排。

## 文档

| 文档 | 内容 |
|---|---|
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | 系统全景、两类循环、模块边界、运行时形态、安全与可观测性 |
| [docs/MODULES.md](docs/MODULES.md) | 四个主模块：ai / agent-core / harness / tui 的职责、依赖与端口 |
| [docs/BOTS.md](docs/BOTS.md) | Bot 联邦：多主拓扑、创建与配置隔离、寻址、消息、信任边界 |
| [docs/ORGANIZATION.md](docs/ORGANIZATION.md) | 角色目录、委派契约、消息协议、任务状态机、治理与反模式 |
| [docs/MULTI_AGENT.md](docs/MULTI_AGENT.md) | 目标形态：单一主助手 + 专助手；TaskBrief / TaskResult、分派与回报、失败升级 |
| [docs/LONG_TERM_MEMORY.md](docs/LONG_TERM_MEMORY.md) | 目标形态：四层记忆 + 完整历史；会话状态、按键事实、情景时间线、离线整合与评测 |
| [docs/MCP.md](docs/MCP.md) | MCP 客户端：连接外部 server、工具发现、超时与安全 |
| [docs/GROK_BOT.md](docs/GROK_BOT.md) | 参考 Grok Bot 的取舍：持久 Bot、共享工作区、送达确认 |
| [docs/CONFIG.md](docs/CONFIG.md) | 角色级技能 / 工具 / 模型配置：默认值、合并规则、修改与回滚 |
| [docs/PROVIDERS.md](docs/PROVIDERS.md) | 供应商插件：注册机制、档位映射、DeepSeek 适配 |
| [docs/SCHEDULING.md](docs/SCHEDULING.md) | 双模式调度：外部日历托管 / 本地自管 / 兜底与对账 |
| [docs/TIMER.md](docs/TIMER.md) | 本地调度引擎：时间轮、有界执行器、JobRun 日志与崩溃恢复 |
| [docs/BLUEPRINT.md](docs/BLUEPRINT.md) | 工程蓝图：分层、目录、依赖规则、端到端走查、测试策略 |
| [docs/WEB_UI.md](docs/WEB_UI.md) | Bot 中心 Web 与桌面计划：Bots / Inbox / Board / Spaces、React+Electron、HTTP/SSE、手机先响应式 Web/PWA |
| [docs/DOMAIN.md](docs/DOMAIN.md) | 实体定义与四层时间语义（inbox / scheduled / due / remind） |
| [docs/INTERFACES.md](docs/INTERFACES.md) | Provider / Tool / Agent / TaskBoard / Mailbox / MCP / Scheduler / Memory / Policy |
| [docs/ROADMAP.md](docs/ROADMAP.md) | P0–P5 能力地图与验收标准 |
| [docs/MVP.md](docs/MVP.md) | M0–M5 纵切施工顺序：每轮可运行、可演示 |
| [docs/DECISIONS.md](docs/DECISIONS.md) | 已定决策、依据与待定问题 |

建议阅读顺序：ARCHITECTURE → MODULES → MULTI_AGENT → LONG_TERM_MEMORY → BOTS → ORGANIZATION → MCP → MVP → BLUEPRINT → DOMAIN → INTERFACES。

## 目录

~~~text
hl-agents/
├── packages/
│   ├── ai/                 # Provider 契约与 DeepSeek 适配
│   ├── agent-core/         # Agent 循环、工具契约、端口
│   ├── harness/            # 配置、4 个工具、MCP、调度、组织、CLI
│   └── tui/                # 全屏自绘 REPL（行缓冲 + 差分重绘）
├── tests/                  # contract / replay / e2e / fixtures
├── docs/                   # 设计文档
├── package.json
├── pnpm-workspace.yaml
└── tsconfig.json
~~~

M0 入口：`pnpm hl` 或 `node packages/harness/bin/hl.mjs`；`pnpm link --global` 后可直接敲 `hl`。目录与模块对应关系见 [BLUEPRINT.md](docs/BLUEPRINT.md)。

## 下一步

1. 用真实 DeepSeek key 手工冒烟：hl → 写文件 → 读回 → bash。
2. M1 接外部 MCP server；M2 补会话持久化与回放。
3. 其余待定项（通知通道、日历源、向量检索等）见 [DECISIONS.md](docs/DECISIONS.md)。

## 远程访问（手机）

~~~bash
pnpm web:lan    # 监听 0.0.0.0，终端会打印局域网地址
~~~

打开「设置 → 远程连接」：会显示局域网地址、一次性配对链接和二维码（10 分钟有效）。
手机与电脑连同一 Wi-Fi，扫码即完成登录；链接只能用一次，过期点「刷新二维码」。
默认 pnpm web 仅监听 127.0.0.1，不会暴露到局域网。

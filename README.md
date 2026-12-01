# hl-agents

个人助手 Harness：CLI、Web 和 Electron 桌面端共用一套 Agent 运行时；支持多 Bot 协作、长期记忆、MCP / Skills / Connectors 扩展和本地定时任务。

## 当前能力

- TypeScript / Node.js 22+；统一走 OpenAI 兼容 chat/completions，内置支持 DeepSeek、OpenAI、千问、Kimi、MiMo、Claude、Gemini，可在「全局设置 → 模型」添加条目。
- `hl` 终端界面：全屏自绘滚动区、流式 Markdown、语法高亮、命令面板与 `read / write / edit / bash` 工具。
- Web / 桌面端：HttpOnly cookie 认证、SSE 流式输出、附件上传、多 Bot 管理、任务面板、记忆 / 知识库面板。
- 多 Bot 协作：主 Bot 通过 `task_assign` / `task_report` 派发任务给专助手，支持 `needs_user`、`task_resume`、`task_followup`、`task_switch`。
- 记忆分层：`MEMORY.md` 手写笔记、结构化事实、情景时间线与会话状态；事实提案需审核；知识库与记忆独立。
- 扩展能力：MCP、Skills、Connectors 可在界面安装与配置，并按 Bot 选择启用；敏感信息通过 `vault://` 引用注入。
- 定时任务：侧栏「定时任务」支持一次 / 每天 / 每周执行，可指定主 Bot 或专助手，保留运行记录。

## 快速开始

### 仓库内运行

```bash
pnpm install
mkdir -p .hl
cp config.example.yaml .hl/config.yaml
# 编辑 .hl/config.yaml，填入 api_key 或使用 api_key_env
export DEEPSEEK_API_KEY=sk-...
pnpm hl
```

Web 与桌面端：

```bash
pnpm web                 # http://127.0.0.1:8787，打开终端打印的 bootstrap 链接
pnpm desktop             # Electron 桌面端；有配置时内嵌 host
```

### 全局使用

```bash
./scripts/install-global.sh
mkdir -p ~/.hl
cp config.example.yaml ~/.hl/config.yaml
chmod 600 ~/.hl/config.yaml
```

之后在任意项目目录执行 `hl`。未配置 `workspace` 时，工具作用域就是当前目录；项目内的 `.hl/config.yaml` 覆盖全局配置。

## 常用命令

| 命令 | 作用 |
|---|---|
| `pnpm hl` | 启动终端助手 |
| `pnpm web` | 启动 host + Web UI |
| `pnpm web:ui` | 单独启动 Vite 前端（另开终端） |
| `pnpm web:lan` | 监听局域网，供手机扫码连接 |
| `pnpm web:build` | 构建 Web 静态资源 |
| `pnpm desktop` | 启动 Electron 开发模式 |
| `pnpm desktop:build` | 构建桌面端 |
| `pnpm check` / `pnpm check:web` | TypeScript 类型检查 |
| `pnpm test` | 单元测试、契约测试与端到端测试 |
| `pnpm web:smoke` / `pnpm desktop:smoke` | UI 冒烟测试 |
| `pnpm eval:memory` | 运行长期记忆评测 |
| `pnpm demo:mcp` | MCP 示例 server 自检 |

CLI 参数只有 `--config <path>`、`--no-bash`、`--allow-bash`、`--verbose`、`--help`；其他子命令尚未实现。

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
- `bash` 工具使用 PATH 中的 Git Bash；不可用时桌面内嵌模式自动关闭，也可用 `HL_DESKTOP_BASH=0` 强制关闭。
- 桌面端需要局域网访问时，启动前设置 `$env:HL_DESKTOP_LAN = "1"`；手机与电脑同一 Wi-Fi，扫描「设置 → 远程连接」二维码。

## 配置与数据

| 路径 | 内容 |
|---|---|
| `~/.hl/config.yaml` | CLI 全局配置：provider、workspace、max_steps |
| `<project>/.hl/config.yaml` | 项目覆盖配置 |
| `~/.hl/web/` | host 数据：settings、bots、tasks、scheduled-tasks、vault、inbox |
| `~/.hl/bots/<id>/` | Bot 身份、SOUL.md、memory、knowledge、notes |
| `~/.hl/skills/` | 已安装技能、本地扫描目录与快照 |
| `~/.hl/logs/` | CLI 运行日志 |
| `~/.hl/web/mcp.json` | 界面管理的 MCP server |
| `~/.hl/web/mcp.d/*.json` | 目录化 MCP 配置，丢入文件即热生效 |

配置文件中的 API key 应放在 workspace 之外；推荐用 `api_key_env`。

## 文档

| 文档 | 内容 |
|---|---|
| [ARCHITECTURE.md](docs/ARCHITECTURE.md) | 包结构、运行时链路、数据位置与当前边界 |
| [CONFIG.md](docs/CONFIG.md) | CLI 配置、模型池与每 Bot 设置 |
| [WEB_UI.md](docs/WEB_UI.md) | Web / 桌面界面、认证、远程连接与页面功能 |
| [MULTI_AGENT.md](docs/MULTI_AGENT.md) | 主 Bot / 专助手、TaskBrief / TaskResult 与任务流转 |
| [SCHEDULING.md](docs/SCHEDULING.md) | 本地定时任务存储、重复规则与执行路径 |
| [LONG_TERM_MEMORY.md](docs/LONG_TERM_MEMORY.md) | 记忆、知识库、事实提案与 Vault |
| [MCP.md](docs/MCP.md) | MCP server 配置、工具选择与热加载 |
| [SKILLS.md](docs/SKILLS.md) | 技能安装、更新、回滚与 Bot 启用 |
| [CONNECTORS.md](docs/CONNECTORS.md) | 连接器安装、信任与启用 |
| [MEMORY_EVAL.md](docs/MEMORY_EVAL.md) | C1–C8 记忆评测快照 |
| [THIRD_PARTY.md](docs/THIRD_PARTY.md) | 第三方组件与许可 |

## 目录

```text
hl-agents/
├── packages/
│   ├── ai/           # Provider 契约与 DeepSeek 适配
│   ├── agent-core/   # Agent 循环与工具契约
│   ├── harness/      # CLI、配置、内置工具
│   ├── tui/          # 终端界面渲染
│   ├── protocol/     # host 与 client 共享类型
│   ├── host/         # HTTP/SSE、BotManager 与各存储
│   └── client/       # React UI 组件
├── apps/
│   ├── web/          # Vite Web 壳
│   └── desktop/      # Electron 桌面壳
├── scripts/          # 安装、冒烟与评测脚本
├── tests/            # contract / e2e / unit / fixtures
└── docs/
```
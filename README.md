# hl-agents

个人助手 Harness：Web 与 Electron 桌面端共用一套 Agent 运行时；支持多 Bot 协作、长期记忆、MCP / Skills / Connectors 扩展和本地定时任务。

## 支持的端

- Web：`pnpm web` 启动 host + 前端。
- Electron 桌面端：`pnpm desktop`；首次启动显示配置向导，已有配置时内嵌 host，也可连接远程 host。
- 移动端 App（iOS / Android）：后续新增，复用 host 的 HTTP/SSE API；当前不提供终端交互入口。

## 当前能力

- TypeScript / Node.js 22+；统一走 OpenAI 兼容 chat/completions，内置支持 DeepSeek、OpenAI、千问、Kimi、MiMo、Claude、Gemini，可在「全局设置 → 模型」添加条目。
- Web / 桌面端：HttpOnly cookie 认证、SSE 流式输出、附件上传、多 Bot 管理、任务面板、记忆 / 知识库面板。
- 多 Bot 协作：主 Bot 通过 `task_assign` / `task_report` 派发任务给专助手，支持 `needs_user`、`task_resume`、`task_followup`、`task_switch`。
- 记忆分层：`MEMORY.md` 手写笔记、结构化事实、情景时间线与会话状态；事实提案需审核；知识库与记忆独立。
- 扩展能力：MCP、Skills、Connectors 可在界面安装与配置，并按 Bot 选择启用；敏感信息通过 `vault://` 引用注入。
- 定时任务：侧栏「定时任务」支持一次 / 每天 / 每周执行，可指定主 Bot 或专助手，保留运行记录。
- 首次启动：桌面端可填写 provider、模型、API Key 与工作目录，直接创建本地配置并启动。
- 会话与数据：聊天头部可新建对话并归档旧对话；全局设置「数据」支持导出/导入 JSON 备份。
- 桌面能力：托盘驻留、关闭到托盘、开机自启，以及 Turn / 任务完成后的系统通知。
- 安全确认：`bash` 等 destructive 工具执行前需要在界面确认；无界面 host 默认拒绝这类调用。
- 模型检查：设置页保存前可测试连接，区分鉴权失败、模型不存在和超时。

## 快速开始

```bash
pnpm install
mkdir -p .hl
cp config.example.yaml .hl/config.yaml
# 编辑 .hl/config.yaml，填入 api_key 或使用 api_key_env
export DEEPSEEK_API_KEY=sk-...
```

启动 Web 或桌面端：

```bash
pnpm web                 # http://127.0.0.1:8787，打开终端打印的 bootstrap 链接
pnpm desktop             # Electron 桌面端；有配置时内嵌 host
```

未配置 `workspace` 时，工具作用域就是当前目录；项目内的 `.hl/config.yaml` 覆盖全局配置。

## 常用命令

| 命令 | 作用 |
|---|---|
| `pnpm web` | 启动 host + Web UI |
| `pnpm web:ui` | 单独启动 Vite 前端（另开终端） |
| `pnpm web:lan` | 监听局域网，供手机扫码连接 |
| `pnpm web:build` | 构建 Web 静态资源 |
| `pnpm desktop` | 启动 Electron 开发模式 |
| `pnpm desktop:build` | 构建桌面端 |
| `pnpm desktop:dist` | 构建 Windows 安装包到 `apps/desktop/release/` |
| `pnpm version:set x.y.z` | 统一根包与所有子包版本号 |
| `pnpm check` / `pnpm check:web` | TypeScript 类型检查 |
| `pnpm test` | 单元测试、契约测试与端到端测试 |
| `pnpm web:smoke` / `pnpm desktop:smoke` | UI 冒烟测试 |
| `pnpm eval:memory` | 运行长期记忆评测 |
| `pnpm demo:mcp` | MCP 示例 server 自检 |

Web host 的参数见 `pnpm web --help`（`--config`、`--no-bash`、`--lan` 等）；桌面端通过环境变量配置。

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
| `~/.hl/config.yaml` | host / 桌面端初始配置：provider、workspace、max_steps |
| `<project>/.hl/config.yaml` | 项目覆盖配置 |
| `~/.hl/web/` | host 数据：settings、bots、tasks、scheduled-tasks、vault、inbox |
| `~/.hl/bots/<id>/` | Bot 身份、SOUL.md、memory、knowledge、notes |
| `~/.hl/skills/` | 已安装技能、本地扫描目录与快照 |
| `~/.hl/logs/` | host / 桌面端运行日志 |
| `~/.hl/web/mcp.json` | 界面管理的 MCP server |
| `~/.hl/web/mcp.d/*.json` | 目录化 MCP 配置，丢入文件即热生效 |

配置文件中的 API key 应放在 workspace 之外；推荐用 `api_key_env`。

## 发布

代码与版本发布都只走 Gitee（私有仓库），不使用 GitHub：

- 仓库：<https://gitee.com/haoqihan1/hl-agents>
- 发版页：<https://gitee.com/haoqihan1/hl-agents/releases>

### 打包

```bash
pnpm version:set 0.0.1   # 统一根包与所有子包版本号
pnpm desktop:dist        # 先构建 Web 界面，再产出 Windows 安装包
```

产物在 `apps/desktop/release/`：

| 文件 | 说明 |
|---|---|
| `HLAgents-<version>-Portable.exe` | 免安装单文件版，约 99MB，当前发布形态 |
| `HLAgents-<version>-Setup.exe` | NSIS 安装版，约 109MB；超过 Gitee 单附件 100MB 上限，暂不发布 |

体积主要由 Electron 运行时（约 290MB 解包）决定，业务代码只占约 2MB。当前已做的控制：`electronLanguages` 只保留 zh-CN / en-US、打包排除 sourcemap、`compression: maximum`、`afterPack` 移除 `vk_swiftshader` / `vulkan-1` / `d3dcompiler_47` / `ffmpeg`。这些组件被移除后，无 GPU 时的 WebGL、音视频播放不可用；如后续需要，请从 `apps/desktop/scripts/after-pack.cjs` 的列表里删掉对应项。

打包时会把 `apps/web/dist` 放进 `resources/apps/web/dist`，桌面端从该路径加载界面；缺少界面产物会直接报错而不是白屏。Electron 二进制默认走 npmmirror（`ELECTRON_MIRROR`）。

### 发版

```bash
git tag v0.0.1 && git push origin v0.0.1
gt release create --repo haoqihan1/hl-agents --tag v0.0.1 --name "v0.0.1" --body "见 CHANGELOG.md"
```

`gt release create` 不支持上传附件，安装包需要在网页端对应 Release 下手动上传。

推送凭据由 `gt auth setup-git` 接管（`git config credential.https://gitee.com.helper`），失效时重新执行 `gt auth login --token <私人令牌>`。

### 已知限制

- 仅提供 Windows x64 产物；未做代码签名，SmartScreen 会提示「未知发布者」。
- 暂无自动更新，升级需重新下载安装包。

## 文档

| 文档 | 内容 |
|---|---|
| [ARCHITECTURE.md](docs/ARCHITECTURE.md) | 包结构、运行时链路、数据位置与当前边界 |
| [CONFIG.md](docs/CONFIG.md) | 本地配置、模型池与每 Bot 设置 |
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
│   ├── ai/           # Provider 契约与各供应商适配器
│   ├── agent-core/   # Agent 循环与工具契约
│   ├── harness/      # 配置、内置工具与共享 Agent 运行时
│   ├── protocol/     # host 与 client 共享类型
│   ├── host/         # HTTP/SSE、BotManager 与各存储
│   └── client/       # React UI 组件
├── apps/
│   ├── web/          # Vite Web 壳
│   └── desktop/      # Electron 桌面壳
├── scripts/          # 冒烟与评测脚本
├── tests/            # contract / e2e / unit / fixtures
└── docs/
```

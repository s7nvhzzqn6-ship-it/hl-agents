# 更新日志

## 0.0.2 - 2026-12-01

### 新增

- 自动更新：托盘菜单新增「检查更新」，启动后静默检查 GitHub Releases；发现新版本可下载，并在重启后安装（`electron-updater` + GitHub provider，公开仓库匿名可用）。
- macOS 支持：新增 `dmg` + `zip` 目标（x64 / arm64），由 GitHub Actions 在 macOS runner 上构建。
- 配置目录可迁移：全局配置新增 `home` 字段（环境变量 `HL_HOME` 兜底），可把 `web/`、`bots/`、`skills/`、`logs/` 从默认 `~/.hl` 迁到任意目录。

### 变更

- 代码与发布迁移到 GitHub（公开仓库），Gitee 仓库已删除。
- 发行包恢复完整 Electron 运行时：`vk_swiftshader`、`vulkan-1`、`d3dcompiler_47`、`ffmpeg`、`dxcompiler` 与全部语言包回归，WebGL、音视频解码和 GPU 渲染可用。

### 已知限制

- macOS 包未签名、未公证，首次打开需在「系统设置 → 隐私与安全性」放行，或右键选择「打开」。
- Windows 包未做代码签名，SmartScreen 会提示「未知发布者」。

## 0.0.1 - 2026-12-01

首个可分发版本，提供 Windows x64 安装包与免安装版。

### 功能

- Web 与 Electron 桌面端共用一套 Agent 运行时；桌面端内嵌 host，也可连接远程 host。
- 多 Bot 协作：主 Bot 通过 `task_assign` / `task_report` 派发任务，支持 `needs_user`、`task_resume`、`task_followup`。
- 记忆分层：`MEMORY.md` 手写笔记、结构化事实、情景时间线与会话状态；事实提案需审核。
- 扩展能力：MCP、Skills、Connectors 可在界面安装与配置，按 Bot 选择启用；敏感信息通过 `vault://` 引用注入。
- 定时任务：一次 / 每天 / 每周执行，保留运行记录。
- 桌面能力：托盘驻留、关闭到托盘、开机自启、系统通知、单实例锁。
- 数据导出 / 导入 JSON 备份。
- 模型适配：DeepSeek、OpenAI、千问、Kimi、MiMo、Claude、Gemini，统一走 OpenAI 兼容协议。

### 安装

1. 下载 [HLAgents-0.0.1-Setup.exe](https://github.com/s7nvhzzqn6-ship-it/hl-agents/releases/download/v0.0.1/HLAgents-0.0.1-Setup.exe)（安装版，约 98MB）或 [HLAgents-0.0.1-Portable.exe](https://github.com/s7nvhzzqn6-ship-it/hl-agents/releases/download/v0.0.1/HLAgents-0.0.1-Portable.exe)（免安装单文件版，约 89MB）。
2. 双击运行，首次启动填写 provider、模型、API Key 与工作目录，配置写入 `~/.hl/config.yaml`。
3. 之后可从托盘菜单「显示主窗口」重新打开。

### 已知限制

- 仅提供 Windows x64 产物，macOS / Linux 打包待补。
- 未做代码签名，Windows SmartScreen 会提示「未知发布者」，选择「更多信息 → 仍要运行」。
- 暂无自动更新，升级需重新下载安装包。
- 移动端 App 未提供，可先用手机浏览器通过局域网访问 Web 端（`HL_DESKTOP_LAN=1`）。
- `bash` 等 destructive 工具需要系统 PATH 中有 Git Bash，否则自动关闭。

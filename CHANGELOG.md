# 更新日志

## 未发布

### 新增

- Bot 配置 → Skills 支持「专属扫描目录」（Windows / WSL 各一份），目录只对当前 Bot 生效并与全局扫描目录叠加；新增技能需在该 Bot 的技能开关里手动启用，挂载的编码执行手也会一并使用这些目录。
- 编码助手「能力范围」里的 Skills 改为列表 + 开关，默认全部关闭；逐项打开才把技能目录交给执行手，避免沿用全局默认导致界面与行为不一致。
- 进入应用后后台保活 WSL 默认发行版，默认目录也改为首次访问 WSL 时才计算，避免桌面端启动被 WSL 冷启动拖慢；`HL_WSL_KEEPALIVE=0` 可关闭。
- Bot 配置 → Skills 的 WSL 切换不再等待编码助手状态加载，直接按该 Bot 设置返回的 WSL 技能支持状态启用。
- Bot 添加或移除专属扫描目录后自动重扫技能；Skills 页新增手动「刷新」按钮，目录内容变化可立即生效。
- 新增工作区文件下载：Bot 可调用 `workspace_file_link` 为工作区内的文件生成页面下载链接，接口只允许工作区相对路径，并拦截 `..`、绝对路径、`.git` 与符号链接逃逸。
- 修复桌面端点击工作区文件下载链接会跳系统浏览器并报 `AUTH_REQUIRED`：同源下载改为在 Electron 会话内直接下载，保留 host 登录 Cookie。
- 单轮步数或工具预算用尽时，先让模型在禁用工具的情况下做一次收尾总结，说明已完成内容、产物位置和未完成项，不再只返回空正文和错误码。
- 失败或中止的轮次会保留用户原话和一条失败摘要（错误码、工具次数、最后一步），下一轮能知道上一轮尝试过什么、工作区可能留下了哪些产物。
- 修复 `skill_search` 不支持 `*` 或空查询的问题：现在会返回当前 Bot 已启用的全部技能，避免“我有几个技能”被答成 0 个。
- 系统提示新增边界：不要通过抓取前端、探测本地 API 或读取宿主程序来寻找产品能力；用户要求用执行手时必须走 `code_task`，下载工作区文件用 `workspace_file_link`。
- 修复全局 Skills 的 WSL 默认扫描目录删除不生效：首次增删时会把默认目录一起落盘，避免下次又按默认值算回来。
- 修复 WSL 工作区执行手报 `GIT_INIT_FAILED`：WSL 工作区的 git 操作改在发行版内执行，不再用 Windows git 处理 `\\wsl$\...`；直接粘贴 UNC 路径时也会自动识别为 WSL 环境，bash 路径不合法时返回明确错误。
- 修复 WSL 环境下 bash 始终返回空输出：`wsl.exe` 改为非 detached 启动，恢复 stdout/stderr 管道。
- 修复 WSL 执行手启动器路径转换不完整：Windows 盘符路径现在转换为 `/mnt/<drive>/...`，`pi-bot.sh` 与 MCP 配置不会再传给 WSL 一个 `C:/...` 路径。
- 修复 pi 执行手看不到已启用技能：`--skill` 改为传技能目录下的 `SKILL.md`，避免 pi 把目录当成非 markdown 文件跳过。
- 单轮执行步数上限从 50 提升到 999，全局默认值与 Bot 配置同步放开。

## 0.0.5 - 2026-12-02

### 新增

- 编码执行手改为工具层强制分工：挂载执行手后由系统移除 `write` / `edit` / `bash`，编码操作统一走 `code_task`；新增「全权委托」开关，打开后连 `read`、Skills、MCP 与连接器都不再注入。
- 执行手会话日志从按 taskId 拆分改为按 provider 合并，一个会话一条记录，旧日志自动迁移；会话界面支持流式输出、思考与长回复折叠、Markdown 与代码高亮，接管时预填历史。
- 前端新增面板 chunk 预取与空闲数据预热：登录后自动取回各面板代码与常用数据，入口悬停提前取，二次进入先渲染视图缓存再后台刷新，打开设置内页面不再闪白屏。
- 重做 pi / CodeBuddy 全局配置界面：枚举项改为下拉（模型 Provider、思考强度、登录方式、网络环境），按 agent 分成不同分组并提示密钥注入的变量名，环境变量逐行校验。
- 通用弹窗新增固定底部操作栏；配置弹窗支持未保存关闭提醒、密钥查看与移除、恢复默认二次确认，并展示上次保存时间与生效状态。

### 变更

- 前端继续拆分：App 抽出通用组件与工具函数，知识库、MCP、保管库、执行手、Bot 设置拆出子模块；面板与设置弹窗全部改为按需加载，主 chunk 从 1.05MB 降到约 400KB。
- 宿主 `BotManager` 按领域拆成 11 个模块，`manager.ts` 从 6815 行降到 3746 行，仅保留状态、runtime 与 Turn 编排。
- web 端 e2e 测试按 core / memory / bots 拆分并抽出共享夹具；文档新增索引与编码执行手专题。

### 修复

- 知识库关闭竞态：`close` 等待后台整合与知识库维护，避免清理临时目录时 `git init` 重建 `.git`；初始化按 Bot 去重并支持半初始化恢复。
- 修复切换 Bot 时旧快照、模型与附件串台，发送与重试按 Bot 归属。
- 补齐 SSE host 事件白名单，恢复 MCP 与连接器变更通知。
- 修复全局设置覆盖草稿、知识库锁定无效、执行手流式占位与接管泄漏、连接器工具开关失效、Windows 空格路径启动、整屏页面堆叠、中文 Bot 名 id 规则等问题。
- 修复删除空知识库目录时 `rm(recursive:false)` 触发 EISDIR 的 500。

### 测试

- 新增设置、记忆内容、知识库、附件、定时任务、执行手接管等 e2e 用例，以及 run-log、MCP draft、compact、notes 等单元测试。

## 0.0.3 - 2026-12-01

### 修复

- 关于页现在显示真实版本号（此前被硬编码为 `0.0.0`），并新增「版本与更新」区块：可检查更新、查看最新版本并触发下载。
- 远程连接可在设置页一键开启 / 关闭局域网访问，写入配置后点击「立即重启」生效，不再只能靠环境变量。
- 全局设置「通用」新增「配置目录」，可直接修改数据根目录（`home`），保存后重启生效。
- 「立即重启」不再卡住：先关闭内嵌 host（最多 1.5 秒），再强制退出并重新拉起；portable 版重启时指向原始便携包，避免启动被清理的临时 exe。

### 变更

- `/api/meta` 与 `/api/host` 的版本号改为由启动参数注入；Web 版读取包版本，桌面端读取 `app.getVersion()`。
- 新增 `lan` 配置项与 `/api/lan`、`/api/home`、`/api/update/*` 接口，桌面端注入实现，Web 版返回不支持。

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

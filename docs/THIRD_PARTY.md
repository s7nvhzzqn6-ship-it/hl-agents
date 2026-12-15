# 第三方组件

## computer-user（电脑操作后端）

本项目在 `packages/harness/src/computer/` 中改写并内联了 `computer-user@0.6.3` 的 PowerShell 脚本与安全门禁设计（多屏截图、SendInput 键鼠注入、UI Automation 控件树与窗口控制、接管提示条、全局停止热键与急停标记）：

来源：<https://github.com/jing-hy/computer-user>

许可：MIT，Copyright (c) 2026 jing-hy。完整许可文本见 `packages/harness/src/computer/LICENSE`。

改写内容：状态目录改为 `%TEMP%\hl-computer`（可由宿主传入）；提示条文案与字体中文化；脚本以 UTF-8 带 BOM 写入状态目录后执行；门禁接入本项目的全局设置、每 Bot 工具开关与 `/computer` 命令。

另外为远端 Linux 桌面（SSH 工作区）编写了内联 Python helper（`packages/harness/src/computer/linux-helper.ts`），不包含上述项目的源代码；它只依赖远端系统提供的 `gnome-screenshot`、`xclip`、`pyatspi` 与 Linux `uinput`。


## GrokBot 状态头像

本项目在 `packages/client/src/ui/grokbot/` 中使用并改造了 `dsh-grok-buddy` 的纯渲染模块：

- `engine.js`
- `motion.js`
- `data.js`
- `reference-motion.js`
- `reference-geometry.js`

来源：<https://github.com/devzer0o0/dsh-grok-buddy>

许可：BSD-3-Clause。完整许可文本见 `packages/client/src/ui/grokbot/LICENSE`。

这些模块中的头像几何、表情、体形与动作数据来源于 `nasawz/GrokBot`（Copyright (c) 2026 nasawz，BSD-3-Clause），并经 `dsh-thought-buddy` 移植。本项目只移植浏览器端 SVG 渲染与动画采样部分，状态判定与宿主注入逻辑自行实现。

本项目与 xAI 无隶属或背书关系。

## frpc（云端映射客户端）

桌面端「云端映射 (frp)」随安装包携带 `frpc` 二进制（`apps/desktop/resources/bin/frpc-<平台>-<架构>`），来源：<https://github.com/fatedier/frp>，许可：Apache License 2.0。运行时由桌面主进程生成 `frpc.toml` 到 userData 目录并启动该进程，本地端口取内嵌 host 实际监听端口。

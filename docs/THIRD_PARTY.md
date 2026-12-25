# 第三方组件

## computer-user（电脑操作后端）

本项目在 `packages/harness/src/computer/` 中改写并内联了 `computer-user@0.6.3` 的 PowerShell 脚本与安全门禁设计（多屏截图、SendInput 键鼠注入、UI Automation 控件树与窗口控制、接管提示条、全局停止热键与急停标记）：

来源：<https://github.com/jing-hy/computer-user>

许可：MIT，Copyright (c) 2026 jing-hy。完整许可文本见 `packages/harness/src/computer/LICENSE`。

改写内容：状态目录改为 `%TEMP%\hl-computer`（可由宿主传入）；提示条文案与字体中文化；脚本以 UTF-8 带 BOM 写入状态目录后执行；门禁接入本项目的全局设置、每 Bot 工具开关与 `/computer` 命令。

另外为远端 Linux 桌面（SSH 工作区）编写了 Python helper（`packages/harness/src/computer/linux-helper.py`），不包含上述项目的源代码；它只依赖远端系统提供的 `gnome-screenshot`、`xclip`、`pyatspi` 与 Linux `uinput`。

## 好友二维码（qrcode-generator / jsQR）

桌面/网页好友面板与 Gateway 控制台「好友 → 二维码」使用以下开源组件生成与识别好友邀请二维码：

- `qrcode-generator@2.0.4`（MIT，Copyright (c) 2009 Kazuhiko Arase，<https://github.com/kazuhikoarase/qrcode-generator>）：生成二维码矩阵与 SVG。Gateway 控制台静态资源副本位于 `packages/gateway/public/gateway-assets/qr-generate.js`。
- `jsqr@1.4.0`（Apache-2.0，Copyright (c) 2017 Cosmo Wolfe，<https://github.com/cozmo/jsQR>）：从摄像头画面或上传图片解码二维码。Gateway 控制台静态资源副本位于 `packages/gateway/public/gateway-assets/qr-scan.js`，许可全文见同目录 `qr-scan.LICENSE.txt`。

二维码内容只包含一次性好友邀请 token（`hl-agents://friend-invite/<token>`），不包含账号密码或其他资料；邀请 token 由 Gateway 生成并只保存哈希。

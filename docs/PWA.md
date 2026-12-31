# 手机端 PWA（iPhone）与 Web Push

hl-agents 的 Web UI 支持安装为 PWA：同一个账号登录后，手机与桌面端通过同一个 host 实时同步（SSE），锁屏/后台时用 Web Push 提醒任务完成、失败和待审批。

## 1. 访问链路

手机只能通过 **HTTPS** 使用完整 PWA 能力（Service Worker、主屏幕安装、麦克风、Web Push）。

```
iPhone Safari / 主屏幕 App
  https://<Gateway 地址>:2026（Gateway 用户入口）
        │  Gateway 账号登录后选择在线电脑
        ▼
Gateway ── Host 主动建立的出站 WebSocket 隧道 ── 桌面端内嵌 host 127.0.0.1:8787
```

- 桌面端在「设置 → 连接 → Gateway 账号」登录并绑定本机 Host，保持运行（可关闭到托盘），电脑不能休眠。
- 手机打开 Gateway 用户入口（默认 2026 端口），用 Gateway 账号登录后进入自己的电脑；无需在每台电脑配置端口映射或远程连接。
- Gateway 的部署、HTTPS 证书与自签 CA 配置见 [GATEWAY.md](GATEWAY.md)。

## 2. 构建并启动

```bash
pnpm web:build       # PWA 文件（manifest/sw/icons）会进 apps/web/dist
pnpm desktop         # 桌面端内嵌 host 也读取 apps/web/dist
```

> 桌面端开发模式下界面走 Vite，但手机访问的内嵌 host 读取的是 `apps/web/dist`，所以每次改完 PWA 资源都要重新 `pnpm web:build`。

## 3. 手机安装前准备

- 确认 Gateway 已按 [GATEWAY.md](GATEWAY.md) 启动并监听 2026 用户入口。
- 在桌面端「设置 → 连接 → Gateway 账号」登录、绑定本机 Host，并确认隧道状态为已连接。

## 4. iPhone 安装并信任 Gateway 根证书

如果 Gateway 使用自签 CA + IP 证书，把 Gateway 根证书（桌面端配置 Gateway 时可自动下载到 `~/.hl/gateway-ca.crt`）传到 iPhone（隔空投送 / 邮件 / 临时 HTTP 文件传输均可），然后：

1. 用 Safari 打开根证书文件 → 允许下载描述文件
2. iPhone「设置 → 通用 → VPN 与设备管理」安装该描述文件
3. 「设置 → 通用 → 关于本机 → 证书信任设置」打开对 Gateway 根证书的完全信任
4. Safari 打开 `https://<Gateway 地址>:2026`，确认无证书警告
5. 点 Safari 底部「分享」→「添加到主屏幕」
6. **从主屏幕图标打开**，用 Gateway 账号密码登录

> 主屏幕 PWA 与 Safari 标签页的登录态、通知订阅相互独立，必须在主屏幕应用内再次登录。

## 5. 开启锁屏通知

iPhone 要求：
- iOS 16.4 及以上
- 必须从主屏幕图标运行（standalone）
- 必须由用户点击触发通知授权

步骤：

1. 主屏幕打开 HL → 左上角/侧栏进入「全局设置 → 手机端 / 通知」
2. 点「开启通知」并允许系统通知
3. 点「发送测试通知」确认能收到
4. 锁屏或切后台后，任务完成/失败/审批会收到通用通知；点击可回到对应 Bot

通知内容只有通用文案（如 `hl · 任务完成` / `hl · 需要审批` / `点击查看`），不包含对话、命令、文件路径。

## 6. 常见问题

- **Safari 提示证书不受信任**：根证书未安装或未打开「证书信任设置」的完全信任；重新打开页面。
- **通知里没有「开启通知」按钮**：确认是从主屏幕打开，而不是 Safari 标签页；检查 iOS 版本。
- **手机能打开但不能实时同步**：检查反向代理是否关闭缓冲（SSE 会被缓冲卡住），Caddy 的 `flush_interval -1` 必须保留。
- **附件上传失败**：Nginx 调大 `client_max_body_size`；Caddy 默认无此限制。
- **PWA 还是旧界面**：重新执行 `pnpm web:build` 并刷新；`sw.js` / `manifest.webmanifest` 以 `Cache-Control: no-cache` 返回，重新打开主屏应用会自动更新缓存。
- **切后台再回来消息没更新**：回到前台会自动重连并按 `lastSeq/epoch` 补齐；如果网络切换，可下拉等待或重新打开。

## 7. 限制

- iOS 锁屏/后台时 SSE 被系统挂起；实时同步只在前台保证，后台靠 Web Push。
- Web Push 只支持可见通知，不支持静默推送或后台同步。
- PWA 缓存只包含静态壳、字体、图标和静态资源，不缓存 `/api`、`/auth`、SSE、附件或会话内容。
- 手机端高级工作区面板（远程桌面/浏览器/终端）仍受 iOS 能力限制；截图按钮在 iOS 自动隐藏（无 `getDisplayMedia`）。

## 8. 调试与通知行为

- **页面内调试**（Windows 上无 Safari Web Inspector 时的排查手段）：URL 加 `?debug=1` 后在右上角出现"调试"按钮，可查看 `window.onerror`、`unhandledrejection`、`console.error`，只把错误摘要上报到 Host 运行日志（`channel: "client"`，不含消息正文或 Cookie）。URL 加 `?debug=0` 或在面板内点「关闭调试」可关闭。
- **浏览器识别**：iOS 上的 Chrome / Firefox / Edge / 微信等内置浏览器不能添加到主屏幕，安装提示会引导改用 Safari 打开。
- **通知深链**：审批通知为 `/?bot=<id>&approval=<id>`，任务完成/失败为 `/?bot=<id>&turn=<id>`；已打开的页面通过 Service Worker `postMessage` 直接路由并定位/高亮对应卡片，不整页刷新。
- **会话保持**：Gateway 活跃会话自动滑动续期（最多每 12 小时续期一次，30 天有效期顺延）；用户主动关闭本设备通知后不会在启动时自动重新订阅。
- **Service Worker 更新**：`sw.js` 当前版本 `hl-pwa-v3`；新版本激活后页面提示"新版本已就绪，刷新后生效"。
- **自签证书引导**：全局设置 → 手机端与通知里提供 Gateway 根证书下载入口（`/ca.crt`，用户入口 2026 与后台 2025 均提供）和 iOS 信任步骤，自签 IP 部署时可对照操作。
- **iOS 启动图**：`apps/web/public/splash/` 下为常见 iPhone 竖屏尺寸生成浅色/深色启动图，`apps/web/index.html` 用 `apple-touch-startup-image` 匹配；改设备清单后运行 `node scripts/make-ios-splash.mjs` 重新生成。
- **自动化冒烟**：`pnpm web:build && pnpm ios:smoke` 用 Chromium 移动仿真检查 16px 输入、横屏字号、visualViewport 键盘避让、通知深链高亮、Service Worker 更新提示与启动图/manifest；真机仍需人工验收锁屏推送、来电中断后的“恢复音频”和自签证书信任。

## 9. 手机端布局与适配

- **统一移动端判定**：`(max-width: 767px), (pointer: coarse) and (max-height: 500px)`；横屏手机（如 844×390）同样走移动端布局，不显示 268px 桌面侧栏，主内容占满宽度，侧栏以底部抽屉（Modal）打开。
- **移动端页头**：状态徽标收敛为紧凑圆点；根页面 `/chats` 不显示关闭/返回按钮，非根页面显示「返回」；「今天 / 插件 / 技能 / 资源库 / 自动任务」等页面的次要控件通过 `mobileActions` 放入第二行，标题（如「插件」「今天」）不被截断。
- **聊天可读性**：移动端 Markdown 正文字号为 15px（`data-font-size=md` 时整体缩放 1.08）；代码块顶部有独立标题条，始终显示「复制代码」按钮且不遮挡 `<pre>`；消息占满可用宽度；表格外层 `.md-table-scroll` 横向滚动（可滚动时带 `is-scrollable`）。
- **触控目标**：`pointer: coarse` 下页头 `IconButton` / `Button` 至少 40px 宽高（输入区按钮已为 44px）。
- **安全区与主题色**：`.app-shell` 使用 `env(safe-area-inset-top/left/right)` 留白，无 footer 的弹窗底部使用 `env(safe-area-inset-bottom)`；`theme-color` 仅保留一个 `<meta name="theme-color" content="#f9f8f6">`，暗色主题由 `ThemeEffect` 切到 `#141413`，manifest 的 `background_color` / `theme_color` 均为 `#f9f8f6`。
- **其他移动端细节**：能力 / 资源库 / 自动任务首页的 HubCard 在移动端渲染为紧凑横向行（单卡高度 < 120px，桌面端不变）；设置页 Tab 自动换行且容器无横向溢出；PWA 更新提示在移动端位于顶部。
- **自动化审计**：`pnpm web:build && pnpm mobile:audit` 使用 Chromium 移动仿真（竖屏 390×844 与横屏 844×390）检查上述布局、字号、复制按钮、页面横向溢出、触控尺寸、安全区/主题色与横屏抽屉等；脚本读取 `apps/web/dist`，修改前端后须先重新 `pnpm web:build`，真机仍建议人工复核。

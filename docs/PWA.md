# 手机端 PWA（iPhone）与 Web Push

hl-agents 的 Web UI 支持安装为 PWA：同一个账号登录后，手机与桌面端通过同一个 host 实时同步（SSE），锁屏/后台时用 Web Push 提醒任务完成、失败和待审批。

## 1. 访问链路

手机只能通过 **HTTPS** 使用完整 PWA 能力（Service Worker、主屏幕安装、麦克风、Web Push）。

```
iPhone Safari / 主屏幕 App
  https://<云服务器 IP>:2026
        │  HTTPS（自签 CA + IP SAN 证书，iPhone 信任根证书）
        ▼
云端 Caddy :2026（反向代理，SSE 不缓冲、WebSocket 升级）
        │  http://127.0.0.1:1996
        ▼
frps ← frpc 隧道 ← 桌面端内嵌 host 127.0.0.1:8787
```

- 桌面端「全局设置 → 远程连接 → 云端映射 (frp)」：
  - 服务端口：现有 frps 端口（如 1995）
  - 远程映射端口：现有 remotePort（如 1996）
  - 云端访问地址：`https://<云服务器IP>:2026`
- 云服务器防火墙/安全组只对公网开放 TCP `2026`；frps 的 `remotePort` 绑定 `127.0.0.1` 或只允许本机访问：

```toml
# frps.toml
proxyBindAddr = "127.0.0.1"
```

- 桌面端必须保持运行（可关闭到托盘），电脑不能休眠。

## 2. 构建并启动

```bash
pnpm web:build       # PWA 文件（manifest/sw/icons）会进 apps/web/dist
pnpm desktop         # 桌面端内嵌 host 也读取 apps/web/dist
```

> 桌面端开发模式下界面走 Vite，但手机访问的内嵌 host 读取的是 `apps/web/dist`，所以每次改完 PWA 资源都要重新 `pnpm web:build`。

## 3. 云端 Caddy（无域名，IP + 端口 2026）

在云服务器安装 Caddy，写入 `/etc/caddy/Caddyfile`：

```caddyfile
https://<云服务器IP>:2026 {
    tls internal
    encode zstd gzip

    # frps 的 remotePort（本机回环），不要直接对公网暴露
    reverse_proxy 127.0.0.1:1996 {
        # SSE 流式输出不缓冲
        flush_interval -1
    }
}
```

Caddy 默认会：
- 转发 WebSocket Upgrade（终端 / 远程桌面 / 语音通话）
- 保留原始 `Host`，反向代理到本机
- 不限制上传大小（附件上限由 host 的 50MB 控制）

启动：

```bash
sudo systemctl enable --now caddy
sudo systemctl restart caddy
curl -k https://<云服务器IP>:2026/api/health
```

如果使用 Nginx，等价配置要点：

```nginx
server {
    listen 2026 ssl;
    server_name _;
    ssl_certificate     /etc/nginx/certs/hl.crt;
    ssl_certificate_key /etc/nginx/certs/hl.key;
    client_max_body_size 64m;

    location / {
        proxy_pass http://127.0.0.1:1996;
        proxy_http_version 1.1;
        proxy_set_header Host $http_host;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 3600s;
    }
}
```

## 4. iPhone 安装并信任 Caddy 根证书

Caddy `tls internal` 使用本机 CA。找到根证书：

```bash
sudo find /var/lib/caddy /root/.local/share/caddy /etc/caddy \
  -name root.crt 2>/dev/null
# 通常是 /var/lib/caddy/.local/share/caddy/pki/authorities/local/root.crt
```

把 `root.crt` 传到 iPhone（隔空投送 / 邮件 / 临时 HTTP 文件传输均可），然后：

1. 用 Safari 打开 `root.crt` → 允许下载描述文件
2. iPhone「设置 → 通用 → VPN 与设备管理」安装该描述文件
3. 「设置 → 通用 → 关于本机 → 证书信任设置」打开对 **Caddy Local Authority** 的完全信任
4. Safari 打开 `https://<云服务器IP>:2026`，确认无证书警告
5. 点 Safari 底部「分享」→「添加到主屏幕」
6. **从主屏幕图标打开**，用 `admin`（owner 角色）账号密码登录（owner 才能看到历史旧 Bot）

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

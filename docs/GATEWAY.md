# Gateway：全局账号、好友、私聊与主机注册

`packages/gateway` 是独立于 Host 的云端 Gateway 后端，负责跨电脑/跨用户的共享事实：

- 全局账号（`userId` / 用户名即 handle）与 Session
- 好友关系、好友请求、拉黑、分组、备注、隐私设置
- 好友一对一**纯文字**私聊：消息、幂等发送、未读/已读、用户级 SSE 事件
- Host 注册、成员/邀请、`homeHostId` 主电脑归属、唯一 `desktopControlUserId`
- 共享群聊（多人 + 各自主人的 Bot）：房间/成员/邀请/文字时间线/回合状态在 Gateway，Bot 回合经 Host 出站通道回主人主电脑执行，审批/错误详情只回 Bot 主人（详见 `docs/GROUP_CHAT.md`）

## 已锁定的产品决策

- 共享一台电脑采用 **每系统账号一个 Host 实例** 的强隔离路线；同一台电脑允许多个 OS 账号各自注册 Host。
- 每个用户只有一个 `homeHostId`；主 Bot 固定属于 `(userId, homeHostId)`。
- 主电脑离线时：好友私聊仍存在 Gateway，消息可收发；主 Bot 监听/回复不可用；上线后不自动回复陈旧消息。
- 第一台注册的 Host 自动成为主电脑；已有主电脑时，加入共享 Host / 注册新电脑不改变主电脑。
- 每台 Host 只有一个 `desktopControlUserId`（默认 owner），只有 Host owner 能变更；其他成员不能使用 `computer_*` / 桌面控制。
- 好友请求：管理员/账号可重置密码；全局用户由 owner/admin 创建；不开放公开自助注册。
- 私聊第一阶段只支持文字；好友才能私聊；拉黑立即阻断私聊与好友请求。
- 主 Bot 私聊默认 `off`；`listen / draft / reply` 逐会话授权在后续阶段接入，自动回复默认关闭并后置。
- 纯 IP 部署由单一 Gateway 用户入口（2026）按 Gateway 账号找到用户在线主电脑并经出站隧道转发；不再要求每用户/每台电脑配置 frp 端口。

## 运行

```bash
# 首次启动：没有 owner 时输出一次性 bootstrap token
pnpm gateway

# 创建首个 owner
curl -X POST http://127.0.0.1:2077/api/bootstrap \
  -H 'content-type: application/json' \
  -d '{"token":"<bootstrap-token>","username":"admin","password":"your-password"}'

# 也可以直接用环境变量初始化 owner
HL_GATEWAY_ADMIN_USER=admin HL_GATEWAY_ADMIN_PASSWORD=your-password pnpm gateway
```

环境变量：

| 变量 | 默认值 | 说明 |
|---|---|---|
| `HL_GATEWAY_DATA` | `~/.hl/gateway` | Gateway 数据目录（`users.json`、`sessions.json`、`gateway-social.json`、`gateway-dm.json`、`gateway-hosts.json`、`gateway-rooms.json`） |
| `HL_GATEWAY_PORT` | `2077` | 后台/API/Host 隧道监听端口 |
| `HL_GATEWAY_HOST` | `127.0.0.1` | 监听地址 |
| `HL_GATEWAY_ENTRY_PORT` | 不启用 | 2026 用户入口监听端口（生产 `2078`，Caddy 2026 反代目标） |
| `HL_GATEWAY_ENTRY_HOST` | `127.0.0.1` | 用户入口监听地址 |
| `HL_GATEWAY_ENTRY_PUBLIC_URL` | 按双端口约定推导/本地实际地址 | 管理员控制台「进入电脑」跳转使用的 2026 入口公网地址，例如 `https://111.228.50.55:2026`；未设置时 `publicUrl` 为 `:2025` 自动推导 `:2026` |
| `HL_GATEWAY_PUBLIC_URL` | — | 对外地址（HTTPS 时为 cookie 追加 Secure） |
| `HL_GATEWAY_BACKUP_INTERVAL_HOURS` | `24` | 自动数据快照备份间隔（小时） |
| `HL_GATEWAY_BACKUP_KEEP` | `7` | 保留最近几份备份（`dataDir/backups/`） |
| `HL_GATEWAY_DM_MAX_MESSAGES` | `2000` | 单会话私聊消息保留上限（超出删除最旧消息） |
| `HL_GATEWAY_DAILY_TRAFFIC_LIMIT_MB` | `10000` | 2026 入口每日中转流量上限（MB；超出后入口 API 返回 429，页面提示流量上限） |
| `HL_GATEWAY_USER_DAILY_TRAFFIC_LIMIT_MB` | `0` | 单用户每日中转流量上限（MB；`0` 表示不单独限制） |
| `HL_GATEWAY_MAX_HOSTS_PER_USER` | `5` | 每个账号可注册的 Host 数量上限 |
| `HL_GATEWAY_AUDIT_MAX_ENTRIES` | `2000` | 审计日志保留条数上限 |
| `HL_GATEWAY_SSE_REPLAY_SIZE` | `200` | 每用户 SSE 事件补发缓存条数（按 `Last-Event-ID` 补发） |
| `HL_GATEWAY_SSE_REPLAY_TOTAL` | `5000` | 全部用户 SSE 补发缓存总条数上限（超出按 LRU 淘汰最久未活跃用户的旧事件） |
| `HL_GATEWAY_BOT_REPLY_COOLDOWN_MS` | `0` | 主 Bot 自动回复默认冷却毫秒数（会话可通过 `botCooldownMs` 覆盖） |
| `HL_GATEWAY_BOT_REPLY_DAILY_LIMIT` | `0` | 主 Bot 每日自动回复默认条数上限（会话可通过 `botDailyLimit` 覆盖） |
| `HL_GATEWAY_MAX_UPLOAD_BYTES` | `67108864` | 单个 HTTP 请求体上限（64MB） |

## 网页控制台

入口直接显示**后台登录**，只允许 `admin` 管理员账号登录；管理用户、查看全部主机成员、好友/私聊等管理信息。普通用户的 Bot/好友/私聊在 2026 Bot 界面内使用同一套 Gateway 账号。Host 心跳会上报 Bot 摘要，供 Gateway 展示 `

Gateway 自带轻量网页控制台（默认 `/`），无需构建前端：

- 首次启动通过 bootstrap token 创建 owner
- 后台只允许 admin 登录，管理用户（创建、角色、重置密码、删除）
- 注册/查看 Host、生成邀请、接受主机邀请、查看全部主机成员（管理员）
- 好友请求、分组、备注、拉黑、隐私设置
- 纯文字私聊、未读/已读、主 Bot 私聊授权（off/listen/draft/reply）

Host 侧提供同源 `/gateway-api/*` 代理（需 `HL_GATEWAY_URL` / `gatewayUrl`），方便本地 Web UI 后续接入 Gateway；
手机/桌面访问 Gateway 网页控制台直接走 Gateway 自身入口。

## 统一账号（Gateway = 唯一账号源）

- 账号只在 Gateway 创建和维护（后台登录 → 用户管理）；桌面端 / Bot 界面的本地“用户管理”已移除。
- Host 配置了 `HL_GATEWAY_URL`（或 `gatewayUrl`）后进入 Gateway 统一账号模式：
  - `POST /api/auth/login` 代理到 Gateway 校验用户名密码，成功后在 Host 所在源设置 `hl_gw_session` 会话 cookie；
  - Host 的每个 API / SSE / WebSocket 请求在路由前用该 cookie 向 Gateway `/api/auth/me` 校验（20 秒本地缓存、并发合并；Gateway 短暂不可达有 10 分钟离线宽限），身份与 Bot 归属使用 Gateway 的 `userId` / `role`；
  - Host 不再接受本地账号、`hl_session`、bootstrap/配对匿名 cookie，`/auth?token=`、`/api/auth/users`、旧修改密码接口均已移除（404）；密码由 Gateway 后台重置；
  - `POST /api/auth/logout` 同步撤销 Gateway 会话并清除 cookie；
  - 旧本地账号数据（users.json / sessions.json）不再参与认证，也不自动迁移。
- 未配置 Gateway 时 Host 为本地设备模式：仅接受本机 loopback 访问并自动作为本机 owner（`local-owner`），没有本地账号/密码/登录/Session/bootstrap/配对码；非 loopback 访问返回 `403 GATEWAY_REQUIRED`，接口不再提供任何本地账号入口。
- 2025 后台与 2026 Host 同主机名时共享 `hl_gw_session`：在 2026 用 Gateway 账号登录后访问 2025，若为普通账号只显示后台登录页且不会撤销其会话；admin 登录 2025 后访问 2026 也会以同一 Gateway 账号自动通过 Host 校验。

## API 概览

认证：

- `POST /api/bootstrap` `{ token, username, password }`
- `POST /api/auth/login` `{ username, password }` → `Set-Cookie: hl_gw_session=...`
- `POST /api/auth/logout`
- `GET /api/auth/me`
- `GET /api/auth/users` / `POST /api/auth/users`（owner/admin）
- `PATCH /api/auth/users/:id` `{ role?, password? }`（owner/admin）
- `POST /api/auth/users/:id/reset-password` `{ password }`（owner/admin，撤销该用户全部 Session）

好友与分组：

- `GET /api/users/search?handle=@name`（精确搜索，受对方隐私设置限制）
- `GET /api/friends` → `{ friends, groups }`
- `GET /api/friends/requests` → `{ incoming, outgoing }`
- `POST /api/friends/requests` `{ handle? | userId?, message? }`
- `POST /api/friends/requests/:id/accept|reject|cancel`
- `PATCH /api/friends/:friendUserId` `{ remark?, groupId?, pinned?, order? }`
- `DELETE /api/friends/:friendUserId`
- `GET /api/friends/blocks` / `POST /api/friends/blocks` `{ userId }` / `DELETE /api/friends/blocks/:userId`
- `GET /api/friend-groups` / `POST /api/friend-groups` `{ name }`
- `PATCH /api/friend-groups/:id` `{ name }` / `DELETE /api/friend-groups/:id`
- `POST /api/friend-groups/reorder` `{ groupIds }`
- `POST /api/friend-invites` `{ expiresInMs?, maxUses? }` → `{ invite }`（一次性返回 token；`requestPolicy=link-only` 时通过该邀请链接加好友）
- `GET /api/friend-invites` / `DELETE /api/friend-invites/:id`
- `POST /api/friend-invites/:token/accept`
- 好友二维码（桌面/网页好友面板与 2025 控制台「好友 → 二维码」）：展示我的二维码（一次性邀请 token，有效期默认 7 天 / 最多 20 人）、摄像头扫码、上传二维码图片识别、粘贴邀请口令；扫码识别成功后直接接受邀请成为好友。二维码内容格式为 `hl-agents://friend-invite/<token>`（兼容 `?friend_invite=<token>` 链接）；控制台同一时间只保留一张有效二维码邀请。
- `GET/PATCH /api/me/privacy`

私聊：

- `POST /api/dm/conversations` `{ userId }`（仅好友）
- `GET /api/dm/conversations`
- `GET /api/dm/conversations/:id/messages?limit=&before=`
- `POST /api/dm/conversations/:id/messages` `{ content, clientMessageId? }`
- `POST /api/dm/conversations/:id/read` `{ messageId? }`
- `GET /api/dm/conversations?includeArchived=1`（默认隐藏归档与软删除会话）
- `PATCH /api/dm/conversations/:id/prefs` `{ muted?, archived? }`
- `DELETE /api/dm/conversations/:id`（当前用户软删除会话，新消息到达自动恢复）
- `PATCH /api/dm/conversations/:id/bot-policy` `{ mode?, allowBotReplies?, botCooldownMs?, botDailyLimit? }`
- `GET /api/events`（SSE：带 `Last-Event-ID` 时按事件序号补发断线期间事件；缓存不足推送 `gateway.resync`）

主电脑 Host 通道（出站 SSE/HTTP，Header 认证）：

- `GET /api/host/events`（Header `x-host-id` / `x-host-secret`，SSE：`dm.message`）
  - 只有接收方会话 `botMode` 不为 `off` 时才推送
  - 只投递到该用户的 `homeHostId` 主电脑；其他工作 Host 不接收，主电脑离线时不补发旧消息自动回复
- `POST /api/host/dm/messages` `{ ownerUserId, botId, conversationId, content, clientMessageId? }`
  - 必须是用户的主电脑，且会话为 `reply`、对方未关闭接收 Bot 回复
  - 以 `senderType: "bot"`、`senderBotId`、`onBehalfOfUserId` 落库并广播给双方
- `POST /api/host/dm/drafts` `{ ownerUserId, botId, conversationId, content }`
  - 会话为 `draft` 时仅向主人设备推送 `dm.bot_draft`，不写入会话消息

主机与主电脑：

- `GET /api/hosts` → `{ hosts, homeHostId }`
- `POST /api/hosts` `{ id?, name, platform?, version?, endpoint?, makeHome? }` → `{ host, hostSecret }`（`hostSecret` 只返回一次）
- `GET/PATCH /api/hosts/:id`
- `POST /api/hosts/:id/home`（把当前用户可访问的电脑设为主电脑 homeHostId）
- `POST /api/hosts/:id/invites` `{ role?, expiresInMs? }`
- `POST /api/host-invites/:token/accept`
- `PATCH /api/hosts/:id/members/:userId` `{ role }`
- `DELETE /api/hosts/:id/members/:userId`（主电脑在该 Host 的成员需先迁移主电脑）
- `POST /api/hosts/:id/desktop-control` `{ userId }`（仅 Host owner）
- `POST /api/host/heartbeat`（Header `x-host-id` / `x-host-secret`；响应含 Host 自检信息）
- `GET /api/host/self`（Header 认证，返回 ownerUserId / desktopControlUserId 等）
- `POST /api/host/notify`（Header 认证，Host 事件经 Gateway Push Hub 投递）
- `POST /api/hosts/:id/rotate-secret`（用户会话认证；密码重置后 Host 重新领取 secret）
- `GET /api/admin/hosts/:id/enter`（仅全局 admin；302 跳转到 2026 用户入口并写入 `hl_entry_host` cookie；离线主机返回 `409 HOST_OFFLINE`；写 `host.admin_enter` 审计）
- `DELETE /api/hosts/:id`（主机所有者移除/解绑自己的 Host）
- `GET /api/host/tunnel`（WebSocket 升级；Header `x-host-id` / `x-host-secret`；Host 主动出站，承载 2026 入口转发的轻量 HTTP/SSE 请求）

## 云端部署与 Host 接入

Gateway 可以独立部署在远端云服务器（Caddy HTTPS → `127.0.0.1:2077`），本地桌面 Host 只需要出站连接：

```bash
# Host 进程环境变量（desktop 后续改为登录向导自动写入）
HL_GATEWAY_URL=https://<云服务器>:2026
HL_GATEWAY_HOST_ID=alice-pc
HL_GATEWAY_HOST_SECRET=<注册 Host 时返回的一次性 secret>
```

- Host 使用 `GatewayLink` 主动连接 `/api/host/events`（SSE）并定时心跳 `/api/host/heartbeat`
- 不要求云端入站连接 Host；Host 不暴露新端口
- 断线自动指数退避重连；手机/其他电脑通过 Gateway 的用户级 SSE 实时同步
- 纯 IP + 自签 CA 时，桌面端 Node/Electron 需要信任该根证书（`NODE_EXTRA_CA_CERTS` 或后续桌面 CA 配置）；Gateway 入口提供 `GET /ca.crt`（及 `/api/ca.crt`）下载 CA 根证书（Caddy 直接提供 `/etc/caddy/certs/root.crt`，或 Gateway 读 `HL_GATEWAY_CA_CERT`）。桌面端未配置 Gateway 地址时默认连接 `https://111.228.50.55:2025`，自动下载并校验该 CA 确实签发当前服务器证书后保存到 `~/.hl/gateway-ca.crt`，写入 `desktop.json` 的 `caCertPath`，因此退出登录/切换账号后重新登录无需手工配置证书。
- Gateway 数据目录需持久化并备份（账号、好友、私聊、Host 注册表）

### 构建与部署（脚本化）

```bash
pnpm gateway:build                              # 只构建到 tmp/gateway-deploy（esbuild 单文件 bundle + public）
pnpm gateway:deploy --host <ip> --user root     # 构建、上传、备份、切换、重启、健康检查
```

- 部署脚本：`scripts/deploy-gateway.mjs`，默认远端目录 `/opt/hl-gateway`、服务 `hl-gateway`、健康检查 `http://127.0.0.1:2077/api/health`，可用 `--remote-dir` / `--service` / `--health-url` 覆盖。
- 认证：默认走 SSH key / ssh-agent；设置 `HL_GATEWAY_DEPLOY_PASSWORD`（或 `--password`）时通过 `sshpass -e` 传密码（需要本机有 sshpass）。
- 流程：上传到 `/opt/hl-gateway/.incoming-<时间戳>` → 备份当前 `dist` / `public` 到 `/opt/hl-gateway/backup/<时间戳>` → 替换 → `systemctl restart hl-gateway` → 轮询健康检查；失败自动回滚并重启旧版本。默认保留最近 10 份备份（`--keep-backups`）。
- Windows：本机 esbuild 只能构建 Windows 产物，可在 Windows 执行 `pnpm gateway:build`，再在 WSL 中执行 `node scripts/deploy-gateway.mjs --skip-build --host ...`（WSL 里可用 sshpass）；或配置 SSH key 后直接在 Windows 执行 `pnpm gateway:deploy`。
- 相关环境变量：`HL_GATEWAY_DEPLOY_HOST`、`HL_GATEWAY_DEPLOY_USER`、`HL_GATEWAY_DEPLOY_PORT`、`HL_GATEWAY_DEPLOY_KEY`、`HL_GATEWAY_DEPLOY_PASSWORD`、`HL_GATEWAY_DEPLOY_DIR`、`HL_GATEWAY_DEPLOY_SERVICE`、`HL_GATEWAY_DEPLOY_HEALTH_URL`、`HL_GATEWAY_DEPLOY_KEEP_BACKUPS`。

## 当前状态与后续阶段

当前代码完成了**阶段 0 + 阶段 1 的 Gateway 后端基础 + 2026 用户入口/出站隧道/账号统一**：

- 全局账号、管理员重置密码、Gateway owner 初始化 bootstrap
- 好友/请求/拉黑/分组/备注/隐私
- 纯文字私聊、未读/已读、幂等发送、多设备 SSE 同步
- Host 注册、邀请、主电脑归属、唯一桌面控制用户校验
- 私聊 Bot 授权策略（默认 `off`）、主电脑出站事件通道、Bot 代发与草稿权限校验
- Host 运行时出站连接 Gateway：`GatewayLink` SSE + 心跳 + 自动重连（`startWebServer({ gateway })` 或 `HL_GATEWAY_*` 环境变量）
- Gateway 与 Host 账号统一：Gateway 为唯一账号源，Host 用 `hl_gw_session` 校验身份；未配置 Gateway 时 Host 仅本机 loopback 自动 owner；桌面端用户管理已移除；登录页只保留账号密码登录
- 2026 用户入口：Gateway 账号登录、在线 Host 校验、`需要电脑登录才能连接` 等待页、Host 出站 WebSocket HTTP/SSE 隧道、首次登录自动绑定 Host

后续阶段：

1. Host 运行时接入 Gateway（每系统账号一个 Host、强隔离目录/沙箱、桌面控制权限真实阻断）
2. 前端接入：好友页、侧栏好友分组、私聊界面、我的电脑页
3. 主 Bot 私聊监听（`listen / draft / reply`）、独立 DM assistant 会话、租约与安全隔离
4. Push Hub 与 PWA 深链
5. 远端 Bot / placement 统一、主电脑迁移复制与只读归档


## 部署容量约束（2C2G / 300GB 月流量）

- Gateway 只做轻量控制面：Node 内置模块 + JSON 持久化 + `ws`（Host 出站 HTTP 隧道），不引入 Chromium/Playwright、向量模型或外部数据库；systemd 限制内存（如 `MemoryMax=256M`，`NODE_OPTIONS=--max-old-space-size=192`）。
- 模型调用、Bot 运行、工作区、浏览器、远程桌面、语音和终端全部留在本地 Host，不经过 Gateway。
- 双端口入口（同一 IP、同一张证书）：
  - `2026`：普通用户 Bot 入口（Caddy → Gateway 用户入口 `127.0.0.1:2078`）：Gateway 账号登录 → 校验用户主电脑在线 → 经 Host 出站隧道反代到该用户自己的 Host
  - `2025`：Gateway 后台管理入口（仅 admin；Caddy → Gateway `127.0.0.1:2077`）
  - `1996`：旧 frp 映射仅作历史兼容/临时直连；`1997-2024` 备用；`2077`/`2078` 只监听 loopback，不暴露公网。
- 300GB/月约等于 10GB/天，不能承载远程桌面画面、语音音频、大附件或频繁大文件下载。默认限制：
  - 私聊第一阶段只传文字（单条 ≤ 4000 字符），不做图片/文件/语音。
  - 用户入口支持 HTTP/SSE 流式请求（默认单请求体上限 64MB，可用 `HL_GATEWAY_MAX_UPLOAD_BYTES` 调整）与 WebSocket 升级（终端/远程桌面/语音/浏览器复用到 Host 隧道）；大文件仍建议本地/直连。
  - 隧道只承载轻量 UI/API/SSE；静态资源由 Service Worker/Caddy 缓存（`immutable`/长缓存）。
- 2000 端口范围的剩余端口作为备用/临时调试，不作为多租户默认入口。
- 所有私聊/好友元数据需设置保留上限与定期备份，避免 JSON 状态无限增长。

## 私聊助手执行

主电脑的 `createDmAssistant` 消费 Gateway 下发的 `dm.message`：
- `off`：不处理
- `listen`：仅表示已授权读取，不自动回复
- `draft`：独立无工具模型调用生成草稿，通过 `/api/host/dm/drafts` 只推给主人设备
- `reply`：生成内容后通过 `/api/host/dm/messages` 由 Gateway 校验授权并以 AI 助手身份发送
- 助手上文只包含该私聊最近 20 条用户消息，不读取主人记忆/知识库/工作区/保管库，也不执行工具


## 双端口部署（2026 = 用户 Bot 入口，2025 = Gateway 后台）

推荐使用同一张 IP SAN 证书配置两个 Caddy HTTPS 站点：

```caddyfile
https://:2026 {
    tls /etc/caddy/certs/server.crt /etc/caddy/certs/server.key
    encode zstd gzip
    reverse_proxy 127.0.0.1:2078 {
        flush_interval -1
    }
}

https://:2025 {
    tls /etc/caddy/certs/server.crt /etc/caddy/certs/server.key
    encode zstd gzip
    reverse_proxy 127.0.0.1:2077 {
        flush_interval -1
    }
}
```

对应配置：

- Gateway：
  - `HL_GATEWAY_PUBLIC_URL=https://111.228.50.55:2025`
  - `HL_GATEWAY_PORT=2077`、`HL_GATEWAY_HOST=127.0.0.1`（后台/API/Host 隧道/事件入口）
  - `HL_GATEWAY_ENTRY_PORT=2078`、`HL_GATEWAY_ENTRY_HOST=127.0.0.1`（2026 用户入口）
- 桌面 Host：
  - `HL_GATEWAY_URL=https://111.228.50.55:2025`（Host UI `/gateway-api` 代理、账号校验、出站事件/隧道目标）
  - 已有 `HL_GATEWAY_HOST_ID` / `HL_GATEWAY_HOST_SECRET` 时直接使用；没有时首次用 Gateway 账号登录 Host 会自动调用 `POST /api/hosts` 注册并绑定当前 Host，保存到 `<dataDir>/gateway-host.json`（0600）后自动建立出站隧道
- 两个端口共用同一 IP SAN 根证书；iPhone 只需信任一次
- 统一账号模式 Cookie：Gateway 与 Host 共用 `hl_gw_session`；本地设备模式无需 Cookie（仅 loopback 自动 owner）
- Host 转发 `/gateway-api` 时会按当前入口协议修正 Set-Cookie：本地 http 下剥离 `Secure`，公网 https 保持 `Secure`
- 桌面端会把本次启动的 Gateway 环境变量（URL、Host 凭据、CA 路径）持久化到 `desktop.json`，下次未设置环境变量也可恢复

### Gateway 控制台与 2026 入口界面

- 2025 管理后台与 2026 用户入口统一使用桌面端同一套设计 token（暖中性灰 + 低饱和暖铜，支持跟随系统/浅色/深色），共享 `gateway-assets/tokens.css` 由 `pnpm tokens:sync` 从 `packages/client/src/ui/design/tokens.css` 同步，`pnpm arch:check` 会校验两者一致
- 静态资源统一走独立命名空间 `/gateway-assets/*`，由 Gateway 主服务与 2026 入口在鉴权/隧道转发之前提供，避免与 Host 自身的 `/assets/*` 冲突；页面开启 `script-src 'self'` CSP
- 2025 控制台页面：概览（用户/电脑/流量/未读统计、传输与连接面板展示 Transport v2/P2P/Relay 实时状态、电脑在线、最近私聊、最近备份、快捷操作）、用户管理（创建/角色/重置密码/删除，全部弹窗确认）、电脑与 Bot（全部主机只读列表 + 自己拥有/管理的 Host 可编辑、成员角色、邀请生成/列表/撤销、唯一桌面控制用户、轮换 hostSecret、移除主机、注册 Host、接受邀请；在线电脑卡片显示传输能力与 Relay v2 状态并提供「进入」按钮）、好友（搜索用户后发请求、二维码生成/扫一扫/上传二维码/邀请口令、分组、置顶、备注、拉黑、请求处理）、私聊（会话搜索、消息历史/加载更早、主 Bot 授权说明、Bot 草稿使用/发送/忽略）、隐私与账号（隐私开关、自助改密、Push 订阅状态）、运维（今日流量与上限进度、P2P 信令统计与 STUN/TURN 配置摘要、Relay v2 中继统计及按 Host 细分、备份列表、手动备份）
- 全局 admin 从 2025「电脑与 Bot」点击「进入」后：`GET /api/admin/hosts/:id/enter` 写入目标 `hl_entry_host` 并跳到 2026 入口，浏览器复用已登录的 Gateway 会话直接进入该电脑 Bot 界面，无需再次输入账号密码；Host 侧将该全局 admin 映射为目标主机所有者视图（`globalAdmin: true`，可查看/操作该电脑上的全部 Bot 与主机级资源），非全局 admin 或离线电脑不可进入
- 桌面端「连接 → 好友与私聊」增加「电脑」页签：普通用户可接受主机邀请、查看自己/共享电脑的成员与 Bot、生成/查看/撤销邀请、调整成员角色、指定桌面控制用户、轮换 hostSecret、移除自己的主机（仍复用同一套主机权限校验）
- 2026 入口页使用同一品牌视觉：登录、等待电脑上线 / 流量上限保护、选择电脑；轮询时只局部更新状态

### 2026 用户入口与「需要电脑登录才能连接」

- 2026 始终由 Gateway 提供登录页（账号由管理员在 2025 后台创建）；页面只支持账号密码登录
- 登录后 Gateway 校验该用户可访问的电脑（自己的 Host + 受邀共享 Host）中是否有在线隧道：
  - 默认优先 `homeHostId`；多台在线电脑可在 `/portal` 选择进入哪台（`hl_entry_host` cookie 记录当前选择），共享 Host 成员可进入被邀请的电脑
  - 有电脑在线：`/` 与 `/api/*`、`/assets/*`、`/gateway-api/*` 通过 Host 主动建立的 WebSocket 出站隧道（`/api/host/tunnel`，`x-host-id` / `x-host-secret` 认证）流式反代到所选 Host；HTTP/SSE 流式、WebSocket 升级都走同一隧道，不需要新增 frp 端口映射
  - 没有任何可用电脑在线/未绑定：页面显示「需要电脑登录才能连接」并自动轮询，电脑上线后自动进入；API 返回 `503 NEED_COMPUTER_LOGIN`
- Host 下线（桌面关闭/断网）时隧道断开，Gateway 立即更新在线状态，手机端回到等待页
- 账户密码被管理员重置时：Gateway 撤销会话与 Host 凭证并断开隧道/入口连接；Host 重新用新密码登录时通过 `/api/hosts/:id/rotate-secret` 为原 hostId 轮换 secret 并复用同一主机，不产生重复电脑
- 正常顺序：Gateway 后台建账号 → 用户在自己的电脑/系统账号启动 Host 并用该账号登录绑定 → 手机或浏览器打开 2026 登录同一账号进入自己的 Bot 界面

### 桌面端配置与绑定管理

- 桌面端「全局设置 → Gateway 账号」可配置 Gateway 地址与根 CA 证书路径（保存后自动重启），查看当前账号、Host 绑定与隧道状态
- 支持「退出登录」与「切换账号并解绑本机」（解绑会删除 Gateway Host 记录与本机 `gateway-host.json`，清理登录 cookie 后重启，重新登录时自动绑定新的 Host）
- 首次初始化向导也可填写 Gateway 地址与根证书路径；已有环境变量 `HL_GATEWAY_*` / `NODE_EXTRA_CA_CERTS` 会持久化到 `desktop.json`

### 桌面控制权限与共享 Host 运行时

- Host 通过 `/api/host/self` / 心跳响应同步 Gateway 的 `ownerUserId` 与 `desktopControlUserId`
- 只有 `desktopControlUserId` 可使用桌面/终端/语音/浏览器能力（HTTP 接口、WebSocket 升级与 Bot 运行时 `computer_*` / browser 工具同时受控）；切换控制用户后心跳同步并重建运行时
- 共享 Host 的普通成员看不到 owner 的 Bot（既有 ownerUserId 隔离），且不能访问 Host 级敏感资源（`/api/backup`、`/api/vault`、`/api/connectors`、`/api/plugins`、`/api/remote-connections`、`/api/remote-bot-templates`，返回 `403 HOST_OWNER_ONLY`）
- 每个系统账号使用自己的 `~/.hl` 数据目录与 Host 身份文件（`<dataDir>/gateway-host.json`，0600）；「每系统账号一个 Host」是强隔离边界

### 安全与数据治理

- 自助改密：`POST /api/auth/change-password` `{ oldPassword, newPassword }`（至少 6 位）；成功后撤销该用户全部 Gateway 会话并清除 cookie；桌面端/手机端可在「全局设置 → Gateway 账号 → 修改我的密码」操作；管理员重置密码仍会额外吊销 Host 凭证
- CSRF：Gateway 主服务与 2026 入口对所有非 GET 请求校验 `Origin`（与 Host / X-Forwarded-Host / publicUrl 匹配）；跨站来源返回 `403 CSRF_REJECTED`
- 登录限流：同一客户端 IP 5 分钟内失败过多返回 `429 LOGIN_RATE_LIMITED`（同时保留用户级锁定）
- 数据备份：启动时若没有备份会创建 `startup` 快照，之后按 `HL_GATEWAY_BACKUP_INTERVAL_HOURS` 定时把 dataDir 下 JSON 文件复制到 `dataDir/backups/<时间戳>/`（含 manifest、文件大小与 sha256，0700），自动只保留最近 `HL_GATEWAY_BACKUP_KEEP` 份；管理员可 `POST /api/admin/backup` 手动触发、`GET /api/admin/backups` 查看
- 备份恢复：`pnpm gateway:restore-backup --data-dir <dir> --list` 列出备份；`pnpm gateway:restore-backup --data-dir <dir> --backup latest` 校验 sha256 后恢复，并自动把恢复前文件备份到 `pre-restore-<时间戳>/`，最后重启 `hl-gateway`
- 损坏数据保护：Gateway 加载 JSON 状态时如果发现文件损坏，会先隔离为 `<文件名>.corrupt-<时间戳>` 并尝试从最近备份恢复；没有可用备份时拒绝以空数据启动，避免覆盖原数据
- 审计日志：`GET /api/admin/audit`（支持 `limit` / `action` / `actorUserId` / `targetId`）记录登录、改密、会话撤销、用户管理、Host 注册/移除/轮换 secret、邀请与成员变更等操作
- 运行指标：`GET /api/admin/metrics` 返回 Host 在线数、SSE/隧道连接数（`connections.userSseByUser` 按用户列出当前用户事件流订阅数，用于诊断在线态残留）、待处理请求、流量、内存与运行时长；每个响应带 `X-Request-Id`，网关日志输出结构化 `gateway.access` 访问记录
- 主机邀请管理：`GET /api/hosts/:id/invites` 查看该主机的邀请记录（只返回角色、创建人、过期/使用/撤销状态，不返回 token/hash），`DELETE /api/host-invites/:id` 撤销未使用且未过期的邀请；旧数据缺少稳定 ID 时按 tokenHash 派生兼容，不丢失已有邀请
- 私聊保留上限：单会话默认保留最近 2000 条消息，避免 JSON 状态无限增长
- 流量看板与保护：管理员 `GET /api/admin/traffic` 查看当日入站/出站/总字节与上限；超过日上限后 2026 入口新请求返回 `429 TRAFFIC_LIMIT_REACHED`，页面显示「今日流量已达上限」，WebSocket 升级返回 429
- 旧 PWA 缓存：Host `sw.js` 版本升到 `hl-pwa-v2`，激活时清理旧 `hl-pwa-*` 缓存

### Push Hub 与通知深链

- Gateway 保存用户设备的 Web Push 订阅（`/api/push/*` 在 2026 入口由 Gateway 接管），VAPID 密钥在 Gateway 数据目录
- 离线/未打开 SSE 时推送：用户私聊消息、主 Bot 草稿、主 Bot 对话回复；Host 的审批/任务完成通过 Host 认证的 `POST /api/host/notify` 交给 Gateway 统一投递
- 通知深链使用 `/?dm=<peerUserId>`，Bot 界面加载后自动打开对应好友私聊
- 主 Bot 私聊助手按事件 `ownerUserId` 解析该用户自己的主 Bot（优先 `main-<userId前8位>`；旧 ownerless `main` 只归 Host owner），不再把所有用户的回复都挂到 `main`

## Transport v2 / P2P / SQLite 运维与灰度

新增存储模式、二进制多路复用隧道（Transport v2）与 WebRTC P2P 旁路均**默认关闭**，按阶段开启、可开关回滚；完整架构、环境变量表、SQLite 迁移 runbook、coturn 部署、灰度步骤与验证矩阵见 **[docs/transports/ROLLOUT.md](transports/ROLLOUT.md)**（协议设计见 [docs/transports/P2P_AND_CHANNELS.md](transports/P2P_AND_CHANNELS.md)）。

**推荐用页面总开关**：2025 管理后台概览/运维页的「传输开关」一个开关同时控制 Transport v2 与 P2P 信令，保存后立即生效（无需重启 Gateway），并持久化到 `<dataDir>/gateway-transport-settings.json`；该文件存在时优先于 `HL_GATEWAY_TRANSPORT_V2` / `HL_GATEWAY_P2P_ENABLED`。日常开启只需点这个开关，不需要再配置两个布尔环境变量；只有自定义 STUN/TURN、超时等高级参数时才需要下面的环境变量。

主要新增环境变量（默认值）：

- 存储：`HL_GATEWAY_STORAGE`（`json`；可切 `sqlite`，库文件默认 `<dataDir>/gateway.sqlite`，支持 `node --import ./scripts/workspace-ts-loader.mjs scripts/migrate-gateway-storage.mjs --data-dir <dir> --dry-run|--backup` 演练/迁移）
- Transport v2：Gateway `HL_GATEWAY_TRANSPORT_V2`（`0`，注意不是 `_ENABLED`）、Host `HL_HOST_TRANSPORT_V2`（`0`，或 `gateway.transportVersion: 2`）
- P2P：Gateway `HL_GATEWAY_P2P_ENABLED`（`0`）、`HL_GATEWAY_STUN_URLS`、`HL_GATEWAY_TURN_URLS`、`HL_GATEWAY_TURN_SECRET`（与 coturn `static-auth-secret` 一致）、`HL_GATEWAY_P2P_CONNECT_TIMEOUT_MS`（服务启动路径默认 15000，建议显式设 4000）、`HL_GATEWAY_P2P_TICKET_KEY`（PEM 文本或路径；缺省自动生成 `<dataDir>/gateway-transport-ticket-key.pem`）；Host `HL_HOST_P2P_ENABLED` / `HL_HOST_P2P`（`0`）
- 客户端（浏览器/PWA/桌面内嵌）：`localStorage["hl.transport.v2"]="1"`、`localStorage["hl.transport.p2p"]="1"`、`localStorage["hl.transport.debug"]="1"`、`window.__HL_TRANSPORT_V2__=true`、`?transport=v2`
- 就绪与指标：`GET /api/ready`（`checks.storage` / `checks.transport.v2` / `checks.p2p`）、`GET /api/admin/metrics`（`transport.v2`、`transport.p2p.enabled/config/signaling` 与 `transport.relay` 统计）；2025 控制台概览与运维页直接展示这些传输状态，Host 启动后通过心跳上报 `transport.versions/p2p/channels` 能力供电脑卡片显示；SQLite 模式的自动 JSON 备份不包含 `gateway.sqlite`，需单独备份（含 `-wal/-shm`）

## 云端运维清理（2026-12 已执行）

- 2026/2025 均由 Caddy 直连本机 Gateway（2078/2077）；桌面端已移除 frp/远程连接配置，旧 `frps` 服务停止
- Gateway 数据备份：`/var/lib/hl-gateway/backups/<时间戳>/`（启动自动快照 + 每 24 小时定时 + 保留最近 7 份；管理员 `POST /api/admin/backup` 可手动触发）
- 健康监控：`hl-gateway-healthcheck.timer` 每 60 秒检查 `http://127.0.0.1:2077/api/health`，失败时自动重启 `hl-gateway`
- 日志轮转：journald drop-in `/etc/systemd/journald.conf.d/hl-retention.conf` 限制 `SystemMaxUse=200M`、`MaxRetentionSec=14day`

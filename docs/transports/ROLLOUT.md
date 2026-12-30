# Gateway 存储、Transport v2、P2P 灰度与运维手册

- 日期：2026-12-29
- 适用范围：`packages/gateway`（2025 管理后台 + 2026 用户入口）、`packages/host`、`packages/client-next` / `packages/client`、`apps/desktop`、`packages/transport`、`scripts/coturn/*`、`scripts/migrate-gateway-storage.mjs`
- 关联文档：[GATEWAY.md](../GATEWAY.md)、[P2P_AND_CHANNELS.md](./P2P_AND_CHANNELS.md)、[PWA.md](../PWA.md)、[coturn README](../../scripts/coturn/README.md)、[基准测试清单](../../scripts/coturn/benchmark-checklist.md)

> 本文描述**当前代码实际行为**。新能力默认关闭：`HL_GATEWAY_STORAGE=json`、Gateway 传输默认关闭、Host 侧默认开启 v2/P2P 协商；客户端默认优先尝试 v2/P2P 并在失败时回退。**Gateway 日常启用推荐直接用 2025 控制台概览/运维页的「传输开关」**（`GET/PUT /api/admin/transport`，一个开关同时控制 Transport v2 与 P2P 信令，运行时即时生效并持久化到 `<dataDir>/gateway-transport-settings.json`，存在时优先于 `HL_GATEWAY_TRANSPORT_V2` / `HL_GATEWAY_P2P_ENABLED`）；仅高级 STUN/TURN/超时等参数继续使用环境变量。任何时候关闭开关都应能回到 legacy Relay v1。

---

## 1. 架构概览

### 1.1 控制面与数据面

```
浏览器 / PWA / 桌面端（client-next + core transport bootstrap）
   │  控制面（原生 fetch/SSE，始终经 Gateway 2026 入口）
   │    /api/auth/*  /api/events  /api/dm/*  /api/friends/*  /api/admin/* …
   ├──────────────────────────────► Gateway 2026 入口（accounts / social / dm / hosts / push）
   │                                   │
   │                                   ├─ 出站隧道 v1（JSON/base64）：Host WS /api/host/tunnel
   │                                   ├─ Relay v2（二进制多路复用）：Gateway /api/transport/relay?transport=v2
   │                                   ├─ P2P 信令/ticket/ICE：/api/transport/p2p/*
   │                                   └─ Host 事件通道：Host SSE /api/host/events（p2p.session / signal / state）
   │
   │  数据面（Host API：/api/bots/*、/api/shell/ws、/api/computer/live/ws、/api/voice/call/ws、附件…）
   ├─ ① 原生路径（未启用 v2 或路径不在白名单）→ 2026 入口 → Gateway 转发
   │        ├─ legacy tunnel v1（默认，JSON 帧 + base64）
   │        └─ Transport v2 Relay（二进制帧，Host 与 Client 都协商 v2 时）
   ├─ ② WebRTC P2P 旁路（可选）→ RTCPeerConnection + DataChannel（直连或 coturn TURN）
   │        不经过 Gateway 数据面；失败/超时/被禁用自动回退 ①
   └─ Host 本机 loopback（127.0.0.1:8787）
```

- **控制面**：账号/Session、好友/私聊/群聊、Host 注册与在线判定、Push、审计、流量统计，以及 P2P 会话签发/信令中转/Host 上报。控制面请求始终走 Gateway 同源 HTTP/SSE（cookie `hl_gw_session` + 非 GET 同源校验）。
- **数据面**：Host 的具体 API/SSE/WebSocket。Gateway 只负责转发/多路复用（Relay），或在 P2P 场景下只转发信令（短时 ticket + ICE 配置），实际字节走 Direct P2P 或 coturn TURN，不计入 Gateway 日流量限额。
- **保底路径**：Relay（v1 或 v2）永远是兜底；P2P 是优化，不是可用性前提。

### 1.2 模块与包

| 模块 | 路径 | 职责 |
|---|---|---|
| 传输协议 | `packages/transport/src/`（`frame.ts`、`channel.ts`、`mux.ts`） | 20 字节二进制帧头、帧类型（HELLO/WELCOME/PING/PONG/OPEN/OPEN_ACK/DATA/CREDIT/CLOSE/RESET/CANCEL/ERROR）、通道 class/优先级、逐流 credit 流控、取消与 RESET |
| Gateway 内核/配置 | `packages/gateway/src/kernel/config.ts`、`kernel/observability.ts`、`kernel/lifecycle.ts` | 环境变量集中解析与范围校验（非法值启动即失败）、结构化访问日志/请求 ID、就绪与生命周期 |
| Gateway 存储 | `packages/gateway/src/storage/` | `node:sqlite` 封装（WAL、外键、busy_timeout）、基线迁移 1 + 运行时迁移 2–7、各域 repository、JSON→SQLite 导入器与备份辅助 |
| Gateway 业务模块 | `packages/gateway/src/modules/{accounts,social,dm,hosts,transport,admin}/` | 路由按模块拆分；`modules/transport/` 含 `tickets.ts`（Ed25519 ticket）、`ice.ts`（STUN/TURN 与 HMAC 凭据）、`signaling.ts`（会话状态机/信令/撤销）、`routes.ts`（`/api/transport/p2p/*`、`/api/host/p2p/*`）、`relay-hub.ts`（Relay v2 桥接） |
| Gateway 服务入口 | `packages/gateway/bin/hl-gateway.mjs`、`src/server.ts` | 启动 2077 主服务与可选 2078 用户入口；解析 flags；创建 SQLite/执行 legacy 自动导入；挂载 `/api/health`、`/api/ready`、`/api/admin/metrics`；WebSocket upgrade 分流 v1/v2 tunnel、Relay、P2P 路由 |
| Host 传输 | `packages/host/src/transport/`（`gateway-tunnel-v2.ts`、`host-transport.ts`、`carrier.ts`、`p2p-coordinator.ts`、`p2p-peer.ts`）、`packages/host/src/server.ts` | 握手 v2 tunnel（失败回退 legacy `GatewayTunnel`）；本地 HTTP/SSE/WS 经 `HostTransportSession` 多路复用；`HostP2PCoordinator` 消费 Gateway 的 `p2p.session/signal/state` 事件，驱动可插拔 `HostPeerFactory` 并上报 `/api/host/p2p/report`，失败时上报 fallback |
| 桌面端隐藏 WebRTC Peer | `apps/desktop/src/embedded-host.ts`、`p2p-peer-factory.ts`、`p2p-rpc.ts`、`webrtc-peer-main.ts`、`webrtc-peer-preload.ts`、`embedded-client.ts` | embedded host（utilityProcess）通过 RPC 调主进程；主进程按需创建隐藏 `BrowserWindow`（最小 preload、加载本地页）跑 Chromium 原生 WebRTC；仅 `HL_HOST_P2P_ENABLED` / `HL_HOST_P2P` 为真时 utilityProcess 注入真实 peer factory |
| 客户端 Transport | `packages/client-next/src/core/transport-bootstrap.ts`、`core/transport/*`；`packages/client/src/core/transport-bridge.ts` | 按 localStorage/全局变量/query 安装 TransportManager；优先 P2P（若开启）再 Relay；`api`/SSE helpers 通过 bridge 走 eligible 路径；WS 走 `openHostWebSocket`；失败回退原生 fetch/WS |
| P2P 运维工件 | `scripts/coturn/`、`scripts/migrate-gateway-storage.mjs` | coturn 配置模板/部署/基准清单；JSON→SQLite 迁移/演练脚本 |

### 1.3 通道类型与流式语义

Transport v2 把逻辑通道分成 6 类，同一连接内多路复用（`channelId` 0 为控制通道）：

| class | 优先级（代码） | 典型用途 | 语义/流控要点 |
|---|---|---|---|
| `control` | `control`（最高，rank 0） | HELLO/WELCOME、PING/PONG、OPEN/OPEN_ACK、CREDIT、路径/撤销通知 | 小帧优先调度；不排在业务数据之后 |
| `agent` | `control`（rank 0） | 工具执行事件、审批请求、进度 | 有序可靠事件流；小事件优先于交互/流数据 |
| `ws` | `interactive`（rank 1） | 终端 `/api/shell/ws`、远程桌面 `/api/computer/live/ws`、语音 `/api/voice/call/ws` | 每流有序可靠，保留文本/二进制与关闭码；独立背压 |
| `sse` | `stream`（rank 2） | `/api/events` 等 SSE、LLM token 流 | 单流严格有序；增量立即 flush；支持 `Last-Event-ID` 续传 |
| `http` | `stream`（rank 2） | `/api/*` 普通 REST | 每流有序可靠；请求/响应可取消；多流间不要求跨流有序 |
| `bulk` | `bulk`（最低，rank 3） | 大文件/附件 | 可靠传输；优先级最低，避免饿死交互流量 |

流控与生命周期（`packages/transport` 实现常量）：单通道初始窗口 1 MiB、最大窗口 8 MiB、单通道队列上限 8 MiB、DATA 单帧默认 ≤ 16 KiB、最大帧 payload 64 KiB、默认最多 256 个非控制通道；`OPEN → OPEN_ACK → DATA* → CLOSE`，任一端可用 `CANCEL`/`RESET` 取消并向上游传播（Host 侧销毁本地请求/WS；客户端中止 `AbortController`/流读取）；迟到 DATA 丢弃计数；PING/PONG 维持连接。Relay 与 P2P 共用同一套帧格式与通道语义，切换承载只替换 carrier。

当前 P2P carrier 只建立**一条**有序可靠的 `hl-transport` RTCDataChannel（所有 class 在 `TransportMux` 内多路复用）；单帧 ≤ 16 KiB 以兼容 Safari/WebKit。设计文档中的多 DataChannel 分组仍是后续优化。

---

## 2. Feature Flags 与环境变量

> 重要命名差异：设计文档（`P2P_AND_CHANNELS.md`）和 `scripts/coturn/README.md` 中出现的 `HL_GATEWAY_TRANSPORT_V2_ENABLED` **不是代码读取的变量名**，实际变量是 **`HL_GATEWAY_TRANSPORT_V2`**。同理，设计稿里的 `HL_GATEWAY_TRANSPORT_SIGNING_KEY_FILE`、`HL_HOST_PEER_IMPL` 目前未实现（见 §7）。

### 2.0 页面总开关（推荐，优先于两个布尔开关）

- 接口：`GET /api/admin/transport` 查看状态，`PUT /api/admin/transport` body `{ "enabled": true|false }`（仅管理员，写审计 `admin.transport_update`）
- 页面：2025 控制台概览「传输与连接」与运维「传输与 P2P」卡片右上角开关；一个开关同时设置 `transport.v2` 与 `p2p.enabled`，保存后立即生效，无需重启 Gateway
- 持久化：`<dataDir>/gateway-transport-settings.json`（仅 `enabled` 布尔与更新时间；重启后继续生效；存在时覆盖 `HL_GATEWAY_TRANSPORT_V2` / `HL_GATEWAY_P2P_ENABLED`）
- STUN/TURN/超时/仅 TURN/会话 TTL 等高级参数仍由下面环境变量配置；未配置 TURN 时仍可用默认 STUN 尝试直连，失败回退 Relay

### 2.1 Gateway 环境变量

布尔值接受 `true/1/yes/on` 与 `false/0/no/off`（不区分大小写）；`config.ts` 对非法值启动直接抛 `GatewayConfigError`。

| 变量 | 默认值 | 作用与说明 |
|---|---|---|
| `HL_GATEWAY_STORAGE` | `json` | 存储模式：`json` \| `sqlite`。`sqlite` 使用 `<dataDir>/gateway.sqlite`（可被代码选项 `sqlitePath` 覆盖），启动时执行迁移并做 legacy JSON 自动导入。默认仍为 JSON |
| `HL_GATEWAY_TRANSPORT_V2` | `false`（关闭） | Transport v2 总开关。开启后允许 Host 以 `/api/host/tunnel?transport=v2` 或子协议 `hl-transport-v2` 建立二进制多路复用隧道，并允许客户端以 `/api/transport/relay?transport=v2` 连接；关闭时这些 upgrade 返回 503，Host 回退 legacy v1 |
| `HL_GATEWAY_P2P_ENABLED` | `false`（关闭） | P2P 总开关。开启时加载/生成 Ed25519 ticket 密钥、创建 `P2PSignalingService`、开放 `/api/transport/p2p/*` 与 `/api/host/p2p/*`；关闭时 P2P 路由返回禁用错误，客户端只走 Relay |
| `HL_GATEWAY_STUN_URLS` | `stun:stun.l.google.com:19302` | 逗号分隔 `stun:`/`stuns:` URL；随 ICE 配置下发（`P2P_TURN_ONLY=1` 时不下发 STUN）。上线建议显式改成自建/可信 STUN |
| `HL_GATEWAY_TURN_URLS` | 空 | 逗号分隔 `turn:`/`turns:` URL，例如 `turn:turn.example.com:3478?transport=udp,turn:turn.example.com:3478?transport=tcp,turns:turn.example.com:5349?transport=tcp` |
| `HL_GATEWAY_TURN_SECRET` | 未设置 | 与 coturn `static-auth-secret` **完全相同**的共享密钥；设置后才会签发 TURN REST 短时凭据（`username=<expiryUnix>:<userId>`，`credential=base64(HMAC-SHA1(secret, username))`），建议 ≥ 32 字节随机。绝不下发客户端 |
| `HL_GATEWAY_P2P_CONNECT_TIMEOUT_MS` | 经 `hl-gateway.mjs`/`pnpm gateway` 启动时 **15000**（config.ts，范围 1–600000）；直接调用 `startGateway` 且未传 config 时 4000 | P2P 建链超时配置，会传给信令/路由上下文。设计目标与客户端默认均为 4000 ms，建议显式设置 `HL_GATEWAY_P2P_CONNECT_TIMEOUT_MS=4000` 保持一致 |
| `HL_GATEWAY_P2P_TICKET_KEY` | 未设置 → `<dataDir>/gateway-transport-ticket-key.pem` | Ed25519 ticket 私钥：可直接放 PEM 文本，或放 PEM 文件路径；仅在 `HL_GATEWAY_P2P_ENABLED=1` 时加载。未设置时优先读数据目录文件，不存在则自动生成（0600）。格式非法启动失败（`P2P_KEY_INVALID`）。详见 §5.3 |
| `HL_GATEWAY_P2P_SESSION_TTL_MS` | `60000` | P2P 信令会话 TTL（毫秒）；过期由 sweep 清理 |
| `HL_GATEWAY_P2P_TICKET_TTL_SECONDS` | `60` | 单次 P2P ticket 有效期（秒）；Host 侧允许少量时钟偏差，一次性使用 |
| `HL_GATEWAY_TURN_TTL_SECONDS` | `600` | TURN REST 临时凭据有效期（秒，服务启动时限制在 1–86400；建议 300–900） |
| `HL_GATEWAY_P2P_TURN_ONLY` | `false` | `1` 时 ICE 配置 `iceTransportPolicy: "relay"` 且不下发 STUN（合规场景禁止直连，仍走 TURN 旁路，不经 Gateway） |
| `HL_GATEWAY_TRANSPORT_MAX_CHANNELS_PER_CLIENT` | `64` | Relay v2 每客户端连接最大通道数 |
| `HL_GATEWAY_TRANSPORT_MAX_CHANNELS_PER_HOST` | `256` | Relay v2 每个 Host v2 连接最大通道数 |
| `HL_GATEWAY_TRANSPORT_MAX_CLIENTS_PER_HOST` | `64` | 每个 Host 同时允许的 Relay v2 客户端连接数 |
| `HL_GATEWAY_TRANSPORT_MAX_CLIENTS_PER_USER` | `32` | 每用户同时允许的 Relay v2 客户端连接数 |
| `HL_GATEWAY_DAILY_TRAFFIC_LIMIT_MB` | `10000` | 2026 入口每日中转流量上限（MB）。Relay v1/v2 转发字节计入；P2P 直连/TURN 字节不经过 Gateway，不计入；超限入口 API/WS upgrade 返回 429 |
| `HL_GATEWAY_USER_DAILY_TRAFFIC_LIMIT_MB` | `0` | 单用户每日中转流量上限（`0` 不单独限制） |
| `HL_GATEWAY_MAX_PENDING_PER_HOST` | `128` | legacy 隧道每 Host 并发 HTTP 请求上限（v2 下对应流/队列上限约束） |
| `HL_GATEWAY_MAX_PENDING_PER_USER` | `64` | 每用户并发 pending 请求上限 |
| `HL_GATEWAY_MAX_PENDING_WS_PER_HOST` | `64` | 每 Host pending WebSocket 升级上限 |
| `HL_GATEWAY_MAX_PENDING_WS_PER_USER` | `32` | 每用户 pending WebSocket 升级上限 |
| `HL_GATEWAY_MAX_RESPONSE_BUFFER_BYTES` | `8388608`（8 MiB） | legacy 隧道响应缓冲上限 |
| `HL_GATEWAY_MAX_WS_QUEUE_BYTES` | `8388608`（8 MiB） | 隧道 WS 建连前/发送队列字节上限 |
| `HL_GATEWAY_MAX_UPLOAD_BYTES` | `67108864`（64 MiB） | 单 HTTP 请求体上限（入口转发的请求体约束） |
| `HL_GATEWAY_DATA` | `~/.hl/gateway` | 数据目录（JSON 状态、SQLite 文件、备份、ticket 密钥、VAPID 密钥） |
| `HL_GATEWAY_BACKUP_INTERVAL_HOURS` / `HL_GATEWAY_BACKUP_KEEP` | `24` / `7` | 自动 JSON 快照间隔/保留份数（注意：仅复制 `*.json`，不包含 SQLite，见 §3.6） |
| `HL_GATEWAY_PUBLIC_URL` / `HL_GATEWAY_ENTRY_PORT` / `HL_GATEWAY_ENTRY_HOST` / `HL_GATEWAY_ENTRY_PUBLIC_URL` | 见 [GATEWAY.md](../GATEWAY.md) | 双端口部署与入口地址（2025 后台 / 2026 用户入口） |

**coturn 侧密钥**：coturn 配置 `static-auth-secret=<强随机>`（`/etc/turnserver.conf`，权限 `root:turnserver 640`），必须与 Gateway 的 `HL_GATEWAY_TURN_SECRET` 相同；二者只存在服务端，不写入前端/日志/仓库。

### 2.2 Host 环境变量与选项

| 配置 | 默认值 | 作用与说明 |
|---|---|---|
| `HL_HOST_TRANSPORT_V2` | 关闭 | Host 侧 v2 开关。真值：`1`、`2`、`true`、`yes`、`on`、`v2`（不区分大小写）。开启后 Host 优先连接 `GatewayTunnelV2`（`/api/host/tunnel?transport=v2`）；若 Gateway 返回 404/426/501、关闭码 4004/4404、关闭原因包含 unsupported/v2，或在 `transportV2FallbackMs`（默认 2500 ms）内未完成握手，则自动回退 legacy `GatewayTunnel`（v1），日志事件 `gateway.tunnel.v2.fallback`。心跳上报 `transport: { versions: [1,2], p2p }` 与 `channels` |
| `HL_HOST_P2P_ENABLED` 或 `HL_HOST_P2P` | 关闭 | 任一为真（`1/true/yes/on`）开启 Host P2P。Host 启动 `HostP2PCoordinator` 并在心跳中上报 `transport.p2p=true`。**仍需存在 `p2pPeerFactory`**：当前只有桌面端 embedded host 在开关为真时注入 Electron 隐藏 WebRTC peer factory；`pnpm web`/无界面 Host 没有该 factory，因此即使设置该变量也不会启用 P2P，只保持 Relay |
| `gateway.transportVersion: 2`（代码选项） | `1` | Host 程序化配置等价于开启 `HL_HOST_TRANSPORT_V2=1`（`startWebServer({ gateway: { transportVersion: 2 } })` / 桌面端 gateway 配置透传）；环境变量 `HL_HOST_TRANSPORT_V2` 也可用 |
| `HL_HOST_PEER_IMPL` | —（未实现） | 设计稿提及的 peer 实现选择变量在当前代码中**未被读取**；桌面端固定走 Electron 隐藏 renderer（`p2p-peer-factory.ts` → `webrtc-peer-main.ts`） |
| `transportV2FallbackMs`（代码选项，`gateway.transportV2FallbackMs`） | `2500` | v2 握手等待窗口，超时回退 legacy v1 隧道 |

> 桌面端 `apps/desktop/src/main.ts` 始终把隐藏 WebRTC peer 页的 preload/page 路径传给 embedded client；`embedded-host.ts` 与 `packages/host/src/server.ts` 各自检查 `HL_HOST_P2P_ENABLED`/`HL_HOST_P2P`，两者都为真才真正创建 `HostP2PCoordinator`。隐藏窗口在首个 `p2p.peerCreate` 请求时惰性创建，随 Host 关闭销毁。

### 2.3 客户端开关（浏览器/PWA/桌面内嵌 Web UI）

客户端在 `packages/client-next/src/core/transport-bootstrap.ts` 中读取（App 加载 `/api/meta` 后调用 `initClientTransport(meta)`，每个页面生命周期只初始化一次）：

| 开关 | 默认 | 作用 |
|---|---|---|
| `localStorage["hl.transport.v2"] = "1"` | 关闭 | 安装客户端 Transport bridge（Relay v2），对 eligible 的 Host `/api/*` 路径走 `/api/transport/relay?transport=v2`；需要 Gateway 开启 `HL_GATEWAY_TRANSPORT_V2` 且 Host 以 v2 隧道在线 |
| `localStorage["hl.transport.p2p"] = "1"` | 关闭 | 在 v2 已开启的前提下，把 P2P adapter 放到 TransportManager 优先级最高（`["p2p","relay"]`），需要 `/api/meta` 返回 `host.id`；P2P 建链失败/超时自动回退 Relay。**只有 localStorage 开关，没有 query 参数** |
| `localStorage["hl.transport.debug"] = "1"` | 关闭 | 在 console 输出 `[transport]` 调试日志（状态切换、连接失败、初始化参数）；无 UI 面板。也暴露 `window.__hlTransportManager` 供排障 |
| `window.__HL_TRANSPORT_V2__ === true` | — | 等价开启 v2（用于注入/自动化/临时排障） |
| URL `?transport=v2` | — | 等价开启 v2，仅对当前页面加载生效（不持久化）；代码只识别 `transport=v2`，不识别 `v1` 强制值 |
| `meta.gatewayMode === false`（本地设备模式） | — | 忽略以上全部开关，不安装 transport bridge，保持原生 fetch/WS |

客户端行为要点：

- 只有 eligible 路径经 v2：以 `/api/` 开头且不在排除列表（排除前缀：`/api/auth`、`/api/bootstrap`、`/api/me`、`/api/friends`、`/api/friend-*`、`/api/dm`、`/api/users/search`、`/api/hosts`、`/api/host-invites`、`/api/admin`、`/api/push`、`/api/transport`、`/api/events`、`/gateway-api`）。其他路径一律原生 fetch/SSE/WS。
- `openHostWebSocket` 对 eligible 的同源 WS 先尝试经 transport 打开；失败时每个 socket 回退一次原生 `WebSocket`（即 Gateway 入口的 legacy 路径）。
- `hostFetch` 在 transport 不可用/未连接/不支持时回退原生 `fetch`；仅 GET/HEAD 或明确 `not-connected/no-adapter/unsupported` 错误时回退，非幂等 POST 不会静默重放。
- 回退语义：P2P 失败回退到 Relay 版本（Gateway/Host 都支持 v2 时为 Relay v2，否则原生/Relay v1）；客户端开关关闭时完全保持原有原生行为。

### 2.4 默认值速查

- **P2P 默认全关**：Gateway `HL_GATEWAY_P2P_ENABLED=0`、Host `HL_HOST_P2P_ENABLED`/`HL_HOST_P2P` 未设、客户端 `hl.transport.p2p` 未设。任一层未开启都只走 Relay。
- **Relay v2 默认关**：Gateway `HL_GATEWAY_TRANSPORT_V2=0`、Host `HL_HOST_TRANSPORT_V2` 未设、客户端 `hl.transport.v2` 未设。默认全链路为 legacy tunnel v1。
- **P2P 回退**：Gateway 禁用返回 `P2P_DISABLED`，Host 不支持则心跳 `p2p=false`，客户端超时/失败/被拒都会回退当前 Relay（v2 或 v1）；Relay 也不可用时返回 `HOST_OFFLINE` / `NEED_COMPUTER_LOGIN`。
- **SQLite 默认关**：`HL_GATEWAY_STORAGE` 未设或 `json` 时行为与之前完全一致。

---

## 3. 存储迁移 Runbook：JSON → SQLite

### 3.1 迁移脚本与命令

脚本：`scripts/migrate-gateway-storage.mjs`（只读 JSON 源文件，绝不修改 JSON；stdout 输出 JSON 报告，stderr 输出备份/错误信息；有 `errors` 时退出码 1）。仓库未提供 npm script，直接通过 Node + workspace TS loader 运行：

```bash
# 查看帮助
node --import ./scripts/workspace-ts-loader.mjs scripts/migrate-gateway-storage.mjs --help

# 演练（事务内导入后回滚；DB 文件不存在时用 :memory:；不写任何文件，--backup 会被忽略并提示）
node --import ./scripts/workspace-ts-loader.mjs scripts/migrate-gateway-storage.mjs \
  --data-dir /var/lib/hl-gateway --dry-run

# 正式迁移并先备份 JSON（及已存在的 SQLite 含 -wal/-shm）到 <dataDir>/backups/pre-sqlite-<timestamp>/
node --import ./scripts/workspace-ts-loader.mjs scripts/migrate-gateway-storage.mjs \
  --data-dir /var/lib/hl-gateway --backup
```

参数：

- `--data-dir <dir>`：Gateway 数据目录，默认 `HL_GATEWAY_DATA` 或 `~/.hl/gateway`。
- `--db <path>`：SQLite 文件路径，默认 `<dataDir>/gateway.sqlite`。
- `--dry-run`：在事务中完整演练并回滚，不创建数据库文件、不写 schema/数据（若目标 DB 已存在则打开它但回滚事务）。
- `--backup`：迁移前把 dataDir 顶层所有 `*.json` 以及已存在的 SQLite 库（连同 `-wal`/`-shm`）复制到 `<dataDir>/backups/pre-sqlite-<ISO时间戳>/`（0700），不删除原文。
- `--help` / `-h`。

脚本特性：单事务、参数化 SQL、`INSERT OR IGNORE`（可重复执行不产生重复行）；损坏或缺失 JSON 不会清空已有数据——损坏文件记入 `report.errors` 并跳过该文件；不记录密码哈希/token/host secret 到日志。

### 3.2 推荐操作步骤

1. **备份现有数据**：先停写或直接使用脚本 `--backup`；建议额外把整个 `<dataDir>`（JSON、`gateway-transport-ticket-key.pem`、VAPID、备份目录）打包一份到机器外。
2. **演练**：运行 `--dry-run`，检查 stdout 报告中的 `counts`、`skipped`、`errors`；`errors` 非空先修复 JSON/权限再做正式迁移。
3. **停止 Gateway**：`sudo systemctl stop hl-gateway`（避免迁移/切换期间 JSON 与 SQLite 双写）。
4. **正式迁移**：运行不带 `--dry-run` 的命令（可带 `--backup`），确认退出码 0。
5. **切换存储**：在服务环境（`/etc/systemd/system/hl-gateway.service` 或 drop-in）设置 `HL_GATEWAY_STORAGE=sqlite`（如使用自定义 DB 路径，需在代码层面传 `sqlitePath`；环境变量仅切换模式，默认 `<dataDir>/gateway.sqlite`）。
6. **启动并验证**：
   ```bash
   sudo systemctl start hl-gateway
   curl -fsS http://127.0.0.1:2077/api/ready | jq .
   # 期望 HTTP 200，ok=true，checks.storage="ok"，checks.transport.v2 / checks.p2p 与开关一致
   ```
   同时检查启动日志是否有 `gateway.storage.legacy_*_imported` / `*_failed` 事件，以及 `GET /api/admin/metrics`（管理员会话）中的 `auditEntries`、Host/私聊等数据是否完整；做一次登录、打开私聊、Host 心跳检查。
7. **保留 JSON 与备份**：JSON 文件在 SQLite 模式下不再更新；确认稳定运行一个观察期后再归档，不要立刻删除（回滚用）。

### 3.3 迁移域与数据文件

| 域 | JSON 旧文件 | SQLite 表 | 说明 |
|---|---|---|---|
| 账号 / Session | `users.json`、`sessions.json` | `users`、`sessions` | 密码 hash/salt、角色、失败计数/锁定时间（导入器保留）；损坏 `sessions.json` 最多导致重登 |
| Host / 成员 / 邀请 / 主电脑 | `gateway-hosts.json` | `hosts`、`host_members`、`host_invites`（主电脑关系由运行时管理） | host secret 哈希保留；旧 `status`/`bots` 字段不入库（心跳重新上报） |
| 好友/社交 | `gateway-social.json` | `friend_groups`、`friends`、`friend_requests`、`blocks` 等 | 无向 friendship 写成双向行；contacts 的备注/置顶/排序等字段若基线导入器不支持会在报告 `skipped` 中标注；隐私、friendInvites 也需关注报告/skipped |
| 私聊 | `gateway-dm.json` | `dm_conversations`、`dm_messages`、`dm_reads` | 幂等键 `client_message_id` 保留；会话 prefs 等不支持字段计入 `skipped` |
| 群聊 | `gateway-rooms.json` | `rooms`、`room_members`、`room_invites`、`room_messages`、`room_turns`、`room_reads`、`room_approvals` | 基线迁移脚本的报告将 rooms 标为 `rooms_unsupported`/`roomInvites_unsupported`（不计入错误）；切换到 SQLite 启动时，如 rooms 相关表为空，运行时 `importLegacyRoomsJsonIfNeeded` 会自动导入 |
| Push | `gateway-push-vapid.json`、`gateway-push-subscriptions.json` | `push_vapid`、`push_subscriptions` | 运行时在表为空时自动导入，保留原 VAPID 密钥，重启不会重新生成导致旧订阅失效 |
| 审计 | `gateway-audit.json` | `audit_log` | 运行时在表为空时自动导入（兼容数组与 `{entries:[...]}` 格式），按 `HL_GATEWAY_AUDIT_MAX_ENTRIES` 裁剪保留最新记录 |

**Legacy 自动导入说明**：

- SQLite 模式启动时（即使没有先跑迁移脚本）会依次执行：
  1. 全量迁移 1–7（`gatewayPushAuditMigrations`：基线 1 + 账号会话 2 + Host 3 + DM 4 + Social 5 + Rooms 6 + Push/Audit 7）。
  2. 各域 `importLegacy*JsonIfNeeded`：仅在对应 JSON 文件存在且目标表为空（或用户表无记录）时导入，重复启动不会重复导入。
  3. 日志结构化事件：`gateway.storage.legacy_auth_imported`、`..._hosts_imported`、`..._social_imported`、`..._dm_imported`、`..._rooms_imported`、`..._audit_imported`、`..._push_imported`，失败为 `gateway.storage.legacy_<kind>_import_failed`（失败不会中断启动，但需排查）。
- 先跑迁移脚本再启动 SQLite：脚本创建基线表（迁移 1）并导入 auth/sessions/hosts/social/dm；启动时补跑迁移 2–7 并从 JSON 自动导入 rooms/audit/push。脚本报告中 rooms 的 skipped 属于预期，不代表数据丢失。
- 即使不先跑脚本，直接以 `HL_GATEWAY_STORAGE=sqlite` 启动也会自动导入全部域；脚本的价值是**可演练、可先备份、先看报告、先确认问题**，生产仍推荐先跑脚本。

### 3.4 Node 版本与 `node:sqlite` 警告

- 存储层使用 Node 内置 `node:sqlite`（`DatabaseSync`），要求 **Node ≥ 22**（`package.json` engines），不引入外部数据库或原生依赖。
- Node 22/23 首次使用可能打印 ExperimentalWarning（`node:sqlite is an experimental feature`）到 stderr；这是预期行为，不影响功能，systemd journald 中可见即可忽略。不要用 `--no-warnings` 掩盖其他错误。
- 默认启用 `PRAGMA journal_mode = WAL`、`foreign_keys = ON`、`busy_timeout = 5000`。

### 3.5 WAL / 备份注意事项

- SQLite 文件位于 `<dataDir>/gateway.sqlite`，运行时可能同时存在 `gateway.sqlite-wal`、`gateway.sqlite-shm`。**不要只复制主 `.db` 文件**：必须连同 `-wal`/`-shm` 一起在停服后复制，或使用 SQLite 在线备份（`SqliteDatabase.backupTo()` 使用 `VACUUM INTO`，生成一致副本）。
- 现有 `GatewayBackupManager`（启动快照、定时备份、`POST /api/admin/backup`）只复制 `<dataDir>` 顶层 `*.json` 文件，**不会备份 SQLite 数据库**。SQLite 模式下必须额外配置数据库备份（例如停服复制或定时 `sqlite3 gateway.sqlite "VACUUM INTO '/backups/gateway-$(date +%s).sqlite'"`），并验证可恢复。
- `--backup` 生成的 `backups/pre-sqlite-<timestamp>/` 会保留当时 JSON 与 SQLite 副本（含 sidecar），可作为迁移前回滚点；它保留的是迁移前状态。

### 3.6 回滚

- **优先回滚到迁移前快照**：停服 → 恢复 `backups/pre-sqlite-<timestamp>/` 中的 JSON（或整目录）→ 将 `HL_GATEWAY_STORAGE` 改回 `json`（或删除该变量）→ 启动 → 检查 `/api/ready`（`json` 模式 checks.storage 为 ok）与业务数据。
- **注意**：SQLite 模式运行期间新产生的数据只写入 SQLite，JSON 文件是迁移时的旧快照。切回 JSON 会回滚到迁移时的状态；若需保留 SQLite 期间数据，必须先停服备份 `gateway.sqlite`（含 `-wal/-shm`），或使用 `VACUUM INTO` 导出后再评估，切勿只删 `gateway.sqlite` 了事。
- 迁移期间如果启动报错或 `/api/ready` 返回 503（`checks.storage="error"`），保持 Gateway 停止，保留 `gateway.sqlite` 现场并查看启动日志/`/api/ready` 响应定位后再重试或回滚。

---

## 4. 分阶段灰度发布计划

### 阶段总览

| 阶段 | 开关/部署 | 目标 | 退出/回滚条件 |
|---|---|---|---|
| 0. 基线 | 全部默认关闭 | 确认现有 v1 Relay、JSON 存储、账号/私聊/Host 正常；记录 `/api/admin/metrics`、`/api/admin/traffic` 基线 | — |
| 1. Gateway 先行（兼容发布） | 只升级 Gateway 代码；`HL_GATEWAY_TRANSPORT_V2=0`、`HL_GATEWAY_P2P_ENABLED=0`、`HL_GATEWAY_STORAGE=json`（或按 §3 单独切 SQLite） | Gateway 新代码兼容旧 Host/旧客户端；验证 `/api/ready`、`/api/admin/metrics` 新字段存在且为默认值；`storage` 可在此阶段独立演练/迁移，不与传输开关捆绑 | 任何登录/私聊/Host 隧道回归 → 回滚 Gateway 版本 |
| 2. Transport v2 灰度 | Gateway `HL_GATEWAY_TRANSPORT_V2=1`；先小范围 Host `HL_HOST_TRANSPORT_V2=1`；再客户端 `localStorage["hl.transport.v2"]="1"` 或 `?transport=v2` | 验证 Host v2 隧道握手、客户端 Relay v2 HTTP/SSE/WS、`/api/admin/metrics` 的 `transport.relay` 计数、`/api/ready` `checks.transport.v2=true`；同时验证关闭 v2 的客户端/旧 Host 仍走 v1 正常 | 任一类请求错误率上升 > 0.5 个百分点或 P95 延迟劣化 > 20% → 关 Gateway v2 或 Host v2 / 清客户端 flag，回退 v1 |
| 3. 桌面端 P2P 内测 | 部署 coturn（staging 独立 secret）；Gateway `HL_GATEWAY_P2P_ENABLED=1` + STUN/TURN 配置；桌面端 Host 设 `HL_HOST_P2P_ENABLED=1`（或 `HL_HOST_P2P=1`）+ `HL_HOST_TRANSPORT_V2=1`；仅内测用户/设备在浏览器控制台设 `localStorage["hl.transport.p2p"]="1"`（保持 `hl.transport.v2="1"`） | 验证 `POST /api/transport/p2p/sessions` 返回 ticket/iceServers、Host 上报连接、DataChannel 承载 API、失败回退 Relay v2；按平台矩阵和 benchmark 清单采集 direct/TURN/fallback、setup 时延、流式延迟、取消、内存 | P2P 回退率 > 40%、越权/撤销失效、ticket 校验异常 → 立即 `HL_GATEWAY_P2P_ENABLED=0`（或关 Host 开关/清客户端 p2p flag），Relay v2 继续可用 |
| 4. P2P 扩大/稳定 | 扩大桌面 Host 与内测用户范围；按需把桌面默认配置改为 `HL_HOST_P2P_ENABLED=1` / 客户端默认开启（需发版/配置）；无界面 Host 仍只 Relay | 监控 P2P 创建/回退、TURN 带宽账单、coturn 端口/quota；决定是否全量 | 按开关降级；保留 Relay 为默认兜底；v1 隧道至少在 v2 全量后继续并行维护 ≥ 2 个 minor 版本 |

### 4.1 阶段注意事项

- **存储切换与传输灰度解耦**：SQLite 迁移只需停服窗口，和 Transport/P2P 开关互不影响；建议先独立完成 SQLite 迁移并观察稳定，再开传输开关，便于定位问题。
- **阶段 2 必测混合组合**：
  - Host v1 × Client v2：Client 尝试 `/api/transport/relay?transport=v2`，Gateway 发现 Host 无 v2 连接会拒绝并回退；请实际验证客户端自动走原生/Relay v1。
  - Host v2 × Client 关闭 v2（以及 `/api/events` 等 excluded 路径）：确认仍能正常使用；如出现入口 `503 HOST_OFFLINE`，先关闭 Host 的 `HL_HOST_TRANSPORT_V2` 回退到 legacy v1 隧道并检查 Gateway 版本兼容性。
  - Host v2 × Client v2：确认 HTTP/SSE/WS（终端/远程桌面/语音）与取消/流式。
- **客户端开关放量方式**：无服务端强制开关；可通过运维指引让用户执行 `localStorage.setItem("hl.transport.v2","1")` / `localStorage.setItem("hl.transport.p2p","1")` 后刷新，或发布版本默认写入 localStorage（当前代码只读 localStorage/全局变量/query，不会自动开启）。收回时删除对应 key 或设为非 `"1"` 并刷新。
- **回滚开关汇总**：
  - 关闭 P2P：Gateway `HL_GATEWAY_P2P_ENABLED=0` 重启（新会话 `P2P_DISABLED`，已有客户端回退 Relay）；同时可关 Host `HL_HOST_P2P_ENABLED=0`/`HL_HOST_P2P=0` 重启。
  - 关闭 Relay v2：Gateway `HL_GATEWAY_TRANSPORT_V2=0` 重启；Host 可先 `HL_HOST_TRANSPORT_V2` 取消后重启（自动重连 legacy v1）；客户端清除 `hl.transport.v2` 刷新。Gateway 关闭 v2 时 Host 的 v2 握手失败，2.5 s 内自动回退 legacy v1（无需同时重启 Host，但灰度时建议同步配置一致）。
  - 关闭 TURN/直连策略：Gateway 取消 `HL_GATEWAY_TURN_URLS/SECRET` 或设 `HL_GATEWAY_P2P_TURN_ONLY=1`；彻底关闭见上一条。
  - 回滚存储：见 §3.6。
- **Legacy tunnel v1 兼容窗口**：v1 端点（`/api/host/tunnel`、`/api/host/events`、`/api/host/heartbeat`）与 JSON 帧保持可用；v2 只是同一 `/api/host/tunnel` 上的协商升级，未带 v2 子协议/`?transport=v2` 的旧 Host 与旧客户端继续工作。跨版本协议矩阵、SSE `Last-Event-ID` 补发、429 限流、撤销、`desktopControl`、owner-only 隔离等回归必须通过后再考虑废弃 v1（不早于 v2 全量 2 个 minor 版本）。

---

## 5. coturn 部署快速开始

完整步骤/配置/Certbot 续期/故障排查见 [scripts/coturn/README.md](../../scripts/coturn/README.md) 与 [turnserver.conf.example](../../scripts/coturn/turnserver.conf.example)。这里给运维速查：

### 5.1 最小部署

1. 准备独立主机（推荐独立公网 IP，1–2 vCPU；带宽按 TURN 中继量核算，不占 Gateway 2C2G 资源）；域名 `turn.<domain>` 指向它，用公网可信证书（Let's Encrypt；移动浏览器不信任 Gateway 自签 CA）。
2. 安装 `coturn`（Ubuntu 22.04/24.04 或 Debian 12+，≥ 4.5.2），启用 `/etc/default/coturn` 的 `TURNSERVER_ENABLED=1`。
3. 复制模板到 `/etc/turnserver.conf`（`root:turnserver 640`），替换占位符：
   - `external-ip=<公网IP>/<私网IP>`（云 NAT 必填，否则 ICE 候选是私网地址）、`relay-ip=<私网IP>`、`listening-ip=0.0.0.0`
   - `use-auth-secret` + `static-auth-secret=<openssl rand -hex 32>`（与 Gateway `HL_GATEWAY_TURN_SECRET` 完全一致）+ `lt-cred-mech`，不配置静态 `user=`
   - `realm=<稳定域名>`、`min-port=49160`、`max-port=49359`、`total-quota`/`user-quota`/`max-bps` 按需
   - `no-cli`、`no-loopback-peers`、`no-multicast-peers`、`denied-peer-ip` 私网/保留段（企业内网按需调整）
   - TLS 证书 `cert`/`pkey`、`tls-listening-port=5349`（与 Gateway/Caddy 同机时不要抢占 TCP 443；独立 IP 可改 443，防火墙同步改）
4. 防火墙与云安全组**必须同时放行**：
   - `3478/udp`（STUN/TURN UDP）、`3478/tcp`（TURN over TCP）
   - `5349/tcp`（TURN over TLS；若改 443 则放行 `443/tcp`）
   - `49160:49359/udp`（中继端口段，与 `min/max-port` 一致；最容易漏，表现为 STUN/认证成功但没有媒体数据）
   - 可选 `443/udp`（若启用 UDP 443）
5. 启动并检查：`systemctl enable --now coturn`、`systemctl status coturn`，`openssl s_client -connect turn.<domain>:5349 -servername turn.<domain>` 验证证书与日期；用 `scripts/coturn/README.md` §5 生成临时凭据或 `turnutils_stunclient`/`turnutils_uclient` 验证。

### 5.2 ICE / TURN 凭据流程

1. 客户端（已登录，cookie `hl_gw_session`）调用 `POST /api/transport/p2p/sessions` 创建会话 → 响应含 `session`、短时 `ticket`、`ticketExpiresAt`、`iceServers`、`connectTimeoutMs`、`fallback`。
2. 客户端或任意已登录请求可 `GET /api/transport/p2p/ice?sessionId=...` 获取当前 ICE 配置与短时 TURN REST 凭据（`Cache-Control: no-store`；`HL_GATEWAY_P2P_TURN_ONLY=1` 时返回 `iceTransportPolicy: "relay"` 且仅列 TURN）。
3. 凭据格式：`username = "<expiryUnix>:<userId>"`（`expiryUnix = now + HL_GATEWAY_TURN_TTL_SECONDS`，默认 600 s），`credential = base64(HMAC-SHA1(HL_GATEWAY_TURN_SECRET, username))`；coturn 用同一 `static-auth-secret` 校验。secret 只在 Gateway 与 coturn，绝不下发客户端或写日志。
4. 客户端把响应直接作为 `RTCIceServer[]` 使用；凭据临近过期或新建会话时重新拉取。未配置 TURN（仅为空或仅配 STUN）时跨对称 NAT 成功率显著下降，生产应配置 TURN。

### 5.3 Ticket 签名密钥持久化与轮换

- **密钥来源**：`HL_GATEWAY_P2P_TICKET_KEY`（PEM 文本或 PEM 文件路径）优先；未设置则使用 `<dataDir>/gateway-transport-ticket-key.pem`；文件不存在且启用 P2P 时自动生成（`0600`，`kid=k1`）。`<dataDir>` 必须在部署/升级/容器重建间持久化，且纳入备份。
- **持久化重要性**：ticket TTL 仅 60 s，密钥丢失/更换会让所有已签发未使用的 ticket 校验失败（客户端需回退 Relay 后重新签名）；虽然窗口短，仍应把密钥视为长期 secret 保管，权限 `0600`、仅 Gateway 运行用户可读，不要放入仓库/镜像层/工单。
- **轮换建议**：
  1. 当前实现只支持单个 key（`kid` 固定 `k1`，未实现多 key 重叠），因此轮换需要**停服/低峰窗口**替换密钥并重启 Gateway：`${dataDir}/gateway-transport-ticket-key.pem` 或更新 `HL_GATEWAY_P2P_TICKET_KEY`。
  2. 轮换后现有 P2P 会话/ ticket 失效，客户端失败时回退 Relay（v2/v1），后续新建会话用新密钥重新签名；观察 `/api/admin/metrics` 的 P2P fallback/connected 与 `transport_ticket_verify_failures` 类日志（如实现）/`host.p2p.*`，确认恢复。
  3. 保留旧密钥文件到确认无回滚需求；准备回滚值，确保重启后客户端能重新回到 P2P。未来若实现 `kid` 多密钥重叠，可按 ≥ 2×ticket TTL 重叠轮换（以届时实现为准）。
- **TURN secret 轮换**：需同步修改 coturn `static-auth-secret` 与 Gateway `HL_GATEWAY_TURN_SECRET` 并重启两端；旧凭据立即失效，进行中的 TURN allocation 可能中断，安排在低峰并准备回滚值。P2P 直连不受影响。

---

## 6. 验证与监控清单

### 6.1 自动化测试

在仓库根目录（Node ≥ 22）：

```bash
# 协议与 Relay/客户端/Host 传输单测
node --import ./scripts/workspace-ts-loader.mjs --test \
  tests/unit/transport-protocol.test.ts \
  tests/unit/host-transport.test.ts \
  tests/unit/client-host-transport.test.ts \
  tests/unit/gateway-transport-relay.test.ts \
  tests/unit/gateway-transport-routes.test.ts

# P2P 信令/协调器单测
node --import ./scripts/workspace-ts-loader.mjs --test \
  tests/unit/gateway-p2p-signaling.test.ts \
  tests/unit/host-p2p-coordinator.test.ts

# 端到端：Gateway Relay v2 与 Host P2P（内存 LoopbackPeerFactory）
node --import ./scripts/workspace-ts-loader.mjs --test \
  tests/e2e/gateway-transport-v2.test.ts \
  tests/e2e/gateway-host-p2p.test.ts

# 存储/SQLite/迁移脚本
node --import ./scripts/workspace-ts-loader.mjs --test \
  tests/unit/gateway-storage.test.ts \
  tests/unit/gateway-storage-import.test.ts \
  tests/unit/gateway-sqlite-storage.test.ts \
  tests/unit/gateway-sqlite-accounts.test.ts \
  tests/unit/gateway-sqlite-hosts.test.ts \
  tests/unit/gateway-sqlite-social.test.ts \
  tests/unit/gateway-sqlite-dm.test.ts \
  tests/unit/gateway-sqlite-rooms.test.ts \
  tests/unit/gateway-sqlite-push-audit.test.ts
node --import ./scripts/workspace-ts-loader.mjs --test \
  tests/e2e/gateway-sqlite-accounts.test.ts \
  tests/e2e/gateway-sqlite-hosts.test.ts \
  tests/e2e/gateway-sqlite-social.test.ts \
  tests/e2e/gateway-sqlite-dm.test.ts

# 全量/前端/静态检查与冒烟
pnpm check
pnpm test
pnpm test:next
pnpm check:next
pnpm arch:check
pnpm web:build && pnpm web:smoke
pnpm web:build && pnpm ios:smoke
pnpm desktop:smoke   # 视本机 Electron 环境需要
```

> `pnpm test` 使用 `scripts/run-tests.mjs` 运行 `tests/**/*.test.ts`（默认并发 2，可用 `HL_TEST_CONCURRENCY` 或 `pnpm test:serial` 调整）。迁移脚本本身的 CLI 行为（`--dry-run` 不写文件、`--backup` 生成 `pre-sqlite-*`）由 `tests/unit/gateway-storage-import.test.ts` 覆盖。

基准与真机验收按 [scripts/coturn/benchmark-checklist.md](../../scripts/coturn/benchmark-checklist.md) 执行（Relay v2 vs P2P 直连 vs 强制 TURN；每个路径 ≥ 5 次 P50/P95，成功率 ≥ 20 次；记录 Gateway `/api/admin/metrics`、Host 日志、coturn journal、客户端 `?debug=1`/`hl.transport.debug` 摘要）。

### 6.2 健康检查与指标端点

| 端点 | 鉴权 | 关键字段/用途 |
|---|---|---|
| `GET /api/health` | 无 | 存活探针：`ok`、`version`、`service`、`needsBootstrap`（不检查存储/传输状态） |
| `GET /api/ready` | 无 | 就绪探针：就绪返回 200，未初始化/关闭中/SQLite `healthCheck` 失败返回 503；响应 `{ok, version, uptimeMs, checks:{storage:"ok"|"error", transport:{v2:boolean}, p2p:boolean}}`。SQLite 模式用于确认 `storage=ok` 与开关是否生效 |
| `GET /api/admin/metrics` | 管理员 cookie | 运行指标：`memory`、`hosts{total,online}`、`connections{userSse,userSseByUser,hostSse}`、`tunnel`（v1 统计）、`transport:{v2, p2p:{enabled, config:{stunServerCount,turnServerCount,turnConfigured,turnOnly,connectTimeoutMs}, signaling: {created,connected,failed,fallback,closed,revoked,expired,active,signalsAccepted,signalBytes} \| null}, relay:{connectedHosts,hostConnections,clientConnections,activeChannels,pendingChannels,totalChannels,rejectedChannels,bytesIn,bytesOut,bytesClientToHost,bytesHostToClient,closes,resets,cancels,errors,hosts:{[hostId]:{bridges,localSessions,activeChannels,pendingChannels,bytesIn,bytesOut}}}}`、`auditEntries`、`backups`；2025 控制台概览/运维页已接入该响应展示传输状态 |
| `GET /api/admin/traffic` | 管理员 cookie | 当日入口中转流量（入/出/总字节、日上限、单用户上限状态），用于 Relay 限额监控 |
| `GET /api/admin/backups`、`POST /api/admin/backup` | 管理员 cookie | JSON 快照列表/手动触发（再次提醒：不含 SQLite 文件） |
| `GET /api/admin/audit` | 管理员 cookie | 审计日志（含 `action`、`actorUserId`、`targetId` 过滤） |

说明：当前没有 Prometheus 文本格式的 `/metrics` 端点；可观测数据是上述 JSON 字段 + 结构化日志（`gateway.access`、`gateway.storage.legacy_*`、`host.p2p.*`、`host.p2p.fallback`、`gateway.tunnel.v2.fallback`、`gateway.transport.host.*` 等）。设计文档中的 `gateway_p2p_*`/`gateway_relay_*` 是规划中的指标名，落地时需以实际 JSON 字段为准（如需接入 Prometheus 需另做导出器）。

指标判读：

- **P2P 直连/回退率**：`transport.p2p.signaling` 的 `created`、`connected`、`fallback`、`failed`、`expired`；回退率 ≈ `fallback / max(1, created)`，连接成功率 ≈ `connected / max(1, created)`。当前 snapshot 不区分 direct 与 TURN relayed；直连/TURN 候选对与 `iceGatherMs/connectMs/dataChannelOpenMs` 在 Host `/api/host/p2p/report` 与 Host 日志 `host.p2p.*`、coturn 日志/活跃 allocation 中核对。用户要求强制 TURN 时设置 `HL_GATEWAY_P2P_TURN_ONLY=1` 或用 benchmark 的 force TURN 场景验证。
- **Relay 流量**：`transport.relay.bytesIn/bytesOut`（v2 Relay 转发字节，按 Host 细分）与 `tunnel`/`/api/admin/traffic`（v1 + 入口总量）对比；确认 Relay v2 字节计入日限额，P2P/TURN 不进入 Gateway 限额。
- **P2P 撤销与安全**：密码重置/退出登录/移除成员后 `signaling.revoked` 增加、活跃会话归零；日志中不得出现 ticket、TURN credential、SDP 全文或消息正文。
- **告警建议**：P2P 创建失败率 > 10%（5 分钟）；回退率 > 40%；`/api/ready` 503；Relay 流量接近日限额；coturn allocation 达到端口数 80%；TLS 证书剩余 < 14 天；`gateway.storage.legacy_*_import_failed` / SQLite 错误日志出现。

### 6.3 手工验证矩阵（必测）

自动化只能覆盖 Chromium/Node 与假 Peer；以下必须真机手工验收（详见 benchmark-checklist）：

| 平台/形态 | 重点检查 |
|---|---|
| iOS 16.4+ Safari 标签页 | HTTPS 自签 CA 信任、首次本地网络权限弹窗（允许/拒绝都要能走 srflx/TURN 或回退 Relay）、切后台 30 s/5 min/30 min 回前台重连与事件按 `Last-Event-ID`/seq 补齐、SSE token 流与取消、P2P↔Relay 切换、`?debug=1` 摘要 |
| iOS 16.4+ 主屏幕 PWA（standalone） | 与 Safari 独立登录态、安装后 Web Push、锁屏/切后台恢复、低电量模式定时器降频、内存/发热、30 min 长连稳定性 |
| Android Chrome（标签页 + 安装版 PWA） | Wi‑Fi ↔ 蜂窝切换、切后台/省电模式、JDK/Doze 下 SSE/DataChannel 恢复、DataChannel 16 KiB 分片、CGNAT/仅 IPv6 场景需 TURN 可用、低端机内存 |
| Windows 10/11 桌面端（Host 与远端客户端） | Host 防火墙提示/拒绝后仍可 Relay、休眠唤醒/切网重连、隐藏 WebRTC 窗口内存（单会话额外 ≤ 120 MB 目标）、客户端自签 Gateway CA + 公网 TURN 证书、多窗口/多会话、P2P 直连与 TURN 强制、退出/撤销 1 s 内关闭 |
| macOS 13+ 桌面端 | 本地网络隐私弹窗（拒绝后 srflx/TURN/Relay）、公证/签名、后台节流、休眠唤醒、Intel/Apple Silicon 如有条件 |
| 网络场景 | N1 同 LAN 直连、N2 家庭 NAT（打洞或 TURN）、N3 强制 TURN（`HL_GATEWAY_P2P_TURN_ONLY=1` 或 force TURN）、N4 仅 TCP/TLS 443（`turns:`）、N5 弱网（150 ms RTT/1% 丢包/5 Mbps）、N6 关闭 P2P（Relay v2 兜底）、N7 路径中断（切网/飞行模式/Host 休眠） |

### 6.4 流式/取消/回退专项检查

- **流式 token**：LLM 回复通过 SSE 增量到达，首 token 延迟相对于 Relay v1 不劣化，token 间隔 P95 ≤ 250 ms（正常网络）；P2P 路径不慢于 Relay v2 的 1.2 倍；SSE 重连带 `Last-Event-ID`/`lastSeq+epoch` 补发，不丢失/不重复。
- **取消**：客户端中止/关闭页面 → Host 侧上游 HTTP/模型/工具在 ≤ 500 ms（P95）内停止；通道 RESET/CANCEL 后迟到帧被忽略不报错；终端/远程桌面 WS 关闭码正确传播。
- **并发公平性**：大文件/`bulk` 占满链路时，`control`/`agent`/`sse` 事件排队延迟 P95 ≤ 100 ms；终端回显不被阻塞；队列不超过硬上限、内存不持续增长。
- **回退**：关闭 P2P 开关、拒绝本地网络权限、屏蔽 UDP 3478 与 relay 端口、ticket 过期/被撤销、Host 关闭 P2P 等场景下，判定失败后 P95 ≤ 1 s 切到 Relay，业务 API/SSE/WS 功能完整、无重复执行非幂等请求；客户端关闭 v2 时应走原生路径且可用。
- **撤销**：登出、改密/管理员重置密码、移除成员、更换 `desktopControlUserId`、轮换 hostSecret、删除 Host 后，在线 Host 的 P2P DataChannel ≤ 1 s 关闭；被撤销客户端无法重新认证；审计/日志无敏感信息。
- **后台挂起**：移动端切后台/锁屏后不假设 P2P/SSE 保活；回前台检查连接、断开则关闭旧连接并重新建链或回退 Relay，事件补发无丢失/重复；后台通知依赖 Web Push（仅 iOS standalone PWA 16.4+ / Android 安装版 PWA）。

---

## 7. 已知限制与兼容性说明

- **全部新能力默认关闭**：`HL_GATEWAY_STORAGE=json`、Gateway/Host 的 v2 与 P2P 开关默认关闭，客户端需显式设置 localStorage/全局变量/query。未显式开启时行为与旧版一致（legacy v1 隧道 + JSON 存储）。
- **Legacy 路径仍为原生**：`/api/events`、账号/好友/私聊/管理/Push/`/gateway-api` 等控制面前缀（完整排除列表见 §2.3）永不经客户端 v2/P2P transport，继续走同源原生 fetch/SSE/WS 到 Gateway；跨域绝对 URL、非 `/api/` 资源（图片/附件 URL 等）也保持原生。WS 打开失败时每个连接只回退一次原生 WS。
- **无界面 Host 不支持 P2P**：`pnpm web`/服务器 Host 没有 WebRTC peer factory（`p2pPeerFactory`），即使设置 `HL_HOST_P2P_ENABLED=1` 也不会创建 `HostP2PCoordinator`，心跳上报 `transport.p2p=false`，Gateway 不会签发 P2P 会话，自动使用 Relay。当前 P2P Host 仅支持 Electron 桌面端（隐藏 renderer 窗口方案）；`HL_HOST_PEER_IMPL` / node-datachannel / werift 尚未实现。
- **桌面隐藏 WebRTC 窗口**：仅在启用 P2P 且收到首个 peer 请求时创建（`show:false`、沙箱 preload、本地页）；会额外占用一个 renderer 的内存/CPU，关闭 Host 时销毁；若窗口崩溃/启动失败，Host 应上报 fallback 并继续用 Relay。
- **移动端后台/backdrop**：iOS Safari/PWA、Android Chrome 切后台或锁屏会挂起页面定时器、SSE、WebRTC（backdrop/后台音频/低电量模式更明显）；不保证后台保持 P2P 或 SSE，回前台需按可见性事件重连/回退并依赖事件序号补发；后台通知仅通过 Web Push（iOS 仅 standalone PWA 支持）。
- **P2P 当前实现范围**：单条可靠有序 `hl-transport` DataChannel（非设计稿中的多 DataChannel 分级）；信令客户端用短轮询（250 ms 起、1.5× 退避、上限 2 s）而非长轮询；Host 经现有 Host 事件流（`/api/host/events` SSE）接收 `p2p.session/p2p.signal/p2p.session.state`，并通过 HTTP 上报 signal/report。`/api/transport/p2p/*` 在 2026 入口与主服务路由表中均有挂载，但用户实际通过 2026 入口同源访问。
- **环境变量命名/实现差异**：实际读取的是 `HL_GATEWAY_TRANSPORT_V2`（非 `HL_GATEWAY_TRANSPORT_V2_ENABLED`，后者仅出现在旧设计文档/coturn README）；`HL_GATEWAY_TRANSPORT_SIGNING_KEY_FILE` 未实现（用 `HL_GATEWAY_P2P_TICKET_KEY` 或 `<dataDir>/gateway-transport-ticket-key.pem`）；`HL_HOST_PEER_IMPL` 未实现。`HL_GATEWAY_P2P_CONNECT_TIMEOUT_MS` 经 `pnpm gateway` 启动时 config.ts 默认 15000 ms（直接源码调用默认 4000 ms），建议显式设为 4000。`HL_GATEWAY_STUN_URLS` 实际默认是 Google 公共 STUN（不是空），生产请替换。
- **Ticket 密钥轮换**：当前只支持单密钥 `kid=k1`，没有多 key 重叠窗口；轮换需低峰替换并重启，期间未用 ticket 失效，客户端自动回退 Relay 后重新签名。
- **SQLite 运维限制**：自动 JSON 备份（`GatewayBackupManager`）不包含 `gateway.sqlite`；必须单独备份并处理 `-wal/-shm`。Node `node:sqlite` 可能在 stderr 打印 experimental 警告。迁移脚本只做基线导入（auth/sessions/hosts/social/dm + rooms 报告 skipped），rooms/audit/push 由 SQLite 模式启动时的运行时自动导入补全；报告中的 `skipped`（如 contacts 备注/置顶、会话 prefs、隐私与 friendInvites 等字段）需人工确认是否符合预期。切回 JSON 会回到迁移时点，SQLite 期间新增数据需先导出/备份。
- **指标格式**：没有 Prometheus `/metrics`；`/api/admin/metrics` 为 JSON 计数器，P2P 未细分 direct vs TURN；需要用 Host 上报/日志与 coturn 统计补充。
- **文档/代码不一致风险**：另有一个并行任务在调整 Gateway 服务端代码；上线前请以实际 `/api/ready`、`/api/admin/metrics`、`HL_GATEWAY_*` 环境变量解析结果和本文命令冒烟为准，若发现文档与运行行为不一致，以代码与测试为准并更新本文。


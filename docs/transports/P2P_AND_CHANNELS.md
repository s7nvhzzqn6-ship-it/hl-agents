# 传输架构 ADR：统一多路复用通道与 WebRTC P2P（Wave 1E）

- 状态：Proposed（研究/设计稿，尚无运行时代码）
- 日期：2026-12-29
- 范围：`packages/gateway`、`packages/host`、`apps/desktop`、浏览器/PWA 客户端（2026 用户入口）之间的传输层
- 关联文档：[GATEWAY.md](../GATEWAY.md)、[PWA.md](../PWA.md)、[ARCHITECTURE.md](../ARCHITECTURE.md)、[COMPUTER.md](../COMPUTER.md)
- 部署工件：[scripts/coturn/README.md](../../scripts/coturn/README.md)、[scripts/coturn/turnserver.conf.example](../../scripts/coturn/turnserver.conf.example)、[scripts/coturn/benchmark-checklist.md](../../scripts/coturn/benchmark-checklist.md)

## 1. 背景与决策摘要

当前 `hl-agents` 的远程链路只有一种形态：**Gateway Relay（隧道 v1）**。

- Host 主动出站连接 Gateway 的 `GET /api/host/tunnel`（WebSocket，`x-host-id` + `x-host-secret` 认证，见 `packages/gateway/src/tunnel.ts` 与 `packages/host/src/gateway-tunnel.ts`）。
- 2026 用户入口（同源 HTTPS）把浏览器/桌面客户端的 HTTP、SSE、WebSocket 请求经这条隧道转给 Host 的 loopback（默认 `127.0.0.1:8787`）。
- 帧格式是 JSON 文本 + base64 数据块（每块 ≤ 256 KiB），所有字节都经过 Gateway，并计入 `HL_GATEWAY_DAILY_TRAFFIC_LIMIT_MB` / 单用户日限额。
- Gateway 是 2C2G、300GB/月的轻量控制面（见 `docs/GATEWAY.md`「部署容量约束」），当前不适合承载远程桌面视频、大文件或长时间高码率交互。

本 ADR 提出两步演进，**每一步都可独立开关、可回滚**：

1. **Transport v2（统一通道协议）**：把 HTTP / SSE / WebSocket / Agent 事件 / 文件传输统一抽象成可多路复用的 channel；二进制帧、按类优先级调度、逐流背压、显式取消。先跑在现有 Gateway Relay 路径上，替代 v1 JSON/base64 帧。
2. **WebRTC P2P 旁路**：客户端与 Host 在 Gateway 信令协调下建立 `RTCPeerConnection` + DataChannel，流量不再经过 Gateway（直连或经 coturn TURN 中继）。任何失败/超时/策略不允许时**自动回退到 Gateway Relay v2**，Relay 永远是保底路径。

核心决策：

- **保留 Relay 为默认与最终兜底**：P2P 是优化，不是可用性前提；不改变「Host 只出不进、无需端口映射」的部署模型。
- **TURN 自建 coturn（独立主机/独立公网 IP 推荐）**：Gateway 只签发短时 TURN REST 凭据与 P2P 信令，不转发媒体/数据流量；TURN 流量不计入 Gateway 日限额，但需独立核算带宽。
- **P2P 鉴权用短时 Ed25519 ticket，而不是把 `hostSecret` 交给客户端**；Host 侧按白名单 channel handler 授权，绝不提供通用任意代理。
- **iOS 16.4+（含 standalone PWA）、Android Chrome、Windows/macOS 桌面端**为基线；后台挂起后依赖前台重连与事件补发，不假设后台保持 P2P/SSE。
- 所有新能力默认关闭，通过 feature flags 分阶段放量；v1 隧道至少与 v2 并行维护两个 minor 版本。

## 2. 现状 vs 目标

### 2.1 现状（tunnel v1）

| 维度 | 当前实现 | 问题 |
|---|---|---|
| 连接 | Host 一条出站 WS `/api/host/tunnel`；客户端经 2026 入口同源访问 | 所有负载经 Gateway，受日限额与 2C2G 内存约束 |
| 帧格式 | JSON 文本，`request`/`response`/`chunk`/`ws-message` 等，数据 base64 | base64 膨胀约 33%；JSON 解析/序列化开销；无统一流控原语 |
| 多路复用 | 请求用 UUID 关联；浏览器 WS 在 Host 侧各自再开一条 WS | 无优先级/公平调度；大流会抢占控制/交互消息；每个浏览器 WS 在 Host 侧占用一条本地 WS |
| 流控 | 响应缓冲上限 `HL_GATEWAY_MAX_RESPONSE_BUFFER_BYTES`（默认 8MB）直接中止；WS 建连前队列上限 8MB | 不是端到端 window；超限直接失败而非反压；Host 发送端不感知下游积压 |
| 取消 | `cancel` 帧 / 浏览器 close 触发；Host destroy 本地请求 | 语义零散；无取消原因码、无流级 RESET 语义 |
| 流量 | 所有转发字节计入 Gateway 日限额；超限返回 429 | 远程桌面/大文件不可用；移动网络下用户成本高 |
| 安全 | Gateway cookie 校验 + Host 本地 cookie/Origin/角色校验 + `desktopControlUserId` | 没有面向 P2P 数据面的最小权限票据；撤销只能靠关闭 Relay 长连接 |
| 可观测 | `GET /api/admin/metrics`：Host 在线数、SSE/隧道连接、pending、流量、内存 | 无双路径对比、无 ICE/建链时延、无通道级背压指标 |

v1 已具备且必须保留的语义：

- Host 出站认证：`x-host-id` / `x-host-secret`，密码重置/轮换 secret 后 Gateway 关闭隧道并推送 `session-revoked`（`packages/host/src/gateway-link.ts`、`gateway-tunnel.ts` 已处理 401 与事件）。
- 入口鉴权：`hl_gw_session` cookie + 非 GET 同源 Origin 校验；Host 选择 cookie `hl_entry_host`。
- 事件补发：SSE 带 `Last-Event-ID`（Gateway 用户事件 `HL_GATEWAY_SSE_REPLAY_SIZE`；Host `/api/events` 自身按 `lastSeq/epoch` 补发），见 `docs/PWA.md`。
- 流量保护：超限 429 `TRAFFIC_LIMIT_REACHED`；入口/WS 升级同样拒绝。

### 2.2 目标（Transport v2 + 可选 P2P）

1. 客户端与 Host 共用一套 **Transport 抽象**（浏览器/PWA、Electron 桌面端、Node Host 都能实现），上层业务只面对 channel/stream，不关心底层是 Relay v2 还是 WebRTC DataChannel。
2. 同一条连接内按 channel 类隔离：控制、Agent 事件、HTTP、SSE、交互 WS、大块 bulk 各自独立流控/优先级；LLM token、工具进度、终端、远程桌面、文件传输互不饿死。
3. P2P 可用时流量绕过 Gateway（直连或用 coturn 中继），直接降低 Gateway 带宽与延迟；不可用时对用户无感回退 Relay v2。
4. 安全边界清晰：短时 ticket + Host 白名单处理器 + 即时撤销；所有新端点支持审计与指标。

## 3. 统一 Transport 协议（v2）

### 3.1 抽象模型

```
Application
  agent events / REST / SSE / terminal / remote desktop / voice / file transfer
        │  logical channel（class + streamId + metadata + priority）
        ▼
TransportSession（一条逻辑连接：relay-v2 或 webrtc）
  ├─ Multiplexer：OPEN / OPEN_ACK / DATA / CREDIT / CLOSE / RESET / CANCEL / ERROR
  ├─ Scheduler：control/agent 抢占，ws > sse/http > bulk，同级轮转
  ├─ FlowController：逐通道 credit + 队列/通道数硬上限
  └─ FrameCodec：20 字节二进制头 + payload（见 packages/transport）
        │
        ▼
Carrier（可替换）
  ├─ RelayCarrier：Gateway WS `/api/host/tunnel`（子协议 `hl-transport-v2`）
  └─ WebRTCCarrier：1~4 条 RTCDataChannel（按延迟等级分组）
```

- **TransportSession**：一条已认证的对端连接，持有 sessionId、ticket 声明、路径状态（relay / p2p-direct / p2p-turn）、流表、调度器与指标。
- **Logical channel / stream**：一次独立的请求/事件流/WS 会话/文件块流，用 `streamId`（uint32，发起方分配，奇数/偶数分方向或单调递增 + 方向位）标识。
- **Channel class**（见下表）决定优先级、默认窗口、最大帧长与承载它的 HTML5 DataChannel 分组。
- Relay 与 P2P 使用**同一套帧格式**；切路径时只替换 Carrier，业务流语义不变（进行中的流需重连/重放，见 3.6）。

### 3.2 Channel 类型、优先级与流控

| class | 优先级 | 典型流量 | 语义 | 默认流窗口 | 说明 |
|---|---|---|---|---|---|
| `control` | P0（抢占） | PING/PONG、AUTH、WINDOW_UPDATE、GOAWAY、路径切换、撤销通知 | 有序可靠，小帧（≤ 1 KiB） | 不适用 | 不排队在数据之后；每次发送先于任何 P1-P4 DATA |
| `agent` | P1 | Turn/工具执行事件、审批请求、工具进度、待办/通知摘要 | 有序可靠事件流；可断点续传（复用 seq） | 256 KiB | 延迟敏感；可与 `control` 共用低延迟 DataChannel |
| `http` | P2 | `/api/*` 普通 REST 请求与响应 | 每流有序可靠；请求/响应可取消 | 256 KiB | 多路复用，不要求跨流有序 |
| `sse` | P2 | LLM token 流、`/api/events`、Agent 流式输出 | 单流严格有序可靠；增量立即 flush | 256 KiB | token 不可合并延迟；断线按 `Last-Event-ID`/seq 重放 |
| `ws` | P1/P2 | 交互式终端 `/api/shell/ws`（P1）、远程桌面 `/api/computer/live/ws`（P1）、语音 `/api/voice/call/ws`（P1，小帧优先） | 每流有序可靠，保留 binary/text 与 close code | 512 KiB | 每个 WS 是一条独立 stream，不再在 Host 侧无界新建本地 WS |
| `bulk` | P4 | 大文件上传/下载、附件、备份/导出 | 可靠，块级可乱序/可重试；带 offset + sha256 | 1 MiB | 最低权重；Relay 模式下受日限额与最大请求体约束，优先走 P2P |

调度建议（实现可调参）：

- `control` 帧绕过数据队列优先发送（预留 ≤ 1% 带宽与独立小缓冲）。
- 其余采用加权轮询（WRR）：`agent:ws(interactive):sse:http:bulk = 4:4:3:2:1`；单流每轮最多发送 `burst=32 KiB`，防止一个流独占。
- **端到端信用流控**：接收方在 `OPEN`/`OPEN_ACK` 中声明 `initialWindow`；发送方每发一帧扣减 peer credit；接收方应用层消费（写入 socket / SSE write 完成 / HTTP 响应 drain）达到窗口 50% 时回 `WINDOW_UPDATE`。发送方本地队列上限 = 单流 1 MiB、会话 8 MiB（可配置）；达到软上限暂停读取上游（Node `stream.pause` / `ReadableStream` 停止 pull / WS `socket.pause()`），达到硬上限向本端业务返回背压错误并按 class 决定取消（`bulk` 可暂停，`sse`/`ws` 发 `CANCEL reason=backpressure`）。
- 禁止无界队列：现有 v1 的 `maxPendingPerHost`、`maxPendingWsPerHost`、`maxWsQueueBytes` 语义在 v2 中映射为“流数量上限 + 会话队列字节上限”，超限返回明确的 `429`/`RESET` 而不是静默丢帧。
- 优先级与公平性验收：当 `bulk` 持续占满链路时，`control`/`agent` 事件 P95 排队延迟不得超过 100 ms（LAN/典型宽带），终端回显不被大文件传输阻塞。

### 3.3 帧格式（二进制）

以下为 **Wave 1 已落地实现**（`packages/transport`）；后续字段在保持版本兼容前提下扩展。Relay WS 的每条 binary message 携带一个完整帧，WebRTC DataChannel 每条 message 携带一个帧。所有整数大端序。

```
 0                   1                   2                   3
 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1
+---------------+--------+----------------+-----------------------------+
| version (u8)  | type   | flags (u16)    | channelId (u32)             |
+---------------+--------+----------------+-----------------------------+
| seq (u32)                     | ack (u32)                     |
+-------------------------------+-------------------------------+
| payloadLength (u32)           | payload ...                   |
+-------------------------------+-------------------------------+
```

- 固定头 20 字节（`FRAME_HEADER_SIZE=20`），`PROTOCOL_VERSION=1`；v1 旧隧道是 JSON 文本，按 WS 子协议/首字节区分。
- `type`：`HELLO=1`、`WELCOME=2`、`PING=3`、`PONG=4`、`OPEN=5`、`OPEN_ACK=6`、`DATA=7`、`CREDIT=8`、`CLOSE=9`、`RESET=10`、`CANCEL=11`、`ERROR=12`。
- `flags`：保留位，当前实现校验并保留，后续可定义 TEXT/FIN 等。
- `channelId`：控制通道固定 0；其他通道由发起方单调递增分配。
- `seq`：每通道单调递增；`ack` 预留给后续确认/补发。
- `payloadLength`：≤ 64 KiB；DATA 默认按 ≤ 16 KiB 切片（兼顾 iOS/Safari DataChannel 的 SCTP 消息大小与 Relay 转发粒度）。
- `OPEN` payload：紧凑 JSON 元数据 `{ type, metadata }`；HTTP 请求的 method/path/headers 放在 metadata 中。后续如需独立 `HEADERS` 帧需升版本或分配新类型。
- `CREDIT` payload：`{ bytes }`；`OPEN_ACK` payload：`{ initialCredit?, metadata? }`。
- `CLOSE`/`RESET`/`CANCEL`/`ERROR` payload：UTF-8 JSON 或短文本 reason。
- 控制/握手帧 payload 为 UTF-8 JSON（小且不频繁）；数据帧为不透明 bytes，文本由上层 metadata/子协议约定。

在 WebRTC 路径上，按延迟等级使用多条 DataChannel（避免 SCTP 单一有序队列的队头阻塞）：`dc-control`（control + agent + 小 ws）、`dc-stream`（sse + http）、`dc-ws`（交互 ws / 远程桌面帧）、`dc-bulk`（bulk，`ordered=false` 可选，或按 offset 重组）。每条 DataChannel 内仍用上的帧头与 `streamId` 复用；单条 DataChannel message ≤ 16 KiB 以保证 Safari 兼容。

### 3.4 取消与生命周期语义

- `OPEN`（含 metadata）→ 对端校验 handler/scope/路径 → `OPEN_ACK` → `DATA*`（`OPEN_ACK` 前发送方暂缓 DATA）→ `CLOSE`。
- 任一端取消：发 `CANCEL`，立即停止该通道的读取/写入、释放窗口、向上游传播（Node `AbortController`/`req.destroy()`/`res.destroy()`/本地 WS close；浏览器 `AbortController`/`ReadableStream.cancel()`）；错误/策略拒绝发 `RESET` 或 `ERROR`。
- 收到迟到的 `DATA`（已 CANCEL/CLOSE 的 stream）：丢弃并计数 `late_frames`，不再回错误（幂等）。
- 路径整体断开：会话进入 `recovering`；客户端在回退/重连后，对**可重放**流（SSE 由 `Last-Event-ID`/epoch+seq；HTTP 幂等 GET 可重试；agent 事件由 Host 序号补发）重建；对不可重放流（上传、WS 终端、远程桌面、非幂等 POST）明确以 `peer_reset` 失败，不静默重复执行。
- 心跳：`PING`/`PONG` 每 15 s（无业务帧时），连续 2 次无 PONG（约 30 s）判定半开，关闭会话并回退 Relay。

### 3.5 流式承载要求

| 场景 | 传输通道 | 关键要求 | 验收要点 |
|---|---|---|---|
| LLM SSE token 流 | `sse`（Relay 或 `dc-stream`） | 每个 token/delta 立即 flush，不等待缓冲填满；地址/头不重复传输；支持 `Last-Event-ID` 续传；取消能立即中止模型/工具 | 相对当前 Relay v1，首 token 延迟不增加；连续 token 间隔 P95 ≤ 250 ms（网络正常时）；取消后 Host 侧在 500 ms 内停止生成 |
| 工具执行进度 / 审批 | `agent` | 小事件高优先级；与 token 流并发时不互相阻塞；断线后按序号补发（去重） | 大文件传输同时进行时，进度事件 P95 排队 < 100 ms；重连后事件不丢不重 |
| 终端 / 远程桌面 | `ws`（P1，二进制） | 每流有序；保留 WS 二进制帧；远程桌面编码帧不跨帧合并延迟；每流独立背压；交互 RTT 优先于 bulk | 终端回显 P50 本地 LAN ≤ 80 ms（P2P）/ ≤ 150 ms（Relay）；远程桌面 15–30 fps 下控制/输入不排队 |
| 文件传输 | `bulk` | 分块（默认 64 KiB–256 KiB 可调，单帧 ≤ 16 KiB 切片）、校验（分块/整体 sha256）、可断点续传、不占满交互带宽；Relay 下受 64 MB 请求体与日限额限制 | 1 GiB 文件 P2P 直连吞吐 ≥ 链路有效带宽 80%；传输期间 `agent`/`sse` 延迟不劣化 > 2 倍；P2P 不可用时明确提示走 Relay 且受限额保护 |
| 语音（已有 `/api/voice/call/ws`） | `ws`（P1） | 小帧低延迟、双向；不因设备切后台而假设保持 | 沿用 `docs/VOICE.md` 约束；P2P 仅作为承载优化，不改变语音引擎 |

## 4. Gateway Relay 与 WebRTC P2P

### 4.1 Relay（保底路径）

- **v1（现状）**：`/api/host/tunnel` JSON 帧，客户端经 2026 入口 → Gateway `HostTunnelHub.forward/openWebSocket` → Host `GatewayTunnel` → `127.0.0.1:8787`。
- **v2**：同一端点，Host 握手时带 `Sec-WebSocket-Protocol: hl-transport-v2`（或 `?transport=2`）；协商成功后双方发送 3.3 的二进制帧。Gateway 只做流级路由/配额/优先级调度，不再 base64。v1 客户端/Host 保持原协议。
- Relay 始终要求 Host 隧道在线且心跳新鲜（现有 `tunnel.has(hostId) && hosts.isHeartbeatFresh(...)`）；断线时已有请求/WS 失败并返回 502/1011，v2 额外提供 `GOAWAY`/`RESET` 原因。
- 在 P2P 活跃期间，Gateway 仍需保留 Host 的 `/api/host/tunnel` 控制连接（用于信令、撤销、心跳）；它不承载业务数据，因此不产生大流量。

### 4.2 P2P 拓扑与路径优先级

```
Client (Safari/PWA / Desktop)                Gateway (2026 entry + signaling)                Host (desktop)
   │  cookie + hostId                               │                                         │
   ├─ POST /api/transport/p2p/sessions ────────────>│ 校验权限/在线/开关                        │
   │<─ session + ticket(Ed25519) + iceServers ──────┤                                         │
   │                                                ├─ 控制隧道 p2p-offer/candidate ──────────>│
   │  RTCPeerConnection (browser native)            │<─ p2p-answer/candidate ──────────────────┤
   │<─ long-poll /signal (candidates) ──────────────┤                                         │
   │═════════════ WebRTC DataChannel（直连或 TURN 中继，不经过 Gateway）═══════════════════════│
   │                                                │<─ POST /api/host/p2p/report ─────────────┤
```

路径优先级（默认 `auto`）：

1. **Direct P2P**：ICE 选出 `host`/`srflx`/`prflx` 候选对，UDP 直连（同 LAN 或 NAT 打洞成功）。
2. **TURN relayed P2P**：ICE 经 coturn 中继（`relay` 候选）；仍绕过 Gateway，但消耗 coturn 带宽，可配置是否启用/配额。
3. **Gateway Relay v2**：P2P 被禁用、超时、失败、iOS 权限拒绝、企业策略不允许或 ticket 校验失败时立即回退。

启动策略：控制面（session 创建、信令、待发事件）可直接走现有 Relay/HTTP，**数据通道 P2P 并行尝试**：P2P 在 `HL_GATEWAY_P2P_CONNECT_TIMEOUT_MS`（默认 4000 ms）内建立成功则把业务通道切到 DataChannel；超时/失败则继续用 Relay v2，首字节不被 P2P 尝试无限阻塞。首屏 REST/SSE 可先走 Relay，待 P2P 就绪后新建流走 P2P（已进行中的流不强制迁移）。

### 4.3 信令端点与载荷

所有 `/api/transport/*` 均挂在 Gateway **2026 入口**（与用户会话同源，cookie `hl_gw_session`；非 GET 走现有 Origin 校验）。响应统一 `Cache-Control: no-store`。

#### `POST /api/transport/p2p/sessions`

创建一次 P2P 会话并签发 ticket/ICE 配置。

请求：

```json
{
  "hostId": "alice-pc",
  "deviceId": "dev_web_7f3a...",
  "preferredTransport": "auto",
  "scopes": ["agent:read", "agent:write", "http:api", "sse:events", "ws:terminal", "bulk:rw"],
  "client": { "platform": "ios-pwa", "version": "1.4.0", "transport": "v2" }
}
```

- 鉴权：用户会话 cookie；`hostId` 必须在该用户可访问 Host 列表（owner/成员/globalAdmin）且在线；`HL_GATEWAY_P2P_ENABLED=1` 且 Host 心跳上报 `p2p.enabled=true`；否则 `503 P2P_DISABLED` / `409 HOST_OFFLINE` / `403 FORBIDDEN`。
- `scopes` 是请求上限，Gateway 按用户角色/共享 Host 权限/`desktopControlUserId` 取交集后写入 ticket；客户端不能通过请求扩大权限。
- 每用户每 Host 同时最多 2 个 P2P 会话；创建限流（例如 30 次/分钟/用户）。

响应 `201`：

```json
{
  "session": {
    "id": "p2p_01J...",
    "hostId": "alice-pc",
    "state": "signaling",
    "expiresAt": "2026-12-29T10:01:00.000Z",
    "signalUrl": "/api/transport/p2p/sessions/p2p_01J.../signal",
    "iceUrl": "/api/transport/p2p/ice?sessionId=p2p_01J..."
  },
  "ticket": "hl1.<base64url-header>.<base64url-payload>.<base64url-ed25519-sig>",
  "ticketExpiresAt": "2026-12-29T10:00:40.000Z",
  "iceServers": [ /* 同 §6.6 示例 */ ],
  "connectTimeoutMs": 4000,
  "fallback": { "transport": "relay-v2", "available": true }
}
```

#### `POST /api/transport/p2p/sessions/:id/signal` 与长轮询 `GET .../signal`

- 客户端 → Gateway：`POST /signal`，cookie 鉴权，body：

```json
{ "from": "client", "seq": 1, "type": "offer", "payload": { "sdp": "v=0..." } }
```

`type`: `offer` | `answer` | `candidate` | `bye` | `error`。`payload.sdp` ≤ 64 KiB；candidate ≤ 2 KiB；每会话最多 128 条信令、累计 ≤ 256 KiB；`seq` 单调递增，重复 `seq` 幂等返回 200。

- Host → Gateway：Host 不轮询；Gateway 通过 Host 已有控制隧道（`/api/host/tunnel`）发送控制帧：

```json
{ "type": "p2p-signal", "sessionId": "p2p_01J...", "seq": 2, "signalType": "offer", "payload": { "sdp": "v=0..." } }
```

Host 回发 `{ "type": "p2p-signal", "sessionId": "...", "seq": 3, "signalType": "answer", "payload": {...} }`（或 `candidate`/`error`）。Host 也可用 `x-host-id`/`x-host-secret` 调 `POST /api/transport/p2p/sessions/:id/signal`（`from:"host"`）作为等价通道。

- 客户端获取 Host 信令：`GET /signal?after=<seq>&wait=25000` 长轮询（cookie 鉴权）。有新消息立即返回 `{ "events": [{seq,type,payload}], "state": "signaling" }`；25 s 无消息返回 `204`；客户端在收到 offer/answer/candidate 后继续按当前 `seq` 轮询。会话终态后返回 `410`/`{state:"closed"}`。后续可无缝替换为 SSE/WS，不影响载荷语义。
- 信令内容不写日志的 IP/完整 SDP（如需排查只记 SDP 长度与 candidate 类型）；会话记录只保留状态、时间戳、字节与时延，10 分钟后清理。

#### `GET /api/transport/p2p/ice`

- 鉴权：用户 cookie；带 `sessionId` 时会话必须属于当前用户（且 Host 匹配）。返回当前有效的 ICE 配置与**短时 TURN REST 凭据**；不带 `sessionId` 时也必须已登录，凭据同样短时有效。
- TURN 凭据：`username = "<expiryUnix>:<userId>"`，`credential = base64(HMAC-SHA1(HL_GATEWAY_TURN_SECRET, username))`，TTL 默认 `600 s`（可用 `HL_GATEWAY_TURN_TTL_SECONDS` 调整，建议 300–900 s）。`secret` 只存在 Gateway 与 coturn，绝不下发客户端。
- 响应示例见 §6.6。

#### Host 上报：`POST /api/host/p2p/report`

- 鉴权：Header `x-host-id` + `x-host-secret`（与 `/api/host/heartbeat` 一致）。
- Body：

```json
{
  "sessionId": "p2p_01J...",
  "state": "connected",
  "selectedCandidatePair": { "local": "srflx", "remote": "srflx", "protocol": "udp" },
  "iceGatherMs": 320,
  "connectMs": 1480,
  "dataChannelOpenMs": 1600,
  "rttMs": 23,
  "bytesSent": 0,
  "bytesReceived": 0,
  "error": null
}
```

- `state`: `connecting` | `connected` | `failed` | `closed`。Gateway 校验 `sessionId` 归属该 `hostId`，更新会话终态并写入 P2P 指标（见 §9）；不信任 Host 上报的 userId/ticket 字段。
- Host 心跳/`/api/host/self` 额外上报能力：`p2p: { enabled: true, peerImpl: "electron" | "node-datachannel" | "werift", version, maxChannels, transport: "v2" }`。

### 4.4 会话状态机与超时

```
                 POST /sessions (+ticket)
   [created] ──────────────► [signaling] ──offer/answer/candidates──► [ice-connecting]
                                  │                                        │
                    bye/error/ttl │                    ┌───────────────────┼───────────────────┐
                                  ▼                    ▼                   ▼                   ▼
                             [failed]        [active-direct]       [active-turn]        [fallback]
                                  │                    │                   │                   │
                                  └──────────────► [closed] ◄──────────────┴───────────────────┘
```

- Gateway 维护权威的会话记录（内存 + 可选小 JSON；仅 10 分钟 TTL）用于信令路由、限流、撤销与指标；最终数据面可用性由客户端与 Host 的实际 DataChannel 状态决定，Host 通过 `/api/host/p2p/report` 校准。
- 客户端回退时向 `/signal` 发 `{type:"bye", payload:{reason:"timeout"|"failed"|"ice_failed"|"permission_denied"}}`（或 `error`），Gateway 标记 `fallback` 并通知 Host 清理对端；超时由 Gateway 清扫器兜底。

| 阶段 | 超时/阈值 | 行为 |
|---|---|---|
| 创建 → signaling | 会话总 TTL 60 s（可配 `HL_GATEWAY_P2P_SESSION_TTL_MS`，30–120 s）；ticket TTL 60 s，与 `exp` 一致 | 过期清理，Host/客户端丢弃该 sessionId |
| 信令空闲 | 20 s 无新信令 | Gateway 通知 Host 终止，标记 `fallback(timeout)` |
| 信令配额 | 128 条或 256 KiB | 拒绝后续并终止会话 |
| ICE/建链 | `HL_GATEWAY_P2P_CONNECT_TIMEOUT_MS` 默认 4000 ms（范围 1000–15000） | 客户端取消 `RTCPeerConnection` 并切 Relay v2；Host 停止 gathering |
| DataChannel AUTH+OPEN | 建链后 3000 ms 内未收到 `AUTH_OK` | 客户端关闭 PC，回退 Relay；Host 记 `auth_timeout` |
| 连接 `disconnected` | 容忍 3 s；随后尝试 1 次 ICE restart（重新收集/交换 candidate，仍受总建链超时约束） | 再次失败 → 回退 Relay |
| 连接 `failed` / `closed` | 立即 | 回退 Relay；若 Relay 也不可用返回 `HOST_OFFLINE`/`NEED_COMPUTER_LOGIN` |
| 活跃会话 | 软上限 8 h；Host 与 Gateway 控制隧道中断 > 60 s 时 Host 主动关闭 P2P（fail closed） | 客户端无缝切回 Relay 并重新建链 |

## 5. 鉴权：Ed25519 短时 Ticket 与 Host 白名单处理器

### 5.1 Ticket 格式与声明

- 格式：`hl1.<base64url(header)>.<base64url(payload)>.<base64url(signature)>`（Ed25519 签名为 64 字节；base64url 无填充；整串 ≤ 4 KiB）。类似 JWS 但不引入通用 JWT 库。
- Header：`{ "alg": "EdDSA", "typ": "hl-transport-ticket", "kid": "k1" }`。
- Payload 声明（**字段名固定**）：

| 声明 | 类型 | 说明 |
|---|---|---|
| `v` | number | 票据版本，`1` |
| `iss` | string | `hl-gateway` |
| `userId` | string | Gateway 全局用户 ID |
| `hostId` | string | 目标 Host ID（Host 必须与本地 hostId 完全一致） |
| `deviceId` | string | 客户端设备标识（客户端生成并持久化，长度 ≤ 64，仅用于会话绑定/审计，不是强设备证明） |
| `sessionId` | string | 本次 P2P 会话 ID（Host 必须匹配当前正在协商的会话） |
| `role` | string | 用户在该 Host 的角色：`owner` \| `admin` \| `member` \| `viewer` |
| `globalAdmin` | boolean | 是否全局 admin（仅用于映射到现有 Host 视图权限） |
| `desktopControl` | boolean | 是否拥有桌面/终端/语音控制权（等价于该 Host 的 `desktopControlUserId === userId` 或 globalAdmin 映射） |
| `scopes` | string[] | 允许的 channel 能力上限，如 `agent:read`、`agent:write`、`http:api`、`sse:events`、`ws:terminal`、`ws:desktop`、`ws:voice`、`bulk:rw` |
| `iat` / `exp` | number | Unix 秒；`exp = iat + 60`（短时，最长不超过 120 s） |
| `jti` | string | 唯一票据 ID（防重放，Host 缓存已见 `jti` ≥ 2×TTL） |

- 签名密钥：Gateway 数据目录内 `<dataDir>/transport-signing-key.json`（0600，含 Ed25519 私钥与 `kid`；或由 `HL_GATEWAY_TRANSPORT_SIGNING_KEY_FILE` 指定，PKCS#8 PEM）。公钥随 Host 心跳响应/控制隧道 `transport-keys` 消息下发，也可通过公开只读 `GET /api/transport/p2p/keys`（仅公钥 JWKS 风格）获取；轮换时新旧 `kid` 重叠 ≥ 2×ticket TTL。
- ticket 只在 TLS/DTLS 保护下传输：随 `POST /sessions` 响应返回给客户端，客户端在 DataChannel 建立后以首帧 `AUTH` 发给 Host。**禁止放进 URL query、Referer、日志或分析事件**。

### 5.2 Host 校验流程

Host 收到 DataChannel 首帧 `AUTH { ticket, channelCapabilities }` 后：

1. 限制帧大小（≤ 4 KiB），按 `kid` 取 Gateway Ed25519 公钥；验证签名、`alg=EdDSA`、`v=1`、`iss=hl-gateway`。
2. 时间校验：`now <= exp + 30s` 时钟偏差，`iat <= now + 30s`；否则 `AUTH_REJECTED reason=ticket_expired`。
3. 绑定校验：payload 的 `hostId === 本地 hostId`；`sessionId` 等于当前该 Host 正在等待认证的 P2P 会话（且尚未被使用/未过期）；`jti` 未在重放缓存中出现过。**一次性**：验证成功后消费该会话的 ticket，重连需 Gateway 重新签发。
4. 权限校验：在 Host 本地成员/角色快照中确认 `userId` 仍是该 Host 成员且角色不低于 ticket `role`；`desktopControl=true` 只在该 Host 当前 `desktopControlUserId === userId`（或 globalAdmin 映射）时成立，若不一致以 Host 本地状态为准并拒绝。
5. 通过后回复 `AUTH_OK`（携带 Host 会话 ID、允许的 handler 列表、心跳间隔）；失败关闭 DataChannel（应用关闭码 `4401` 票据无效/过期、`4403` 无权限、`4409` 会话冲突）。
6. Host 以 `{ userId, role, globalAdmin, desktopControl, scopes, authMethod:"transport-ticket", sessionId }` 构造**合成 principal**，注入现有 Host 鉴权层（等价于 Gateway cookie 校验后的身份）。所有既有资源级授权（`canAccessBot`、owner-only 列表、`canUseDesktopControl`）必须继续生效；禁止为 P2P 写旁路路由。

### 5.3 撤销（logout / 改密 / 移除成员等）

Gateway 维护撤销表（内存 + 短时持久化，保留 ≥ 2×最长 ticket TTL + 会话最大时长；重启重建）与活跃会话表。触发事件与动作：

| 事件 | Gateway 动作 | Host 动作 |
|---|---|---|
| 用户登出（`POST /api/auth/logout`） | 撤销该设备会话对应的 P2P 会话；向 Host 发 `transport-revoke` | 关闭相关 DataChannel（4401），中止该用户流；ticket 过期后无法重连 |
| 修改密码 / 管理员重置密码（`change-password` / `reset-password`，沿用现有 `revokeUserAccess`） | 撤销该用户全部会话、Host secret、活跃 P2P；清理撤销表对应 session | 现有 `session-revoked` + 隧道断开逻辑；新增 `transport-revoke {userId, all:true}`，关闭该用户全部 P2P |
| 会话撤销（`DELETE /api/me/sessions/:id`） | 撤销该 session 关联会话；`events.closeUser` + `tunnel.closeEntryConnections` | 同上 |
| 移除成员 / 角色降级 / 更换 `desktopControlUserId` | 重新计算权限，撤销该用户在该 Host 的活跃 P2P（或降低 scopes） | 更新本地成员快照；关闭受影响会话并拒绝后续 OPEN |
| 删除/解绑 Host、轮换 `hostSecret` | 清理 Host 全部 P2P 会话 | 隧道断开（现有行为）并关闭全部 DataChannel |
| 删除用户 | 清理会话与 Host 成员关系 | 同移除成员 |
| ticket 过期 / 会话 TTL 到期 | 清扫会话，通知 Host | 关闭未认证会话；活跃会话在控制隧道断链 > 60 s 时主动关闭（fail closed） |

- 即时性：在线 Host 通过控制隧道收到撤销，目标为 **< 1 s** 内关闭 DataChannel；离线 Host 无法承载 P2P，不存在绕过。
- Host 端每个 `OPEN` 仍需检查本地撤销表与 scopes；撤销后的迟到流返回 `CLOSED reason=auth_revoked`。
- 审计：`transport.session.create`、`transport.ticket.rejected`、`transport.revoke`、`transport.channel.open`（含 userId/hostId/class/handler/scopes/streamId，不含 ticket/SDP/内容）。

### 5.4 Host 允许的 channel handler（禁止通用代理）

Host 侧不使用「转发到任意 `host:port`/任意路径」的代理；只注册下表 handler。未列出的 class/handler/路径/WS subprotocol 一律 `CLOSE policy_denied`，不创建本地连接。

| class | handler 名 | 映射到 Host 现有能力 | 额外授权/限制 |
|---|---|---|---|
| `control` | `core` | PING/PONG/AUTH/WINDOW/GOAWAY | 无业务数据；控制帧 ≤ 1 KiB |
| `agent` | `agent.events` | `/api/events` 事件流（按合成的 principal 过滤 + `Last-Event-ID`/seq 补发） | scope `agent:read`；只推该用户有权限的 Bot/审批/任务事件 |
| `agent` | `agent.command` | 白名单 RPC：启动/停止/继续 Turn、提交审批、发送消息等（映射到现有 `/api/bots/*` 处理函数） | scope `agent:write`；viewer 拒绝；逐操作复用现有策略与审计 |
| `http` | `http.api` | 现有 Host `/api/*` REST 路由（经 loopback `127.0.0.1:8787` 或直接函数调用） | 路径规范化后匹配 Host 路由白名单；禁止 `/api/host/*`、`/api/desktop/gateway*`、`/api/auth/*`、`/api/relaunch` 等管理/本机路由（Host 本地模式除外）；复用 body 限制与超时 |
| `sse` | `sse.events` | 指定 SSE 路由（当前 `/api/events`） | scope `sse:events`；强制单流有序与增量 flush |
| `ws` | `ws.terminal` | `/api/shell/ws` | scope `ws:terminal` 且 `desktopControl=true` |
| `ws` | `ws.desktop` | `/api/computer/live/ws` | scope `ws:desktop` 且 `desktopControl=true`（现有桌面控制门禁） |
| `ws` | `ws.voice` | `/api/voice/call/ws` | scope `ws:voice` 且 `desktopControl=true` |
| `bulk` | `bulk.file` | 文件/附件上传下载服务（绑定 Host 签发的一次性 `transferToken` + 工作区相对路径） | scope `bulk:rw`；路径必须解析在允许工作区/上传目录内，拒绝 `..`/符号链接逃逸；大小/并发/速率配额；sha256 校验；禁止任意文件系统读取 |

实现约束：

- handler 由 Host 显式注册（`transportHandlers.register("http.api", ...)`），`OPEN` 的 `handler` 字段只做查表，不拼接命令/URL；`http.api` 也必须在 Host 内部做路径归一化与白名单匹配，不能退化成开放代理。
- Host owner-only 资源（`/api/backup`、`/api/vault`、`/api/connectors`、`/api/plugins`、`/api/remote-connections` 等）与共享成员隔离规则保持 `docs/GATEWAY.md` 现状：仅 owner/globalAdmin，P2P 无例外。
- 每个 handler 声明允许的 class、所需 scope、最大并发流、最大请求体；超限在 `OPEN_ACK` 阶段拒绝（`429`/`413` 等价语义）。
- 所有 handler 调用必须有超时与取消传播；禁止 Host 在 handler 内直接信任 `OPEN` 里的 `headers.host`/`origin`（由 Host 按合成 principal 重建）。

## 6. STUN / TURN / coturn 配置

### 6.1 部署形态

- 推荐 **独立 coturn 主机/独立公网 IP**（1–2 vCPU 即可，带宽按 TURN 中继量核算），不放在 Gateway 的 2C2G 机器上，避免中继流量挤占 Gateway 控制面与 Caddy。
- 若与 Gateway/Caddy 同机：Caddy 占用 TCP/TCP TLS 443（2025/2026 入口），coturn 使用 `tls-listening-port=5349`，或让 coturn 绑定另一个公网 IP 后再用 443；**不要把 Caddy 的 443 直接让给 coturn**。
- TURN 域名使用公网可信证书（如 Let's Encrypt 的 `turn.example.com`）：浏览器会校验 `turns:` 的 TLS 证书，通常不会信任 Gateway 的自签 CA（桌面 Electron 若显式信任该 CA 则可以，但移动浏览器 PWA 不可以）。
- 传输端口约定：
  - UDP/TCP `3478`：STUN + TURN（`turn:...:3478?transport=udp|tcp`）
  - UDP `443`（可选/推荐，用于封锁 UDP 3478 的企业网络；独立 IP 时让 `listening-port=443` 或同 IP 上 UDP 443 与 TLS 443 共存——coturn 可用 `alt-listening-port`，但会同时占 TCP，同机有 Caddy 时不要用）
  - TCP `5349`（默认模板）或 TCP `443`（专用主机）：`turns:...:5349|443?transport=tcp`
- 中继端口段：模板 `49160–49359`（200 个端口，约支持 200 个并发 TURN allocation；可按需扩大并用防火墙/安全组放行）。每个 allocation 占用一个 UDP 端口（以及可能的 TCP 端口，取决于中继传输），按峰值并发 P2P-TURN 会话数规划。

### 6.2 coturn 关键配置

完整模板见 [scripts/coturn/turnserver.conf.example](../../scripts/coturn/turnserver.conf.example)，部署步骤见 [scripts/coturn/README.md](../../scripts/coturn/README.md)。要点：

- `listening-port=3478`、`tls-listening-port=5349`（专用主机可改 443）。
- `external-ip=<公网IP>/<私网IP>`（云主机 NAT 必须配置，否则 candidate 是私网地址导致 ICE 失败）；`relay-ip=<私网IP>`；`listening-ip=0.0.0.0`。
- `use-auth-secret` + `static-auth-secret=<强随机>` + `lt-cred-mech`：只用 REST 短时凭据，不配置静态 `user=`。
- `realm=<TURN 域名或产品域>`；`fingerprint`；`stale-nonce=600`。
- `min-port=49160`、`max-port=49359`；`total-quota=100`、`user-quota=12`、`max-bps` 按需限速（例如每会话 8 Mbps，视带宽）。
- `mobility`（弱网/切网允许 allocation 迁移）；`no-loopback-peers`、`no-multicast-peers`；`denied-peer-ip` 拒绝私网/链路本地/回环段（企业内网 TURN 按需调整）。
- `no-cli`（关闭本地管理 CLI）；TLS 证书 `cert`/`pkey`、强 `cipher-list`、禁用 TLS 1.0/1.1。
- 日志交给 systemd journal（或 `log-file=stdout`），限制保留；不要开启 verbose 长期运行。

### 6.3 防火墙与安全组

以 UFW 为例（云安全组需同步）：

```bash
sudo ufw allow 3478/udp     # STUN / TURN UDP
sudo ufw allow 3478/tcp     # TURN over TCP（受限网络回退）
sudo ufw allow 5349/tcp     # TURN over TLS（若 TLS 用 443 则改为 443/tcp）
sudo ufw allow 49160:49359/udp   # TURN relay 端口段（与 min/max-port 一致）
# 可选：允许 UDP 443（独立公网 IP 或未占用的 UDP 443）
# sudo ufw allow 443/udp
```

- 仅开放上述端口；SSH 限来源；不要暴露 coturn 管理端口；如与 Gateway 同机，注意 443 归属。
- 云厂商安全组/防火墙需放行**相同端口段**（尤其是 relay UDP 段，最常遗漏导致 TURN allocation 成功但没有流量）。

### 6.4 TURN REST 凭据（HMAC 短时）

coturn 的 REST API 机制：`username = <expiryUnix>:<userId>`，`password = base64(HMAC-SHA1(static-auth-secret, username))`。Gateway 持有同一个 `HL_GATEWAY_TURN_SECRET`（与 `static-auth-secret` 相同），仅在服务端计算并随 `/api/transport/p2p/ice` 下发短时凭据；`expiryUnix` 建议为当前时间 + 600 s。签发脚本示例见 [scripts/coturn/README.md](../../scripts/coturn/README.md)；凭据不得写入日志或长期缓存，客户端应在临近过期或新建会话时重新拉取。

### 6.5 Gateway 环境变量

| 变量 | 默认值 | 说明 |
|---|---|---|
| `HL_GATEWAY_STUN_URLS` | 空（P2P 关闭时不下发） | 逗号分隔 STUN URL，如 `stun:turn.example.com:3478`；可含多个（UDP 3478 / UDP 443） |
| `HL_GATEWAY_TURN_URLS` | 空 | 逗号分隔 TURN URL，如 `turn:turn.example.com:3478?transport=udp,turn:turn.example.com:3478?transport=tcp,turns:turn.example.com:5349?transport=tcp` |
| `HL_GATEWAY_TURN_SECRET` | 空 | 与 coturn `static-auth-secret` 相同的共享密钥；设置后 Gateway 才签发 TURN 凭据（建议 ≥ 32 字节随机） |
| `HL_GATEWAY_P2P_ENABLED` | `0`（关闭） | 总开关；`1` 时开放 `/api/transport/p2p/sessions`、`/signal`、Host P2P 上报，并在客户端能力中声明 P2P 可用。关闭后新会话返回 `503 P2P_DISABLED`，已有客户端回退 Relay |
| `HL_GATEWAY_P2P_CONNECT_TIMEOUT_MS` | `4000` | 客户端/会话 ICE 建链超时（1000–15000）；超时即回退 Relay |
| `HL_GATEWAY_P2P_SESSION_TTL_MS` | `60000` | 信令会话 TTL（30000–120000）；ticket 默认 60 s 且不超过会话 TTL |
| `HL_GATEWAY_TURN_TTL_SECONDS` | `600` | TURN 临时凭据有效期（建议 300–900） |
| `HL_GATEWAY_TRANSPORT_V2_ENABLED` | `0`（关闭） | Transport v2（二进制多路复用通道）总开关；`1` 时接受 Host `Sec-WebSocket-Protocol: hl-transport-v2` 并在能力接口声明；关闭时强制走 v1 JSON 隧道 |
| `HL_GATEWAY_TRANSPORT_SIGNING_KEY_FILE` | `<dataDir>/transport-signing-key.json` | 可选：Ed25519 ticket 签名私钥文件路径（PKCS#8 PEM / 现有 JSON 格式）；未配置时首次启用自动生成 |
| `HL_GATEWAY_P2P_TURN_ONLY` | `0` | 可选：`1` 时只使用 TURN 中继候选（`iceTransportPolicy: "relay"`，用于禁止直连的合规场景；仍属 P2P 旁路，不经过 Gateway） |

已有隧道相关变量（`HL_GATEWAY_DAILY_TRAFFIC_LIMIT_MB`、`HL_GATEWAY_USER_DAILY_TRAFFIC_LIMIT_MB`、`HL_GATEWAY_MAX_PENDING_PER_HOST`、`HL_GATEWAY_MAX_WS_QUEUE_BYTES` 等）保持不变；v2 下语义扩展为流/队列上限，Relay 流量仍计入限额，P2P/TURN 字节不计入 Gateway 限额（需要单独 TURN 带宽账单与告警）。

### 6.6 示例 ICE 配置响应

`GET /api/transport/p2p/ice`（带会话）返回：

```json
{
  "iceServers": [
    {
      "urls": [
        "stun:turn.example.com:3478"
      ]
    },
    {
      "urls": [
        "turn:turn.example.com:3478?transport=udp",
        "turn:turn.example.com:3478?transport=tcp",
        "turns:turn.example.com:5349?transport=tcp"
      ],
      "username": "1798598400:u_8f2c1a",
      "credential": "q8Z0k5m3X1vYw9b2c4d6e7f8g9h0i1j2k3l4m5n6o7p="
    }
  ],
  "iceTransportPolicy": "all",
  "ttlSeconds": 600,
  "expiresAt": "2026-12-29T10:10:00.000Z"
}
```

- `username` 中 `1798598400` 为 Unix 过期秒（签发时间 + 600 s），冒号后为 `userId`；`credential` 为 `base64(HMAC-SHA1(secret, username))`。
- 若设置了 `HL_GATEWAY_P2P_TURN_ONLY=1`，`iceTransportPolicy` 为 `"relay"`（只保留 TURN URLs 也可）。
- 若未配置 TURN（仅 STUN），响应只包含 `stun:` 项，适用于同 LAN/简单 NAT；跨对称 NAT 的成功率会显著下降，企业部署应配置 TURN。
- 客户端 `RTCPeerConnection` 直接使用该结构（Web 标准 `RTCIceServer`），不要把 TURN 凭据拼进 `iceServers` 之外的 URL 或 cookie。

## 7. Host 侧 WebRTC 实现方案 Spike

Host 是 Node/Electron 进程，没有原生 `RTCPeerConnection`。需要在 Host 进程内实现 Peer（ICE + DTLS + SCTP + DataChannel）。候选方案：

| 方案 | 形态 | 优点 | 风险/成本 | 适用场景 |
|---|---|---|---|---|
| A. Electron 隐藏 renderer + IPC | 在 `apps/desktop` 内创建不可见 `BrowserWindow`（`show:false`、`backgroundThrottling:false`、不加载远程内容），renderer 用 Chromium 原生 WebRTC，通过 `preload` 的 IPC 桥接 DataChannel/ICE 到 Node 主进程 | 与浏览器客户端同一套 WebRTC 实现，ICE/DTLS/SCTP/TURN 行为成熟；无原生模块重编译；开发量集中在 IPC 桥接与窗口生命周期 | 仅适用于 Electron 桌面 Host；每个 Host 多一个 renderer（内存约 +60–150MB，需实测）；隐藏窗口被节流/休眠、GPU 进程异常需处理；无界面 `pnpm web`/服务器 Host 不可用；需防止 IPC 暴露能力给普通页面 | 桌面端主推（Windows/macOS） |
| B. `node-datachannel` | N-API 绑定 libdatachannel，在 Node 主进程直接使用 | 成熟 C++ 库；支持 ICE/DTLS/SCTP、多 DataChannel、TURN UDP/TCP/TLS、trickle ICE；性能接近原生，无额外 renderer | 原生模块需按 Electron ABI `electron-rebuild`；prebuilt 覆盖 Windows x64/arm64、macOS x64/arm64、Linux x64/arm64 需在 spike 验证；签名/公证/杀软误报；升级 Electron 需重建；CSP/打包体积 | 无界面 Host、或桌面端不想多开 renderer 时的首选备选 |
| C. `werift` | 纯 TypeScript WebRTC 栈 | 纯 JS、跨平台安装零原生依赖，易于测试与打包 | 功能完整度/性能/稳定性需实测（ICE trickle、TURN TLS、多 DataChannel 并发、SCTP 流控、高吞吐）；依赖维护与安全更新 | 作为对照与无原生依赖兜底；不作为第一版默认 |

**评估维度（权重）**：功能完整性（ICE trickle、TURN UDP/TCP/TLS、DataChannel 可靠/无序/多通道、IPv6）20%；目标平台可安装/可签名（Windows/macOS 桌面 + Linux headless）20%；性能（吞吐、延迟、CPU/内存、背压）20%；稳定性/长连接/切网恢复 15%；维护活跃度/许可证/安全响应 10%；测试与可观测性 10%；实现与打包复杂度 5%。

**Spike 流程（时间盒 5–7 天，产出评分表与决策记录）**：

1. 先定义 `PeerFactory` 接口与公共契约（不依赖具体库），写一个回环测试：两台本地 Peer 通过同一套 mock 信令建立 2 条 DataChannel，跑 1 MiB/64 MiB 传输与 1000 次小消息。
2. 分别实现 `ElectronPeer`、`NodeDataChannelPeer`、`WeriftPeer` 三个适配器，跑同一套自动化用例（连接成功、TURN 强制中继、ICE restart、对端崩溃、背压/16 KiB 分片）。
3. 在 Windows 10/11 x64、macOS 14/15（arm64/x64）、Linux x64 上验证打包、签名/公证（macOS Hardened Runtime + `com.apple.security.network.client`）、Electron 升级重编译、安装包大小与常驻内存。
4. 用 `scripts/coturn/benchmark-checklist.md` 的链路做初步对比，在 3 个平台上记录 ICE/建链时延、吞吐、CPU、内存。
5. 决策：默认组合倾向 **Electron 桌面端用 A（隐藏 renderer），无界面/服务器 Host 用 B（node-datachannel）**，C 作为无原生模块环境的兜底与测试参考；若 Electron 隐藏 renderer 在目标版本上出现不可控的节流/崩溃或内存超预算，则切换为 B 统一实现。**最终以 spike 实测为准**（当前无运行时代码可验证）。

**`PeerFactory` 建议接口（供后续实现）**：

```ts
export type PeerImplKind = "electron" | "node-datachannel" | "werift";

export interface PeerConfig {
  role: "host" | "client";
  iceServers: RTCIceServerLike[];
  iceTransportPolicy?: "all" | "relay";
  connectTimeoutMs: number;
}

export interface PeerCandidate {
  candidate: string; // SDP candidate 或 null（gathering 完成）
  mid?: string;
  sdpMLineIndex?: number;
}

export interface PeerDataChannel {
  readonly label: string;
  readonly ordered: boolean;
  readonly binaryType: "arraybuffer";
  readonly readyState: "connecting" | "open" | "closing" | "closed";
  /** 返回缓冲字节数；背压由 Transport 调度器轮询/事件驱动 */
  bufferedAmount(): number;
  setBufferedAmountLowThreshold(bytes: number): void;
  onOpen(cb: () => void): void;
  onMessage(cb: (data: Uint8Array | ArrayBuffer) => void): void;
  onClose(cb: () => void): void;
  send(data: Uint8Array): void;
  close(): void;
}

export interface TransportPeer {
  readonly kind: PeerImplKind;
  readonly connectionState: "new" | "connecting" | "connected" | "disconnected" | "failed" | "closed";
  createDataChannel(label: string, options: { ordered?: boolean; maxRetransmits?: number }): PeerDataChannel;
  createOffer(): Promise<string>;
  createAnswer(): Promise<string>;
  setLocalDescription(type: "offer" | "answer"): Promise<void>;
  setRemoteDescription(type: "offer" | "answer", sdp: string): Promise<void>;
  addIceCandidate(candidate: PeerCandidate): Promise<void>;
  onIceCandidate(cb: (candidate: PeerCandidate) => void): void;
  onConnectionStateChange(cb: (state: TransportPeer["connectionState"]) => void): void;
  restartIce(): Promise<void>;
  close(): void;
}

export interface PeerFactory {
  readonly kind: PeerImplKind;
  isAvailable(): Promise<boolean>;
  create(config: PeerConfig): Promise<TransportPeer>;
}
```

- 选择顺序：`HL_HOST_PEER_IMPL` 显式指定 > Electron 桥可用则 `electron` > `node-datachannel` 可用 > `werift` > 无（仅 Relay）。`PeerFactory` 失败或不可用时 Host 在心跳中上报 `p2p.enabled=false`，Gateway 不向该 Host 下发 P2P 会话。
- 测试替身：`FakePeerFactory`（内存队列、可注入延迟/丢包/失败）用于单元与集成测试，不依赖真实网络即可验证状态机、回退与撤销。

## 8. 平台约束与测试要求

### 8.1 基线矩阵

| 平台 | 最低版本 | 客户端形态 | Host 形态 |
|---|---|---|---|
| iOS Safari | iOS 16.4+ | 移动 Safari 标签页 | — |
| iOS 主屏幕 PWA（standalone） | iOS 16.4+ | PWA（Web Push 仅此形态可用） | — |
| Android Chrome | 最近两个稳定大版本（建议 Android 10+） | Chrome 标签页 / 安装版 PWA | — |
| Windows | Windows 10/11 x64 | Electron 桌面端（作为远端客户端） | Electron 桌面端（或 `pnpm web`） |
| macOS | macOS 13+（x64/arm64） | Electron 桌面端 | Electron 桌面端（或 `pnpm web`） |
| Linux（Host 可选） | Ubuntu 22.04+ | 浏览器 | 无界面 Node Host（Relay / 原生 Peer） |

### 8.2 iOS Safari 与 iOS standalone PWA

- **HTTPS 与证书**：2026 入口必须 HTTPS（自签 CA 需按 `docs/PWA.md` 在系统设置中安装并完全信任）；`getUserMedia`、Service Worker、Web Push、WebRTC 都需要安全上下文。IP 证书仅覆盖当前 IP，换地址需重签。
- **Web Push 仅 standalone**：iOS 16.4+ 只在「添加到主屏幕」的 PWA 中支持 Web Push，且需要用户手势触发授权；Safari 标签页无 Web Push。PWA 与 Safari 的登录态、存储、订阅相互独立。
- **后台挂起**：切后台/锁屏后 Safari 会挂起页面（JS 定时器、`RTCPeerConnection` 保活、SSE 都可能被暂停或断开）；不得假设后台保持 P2P/SSE。回前台（`visibilitychange` → visible、`pageshow`、`focus`、`online`）必须：检查连接状态 → 断开则关闭旧 PC/清空队列 → 重新走 `POST /api/transport/p2p/sessions` 或直接回退 Relay v2 → 按 `lastSeq/epoch` / `Last-Event-ID` 补发事件；后台期间的推送由 Web Push 承担。
- **前台重连**：重连使用退避（例如 0.5/1/2/4 s，上限 15 s，加抖动）；连续失败 N 次只走 Relay，避免耗电；页面隐藏时暂停重连定时器，回到前台立即触发一次。
- **本地网络权限（Local Network）**：iOS 14+ 访问本地网络需要用户授权。Safari 在生成/使用 host candidate 或 mDNS `.local` 候选时可能触发「允许访问本地网络」提示；拒绝后 host 候选可能不可用（仍可用 srflx/TURN）。测试必须覆盖：首次弹窗允许/拒绝、设置中关闭后重试、企业 MDM 预配置、纯 TURN 模式可用。不能把「拒绝本地网络权限」当成 P2P 硬失败（应继续 srflx/TURN 或回退 Relay）。
- **DataChannel 兼容性（Safari/WebKit）**：
  - `binaryType` 必须显式设为 `"arraybuffer"`；接收时同时兼容 `ArrayBuffer` 与 `Blob`（统一转 `Uint8Array`），不要假设总是 `ArrayBuffer`。
  - 单条 `send` ≤ 16 KiB（SDP `max-message-size` 可能较小或缺失）；大消息由上层切片/重组，设置单条 DataChannel 最大发送缓冲（例如 256 KiB），通过 `bufferedAmount` 轮询 + `bufferedamountlow` 双保险做背压（WebKit 的 low 事件可能延迟/不触发，不能只依赖事件）。
  - 使用 `ordered=true` 的可靠通道承载控制/SSE/agent/终端；`bulk` 可用无序通道但必须带 offset 重组。避免依赖未广泛支持的 `negotiated`/自定义 SCTP 调度。
  - 关闭/错误处理：监听 `pc.connectionState`、`pc.iceConnectionState`、`dc.onclose/onerror` 与 `pc.oniceconnectionstatechange`；Safari 在页面隐藏后状态可能长时间停在 `disconnected`，以「回前台强制健康检查 + 超时回退」为准，不无限等待。
  - iOS 低电量模式/后台音频会降低定时器频率；心跳/超时用 `setTimeout` 加时间戳判断，不依赖固定 tick。
- **测试工具**：真机 iPhone 必测（模拟器/Playwright WebKit 不能替代）。可借助 Mac + Safari Web Inspector；Windows 环境通过页面 `?debug=1` 摘要日志或 Gateway/Host 指标观察，参考 `docs/PWA.md` 的 `ios:smoke` 与真机人工验收。测试项需分别覆盖 **Safari 标签页** 与 **主屏幕 PWA**，并验证两者不共享登录态时各自流程正常。

### 8.3 Android Chrome

- 支持标准 `RTCPeerConnection`/DataChannel；同样使用 `binaryType="arraybuffer"`、16 KiB 分片、`bufferedAmount` 背压。
- 后台：Chrome 会挂起后台页（Doze/省电模式更激进），行为与 iOS 类似——回前台重连 + 事件补发；不要依赖后台保持 WebSocket/P2P。
- 网络切换（Wi‑Fi ↔ 蜂窝）：监听 `online`/`offline`/`visibilitychange` 与 WebRTC 状态，触发 ICE restart（1 次）或直接重建会话/回退 Relay；测试 CGNAT 与运营商 IPv6-only 场景（TURN 需可用）。
- 权限：通知权限（Web Push 在 Android Chrome 安装 PWA 后可用，需 HTTPS）；本地网络无 iOS 式提示，但企业 Wi‑Fi 可能隔离客户端（AP isolation），此时只能 TURN/Relay。
- 低端机：监测 PWA 内存与 CPU，`bulk` 传输期间避免阻塞 UI；测试 Chrome 版本升级后的回归。

### 8.4 Windows / macOS 桌面端

- **作为 Host**：
  - Electron 隐藏 renderer 方案需关闭后台节流（`backgroundThrottling:false`、`powerSaveBlocker` 按需），处理显示休眠/锁屏/系统睡眠唤醒：唤醒后重新评估 P2P 连接（失败则回退 Relay），并保持 Host 控制隧道心跳（已有 `GatewayLink`/`GatewayTunnel` 重连逻辑）。
  - 原生模块方案（node-datachannel）需处理 Electron ABI 重编译与 macOS 公证（Hardened Runtime、网络客户端 entitlement）；Windows 代码签名避免 SmartScreen 拦截。安装包升级后必须验证原生模块加载失败时可降级为仅 Relay，而不是 Host 崩溃。
  - Windows 防火墙/安全软件：Host 打开 UDP host candidate 后，入站来自公网对端的 UDP 可能触发 Windows Defender 防火墙提示或被拦截（尤其是桌面端监听本地 UDP 端口时）；测试允许/拒绝两种情况，确保 srflx/TURN/Relay 仍可用。可在文档建议用户允许或由安装器添加最小规则（仅当产品决定）。
  - macOS 本地网络隐私（macOS 15+）：应用访问本地网络可能弹窗；拒绝后 host candidate/mDNS 不可用，需能走 srflx/TURN/Relay；测试弹窗与拒绝路径。
  - 桌面端 Host 可能同时运行多个 OS 账号实例（每系统账号一个 Host，见 `docs/GATEWAY.md`）：P2P 端口/Peer 实例必须绑定各自进程与 `~/.hl` 数据，不共享 ticket 缓存或 Peer。
- **作为远端客户端**：Electron 渲染进程可用 Chromium 原生 WebRTC（与浏览器客户端同一实现）；需验证自签 Gateway CA + 公网 CA 的 TURN 证书组合、系统代理/企业代理（TURN 通常不走 HTTP 代理，需测试 443/TLS 回退）、多显示器/多窗口同时连接同一 Host、以及作为客户端时本地网络权限（macOS）与防火墙行为。
- **测试矩阵**：Windows 10 22H2/11、macOS 14/15（Intel 与 Apple Silicon 如可用）；分别验证桌面端自连（本机 Host 作为对端）与两机互连（同一 NAT 下、跨 NAT），以及 Host 休眠唤醒、桌面端切 Wi‑Fi/有线、VPN 开关。

### 8.5 测试分层

| 层级 | 内容 | 工具/环境 |
|---|---|---|
| 单元 | 帧编解码、流控信用、调度优先级、ticket 签发/校验/过期/重放、撤销表、handler 白名单、状态机超时（假时钟） | Node 测试 + `FakePeerFactory`；`PeerFactory` mock |
| 集成（本地） | 真实 Gateway + Host + 浏览器（Chromium/Playwright）通过本地 coturn 走 UDP/TCP/TLS，断开/超时/限流/撤销 | 本机或 CI Linux 容器（Playwright Chromium；WebKit 仅作补充） |
| 协议一致性 | Relay v2 与 P2P 对同一业务用例产生相同 REST/SSE/WS 语义；v1/v2 混跑 | 测试矩阵：Host v1×Client v2、Host v2×Client v1 等（应各自降级） |
| 真机冒烟/验收 | iOS Safari + PWA、Android Chrome/PWA、Windows/macOS 桌面端；权限弹窗、后台/前台、切网、TURN 强制中继、UDP 被封锁 | 真机 + 独立测试 coturn；按 `scripts/coturn/benchmark-checklist.md` |
| 安全 | ticket 篡改/过期/重放/跨 Host 使用、未授权 handler、桌面控制越权（viewer/无 desktopControl）、撤销即时性、SSRF/私网中继（denied-peer-ip） | 安全测试用例 + 渗透清单；日志脱敏检查（无 ticket/SDP/消息内容） |

## 9. 可观测性与验收目标

### 9.1 指标（Gateway 扩展 `GET /api/admin/metrics`，Host 指标随心跳/上报聚合）

Relay：

- `gateway_relay_bytes_total{direction,class}`：Relay 转发字节（v1/v2 分开标记 `transport_version`）；现有总量/日限额保留。
- `gateway_relay_active_streams{class}`、`gateway_relay_pending_requests`、`gateway_relay_pending_ws`、`gateway_relay_queue_bytes{class}`。
- `gateway_relay_cancellations_total{reason}`、`gateway_relay_backpressure_events_total{class}`、`gateway_relay_traffic_limit_hits_total`。
- `gateway_relay_request_duration_ms`（按 class/status）与错误率（502/504/429）。

P2P / 信令：

- `gateway_p2p_sessions_total{result="direct"|"turn_relay"|"fallback"|"failed"|"timeout"|"disabled",reason}`（创建维度另设 `gateway_p2p_session_creates_total`）。
- `gateway_p2p_active_sessions`、`gateway_p2p_signaling_messages_total{direction,type}`。
- `gateway_p2p_ice_gather_ms`、`gateway_p2p_setup_ms{path}`（从会话创建到 DataChannel `AUTH_OK` 的 P50/P90/P95 直方图）。
- `gateway_p2p_fallback_total{reason}`（`udp_blocked`、`ice_failed`、`timeout`、`permission_denied`、`ticket_rejected`、`authorization_denied`、`host_unsupported`、`disabled`、`relay_only_policy`）。
- `gateway_p2p_candidate_pair_total{candidate="host|srflx|prflx|relay",protocol="udp|tcp|tls"}`。
- `gateway_p2p_bypass_bytes_total{direction}`（Host 上报增量/或按会话结束时汇总；用于计算绕过 Gateway 的字节）。
- `gateway_p2p_ice_restarts_total`、`gateway_p2p_session_duration_ms`。
- `gateway_transport_ticket_verify_failures_total{reason}`、`gateway_transport_revocations_total{trigger}`、`gateway_transport_signing_key_rotations_total`。

通道/背压/流：

- `transport_channel_open_total{class,result}`、`transport_channel_cancel_total{class,reason}`、`transport_channel_queue_bytes{class}`、`transport_channel_backpressure_events_total{class}`、`transport_channel_window_starved_ms{class}`。
- 应用级流式指标（Host/客户端埋点）：LLM 首 token 延迟、token 间隔、终端回显 RTT、远程桌面帧率/丢帧、bulk 吞吐；按路径 `relay-v1 | relay-v2 | p2p-direct | p2p-turn` 打标。

日志与审计：结构化事件 `transport.session.*`、`transport.path.switch`（from/to/reason/setupMs）、`transport.channel.*`、`transport.revoke`；严禁记录 ticket、TURN credential、SDP 全文、消息正文、文件内容；SDP 仅记录长度/候选类型计数，IP 按需脱敏。

告警建议：P2P 创建失败率 > 10%（5 分钟窗口）；P2P 回退率 > 40%（可能 TURN/STUN 配置或网络问题）；Relay 流量日增速异常/接近限额；coturn 中继端口耗尽（活跃 allocation 接近端口数 80%）；TLS 证书剩余 < 14 天；`transport_ticket_verify_failures` 突增（疑似攻击/密钥错配）。

### 9.2 验收目标（建议值，spike/压测后校准）

| 指标 | 目标 |
|---|---|
| Host 在线时的端到端可用性（P2P 或 Relay 至少一条可用） | ≥ 99.5%（月度），Relay 兜底成功率 ≥ 99.9% |
| 同 LAN/Wi‑Fi 下 P2P 直连成功率 | ≥ 95%（20 次建链测试） |
| 典型家庭/办公 NAT（非对称 NAT）下直连成功率 | ≥ 75%；配合 TURN 的 P2P 路径成功率 ≥ 97% |
| P2P 建链时延（创建会话 → DataChannel `AUTH_OK`） | P50 ≤ 1.5 s，P95 ≤ 4 s；超时阈值默认 4 s |
| P2P 失败后的回退耗时（判定失败 → Relay 可用） | P95 ≤ 1 s（不等待 4 s 超时之外额外阻塞；首字节不被无限延迟） |
| LLM SSE 首 token 延迟 | 相对 Relay v1 不劣化；P2P 路径不慢于 Relay v2 的 1.2 倍；token 间隔 P95 ≤ 250 ms（正常网络） |
| Relay 二进制 v2 开销 | 相对 v1 base64：同负载 Relay 字节数下降 ≥ 20%；CPU/内存不高于 v1 |
| P2P 直连吞吐（LAN / 50 Mbps 宽带） | ≥ 链路有效带宽 70%；1 GiB 文件传输 P2P 成功率 ≥ 99%（无 UI 卡死） |
| 交互延迟（终端回显 RTT） | 同 LAN P2P P50 ≤ 80 ms、P95 ≤ 150 ms；Relay v2 P95 ≤ 250 ms |
| 流控/公平性 | `bulk` 占用链路时 `control`/`agent`/`sse` 的 P95 排队延迟 ≤ 100 ms；背压不触发无界内存增长（队列不超硬上限） |
| 取消传播 | 客户端取消后 Host 侧任务/上游请求在 ≤ 500 ms 内停止（P95） |
| 前后台恢复（iOS PWA / Android） | 回前台后重连成功 P95 ≤ 3 s；事件按 seq 补齐，无丢失/重复（幂等），30 分钟后台后仍可恢复或明确提示重新登录 |
| 切网恢复（Wi‑Fi ↔ 蜂窝） | ICE restart 或回退在 ≤ 5 s 内恢复可用路径；不出现 UI 永久卡死 |
| TURN 中继完成率（强制 `iceTransportPolicy:"relay"`） | ≥ 99%（在 UDP/TCP/TLS 至少一条可达的网络） |
| 撤销时效 | 在线 Host：撤销到 DataChannel 关闭 ≤ 1 s；离线/断网 Host 不产生新会话；被撤销客户端无法再认证（指标/审计可验证） |
| 资源占用 | 桌面 Host P2P 空闲 CPU ≤ 1%、单会话额外内存 ≤ 120 MB（Electron 隐藏 renderer 方案实测记录）；iOS PWA 单会话额外 JS 堆 ≤ 40 MB；30 分钟长连无持续增长（堆/RSS 斜率趋近 0） |
| 日志合规 | 0 条 ticket/TURN credential/SDP 全文/消息内容进入日志（抽样审计） |

## 10. 发布、特性开关与 v1 兼容

### 10.1 开关与默认值

| 开关 | 位置 | 默认 | 作用 |
|---|---|---|---|
| `HL_GATEWAY_TRANSPORT_V2_ENABLED` | Gateway 环境变量 | `0` | 接受 Host v2 子协议并广播传输能力；关闭时强制 v1 JSON 隧道 |
| `HL_GATEWAY_P2P_ENABLED` | Gateway 环境变量 | `0` | 开放 P2P 会话/信令/ICE 与 Host 上报；关闭时返回 `503 P2P_DISABLED`，客户端走 Relay v2 |
| `HL_GATEWAY_P2P_CONNECT_TIMEOUT_MS` | Gateway 环境变量 | `4000` | 建链超时即回退 |
| `HL_GATEWAY_STUN_URLS` / `HL_GATEWAY_TURN_URLS` / `HL_GATEWAY_TURN_SECRET` | Gateway 环境变量 | 空 | ICE 配置与 TURN 凭据签发 |
| `HL_HOST_TRANSPORT_V2` | Host 环境变量（可沿用 desktop.json 持久化） | `0` | Host 尝试协商 v2 / 二进制通道 |
| `HL_HOST_P2P` | Host 环境变量 | `0` | Host 启用 WebRTC Peer 与上报能力 |
| `HL_HOST_PEER_IMPL` | Host 环境变量 | 自动 | `electron` \| `node-datachannel` \| `werift` |
| 客户端能力 | `GET /api/transport/capabilities`（或复用 `/portal-api/state` 扩展字段） | `{transport:"v1",p2p:false}` | 客户端据此决定是否尝试 v2/P2P；客户端构建/运行时亦可强制 `?transport=v1` 做排障 |
| 内部灰度（可选） | Gateway 侧 allowlist（userId/hostId 哈希列表，不入库为业务数据） | 空 | 仅对指定账号/主机开启 P2P，先内测再全量 |

说明：`HL_GATEWAY_*` 只影响 Gateway 行为，Host 侧开关独立；任一侧未开启时自动降级到双方都支持的最高版本（v2∩v2 → v2；否则 v1）。

### 10.2 分阶段发布

| 阶段 | 内容 | 入口条件 | 退出/回滚条件 |
|---|---|---|---|
| P0（本次） | 文档、coturn 模板、基准清单、Peer spike | 评审通过 | — |
| P1：Relay v2 only | Gateway/Host 实现 v2 二进制通道（HTTP/SSE/WS/agent），仍全部走 Relay；`HL_GATEWAY_TRANSPORT_V2_ENABLED=1`、`HL_GATEWAY_P2P_ENABLED=0`；v1 并行 | 单元/集成/回归通过；流量/延迟不劣于 v1 | 任一类请求错误率上升 > 0.5 个百分点或 P95 延迟劣化 > 20% → 关开关回 v1 |
| P2：P2P 内测 | 部署 coturn；Electron 桌面端 Host 实现 Peer（先 Windows，再 macOS）；仅 allowlist 用户/主机开启 `HL_GATEWAY_P2P_ENABLED=1`，客户端默认 `auto`（失败回退 Relay v2） | Spike 选型完成；基准清单核心项达标；撤销/审计/安全用例通过 | P2P 回退率 > 40% 或出现越权/撤销失效 → 立即关闭 P2P 开关 |
| P3：P2P 全量（桌面 Host） | 桌面 Host 默认启用 P2P，`auto` 优先直连/TURN，Relay 兜底；监控回退率与 TURN 成本 | P2 连续 2 周无 P1/P0 故障；指标达标 | 按开关降级；保留 Relay 为默认 |
| P4：稳定与扩展 | 无界面 Host 接入（node-datachannel 视 spike 结论）、bulk 文件传输、TURN 成本治理、按企业策略配置 `TURN_ONLY`；评估废弃 v1 的时间点（至少待 v2 全量 2 个 minor 版本后） | 各平台验收报告完成 | — |

### 10.3 与 legacy tunnel v1 的兼容

- **端点不变**：`/api/host/tunnel`、`/api/host/events`、`/api/host/heartbeat` 保持兼容；v2 只是同一 WS 上通过 `Sec-WebSocket-Protocol: hl-transport-v2` 协商的新帧格式，未带子协议/旧 Host 继续按 v1 JSON 处理。Gateway 需按 Host 的版本在能力接口中声明该 Host 是否支持 v2。
- **客户端降级**：客户端先读能力；Gateway 未开 v2 或 Host 旧版时直接走 v1 Relay；P2P 未开/失败时回到当前选定的 Relay 版本（v1 或 v2），业务 API/SSE/WS 路径与现有 `packages/client` 请求方式保持一致（`/api/*` 同源）。
- **语义兼容**：SSE `Last-Event-ID`/`lastSeq`/`epoch` 补发、流量限额、pending 限制、Host 离线 `HOST_OFFLINE` / `NEED_COMPUTER_LOGIN`、会话撤销 401、`desktopControl` 门禁、owner-only 资源隔离在 v2/P2P 下必须保持同等结果；回归测试逐项验证。
- **P2P 与 Relay 切换**：同一浏览器页面可同时持有 Relay 连接与 P2P DataChannel；新建流默认选当前健康路径；路径切换不改变页面可见的 API 路径与 cookie 语义。旧设备/旧客户端无需重启或迁移数据。
- **回滚**：所有新端点与旧端点并存；`HL_GATEWAY_TRANSPORT_V2_ENABLED=0` + `HL_GATEWAY_P2P_ENABLED=0` 即可回到 v1 全量 Relay，无数据迁移；ticket 签名密钥/撤销表短时保留即可，无需数据库变更（仅新增少量短 TTL 内存/JSON 状态与指标）。
- **风险与待决事项**：
  1. TURN 带宽成本与配额（Who pays / 企业自建 vs 共享 coturn），是否允许 TURN relay 或仅直连+Relay。
  2. iOS 真实网络下 WebRTC 成功率、本地网络权限与后台恢复的实测数据（依赖真机测试）。
  3. Electron 隐藏 renderer 与 node-datachannel 的最终选型（依赖 §7 spike）。
  4. ticket 签名密钥托管/轮换运维流程，以及 Gateway 多实例部署时的共享密钥与撤销表广播（当前 Gateway 单实例；若未来多实例需外置撤销/信令状态，不在本期范围）。
  5. 30 秒/60 秒级超时与心跳参数在弱网下的调优（避免首 token 延迟与频繁回退）。

## 11. 实现与运维文档（Wave 10B 更新）

本文是设计与协议 ADR；**实际环境变量名、默认值、灰度步骤、SQLite 迁移、coturn 部署与验证清单**以 [ROLLOUT.md](./ROLLOUT.md) 为准。阅读本文时请对照以下实现差异：

- Transport v2 开关实际为 `HL_GATEWAY_TRANSPORT_V2`（不是 `HL_GATEWAY_TRANSPORT_V2_ENABLED`）；Host 为 `HL_HOST_TRANSPORT_V2`；P2P Host 开关为 `HL_HOST_P2P_ENABLED` 或 `HL_HOST_P2P`。
- `HL_GATEWAY_P2P_CONNECT_TIMEOUT_MS` 经 `hl-gateway.mjs` 启动（config.ts）默认 15000 ms，直接调用 `startServer` 缺省 4000 ms，建议显式设 4000；`HL_GATEWAY_STUN_URLS` 实际默认 `stun:stun.l.google.com:19302`。
- P2P ticket 密钥使用 `HL_GATEWAY_P2P_TICKET_KEY`（PEM 文本或路径）或 `<dataDir>/gateway-transport-ticket-key.pem`（自动生成，0600）；`HL_GATEWAY_TRANSPORT_SIGNING_KEY_FILE` 与 `HL_HOST_PEER_IMPL` 当前未实现，Host 仅桌面端 Electron 隐藏 renderer 提供 peer。
- 当前 P2P 数据面只用一条 `hl-transport` 可靠有序 DataChannel；客户端 P2P 仅由 `localStorage["hl.transport.p2p"]="1"` 开启，且依赖 `hl.transport.v2`。
- 客户端 v2 只覆盖 eligible 的 Host `/api/*` 路径；`/api/events` 等控制面路径仍走原生请求（不会经 v2/P2P）。
- 提交前验证与手工矩阵见 [ROLLOUT.md](./ROLLOUT.md) 第 6 节及 [benchmark-checklist.md](../../scripts/coturn/benchmark-checklist.md)。

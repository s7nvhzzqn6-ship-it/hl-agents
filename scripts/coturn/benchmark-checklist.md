# 基准测试清单：Relay v2 vs WebRTC P2P

用于对比 **Gateway Relay v2**（二进制多路复用，经 Gateway 转发）与 **WebRTC P2P**（直连 / coturn TURN 中继）在 iOS PWA/Safari、Android、Windows 桌面端的表现。设计背景与验收阈值见 [`docs/transports/P2P_AND_CHANNELS.md`](../../docs/transports/P2P_AND_CHANNELS.md) §8–§9。

## 0. 前置条件

- [ ] 环境：staging Gateway（`HL_GATEWAY_TRANSPORT_V2_ENABLED=1`、`HL_GATEWAY_P2P_ENABLED=1`）、staging coturn（按 `README.md` 部署，独立 secret）、至少一台桌面 Host（Windows，macOS 可选）。
- [ ] 版本记录：Gateway/Host/客户端 commit 或版本号、`HL_HOST_PEER_IMPL`（`electron|node-datachannel|werift`）、coturn 版本、node/Chromium/WebKit 版本。
- [ ] 测试开关可切换：`P2P auto`（默认，直连/TURN/回退）、`P2P off`（仅 Relay v2）、`force TURN`（`iceTransportPolicy:"relay"` 或 `HL_GATEWAY_P2P_TURN_ONLY=1`）、`Relay v1`（对照基线，可选）。
- [ ] 观测就绪：Gateway `/api/admin/metrics`（`gateway_p2p_*`、`gateway_relay_*`、`transport_channel_*`）、Host 日志、coturn journal、客户端 `?debug=1` 摘要；时间同步（NTP）避免时延测量偏差。
- [ ] 测试文件/脚本：一个流式对话（至少 200 个 token 的长回复）、一个 100 MB 文件传输、一个终端交互脚本、一个远程桌面/视频会话（如可用）、一个包含 `bulk` + `agent` + `sse` 并发的用例。
- [ ] 每次测试前清理：刷新页面/重启 PWA、清空旧连接；每项至少 **5 次**取 P50/P95（成功率项至少 **20 次**）；记录异常/重试。

## 1. 设备与平台矩阵

| 平台 | 形态 | 必测 | 测试重点 |
|---|---|---|---|
| iOS 16.4+ | Safari 标签页 | 是 | 首次本地网络权限弹窗、后台挂起、回前台重连、TLS/TURN |
| iOS 16.4+ | 主屏幕 PWA（standalone） | 是 | 与 Safari 独立登录态、Web Push、后台恢复、内存/发热 |
| Android（Chrome 稳定版） | Chrome 标签页与安装版 PWA | 是 | Wi‑Fi ↔ 蜂窝切换、低端机内存、DataChannel 二进制 |
| Windows 10/11 x64 | Electron 桌面端 **作为远端客户端** | 是 | 自签 Gateway CA + 公网 TURN 证书、多窗口、内存 |
| Windows 10/11 x64 | Electron 桌面端 **作为 Host** | 是 | 防火墙提示/入站 UDP、隐藏 renderer 内存、休眠唤醒、切网 |
| macOS 13+（Apple Silicon 优先） | 桌面端客户端与 Host | 建议 | 本地网络隐私弹窗、公证/签名、后台节流、休眠唤醒 |
| 网络 | 同 LAN Wi‑Fi、家庭 NAT、企业 Wi‑Fi（AP 隔离/仅 TCP 443）、4G/5G CGNAT | 是 | 各网络下 ICE/回退；对称 NAT 依赖 TURN |

> 真机必测项（iOS/Android）不能用 Playwright/模拟器替代；Chromium 自动化仅作为冒烟与回归。

## 2. 网络配置矩阵

| 配置 | 构造方式 | 预期路径 |
|---|---|---|
| N1 同 LAN | 手机与 Host 连同一 Wi‑Fi，关闭客户端蜂窝 | 直连（host/srflx） |
| N2 家庭 NAT | 手机走蜂窝或另一网络，Host 在路由器 NAT 后 | 直连（打洞）或 TURN |
| N3 对称 NAT / 强制 TURN | 设置 `force TURN`；或使用双对称 NAT 环境 | TURN relayed（仍属 P2P 旁路） |
| N4 仅 TCP/TLS 443 | 防火墙屏蔽 UDP 3478 与 relay UDP 段，只允许 TCP 443/TLS 到 coturn | `turns:` 中继（或回退 Relay） |
| N5 弱网 | `tc netem`（Linux 网关）或 macOS Network Link Conditioner：150 ms RTT、1% 丢包、5 Mbps；或 Chrome DevTools 限速（仅供客户端参考） | 观察延迟/重连/回退，不苛求直连 |
| N6 P2P 被禁 | 关闭 `HL_GATEWAY_P2P_ENABLED`，或客户端禁用 P2P/拒绝权限 | Relay v2 兜底，功能完整 |
| N7 路径中断 | 测试中切 Wi‑Fi↔蜂窝、开关飞行模式 10 s、Host 休眠唤醒 | ICE restart 或回退 Relay，事件补发无丢失 |

## 3. 测试项与通过标准

| # | 测试项 | 方法/采集 | 记录指标 | 通过标准（参考设计文档 §9.2） |
|---|---|---|---|---|
| 1 | **ICE/建链成功率** | 各平台×N1–N4 各 20 次新建会话（`force TURN` 单独统计）；以 Host `AUTH_OK`/客户端 DataChannel open 为准；失败按原因归类（超时/权限/策略/无候选） | 成功次数/总次数；直连、`turn_relay`、`fallback`、`failed` 计数 | 同 LAN 直连 ≥ 95%；典型 NAT 直连 ≥ 75%，含 TURN ≥ 97%；强制 TURN ≥ 99%；整体可用性（含 Relay）≥ 99.5% |
| 2 | **建链/setup 时间** | 时间戳：`POST /sessions` → 信令完成 → ICE gathering 完 → DataChannel open + AUTH_OK；从 Gateway `gateway_p2p_setup_ms{path}` 与客户端埋点交叉核对 | ICE gather ms、总 setup ms（P50/P95）、所选候选对类型/协议 | P50 ≤ 1.5 s，P95 ≤ 4 s；超过 `HL_GATEWAY_P2P_CONNECT_TIMEOUT_MS`（默认 4000 ms）必须已回退 |
| 3 | **流式首 token 延迟** | 同一提示词分别走 Relay v2 与 P2P（N1、N2、N3），记录发送→首个 `sse` token 渲染时间；每路径 ≥ 10 次；同时记录 token 间隔 | 首 token P50/P95；token 间隔 P95；服务端生成耗时（扣除模型侧基线） | P2P 首 token 不慢于 Relay v2 的 1.2 倍；Relay v2 相对 v1 不劣化；token 间隔 P95 ≤ 250 ms（正常网络） |
| 4 | **吞吐与 CPU** | 100 MB（或 1 GB）文件经 `bulk` 上传与下载，分别走 Relay v2、P2P 直连、强制 TURN；记录完成时间、平均 Mbps、Host/客户端 CPU、切后台是否中断；同时跑 `agent` 心跳/SSE 观察公平性 | 吞吐（Mbps）、耗时、CPU%、bulk 期间的 agent/SSE P95 延迟 | P2P 直连 ≥ 链路有效带宽 70%；bulk 占满时交互类 P95 排队 ≤ 100 ms；P2P 旁路字节计入 `bypass_bytes` 且 Gateway 不计流量 |
| 5 | **后台/前台恢复** | iOS Safari/PWA、Android：会话中切后台/锁屏 30 s、5 min、30 min 后回前台；记录恢复耗时、是否需要手动刷新、恢复后 SSE/agent 是否按 seq 补齐（无丢失/重复）、Web Push（仅 iOS PWA 16.4+ 与 Android PWA）是否可达 | 回前台到可用路径时间（P50/P95）；丢失/重复事件数；失败率 | P95 ≤ 3 s 恢复到可用路径；事件按 `Last-Event-ID`/seq 补齐，0 丢失/重复；30 min 后仍可恢复或给出明确重新登录提示 |
| 6 | **切网/ICE restart** | 会话中 Wi‑Fi ↔ 蜂窝切换、飞行模式 10 s、Host 休眠唤醒；观察状态机日志与恢复路径 | 恢复时间、是否触发 ICE restart/回退、失败次数 | ≤ 5 s 恢复（直连/TURN/Relay 任一）；页面不永久卡死；无重复执行不可重放请求 |
| 7 | **回退（Fallback）** | 场景：关闭 P2P 开关、拒绝本地网络/权限、屏蔽 UDP 3478 与 relay 段、强制无效 ICE 配置、ticket 过期/被撤销；测首次数据延迟与功能正确性 | 回退原因、判定耗时、Relay 可用时间、UI 是否有错误提示 | 判定失败后 P95 ≤ 1 s 切到 Relay v2 且业务可用；用户无感或仅非阻断提示；功能（REST/SSE/WS/文件）完整 |
| 8 | **内存与资源** | iOS：PWA 单会话前后 JS 堆/进程内存（Web Inspector 或系统内存、注意系统口径）；Android：Chrome 任务管理器/PWA 内存；Windows：Host 主进程 + renderer/Peer 的 Working Set、GPU 进程；30 min 长连保持 + 30 次会话开关 | 单会话额外内存（MB）、空闲/传输 CPU%、30 min 内存斜率、崩溃/重载次数 | 桌面 Host 空闲 CPU ≤ 1%，单会话额外内存 ≤ 120 MB；iOS PWA ≤ 40 MB 额外堆；30 min 无明显增长；无崩溃/无 OOM 重载 |
| 9 | **安全与撤销** | 篡改/过期/跨 Host ticket、viewer/无 `desktopControl` 打开终端/桌面、撤销（登出、改密、移除成员、切 `desktopControl`）后 P2P 关闭时间；检查日志无 ticket/credential/SDP/正文 | 拒绝率、撤销生效时间、日志泄漏条数 | 越权/篡改 100% 拒绝；在线 Host 撤销 ≤ 1 s 关闭；日志 0 泄漏 |
| 10 | **稳定性/长连** | 单会话持续 30–60 min（SSE 持续推送 + 定时交互），检查断连重连次数、`iceTransportState` 异常、Gateway/coturn 日志异常 | 断连次数、自动恢复率、错误日志计数 | 无手动刷新；断连可自动恢复；无持续错误刷屏 |

## 4. 自动化 vs 手工

**可自动化（Chromium/Playwright，本地或 CI）**

- [ ] 协议/回退回归：`P2P off` 与 `P2P auto` 下 REST/SSE/WS 语义一致；关闭开关后回到 Relay v2。
- [ ] 桌面端（Electron/Chromium）建链时间、流式首 token、bulk 吞吐初步采集；用 `FakePeerFactory` 或真实本地 coturn 注入失败/超时/丢包。
- [ ] 本地 coturn 用例：UDP、TCP、`turns:`、强制 TURN、错误 secret → 401、端口段耗尽（并发 allocation）。
- [ ] 指标校验：`gateway_p2p_sessions_total{result}`、`gateway_p2p_setup_ms`、`gateway_p2p_fallback_total{reason}`、`gateway_relay_bytes_total` 与客户端侧结果对账；30 min 浸泡脚本。

**需真机手工（或真机农场）**

- [ ] iOS Safari 标签页 + iOS 主屏幕 PWA（含本地网络权限弹窗允许/拒绝、Web Push、后台 30 min、发热/低电量模式）。
- [ ] Android 真机（Wi‑Fi↔蜂窝、省电模式、安装版 PWA）。
- [ ] Windows/macOS 桌面端：Host 防火墙提示/拒绝、系统休眠唤醒、macOS 本地网络隐私、公证/签名安装包升级。
- [ ] N4 受限网络（仅 TCP/TLS 443）与 N5 弱网（真实 `tc netem`/Network Link Conditioner）。

## 5. 记录模板

每平台/网络/路径一行（可复制到表格或 issue）：

```
平台/形态:        iPhone 15 / iOS 18.x / 主屏幕 PWA   | Android 14 / Chrome 1xx / PWA | Win11 / Desktop 1.x
网络:             N1 同 LAN | N2 家庭 NAT | N3 强制 TURN | N4 仅 TLS443 | N5 弱网 | N6 P2P off
路径/实现:        relay-v2 | p2p-direct | p2p-turn | fallback | relay-v1
Peer 实现:        electron | node-datachannel | werift
样本数:           n=20（成功 x，失败 y，原因…）
ICE/setup:        gather P50/P95 = __/__ ms；setup P50/P95 = __/__ ms；candidate pair = host|srflx|prflx|relay / udp|tcp|tls
首 token:         P50/P95 = __/__ ms（服务端基线 __ ms）；token 间隔 P95 = __ ms
吞吐:             up __ Mbps / down __ Mbps；CPU 客户端 __% / Host __%
后台恢复:         __ s；丢失/重复事件 = __/__
回退:             原因 __；判定→Relay 可用 __ ms
内存:             会话前 __ MB → 会话后 __ MB（+__）；30 min 后 __ MB
撤销/安全:        关闭耗时 __ ms；越权/泄漏 __
备注/异常/日志:
```

## 6. 退出标准

- [ ] 3 类必测平台（iOS Safari + PWA、Android、Windows 桌面）的主流程（N1/N2/N3/N6）全部通过且无阻断缺陷。
- [ ] 建链成功率、setup 时延、首 token、后台恢复、回退、内存六项达到 §3 阈值；未达标项有数据、根因与改善计划。
- [ ] 至少一次 30–60 min 稳定性运行与一次 100 MB 以上文件传输（含取消/断点续传如已实现）。
- [ ] 安全项（ticket 篡改/撤销/越权/日志脱敏）全部通过。
- [ ] 原始数据（指标导出、日志片段、录屏/截图可选）归档到测试报告，注明版本与 commit。

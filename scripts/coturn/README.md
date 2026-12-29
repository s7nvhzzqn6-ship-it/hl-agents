# coturn 部署与运维指南（hl-agents 传输层 P2P/TURN）

本目录提供 `hl-agents` WebRTC P2P 旁路所需的 coturn（STUN/TURN）部署工件：

- [`turnserver.conf.example`](./turnserver.conf.example)：安全配置模板（复制为 `/etc/turnserver.conf` 并替换占位符）
- 本文件：Ubuntu/Debian 部署步骤、健康检查、证书续期、安全清单、TURN 临时凭据（HMAC）示例
- [`benchmark-checklist.md`](./benchmark-checklist.md)：Relay v2 vs P2P 的跨平台基准清单

架构与协议设计见 [`docs/transports/P2P_AND_CHANNELS.md`](../../docs/transports/P2P_AND_CHANNELS.md)。核心约定：

- Gateway 只负责签发 **短时 TURN REST 凭据**（`username = "<expiryUnix>:<userId>"`，`credential = base64(HMAC-SHA1(secret, username))`）和 P2P 信令；数据流量经 coturn 中继或直连，不经过 Gateway。
- `HL_GATEWAY_TURN_SECRET` 必须与 coturn 的 `static-auth-secret` 完全一致；该 secret 只存在于 Gateway 与 coturn，绝不下发客户端。
- 推荐独立主机/独立公网 IP 部署 coturn；与 Gateway/Caddy 同机时注意 443 归属（见下文）。

## 1. 前置条件与端口规划

| 项目 | 要求 |
|---|---|
| 系统 | Ubuntu 22.04/24.04 LTS 或 Debian 12+（coturn 4.5.2+，支持模板中的 TLS 版本开关与 `no-cli`） |
| 网络 | 公网 IPv4；云主机有 NAT 时需同时知道公网 IP 与私网 IP（用于 `external-ip`） |
| 域名/证书 | 建议 `turn.<your-domain>` 的 A 记录指向 coturn 公网 IP；使用公网可信证书（Let's Encrypt），浏览器校验证书链，Gateway 自签 CA 通常不被移动浏览器信任 |
| 密钥 | 至少 32 字节随机 secret（`openssl rand -hex 32`）；写入 Gateway `HL_GATEWAY_TURN_SECRET` 与 coturn `static-auth-secret` |
| UDP/TCP 3478 | STUN/TURN 主端口（UDP 为主，TCP 作为受限网络回退） |
| TCP 5349 或 443 | TURN over TLS（`turns:`）；模板默认 5349；独立主机可改 443。若与 Gateway/Caddy 同机，Caddy 占用 443，保持 5349 |
| UDP 443（可选） | 企业网络常只放行 443/UDP；独立公网 IP 且未占 TCP 443 时，可将 `listening-port` 设为 443（或按 coturn 版本使用 `alt-listening-port`） |
| UDP 49160–49359 | TURN relay 端口段（与模板 `min-port`/`max-port` 一致；约 200 个并发 allocation，按峰值并发量放大） |
| 主机规格 | 1–2 vCPU；带宽按 TURN 中继量规划（中继流量约等于上下行双向视频/数据量），与 Gateway 的 2C2G/300GB 限额分开核算 |

> **同机部署注意**：Gateway 的 Caddy 监听 2025/2026 的 TCP 443（若使用）；不要让 coturn 抢占该 TCP 443。可让 coturn 使用 5349/TLS，或给 coturn 单独公网 IP 后再使用 443。

## 2. 安装与配置

以下命令以 root（或 `sudo -i`）在 coturn 主机执行，`DOMAIN=turn.example.com` 按实际替换。

### 2.1 安装 coturn

```bash
sudo apt-get update
sudo apt-get install -y coturn
# 确认运行用户存在（模板与证书权限使用 turnserver 组）
id turnserver || true
```

Debian/Ubuntu 默认通过 `/etc/default/coturn` 控制服务开关：

```bash
# 编辑 /etc/default/coturn，确保取消注释/设置为：
# TURNSERVER_ENABLED=1
sudo sed -i 's/^#\?TURNSERVER_ENABLED=.*/TURNSERVER_ENABLED=1/' /etc/default/coturn
```

### 2.2 准备 TLS 证书（Let's Encrypt 示例）

方式 A（独立主机，80 端口空闲）：`certbot certonly --standalone -d turn.example.com`

方式 B（已有 Web 服务占用 80）：`certbot certonly --webroot -w /var/www/html -d turn.example.com`

然后用部署钩子把证书复制到 `/etc/coturn/certs/`（`turnserver` 用户可读，私钥不可被其他用户读）：

```bash
sudo install -d -m 0750 -o root -g turnserver /etc/coturn/certs
sudo install -m 0640 -o root -g turnserver /etc/letsencrypt/live/turn.example.com/fullchain.pem /etc/coturn/certs/fullchain.pem
sudo install -m 0640 -o root -g turnserver /etc/letsencrypt/live/turn.example.com/privkey.pem /etc/coturn/certs/privkey.pem
```

续期钩子 `/etc/letsencrypt/renewal-hooks/deploy/coturn-reload.sh`（`chmod 700`）：

```bash
#!/usr/bin/env bash
set -euo pipefail
DOMAIN="turn.example.com"
install -d -m 0750 -o root -g turnserver /etc/coturn/certs
install -m 0640 -o root -g turnserver "/etc/letsencrypt/live/${DOMAIN}/fullchain.pem" /etc/coturn/certs/fullchain.pem
install -m 0640 -o root -g turnserver "/etc/letsencrypt/live/${DOMAIN}/privkey.pem" /etc/coturn/certs/privkey.pem
systemctl restart coturn
```

验证续期流程（不会真正签发）：

```bash
sudo certbot renew --dry-run
```

> 证书到期前 coturn 不会自动重载；务必保留 deploy hook，或使用同等机制在续期后复制并 `systemctl restart coturn`。

### 2.3 写入配置并启动

```bash
sudo cp scripts/coturn/turnserver.conf.example /etc/turnserver.conf
sudo chown root:turnserver /etc/turnserver.conf
sudo chmod 640 /etc/turnserver.conf
sudo editor /etc/turnserver.conf
```

必须替换的占位符：

| 占位符 | 示例/说明 |
|---|---|
| `<TURN_PUBLIC_IP>` | coturn 公网 IP，如 `203.0.113.10` |
| `<TURN_PRIVATE_IP>` | 云主机私网 IP，如 `10.0.0.5`；无 NAT 时可与公网 IP 相同，并相应写 `external-ip=<公网IP>` |
| `<REPLACE_WITH_STRONG_RANDOM_SECRET>` | `openssl rand -hex 32` 生成；与 Gateway `HL_GATEWAY_TURN_SECRET` 一致 |
| `<TURN_REALM>` | 如 `turn.example.com` 或 `hl.example.com`（与 Gateway 侧约定一致即可，需稳定） |
| `<PATH_TO_FULLCHAIN.pem>` | `/etc/coturn/certs/fullchain.pem` |
| `<PATH_TO_PRIVKEY.pem>` | `/etc/coturn/certs/privkey.pem` |

启动并检查：

```bash
sudo systemctl enable --now coturn
sudo systemctl restart coturn
sudo systemctl status coturn --no-pager
sudo journalctl -u coturn -n 100 --no-pager
```

启动失败优先查看 `journalctl -u coturn`：常见原因是占位符未替换、证书/私钥权限或路径错误、`static-auth-secret` 为空、TLS 开关不被当前 coturn 版本支持（请升级 coturn）。

### 2.4 防火墙与云安全组

以 UFW 为例（云厂商安全组/网络 ACL 需同步放行）：

```bash
sudo ufw allow 3478/udp      # STUN / TURN UDP
sudo ufw allow 3478/tcp      # TURN over TCP（受限网络回退）
sudo ufw allow 5349/tcp      # TURN over TLS（若模板改为 443，则改为 443/tcp）
sudo ufw allow 49160:49359/udp   # relay 端口段，必须与 min-port/max-port 一致
# 可选：若启用 UDP 443（独立公网 IP / 专用主机）
# sudo ufw allow 443/udp
sudo ufw status verbose
```

**最容易遗漏的是 relay UDP 端口段**：只放行 3478 时，STUN Binding 可能成功、TURN 认证也可能成功，但中继数据没有流量。

### 2.5 配置 Gateway

Gateway 侧（2026 入口所在机器）设置环境变量并重启 `hl-gateway`：

```bash
HL_GATEWAY_TRANSPORT_V2_ENABLED=1
HL_GATEWAY_P2P_ENABLED=1
HL_GATEWAY_STUN_URLS=stun:turn.example.com:3478
HL_GATEWAY_TURN_URLS=turn:turn.example.com:3478?transport=udp,turn:turn.example.com:3478?transport=tcp,turns:turn.example.com:5349?transport=tcp
HL_GATEWAY_TURN_SECRET=<与 static-auth-secret 完全相同的 secret>
HL_GATEWAY_P2P_CONNECT_TIMEOUT_MS=4000
# 可选：接受 UDP 443 时追加到 STUN/TURN URL
# HL_GATEWAY_STUN_URLS=stun:turn.example.com:3478,stun:turn.example.com:443
```

- 若 `tls-listening-port` 改为 443，则 `HL_GATEWAY_TURN_URLS` 中使用 `turns:turn.example.com:443?transport=tcp`。
- 确认 Gateway 已加载配置：登录用户会话后请求 `GET https://<gateway>:2026/api/transport/p2p/ice`，应返回 `iceServers`、`username`、`credential`、`ttlSeconds`（见设计文档 §6.6 示例）。
- Host 侧仍需开启 `HL_HOST_P2P=1` / `HL_HOST_TRANSPORT_V2=1`（桌面端设置后续接入）；仅配置 coturn 不会自动开启客户端 P2P。

## 3. 健康检查与监控

### 3.1 基础检查命令

```bash
# 1) 服务与端口
systemctl is-active coturn
sudo ss -lunpt | grep -E ':(3478|5349)\b' || true
sudo ss -lunp | grep -E ':4916[0-9]|:492[0-9]{2}|:493[0-5][0-9]' || true

# 2) TLS 证书（主机名需与证书 SAN 匹配，且未过期）
openssl s_client -connect turn.example.com:5349 -servername turn.example.com -tls1_2 </dev/null 2>/dev/null \
  | openssl x509 -noout -subject -issuer -dates
# 设为 443 时把 5349 改为 443

# 3) STUN Binding（coturn 包自带 turnutils_stunclient 时）
turnutils_stunclient -p 3478 turn.example.com
# 若未找到该命令，可用浏览器客户端或在线 STUN 检测工具替代

# 4) 日志错误（401/403、quota、allocation 失败）
sudo journalctl -u coturn --since '10 minutes ago' --no-pager | grep -Ei 'error|401|403|quota|warning' || true
```

### 3.2 TURN 分配验证（用临时凭据）

先用下方 §5 的脚本生成 `username`/`credential`，再验证：

```bash
# 查看 coturn 自带的客户端工具与用法（不同发行版/版本参数可能不同）
which turnutils_uclient && turnutils_uclient -h | head -40
# 典型调用（按本机 turnutils_uclient 版本调整参数；-y 表示客户端到服务器）：
# turnutils_uclient -v -u "$USERNAME" -w "$CREDENTIAL" -p 3478 -n 1 turn.example.com
```

浏览器端最可靠的验证方式是用真实客户端走一次 `docs/transports/P2P_AND_CHANNELS.md` §6.6 的 ICE 配置，并在浏览器 WebRTC internals（Chrome `chrome://webrtc-internals`）或 Safari Web Inspector 中确认选中 `relay` 候选对；强制 TURN 的场景见 `benchmark-checklist.md`。

### 3.3 建议的监控项

| 项 | 检查方式/阈值 |
|---|---|
| 进程存活 | `systemctl is-active coturn`（systemd 已 `Restart=on-failure`，可另行外部探测） |
| 端口监听 | 3478/udp+tcp、TLS 端口、relay 端口段可用；进程启动后 60 s 内告警 |
| TLS 证书剩余有效期 | `openssl s_client ... | openssl x509 -checkend $((14*86400))`；剩余 < 14 天告警 |
| STUN 可用性 | 从外部探针周期性 `turnutils_stunclient` 或 UDP 探测，连续 3 次失败告警 |
| TURN 认证/分配失败 | 日志中 401 比例突增（secret 错配/时间偏移/攻击）、allocation 失败（端口耗尽）告警 |
| relay 端口使用率 | 活跃 allocation 数接近 `max-port - min-port + 1` 的 80% 时扩容端口段 |
| 带宽/流量 | coturn 主机出入带宽（计费与告警）；与 Gateway 日限额分开核算 |
| P2P 回退率 | Gateway 指标 `gateway_p2p_fallback_total{reason}`、创建失败率；回退率 > 40% 时排查 TURN/STUN 配置与网络 |

## 4. 安全清单（上线前逐项确认）

- [ ] **强随机 secret**：`static-auth-secret` / `HL_GATEWAY_TURN_SECRET` 至少 32 字节随机，不出现在仓库、镜像、日志、工单或客户端代码中；按环境（prod/staging）隔离。
- [ ] **只使用短时 REST 凭据**：模板不配置静态 `user=`；`username` 过期时间由 Gateway 控制（建议 300–900 s）；Gateway 对 `/api/transport/p2p/ice` 做登录鉴权与限流，不向匿名用户签发凭据。
- [ ] **secret 轮换预案**：轮换需同时更新 Gateway 与 coturn 并重启（旧 secret 立即失效，进行中的 allocation 可能中断）；安排在低峰窗口，并提前准备好回滚值。
- [ ] **最小暴露面**：仅防火墙放行 3478/udp+tcp、TLS 端口（5349 或 443/tcp）、relay 端口段/udp；SSH 限来源；不加 `--allow-loopback-peers` / `--allow-multicast-peers`；保持 `no-cli`、`no-loopback-peers`、`no-multicast-peers`、`denied-peer-ip`（公网云部署拒绝私网/保留段）。
- [ ] **TLS 加固**：公网可信证书、`cipher-list` 仅现代套件、禁用 TLS 1.0/1.1；私钥 `root:turnserver 640`、目录 `750`，不要放在 Web 根目录；续期钩子可重复执行。
- [ ] **配额与防滥用**：设置 `total-quota`、`user-quota`，按带宽评估 `max-bps`/`bps-capacity`；监控异常高流量/大量失败认证；对外只作为已认证用户的中继。
- [ ] **系统与软件更新**：定期 `apt-get update && apt-get upgrade`（关注 coturn 安全公告），订阅 Ubuntu/Debian 安全通知；重启后复测端口与证书。
- [ ] **日志与隐私**：不开启长期 `verbose`；日志只保留必要排障时间（journald 限额/轮转）；日志中包含客户端 IP/端口，按隐私政策保留与访问控制。
- [ ] **网络隔离**：coturn 主机不运行无关服务；如条件允许使用独立公网 IP/独立主机；云安全组仅允许上述端口；禁用不必要的 IPv6 或同步加固 IPv6 规则。
- [ ] **权限与审计**：只有运维可读 `/etc/turnserver.conf` 与证书私钥；变更（secret 轮换、端口/配额调整）有记录；保留 Gateway 侧 `transport.*` 审计事件。
- [ ] **关闭即关闭**：不启用 P2P 时把 Gateway `HL_GATEWAY_P2P_ENABLED=0`（并停止/卸载 coturn 或收紧密闭端口），避免无意暴露中继面。
- [ ] **合规检查**：如企业禁止 P2P 直连，使用 `HL_GATEWAY_P2P_TURN_ONLY=1`（强制 TURN，仍绕过 Gateway 但流量可归集到 coturn）；若连 TURN 也不允许，则保持 Relay-only（关闭 P2P）。

## 5. TURN 凭据（HMAC）生成示例

### 5.1 Node.js（与 Gateway 签发逻辑一致）

```js
// 保存为 turn-credential-demo.mjs 后执行：node turn-credential-demo.mjs <userId> [ttlSeconds]
// 仅本地验证用；不依赖任何第三方包。
import { createHmac } from "node:crypto";

const secret = process.env.HL_GATEWAY_TURN_SECRET;
if (!secret) {
  console.error("HL_GATEWAY_TURN_SECRET is required");
  process.exit(1);
}
const userId = process.argv[2] ?? "demo-user";
const ttlSeconds = Number(process.argv[3] ?? 600);
if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0 || ttlSeconds > 3600) {
  console.error("ttlSeconds must be between 1 and 3600");
  process.exit(1);
}
const expiresAt = Math.floor(Date.now() / 1000) + ttlSeconds;
const username = `${expiresAt}:${userId}`;
const credential = createHmac("sha1", secret).update(username).digest("base64");
const host = process.env.TURN_HOST ?? "turn.example.com";

console.log(
  JSON.stringify(
    {
      iceServers: [
        { urls: [`stun:${host}:3478`] },
        {
          urls: [
            `turn:${host}:3478?transport=udp`,
            `turn:${host}:3478?transport=tcp`,
            `turns:${host}:5349?transport=tcp`,
          ],
          username,
          credential,
        },
      ],
      ttlSeconds,
    },
    null,
    2,
  ),
);
```

运行（先把上面的代码保存为临时文件 `turn-credential-demo.mjs`）：

```bash
export HL_GATEWAY_TURN_SECRET='<与 coturn static-auth-secret 相同的 secret>'
export TURN_HOST='turn.example.com'
node turn-credential-demo.mjs user-demo 600
```

> 该脚本仅用于本地验证，不随仓库提交（本目录只保留配置模板与文档）；也可以使用下面的 shell 一行版本。可在 Gateway 侧用同一算法写单测，校验 cookie/过期用户被拒绝。

### 5.2 Shell（openssl）

```bash
TURN_SECRET='<static-auth-secret>'
USER_ID='user-demo'
TTL=600
USERNAME="$(( $(date +%s) + TTL )):${USER_ID}"
CREDENTIAL="$(printf '%s' "${USERNAME}" | openssl dgst -binary -sha1 -hmac "${TURN_SECRET}" | openssl base64 -A)"

echo "username:   ${USERNAME}"
echo "credential: ${CREDENTIAL}"
```

（macOS 上 `date +%s` 可用；GNU `date -d '+10 minutes' +%s` 不是所有平台通用，上面写法跨平台。）

### 5.3 通过 Gateway 获取（生产路径）

```bash
# 先通过 2026 入口登录拿到 hl_gw_session cookie，再调用：
curl -fsS -b "hl_gw_session=<cookie>" \
  "https://gateway.example.com:2026/api/transport/p2p/ice" | python3 -m json.tool
```

响应中的 `username` 应形如 `1798598400:u_xxx`，`expiresAt` 为签发后约 10 分钟；`credential` 可用 5.1/5.2 的方式复算校验。

## 6. 常见故障排查

| 现象 | 可能原因 | 处理 |
|---|---|---|
| STUN 可用，TURN 认证成功但没有媒体/数据 | relay 端口段未放行（防火墙/安全组）或 `external-ip` 错误 | 放行 `49160–49359/udp`；核对云 NAT 的 `external-ip=公网/私网` |
| TURN 返回 401/403 | Gateway `HL_GATEWAY_TURN_SECRET` 与 `static-auth-secret` 不一致；服务器时间偏差大；凭据过期 | 对齐 secret；同步 NTP；检查 `stale-nonce` 与客户端 TTL |
| `turns:` 握手失败 | 证书链/主机名不匹配、私钥权限、TLS 端口未放行 | 用 `openssl s_client` 验证；重装证书为 `root:turnserver 640`；放行 5349/tcp（或 443/tcp） |
| 客户端只拿到 host 候选/无法建立 | `external-ip` 缺失或错误、relay-ip 绑定错误 | 检查 `ip addr` 与 `external-ip`；查看 coturn 启动日志 warning |
| iOS 在企业 Wi‑Fi/蜂窝下经常失败 | UDP 3478 被封锁，仅 TCP/TLS 443 可达 | 启用 `turns:...:443`（或让独立 IP 使用 443）；确认 TURN URL 含 `turns:` 项 |
| 日志显示 quota exceeded | `total-quota`/`user-quota` 太小或异常滥用 | 评估并发调整配额；检查 Gateway 限流与指标 |
| 证书续期后仍显示旧证书 | deploy hook 未执行或未重启 coturn | 检查钩子可执行权限与 `journalctl -u certbot`/`systemctl status coturn` |
| coturn 启动报未知选项 | 系统 coturn 版本过旧（< 4.5.2） | 升级 coturn 或按 `turnserver -h` 调整模板中较新的开关 |

## 7. 测试与验收

- 用 `docs/transports/P2P_AND_CHANNELS.md` §9 的验收目标与 `benchmark-checklist.md` 完成：
  1. UDP 3478 直连可用的网络（同 LAN、家庭 NAT）；
  2. 强制 `iceTransportPolicy: "relay"` 的 TURN 中继；
  3. 仅放行 TCP 443/TLS 的受限网络（`turns:`）；
  4. 撤销/改密后 P2P 会话在 1 s 内关闭；
  5. 证书续期（dry-run）后服务与 TLS 正常。
- 测试环境请使用独立的 staging coturn/secret，不要直接复用生产 secret。

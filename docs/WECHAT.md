# 个人微信通道（iLink / 微信 ClawBot）

把手机微信里的「微信ClawBot」会话接到本机 Agent：在微信里发消息，交给指定 Bot 处理，回复投回微信。实现基于微信官方 iLink Bot API（微信 ClawBot 插件背后的协议），不是 Hook、不是逆向协议、不需要公网 IP、不封号。

## 能力边界（务必先读）

这是**个人随身 Agent 通道**，不是微信群机器人：

- 只支持一对一私聊：不能进群、不能被别人添加或搜索到。
- 只能回复你先发的消息，不能主动发起对话；用户发一条后 24 小时内最多 10 条回复，`context_token` 24 小时过期。
- 不读取你的好友列表、聊天记录或其他会话，只收发「微信ClawBot」这一条会话的消息。
- 需要手机微信较新版本（iOS 约 8.0.70+，安卓灰度中），在「设置 → 插件」里能看到「微信 ClawBot」。该能力处于灰度阶段，腾讯可随时调整或终止。

想要群聊自动回复或企业客服，请用企业微信应用 / 微信客服 / 公众号等官方通道，本通道不适用。

## 配置

左下角「全局设置 → 能力 → 个人微信」：

1. 选择「接收消息的 Bot」——微信里每条消息都交给它处理，回复也来自它。
2. 打开「启用微信通道」。
3. 点「扫码绑定微信」，用手机微信扫二维码并在手机上确认。
4. 绑定成功后，微信聊天列表出现「微信ClawBot」会话；在里面发一条消息即可收到回复。

「附件提示」默认开启：微信发来的图片 / 文件会在文本里给 Bot 一句占位说明（告诉它用户发了什么）；当前版本**不下载图片 / 文件正文**，如需处理正文请让用户改用文字描述。语音使用微信自带的转写文本，始终处理。

「回复分段发送」默认开启：一个 Turn 的回复按空行拆成多条微信消息分别发出（代码块内不拆），不再挤成一条。一次最多 6 条，留余量给 iLink「24 小时最多 10 条回复」的限制；关闭后仍保持单条发送。

数据位置（默认 `~/.hl/web/wechat/`）：

| 文件 | 内容 | 权限 |
|---|---|---|
| `state.json` | 凭证、`getupdates` 游标、按用户的 `context_token` 与 `typing_ticket` | 0600 |
| `settings.json` | 启用开关、目标 Bot、附件提示开关、回复分段开关 | 原子写 |

「解除绑定」会清空凭证与游标并停止长轮询；重新扫码即换绑，旧 `bot_id` 在腾讯侧不可恢复。

## 架构

```
手机「微信ClawBot」 → 腾讯 iLink 网关 → packages/wechat-ilink（协议层，零宿主依赖）
        → host WechatGateway → BotManager.startTurn(botId, ...)
        → 订阅 manager.subscribe(botId) 的 run(text)/turn.end 事件 → iLink sendmessage → 手机
```

- `packages/wechat-ilink`：扫码登录、长轮询收消息、发送/分片、typing、媒体 CDN 的 AES-128-ECB 加解密。状态文件 0600，游标与上下文按账号隔离。可独立测试。
- `packages/host/src/wechat-gateway.ts`：把入站消息转成 Turn，监听该 Bot 的事件流累积回复文本，`turn.end` 时回投。发送前显示「正在输入」，结束后取消。
- API：`/api/wechat/status|config|login|login/poll|logout`（均需会话 cookie）。
- host 启动时若已启用且已绑定，自动恢复长轮询与事件订阅；关闭时收尾。

## 回复投递策略

微信客户端不会用 `GENERATING` 状态更新已有气泡，因此不依赖流式改消息：

1. 收到消息 → 调 `getconfig` / `sendtyping(1)` 显示「正在输入」。
2. 全程累积该 Turn 的 `text` 增量，不逐条发送。
3. `turn.end` 时把完整回复先按段落拆成最多 6 条，每条再按 2000 字符分片，每片独立 `client_id`、复用同一 `context_token` 发出，段间留 250ms 间隔。
4. 发送 `sendtyping(2)` 取消输入态。失败与空回复都有兜底文案，不影响 Turn 终态。

## 委派结果回投

主 Bot 通过 `bot_delegate` 或 `@` 让其他 Bot 查询时，目标 Bot 的结果会以「回填 Turn」写回主 Bot 对话。这类 Turn 不发 `run`/`turn.end` 事件，原来微信端收不到。现在 `BotManager` 在回填完成时通过钩子通知微信网关，网关把结果投给当前绑定用户（个人微信一对一，用该用户最新的 `context_token`），并复用上面的分段策略。只处理路由到微信所选 Bot 的回填，其他 Bot 的回填不会误投。

## 会话过期

收到 `-14`（session timeout）会清空游标、标记状态为「登录已过期」，并在界面提示重新扫码。重登后自动恢复长轮询。

## 测试

```bash
pnpm check          # 根类型检查（含协议层与 host 网关）
pnpm check:web      # 前端类型检查
pnpm test           # 全量单测（含 wechat-ilink 协议层与网关）
```

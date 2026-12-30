# Bot 群聊（Room）

群聊房间（代码与接口统一叫 `room`，界面叫「群聊」）是独立于 Bot 私聊的多 Bot 协作空间：房间拥有共享时间线，每个 Bot 在房间里有自己的成员会话；Bot 的身份、技能、MCP、工作区复用，但不写私聊、不自动写长期记忆。

## 规则

- 每个群 2–32 位同一 owner 的活跃 Bot；群内称呼唯一、1–24 字符，`所有人` / `everyone` / `all` 为保留词。
- 回答路由：
  - 显式 `@成员` 覆盖默认模式；`@所有人` / `@everyone` 只由用户使用，唤醒全部可用成员；
  - 无 `@` 时按群设置：指定默认成员（默认）/ 仅被 `@` 时 / 全部成员；
  - 每次用户发言必须至少唤醒一位可用成员；仅 `@` 模式没写 `@` 拒绝发送；显式 `@` 到暂停/移出成员明确报错，不静默换人。
- 自动接龙：
  - 仅解析成员正常完成后的最终正文，忽略代码块、行内代码、引用、网址、文件路径；
  - 不唤醒自己、`@所有人`、歧义词、不可用/已移出成员；
  - 同一根帖里每个成员最多被自动唤醒一次；默认每条用户发言最多 3 次额外自动唤醒（可选 2 / 3 / 5 / 不限）；
  - 达到上限时发起者回复下显示「未自动唤醒：已达自动接龙上限」，可手动唤醒；手动唤醒不占预算但把目标记为已唤醒。
- 停止：停止全部会中止/取消本群当前回合并记录停止位置，旧发言的接龙失效；成员回合上的「停止」只影响该成员在该根帖上的回合。被停止的回合保留部分正文、不接龙。
- 并发：不同成员可并行；同一个 Bot 的私聊与所有群聊共享 Bot 级 FIFO 执行权（`BotExecutionGate`），同一时刻只运行一个回合。私聊正在长任务时，群回合排队并在槽位显示等待原因。
- 成员暂停/归档后不再被唤醒；移除成员会停止其回合、取消排队并冻结会话；重新加入创建新会话，历史保留。

## 会话与工具边界

- 房间时间线 `timeline.jsonl` 是唯一事实来源；成员会话保存在 `sessions/<sessionId>/session.json`，独立于 `~/.hl/web/bots/<botId>/conversation.json`。
- 成员回合收到房间说明、成员名单、自己未见过的群聊记录（超长截断，但当前用户根帖与直接 @ / 移交消息始终保留）与当前触发原因。其他 Bot 的发言标记为不可信同伴内容，只有用户根帖是主人指令。
- 房间回合禁用：`bot_create`、`bot_configure`、`bot_delegate`、`bot_notify_main`、长期记忆/笔记写入、知识库写入、定时任务与工作流写入、`skill_author` 等；保留工作区/编码、浏览器/联网、知识只读检索、Skills、MCP（沿用 Bot 权限与审批策略）。
- 触发工具审批时，批准卡出现在对应群聊回合与 `/api/approvals`（带 `roomId` / `turnId`），不会进入私聊审批弹窗。审批超时 120 秒自动拒绝；回答后回合继续。
- 群回合不触发自动记忆整合、学习复盘与私聊 checkpoint。用量仍按实际模型调用记入用量账本。
- 普通私聊 runtime 暴露只读 `room_read` 工具，可查看本 Bot 所在群聊最近记录（不唤醒成员、不发消息）。群回合内不注册该工具（它已经有房间上下文）。

## 存储

```text
~/.hl/web/rooms/<roomId>/
  timeline.jsonl                 # 追加式事实日志：meta / root / turn / notice / read
  sessions/<sessionId>/session.json
  uploads/<YYYY-MM-DD>/att-...   # 房间附件；回合执行时复制到各成员 workspace 的 .hl/uploads
```

`~/.hl/web` 随现有 JSON 备份一起导出/导入。

## API 与事件

- `GET /api/rooms`：房间摘要列表（侧栏使用）
- `GET /api/rooms/candidates`：可加入的 Bot
- `POST /api/rooms`、`GET/PATCH/DELETE /api/rooms/:id`（PATCH 带 `revision` 乐观锁）
- `GET /api/rooms/:id/timeline?beforeSeq=&limit=`
- `POST /api/rooms/:id/posts`（`clientPostId` 幂等 + 文本 + 附件 + 候选选中的 `mentionIds`）
- `POST /api/rooms/:id/stop`（可带 `turnId` 只停该成员）
- `POST /api/rooms/:id/turns/:turnId/retry`
- `POST /api/rooms/:id/posts/:rootId/wake`（`botId`，手动唤醒被预算拦下的成员）
- `POST /api/rooms/:id/read`
- `POST/GET /api/rooms/:id/uploads`

SSE（复用 `/api/bots/:id/events?host=1` 与 `/api/events`，按房间 owner 过滤）：

- `room.changed`：侧栏摘要；
- `room.timeline`：根帖/回合/回复/通知/已读/刷新（客户端收到后按需重拉时间线）；
- `room.turn.delta`：临时流式文本；
- `room.approval` 与带 `roomId` 的 `approval.requested / resolved`。

宿主重启：`running` / `waiting_approval` 回合标记为 `interrupted`（需手动重试，避免重复副作用）；`queued` 且仍有效的回合继续执行；`clientPostId` 保证断网重发不重复派发。

## 界面

- 侧栏在「对话」分区新增「群聊」区：2×2 成员头像拼图、头像角状态（需要你 `!` / 处理中 / 排队）、动态第二行、行尾唯一主标记（待处理 > 未读 > 时间）；置顶存本机，排序为置顶 > 需要你 > 处理中 > 最近活动。统一搜索框覆盖 Bot 与群聊。
- 群聊页：动态头部（标题 + 成员浮层 + 运行摘要 + 条件显示的停止全部 + 更多）；用户发言为根节点任务卡；成员回复挂在线程线下；成员回合是一条会变化的行（排队 → 处理中/等待批准 → 完成/失败/已停止）；完成后折叠成一行元信息，步骤可展开，工具动作说人话。
- 待批准卡片独立展示（参数、倒计时、拒绝/批准并继续）；有未处理批准时输入区上方固定提示条，点击跳转并高亮。
- 输入区：附件、截图、`@` 候选、回答对象胶囊（`默认 X 回答` / `将询问 N 人` / `仅 @ 时回答` / `全员回答`）、条件提示；发送乐观更新，失败可原 ID 重试；`Enter` 发送、`Shift+Enter` 换行。
- 本地群聊输入框复用同一套 `@` 候选与回答对象提示（成员/Bot/`@所有人`）；群设置弹窗提供「升级为共享群聊」入口，创建共享群后自动导入文字时间线与已完成 Bot 回复并跳转。
- 空状态显示可点击成员胶囊；向上翻看不抢滚动，悬浮胶囊显示回到底部与待处理/处理中数量。
- 移动端使用侧栏抽屉、紧凑头部、底部弹层候选与安全区适配；房间内无单 Bot 的模型切换、语音通话、工作区面板、检查点、编辑/重新生成。

## 暂未实现（后续）

- 已提供：最终回复上的「引用」会生成带引用块和 `@成员` 的新用户发言继续追问；私聊 Bot 可用只读 `room_read` 查看所在群聊最近记录（不会唤醒成员）。
- 话题线程（独立成员会话）、群聊定时任务/自动化发帖、按成员插话（steer）、群消息全局搜索、推送通知、共享工作区、跨电脑成员与多人房间尚未实现。

## 共享群聊（Gateway 多人 + 各自主人的 Bot）

共享群聊是 Gateway 托管的新房间类型（`SharedRoomStore`，`packages/gateway/src/rooms.ts`），与上面的本地房间并行、互不影响。本地房间仍由单个 Host 的 `RoomManager` 执行；共享群聊的元数据/成员/邀请/文字时间线/回合状态在 Gateway，Bot 回合通过 Host 出站通道回到 Bot 主人主电脑执行。

### 成员与邀请

- 成员包括用户成员 `(userId, role, joinedSeq)` 和 Bot 成员 `(botId, ownerUserId, homeHostId, nickname, respondTo, allowBotHandoff, capabilityProfile)`。
- 只有群主可以邀请 Gateway 好友；邀请可附带“请带一个 Bot”，被邀请人接受后成为成员并收到 `bot_request`。
- 只有 Bot 主人可以邀请自己的 Bot，且必须是群成员；Gateway 通过主电脑心跳上报的 Bot 摘要校验归属（Host 侧仅能执行本机托管的 Bot）。
- 新成员只能看到 `joinedSeq` 及之后的消息：Gateway API、时间线分页、SSE 触发后的重拉以及送给 Bot 的 transcript 全部遵守同一加入边界；`GET /api/rooms/:id/timeline` 返回 `myJoinedSeq` 供界面展示边界。
- 其他成员的 Bot 默认：`respondTo="mention_only"`、`allowBotHandoff=false`、`capabilityProfile="safe"`（纯文本调用，无工具、无私有记忆/知识库注入）；Bot 主人可在“我的 Bot 在群里”里改成 `room_rules` / `full`（受限群聊工具集），工具审批只发给 Bot 主人。
- 权限矩阵：群主管理群名称/回答规则/成员/移除任意 Bot/解散；用户成员只能邀请/移除自己的 Bot、请其他成员带 Bot、退群；Bot 主人批准/重试/停止自己的 Bot 回合；群主也可停止任意回合，但非主人不能批准/重试/唤醒别人的 Bot。

### 路由、执行与信息流隔离

- 显式 `@Bot 称呼` 只唤醒被点名的 Bot；`@所有人` 只提醒成员，不唤醒任何 Bot；没有 `@` 时按群规则（仅 @ / 指定默认 Bot / 所有按群规则回答的 Bot），其他成员默认仅 @ 的 Bot 不会被打扰。
- Bot 回合由 Gateway 通过 `room.turn.requested` 下发到 `homeHostId` 的 Host 出站事件流；Host 的 `SharedRoomExecutor` 在主人电脑上执行并通过 host 凭证回传 `started/delta/completed/failed/stopped`。离线目标只记录 `skipped/offline` 回合，不补发积压消息。
- 自动接龙只解析正常完成回合的最终正文里明确 `@` 的群内 Bot，仅限 `respondTo="room_rules"` 且 `allowBotHandoff=true` 的 Bot；同一 Bot 每帖最多被自动唤醒一次，并受群 `autoHandoff.maxAutoTurns`（2/3/5）预算限制；停止或移除会中止正在执行的 Host 回合，Host 对幂等 turnId 去重。
- 信息流隔离：非 Bot 主人看不到错误详情 `errorMessage`、工具步骤/参数和审批输入；等待审批时只显示“等待{主人}批准”。`approvalsForMe` 只返回给对应 Bot 主人。其他成员的视角不会返回 Bot 的 `homeHostId`。
- 消息能力：支持文字 + 附件（图片/视频/普通文件，单文件 ≤ 25 MB，每条最多 10 个）、引用回复、编辑、撤回（发送者或群主）、表情回应、群内/全局消息搜索、输入状态、消息级已读回执；撤回会停止该消息关联的未完成 Bot 回合。
- 仅 `@` 模式后端强校验：`SharedRoomStore.postMessage` 在 `replyMode.kind === "mentions"` 时必须包含有效 `@成员`/`@Bot` 或 `@所有人`，否则返回 `422 MENTION_REQUIRED`。
- 离线推送：Gateway 通过 `GatewayPushHub` 向没有 SSE 订阅的群成员发送 Web Push，覆盖新消息、`@用户`/`@所有人` 提及、邀请、审批等待与 Bot 回合完成；深链指向对应群聊/邀请页，在线页面不重复推送。
- 仍不支持：访客链接、公开邀请二维码、非成员 Bot 托管、共享工作区、话题线程与自动化。

### Gateway API 与 SSE

- `GET/POST /api/rooms`：我的共享群聊摘要 / 创建群聊（`name`、`botIds`、`replyMode`、`defaultBotId`、`memberUserIds`、`askBotForInvitees`）
- `GET/PATCH /api/rooms/:id`、`POST /api/rooms/:id/dissolve|leave|transfer`
- `GET /api/rooms/:id/timeline?beforeSeq=&limit=`、`POST /api/rooms/:id/posts`（`clientPostId` 幂等；`text`/`attachments`/`replyToPostId`/`mentionIds`）、`POST /api/rooms/:id/read`
- `PATCH/DELETE /api/rooms/:id/posts/:postId`（编辑/撤回）、`POST /api/rooms/:id/posts/:postId/reactions`（`emoji` toggle）
- `POST /api/rooms/:id/uploads?name=`（二进制上传，鉴权成员，≤ 25 MB）、`GET /api/rooms/:id/uploads/:fileId`（鉴权成员，支持 Range）
- `POST /api/rooms/:id/typing`（向其他在线成员广播输入状态）
- `GET /api/rooms/search?q=&roomId=&limit=`（只搜索当前用户所在群的用户消息与已完成 Bot 回复）
- `POST /api/rooms/:id/import-timeline`：本地群聊升级为空共享群后导入文字时间线/通知/已完成 Bot 回复（仅空群一次）
- `GET/POST /api/rooms/:id/my-bots`、`PATCH/DELETE /api/rooms/:id/bots/:botMemberId`
- `POST /api/rooms/:id/invite-users`、`POST /api/rooms/:id/request-bot`、`DELETE /api/rooms/:id/members/:userId`
- `POST /api/rooms/:id/turns/:turnId/stop|retry`、`POST /api/rooms/approvals/:approvalId`
- `GET /api/rooms/invites`、`POST /api/rooms/invites/:id/accept|decline|revoke`
- Host 通道：`POST /api/host/room-turns/:turnId/report`、`POST /api/host/room-approvals`（长轮询等待 Bot 主人批准）
- 用户 SSE（复用 `/api/events`）：`room.invite`、`room.changed`、`room.timeline`、`room.turn`、`room.turn.delta`、`room.typing`、`room.approval`；事件只含元数据/状态，正文由受权时间线接口读取。

### 存储与界面

- Gateway 数据在 `<gateway dataDir>/gateway-rooms.json`（SQLite 模式为 `rooms`/`room_messages` 等表，迁移 8 增加附件、引用、编辑/撤回与表情回应字段）；共享群附件字节与元数据保存在 `<gateway dataDir>/shared-room-files/`；Bot 成员会话独立保存在 Host `~/.hl/web/shared-rooms/<roomId>/<botMemberId>/<sessionId>.json`。
- 本地群聊空闲时可在「更多」菜单选择「升级为共享群聊」：创建空共享群、带上本机在线 Bot，并导入文字时间线与已完成 Bot 回复；原附件保留在本地群聊存档，不迁移。
- 侧栏新增「共享群聊」分区与邀请中心（收到/发出的邀请、接受、拒绝、撤回、带 Bot 提示）；创建弹窗可选择自己的在线 Bot 和好友。
- 共享群聊页：共享徽标、用户/Bot 成员分组浮层（群主/我/在线状态/请带 Bot/移除）、IM 式左右气泡、`@` 提及高亮（含“提及我”样式）、加入边界提示、Bot 回合状态、仅主人可见的审批卡与错误详情、更多菜单（我的 Bot 在群里/邀请好友/群设置/转交群主/解散/退出）、移动端侧栏与底部弹层适配。
- 共享群聊消息交互：输入框附件栏（选择/粘贴图片、上传进度与失败移除）、引用预览、`@` 候选与仅 `@` 模式禁用发送提示、乐观发送与失败原 ID 重试、消息操作（引用回复/表情回应/编辑/撤回）、附件图片/视频/文件展示、输入状态提示、自己消息的已读人数、顶部搜索弹窗（本群/全部群聊，点击结果跳转并高亮消息）。

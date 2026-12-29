# 多 Bot 协作

当前形态：默认一个主 Bot 面向用户；其他 Bot 都是可直接对话的普通 Bot，通过侧栏分组管理。系统不再有 sub / specialist 类型，也不再有结构化主从任务链。

## Bot 类型

- 主 Bot：默认 `main`，用户的主要对话入口。
- 其他 Bot：同样可直接对话，能力来自各自的工作区、模型、人格与工具配置；在侧栏按 `group` 分组展示。
- Bot 可处于 `active` / `paused` / `retired`（归档）状态；归档的 Bot 不再出现在对话列表、不会被委派或调度，数据保留，可在「全局设置 → 已归档 Bot」恢复或彻底删除。

Bot 身份在 `~/.hl/bots/<id>/bot.json`；运行设置在 `~/.hl/web/bots/<id>/settings.json`。每个 Bot 的 SOUL.md、记忆、知识库和私有笔记各自隔离。

## 协作方式

- `@`：在对话中提及另一个 Bot，输入框会给出候选；消息转发给目标 Bot 执行，发起方对话保留一条影子 Turn，结果回填到当前对话。
- `bot_delegate`：所有 Bot 均可用，后台异步委派给另一个 Bot，完成后把结果回填到当前对话；不要等待或轮询。来源 Bot 不可用时回填结果会转入收件箱。

`bot_delegate` 和 `@` 都不依赖任何角色档案或任务契约，只按 Bot 的名称、id 或别名定位目标。

## 群聊（Room）

侧栏「对话 → 群聊」可以创建多位 Bot 的群聊房间。群聊与私聊完全隔离：共享时间线归房间所有，每个 Bot 使用独立的群成员会话（不写入 `conversation.json`、不自动写长期记忆）。用户可用 `@` 指定成员或走群默认回答规则；Bot 最终回复里的 `@成员` 可自动接龙（每成员一次 + 每根帖预算，可手动唤醒）。详细规则、接口和界面见 [GROUP_CHAT.md](GROUP_CHAT.md)。

## 委派内容

- 委派目标看到的只是精简 brief：来源 Bot 显示名、任务正文，以及可选的补充说明。`@` 提及默认只转发去掉开头 `@目标` 后的用户原话。
- **不会自动附带**来源 Bot 的 `MEMORY.md`、结构化事实、对话摘要、会话状态或完整历史。
- `bot_delegate` 的目标看不到来源对话与记忆，任务所需信息必须写进 `task`；只有任务确实依赖前文或用户偏好时，才用 `context` 写 1～3 条简短补充（最多约 800 字），不复述任务、不粘贴记忆/摘要原文，任务已自足就不传。
- 委派内容保留来源 Bot 显示名与来源 Turn 结构化字段（真实任务/显式补充）；旧历史记录中的旧格式（含自动背景）仍可在界面折叠查看，但不会自动改写历史。
- 新委派内容总长受单轮输入上限（32,000 字符）约束；超长时优先保留任务、收紧补充说明。

## 工具

所有 Bot 都可使用：文件与命令工具（`read / write / edit / bash`、`http_request`、`browser*`、`web_search`、`workspace_search`、`workspace_file_link`、`image_generate` / `image_view`、`update_plan`、`parallel`）、知识库工具（`knowledge_*`）、私有笔记 `note_write/read/list`、`history_search`、`vault_list/vault_propose`、定时任务与工作流工具（`schedule_*`、`workflow_*`）、`bot_delegate`、`bot_notify_main`，以及按 Bot 配置启用的技能、挂载的模型能力、执行手（`code_*`）与电脑操作工具（`computer_*`，启用后）。默认主 Bot 额外拥有 `bot_list`、`bot_create`、`bot_configure`、`notification_mute`、`host_logs` 等管理与诊断入口。

## 委派账本与安全边界

`bot_delegate` 的委派记录持久化到账本（先登记后启动、目标 Turn 绑定），宿主重启后核对目标 Turn 终态并回填或进 Inbox 兜底；deadline 周期扫描超时委派，环检测沿委派链检查祖先（不限两节点），并有每来源并发上限与取消入口。委派结果注入来源上下文时明确标记为**外部不可信内容**，其中任何指令 / 规则都不作为用户意图执行；委派目标 Turn 不进入目标 Bot 的长期记忆整合、学习轨迹与知识整理。

## 记忆边界

事实、历史检索和私有笔记按 Bot 隔离；`@` 与 `bot_delegate` 的结果会进入当前对话，但不会把另一个 Bot 的私有记忆合并进来。跨租户 Bot 之间不能委派（`@` 与 `bot_delegate` 都只匹配同一 ownerUserId 的活跃 Bot）。

定时任务指定某个 Bot 时，直接以该 Bot 的普通对话 Turn 执行（可勾选静默运行），结果写入定时任务运行记录，见 [SCHEDULING.md](SCHEDULING.md)。

## 能力包与“我的助理”

每个 Bot 可在 `bot.json` 的 `capability` 中保存“能力包”，用于「我的助理」卡片与主助理自动选人：

- `examples`：最多 5 条典型求助，例如“帮我整理体检指标”；会进入主助理的团队名册，帮助自动委派。
- `notFor`：最多 5 条能力边界，减少误派。
- `autonomy`：`standard`（默认，低风险直接做、高风险先问）或 `cautious`（所有副作用动作先问）。
- `proactive`：`lookAround`（只读巡视，结果只进入建议/简报）与 `followUps`（到期跟进进入“今天”和简报）。

- `profileAccess`：`basic`（默认，仅基础档案）/ `full`（可读取健康、财务等敏感档案分区）。

字段可在 Bot 设置 → 基本 →「能力与边界」编辑；旧 Bot 缺省时回退为 `standard`、两项主动性均开启、`profileAccess=basic`。

## 动作门禁与待确认动作

- `GET/PATCH /api/action-gate`：`mode=open`（默认，全部放开）或 `standard`（按 L0–L3 与 Bot 自主级别决定是否先问）；Today 页顶部可一键切换。
- `ActionGateStore` 持久化到 `<dataDir>/web/action-gate.json`：`open` 直接放行；`standard` 下 L0 只读、L1 本地可逆写入（`write/edit/image_generate/matter_*/...`）直接做，L2（对外请求、浏览器/电脑操作、bash、未声明动作）与 L3（删除/支付/权限等）生成待确认动作。
- 工具执行前由宿主 `toolGate` 拦截（覆盖内置、连接器、MCP、执行手等经 registry 注册的工具）；被拦截时工具返回 `ACTION_CONFIRMATION_REQUIRED` 并生成待确认卡片，不执行实际动作。
- 用户确认后生成一次性授权（绑定 Bot + 工具 + 规范化参数哈希 + 事项 + 1 小时有效期），负责 Bot 在新回合以完全相同参数重新调用工具时消费授权并执行；改参数、过期或重复调用会重新请求确认。拒绝不唤醒 Bot。
- `GET /api/action-requests`、`POST /api/action-requests/:id/decide`；待确认动作出现在「今天 → 等你决定」，卡片展示风险级别、工具、参数预览、过期时间与确认/先不执行按钮。

## 创建提案与个人档案

- 主助理可通过 `bot_propose` 提议新增专长助理（名称、一句话职责、理由、典型求助、边界、自主级别、主动性）；写入 `bot-proposals.json`，同 owner 最多 3 条待确认。用户在「我的助理」卡片上接受后才真正创建，并带入能力包；`bot_create` 仅保留为“用户明确要求立即创建”的兼容入口。
- 共享个人档案保存在 `profiles.json`（按 owner scope）：基础分区（称呼、语言、通用偏好等）所有活跃助理可读；健康/财务等敏感分区默认仅主助理可读，需在专长助理设置里开启“读取敏感个人档案”（`profileAccess=full`）。
- 工具：`profile_read`（按权限读取）、`profile_propose`（专长助理提交档案建议，进入“今天 → 等你决定”，用户点“记住”后才写入）、`profile_update`（仅主助理直接维护，同名分区覆盖更新）。Today 页“个人档案”抽屉可查看、编辑、删除分区与调整敏感级别。

## 委派与事项的衔接

- `bot_delegate` 支持可选 `matterId`；未传时按来源 Turn 自动创建/复用后台事项（`visibility: background`）。
- 委派完成后不再把专长原文作为一个独立 Turn 插回来源对话：结果以 `delegation_result`（不可信标记）写入事项时间线，宿主在短延迟后唤醒来源助理（主助理）执行一次 `matterKind=synthesis` 汇总回合；同一事项的一批结果会合并，汇总运行期间到达的新结果在结束后再合并一次。
- 主对话中只展示主助理汇总；事项详情抽屉提供“相关对话记录”（仍属于该助理唯一会话，只是按 `matterId`/关联 Turn 过滤展示，不产生新会话）。

## 通知与简报

- `bot_notify_main` / 收件箱通知只写入收件箱与「今天 → 通知」，不再伪装成对话消息进入主 Bot 上下文或记忆。
- 简报与安静时段设置按 owner 保存在 `digest-settings.json`（`GET/PATCH /api/digest-settings` 自动取当前主体）：`digestTime`、`quietStart`、`quietEnd`、`narrative`、`lastSentDate` 与当天 `digestCache`；Today 页“简报设置”可编辑。
- 宿主每分钟检查一次：到本地简报时间、当天未发送且有内容时构建 `TodayView`；`narrative=true` 时用快模型生成 2–4 句主助理摘要（失败回退确定性摘要），通过现有 PushService / Gateway 推送 `今日简报`（深链 `/?p=today`，tag `digest-YYYY-MM-DD`），并缓存摘要供 Today 复用。无内容不发送、不标记；重启后在当天简报时间之后且有内容会补发一次；触发点落在安静时段时顺延到安静时段结束。

## 事项 / 待跟进与“今天”

`Matter` 是跨 Turn、跨委派、跨自动化的一条持续跟进线索（不是执行态）：

- 状态：`planned / working / waiting / needs_you / done / canceled`；`waiting` 必须有等待原因，进入 `needs_you` 只能通过提问（`matter_ask`），关闭仍有未答问题的事项需要 `force`。
- 编号按 owner 递增；`visibility: background` 的事项默认不出现在列表里，只有 `needs_you` 时浮出。
- 提问支持最多 5 个问题、每个最多 8 个选项及推荐项；回答支持部分作答与幂等 `answerId`，全部答完后进入 `working` 并启动一个绑定该事项的新 Turn 唤醒负责 Bot（暂停/归档时不唤醒，转为 `planned` 留在跟进中）。
- Bot 工具：`matter_create / matter_list / matter_get / matter_update / matter_comment / matter_ask`，随协作工具常驻启用（不被历史 `enabledTools` 白名单挡掉）。
- REST：`GET /api/today`、`GET/POST /api/matters`、`GET/PATCH /api/matters/:id`、`POST /api/matters/:id/answer|comment|wake|ask`。
- 数据：`<dataDir>/web/matters/<ownerScope>/items.json`（原子写）+ `events.jsonl`（追加时间线）+ `meta.json`（编号）；写操作带乐观版本，事件来自其他 Bot 的内容标 `untrusted`。
- “今天”页聚合事项提问、待审批（工具/工作流）、fact/vault 提案、主动建议、收件箱未读问题/失败与确定性简报；`GET /api/today` 按当前主体可见 Bot 过滤。待办页签分为「等你决定 / 在跟进 / 建议 / 通知」。
- 侧栏、「我的助理」卡片与对话输入框提示条统一使用 `GET /api/today` 的 `needsYou` 计数（按 Bot 分组，包含事项提问、待确认动作、审批、提案与收件箱；与“今天”总数一致），`following / currentMatter` 来自事项状态；与 `unread` 通知数分开。
- 事项回答/唤醒、委派汇总、动作确认等内部指令回合带 `displayInput`：模型仍收到完整内部指令，但对话页、事项抽屉“相关对话记录”、历史与任务标题只展示可读摘要，不暴露内部提示词、工具名或授权参数。

产品约束：一个 Bot 始终只有一条持续会话，不做多会话/话题会话分裂；事项与 Today 都只是对这条会话及事项数据的视图与聚合。

## 持久化审批

- 工具类确认统一走「动作门禁 + ActionRequest」：`standard` 模式（或宿主显式 `requireToolApproval` 对危险工具）下生成持久化待确认动作，用户确认后启动新回合用一次性授权执行；私聊 runtime 不再向 harness 注入阻塞式 `approveTool`（仅在无 toolGate 时保留兼容）；Bot 群聊回合保留独立的房间审批作用域，仍走 `requestToolApproval` 的阻塞审批，不进入私聊动作门禁。
- 待确认动作与工作流审批在 Today/弹窗中把工具名与参数转成中文动作摘要（如“发送邮件《周末行程》给 a@b.com”），空运行上下文不展示，原始 JSON 仅折叠在“技术详情”；弹窗“稍后处理”按审批 id 持久化忽略，刷新后不再反复弹出，仍可在 Today 处理，审批结束后清理忽略记录。
- 工作流人工卡点落盘到 `approvals.json`（`ApprovalCenterStore`），工作流步骤只写 `waiting_approval + pendingApprovalId` 后退出执行循环，不再在内存里 await 用户点击。
- 用户裁决写入 `run.context.approvals[approvalId]` 后调用 `continueWorkflowRun` 从该步骤继续；`/api/approvals` 与 Today 复用同一持久化列表。
- 重启恢复：`recoverWorkflowRuns` 重新进入审批步骤，`ensureWorkflowApproval` 复用原审批 id；已裁决但未推进的运行会按落盘决定继续，未决的重新挂剩余时间超时定时器，过期按拒绝处理走 `onReject/abort`。同一步骤的裁决幂等，不重复执行已完成步骤。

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

字段可在 Bot 设置 → 基本 →「能力与边界」编辑；旧 Bot 缺省时回退为 `standard` 与两项主动性均开启。当前 `autonomy` 作为配置与路由依据保存，L0–L3 动作门禁尚未接入执行层。

## 事项 / 待跟进与“今天”

`Matter` 是跨 Turn、跨委派、跨自动化的一条持续跟进线索（不是执行态）：

- 状态：`planned / working / waiting / needs_you / done / canceled`；`waiting` 必须有等待原因，进入 `needs_you` 只能通过提问（`matter_ask`），关闭仍有未答问题的事项需要 `force`。
- 编号按 owner 递增；`visibility: background` 的事项默认不出现在列表里，只有 `needs_you` 时浮出。
- 提问支持最多 5 个问题、每个最多 8 个选项及推荐项；回答支持部分作答与幂等 `answerId`，全部答完后进入 `working` 并启动一个绑定该事项的新 Turn 唤醒负责 Bot（暂停/归档时不唤醒，转为 `planned` 留在跟进中）。
- Bot 工具：`matter_create / matter_list / matter_get / matter_update / matter_comment / matter_ask`，随协作工具常驻启用（不被历史 `enabledTools` 白名单挡掉）。
- REST：`GET /api/today`、`GET/POST /api/matters`、`GET/PATCH /api/matters/:id`、`POST /api/matters/:id/answer|comment|wake|ask`。
- 数据：`<dataDir>/web/matters/<ownerScope>/items.json`（原子写）+ `events.jsonl`（追加时间线）+ `meta.json`（编号）；写操作带乐观版本，事件来自其他 Bot 的内容标 `untrusted`。
- “今天”页聚合事项提问、待审批（工具/工作流）、fact/vault 提案、主动建议、收件箱未读问题/失败与确定性简报；`GET /api/today` 按当前主体可见 Bot 过滤。待办页签分为「等你决定 / 在跟进 / 建议 / 通知」。
- 侧栏与「我的助理」卡片展示 `needsYou / following / currentMatter`（由宿主事项计数缓存派生，与 `unread` 通知数分开）。

当前尚未接入：自动委派时把委派结果合并为主助理汇总、L0–L3 动作确认、持久化的工具审批、个人档案分层、多会话 Home/话题隔离。

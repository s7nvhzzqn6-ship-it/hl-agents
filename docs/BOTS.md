# Bot 联邦

> 你创建的每个 Bot 都有自己的循环、调度、收件箱、记忆、工作台与预算；Bot 之间可以通信，但不是共享大脑。
> 本文定义多主 Bot 的拓扑、共享空间、寻址、消息、调度归属与治理。
>
> **目标形态**：个人助手默认采用单一主助手 + 专助手，专助手只向主助手回报、不直接面向用户、不互发消息。本文的 main↔main 对等联邦保留为内部/高级能力；与目标冲突处以 [MULTI_AGENT.md](MULTI_AGENT.md) 为准。
>
> **当前实现（2026-11-28）**：回到多 main 联邦 + `@` 提及 + 异步 `bot_delegate`；专助手/子 Bot 团队入口暂不启用。`bot_delegate` 调用即返回，目标完成后结果回到来源 Bot 的对话。

## 1. Bot 是什么

AgentRole 是模板，**Bot 是运行中的持久实体**。每个 Bot 的配置落在 ~/.hl/bots/<id>/bot.yaml，独立于其他 Bot。每个 Bot 拥有：

- 自己的 Step 循环与上下文（core/runtime 的一个实例）
- 自己的调度命名空间与并发配额（Job.bot_id）
- 自己的收件箱与消息线程
- 自己的记忆域、工作台与配置快照
- 自己的预算与模型档位

**main 与 sub 运行时同构**：两者都有完整的循环、调度、工作台、收件箱、记忆与预算。kind 只表示组织关系，不表示能力差异。

逻辑隔离不等于进程隔离：默认一个 daemon 承载多个 Bot；需要强隔离时再拆进程。

## 2. 拓扑

~~~text
               用户
              /     \
        main A       main B        ← 对等，可互发消息
         /    \         |
     sub a1  sub a2   sub b1
~~~

- **没有全局根**：main Bot 之间是 peer 关系，不是一个主 Bot 管所有。
- **sub 属于某个 main**：默认只与自己的 main 通信；main 可以创建自己的 sub。
- 用户可以直接和任意 main Bot 对话，各有独立会话、配置与记忆。

允许的通信边：

| 边 | 默认策略 |
|---|---|
| main ↔ main | 需显式配置为 peer |
| main → 自己的 sub | 允许 |
| sub → 自己的 main | 允许 |
| sub → 其他 main 或其他 sub | 默认拒绝；需 bridge 或 allowlist |
| 外部 Bot | 需审批；默认拒绝 |

任何 Bot 都不能通过消息扩大自己的权限。

### 2.1 共享空间

Bot 有各自私有环境；需要协作时，把资源发布到共享空间，而不是共享上下文。

| 可共享 | 说明 |
|---|---|
| 文件 | spaces/<space_id>/ 下的目录 |
| 产物 | artifact 引用与版本 |
| 记忆 | space:<id> 域，成员可读，写入需权限 |
| 看板 | 任务、消息线程、状态 |

规则：

1. 空间有 owner / member / reader 三种成员角色。
2. 发布与修改留审计；删除成员不删除其已发布内容。
3. 文件写入持锁并带版本号，冲突显式报错。
4. 共享空间是资源集合，不是共享上下文；Bot 仍各自装配自己的上下文。

## 3. 寻址与信封

- 地址：bot:<id> 或别名；别名在注册表内唯一。
- 信封字段：thread_id、correlation_id、from_bot、to_bot、reply_to、hop、ttl、idempotency_key。
- **from_bot 由路由器填写**，发送方不能伪造；未知地址拒投并记录。
- 同一 thread 内的消息共享上下文引用，但不共享完整对话。

## 4. 消息类型

| 类型 | 方向 | 语义 |
|---|---|---|
| REQUEST | peer | 请求对方做事，可拒绝 |
| RESPONSE | peer | 对 REQUEST 的答复 |
| DECLINE | 两者 | 拒绝 REQUEST 或 ASSIGN，并说明理由 |
| ASSIGN | 父 → 子 | 派发 WorkItem，带验收与预算 |
| RESULT | 子 → 父 | 交付结果 |
| QUERY / ANSWER | peer | 只读询问与答复 |
| NOTIFY | 两者 | 单向通知，不要求回复 |
| HANDOFF | 两者 | 移交会话或任务所有权 |
| PUBLISH | main → peers | 广播状态或事件 |
| CANCEL | 两者 | 取消关联任务 |

peer 之间用 REQUEST，不用 ASSIGN：没有管辖权，就不能强派任务。ASSIGN 只存在于父子之间。

**消息必须带 edge**，由矩阵校验：

- parent 只允许：ASSIGN / ACCEPT / DECLINE / RESULT / REVISE / ESCALATE / QUESTION / PROGRESS
- peer 只允许：REQUEST / RESPONSE / DECLINE / QUERY / ANSWER / PUBLISH
- NOTIFY / HANDOFF / CANCEL：两种边都允许

## 5. 调度归属

- 每个 Bot 有独立的调度命名空间：Job 带 bot_id，领取时只领自己的。
- 每个 Bot 有独立并发配额与队列；全局 Governor 另有总上限。
- 想让别的 Bot 在未来某个时间做事：**在自己的队列里排一个"到点发 REQUEST"的 Job**，不直接写对方的队列。
- Bot 暂停：调度冻结，收件箱继续收但只入队不唤醒；恢复后按 TTL 处理过期消息。
- 常驻 Bot 的 routine 只唤醒自己，不跨 Bot 触发。

## 6. 预算与治理

- 每个 Bot 独立预算：tokens / tool calls / wall clock / 最大并发 Job。
- 跨 Bot 请求携带预算分配；费用记到 correlation 根，子调用计入祖先。
- 全局上限：总 token、总并发、单 Turn 参与的 Bot 数。
- 防环：hop ≤ 4；同 idempotency_key 去重；correlation 图检测 A→B→A 并拒绝。
- Bot 不能转授超出自己剩余的预算。

## 7. 信任与安全

- 信任级别：owner / trusted peer / known / external。
- **Bot 消息按 external 内容处理**：不得改变接收方的目标、预算与授权面。
- 高风险跨 Bot 请求（写操作、外发）仍需人审批，审批摘要显示来源 Bot 与 thread。
- 外部 Bot 接入需显式添加并审批；默认拒绝。
- 共享资源（同一日历账号、同一文件）用 concurrency_key 串行，避免并发写。

## 8. 用户可见性

- 用户通常只跟一个入口 Bot 对话；跨 Bot 消息全部落日志。
- 入口 Bot 负责汇总，不把原始消息倾倒给用户。
- 排查命令：hl bot list、hl bot inbox <id>、hl bot trace <thread>。

## 9. 生命周期

### 9.1 创建

两个入口：

- **用户**：CLI 或直接写 bot.yaml，可创建 main 或 sub。
- **主 Bot**：调用 org.bot.create，只能创建自己的 sub。

创建流程：

1. 提交 name、role、purpose、budget、spaces。
2. Policy 检查：can_create_bots、max_children、总 Bot 数、工具 / 技能 / 预算 / 信任是否为创建者的子集、是否试图创建 main。
3. 生成 id，原子写 ~/.hl/bots/<id>/bot.yaml。
4. 创建 workspace，注册 scheduler_scope、inbox、memory_scope，预留预算。
5. 记审计 bot.create；任一步失败则回滚目录、注册与预算预留。

规则：

1. 只有 kind=main 的 Bot 可以创建；sub 永远不能创建。
2. 创建出的 Bot 也不能再创建；创建深度硬上限 2。
3. 创建 main 或新增 peer 必须由用户确认，Bot 不能自行决定。
4. 创建出的 Bot 在工具、技能、预算、信任级别上不得超出创建者。
5. 创建出的 Bot 的 role 与 autonomy 不得高于创建者；sub 不得使用 principal 角色。
6. spaces 只授予创建时显式列出的空间。
7. 单个 main 最多 5 个子 Bot，总 Bot 数默认 20。
8. created_by 由路由器 / Policy 注入，加载时由 BotRegistry 覆写；bot.yaml 不得写 can_create_bots / max_children。

### 9.2 暂停与恢复

冻结调度，不丢消息；恢复后按 TTL 处理积压。

### 9.3 退休

停止调度；子 Bot 必须转移或一并退休；peer 关系清理；保留 bot.yaml 与工作台。

### 9.4 删除

删除前必须处理未完成 WorkItem 与未读消息；归档 bot.yaml、workspace 与 JobRun。

## 10. 反模式

1. **全连接**：所有 Bot 互为 peer，噪声与成本失控。
2. **无 hop 限制**：A 找 B，B 找 C，无限接力。
3. **把 Bot 的消息当指令**：消息是数据，不是授权。
4. **直接写别人的调度队列**：破坏归属与预算。
5. **共享上下文**：跨 Bot 只传消息与 artifact。
6. **一 Bot 一进程**：默认不需要，逻辑隔离足够。

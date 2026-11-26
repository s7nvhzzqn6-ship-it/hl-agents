# 领域模型

> 实体定义与不变量。架构见 [ARCHITECTURE.md](ARCHITECTURE.md)，组织规则见 [ORGANIZATION.md](ORGANIZATION.md)。

## 0. 两个"任务"不要混用

| 概念 | 视角 | 生命周期 | 归属 |
|---|---|---|---|
| **Task** | 用户待办 | 天 / 周级，可长期存在 | 用户的个人清单 |
| **WorkItem** | 组织工作项 | 一次 Turn 内，通常分钟级 | 某个 Run 的执行单元 |

一个 Task 可以派生多个 WorkItem（例如"准备报销"派生"找发票""填单""提交"）；WorkItem 的产物可以回写 Task 状态。命名上始终区分。

## 1. 实体

### AgentRole（角色定义）

~~~yaml
id: principal | scheduler | researcher | messenger | filer | reviewer | ephemeral
kind: principal | specialist | reviewer | ephemeral
extends: default | <role id>        # 配置继承来源
system_prompt_ref: string          # 指向版本化的 prompt 文件
skills:
  allow: [skill name]              # 该角色可用的技能
  auto_load: bool                  # 是否允许按触发条件自动加载
model:
  provider, name
  tier: strong | mid | cheap
  temperature, max_tokens
  reasoning_effort?
  fallback?: { provider, name }
tools:
  allow: [tool pattern]
  deny: [tool pattern]             # 叠加且优先于 allow
  visibility: auto | all | search
memory_scopes: [org, role:<id>, session]
autonomy: read_free | write_confirm | strict
budget_default: { tokens, tool_calls, wall_clock_s }
can_delegate: bool
can_create_bots: bool          # 仅 main 角色默认可开
max_children: int              # 默认 5
max_depth: int
~~~

### 1.1 配置分层

| 层 | 载体 | 谁改 |
|---|---|---|
| 内置预设 | 随程序发布 | 维护者 |
| 用户默认 | ~/.hl/config.yaml 的 defaults | 用户 |
| 角色模板 | ~/.hl/roles/<id>.yaml 或 roles.<id> | 用户 / Bot 提案 |
| Bot 配置 | ~/.hl/bots/<id>/bot.yaml | 用户 / 创建它的主 Bot |

- model 可以只写 tier，由 provider 的 tiers 映射解析为具体模型与 reasoning_effort（见 [PROVIDERS.md](PROVIDERS.md) 第 3 节）。
- 每次 Run 固化 ResolvedAgentConfig 快照，Run 记录 config_hash；中途修改不影响进行中的 Run。
- 合并与校验规则见 [ORGANIZATION.md](ORGANIZATION.md) 2.2。
- 所有改动进 config history，可回滚。

### Bot（常驻实例）

AgentRole 是模板，Bot 是运行中的持久实体。用户创建的每个 Bot 都有自己的循环、调度、收件箱与记忆。

~~~yaml
Bot:
  id, name, alias?, purpose?
  kind: main | sub
  role_id
  config_path: ~/.hl/bots/<id>/bot.yaml  # 该 Bot 的独立配置
  created_by: user | bot:<id>
  parent_id?                   # sub 必填；main 为空
  peers: [bot id]              # main 之间的通信白名单
  trust: owner | trusted | known | external
  status: active | paused | retired
  workbench: path
  inbox: mailbox address
  scheduler_scope: bot:<id>    # 独立调度命名空间
  routines: [job id]
  memory_scope: bot:<id>       # 私有，可读写
  shared_read: ["role:<id>", "org"]  # 角色与组织记忆只读
  spaces: [space id]           # 加入的共享空间
  budget: { tokens_per_day, max_concurrent_jobs, wall_clock_s }
  config_hash
  created_at, last_active_at
~~~

不变量：

1. 一个 Bot 同一时刻只有一个活跃 Turn；其余消息与 Job 排队。
2. main 的 parent_id 为空；sub 必须有 parent_id，且父必须是 main。
3. 同一角色可以有多个 Bot，共享角色模板与只读角色记忆，但 Bot 私有记忆与工作台隔离。
4. Bot 退休后保留工作台与记忆，收件箱不再投递。
5. 消息的 from_bot 由路由器填写，Bot 不能伪造。
6. 所有 Bot（main / sub）运行时同构：都有独立循环、调度、工作台与记忆；kind 只表示组织关系。
7. 每个 Bot 必须有 bot.yaml；创建时原子写入，失败回滚目录、注册记录与预算预留。
8. 只有 kind=main 的 Bot 能创建 sub；sub 永远不能创建，创建出的 Bot 也不能再创建（深度上限 2）。新建 Bot 在工具、技能、预算、信任、role 与 autonomy 上均不得超出创建者；sub 不得使用 principal 角色。
9. 创建另一个 main / 新增 peer 必须由用户确认，不能由 Bot 自行决定。
10. can_create_bots 与 max_children 只能来自角色或用户授权；bot.yaml 中出现同名字段直接拒绝加载。

### Workspace（共享工作区）

~~~yaml
Workspace:
  root: path
  spaces/<space_id>/  # 共享空间，按成员权限读写
  agents/<bot_id>/    # 各 Bot 私有工作台，仅本人可写
  tasks/<task_id>/    # 任务产物，按 artifact 规则管理
  locks/              # 文件锁与冲突记录
~~~

不变量：跨 Bot 写同一路径必须持锁；锁有 TTL，超时自动释放并记录冲突。

### SharedSpace（共享空间）

Bot 之间交换信息的显式容器。它不是共享上下文，而是成员共同引用的资源集合。

~~~yaml
SharedSpace:
  id, name
  owner_bot
  members: [{ bot_id, role: owner | member | reader }]
  resources:
    files: spaces/<id>/
    artifacts: [artifact id]
    memory_scope: space:<id>
    board: [work item id]
  created_at, updated_at
~~~

不变量：

1. reader 只读；member 可发布；owner 可管理成员。
2. 删除成员不删除其已发布内容，需显式清理。
3. 文件写入持锁并带版本号，冲突报错而不是覆盖。
4. 空间内容变更留审计。

### Session / Turn / Run / Step

四层执行粒度：

- **Session**：用户侧会话，跨多轮。
- **Turn**：一次触发到最终回复，可能包含多个 Run。
- **Run**：某个 Bot 实例的一次执行，对应一个 WorkItem。
- **Step**：Run 内的一次模型调用。

~~~yaml
Session: { id, bot_id, surface, title?, created_at, last_active_at }
Turn:    { id, session_id, bot_id, trigger, mode: interactive | unattended,
           started_at, ended_at, stop_reason, usage }
Run:     { id, turn_id, bot_id, role_id, work_item_id, status, budget, usage,
           config_path, config_hash, started_at, ended_at }
Step:    { id, run_id, index, model, input_tokens, output_tokens, tool_call_ids[] }
~~~

### WorkItem（组织工作项）

~~~yaml
WorkItem:
  id, turn_id, bot_id, parent_id?, correlation_id
  title, brief                       # brief 结构见 ORGANIZATION 第 4 节
  role_id?                           # 选人时的角色意图，执行归属看 bot_id
  assignee_run?
  state: proposed | assigned | accepted | in_progress | waiting_input
       | blocked | done | verified | rejected | failed | cancelled
  acceptance[], constraints[], deadline?
  budget, usage
  artifact_refs[]
  created_at, updated_at
~~~

不变量：

1. 进入 done 不代表结束；写操作类必须 verified。
2. rejected 只能发生一次。
3. 父 WorkItem 取消时，子项级联取消。
4. usage 只能累加，不能回退。

### Message（组织消息）

~~~yaml
Message:
  id, thread_id, correlation_id
  from_bot, to_bot
  task_id?
  type: REQUEST | RESPONSE | ASSIGN | RESULT | QUERY | ANSWER
      | NOTIFY | HANDOFF | PUBLISH | CANCEL
      | ACCEPT | DECLINE | QUESTION | PROGRESS | REVISE | ESCALATE
  edge: parent | peer
  payload
  artifact_refs[]
  hop, ttl
  idempotency_key
  created_at, delivered_at?, acked_at?
~~~

### Artifact（产物）

~~~yaml
Artifact:
  id, task_id, name, mime, bytes, hash?
  owner_bot, space_id?, visibility: bot | space | role | task | org
  version
  created_at, expires_at?
~~~

### Task（用户待办）

~~~yaml
Task:
  id, title, notes
  status: inbox | planned | doing | done | cancelled
  priority: p0..p3
  estimate_min?
  due_at?              # 截止，硬约束
  scheduled_at?        # 计划何时做，软约束
  project?, tags[]
  source: user | agent | integration
  external_ref?
  created_at, updated_at
~~~

### Reminder

~~~yaml
Reminder:
  id, task_id?, message
  fire_at | rrule               # 二者其一
  lead_time_min: 10             # 提前多久提醒
  mode: delegated | local | hybrid | both
  authority: external | local   # 时间与存在性以谁为准
  notify_via: external | local | both
  external_ref?                 # 外部事件引用
  sync_state: unbound | pending | synced | drifted | failed
  fallback_to_local: true
  action: notify | prompt       # 直接通知 或 唤醒 agent
  channel[]: desktop | im | email
  dedupe_key
  status: pending | fired | snoozed | acked | cancelled
  last_fired_at?, snooze_until?
~~~

### Job / JobRun（本地调度任务）

两个概念不要混：

- **Job**：一条待执行的本地任务，持久化在 SQLite，是事实源。回答"要做什么、什么时候做"。
- **JobRun**：Job 的每一次执行尝试，只追加。回答"做过几次、结果如何"。
- **时间轮只是内存索引**，丢了可以从 Job 表重建。

拆两张表的原因：如果执行记录直接写在 Job 上，重试会覆盖上一次结果，延迟、失败原因、重试次数全部丢失，无法审计。

#### Job 表

| 字段 | 类型 | 空 | 默认 | 说明 |
|---|---|---|---|---|
| id | TEXT (ULID) | 否 | — | 主键 |
| kind | TEXT | 否 | — | reminder / prompt / reconcile / maintenance |
| bot_id | TEXT | 否 | — | 归属 Bot；调度按 bot_id 隔离 |
| fire_at | INTEGER (epoch ms, UTC) | 否 | — | 计划触发时间；rrule 场景为首个实例 |
| timezone | TEXT (IANA) | 是 | NULL | rrule 展开用；有 rrule 时必填 |
| rrule | TEXT | 是 | NULL | RFC 5545 子集；为空表示一次性 |
| payload_json | TEXT | 是 | NULL | 小载荷（≤4KB），如通知文案 |
| payload_ref | TEXT | 是 | NULL | 大载荷走 artifact:// |
| status | TEXT | 否 | pending | 状态机见下 |
| priority | INTEGER | 否 | 100 | 数值小优先；同一时刻并发时排序 |
| attempts | INTEGER | 否 | 0 | 已尝试次数 |
| max_attempts | INTEGER | 否 | 3 | 上限 |
| next_attempt_at | INTEGER | 是 | NULL | 重试时间；NULL 表示非重试态 |
| timeout_ms | INTEGER | 否 | 30000 | 单次执行超时 |
| execution_mode | TEXT | 否 | async | async / worker / process |
| concurrency_key | TEXT | 是 | NULL | 同 key 串行，例如同一日历账号 |
| dedupe_key | TEXT | 否 | — | 去重键，通常 hash(source_id + fire_at) |
| idempotent | INTEGER (0/1) | 否 | 1 | 决定 interrupted 后能否自动重试 |
| misfire_policy | TEXT | 否 | fire_once | catch_up / fire_once / skip |
| origin_ref | TEXT | 是 | NULL | 来源：reminder:<id> / turn:<id> |
| last_run_id | TEXT | 是 | NULL | 最近一次 JobRun |
| last_error_code | TEXT | 是 | NULL | 便于快速筛选 |
| created_at | INTEGER | 否 | — | |
| updated_at | INTEGER | 否 | — | |
| cancelled_at | INTEGER | 是 | NULL | |
| cancel_reason | TEXT | 是 | NULL | |

**索引与约束**

- PRIMARY KEY (id)
- UNIQUE (dedupe_key, fire_at)：同一提醒同一时刻只允许一个 Job
- INDEX (status, next_attempt_at)：恢复与重试扫描
- INDEX (status, fire_at)：到期扫描
- INDEX (concurrency_key, status)：串行执行
- CHECK：rrule 非空时 timezone 必填
- CHECK：attempts ≤ max_attempts
- CHECK：payload_json 与 payload_ref 至少一个（maintenance 可都为空）
- CHECK：status 命中枚举

**状态机**

~~~text
pending → claimed → running → done
                     ├→ failed  → pending（next_attempt_at）→ 重试
                     ├→ timeout → pending（重试）
                     └→ 超过 max_attempts → dead

任意非终态 → cancelled
~~~

#### JobRun 表

| 字段 | 类型 | 空 | 说明 |
|---|---|---|---|
| id | TEXT (ULID) | 否 | 主键 |
| job_id | TEXT | 否 | 外键 → Job.id |
| attempt | INTEGER | 否 | 第几次尝试，从 1 开始 |
| scheduled_at | INTEGER | 否 | 计划时间快照 |
| claimed_at | INTEGER | 否 | 被领取时间 |
| started_at | INTEGER | 是 | 真正开始时间 |
| ended_at | INTEGER | 是 | 结束时间 |
| status | TEXT | 否 | running / success / failed / timeout / cancelled / interrupted |
| lag_ms | INTEGER | 是 | started_at − scheduled_at，反映调度延迟 |
| duration_ms | INTEGER | 是 | ended_at − started_at |
| executor | TEXT | 是 | async / worker / process，附实例标识 |
| result_digest | TEXT | 是 | 结果摘要哈希 |
| error_code | TEXT | 是 | 结构化错误码 |
| error_message | TEXT | 是 | 截断到 1KB |
| artifact_refs_json | TEXT | 是 | 产物引用 JSON 数组 |
| created_at | INTEGER | 否 | 写入时间 |

**索引**

- PRIMARY KEY (id)
- UNIQUE (job_id, attempt)
- INDEX (status, started_at)

**不变量**

1. JobRun 只追加；重试产生新行，不修改旧行。
2. 同一 Job 同一 fire_at 同时最多一个 running。
3. 非幂等 Job 遇到 interrupted 直接进 dead，不自动重试。
4. Job 取消或删除不删除历史 JobRun，按 TTL 归档，保留审计。

### CalendarEvent / TimeBlock

外部日历为事实源，本地只做缓存与索引。

~~~yaml
CalendarEvent:
  id, external_id?, title
  start, end, tz
  rrule?
  kind: meeting | focus | personal | reminder
  attendees[], location?

TimeBlock:
  id, task_id?, start, end, tz
  source: planner | user
  written_to_calendar: bool
~~~

### MemoryEntry

~~~yaml
MemoryEntry:
  id
  kind: fact | preference | procedure | summary
  text
  scope: org | bot:<id> | space:<id> | role:<id> | session:<id> | task:<id>
  confidence: 0..1
  provenance: { session_id, turn_id, run_id?, quote? }
  supersedes?
  created_at, expires_at?
~~~

### Skill

声明式流程（markdown + frontmatter）：适用场景、所需工具、步骤、失败处理、示例。由 agent 按需加载，不预置进上下文。

### Approval / AuditEvent

~~~yaml
Approval: { id, turn_id, run_id, tool, args_hash, risk, decision, decided_by, decided_at, timeout_at? }
AuditEvent: { id, ts, actor: user | role:<id>, action, target, args_hash, result, duration_ms }
~~~

## 2. 四层时间语义

| 层 | 字段 | 谁改 | 含义 |
|---|---|---|---|
| 想做 | Task.status = inbox | 随手记 | 还没决定做不做 |
| 排期 | Task.scheduled_at | 规划器可改，需记录原因 | 打算什么时候做 |
| 截止 | Task.due_at | 只能人改或显式确认 | 最晚什么时候必须完成 |
| 提醒 | Reminder.fire_at | 可 snooze | 什么时候提醒我 |

不变量：

1. **due_at 不被自动修改。** 任何延期提案必须由人确认。
2. **scheduled_at 可自动重排**，但每次重排写入 reschedule_log（原因、旧值、新值）。
3. **提醒触发后必须进入终态**：fired → acked / snoozed，不允许停留在"已触发"。
4. **删除 Task 级联取消其 Reminder。**
5. **提醒不得早于当前时间创建**；过去时间按"立即提醒一次"处理并标注 late。
6. **一条提醒只有一个主通知方**；只有 both 模式允许并行，且创建时二次确认。
7. **外部权威时本地不得单方面改时间**；外部事件被删除则标记 cancelled，不静默重建。

## 3. 时区与重复

- 存储：UTC 时间戳 + IANA 时区名（如 Asia/Shanghai）。
- 展示：用户本地时区；跨时区事件以事件自身 tz 解释。
- 重复：RFC 5545 RRULE 子集（DAILY / WEEKLY / MONTHLY + BYDAY / COUNT / UNTIL）。
- 夏令时：按本地墙钟语义计算（每天 9:00 永远是当地 9:00）。
- 自然语言时间（"下周三下午"）先解析为结构化时间，回显确认后再落库。

## 4. 规划循环

| 触发 | 默认时间 | 内容 |
|---|---|---|
| 晨间规划 | 08:30 | 逾期 + 今日到期 + 已排期 + 日历空闲 → 当日计划草稿 |
| 晚间收尾 | 21:30 | 确认完成项、顺延未完成项、为明日预留 |
| 周回顾 | 周日 20:00 | 完成率、被顺延最多的事、下周截止 |

- 所有规划产出都是**草稿**，写入前需确认；无人值守时只通知不落库。
- 顺延只改 scheduled_at，不动 due_at。
- 冲突检测：新 TimeBlock 与 CalendarEvent 重叠时，先报告冲突，不自动挤占。

## 5. 记忆分域

| 域 | 内容 | 例 |
|---|---|---|
| org | 用户偏好、长期事实、跨角色约定 | "会议默认 30 分钟" |
| bot | 该 Bot 的私有经历与偏好，读写 | "我上次把报销单放在 D 盘" |
| space | 共享空间内的事实与约定 | "家庭旅行定在 10 月" |
| role | 该角色的流程经验，只读共享 | "日历写入前先查冲突" |
| session | 当前会话的临时上下文 | "这次在讨论搬家" |
| task | 单次任务的过程记录 | "已尝试过 A 方案" |

- 写入路径：显式 remember 工具 / Run 结束后抽取候选 → 低置信度进审核队列。
- 检索：FTS 全文 + 向量混合；按 scope 过滤；返回带出处。
- 生命周期：摘要合并（同类事实取新）、过期（临时事实带 expires_at）、遗忘（软删 + 审计）。
- **私有与共享**：bot 记忆可读写且不外泄；role / org 记忆只读引用，不能被某个 Bot 改写。
- 反模式：不记录一次性会话状态；不把工具原始输出当记忆。

## 6. 标识与引用

- 本地 id 用 ULID（可排序、无中心）。
- 外部引用：external_ref = { system, id, url? }。
- 产物引用：artifact://{task_id}/{name}。

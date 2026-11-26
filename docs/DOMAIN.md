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
max_depth: int
~~~

### 1.1 配置分层

| 层 | 载体 | 谁改 |
|---|---|---|
| 内置预设 | 随程序发布 | 维护者 |
| 用户默认 | ~/.hl/config.yaml 的 defaults | 用户 |
| 角色覆盖 | roles.<id> | 用户 / 代理提案 |
| 实例覆盖 | AgentInstance.overrides | 用户 / 代理提案 |

- model 可以只写 tier，由 provider 的 tiers 映射解析为具体模型与 reasoning_effort（见 [PROVIDERS.md](PROVIDERS.md) 第 3 节）。
- 每次 Run 固化 ResolvedAgentConfig 快照，Run 记录 config_hash；中途修改不影响进行中的 Run。
- 合并与校验规则见 [ORGANIZATION.md](ORGANIZATION.md) 2.2。
- 所有改动进 config history，可回滚。

### AgentInstance（常驻代理实例）

AgentRole 是模板，AgentInstance 是运行中的实体。

~~~yaml
AgentInstance:
  id, name
  role_id
  status: idle | busy | paused | retired
  workbench: path                 # 该代理的专属目录（草稿、笔记）
  inbox: mailbox address
  routines: [scheduler id]        # 挂在该代理上的例行任务
  memory_scope: role:<id>
  created_at, last_active_at
~~~

不变量：

1. 一个常驻实例同一时间只处理一个 WorkItem。
2. 同一角色可以有多个实例，共享角色记忆，但工作台隔离。
3. 实例退休后保留工作台与记忆，收件箱不再投递。

### Workspace（共享工作区）

~~~yaml
Workspace:
  root: path
  shared/             # 所有代理可读，写入受权限约束
  agents/<name>/      # 各代理工作台，默认仅本人可写
  tasks/<task_id>/    # 任务产物，按 artifact 规则管理
  locks/              # 文件锁与冲突记录
~~~

不变量：跨代理写同一路径必须持锁；锁有 TTL，超时自动释放并记录冲突。

### Session / Turn / Run / Step

四层执行粒度：

- **Session**：用户侧会话，跨多轮。
- **Turn**：一次触发到最终回复，可能包含多个 Run。
- **Run**：某个代理实例的一次执行，对应一个 WorkItem。
- **Step**：Run 内的一次模型调用。

~~~yaml
Session: { id, surface, title?, created_at, last_active_at }
Turn:    { id, session_id, trigger, mode: interactive | unattended,
           started_at, ended_at, stop_reason, usage }
Run:     { id, turn_id, role_id, work_item_id, status, budget, usage,
           config_hash, started_at, ended_at }
Step:    { id, run_id, index, model, input_tokens, output_tokens, tool_call_ids[] }
~~~

### WorkItem（组织工作项）

~~~yaml
WorkItem:
  id, turn_id, parent_id?, correlation_id
  title, brief                       # brief 结构见 ORGANIZATION 第 4 节
  assignee_role, assignee_run?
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
  id, from, to, task_id, correlation_id
  type: ASSIGN | ACCEPT | DECLINE | QUESTION | PROGRESS | RESULT
      | REVISE | ESCALATE | CANCEL | NOTICE
  payload
  artifact_refs[]
  idempotency_key
  created_at, delivered_at?, acked_at?
~~~

### Artifact（产物）

~~~yaml
Artifact:
  id, task_id, name, mime, bytes, hash?
  owner_role, visibility: task | role | org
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

Reminder 的到点执行由 Job 承载；JobRun 是每次执行的不可变记录。

~~~yaml
Job:
  id, kind: reminder | prompt | reconcile | maintenance
  fire_at, rrule?
  payload_ref?                  # 大载荷走 artifact
  status: pending | claimed | running | done | failed | dead | cancelled
  attempts, max_attempts
  timeout_ms
  dedupe_key
  idempotent: bool
  created_at, updated_at

JobRun:
  id, job_id, attempt
  scheduled_at, claimed_at, started_at, ended_at
  status: success | failed | timeout | cancelled
  lag_ms, duration_ms
  result_digest?, error_code?, error_message?
  artifact_refs[]
~~~

不变量：

1. 同一 Job 同一 fire_at 同时只允许一个活跃 Run。
2. 非幂等 Job 在 interrupted 后不得自动重试，进 dead 等人工处理。
3. JobRun 只追加，不修改。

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
  scope: org | role:<id> | session:<id> | task:<id>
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
| role | 该角色的流程经验 | "日历写入前先查冲突" |
| session | 当前会话的临时上下文 | "这次在讨论搬家" |
| task | 单次任务的过程记录 | "已尝试过 A 方案" |

- 写入路径：显式 remember 工具 / Run 结束后抽取候选 → 低置信度进审核队列。
- 检索：FTS 全文 + 向量混合；按 scope 过滤；返回带出处。
- 生命周期：摘要合并（同类事实取新）、过期（临时事实带 expires_at）、遗忘（软删 + 审计）。
- 反模式：不记录一次性会话状态；不把工具原始输出当记忆。

## 6. 标识与引用

- 本地 id 用 ULID（可排序、无中心）。
- 外部引用：external_ref = { system, id, url? }。
- 产物引用：artifact://<task_id>/<name>。

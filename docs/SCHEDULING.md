# 双模式调度

> 回答一个具体问题：提醒到底交给外部日历（飞书等），还是本地自己管？
> 结论：**不是两套系统，而是一套 Reminder + 可切换的权威源与通知通道。**

## 1. 核心抽象

| 维度 | 取值 | 含义 |
|---|---|---|
| authority | external / local | 时间与存在性以谁为准 |
| notify_via | external / local / both | 谁负责把提醒送到人 |
| action | notify / prompt | 到点直接通知，还是唤醒 agent 处理 |

模式只是这两个维度的预设组合，底层只有一套 Reminder 与一套对账逻辑。

## 2. 四种模式

| 模式 | authority | notify_via | 适合 | 主要风险 |
|---|---|---|---|---|
| delegated 托管 | external | external | 有参会人的会议、跨端日程 | 依赖 token 与网络；本地不知道是否送达 |
| local 自管 | local | local | 个人待办、专注块、私事 | 只在装有 daemon 的设备上提醒 |
| hybrid 兜底 | external | external + local fallback | 重要会议 | 需要健康检查与对账 |
| both 双通知 | external | both | 极重要且接受重复提醒 | 重复打扰，默认关闭 |

默认策略：

- 有参会人 / 需要别人也看到 → delegated
- 只要自己知道 → local
- 重要会议（面试、签约、赶飞机）→ hybrid
- both 必须显式开启，并在创建时提示"会收到两次提醒"

## 3. 数据模型

Reminder 增加调度语义字段（完整定义见 [DOMAIN.md](DOMAIN.md)）：

~~~yaml
Reminder:
  id, task_id?, message
  fire_at | rrule
  lead_time_min: 10
  mode: delegated | local | hybrid | both
  authority: external | local
  notify_via: external | local | both
  external_ref?: { system, id, url }
  sync_state: unbound | pending | synced | drifted | failed
  fallback_to_local: true
  action: notify | prompt
  dedupe_key: hash(reminder_id + fire_at)
~~~

不变量：

1. 一条提醒只有一个**主通知方**；只有 both 允许并行。
2. authority=external 时，本地不得单方面改时间，只能提交变更并等待外部确认。
3. 外部事件被删除 → 本地标记 cancelled，不静默重建。

## 4. 创建流程

**delegated**

1. 解析时间并回显确认。
2. 经 skill 调用飞书/日历 MCP 创建事件，携带幂等键。
3. 成功 → 存 external_ref，sync_state=synced，不再创建本地提醒任务。
4. 失败 → sync_state=failed；若 fallback_to_local，则创建本地提醒并告知"日历写入失败，已改为本地提醒"。

**local**

1. 只写本地 Reminder，由调度器到点触发。
2. 可选镜像到日历（authority 仍为 local）：写入成功存 external_ref，冲突时本地优先但必须报告。

**hybrid**

1. 先按 delegated 创建外部事件。
2. 到点前 T-lead 检查 sync_state 与外部可达性；只有"外部不健康"时才由本地补发，避免双提醒。
3. 每 15 分钟对账一次。

## 5. 触发路径

| action | 路径 | 是否消耗模型 |
|---|---|---|
| notify | Reminder → Notifier → 桌面 / IM | 否 |
| prompt | Reminder → Trigger → agent Turn | 是 |

默认 notify。只有需要 agent 做事（例如"提醒我时顺便把会议纪要模板发我"）才用 prompt。这样日常提醒零 token。

## 6. 对账

- 时机：daemon 启动、每 15 分钟、每次触发前。
- 范围：未来 30 天 + 过去 1 天的外部事件。
- 比对：时间、标题、取消状态、参会人。
- 漂移处理：
  - authority=external → 以外部为准，更新本地并通知"日程已改到 X"。
  - authority=local → 以本地为准，把变更推回外部；推不动则报告冲突。
- 外部事件消失 → 标记 cancelled，询问是否重建，不自动重建。

## 7. 通知归属与去重

1. delegated：本地不排通知任务，只排对账任务。
2. hybrid：本地兜底任务在触发时先检查外部健康度；健康则静默跳过。
3. both：允许并行，创建时必须二次确认。
4. 同一 dedupe_key 在 10 分钟内只投递一次。
5. 外部创建使用幂等键；超时重试前先按幂等键搜索，避免重复建会。

## 8. 失败处理

| 故障 | 处理 |
|---|---|
| MCP / 网络不可用 | 标记 degraded；有兜底则本地提醒；指数退避重试 |
| token 过期 / 401 | 暂停该绑定，提示重新授权；期间走本地兜底 |
| 外部事件被删 | 标记 cancelled，询问是否重建 |
| 创建超时但实际成功 | 重试前按幂等键查询，命中则复用 |
| 本机离线 | local 模式无法提醒；delegated 不受影响（由外部发） |

## 9. 配置

~~~yaml
scheduling:
  default_mode: local
  meeting_mode: delegated
  important_mode: hybrid
  lead_time_min: 10
  fallback_to_local: true
  reconcile_interval_min: 15
  dedupe_window_min: 10
~~~

## 10. 与 skills / MCP 的关系

- **飞书、日历是 MCP server**，提供 create/update/cancel/list 等工具。
- **skill 是流程编排**：例如"创建飞书会议"= 查空闲 + 建事件 + 邀参会人 + 设提醒。
- 调度语义（权威源、通知归属、对账）不进 skill，全部由 ScheduleService 负责。skill 只回答"怎么在飞书上把会建对"。

## 11. 实施顺序

1. P2：Reminder 模型、local 模式、Notifier、ScheduleService 接口与对账骨架。
2. P3：接入飞书日历 MCP，启用 delegated 与 hybrid。
3. 对账与幂等先于托管模式上线，否则会出现重复建会与幽灵提醒。

本地引擎的实现（时间轮、执行器、JobRun 日志、崩溃恢复）见 [TIMER.md](TIMER.md)。

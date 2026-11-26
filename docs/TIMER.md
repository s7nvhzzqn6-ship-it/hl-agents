# 本地调度引擎：时间轮与执行器

> Scheduler 的执行内核。只管一件事：**到点可靠地把任务交给执行器，并把结果记全。**
> 上层语义（托管 / 自管 / 兜底）见 [SCHEDULING.md](SCHEDULING.md)。

## 1. 为什么不是"每个任务一个线程"

Node 没有 Java 那种廉价线程。每个 worker_threads 都有独立 V8 堆（约 10–30MB），启动要几十毫秒。按任务创建 worker，几百个提醒就能把内存吃光。

正确的映射：

| 你的设想 | Node 落地 |
|---|---|
| 时间轮 | 时间轮（1 小时）+ 远期最小堆 |
| 每个任务创建线程执行 | 有界并发执行器：I/O 走事件循环，CPU 密集走固定 worker 池，不可信命令走子进程 |
| 返回结果 | JobRun 记录 + artifact 引用 |
| 日志 | EventLog 追加 + 结构化字段 |

任务之间的隔离靠 **AbortSignal + 超时 + 独立上下文**，不靠一任务一线程。

## 2. 结构：时间轮 + 远期堆

~~~text
             tick = 1s
                │
   ┌────────────▼─────────────┐
   │  Wheel: 3600 slots (1h)  │  fire_at - now <= 1h
   └────────────┬─────────────┘
                │ 每 tick 把堆头搬进轮子
   ┌────────────▼─────────────┐
   │  Min-Heap: > 1h          │  远期任务
   └──────────────────────────┘
~~~

- 插入：1 小时内进轮子（O(1)），否则进堆（O(log n)）。
- 每 tick：推进一格，取到期任务；同时检查堆头，进入 1 小时窗口就搬进轮子。
- 不用多层轮级联，避免 Kafka 式层级维护的复杂度；个人助手量级用"轮 + 堆"足够。
- 轮子是内存索引，**不是事实源**；事实源在 SQLite 的 Job 表。

## 3. 任务生命周期

~~~text
pending → claimed → running → done
                    ├→ failed → (retry) pending
                    ├→ timeout → (retry) pending
                    └→ dead（超过重试上限）
cancelled 为终态
~~~

- claim 用事务 + 乐观版本号，避免多进程重复领取。
- 执行前写 claimed_at，执行中写 started_at，结束写 ended_at。
- 同一 Job 同一 fire_at 只允许一个活跃 Run。

## 4. 执行器

| 项 | 默认 | 说明 |
|---|---|---|
| 并发 | 4 | 有界，超出排队 |
| 队列上限 | 1000 | 满了记 backpressure，不丢任务 |
| 单任务超时 | 30s | 到点 AbortSignal，标记 timeout |
| 重试 | 3 次 | 仅 retryable；指数退避 + 抖动 |
| 隔离 | async | CPU 密集切 worker 池（默认 2），shell 走子进程 |

执行模式：

- **async**（默认）：I/O 任务（通知、HTTP、MCP 调用）直接在事件循环里跑，成本最低。
- **worker**：解析大文件、加密、嵌入等 CPU 密集任务，进固定大小的 worker 池。
- **process**：不可信 shell、第三方 CLI，进子进程，带工作目录与超时限制。

任务自己声明所需模式；执行器不允许任务临时创建新的 worker。

## 5. 日志：JobRun 与事件

每个任务每次执行都写一条 JobRun：

~~~yaml
JobRun:
  id, job_id, attempt
  scheduled_at, claimed_at, started_at, ended_at
  status: running | success | failed | timeout | cancelled | interrupted
  lag_ms            # 实际触发 - 计划触发
  duration_ms
  executor          # async / worker / process + 实例标识
  result_digest     # 结果摘要哈希
  error_code?, error_message?
  artifact_refs_json[]
~~~

对应 EventLog 事件：

- job.scheduled / job.claimed / job.start
- job.result / job.error / job.timeout / job.retry / job.dead
- job.backpressure / job.cancelled

大结果进 artifact，JobRun 只留摘要与引用。**任务耗时、延迟、重试次数、失败原因**都能从日志还原。

## 6. 崩溃恢复与时钟

- 启动时从 Store 载入 pending / claimed / running：
  - pending 重新入轮；
  - claimed / running 标记 interrupted，按幂等性决定重试或进 dead。
- 每次 tick 以墙钟为准；系统休眠唤醒后，把过期任务一次性补齐，标注 lag，不重复触发。
- 定时使用单调时钟计算间隔，墙钟计算绝对时间，避免 NTP 校时导致漂移。

## 7. 与通知的关系

- action=notify 的提醒：Job 执行就是 Notifier.send，不经过模型，零 token。
- action=prompt 的提醒：Job 执行产生一个 Trigger，交给 agent Turn。
- delegated 模式：本地不排通知 Job，只排 reconcile Job。

## 8. 配置

~~~yaml
scheduler:
  tick_ms: 1000
  wheel_slots: 3600
  max_concurrency: 4
  queue_limit: 1000
  job_timeout_ms: 30000
  max_attempts: 3
  worker_pool_size: 2
  catch_up_on_wake: true
~~~

## 9. 测试

| 场景 | 断言 |
|---|---|
| 10 万定时器 | 插入/推进在可接受耗时内，内存可控 |
| 时钟前跳 / 后跳 | 过期任务只补一次，lag 正确 |
| 进程崩溃 | 重启后 running 转 interrupted，幂等任务重试 |
| 队列打满 | 记 backpressure，任务不丢 |
| 超时 | AbortSignal 生效，状态为 timeout |
| 重复 tick | 同一 Job 不会被执行两次 |

## 10. 与 ScheduleService 的分工

- ScheduleService：决定"这条提醒用什么模式、谁是权威源、要不要对账"。
- Scheduler：决定"这个 Job 什么时候、以什么并发、在哪个隔离级别执行"。
- Executor：真正跑，并把 JobRun 写全。

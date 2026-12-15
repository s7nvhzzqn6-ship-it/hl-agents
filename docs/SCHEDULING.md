# 定时任务

本地自管定时任务：单 JSON 存储（schemaVersion 2）、15 秒 tick、cron 表达式与文件 / webhook 事件触发；外部日历、提醒 / 截止语义分离、时间轮与 JobRun 执行器均未实现。

## 数据

落盘：`~/.hl/web/scheduled-tasks.json`，0600 原子写。任务字段：id、name、prompt、workflowId、botId、enabled、silent、repeat、time、weekday、endDate、trigger、notifications、nextRunAt、lastRunAt、createdAt、updatedAt，以及 runs 数组。runs 最多保留 100 条，超出裁掉最旧的。`prompt` 与 `workflowId` 二选一。

重复规则：

- `once`：只执行一次，触发后 `enabled=false`。
- `daily`：每天在 `HH:mm` 执行。
- `weekly`：每周在指定星期执行，weekday 为 0（周日）到 6（周六）。
- `cron`：5 段表达式（分 时 日 月 周），按宿主本地时区；`time` 可省略，`endDate` 仍生效。
- `endDate` 可选，格式 `YYYY-MM-DD`；超过截止日期后没有未来触发。

事件触发用 `trigger` 字段，与重复规则互斥（存在时 `nextRunAt = 0`）：

- `file`：`paths` 为 1..20 个绝对路径，必须在工作区内；`events` 可选 `add/change/unlink`，`debounceMs` 默认 1000、上限 60000。Windows/macOS 递归监视，Linux 只监视指定目录本身。
- `webhook`：`POST /api/triggers/webhook/:id`，token 通过 `X-HL-Trigger-Token` 或 `?token=` 传入；只存哈希，明文创建/轮换时返回一次。建议带 `X-HL-Event-Id`，5 分钟内重复事件不会重复执行。

事件内容通过 `{{event.type}}`、`{{event.path}}`、`{{event.payload}}` 注入 prompt；敏感串会被替换为 `[REDACTED_SENSITIVE_PAYLOAD]`。

时间按宿主本地时区计算。校验失败（名称 / 指令为空、botId 非法、时间格式错误、weekday 越界、没有未来触发点）直接拒绝写入。

## REST 接口

```text
GET    /api/scheduled-tasks
POST   /api/scheduled-tasks
PATCH  /api/scheduled-tasks/:id
DELETE /api/scheduled-tasks/:id
POST   /api/scheduled-tasks/:id/run
POST   /api/scheduled-tasks/:id/webhook-token
POST   /api/scheduled-tasks/preview
POST   /api/triggers/webhook/:id
GET    /api/scheduled-tasks/bots
```

`/bots` 返回所有可对话 Bot；普通 `/api/bots` 也返回所有 Bot 摘要。

## 执行

1. `BotManager` 每 15 秒扫描 `enabled && nextRunAt <= now` 的任务。
2. 先把 `nextRunAt` 按「现在」推进到下一次未来触发并持久化，再执行；重启或重复 tick 不会重复触发，也不会一次补跑多个历史触发点。
3. 错过的触发点：24 小时内补跑一次，运行记录带 `delayedByMs` 并在界面显示延迟；超过窗口只记一条 `missed`（`MISSED_WINDOW`），不调用模型。一次性任务触发后停用。
4. 加载时把仍在窗口内的过期 `nextRunAt` 保留给 tick 补跑；窗口外的直接排下一次并记 `missed`。
5. 对目标 Bot 调用 `startTurn`，结果写入其对话与运行记录；`silent: true`（界面「静默运行」）的任务使用静默 Turn，结果只保留在运行记录里、不出现在任何对话窗口，适合配合 `bot_notify_main` 只在有新情况时提醒主 Bot。
6. Bot 忙或执行失败记为一次失败运行，不阻断后续调度。
7. 终态后按 `notifications` 派发桌面 / connector / skill 通道；投递结果写入运行记录，通道失败不影响任务终态。详见 `CONNECTORS.md`。

加载时重算未来 `nextRunAt`；残留的 `running` 记录标为 `interrupted`。有运行中记录时禁止删除任务；写操作串行化，避免并发 PATCH 覆盖。

## 界面与 Bot 工具

从顶栏「更多」菜单进入「定时任务」页，支持全部 / 运行中 / 已暂停筛选、搜索、启停、立即运行、编辑弹窗与运行记录（定时任务 / 运行记录两个标签）。新建任务自动归属创建时所在的 Bot，无需选择；编辑旧任务沿用原 Bot；列表与运行记录按 `botId` 查询参数在服务端过滤，只返回当前 Bot 的数据（指向工作流的任务按工作流归属判定）。模型跟随 Bot 配置，不单独覆盖。可勾选「静默运行」并配置通知通道。保存、启停与删除后通过 `scheduled.changed` 事件刷新多标签页。

Bot 也可通过 `schedule_create` / `schedule_list` / `schedule_update` / `schedule_toggle` / `schedule_delete` 管理定时任务（支持 `silent` 参数），通过 `workflow_create` / `workflow_list` / `workflow_update` / `workflow_toggle` / `workflow_run` / `workflow_delete` 管理工作流；两者都自动归属当前 Bot。

## 工作流触发

定时任务 / 事件触发器可以把执行内容设为工作流（提供 `workflowId`，与 `prompt` 二选一）。工作流本身是独立于 Bot 会话的固定流程，定义保存到 `~/.hl/web/workflows.json`，步骤为 `agent / condition / approval / notify / wait`；条件分支由宿主按安全表达式求值，不由模型决定拓扑。定义记录创建时所在的 Bot（`botId`），Bot 步骤默认继承该 Bot，旧定义缺少该字段时按步骤自身 `botId` 归属与执行。工作流列表、运行记录与全局搜索按 `botId` 过滤，只显示当前 Bot 的流程。每次运行保存 `definitionSnapshot`，编辑定义不影响在途实例。

相关接口：`/api/workflows`、`/api/workflows/:id/run`、`/api/workflow-runs`、`/api/workflow-runs/:id/retry`；审批复用 `POST /api/approvals/:id`。人工卡点超时默认 24 小时，重启后重发审批事件；等待步骤按 `resumeAt` 恢复，`running` 步骤标记为 `interrupted` 后可手动重试。

测试：`tests/unit/scheduled-tasks.test.ts`、`tests/e2e/scheduled-tasks.test.ts`、`tests/unit/workflow.test.ts`、`tests/e2e/workflows.test.ts`。
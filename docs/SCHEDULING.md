# 定时任务

当前只有本地自管定时任务：单 JSON 存储、15 秒 tick；外部日历、提醒 / 截止语义分离、时间轮与 JobRun 执行器均未实现。

## 数据

落盘：`~/.hl/web/scheduled-tasks.json`，0600 原子写。任务字段：id、name、prompt、botId、enabled、repeat、time、weekday、endDate、nextRunAt、lastRunAt、createdAt、updatedAt，以及 runs 数组。runs 最多保留 100 条，超出裁掉最旧的。

重复规则：

- `once`：只执行一次，触发后 `enabled=false`。
- `daily`：每天在 `HH:mm` 执行。
- `weekly`：每周在指定星期执行，weekday 为 0（周日）到 6（周六）。
- `endDate` 可选，格式 `YYYY-MM-DD`；超过截止日期后没有未来触发。

时间按宿主本地时区计算。校验失败（名称 / 指令为空、botId 非法、时间格式错误、weekday 越界、没有未来触发点）直接拒绝写入。

## REST 接口

```text
GET    /api/scheduled-tasks
POST   /api/scheduled-tasks
PATCH  /api/scheduled-tasks/:id
DELETE /api/scheduled-tasks/:id
POST   /api/scheduled-tasks/:id/run
GET    /api/scheduled-tasks/bots
```

`/bots` 返回主 Bot 与专助手；普通 `/api/bots` 只返回主 Bot 摘要。

## 执行

1. `BotManager` 每 15 秒扫描 `enabled && nextRunAt <= now` 的任务。
2. 先把 `nextRunAt` 推进到下一次并持久化，再执行；重启或重复 tick 不会重复触发。
3. 错过的历史时刻不补跑，只排下一次未来触发；一次性任务触发后停用。
4. 主 Bot：调用 `startTurn`，结果写入其对话与运行记录。
5. 专助手：创建内部 Task（goal = prompt，acceptance 非空），以 taskId 启动 Turn，等待 `task_report`；结果写入运行记录，不注入主对话。
6. Bot 忙或执行失败记为一次失败运行，不阻断后续调度。

加载时重算未来 `nextRunAt`；残留的 `running` 记录标为 `interrupted`。有运行中记录时禁止删除任务；写操作串行化，避免并发 PATCH 覆盖。

## 界面

侧栏「定时任务」页支持全部 / 运行中 / 已暂停筛选、搜索、启停、立即运行、编辑弹窗与运行记录。编辑弹窗可指定 Bot；模型跟随所选 Bot 配置，不单独覆盖。保存、启停与删除后通过 `scheduled.changed` 事件刷新多标签页。

测试：`tests/unit/scheduled-tasks.test.ts` 与 `tests/e2e/scheduled-tasks.test.ts`。
# 真实任务（07/08 类多步骤设备测试）验证清单

自动化回归覆盖了协议与状态机（`tests/unit/runtime-delegate-budget.test.ts`、`tests/unit/delegate-task.test.ts`、`tests/unit/background-jobs.test.ts`）；
以下步骤用于在真实模型与真实测试环境上复验“会委派、不误拦、能收尾”。

## 前置

- 主模型与执行模型分开配置（模型设置 → 执行模型选一个更快的 Flash 类模型）；若两者相同，只验证流程不验证成本收益。
- 开启日志采集：`tmp/` 或宿主日志中关注以下结构化事件：
  - `subagent.start` / `subagent.finish`：确认 worker 使用执行模型、步数与耗时；
  - `subagent.auto_continue`：预算耗尽自动续跑；
  - `runtime.delegate_required`：直接执行预算硬拦截；
  - `runtime.delegate_recovery_nudge`（`attempt` 1/2）：子任务未完成后强制主模型继续；
  - `subagent.background_failed` / `web.job.background_deliver_failed`：后台结果交付异常。
- 任务要求与 07/08 类似：多用户/多表/多设备、需先清场再逐步验证、会产生大量日志/命令输出。

## 验收标准

1. **及时委派**：主模型直接执行非只读命令 ≤ 6 次，出现 `runtime.delegate_required` 后改用 `delegate_task(mode="execute")`；不得再连续几十轮直接 bash 跑完。
2. **只读检查不误拦**：前期只读检索/查看（`grep/ls/read` 等）不会触发 `DELEGATE_REQUIRED`。
3. **阶段化**：子代理返回摘要后主模型有思考/核对再派发下一阶段；后台任务在完成前不提前结束回合。
4. **异常自动调整**：让子任务返回 `blocked`/`budget`/`error`（例如去掉权限或缩小范围制造预算耗尽），应看到最多 2 次 `delegate_recovery_nudge`、必要时 `subagent.auto_continue`，主模型调整后任务完成而非直接收尾。
5. **并行范围隔离**：同一回复派发两个互不重叠 `writeScopes` 的 execute 子任务，均成功且未互相覆盖；越界写返回 `WRITE_SCOPE_VIOLATION`。
6. **后台通知/恢复**：`job_start` 长任务完成后自动出现结果并继续对话；重启宿主后未完成任务出现「自动恢复：后台子任务中断」或未通知 job 的补发结果。
7. **能力缺口→技能草稿**：同类失败重复出现后学习页出现待确认技能草稿，可编辑/发布/忽略；helper 脚本资产能附带进草稿。
8. **审批流**：worker 触发需确认动作时归属于主回合，批准后同一 worker 能继续执行成功；未批准前不执行。
9. **界面**：后台任务面板可见并能取消；子代理卡片实时显示步骤与文字流；护栏拦截显示黄色警告而非红色故障；上下文预算实时刷新。

## 自动化前置检查

```bash
pnpm check
pnpm check:next
pnpm test:unit
pnpm exec vitest run --project e2e tests/e2e/web/agent-events.test.ts tests/e2e/web/background-learning-api.test.ts
```

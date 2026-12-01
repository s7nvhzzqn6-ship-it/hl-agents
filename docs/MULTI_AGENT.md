# 多 Bot 协作

当前形态：默认一个主 Bot 面向用户，专助手通过结构化任务接收工作。代码仍保留多 main Bot 与 `@` 直连作为过渡能力，但专助手不能直接作为普通 Turn 执行。

## Bot 类型

- main：面向用户，负责澄清、拆解、选人、验收与汇总。
- sub：专助手，由 `SpecialistProfile` 描述 domain、capabilities、tools、memoryScope、mayWriteSharedFacts；`mayContactUser` 与 `mayContactSpecialists` 固定为 false。

Bot 身份在 `~/.hl/bots/<id>/bot.json`；运行设置在 `~/.hl/web/bots/<id>/settings.json`。专助手的 SOUL.md、记忆、知识与私有笔记各自隔离。

## 工具

主 Bot：`task_specialists`、`task_list`、`task_detail`、`task_assign`、`task_resume`、`task_followup`、`task_switch`。`bot_delegate` 仍存在，但不是默认协作入口。

专助手：`task_report`、`ask_coordinator`、`note_write/read/list`、`knowledge_list/search/maintenance/read/write`、`vault_list/propose`。完成时必须用 `task_report` 回报。

## TaskBrief 与 TaskResult

`TaskBrief` 包含 taskId、assigneeId、domain、goal、acceptance、materials、constraints、doNot、deadline、priority、memoryScope、followUpOf、createdAt。`TaskResult` 的 status 只能是 `succeeded / failed / needs_user`，并带 summary、deliverables、caveats、factsToRemember、userDecisionsNeeded、nextSuggested。

任务状态：`draft → assigned → running → succeeded / failed / needs_user / cancelled`。

## 执行流程

1. 主 Bot 先用 `task_specialists` 选人、`task_list` 查重，再用 `task_assign` 提交完整 TaskBrief。domain 必须与专助手档案一致。
2. `TaskStore` 持久化任务并要求 acceptance 非空；执行 Turn 携带 taskId，以内部任务上下文启动。
3. `startTurn` 拒绝没有 taskId 的专助手直连；专助手只能通过 `task_report` 回报。
4. `needs_user` 的任务由主 Bot 用 `task_resume` 带回用户决定；未结案补充用 `task_followup`；换领域用 `task_switch`，保留 `followUpOf`。
5. 结果通过 `task.changed` 事件回写 UI；caveats 与 userDecisionsNeeded 由主 Bot 原样转告用户。

## 记忆边界

- 事实与历史检索按专助手的 `memoryScope` 过滤，越界事实提案不会落库。
- `factsToRemember` 进入待审核队列；接受后写入主 Bot 事实库，后续任务按 scope 合并读取，共享事实覆盖同键私有值。
- 专助手私有笔记只落在自己的 `notes/` 目录，不进入共享事实或用户可见记忆。

任务记录位于 `~/.hl/web/tasks/`。定时任务指定专助手时复用同一内部任务契约，但结果写入定时任务运行记录，不注入主对话，见 [SCHEDULING.md](SCHEDULING.md)。
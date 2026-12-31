# 自适应主从 Agent 与执行子代理

本文说明「思考模型 / 执行模型」自适应分工、执行子代理（`delegate_task`）、后台任务、技能资产、能力缺口与相关门禁/预算规则。目标是**简单任务主模型直接完成，复杂或高噪声任务交给子代理隔离上下文并提速**。

## 1. 模型分工与配置

- **思考模型**：Bot 自己选择的默认模型，负责理解需求、制定计划、简单任务直接执行、验收结果和最终答复。
- **执行模型**：全局模型设置里的「执行模型」（底层字段 `fastModel`，模型池条目名）。
  - 留空：不启用子代理分工，所有工作由默认模型完成。
  - 已配置且条目存在：注册 `delegate_task`，子任务由执行模型运行。
  - 推荐选择更快/更便宜的 Flash 类模型；如果执行模型与默认模型相同，只获得上下文隔离和阶段化收益，不会降低模型费用。
  - 执行模型条目被删除或失效时自动回退单模型行为，并记录 `runtime.execution_model_missing`。
- 子代理每次运行使用执行模型自己的独立上下文、预算和工具；用量按实际模型记入账本：
  - 前台子任务用量并入当前回合；
  - 后台子任务用量通过宿主账本记录。

## 2. 什么时候委派

主模型先判断任务是否值得委派：

- **直接做**：纯问答；读一两个文件；小范围搜索；少量编辑；一两条短命令；快速确认。
- **委派子代理**：预计产生大量中间输出/噪声（日志、结果分析、大量探索）；长耗时或多用户/多表/多套测试；多文件多步骤改动；多个互不依赖的只读调研可并行。
- 目标是形成阶段指挥循环：**主模型出方案 → 子代理执行一个可验收阶段并返回 → 主模型看结果思考 → 再决定 continueWorker / 派发下一阶段 / 自己收尾**。
- 子代理默认一次只做清晰阶段，预算默认 `12` 步 / `32` 次工具调用 / 15 分钟；不够时主模型应 `continueWorker` 或拆分任务，而不是把整个长流程一把塞给子代理。

## 3. `delegate_task` 工具

输入：

| 字段 | 说明 |
|---|---|
| `task` | 自包含任务说明：目标、背景、约束、范围、验收标准、期望输出；续聊时写反馈或补充 |
| `mode` | `research`（默认，只读调研，无 bash/写入，可并行）或 `execute`（读写/命令执行；默认全局串行，声明互不重叠 `writeScopes` 时可并行） |
| `tier` | `fast`（默认，执行模型）或 `strong`（升级用思考模型执行） |
| `background` | `true` 时先返回 `workerId`，结果在本回合内等待并自动注入继续处理 |
| `continueWorker` | 继续同一 worker 会话（带反馈打回、预算耗尽续跑），同一 worker 最多续聊 3 次 |
| `files` | 相关文件/目录路径（只传路径，worker 自己读） |
| `writeScopes` | `execute` 可选：相对工作区的写入范围（文件/目录路径，如 `src/a`、`docs/x.md`）；范围不重叠的执行子任务可并行，未声明或重叠时仍串行/良性拦截。worker 写入会被硬限制在范围内 |
| `cancelWorker` | 要单独取消的后台子任务 `workerId`；只取消该子任务，不结束整个回合 |

返回 `content` 为摘要/受阻说明，`meta.delegate` 带 `workerId`、`status`（`running/done/blocked/budget/error`）、`mode`、`tier`、`model`、步数与产物路径。

关键规则：

- 子代理不得再派生下级（不注册 `delegate_task`/`bot_delegate`，也不能用 `computer_task`）；`research` 仅注册 `risk === "read"` 的工具。
- `execute` 默认全局串行：已有执行任务且写入范围冲突/未声明时，再次派发会被**良性忽略**并提示等待结果（不排队堆积，`meta.delegate.existing=true`）。若两个执行任务分别声明互不重叠的 `writeScopes`，可以并行；父子目录视为重叠。
- `writeScopes` 不是只靠口头约定：worker 的 `write/edit` 目标路径、`run_script` 的 `cwd`、`bash` 命令里可识别的重定向/`tee`/`touch`/`mkdir`/`rm`/`cp`/`mv` 写入目标都会在工具门禁层校验，越界返回 `WRITE_SCOPE_VIOLATION` 且不会落盘。（复杂解释器内动态写文件仍建议在主模型分配范围时留足目录。）
- 后台子任务可用 `delegate_task({ cancelWorker: "<workerId>" })` 单独取消，其他任务和当前回合不受影响；聊天页「后台任务」面板仅展示运行中的 `job_*` 与后台子代理并提供取消按钮（全部结束后自动隐藏，`GET /api/bots/:id/background`、`POST .../background/jobs/:jobId/cancel`、`POST .../background/workers/:workerId/cancel`）。
- 后台子任务的 running 记录持久化在 `<bot>/learning/background-workers.json`；宿主重启后，24 小时内未完成的旧任务会被标记为 interrupted，并自动发起恢复回合（原任务 + 检查产物/补做提示）让 Bot 继续完成，而不是悄悄丢失。
- 子任务返回 `blocked / budget / error` 时：
  - 工具结果附带自动调整指引；
  - 主模型想收尾时运行时会注入「子任务未完成」提示，最多强制提醒 2 次，要求先调整继续（`runtime.delegate_recovery_nudge`）；
  - worker 达到步数/工具预算上限时，宿主自动在同一 worker 会话内续跑 1 次（`subagent.auto_continue`），合并步数/工具调用统计；仍不够再返回 `budget` 交由主模型 `continueWorker` 或拆小；
  - `background=true` 的后台结果在本回合内通过 `beforeFinish` 等待并注入，主回合不会提前结束；
  - 只有确实需要用户授权/决定/外部信息时才允许说明卡点结束。
- 子代理内触发的审批/门禁会把 `ctx.turnId` 映射为主回合 turnId，避免产生孤立待确认动作。
- 子代理真实步骤通过 `tool_progress` 事件实时推送到主回合工具卡片的「子代理步骤」区域。

### 直接执行预算

为防止主模型无视委派提示、连续几十轮用 `bash` 自己跑完长任务，运行时对主模型启用直接执行预算（仅当 `delegate_task` 可用）：

- 只统计真实执行类操作（写/改文件、脚本、浏览器操作、非只读 bash 等）；**只读查看/检索不计入**。
- 满足以下任一条件时不再直接执行，返回 `DELEGATE_REQUIRED` 要求改用 `delegate_task(mode="execute")`：
  - 直接执行 ≥ 4 次且累计耗时 ≥ 30 秒；
  - 直接执行 ≥ 6 次（硬上限）。
- 直接执行 ≥ 3 次，或 ≥ 2 次且累计 ≥ 15 秒时，会通过动态提示建议改用子代理。
- 成功调用 `delegate_task` 后预算清零，允许做少量核对/收尾。

## 4. 后台命令任务 `job_*`

工具：`job_start`、`job_status`、`job_output`、`job_wait`、`job_stop`、`job_list`。

- `job_start` 立即返回 `jobId`，输出与退出码写入工作区 `.hl/jobs/<jobId>/`（`output.log`、`exit.txt`、`meta.json`、`notified.txt`），适合长构建/测试/扫描/等待类命令。
- 任务完成后宿主会自动收到 `onJobFinished` 通知并把结果写回 Bot 对话继续处理，无需一直轮询；若模型已经用 `job_wait` / `job_status` 等拿到终态，则不会重复唤醒（通过 `notified.txt` 去重）。
- 宿主重启后会扫描各本机/WSL 工作区的 `.hl/jobs`：对未通知的已完成任务补发结果，仍在运行的任务继续轮询到结束（24 小时内）；remote 工作区在连接可用时也通过远端 `ls/cat/tail` 做同样的补发与继续轮询。
- `job_wait` 最长可等待 300 秒，超时返回当前进度；主动查询与自动通知二选一即可，不会重复打扰。
- 需要非交互命令，命令内 `exit` 只结束子 shell，不会跳过退出码落盘。
- 支持本机（Git Bash）、WSL、以及 remote/节点工作区（经 SSH 或节点执行器远端后台运行）。
- 聊天页「后台任务」面板统一展示运行中的工作区 `job_*` 与后台子代理，支持单独停止 job / 取消 worker，全部结束后自动隐藏；接口见上一节。
- 任务的 `jobId` 形如 `job-...`；`delegate_task` 的 `workerId` 不是 shell job，不能用 `job_status` 查询。

## 5. 技能资产（script / template）

- 自建技能可通过 `skill_author` 的 `assets: [{ name, kind?: "script"|"template", content }]` 携带脚本/模板资产：
  - 最多 5 个、每个 ≤ 16KB、总计 ≤ 32KB；
  - 名称 `[A-Za-z0-9][A-Za-z0-9._-]{0,63}`，脚本扩展名 `sh/bash/py/js/mjs/cjs/ts/ps1`，模板 `md/txt/json/yaml/yml/template/tpl/csv`。
- 更新技能：
  - 传 `assets` 会整体替换资产集合（传 `[]` 清空）；
  - 省略 `assets` 保留现有资产；
  - 删除技能会连同资产一起删除，快照/回滚跟随技能目录。
- `skill_load` 会把资产内容追加在「技能资产（assets）」段落并返回 `meta.assets`。
- 复用时可在命令开头加 `# skill-asset: <skill>/<name>` 显式绕过脚本门禁（仅对该技能本轮已加载的资产生效）。

## 6. 技能门禁与重复受阻提示

- `SKILL_WRAPPER_PREFERRED`：已加载技能声明了封装命令，命令却用了 `avoid` 里的底层/旧别名写法（如 `adr-en` 而技能要求 `ndclish`）。拒绝信息会列出命中的禁用写法与可用封装命令，并通过 transient 提示持续注入本轮后续请求，避免重复踩坑。
- `SKILL_SCRIPT_PREFERRED`：已加载技能提供现成命令/脚本时，不允许用临时 python/node heredoc 或一次性驱动脚本重造轮子；确需自写脚本时命令开头加 `# custom: <原因>`。
- 运行时 friction 检测：同类失败、门禁重复拒绝、相同工具调用重复会注入针对性提示（门禁类提示会明确要求按封装命令重写，而不是去搜索知识）。
- 门禁失败后请直接按拒绝信息里的封装命令改写命令；反复原样/换壳重试既会被拒绝也浪费轮次。

## 7. 学习闭环：能力缺口（Capability Gaps）

- 深度复盘在发现反复失败、反复门禁拒绝、反复写一次性脚本时，可产出最多 2 条 `capabilityGaps`：`summary`、`missingCapability`、可选 `suggestedSkill`、必须来自轨迹的 `evidence`。
- 记录到 `<bot>/learning/capability-gaps.json`，按内容去重并累计出现次数。
- 学习页「能力缺口」卡片展示 open 项，可点击「忽略」调用 `POST /api/bots/:id/learning/capability-gaps/:gapId/dismiss` 标记忽略。
- 同一缺口重复出现（`count >= 2`）后，后台会自动以 `suggestedSkill`（或 `learned-gap-<id>`）生成**待确认技能草稿**（写入 `<bot>/learning/skill-drafts.json`，五段式正文 + 匹配的 helper 资产），不会直接发布为技能。
- 学习页「技能草稿」卡片可编辑技能名/描述/触发条件/正文，支持「保存修改」「发布技能」「忽略」：
  - `PATCH /api/bots/:id/learning/skill-drafts/:draftId` 修订；
  - `POST .../skill-drafts/:draftId/approve` 才真正调用自建技能写入，成功后将缺口标记 `draftedSkill` 并记审计；
  - `POST .../skill-drafts/:draftId/dismiss` 忽略。
- 子代理成功写出的脚本文件会记录到 `<bot>/learning/helper-assets.json`：除 `write` 工具写脚本外，也识别 bash heredoc（`cat > scripts/x.sh <<EOF` / `cat <<EOF > dir/x.py`）里的脚本；同一内容出现 ≥2 次后成为可复用 helper 资产，在学习页「可复用脚本资产」展示，并在生成技能草稿时按名称/路径/内容关键词匹配附带为技能 `assets`。
- 学习页「召回前后效率对比」统计最近 100 轮轨迹中有/无召回（经验/规则/偏好注入）的平均步数、工具调用数、耗时、token、费用与成功率；并按规则/偏好/技能分组展示“使用该注入 vs 未使用”的对比，用于粗粒度评估学习效果。

## 8. 上下文预算实时刷新

- 运行中每次 `step`、`tool_call`、`tool_result`、`done` 事件后，宿主广播 `context.usage` 事件。
- 输入框「上下文 xx%」和详情实时刷新，不必等回合结束或手动刷新。
- 压缩/折叠后下一次事件即反映新的预算占用。

## 9. 子代理流式进度与护栏样式

- 子代理工具步骤会通过 `tool_progress` 实时推送；运行中工具卡片自动展开，步骤列表自动跟随最新步骤并限制高度滚动。
- 子代理的 `text` / `thinking` 流也会节流推送到工具卡片的实时输出区域（`preview`），不再只显示工具名。
- `DELEGATE_REQUIRED`、`SKILL_WRAPPER_PREFERRED`、`SKILL_SCRIPT_PREFERRED`、`WRITE_SCOPE_VIOLATION` 等护栏/门禁拦截在界面上用黄色警告样式和「拦截说明与改法」区别于真正红色故障。

## 10. 辅助任务模型路由审计

未显式配置专用模型时，辅助任务优先走全局执行模型（`fastModel`），未配置或条目失效时回退主模型：

| 调用点 | 路由 | 说明 |
|---|---|---|
| 语义压缩摘要 `generateSemanticFoldSummary` | `fastFor` | 走执行模型，失败回退确定性摘要 |
| 会话状态检查点 `sessionState` | `fastFor` | 低风险结构化提取 |
| 每日简报 narrative | `fastFor` | 2–4 句摘要，失败回退确定性摘要 |
| 共享群 safe 档纯文本回复 | `fastFor` | 无工具/无私有上下文 |
| 记忆整理 `runMemoryTidy` | `auxiliaryModelFor` | 优先专用模型；未配置时执行模型；仍无则主模型 |
| 主动思考 `thinkProactively` | `auxiliaryModelFor` | 同上 |
| 学习反思 `reflectTrace` / 事实抽取 | `auxiliaryModelFor` | 走执行模型 |
| 模型连接测试/视频能力测试 | 模型池条目自身 | 必须测真实条目 |

模型设置页在「执行模型 = 默认模型」时已显示“分工不会降低成本”提示；若需真正的速度/成本分层，请把执行模型设为独立的 Flash 类模型。

## 11. 常见错误码排查

| 现象 | 原因与处理 |
|---|---|
| `DELEGATE_REQUIRED` | 直接执行预算耗尽（≥4 次且累计 ≥30s，或 ≥6 次）；按提示调用 `delegate_task(mode="execute")` 分阶段执行 |
| `DELEGATE_BUSY` / 重复派发提示 | 已有 execute 子任务运行中且写入范围冲突；等待结果，或给互不重叠的并行任务分别声明 `writeScopes` |
| `WRITE_SCOPE_VIOLATION` | 并行 execute 子任务写到了声明的 `writeScopes` 之外；修改范围或重新派发 |
| 子代理返回 `budget` | 自动续跑 1 次后仍达到步数/工具上限；`continueWorker` 续跑或拆小任务 |
| 子代理返回 `blocked` | 任务受阻（缺少信息/权限/模式不匹配）；调整后重试，如 `research` 任务含命令时改用 `execute` |
| `SKILL_WRAPPER_PREFERRED` | 使用了技能禁用写法/旧别名；按提示改用 `ndclish/ndopencli` 等封装命令 |
| `SKILL_SCRIPT_PREFERRED` | 存在现成技能命令却写临时驱动脚本；改用封装命令/工作区 scripts，或 `# custom: 原因` |
| 子代理无实时进度 | 展开对应 `delegate_task` 工具卡片查看「子代理步骤」，运行中的步骤会显示脉冲标记 |
| 复制按钮无反应 | 桌面端需允许剪贴板权限；前端已提供 `execCommand("copy")` 回退 |
| 标题栏拖不动 | 页面标题容器需显式 `desktop-drag`（`-webkit-app-region: drag`），不能只依赖父级 header |

# 记忆、知识库与保管库

记忆回答「这个 Bot 记得什么」，知识库回答「这个 Bot 会什么」。两者目录独立；保管库只保存密文，工具通过 `vault://` 引用按需取用。

## 1. 长期记忆

代码模块：`packages/host/src/memory.ts`、`facts.ts`、`fact-extractor.ts`、`fact-proposals.ts`、`episodes.ts`、`history.ts`、`history-tool.ts`、`consolidation.ts`、`session-state.ts`、`session-writer.ts`、`memory-scope.ts`；后台学习与主动思考配套模块：`learning*.ts`、`proactive*.ts`、`manager/consolidation-runner.ts`、`manager/turn-start.ts`、`manager/turn-runner.ts`。

每个 Bot 的记忆仓库在 `~/.hl/bots/<id>/memory/`：

- `MEMORY.md`：手写笔记；自动事实投影块由系统维护，读取时从手写视图里剥离。
- Git 提交历史：手写记忆与事实投影的变更都可追溯，遗忘旧事实仍保留审计记录。
- 结构化事实：按键存储，可编辑、归类、锁定、遗忘与恢复；带分类、版本链和来源回合（`memory/structured/facts.jsonl`）。用户明确要求记住和手动添加的内容默认锁定，不参与自动改写。
- 情景时间线：带时间戳的经历与每日记录，支持归纳摘要、标题、分类、归档与恢复（`memory/structured/episodes.jsonl`，同一 id 追加版本）。
- 分类：内置「关于你、人物与关系、工作与项目、偏好与习惯、经历与事件、决定与约定、经验与教训」与「未分类」，保存在 `memory/categories.json`；界面可新增、改名、改色、拖拽排序，删除时把记忆迁移到目标分类。
- 自动整理（参考 Orca tidy-up，归属自学习的夜间步骤）：普通回合先进入待整理情景；自学习 Worker 在每晚 3 点（本地时间）把当天待整理回合并发吸收，按每日预算连续分批直到处理完或预算耗尽（无待整理时只推进检查时间，不会白天临时触发），也可在记忆页手动「立即整理」。模型只返回操作计划（新增/更新/归档事实、归纳/合并/归档情景、改分类、建议新分类），宿主逐条校验锁定、密钥、单次上限（新增事实最多 6 条、新分类最多 2 个、归档合并不超过快照 25%）与版本冲突后写入。配置与每日预算（默认 4 次 / 60,000 token）保存在 `memory-tidy.json`；结果可整批或逐条撤销。
- Bot 出场绑定自动化：新建 Bot（`createBot`）时自动绑定两个定时自动化——「巡视」（工作日 8/12/16/20 点，只读检查职责范围，值得提醒才通知主 Bot）与「记忆维护」（每晚 3 点，静默写每日记录与知识库沉淀）。升级时已有活跃 Bot 由首次启动迁移补绑一次；之后用户可像普通定时任务一样停用或删除，重启不会重复创建。
- 变更历史：`memory-history.jsonl` 记录谁在何时改了什么（含自动整理、手动编辑、批量操作、撤销），按天分组展示、支持部分撤销与再次撤销（重做）；疑似密钥的变更脱敏后不可撤销。
- 会话状态：当前事务与下一步，随会话结束，不混入长期记忆（`memory/structured/session-state.json`）。
- 历史底座：完整对话日志按需检索，不直接常驻上下文。

界面：聊天头部「更多」菜单或「资源库 → 记忆」打开记忆页，分为「时间线 / 记忆库 / MEMORY.md / 变更记录」。时间线合并事实、情景与每日记录，可按类型/分类筛选、搜索、分页、批量操作，条目详情含来源回合跳转、版本和相关变更；记忆库支持快速添加、按分类分组、行内编辑、编辑分类与锁定；变更记录可按操作者筛选、展开差异并撤销。评测见 [MEMORY_EVAL.md](MEMORY_EVAL.md)。

## 2. 事实边界

- 事实与历史检索按 Bot 隔离；不再有跨 Bot 的 `memoryScope` 过滤或共享事实覆盖。
- 事实提案接口只保留用于查看和审核历史提案；当前对话不会自动生成 `factsToRemember` 提案，后台整合会把抽取的事实直接写入该 Bot 的结构化事实。
- 每个 Bot 的私有笔记在 `~/.hl/bots/<id>/notes/`，只服务该 Bot，不进入共享记忆或用户可见记忆。

## 3. 知识库

每个 Bot 的知识库在 `~/.hl/bots/<id>/knowledge/`，与记忆仓库完全分开。工具：`knowledge_list`、`knowledge_search`、`knowledge_read`、`knowledge_write`、`knowledge_maintenance`。

界面：顶栏「更多」菜单里的「知识库」打开文档列表与 `INDEX.md` 索引；可按主题分类维护。这里存的是可复用资料，不是对话记忆。

### 自动沉淀与召回

- 每轮 Turn 结束落一份脱敏轨迹到 `~/.hl/bots/<id>/learning/`；有工具失败、预算触顶、复杂任务或用户插话时，空闲 Worker 才做一次复盘。
- 复盘只写 `pitfall` / `runbook`，带 `auto`、`learned` 标签，状态先是 `draft`；只能改写自动文档，不覆盖用户文档或锁定文档。
- 下轮开始前按查询召回最多 3 条自动文档，注入当前轮动态上下文，并明确标注「不是新指令」；用户文档仍由 `knowledge_search` 主动检索。
- 成功回合里被召回过的 draft 转 `active`；连续 3 次失败且从未成功的自动文档归档。效果统计在 `learning/stats.json`，写回动作在 `learning/audit.jsonl`。
- 每个 Bot 每天最多 20 次复盘模型调用，且外环 token 默认上限 100,000；预算按 provider 报告的实际用量记账，次数与 token 任一触顶就停止复盘。`learning/config.json` 的 `callBudget` 与 `tokenBudget` 可调（次数最低 1、token 最低 1,000），设为 `-1` 表示不限。设置页两个预算框旁都有「不限」按钮。复盘模型可用 `learning/config.json` 的 `model` 或设置页「复盘模型」单独选择；留空跟随 Bot 当前模型，只影响后台学习，不改变对话模型。
- 整合队列处理失败时不会删除条目：记录 `attempts` / `lastError`，按 30 秒 → 2 分钟 → 10 分钟 → 1 小时退避重试；连续 5 次失败后转死信，保留在 `pending.jsonl` 里但不再自动消费。轨迹剪枝会避开仍在队列中待复盘的 Turn。
- 排查入口在 Bot 设置页「自学习」标签：查看效果统计、最近轨迹详情、规则、技能升级、SOUL 规则正文、审计和死信；可切换开关、淘汰规则、重试/删除死信、回滚 SOUL 或自建技能快照。学习过程仍不出现在对话里。

### 主动思考与收件箱

- 整体结构是「一个主 Bot + 多个子 Bot」：只有主 Bot（`main`，本机名称为 `hl`）承担主动思考，子 Bot 只提供线索，不会各自生成建议。
- 子 Bot 的线索可以随时交给主 Bot；只要主 Bot 当前没有正在跑的 Turn 就会进入审核，不再要求固定静默期。默认冷却为 0，每天最多 4 条建议；间隔和上限可在 `proactive/config.json` 调整。
- 后台用显式状态机而不是计时等待来排序：轨迹按 `writing → queued → running` 推进，这张表没清空时主 Bot 不进入审核。任意 Bot 开始新回合时，尚未执行的建议条目会被立即撤销，复盘条目和死信则保留。并行测试按状态断言，不依赖固定等待。
- 信号只来自已有事实：会话承诺/待确认问题、近 7 天重复工具错误或用户纠正、达到验证门槛但尚未物化的规则，以及子 Bot 近期与当前事务相关的事项。只读观察，不替用户给子 Bot 发消息。
- 主 Bot 在一次调用里逐条审核线索，`notify=false` 的建议直接丢弃；最多保留 2 条确实需要让你知道的建议，写入主 Bot 的 `proactive/suggestions.json`。没有必要的就不推。
- 通知方式可在收件箱顶部多选：**收件箱**、**Windows 弹窗**、以及任意**连接器**通道。邮件是连接器通道的一种；以后接飞书、微信等 IM 也直接复用连接器，不需要改主动引擎。连接器可配置固定输入和 `vault://` 引用，标题与正文由建议自动注入。
- **最终决定权在用户**：点「采纳并运行」才会把建议的 prompt 变成一轮新的对话；「忽略」只关闭该条建议。Bot 不会自行执行建议。
- 收件箱顶部可暂停/恢复主 Bot 的主动思考；`GET/PATCH /api/bots/main/proactive` 与 `.../accept`、`.../dismiss` 提供同样的能力。

### 试用期规则与 SOUL 受管区块

- 只有本轮存在客观失败、预算触顶或用户纠正，复盘才会产出规则候选；候选先写入 `learning/rules.json` 的 `probation` 状态，同一规则再次出现才累计客观证据。
- 试用规则在回合开始前注入动态上下文，明确标注「不是用户指令」；本轮成功且无工具错误、无插话才记一次成功。
- 同一规则客观重复 ≥2 次、连续成功 ≥3 次且没有失败，才会写进 `SOUL.md` 末尾的 `<!-- hl:learned:start -->` / `<!-- hl:learned:end -->` 受管区块；人格正文不动，最多 12 条 / 1500 字。
- 写 SOUL 前把原文件快照到 `learning/soul/`，保留 10 份；同一 Bot 写入后有 10 回合冷却，避免频繁破坏 system prompt 前缀缓存。
- `learning/config.json` 可分别关闭 `knowledge`、`rules`、`autoSkills`；关闭 `knowledge` 会同时停止复盘沉淀和回合前召回，用于做「学习开 / 关」对照。`GET /api/bots/<id>/learning` 查看规则与升级记录，`PATCH .../learning/config` 改开关，`POST .../learning/soul-rollback` 回滚最近一次 SOUL 写入并淘汰相应规则。

### 自动升级技能

- 同一 `runbook` 在召回后成功使用 2 次，才会升级为该 Bot 的 `authored` 技能；技能默认只对创建它的 Bot 可见。
- 流程正文改进、且又被成功使用至少一次后，技能正文会被静默改写；用户手动改过的技能不会被覆盖。
- 升级关系记在 `learning/skills.json`，单技能最多自动改写 5 次；改写前由技能库保留快照。
- 这些写入只对作者 Bot 生效，不修改用户安装的技能，也不改产品里的「工作流」定义。

## 4. 保管库

代码模块：`packages/host/src/vault.ts`、`secrets.ts`。数据目录：`~/.hl/web/vault/`（`items/` 密文条目、`proposals/` 待确认提案、`audit.jsonl` 使用审计）。

- 界面「保管库」创建条目，工具与配置里只写 `vault://<id>` 或 `vault://<id>/<field>`，不写明文；Bot 可用 `vault_list` 查字段引用、用 `vault_propose` 生成待用户确认的条目。
- `bash`、`http_request`、`browser` 与 MCP 工具支持 `vaultRefs`；执行时注入环境变量、参数或请求头，输出与响应体按规则脱敏。`browser_open` / `browser_act` 支持 `vaultRef`（登录地址、表单填充）。
- 条目可设域名 allowlist（`allowedHosts`，支持 `*.suffix`）；命中后只供 http / browser 使用，bash 与 MCP 不取用。
- HTTP 工具默认阻断回环与私有地址；放行需要显式配置。

密文落盘 0600，API 不返回明文；不要把可解密材料写进 Bot 记忆或知识库。

# 路线图

> 每个阶段独立可用；验收标准先于实现确定。依赖关系见文末。
> 技术栈：Node 22+ / TypeScript strict / pnpm / vitest / tsup / zod。
> 施工顺序按 [MVP.md](MVP.md) 的 M0–M5 纵切推进；模块划分见 [MODULES.md](MODULES.md)（ai / agent-core / harness / tui）。

| MVP | 对应能力 |
|---|---|
| M0 | P0 最小可用 agent |
| M1 | P3 的 MCP 客户端 |
| M2 | 会话与可靠性（P0 之后补齐） |
| M3 | P2 时间 |
| M4 | P1 组织 |
| M5 | P4 记忆 + P5 技能 |

## P0 · 最小可用 agent

**目标**：敲 hl 进终端，模型能调 4 个工具完成文件任务。

- 配置加载（DeepSeek model / key / workspace）
- DeepSeek Provider（OpenAI 兼容 + 流式工具调用）
- 失败策略：401/403 fatal；429/5xx 重试 2 次；120s 超时
- Tool 契约 + 4 个内置工具（read / write / edit / bash）
- Runtime 循环：流式输出、工具回填、步数上限
- 全屏自绘终端 hl（REPL）
- 结构化日志落 ~/.hl/logs；--verbose 才写 stderr
- FakeProvider + 4 个工具契约测试
- bash 默认开启；--no-bash 可关闭

**验收**：hl 启动；说"在 notes/ 下写一个 hello.md"，模型调 write，文件落盘并回复；再说"读回来"能调 read；FakeProvider 测试全绿；工具调用日志可读。

**不做**：组织层、调度、记忆、MCP、审批、会话持久化与回放。这一阶段只证明"模型自主调工具"的主链路。

## P1 · 组织层

> 目标形态以 [MULTI_AGENT.md](MULTI_AGENT.md) 为准：单一主助手 + 专助手，专助手不直接面向用户、不互发消息，一件任务恰好一名专助手。下列多 main / peer 条目是过渡能力，后续按目标方案收敛。
>
> 落地状态（2026-11-28）：Phase 0–5 已落地——`memoryScope` 读写过滤、事实审核队列、共享事实合并、凭证保险库、专助手私有笔记与 `bash` / `http_request` / MCP 工具的 `vaultRefs` 凭证注入/脱敏均已接通；建档改为预览 + 二次确认，Web 提供只读团队视图与任务详情，主对话用任务卡展示分派；`@` 提及、`bot_delegate` 与多 main 联邦收进 `compat` 开关（默认关闭），历史影子 Turn 启动时迁移为只读 TaskRecord。当前专助手档案已简化为可选，实际按普通子 Bot 运行：主 Bot 按 id/name 委派，跨领域协助由子 Bot 回报主 Bot 后再派。`WorkItem` 状态机不再是任务状态的对外契约。

**目标**：主 Bot 能把任务分派出去，并对结果负责。

- Org Registry：角色配置（prompt / 工具 / 模型 / 预算 / 自主级别）
- Bot Registry：main / sub / peers、默认拒绝的通信策略
- SharedSpace：成员、共享文件 / 产物 / 记忆
- Bot 创建：org.bot.create、每 Bot bot.yaml 与 workspace
- Task Board：WorkItem 状态机、依赖、指派、重试
- Mailbox：结构化消息、幂等、唤醒、等待超时
- Artifact Store：任务产物与引用
- Governor：深度、扇出、预算、超时、循环检测
- 主 Bot 工具：org.bot.create / org.delegate / org.await / org.revise / org.cancel / org.list
- 首批两个职能角色：检索员、文件与代码
- 常驻 Bot 实例：名字、工作台、收件箱、可挂例行任务
- 共享工作区与文件锁
- 配置解析：内置默认 → 用户默认 → 角色 → Bot，快照与回滚
- 技能注册表：菜单常驻、正文按需、按角色可见

**验收**：给出"调研 X 并整理成一份 markdown"，主 Bot 拆成检索与整理两个 WorkItem，执行后产物落 artifact，主 Bot 按验收标准检查并汇总；两个 main Bot 可经 peer 互发 REQUEST；sub 跨树通信默认被拒；hl trace 能看到完整委派树与消息链。

**不做**：时间管理、MCP、长期记忆。

## P2 · 时间

**目标**：助手能记事、能到点提醒。

- SQLite Store：task / reminder / session / turn / run
- 自然语言时间解析 + 回显确认
- Scheduler（一次性 + cron）+ daemon
- 调度按 bot_id 隔离，每 Bot 独立并发与预算
- ScheduleService：local 模式、通知归属、对账骨架
- Reminder 增加 mode / authority / sync_state
- 时间轮 + 远期堆、Job 表与 JobRun 日志
- 有界执行器：并发、超时、重试、worker 池
- 崩溃恢复与时钟跳变处理
- 通知通道：桌面/终端 + 1 个 IM webhook
- 晨间规划、晚间收尾（草稿需确认）
- 日程管家角色接入

**验收**：hl todo add "周五前交报销" 正确落库；周五 09:00 daemon 唤醒并推送；进程重启后过期提醒只补发一次；顺延只改 scheduled_at，不动 due_at；同一提醒不重复投递；10 万定时器下触发延迟可控；崩溃重启后未完成任务可恢复且不重复通知。

**不做**：外部日历同步（P3 接 MCP）。

## P3 · MCP 与外部工具

**目标**：外部系统接得进来，编排跑得通。

- MCP Manager（stdio + streamable HTTP）、工具发现与缓存
- 工具可见性策略（白名单 + 懒加载 + 检索）
- Policy / Approval：风险矩阵、参数级白名单、审批交互、审计
- 审批分类器三态（off / shadow / enforce），shadow 用于调参
- 接入 2–3 个真实服务（日历、笔记、IM）
- 飞书日历 MCP 接入，启用 delegated 与 hybrid 模式
- 多供应商接入（OpenAI / Anthropic / Ollama），复用同一契约

**验收**：一句"把明天 10 点的会挪到 11 点，并通知参会人"能完成；写操作经过审批，审计日志可查到参数哈希与结果；托管模式下外部日历负责通知、本地不重复提醒，外部改期后一次对账内同步。

**不做**：技能沉淀、向量记忆。

## P4 · 记忆

> 详细设计以 [LONG_TERM_MEMORY.md](LONG_TERM_MEMORY.md) 为准：四层记忆（工作窗口 / 会话状态 / 按键事实 / 情景时间线）+ 完整历史底座；Writer 在线只写会话状态，提升与撤销放离线整合。

**目标**：跨会话记得住、找得到，纠正后不再引用旧状态，未知能拒答。

- Session 状态、Run 与 Step 持久化
- 完整历史：原文只追加 + 检索索引（先 FTS/关键词，向量后置）
- 按键事实：稳定 key、有效期、证据指针、同 key 撤销与归档
- 情景时间线：带 `occurredAt` 的事件与状态变更
- Writer 检查点：20% / 45% / 70% 预算时提前写会话状态
- 离线整合：提升、去重、冲突消解，不占当前回合预算
- 记忆候选审核队列与 `MEMORY.md` 投影

**验收**：新会话中问"我上次说报销怎么弄的"能召回正确记忆并给出处；纠正后旧事实不再被引用；历史里没有的事能明说不知道。

**不做**：自动人格演化、跨设备同步、前期全局知识图谱。

## P5 · 技能与自动化

**目标**：重复的事变成技能，组织能自省。

- 技能编写与版本管理（加载已在 P1 支持）
- 技能自动沉淀候选与审核
- 链式触发（WorkItem 完成后触发后续 Turn）
- 周回顾、指标（完成率、顺延次数、按角色 token 成本）
- hl trace / hl org 的组织视图与回放

**验收**："每周整理收件箱生成摘要"能以技能形式一键运行，并在失败时可读地降级。

**不做**：P5 不包含 Web / 桌面客户端（手机先走响应式 Web）；已单独立项为独立 Surface 包，见 [WEB_UI.md](WEB_UI.md)。

## 依赖关系

~~~text
P0 单体运行时
 ├──► P1 组织层 ──┐
 ├──► P2 时间  ───┼──► P3 MCP 工具 ──► P4 记忆 ──► P5 技能
 └────────────────┘
~~~

P1 与 P2 可并行；P3 需要 P1（写操作要走验收）与 P2（日程是主要场景）。

## 横切要求

每个阶段都必须包含：错误处理、超时、审计、文档更新，以及对应的契约测试与至少一条回放用例。安全项不后置到"以后再说"。

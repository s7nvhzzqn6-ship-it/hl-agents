# 最小可运行纵切（MVP）

> 推进方式：**每条纵切都能跑、能演示、能回滚**，不做"只完成一半的层"。
> 能力地图见 [ROADMAP.md](ROADMAP.md)；本文是实际施工顺序。

## 原则

1. 先打通一条最薄的端到端路径，再逐层加厚。
2. 每一轮都必须有可执行的演示命令和可检查的日志。
3. 契约先冻结，实现可以换；不允许为了快而绕开 contracts。
4. 每轮结束更新文档与契约测试，不把债留到下一轮。

| 里程碑 | 涉及模块 |
|---|---|
| M0 | harness（tools / cli）+ core（Tool 契约） |
| M1 | harness（mcp client）+ core（ToolRegistry） |
| M2 | ai + core + harness（cli / state） |
| M3 | harness（schedule / state / surfaces） |
| M4 | harness（org / spaces）+ tui（最小） |
| M5 | harness（memory / integrations） |

## M0 · 最小工具链

**目标**：不接模型、不接 MCP，先把工具契约和 CLI 跑通。

- package.json / pnpm-workspace.yaml / tsconfig / eslint / depcruise
- core/tools：Tool、结果、错误码
- harness/tools：time.now、reminder.create、reminder.list
- 内存 ReminderRepository（接口与 SQLite 版一致）
- harness/surfaces/cli：hl tool list / hl tool call
- pino 日志写 stderr

**演示**：hl tool list 看到 3 个工具；hl tool call time.now；创建提醒后能 list 回来。

**验收**：工具调用有 request_id 与耗时日志；非法输入返回结构化错误而不是崩溃；同一 Tool 契约可被后续 MCP 工具复用。

**不做**：模型、agent 循环、MCP、组织层、SQLite、通知。

## M1 · 工具桥

**目标**：harness 能作为客户端接 MCP server，工具进入统一注册表。

- harness/mcp：出站 McpManager（stdio 优先）
- core/tools：ToolRegistry 命名空间、可见性、schema 导出
- CLI：hl tool list / hl tool call
- 工具结果截断与错误映射

**演示**：hl tool call mcp.demo.time_now；接一个官方 filesystem server 并列出目录。

**验收**：同一工具经 registry 与经 MCP 调用行为一致；超时与断连有明确错误码。

**不做**：模型决策、审批、组织。

## M2 · 最小 agent

**目标**：模型能调工具，跑通一次完整 Turn。

- ai/providers：DeepSeek（OpenAI 兼容 + 思考模式）
- core/runtime：Step 循环、并行工具、步数上限
- core/context：预算与裁剪
- harness/state/eventlog：JSONL
- CLI：hl ask
- FakeProvider 与回放测试

**演示**：hl ask "现在几点，顺便建一个 10 分钟后的提醒"。

**验收**：一次 Turn 内完成工具调用与回复；日志可回放；断网时错误可读。

**不做**：组织、调度、记忆、外部日历。

## M3 · 时间

**目标**：本地自管提醒真正可用。

- harness/state：SQLite（Job / JobRun / Reminder）
- 时间轮 + 远期堆
- 有界执行器：并发、超时、重试、worker 池
- Notifier：桌面/终端 + 1 个 IM webhook
- daemon + 崩溃恢复
- ScheduleService：local 模式

**演示**：hl remind "明天 9:00 开会"；到点收到通知；kill -9 重启后任务仍在且不重复。

**验收**：JobRun 记录完整；10 万定时器不退化；时钟跳变只补一次。

**不做**：外部日历、托管模式、组织。

## M4 · 多 Bot 组织

**目标**：多个 main Bot 可以互相通信，main 也能派发给自己的子 Bot。

- harness/org：BotRegistry（main / sub / peers）、MessageRouter、TaskBoard、Mailbox、ArtifactStore、Governor
- harness/spaces：SharedSpace 成员、共享文件 / 产物 / 记忆
- 每 Bot 独立调度命名空间与预算
- 角色配置解析（技能/工具/模型）
- principal + researcher 两个角色
- org.delegate / await / revise / cancel
- hl bot list / hl bot trace 查看拓扑与消息

**演示**：建两个 main Bot（work / life），让 work 通过 REQUEST 请 life 查一条信息；life 派给子 Bot 执行并回复；两者通过共享空间交换一份文件。

**验收**：peer 消息可回放；跨树 sub 通信默认被拒；hop 超限被拒；每 Bot 预算独立结算；非成员访问共享空间被拒。

**不做**：长期记忆、外部日历、技能沉淀。

## M5 · 外部日历与记忆

**目标**：托管模式与长期记忆上线。

- 飞书日历 MCP 接入
- ScheduleService：delegated / hybrid、对账、幂等
- harness/memory：分域、FTS + 向量、审核队列
- 技能格式与按需加载

**演示**：hl ask "把明天 10 点的会挪到 11 点并通知参会人"；外部日历负责通知，本地不重复提醒。

**验收**：外部改期一次对账内同步；外部删除不静默重建；记忆召回带出处。

## 每轮的完成定义

- 有可复制的演示命令
- 有通过的契约测试与至少一条回放/集成用例
- 日志字段齐全，能定位失败
- 文档与 DECISIONS 已更新
- 没有留下"下一轮再补"的安全缺口

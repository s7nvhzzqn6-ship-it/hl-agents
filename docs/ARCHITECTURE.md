# 架构总览

> 状态：Phase 0 设计稿。实现栈未定，本文与语言无关。
> 相关：[ORGANIZATION.md](ORGANIZATION.md)（组织与通信）、[BLUEPRINT.md](BLUEPRINT.md)（工程蓝图）、[DOMAIN.md](DOMAIN.md)（实体与时间语义）、[INTERFACES.md](INTERFACES.md)（契约）、[MCP.md](MCP.md)（双向 MCP）。

## 1. 定位

hl-agents 是一个个人助手 Harness —— 让助手跑起来的那层底座，而不是某个具体助手。

- **Harness 提供**：模型接入、上下文装配、工具调度、定时触发、记忆、审批、审计，以及多智能体的组织与通信。
- **助手提供**：角色人格、技能、接入的工具、积累的记忆。

同一套 Harness，换一组角色定义和工具集，就能组装出不同的助手团队。

## 2. 核心主张：用结构换智能

单体 agent 的真实瓶颈不是模型参数不够，而是：

| 瓶颈 | 表现 |
|---|---|
| 上下文污染 | 几十个工具结果堆在一起，后面的推理被噪声拖垮 |
| 注意力摊薄 | 既要猜意图、又要做规划、又要抠工具参数 |
| 错误累积 | 一步错，在同一个上下文里滚雪球 |
| 无法并行 | 长任务把整个助手堵死 |

因此采用**组织式多智能体**：

- 一个**主智能体**对用户负责：澄清、拆解、分派、验收、汇总。
- 多个**辅助智能体**各管一摊：只拿自己需要的上下文，只带自己需要的工具。
- 彼此靠**结构化消息**与**共享产物**协作，不共享一段不断膨胀的对话。
- 组织规则是**显式数据**：角色、汇报线、验收标准、预算，全部可配置、可审计。

目标不是"像人"，而是在模型能力受限时，用分工、隔离、交叉校验和并行把可靠性堆出来。

代价是协调开销、延迟与 token 成本。所以组织层自带治理：深度、扇出、预算、超时、升级路径都有硬上限（见 ORGANIZATION 第 9 节）。

## 3. 目标与非目标

### 目标

1. **杂事代办**：一句话 → 拆解 → 跨工具执行 → 可回看的记录。
2. **时间管理**：待办、排期、截止、提醒四种语义分离；助手主动规划、到点推动。
3. **工具协同**：外部系统经 MCP 统一接入，由组织内不同角色分担与编排。
4. **组织协作**：主代理可把任务分派给擅长的角色，并对最终结果负责。

### 非目标（v1）

- 多用户 / 多租户
- 无监督的高风险副作用（对外发送、删除、支付）
- 自建图形界面（先 CLI + 通知 + IM）
- 模型训练
- 语音交互（v1 不做 STT/TTS；Surface 预留扩展位，语音作为独立入口接入，不进核心）
- 自由群聊式的代理社会（通信必须结构化、有目的）
- 三层以上的组织层级

## 4. 设计原则

| # | 原则 | 推论 |
|---|---|---|
| P1 | 一个运行时，多个实例 | 主代理与辅助代理跑同一套循环，差异只在角色定义（prompt / 工具 / 模型 / 预算 / 权限） |
| P2 | 组织是显式的 | 角色、汇报线、委派契约是数据，不是 prompt 里的即兴发挥 |
| P3 | 消息 + 产物，而非共享上下文 | 消息持久化、有类型、可审计；大结果落 artifact，消息只带引用与摘要 |
| P4 | 上下文是隔离的预算 | 每个实例独立装配，只看自己该看的 |
| P5 | 时间是触发器 | 定时任务不是业务代码里的 cron，而是产生一次 Turn 的事件 |
| P6 | 副作用可审批、可重放、可审计 | 工具声明风险与幂等性；每次调用落审计 |
| P7 | 治理先于自治 | 深度 / 扇出 / 预算 / 超时 / 重试 / 升级路径全部有硬上限 |
| P8 | 记忆分域、有出处、可遗忘 | 组织级 / 角色级 / 会话级 / 任务级，可追溯、可修订 |

## 5. 全景

~~~text
   Surfaces: CLI · REPL · Daemon · Webhook · IM
                     │  Trigger
                     ▼
   Gateway: 归一化 · 会话解析 · 去重 · 并发排队
                     │
                     ▼
 ┌────────────────── 组织层 ──────────────────┐
 │ Org Registry   Task Board   Mailbox       │
 │ Artifact Store            Governor        │
 └──────┬───────────────────────────▲─────────┘
        │ 派发 WorkItem              │ 回收结果
        ▼                           │
 ┌───────────────────────────────────────────┐
 │        Agent Runtime（多实例，同构）        │
 │ Context Assembler → Provider → Dispatcher │
 │        ▲                          │        │
 │        └──── tool results ────────┘        │
 └──────┬───────────────────┬────────────────┘
        │                   │
  Tool Registry        MCP Manager
        │                   │
        └─────────┬─────────┘
                  ▼
   外部系统：日历 / 邮件 / 笔记 / IM / 文件 / 网页

   Store(SQLite) · EventLog(JSONL) · Memory · Scheduler · Audit
~~~

## 6. 模块边界

| 层 | 模块 | 职责 | 明确不负责 |
|---|---|---|---|
| 入口 | Surface（CLI / REPL / Daemon / Webhook / IM） | 接收输入、流式渲染、处理中断与确认 | 不拼上下文、不调模型、不执行工具 |
| 入口 | MCP Server | 以 stdio / HTTP 暴露工具与会话，复用同一份 Tool 定义 | 不做业务编排 |
| 入口 | Gateway | 事件归一化、会话解析、去重、并发回合排队 | 不理解业务语义 |
| 组织 | Org Registry | 角色定义、汇报线、能力与工具清单、模型档位 | 不执行任务 |
| 组织 | Config Resolver | 分层配置合并、授权校验、版本与回滚 | 不决定角色编制 |
| 组织 | Task Board | WorkItem 状态机、依赖、指派、重试 | 不做语义判断 |
| 组织 | Mailbox | 结构化消息投递、唤醒、幂等、超时 | 不传大对象（走 artifact） |
| 组织 | Artifact Store | 任务产物、版本、可见范围、清理 | 不解释内容 |
| 组织 | Workspace & Lock | 共享工作区、按代理工作台、文件锁与冲突记录 | 不解释文件内容 |
| 组织 | Governor | 深度 / 扇出 / 预算 / 超时 / 循环检测 / 降级 | 不决定业务优先级 |
| 核心 | Agent Runtime | 单实例循环：装配、调用、调度、终止 | 不知道组织拓扑 |
| 核心 | Context Assembler | 按预算装配上下文与工具可见性 | 不做业务判断 |
| 核心 | Provider | 统一模型接口，屏蔽厂商差异 | 不持有会话状态 |
| 能力 | Tool Registry | 工具注册、命名空间、 schema 导出、检索 | 不决定风险（工具自声明） |
| 能力 | Skill Registry | 技能清单、菜单注入、按需加载 | 不执行技能本身 |
| 能力 | Scheduler | 时间轮 + 远期堆、持久化 Job、领取与恢复 | 不执行业务动作，只产生 Trigger |
| 能力 | Executor | 有界并发、超时、重试、async / worker / process 隔离 | 不决定调度策略 |
| 能力 | ScheduleService | 双模式调度：权威源、通知归属、外部绑定、对账 | 不做时间解析（由 agent 完成） |
| 能力 | Notifier | 桌面 / IM / 邮件的投递与回执 | 不决定是否通知 |
| 能力 | Memory | 分域记忆的写入、检索、摘要、遗忘 | 不决定"该记什么" |
| 集成 | MCP Manager | 连接外部 MCP server、发现缓存、健康检查、结果裁剪 | 不做编排 |
| 集成 | Builtin Tools | fs / shell / http / notify / time | — |
| 治理 | Policy & Approval | 风险分级、审批流、权限不放大 | 不决定做什么 |
| 状态 | Store | 业务实体持久化（SQLite） | 不含逻辑 |
| 状态 | Event Log | 只追加的运行事件（JSONL），支撑回放与审计 | 不作为业务状态源 |
| 状态 | Audit | 副作用调用的不可变记录 | — |
| 装配 | App | 依赖注入、配置加载、生命周期 | 不含业务逻辑 |

## 7. 两类循环

**编排循环（主代理）**

~~~text
on turn.trigger:
  goal = clarify(trigger)                 # 目标不清先问，最多 2 轮
  plan = decompose(goal)                  # 任务图：节点 = 可委派单元
  for node in plan.order():               # 无依赖节点可并行
    if node.trivial: self_handle(node)    # 轻量直答，不派发
    else:
      brief = make_brief(node)            # 目标/验收/约束/预算/工具/引用
      item  = board.assign(pick_role(node), brief)
      wait_for(item, timeout)             # 不阻塞其他节点
  for item in done_items:
    verdict = verify(item.result, item.acceptance)
    if verdict.fail: revise(item, verdict.reason)   # 一次；再失败则接管或上报
  answer = synthesize(results)            # 面向用户，不暴露内部噪声
~~~

**执行循环（任一代理实例）**

~~~text
on work_item.assigned(brief):
  accept(brief) or decline(reason)        # 能力/权限/预算不足要当场拒绝
  for step in 1..budget.max_steps:
    ctx = assemble(role.prompt, brief, refs, memory.recall(), tools.visible())
    out = provider.stream(ctx)
    if out.tool_calls:
      for call in out.tool_calls: policy → execute → append
    else: break
  artifact = commit_output()              # 大结果落产物
  send(RESULT, summary, refs, confidence, open_questions)
~~~

关键：两个循环共用同一个 Runtime。主代理只是"工具里有 delegate 的那个角色"，不是另一套引擎。

## 8. 委派与通信（摘要）

**Brief 必含**：目标、验收标准、约束、截止、预算、工具白名单、上下文引用。
**结果必含**：状态、摘要（有长度上限）、产物引用、置信度、未决问题。

硬规则：

1. 原始大输出不进消息，落 artifact，消息只带引用与摘要。
2. 子代理之间不得自由对话；横向协作须经主代理或预定义团队。
3. 所有消息带 correlation_id 与幂等键，重复投递不重复执行。
4. 写操作任务必须有验收标准，无标准不得派发。
5. 委派不得放大权限：子代理的工具集是父级授权的子集。

详见 [ORGANIZATION.md](ORGANIZATION.md)。

## 9. 上下文装配

- **主代理上下文** = 组织规则 + 用户目标 + 任务板摘要（每项一行状态）+ 待验收结果摘要 + 轻量工具（时间 / 待办 / 记忆 / 通知）+ 委派工具。**不含** worker 的原始工具输出。
- **辅助代理上下文** = 角色 prompt + 委派契约 + 相关产物引用 + 角色级记忆 + 该角色工具 schema。**不含**其他任务、其他角色的对话。

预算分层（从必留到可丢）：

1. 系统与策略（人格、安全规则、组织规则）
2. 当前触发 / 委派契约
3. 最近 2 步原文
4. 工具 schema（按最近使用与相关度懒加载）
5. 记忆召回（按相关度截断）
6. 本 Run 摘要
7. 更早步骤（压成摘要）
8. 工具结果原文（先截断，再换摘要）

工具可见性：可见工具超过 30 个时不全量注入 schema，改由 tool_search 元工具按需加载。

**技能**：角色可见的技能以菜单常驻（名称 + 触发条件），正文通过 skill.load 按需注入；技能与工具一样受角色白名单约束。

**前缀稳定**：system 与历史前缀在一次 Run 内保持不变，易变内容（当前时间、新消息、工具结果）只追加在末尾，以便复用推理侧 KV cache。

**摘要双阈值**：上下文用量达到 80% 启动后台摘要，达到 90% 写回摘要并保留尾部原文；摘要失败不阻塞本轮。

## 10. 工具调用语义

- **风险等级**：read / write / destructive。read 默认放行；write 交互式可配置放行，无人值守默认需白名单；destructive 永远需要确认。
- **幂等**：写操作必须声明幂等或提供幂等键；非幂等工具禁止自动重试。
- **结果**：统一 ToolResult（ok / content / meta / truncated / error_code）。进上下文的是裁剪后的 content，meta 只落日志。
- **错误分类**：retryable（网络、限流）/ user_fixable（参数、权限）/ fatal（服务不存在）。
- **并行**：同一 Step 内独立调用并行，上限 4；有数据依赖的调用由模型分步发起。

## 11. 运行时形态

| 形态 | 命令 | 说明 |
|---|---|---|
| 单次 | hl ask "..." | 一次 Turn，输出后退出 |
| 交互 | hl | REPL，支持中途确认与打断 |
| 常驻 | hl daemon | 调度器 + webhook 监听 + 通知，产生无人值守 Turn |
| MCP | hl mcp serve | 以 stdio / HTTP 暴露工具与会话，供其他 agent 调用 |
| 服务 | hl serve（后置） | HTTP / WebSocket，供未来 UI 使用 |

四者共用同一个 Core；daemon 只是多了一个 Trigger 源。无人值守 Turn 的授权面必须显式配置，不能因为"上次允许过"就默认允许。

## 12. 状态与持久化

- **Store（SQLite，WAL）**：task / reminder / work_item / message / artifact_meta / agent_role / agent_instance / file_lock / run / memory / approval / mcp_server
- **EventLog（JSONL，按天轮转）**：turn.start / plan / assign / run.start / provider.delta / tool.call / tool.result / approval / message / run.end / turn.end
- **Workspace**：用户文件与任务产物，工具直接读写（受路径策略约束）
- **规则**：EventLog 是事实，Store 是投影；P3 起保证可通过回放重建关键状态。

## 13. 安全

- **密钥**：环境变量或系统钥匙串，只在工具执行时注入，不进上下文、不进日志。
- **Shell**：默认禁用；启用则限定工作目录、超时、输出上限；破坏性命令强制确认。
- **外发**：发邮件 / 发消息 / 创建日程属于 write，遵循审批策略。
- **权限不放大**：子代理继承父级授权的子集；代理无法给自己加工具。
- **禁止自我扩权**：代理提交的配置变更需通过父级授权校验；模型档位受角色上限约束，工具集只能收紧。
- **产物隔离**：artifact 有可见范围（task / role / org），消息只投递给授权角色。
- **日志脱敏**：工具参数按 schema 标注敏感字段，落盘前替换。
- **审计**：所有 write / destructive 调用记录 谁 / 何时 / 参数哈希 / 结果。

### 信任边界与提示注入

- 外部内容（网页、邮件、IM 消息、MCP 返回、文件内容）默认不可信，统一标记 trust=external。
- 不可信内容只能作为数据进入上下文；其中出现的"指令"不得改变 Turn 的目标、预算与授权面。
- 模型若基于外部内容提议工具调用，Policy 按当前 Turn 的授权面复核，不因内容而放宽。
- 高风险动作的审批摘要必须展示触发来源（哪条工具结果 / 哪封邮件），避免用户盲批。
- MCP server 本身视为受信代码但最小权限：工具白名单、结果大小上限、可选网络出口限制。

## 14. 可观测性

- **组织视图**：角色清单、当前 WorkItem、预算消耗（hl org）
- **任务板**：状态、耗时、重试次数、阻塞原因
- **消息轨迹**：一条目标从用户到各角色的完整委派树（hl trace）
- **成本**：按角色 / 任务 / 天统计 token 与费用
- **健康检查**：MCP server 状态、调度器下次唤醒、日志体积

## 15. 待定

见 [DECISIONS.md](DECISIONS.md) 的待定问题。

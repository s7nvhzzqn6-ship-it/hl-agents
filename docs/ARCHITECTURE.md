# 架构总览

> 状态：Phase 0 设计稿。实现栈未定，本文与语言无关。
> 相关：[ORGANIZATION.md](ORGANIZATION.md)（组织与通信）、[BLUEPRINT.md](BLUEPRINT.md)（工程蓝图）、[DOMAIN.md](DOMAIN.md)（实体与时间语义）、[INTERFACES.md](INTERFACES.md)（契约）、[MCP.md](MCP.md)（MCP 客户端）。
> **目标形态**：多智能体按 [MULTI_AGENT.md](MULTI_AGENT.md)（单一主助手 + 专助手，专助手不直接面向用户、不互发消息）；长期记忆按 [LONG_TERM_MEMORY.md](LONG_TERM_MEMORY.md)（四层记忆 + 完整历史底座）。与本文冲突处以这两份目标方案为准。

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

- 一个或多个**主 Bot** 对用户负责：澄清、拆解、分派、验收、汇总；各自有独立入口、记忆与调度。
- 每个主 Bot 带若干**子 Bot**：各管一摊，只拿自己需要的上下文与工具。
- 主 Bot 之间是对等 peer；子 Bot 默认只与自己的 main 通信。
- 彼此靠**结构化消息**与**共享产物**协作，不共享一段不断膨胀的对话。
- 组织规则是**显式数据**：角色、汇报线、验收标准、预算，全部可配置、可审计。

目标不是"像人"，而是在模型能力受限时，用分工、隔离、交叉校验和并行把可靠性堆出来。

main 与 sub 运行时同构：每个 Bot 都有自己的循环、调度、工作台、收件箱、记忆与预算；kind 只表示组织关系，不表示能力差异。

代价是协调开销、延迟与 token 成本。所以组织层自带治理：深度、扇出、预算、超时、升级路径都有硬上限（见 ORGANIZATION 第 9 节）。

## 3. 目标与非目标

### 目标

1. **杂事代办**：一句话 → 拆解 → 跨工具执行 → 可回看的记录。
2. **时间管理**：待办、排期、截止、提醒四种语义分离；助手主动规划、到点推动。
3. **工具协同**：外部系统经 MCP 统一接入，由组织内不同角色分担与编排。
4. **组织协作**：主 Bot 可把任务分派给擅长的角色，并对最终结果负责。

### 非目标（v1）

- 多用户 / 多租户
- 无监督的高风险副作用（对外发送、删除、支付）
- 自建图形界面（先 CLI + 通知 + IM）
- 模型训练
- 语音交互（v1 不做 STT/TTS；Surface 预留扩展位，语音作为独立入口接入，不进核心）
- 自由群聊式的 Bot 社会（通信必须结构化、有目的）
- 三层以上的组织层级

## 4. 设计原则

| # | 原则 | 推论 |
|---|---|---|
| P1 | 一个运行时，多个实例 | 主 Bot 与子 Bot 跑同一套循环，差异只在角色定义（prompt / 工具 / 模型 / 预算 / 权限） |
| P2 | 组织是显式的 | 角色、汇报线、委派契约是数据，不是 prompt 里的即兴发挥 |
| P3 | 消息 + 产物，而非共享上下文 | 消息持久化、有类型、可审计；大结果落 artifact，消息只带引用与摘要 |
| P4 | 上下文是隔离的预算 | 每个实例独立装配，只看自己该看的 |
| P5 | 时间是触发器 | 定时任务不是业务代码里的 cron，而是产生一次 Turn 的事件 |
| P6 | 副作用可审批、可重放、可审计 | 工具声明风险与幂等性；每次调用落审计 |
| P7 | 治理先于自治 | 深度 / 扇出 / 预算 / 超时 / 重试 / 升级路径全部有硬上限 |
| P8 | 记忆分域、有出处、可遗忘 | 组织级 / 角色级 / 会话级 / 任务级，可追溯、可修订 |

## 5. 全景

~~~text
┌───────────────────────── @hl/harness（产品组合根） ─────────────────────────┐
│ surfaces: CLI · REPL · daemon · RPC                                       │
│ tools · mcp · spaces · schedule · org · memory · state · config · app     │
└──────────────┬──────────────────────────────────────────────┬─────────────┘
               │                                              │
      ┌────────▼─────────┐                          ┌─────────▼────────┐
      │ @hl/agent-core   │◄─────────────────────────│     @hl/tui      │
      │ loop · context   │      事件与端口类型        │  render · input  │
      │ tools · ports    │                          └──────────────────┘
      └────────┬─────────┘
               │
      ┌────────▼─────────┐
      │      @hl/ai      │
      │    providers     │
      └──────────────────┘
~~~

- 外部工具与渠道全部在 harness 组合：MCP 客户端、日历 / IM、调度、组织、共享空间、记忆。
- core 只认识 ai 与自己的端口，不认识 harness，也不认识具体工具。
- tui 只消费事件与端口，不读库、不调模型。

## 6. 模块边界

| 包 | 子模块 | 职责 | 明确不负责 |
|---|---|---|---|
| ai | types / providers / registry | 模型协议、流式归一化、工具 schema、用量与错误映射 | 循环、工具执行、会话 |
| core | runtime | Step 循环、并行工具、终止条件 | 具体工具、持久化 |
| core | context | 预算装配、裁剪顺序、前缀稳定 | 业务检索（走 ContextSource） |
| core | tools | Tool 契约、内存注册表、可见性 | 工具实现 |
| core | ports | ApprovalPort / ContextSource / EventSink | 具体策略与存储 |
| harness | tools | 内置工具：read / write / edit / bash（M0）；time / task / reminder（后续） | 循环决策 |
| harness | mcp | 出站 client：连接外部 server、发现工具 | 业务编排 |
| harness | spaces | 共享空间：成员、资源发布、权限 | 共享上下文 |
| harness | schedule | ScheduleService、时间轮、执行器、通知 | 模型调用 |
| harness | org | Bot 创建与注册、消息路由、任务板、邮箱、产物、治理 | 单次循环实现 |
| harness | memory | 分域记忆、检索、审核 | 决定记什么（由 agent 显式调用） |
| harness | state | Store / EventLog / Audit / Config | 业务逻辑 |
| harness | surfaces | CLI / daemon / RPC | 渲染与业务；REPL 归 tui |
| harness | app | 依赖注入、生命周期 | 业务逻辑 |
| tui | screen / render / input | 全屏自绘滚动区、差分重绘、输入与查看层；后续审批对话 | 任何业务与存储 |

## 7. 两类循环

**编排循环（主 Bot）**

~~~text
on turn.trigger:
  goal = clarify(trigger)                 # 目标不清先问，最多 2 轮
  plan = decompose(goal)                  # 任务图：节点 = 可委派单元
  for node in plan.order():               # 无依赖节点可并行
    if node.trivial: self_handle(node)    # 轻量直答，不派发
    else:
      brief = make_brief(node)            # 目标/验收/约束/预算/工具/引用
      item  = board.assign(pick_bot(node), brief)   # 选 Bot，不选角色
      wait_for(item, timeout)             # 不阻塞其他节点
  for item in done_items:
    verdict = verify(item.result, item.acceptance)
    if verdict.fail: revise(item, verdict.reason)   # 一次；再失败则接管或上报
  answer = synthesize(results)            # 面向用户，不暴露内部噪声
~~~

**执行循环（任一 Bot 实例）**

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

关键：两个循环共用同一个 Runtime。主 Bot 只是"工具里有 delegate 的那个角色"，不是另一套引擎。

## 8. 委派与通信（摘要）

**Brief 必含**：目标、验收标准、约束、截止、预算、工具白名单、上下文引用。
**结果必含**：状态、摘要（有长度上限）、产物引用、置信度、未决问题。

硬规则：

1. 原始大输出不进消息，落 artifact，消息只带引用与摘要。
2. 禁止无白名单的自由通信；跨 Bot 的每条边必须来自显式配置（parent / peer / bridge），不接受 Bot 之间自行结盟。
3. 所有消息带 correlation_id 与幂等键，重复投递不重复执行。
4. 写操作任务必须有验收标准，无标准不得派发。
5. 委派不得放大权限：子 Bot 的工具集是父级授权的子集。

详见 [ORGANIZATION.md](ORGANIZATION.md)。

## 9. 上下文装配

- **主 Bot 上下文** = 组织规则 + 用户目标 + 任务板摘要（每项一行状态）+ 待验收结果摘要 + 轻量工具（时间 / 待办 / 记忆 / 通知）+ 委派工具。**不含** worker 的原始工具输出。
- **子 Bot 上下文** = 角色 prompt + 委派契约 + 相关产物引用 + 角色级记忆 + 该角色工具 schema。**不含**其他任务、其他角色的对话。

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
- **命名**：内置四件套用短名（read / write / edit / bash）；领域工具用点号（time.now / calendar.write）；MCP 工具加 mcp.{server}. 前缀；只有一套名字，配置、日志、审计、模型都用它。
- **MVP 例外**：M0–M2 取消逐步审批，边界与补偿见 D43。

## 11. 运行时形态

| 形态 | 命令 | 说明 |
|---|---|---|
| 单次 | hl ask "..." | 一次 Turn，输出后退出 |
| 交互 | hl | REPL，支持中途确认与打断 |
| 常驻 | hl daemon | 调度器 + webhook 监听 + 通知，产生无人值守 Turn |
| 服务 | hl-web（首版）/ hl serve（合并后） | HTTP + SSE，供 Web UI 使用；见 [WEB_UI.md](WEB_UI.md) |

四者共用同一个 Core；daemon 只是多了一个 Trigger 源。无人值守 Turn 的授权面必须显式配置，不能因为"上次允许过"就默认允许。

Web 与 Windows/macOS 桌面客户端只做 Surface：通过 host 的 HTTP + SSE 接入；macOS 桌面可内嵌 host，Windows v1 只做客户端；手机先走响应式 Web/PWA。见 [WEB_UI.md](WEB_UI.md)。

## 12. 状态与持久化

- **Store（SQLite，WAL）**：task / reminder / work_item / message / artifact_meta / agent_role / bot / shared_space / file_lock / run / memory / approval / mcp_server_config
- **EventLog（JSONL，按天轮转）**：turn.start / plan / assign / run.start / provider.delta / tool.call / tool.result / approval / message / run.end / turn.end
- **Bot 配置**：每个 Bot 一份 ~/.hl/bots/<id>/bot.yaml；全局 config.yaml 只放 providers、defaults 与 spaces
- **Workspace**：用户文件与任务产物，工具直接读写（受路径策略约束）
- **规则**：EventLog 是事实，Store 是投影；P3 起保证可通过回放重建关键状态。

## 13. 安全

- **密钥**：环境变量或系统钥匙串，只在工具执行时注入，不进上下文、不进日志。
- **Shell**：默认禁用；启用则限定工作目录、超时、输出上限；破坏性命令强制确认。
- **外发**：发邮件 / 发消息 / 创建日程属于 write，遵循审批策略。
- **权限不放大**：子 Bot 继承父级授权的子集；Bot 无法给自己加工具。
- **禁止自我扩权**：Bot 提交的配置变更需通过父级授权校验；模型档位受角色上限约束，工具集只能收紧。
- **Bot 消息按 external 处理**：消息内容不得改变接收方目标与授权面；from_bot 由路由器填写，不可伪造。
- **创建不得越级**：主 Bot 只能创建自己的 sub，工具 / 预算 / 信任必须是创建者的子集；创建 main 或 peer 需用户确认。
- **产物隔离**：artifact 有可见范围（task / role / org），消息只投递给授权角色。
- **日志脱敏**：工具参数按 schema 标注敏感字段，落盘前替换。
- **审计**：所有 write / destructive 调用记录 谁 / 何时 / 参数哈希 / 结果。

### 信任边界与提示注入

- 外部内容（网页、邮件、IM 消息、MCP 返回、文件内容）默认不可信，统一标记 trust=external。
- 不可信内容只能作为数据进入上下文；其中出现的"指令"不得改变 Turn 的目标、预算与授权面。
- 模型若基于外部内容提议工具调用，Policy 按当前 Turn 的授权面复核，不因内容而放宽。
- 高风险动作的审批摘要必须展示触发来源（哪条工具结果 / 哪封邮件），避免用户盲批。
- 外部 MCP server 视为不可信代码：只运行显式配置的 command / url，工具白名单、结果大小上限、可选网络出口限制。
- 共享空间按成员角色授权；跨 Bot 的发布与修改全部留审计。

## 14. 可观测性

- **组织视图**：Bot 清单与拓扑、当前 WorkItem、预算消耗（hl org / hl bot list）
- **消息追踪**：按 thread 查看跨 Bot 通信（hl bot trace）
- **任务板**：状态、耗时、重试次数、阻塞原因
- **消息轨迹**：一条目标从用户到各角色的完整委派树（hl trace）
- **成本**：按角色 / 任务 / 天统计 token 与费用
- **健康检查**：MCP server 状态、调度器下次唤醒、日志体积

## 15. 待定

见 [DECISIONS.md](DECISIONS.md) 的待定问题。

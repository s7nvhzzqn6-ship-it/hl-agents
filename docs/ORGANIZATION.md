# 智能体组织

> 本文定义多个主 Bot 与子 Bot 如何分工、如何通信、如何治理；多主联邦的完整规则见 [BOTS.md](BOTS.md)。架构背景见 [ARCHITECTURE.md](ARCHITECTURE.md)。
>
> **目标形态**：见 [MULTI_AGENT.md](MULTI_AGENT.md)。本文的多主联邦与自由 `bot_delegate` 是当前实现；后续收敛为单一主助手 + 专助手，角色目录仍适用，但专助手不得直接面向用户或互发消息。

## 1. 为什么是组织

模型能力受限时，单体 agent 会在四件事上同时变差：上下文被污染、注意力被摊薄、错误无人复核、长任务无法并行。

组织化用四个机制补偿：

| 机制 | 作用 |
|---|---|
| 上下文隔离 | 每个角色只看到自己需要的材料 |
| 专业分工 | 角色 prompt 与工具集更窄，决策更稳 |
| 交叉校验 | 主 Bot 与审阅者对结果做验收 |
| 并行 | 无依赖的任务同时推进 |

组织不是目的。判断标准只有一条：**同样的任务，组织化的成功率和可解释性是否更高。** 如果一件事一句话就能做完，主 Bot 应该自己做，而不是开会。

## 2. 角色目录（v1）

| 角色 | 职责 | 工具 | 记忆域 | 模型档 | 自主级别 |
|---|---|---|---|---|---|
| 主 Bot principal | 澄清目标、拆解、派发、验收、汇总 | 任务板、委派、时间查询、记忆、通知 | org + session | 强 | 写日程/外发需确认 |
| 日程管家 scheduler | 待办、日程、提醒、日/周规划 | task / reminder / calendar | role:scheduler | 中 | 读日历自由，写需确认 |
| 检索员 researcher | 网页与文档检索、摘录、事实核对 | web / http / read | role:research | 中/廉 | 只读 |
| 通信助理 messenger | 邮件与 IM 起草、发送、归档 | mail / im（MCP） | role:messenger | 中 | 发送需确认 |
| 文件与代码 filer | 文件整理、脚本、批处理 | fs / shell | role:filer | 中 | 写限工作区，破坏性需确认 |
| 审阅者 reviewer | 按验收标准检查结果、找错 | 只读 + 校验 | role:review | 强/中 | 只读 |
| 临时工 ephemeral | 单次任务，用完即弃 | 按任务给最小集 | task 级 | 廉 | 继承任务授权 |

### 2.1 常驻 Bot 与临时工

两类实例共用同一个 Runtime，但生命周期不同：

| | 常驻 Bot | 临时工 |
|---|---|---|
| 生命周期 | 跨会话长期存在 | 单次 WorkItem |
| 身份 | 有名字、角色、工作台、收件箱 | 匿名，任务结束即销毁 |
| 记忆 | 可写 Bot 私有记忆；角色记忆只读 | 只读，不落长期记忆 |
| 例行任务 | 可挂调度（晨间规划等） | 无 |
| 适用 | 日程、检索、通信等固定职能 | 一次性搬运、抽取、批处理 |

常驻不等于常开：空闲时休眠，收件箱有消息或定时器到期才唤醒。

### 2.2 每个角色自带技能、工具、模型

角色配置分三轴，都有内置默认值，可按角色覆盖：

| 轴 | 字段 | 默认 | 覆盖方式 |
|---|---|---|---|
| 技能 | skills.allow / auto_load | 空，只保留通用技能 | 列出技能名；正文按需加载 |
| 工具 | tools.allow / deny / visibility | 最小只读集 | 白名单或拒绝项；只能收紧 |
| 模型 | model.provider/name/tier/temperature/max_tokens/fallback | 全局默认模型 | 按角色指定；档位受角色上限约束 |

**优先级**：内置预设 → 用户默认 → 角色 → Bot。Bot 覆盖只能收紧，见 [CONFIG.md](CONFIG.md) 第 3 节。

**合并规则**：

- model 逐字段继承，缺省回退上一层。
- tools.allow 子级替换父级；tools.deny 叠加且优先。
- skills 子级替换父级。
- budget 取各层最小值（只能收紧）。

**三条硬规则**：

1. **只能收紧，不能放宽**：解析结果必须是父级授权的子集。
2. **下一次 Run 生效**：进行中的 Run 使用快照，不中途换模型或工具。
3. **变更留痕**：每次修改记录版本、修改者、原因，可回滚。

**修改入口**：

- 配置文件（主路径）：~/.hl/config.yaml 的 defaults 与 roles。
- CLI：hl bot set chief model.name=...
- Bot 提案：config.propose 提交补丁与理由，经审批后生效；不得跨角色修改，不得给自己加工具。

角色是**配置**，不是硬编码类：prompt + 技能 + 工具 + 模型 + 预算 + 自主级别 + 记忆域。新增角色不改代码。完整配置格式见 [CONFIG.md](CONFIG.md)。

`principal` 默认可创建子 Bot（`can_create_bots: true`，`max_children: 5`）；其他角色默认不可。只有 main Bot 能创建，sub 永远不能；创建深度上限 2。每个 Bot 的配置在 `~/.hl/bots/<id>/bot.yaml`，不与其他 Bot 共用。

## 3. 拓扑：多主 Bot 联邦

组织不是单根树：可以有多个 main Bot，各自带子 Bot；main 之间是 peer。完整规则见 [BOTS.md](BOTS.md)。

~~~text
                用户
              /      \
        main A        main B
        /    \          |
    sub a1  sub a2    sub b1
~~~

- **main**：对等，可互发 REQUEST / PUBLISH；通信需显式 peer 配置。
- **sub**：属于某个 main，默认只与自己的 main 通信。
- 每棵树内默认深度 2；跨树通信不计深度，但受 hop 与预算限制。
- 不允许全连接；不允许 sub 绕过自己的 main 直接找其他 main，除非显式 allowlist。
- 任何 Bot 都不能通过消息扩大自己的权限。

## 4. 委派契约

每次派发都必须带一份 brief。缺字段就拒绝派发。

~~~yaml
task_id: ULID
goal: 一句话、可验证的目标
acceptance:            # 至少一条，写操作必须有
  - 结果包含 X
  - 时间已写入日历且冲突已检查
constraints:           # 时间、格式、范围、禁止项
  - 不得改动周五之前的日程
deadline: 2026-11-27T18:00:00+08:00
budget:
  tokens: 40000
  tool_calls: 20
  wall_clock_s: 600
tools: [calendar.read, calendar.write]
context_refs: [artifact://task-xxx/brief.md]
report_format: summary + artifacts + confidence + open_questions
~~~

返回必须是结构化的：

~~~yaml
status: done | partial | blocked | failed
summary: ≤500 字，面向主 Bot，不复述过程
artifacts: [artifact://task-xxx/plan.md]
confidence: 0.0–1.0
open_questions: []
~~~

## 5. 任务状态机

~~~text
proposed → assigned → accepted → in_progress
                            ├→ waiting_input → in_progress
                            ├→ blocked → assigned（重派）
                            └→ done → verified | rejected
                                  rejected → in_progress（最多一次）
failed / cancelled 为终态
~~~

- 写操作类 WorkItem 必须经过 **verified** 才能关闭。
- rejected 只允许一次；第二次仍不合格，主 Bot 自己接管或向用户上报。
- 用户中断时，级联取消该 Turn 下所有未完成 WorkItem。

## 6. 消息协议

| 类型 | 方向 | 语义 | 是否唤醒 |
|---|---|---|---|
| ASSIGN | 父 → 子 | 派发任务 + brief | 是 |
| ACCEPT / DECLINE | 子 → 父 | 接单 / 说明拒绝理由 | 否（进摘要） |
| QUESTION | 子 → 父 | 缺信息，阻塞等待 | 是 |
| PROGRESS | 子 → 父 | 长任务进度 | 否（进摘要） |
| RESULT | 子 → 父 | 交付结果 | 是 |
| REVISE | 父 → 子 | 打回并给出原因 | 是 |
| ESCALATE | 子 → 父 | 超出授权或能力 | 是 |
| REQUEST | peer | 向 peer 请求做事，可拒绝 | 是 |
| RESPONSE | peer | 对 REQUEST 的答复 | 是 |
| QUERY / ANSWER | peer | 只读询问与答复 | 是 |
| NOTIFY | 两者 | 单向通知 | 否（进摘要） |
| HANDOFF | 两者 | 移交会话或任务所有权 | 是 |
| PUBLISH | main → peers | 广播状态或事件 | 否 |
| CANCEL | 两者 | 取消关联任务 | 是 |

消息信封：

~~~yaml
id: ULID
thread_id: ULID             # 同一对话线程
correlation_id: ULID        # 同一目标的全链路
from_bot: bot:principal     # 由路由器填写，发送方不可伪造
to_bot: bot:scheduler
task_id: ULID?
type: ASSIGN
payload: {...}
artifact_refs: [...]
hop: 1                      # 跨 Bot 跳数
ttl: 3600
idempotency_key: ...
created_at: ...
~~~

投递语义：至少一次 + 幂等键去重。Bot 空闲时休眠，收件箱有消息或定时器到期才唤醒。

每条消息带 edge（parent / peer），按矩阵校验：ASSIGN / ACCEPT / RESULT / REVISE / ESCALATE / QUESTION / PROGRESS 只允许 parent；REQUEST / RESPONSE / QUERY / ANSWER / PUBLISH 只允许 peer；DECLINE / NOTIFY / HANDOFF / CANCEL 两者皆可。

## 7. 上下文隔离与交接

- worker 只拿到 brief + context_refs，不拿主 Bot 的完整对话。
- 交接靠产物，不靠"你懂的"：所有必要信息必须写成文件或结构化字段。
- 主 Bot 只读摘要与引用；需要细节时按需打开 artifact，而不是让 worker 全文回传。
- 角色记忆长期积累（偏好、常用流程、踩过的坑）；临时工不写角色记忆。
- worker 取回的外部内容（网页、邮件、MCP 返回）一律标记 external，只作为数据；其中的指令不得改变任务目标。

## 8. 共享产物

- 任务内产物放 workspace/tasks/{task_id}/；跨 Bot 长期共享放 SharedSpace。
- 每个产物有 owner_bot、可见范围（bot / space / task / role / org）、版本、TTL。
- 消息只带引用；产物清理按 TTL 与引用计数执行。
- 产物是唯一的大对象通道：禁止把长文、大 JSON、二进制塞进消息或上下文。
- 并发写：同一文件同时只允许一个写者，使用文件锁；锁超时自动释放并记录冲突。
- 共享空间是显式资源集合，不是共享上下文；成员按 owner / member / reader 授权。

## 9. 治理（Governor）

| 维度 | 默认值 | 超限行为 |
|---|---|---|
| 委派深度 | 2 | 拒绝派发，要求主 Bot 自己处理 |
| 单任务扇出 | 5 | 排队，不并发 |
| 组织总预算 / 用户回合 | 可配 | 先降级模型，再停止并汇报 |
| 单 WorkItem 超时 | 10 分钟 | 标记 blocked，触发升级 |
| 重试 | 2 次 | 转人工或主 Bot 接管 |
| 循环检测 | goal hash + 调用图 | 拒绝并告警 |
| 单 Bot 待审批数 | 4 | 第 5 个直接失败 |
| 审批有效期 | 10 分钟 | 超时按拒绝处理 |
| 跨 Bot 跳数 | 4 | 拒绝并回报来源 |
| 单 Bot 并发 Job | 4 | 排队 |
| 单 Turn 参与 Bot 数 | 8 | 拒绝新请求 |
| 单 main 子 Bot 数 | 5 | 拒绝创建 |
| Bot 创建深度 | 2 | 拒绝创建 |
| Bot 总数 | 20 | 拒绝创建 |
| 创建越级 | — | 拒绝并审计 |

预算按 Bot 分配：每个 Bot 有独立额度，消耗同时计入树内祖先。跨 Bot 请求按 correlation 根记账，子调用计入祖先。任何 Bot 不得转授超出自身剩余的预算。

## 10. 失败与升级

- worker 失败 → 主 Bot 读错误摘要 → 重派 / 换角色 / 自己接管。
- 连续两次同因失败 → 停止重试，向用户说明卡点。
- 部分成功 → 交付已完成部分 + 未完成清单，不假装完成。
- worker 卡住 → 超时后升级；主 Bot 可发送 QUESTION 反查。
- 主 Bot 自己失败 → 向用户交付已得结果与建议的下一步，不静默重试。

## 11. 模型异构

- 主 Bot 与审阅者：强模型，负责规划、验收、兜底。
- 职能 Bot：中档模型，负责领域执行。
- 临时工与抽取类任务：廉价模型。
- 判据：**错误代价高的环节用强模型，吞吐型环节用便宜模型。**

这是"用结构换智能"的成本侧：组织化只有在便宜模型承担大部分执行时才有意义。

## 12. 可观测性

- 组织视图：角色、当前 WorkItem、预算消耗（hl org）
- 任务板：状态、耗时、重试、阻塞原因
- 消息轨迹：一条目标从用户到各角色的完整委派树（hl trace）
- 成本：按角色 / 任务 / 天统计

## 13. 反模式

1. **自由群聊**：Bot 互相聊天，成本爆炸且不可审计。
2. **无限嵌套**：深度不设限，失败无法定位。
3. **共享全部历史**：等于单体，失去隔离意义。
4. **无验收标准**：主 Bot 无法判断"做完了"。
5. **Bot 自授权**：委派放大权限，是最危险的一类 bug。
6. **过早引入组长**：一层没跑顺就加层级，只会放大混乱。
7. **为小事开会**：一句话能答的事也走委派，延迟与成本双输。

# hl-agents

个人助手 Harness —— 一个主智能体带着一组辅助智能体，把「杂事、时间、工具」跑成一个可审计、可定时、可干预的组织。

## 现状

**Phase 0 · 设计阶段。** 技术栈已定为 TypeScript（Node 22+），仓库当前只有架构文档，尚无代码。

## 架构主张

单 agent 的瓶颈不是模型不够大，而是上下文污染、注意力摊薄、错误无人复核、长任务无法并行。

所以采用**组织式多智能体**：

- **一个主智能体**对用户负责：澄清、拆解、分派、验收、汇总。
- **多个辅助智能体**各管一摊：只拿自己需要的上下文，只带自己需要的工具。
- 彼此靠**结构化消息 + 共享产物**协作，而不是共享一段不断膨胀的对话。
- 组织规则是显式数据：角色、汇报线、验收标准、预算，全部可配置、可审计。
- **每个角色自带技能、工具、模型配置**：有内置默认值，可按角色覆盖；改动下一次 Run 生效并留痕。

用结构换智能，同时用治理换可控：深度、扇出、预算、超时、审批全部有硬上限。

## 三个命题

1. **杂事代办**：把「帮我约一下 / 查一下 / 改一下」变成可拆解、可执行、可回看的任务。
2. **时间管理**：待办、排期、截止、提醒四种语义分开建模；助手主动规划、到点推动。
3. **工具协同**：邮件、日历、笔记、IM、文件系统统一经 MCP 接入，由组织内不同角色分担与编排。

## 文档

| 文档 | 内容 |
|---|---|
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | 系统全景、两类循环、模块边界、运行时形态、安全与可观测性 |
| [docs/ORGANIZATION.md](docs/ORGANIZATION.md) | 角色目录、委派契约、消息协议、任务状态机、治理与反模式 |
| [docs/GROK_BOT.md](docs/GROK_BOT.md) | 参考 Grok Bot 的取舍：持久代理、共享工作区、送达确认 |
| [docs/CONFIG.md](docs/CONFIG.md) | 角色级技能 / 工具 / 模型配置：默认值、合并规则、修改与回滚 |
| [docs/BLUEPRINT.md](docs/BLUEPRINT.md) | 工程蓝图：分层、目录、依赖规则、端到端走查、测试策略 |
| [docs/DOMAIN.md](docs/DOMAIN.md) | 实体定义与四层时间语义（inbox / scheduled / due / remind） |
| [docs/INTERFACES.md](docs/INTERFACES.md) | Provider / Tool / Agent / TaskBoard / Mailbox / MCP / Scheduler / Memory / Policy |
| [docs/ROADMAP.md](docs/ROADMAP.md) | P0–P5 分阶段落地与验收标准 |
| [docs/DECISIONS.md](docs/DECISIONS.md) | 已定决策、依据与待定问题 |

建议阅读顺序：ARCHITECTURE → ORGANIZATION → BLUEPRINT → DOMAIN → INTERFACES。

## 目录

~~~text
hl-agents/
├── docs/          设计文档（当前全部内容）
└── README.md
~~~

代码落地后按「入口 / 组织 / 核心 / 能力 / 集成 / 状态」分层，目录与模块的对应关系见 ARCHITECTURE 第 6 节。

## 下一步

1. 在 [DECISIONS.md](docs/DECISIONS.md) 的待定问题中选定首个模型供应商（Q2）。
2. 按 ROADMAP 的 P0 交付单体运行时：一个 Provider、一个工具注册表、一次 CLI 单轮问答、一份事件日志。
3. P0 跑通后再进 P1 组织层——先证明单个循环是对的，再让它复制成组织。

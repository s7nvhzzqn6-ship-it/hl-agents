# 最小可运行纵切（MVP）

> 推进方式：**每条纵切都能跑、能演示、能回滚**，不做"只完成一半的层"。
> 能力地图见 [ROADMAP.md](ROADMAP.md)；本文是实际施工顺序。
> 多智能体与长期记忆的目标方案分别见 [MULTI_AGENT.md](MULTI_AGENT.md) 与 [LONG_TERM_MEMORY.md](LONG_TERM_MEMORY.md)；M4 / M5 的验收以目标方案为准。

## 原则

1. 先打通一条最薄的端到端路径，再逐层加厚。
2. 每一轮都必须有可执行的演示命令和可检查的日志。
3. 契约先冻结，实现可以换；不允许为了快而绕开 contracts。
4. 每轮结束更新文档与契约测试，不把债留到下一轮。

| 里程碑 | 涉及模块 |
|---|---|
| M0 | ai + core + harness（config / tools / cli）+ tui（REPL） |
| M1 | harness（mcp client）+ core（ToolRegistry 扩展） |
| M2 | harness（state / eventlog）+ core |
| M3 | harness（schedule / state / surfaces） |
| M4 | harness（org / spaces）+ tui（最小） |
| M5 | harness（memory / integrations） |

## M0 · 最小可用 agent

**目标**：敲 hl 进终端，用 DeepSeek 对话；模型能自己调 read / write / edit / bash 完成任务。

- 配置：~/.hl/config.yaml 或项目 .hl/config.yaml，含 DeepSeek model 与 key
- 入口：packages/harness/bin/hl.mjs；pnpm link --global 后可直接敲 hl，开发期可 node packages/harness/bin/hl.mjs
- ai/deepseek：OpenAI 兼容、流式、工具调用
- core/tools：Tool 契约 + 最小 ToolRegistry
- core/runtime：Step 循环、工具结果回填、最大步数
- CLI 为每次输入生成合成 turnId / runId（cli-<ulid>），budget 默认 { maxSteps: 16, maxToolCalls: 32 }
- DeepSeek 失败策略：401/403 直接失败；429/5xx 由 core/runtime 重试 2 次；单次 120s 超时
- harness/tools：read / write / edit / bash
- harness/config：加载配置，key 支持 api_key 或 api_key_env
- tui：全屏自绘会话滚动区（行缓冲 / 差分重绘 / 滚轮与点击 / resize）、自定义输入框（横线 / 多行 / 历史 / 命令面板）、彩色 REPL、启动横幅、流式 markdown、语法高亮、长内容折叠、长循环轨迹折叠、工具卡片、spinner、状态行
- tui 命令：/help /tools /model /workspace /cost /expand /raw /mouse /reset /clear /exit；`/` 与 Tab 提示
- 结构化日志写 ~/.hl/logs/hl-YYYY-MM-DD.jsonl；--verbose 才打到 stderr
- FakeProvider：脚本化返回一次 write 调用与最终文本
- 测试：4 个工具契约、runtime 工具回填、CLI 冒烟、TUI 渲染（markdown / 宽度 / 视口 / banner）

**工具边界**：

| 工具 | 作用 | 边界 |
|---|---|---|
| read | 读文件 | 仅 workspace；realpath；offset/limit 按行；单次 64KB |
| write | 写文件 | 仅 workspace；realpath；自动建目录；原子覆盖写；单次 1MB |
| edit | 精确替换 | 仅 workspace；唯一匹配；原子替换；文件 ≤1MB |
| bash | 执行命令 | HOME=cwd=workspace；30s；捕获 1MB，只回 64KB；--noprofile --norc；默认开启；--no-bash 关闭；非 0 退出 → ok=false + exitCode |

工具结果进上下文前统一截断到 64KB；bash 捕获 1MB 但不全量进上下文。

工具错误码：INVALID_ARGS / NOT_FOUND / PATH_OUTSIDE_WORKSPACE / AMBIGUOUS_MATCH / TOO_LARGE / TIMEOUT / EXIT_NONZERO / PERMISSION。

**演示**：

1. hl
2. 在提示符输入：在 notes/ 下写一个 hello.md，内容是一句话总结今天
3. 模型调 write，文件落盘
4. 模型回复路径与摘要
5. 再输入：读回来给我看 → 模型调 read

**验收**：FakeProvider 离线测试全绿；没有 key 时给出可读错误；write/edit 越出 workspace 被拒；bash 有超时与输出上限，默认开启、--no-bash 可关闭；非法 tool args 返回结构化错误给模型；每次工具调用有 name / duration / ok 日志；真实 key 手工跑通写文件与读回。

**安全边界**：MVP 是本地可信模式，write/edit/bash 不逐步审批，但必须满足：

- key 优先 api_key_env；写进配置时 chmod 0600，且不得放在 workspace 内
- 启动拒绝 workspace = /、$HOME；workspace 内的 .hl/config.yaml 若含 api_key 则拒绝启动
- 工具 deny-list：.hl/config.yaml、.env、~/.ssh；配置里的 api_key 必须位于 workspace 之外
- 所有路径先 realpath；workspace 内指向外部的 symlink 一律拒绝
- write/edit 原子写（temp + rename），不跟随 symlink
- bash 用 --noprofile --norc，HOME 与 cwd 指向 workspace，清空 API key 等敏感环境变量
- bash 不是沙箱：仍可访问绝对路径与网络，只允许在一次性 workspace 使用
- bash 超时杀整个进程组，避免子进程残留
- bash 默认开启；需要关闭时用 --no-bash
- M0 不阻断网络；只允许在一次性 workspace 运行，不放生产凭据

审批在后续版本补。

**不做**：MCP、调度、提醒、组织、长期记忆、复杂 TUI。

## M1 · 工具桥

**目标**：harness 能作为客户端接 MCP server，工具进入统一注册表。

- harness/mcp：出站 McpManager（stdio 优先）
- core/tools：ToolRegistry 命名空间、可见性、schema 导出
- CLI：hl tool list / hl tool call（M1 新增的调试命令）
- 工具结果截断与错误映射

**演示**：接一个官方 filesystem server；在 hl 里说"列出当前目录"，模型调用 mcp.filesystem.list_directory。

**验收**：同一工具经 registry 与经 MCP 调用行为一致；超时与断连有明确错误码。

**不做**：模型决策、审批、组织。

## M2 · 会话与可靠性

**目标**：重启能继续，出错能定位，结果可回放。

- harness/state：Session / Turn / Run 持久化
- EventLog JSONL：tool.call / tool.result / run.end
- 会话恢复（hl --continue）与 /reset
- 工具结果截断、超时、abort、重试
- FakeProvider 与回放测试
- token 用量与成本统计

**演示**：hl 聊到一半退出，hl --continue 接上；hl trace 查看上一轮工具调用。

**验收**：EventLog 可回放；同一输入经 FakeProvider 两次结果一致；中断不留半条消息。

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
- 主 Bot 通过 org.bot.create 创建子 Bot：生成 bot.yaml、独立 workspace 与预算
- 每 Bot 独立调度命名空间与预算
- 角色配置解析（技能/工具/模型）
- principal + researcher 两个角色
- org.delegate / await / revise / cancel
- hl bot list / hl bot trace 查看拓扑与消息

**演示**：建两个 main Bot（work / life）；让 work 通过 org.bot.create 创建一个子 Bot，再通过 REQUEST 请 life 查一条信息；子 Bot 执行并回复；两者通过共享空间交换一份文件。

**验收**：peer 消息可回放；跨树 sub 通信默认被拒；hop 超限被拒；每 Bot 预算独立结算；非成员访问共享空间被拒；新建 Bot 有独立 bot.yaml、workspace 与预算，且不能越级授权。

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

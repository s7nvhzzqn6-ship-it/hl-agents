# 工程蓝图

> 四模块打包：ai / agent-core / harness / tui。包内保留分层，不额外拆包。
> 换语言只换实现，不换契约。契约见 [INTERFACES.md](INTERFACES.md)，模块职责见 [MODULES.md](MODULES.md)。

## 1. 四个包

| 包 | 职责 | 允许依赖 |
|---|---|---|
| @hl/ai | 模型协议、流式归一化、供应商适配 | 无 |
| @hl/agent-core | Step 循环、Tool 契约、上下文装配、端口 | ai |
| @hl/harness | 产品组合：工具、MCP、调度、组织、记忆、状态、CLI | ai, agent-core, tui |
| @hl/tui | 终端界面：全屏自绘会话滚动区、差分重绘、彩色 REPL、markdown、工具卡片、状态行 | agent-core（仅事件与端口类型） |

依赖只能自上而下，禁止反向与环。harness 是唯一组合根。

## 2. 包内目录

~~~text
pnpm-workspace.yaml
packages/
  ai/src/
    types/
    providers/        # deepseek / openai-compatible
    registry/
  agent-core/src/
    runtime/          # Step 循环
    context/          # 装配与裁剪
    tools/            # Tool 契约、内存注册表
    ports/            # ApprovalPort / ContextSource / EventSink
    events/
  harness/bin/hl.mjs  # hl 入口
  harness/src/
    tools/            # time / task / reminder / fs / http / notify / memory / org
    mcp/              # 出站 client
    spaces/           # 共享空间
    schedule/         # ScheduleService / timer wheel / executor / notifier
    org/              # bot registry / router / board / mailbox / artifacts / governor / config
    memory/
    state/            # SQLite / EventLog / Audit
    config/
    surfaces/         # cli / daemon / rpc
    app/              # 组合根
  tui/src/
    repl/             # 命令、turn 渲染、中断
    screen/           # alternate screen、会话行缓冲、视口与差分重绘
    render/           # 流式 markdown
    components/       # banner、spinner
    theme.ts          # 颜色、符号、CJK 宽度、ANSI 安全截断
    input/            # 输入框、行编辑、命令面板、鼠标与按键分发
tests/
  contract/           # 多实现一致性
  replay/             # EventLog 回放
  e2e/                # 跨包场景
  fixtures/           # 录制数据、假 MCP server
~~~

## 3. 模块清单

| 位置 | 关键接口 | 说明 |
|---|---|---|
| ai/types | Provider / Message / ToolSchema / Usage | 纯类型与错误码 |
| ai/providers | Provider 实现 | 只做协议转换，不做重试与预算 |
| ai/registry | ProviderRegistry | 编译期注册，未知 kind 启动失败 |
| core/runtime | AgentRuntime | Step 循环、并行工具、终止条件 |
| core/context | Assembler | 预算、裁剪顺序、前缀稳定 |
| core/tools | Tool / ToolRegistry | 命名空间、可见性、执行结果 |
| core/ports | ApprovalPort / ContextSource / EventSink | 由 harness 实现 |
| harness/tools | 内置工具 | read / write / edit / bash（M0）；time / task / reminder / fs / http / notify（后续） |
| harness/mcp | McpManager | 出站 MCP 客户端 |
| harness/spaces | SharedSpaceStore | 共享空间、成员与资源发布 |
| harness/schedule | ScheduleService / TimerWheel / JobExecutor | 双模式、对账、时间轮 |
| harness/org | BotRegistry / MessageRouter / TaskBoard / Mailbox / ArtifactStore / Governor | 多 Bot 联邦 |
| harness/memory | MemoryStore | 分域、检索、审核 |
| harness/state | Store / EventLog / Audit | 事实源与日志 |
| harness/surfaces | CLI / daemon / RPC | 只做 IO 与协议；REPL 由 tui 提供 |
| harness/app | 组合根 | 唯一装配具体实现的位置 |
| tui/screen | Screen / Conversation | alternate screen、行缓冲、视口、点击命中、状态行与查看层 | 不读库、不调模型 |
| tui/repl | M0 的 REPL：命令、turn 渲染、中断 | 不读库、不调模型 |
| tui/input | 输入框、行编辑、历史、命令面板、鼠标与按键分发 | 不读库、不调模型 |
| tui/render | 流式 markdown、语法高亮、折叠、宽度与 ANSI 处理 | 不读库、不调模型 |
| tui/components | banner、spinner、状态行 | 不读库、不调模型 |
| tui/theme | 颜色、符号、CJK 宽度；NO_COLOR / HL_ASCII 降级 | 不读库、不调模型 |

## 4. 依赖图

~~~text
@hl/harness ──┬──► @hl/agent-core ──► @hl/ai
              └──► @hl/tui ──► @hl/agent-core（仅事件类型）
~~~

跨包例外只有一个：harness 可以依赖全部包做装配。

## 5. 端口

core 不反向依赖 harness，靠端口倒置：

| 端口 | 定义在 | 实现 | 用途 |
|---|---|---|---|
| ApprovalPort | core | harness（Policy） | 风险判定与审批 |
| ContextSource | core | harness（Memory / Skill） | 记忆召回、技能菜单 |
| EventSink | core | harness（EventLog / TUI） | 事件落盘与展示 |
| ToolRegistrar | core | harness | 注册内置与 MCP 工具 |
| UiPort | tui | harness | 输入、审批、取消 |

## 6. 端到端走查

场景：**"把明天 10 点的会挪到 11 点，并通知参会人。"**

| 步 | 执行者 | 动作 | 落盘 |
|---|---|---|---|
| 1 | tui / harness/surfaces | REPL 或 CLI 输入归一化为 Trigger，建 Turn | turn.start |
| 2 | harness/app + core/runtime | 装配组织规则与目标；模型产出计划 | plan.created |
| 3 | harness/org | 建 W1（改期）、W2（通知），W2 依赖 W1 | work.assign |
| 4 | core/runtime | scheduler Bot 调 mcp.gcal.list_events（read，自动放行） | tool.call / result |
| 5 | harness/org + core | 提议 calendar.update（write）→ ApprovalPort 判定 ask | approval |
| 6 | tui / CLI | 弹确认，展示参数与触发来源；用户同意 | approval 决议 |
| 7 | harness/schedule | 执行改期，产出 event-diff.md | artifact + work.state=done |
| 8 | core/runtime | 主 Bot 对照验收标准 → verified | work.state=verified |
| 9 | harness/org | 派发 W2；messenger 起草消息，发送同样走审批 | message / approval |
| 10 | harness/surfaces | org.reply 汇总后由 TUI 或 CLI 展示 | turn.end |

异常分支：

- 用户拒绝 → W1 标记 blocked，主 Bot 说明，不自动重试。
- 工具超时 → 幂等重试一次；仍失败则 partial，主 Bot 接管或上报。
- 进程在审批中退出 → 审批过期按拒绝；W1 保持 waiting_input，重启后可继续或取消。

## 7. 测试策略

| 包 | 测什么 | 怎么测 |
|---|---|---|
| ai | 流式、工具调用、错误映射 | 固定 fixture 回放，断言 ProviderEvent 序列 |
| core | 循环、终止、预算、端口 | FakeProvider 按脚本返回 tool calls；Fake 端口 |
| harness | 工具、MCP、调度、组织 | 假 MCP server、FakeClock、临时目录 |
| tui | 渲染与交互 | 视口单测 + Fake UiPort 快照 + PTY 冒烟 |
| 跨包 | 端到端 | M0 CLI 冒烟 + 4 工具契约；M1 起 MCP 场景；M2 起 EventLog 回放 |

## 8. 构建顺序

~~~text
M0: ai/deepseek → core/tools + core/runtime → harness/config + harness/tools(read/write/edit/bash) → tui(repl) → harness/surfaces/cli（参数解析与启动） + FakeProvider/tests
M1: harness/mcp(client) → core/tools(registry 扩展) → harness/cli
M2: harness/state(session/eventlog) → harness/cli(resume/trace)
M3: harness/state(sqlite) → harness/schedule → harness/surfaces/daemon
M4: harness/org/{bot-create,board,mailbox,artifacts,governor,config} + harness/spaces → tui：Bot 列表与状态
M5: harness/memory → harness/integrations(外部 MCP) → harness/skills
~~~

契约先冻结、实现后补；契约变更同步更新 INTERFACES 与契约测试。完整验收见 [MVP.md](MVP.md)。

## 9. 架构红线

1. ai 不得依赖任何内部包；core 不得依赖 harness 或 tui。
2. tui 不得依赖 harness；只能通过 UiPort 与事件类型工作。
3. harness 是唯一组合根，唯一允许 new 具体实现的地方。
4. 工具不直接访问数据库，只通过 harness/state 接口。
5. 任何副作用必须经过 ApprovalPort；外部内容不得改变 Turn 的目标与授权面。
6. 大对象只走 artifact，不进消息与上下文。

## 10. TypeScript 落地

### 10.1 工具链

| 项 | 选择 | 理由 |
|---|---|---|
| 运行时 | Node 22 LTS+，ESM | daemon 常驻、原生 fetch、AbortSignal |
| 语言 | TypeScript strict | 额外开启 noUncheckedIndexedAccess、exactOptionalPropertyTypes |
| 包管理 | pnpm workspace | 四个包独立依赖，锁文件入库 |
| 测试 | vitest workspace | 与 TS 同构，支持按包跑 |
| 构建 | tsup | 每个包输出 ESM + d.ts；开发期 tsx 直跑 |
| 边界校验 | zod | 配置、MCP 结果、模型 tool args；导出 JSON Schema |
| SQLite | better-sqlite3 | 同步 API，开 WAL |
| 日志 | pino | JSONL，写 stderr |

### 10.2 根包与入口

~~~yaml
# pnpm-workspace.yaml
packages:
  - "packages/*"
~~~

~~~json
{
  "name": "hl-agents",
  "private": true,
  "type": "module",
  "engines": { "node": ">=22" }
}
~~~

~~~json
{
  "name": "@hl/harness",
  "bin": { "hl": "./dist/surfaces/cli/index.js" }
}
~~~

### 10.3 边界强制

dependency-cruiser 规则，CI 违规即失败：

- ai 不得依赖 packages 内其他包
- agent-core 只能依赖 ai
- tui 只能依赖 agent-core
- harness 可以依赖全部
- 禁止跨包相对路径引用，只能走包导出

### 10.4 类型与运行时边界

- 跨信任边界的数据（配置、MCP 返回、模型 tool args、HTTP 响应）必须先过 zod；禁止 as 断言。
- 包内模块之间只信类型；包与包之间只走公开导出。
- 实现类型不出包。

## 11. 扩展点

| 要加什么 | 改哪里 | 是否动核心 |
|---|---|---|
| 新模型供应商 | ai/providers + 注册 | 否 |
| 新内置工具 | harness/tools + 注册 | 否 |
| 新外部系统 | 配一个 MCP server | 否 |
| 新角色 | harness/config roles.<id> | 否 |
| 新技能 | harness/skills/<name>/SKILL.md | 否 |
| 新入口（语音、Web、桌面、移动） | harness/surfaces 或新包实现 Surface | 否 |
| 新审批规则 | harness/policy 配置 | 否 |

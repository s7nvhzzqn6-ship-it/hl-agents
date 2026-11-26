# 四个主模块

> 借鉴 pi 的分层：**ai 只管协议，core 只管循环，harness 组合产品，tui 只管渲染。**
> 对外只暴露 4 个包；概念分层仍在包内，不额外拆包。

## 1. 模块表

| 包 | 一句话 | 拥有 | 明确不做 | 依赖 |
|---|---|---|---|---|
| @hl/ai | 怎么跟模型服务商说话 | Provider 契约、消息与工具 schema、流式归一化、DeepSeek 适配、用量与错误映射 | 循环、工具执行、会话状态、配置加载 | 无 |
| @hl/agent-core | Agent 循环怎么跑 | Step 循环、Tool 契约与注册表、上下文装配与裁剪、端口定义、Run 事件 | 具体工具、MCP、调度、组织、持久化、CLI | ai |
| @hl/harness | 个人助手产品 | 内置工具、MCP 客户端、共享空间、调度与执行器、组织层、记忆、配置、会话持久化、事件日志、CLI / RPC / daemon | 模型协议细节、循环实现、终端渲染 | ai, agent-core, tui |
| @hl/tui | 终端界面 | 全屏自绘滚动区（行缓冲 / 差分重绘 / 视口命中）、自定义输入框（多行 / 历史 / 命令面板 / 鼠标）、Ctrl+O 查看层、彩色 REPL、流式 markdown、语法高亮、长内容折叠、工具卡片、spinner、状态行、斜杠命令；后续审批对话 | 业务逻辑、直接读库、直接调模型 | agent-core（仅事件与端口类型） |

## 2. 依赖规则

~~~text
@hl/harness ──┬──► @hl/agent-core ──► @hl/ai
              └──► @hl/tui ──► @hl/agent-core
~~~

- ai 不依赖任何内部包。
- core 只依赖 ai；不得依赖 harness 或 tui。
- tui 只依赖 core 的事件与端口类型；不得依赖 harness。
- harness 是唯一组合根，可以依赖全部。
- 禁止环依赖。

## 3. 包内结构

~~~text
packages/
  ai/src/
    types/            # Provider、Message、ToolSchema、Usage
    providers/        # deepseek / openai-compatible
    registry/         # ProviderRegistry
  agent-core/src/
    runtime/          # Step 循环
    context/          # 预算、裁剪、前缀稳定
    tools/            # Tool 契约与内存注册表
    ports/            # ApprovalPort / ContextSource / EventSink
    events/           # RunEvent
  harness/src/
    tools/            # read / write / edit / bash（M0）；time / task / reminder / memory / org（后续）
    mcp/              # 出站 client
    spaces/           # 共享空间
    schedule/         # ScheduleService / wheel / executor / notifier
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
    input/            # 输入框、行编辑、补全、鼠标与按键分发
~~~

## 4. 跨模块端口

core 只定义自己需要的缝，harness 实现，避免反向依赖：

| 端口 | 定义在 | 实现 | 用途 |
|---|---|---|---|
| ApprovalPort | core | harness（Policy） | 风险判定与审批 |
| ContextSource | core | harness（Memory / Skill） | 记忆召回、技能菜单 |
| EventSink | core | harness（EventLog / TUI） | 事件落盘与展示 |
| ToolRegistrar | core | harness | 注册内置与 MCP 工具 |
| UiPort | tui | harness | 输入、审批、取消 |

## 5. 旧分层映射

| 原分层 | 新归属 |
|---|---|
| contracts | 拆分：ai 类型 → ai；Tool / Run / Port → core；产品契约 → harness |
| state | harness |
| integrations/providers | ai |
| integrations/mcp、tools、notify | harness |
| capabilities/tool-registry | core（契约与内存实现）+ harness（注册内容） |
| capabilities/memory、scheduler、skill、policy | harness |
| core/runtime、context | agent-core |
| org | harness |
| surfaces | harness（CLI / daemon / RPC）；tui（终端渲染） |
| app | harness |

## 6. 为什么不是 8 个包

概念分层保留，但对外只暴露 4 个包：

- 包太多会让依赖规则变成矩阵，难以维护。
- ai 与 core 是最稳定的两层，单独成包便于替换供应商与脱离产品测试。
- harness 承载所有场景与状态，天然是产品层。
- tui 独立成包，保证可以换掉界面而不碰业务。

## 7. 边界验收

- dependency-cruiser 按包级规则检查，违规 CI 失败。
- core 的测试只用 FakeProvider，不依赖网络与数据库。
- tui 的测试只用 Fake UiPort，不依赖 harness。
- harness 的 e2e 用 FakeProvider + 临时目录，可离线跑。
- ai 的契约测试覆盖流式、工具调用、错误映射与用量。

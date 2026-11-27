# 模块表：4 个核心包 + Web Surface

> 借鉴 pi 的分层：**ai 只管协议，core 只管循环，harness 组合产品，tui 只管渲染。**
> 核心仍是 4 个包；Web/桌面作为独立 Surface 增加 `@hl/host` 与 `@hl/client`，不把 HTTP、React 或鉴权塞进 harness。

## 1. 模块表

| 包 | 一句话 | 拥有 | 明确不做 | 依赖 |
|---|---|---|---|---|
| @hl/ai | 怎么跟模型服务商说话 | Provider 契约、消息与工具 schema、流式归一化、DeepSeek 适配、用量与错误映射 | 循环、工具执行、会话状态、配置加载 | 无 |
| @hl/agent-core | Agent 循环怎么跑 | Step 循环、Tool 契约与注册表、上下文装配与裁剪、端口定义、Run 事件 | 具体工具、MCP、调度、组织、持久化、CLI | ai |
| @hl/harness | 个人助手产品 | 内置工具、MCP 客户端、共享空间、调度与执行器、组织层、记忆、配置、会话持久化、事件日志、CLI / RPC / daemon | 模型协议细节、循环实现、终端渲染 | ai, agent-core, tui |
| @hl/tui | 终端界面 | 全屏自绘滚动区（行缓冲 / 差分重绘 / 视口命中）、自定义输入框（多行 / 历史 / 命令面板 / 鼠标）、Ctrl+O 查看层、彩色 REPL、流式 markdown、语法高亮、长内容折叠、工具卡片、spinner、状态行、斜杠命令；后续审批对话 | 业务逻辑、直接读库、直接调模型 | agent-core（仅事件与端口类型） |
| @hl/host | Web/桌面 host | HTTP + SSE、cookie 认证、Bot/Session 管理、运行中事件缓冲、JSON 会话持久化、静态资源；复用 harness 的 runtime | 模型协议、Agent 循环、终端渲染、前端组件 | ai, agent-core, harness |
| @hl/client | Web/桌面客户端 | fetch-SSE 传输、API 客户端、事件归并、React UI（Bots / Chat / 工具卡 / 会话列表 / 未认证引导） | 直接调用模型、执行工具、读写本机会话文件 | web（仅 protocol）、React |

## 2. 依赖规则

~~~text
@hl/host ──► @hl/harness ──┬──► @hl/agent-core ──► @hl/ai
                          └──► @hl/tui ──► @hl/agent-core
@hl/client ──► @hl/host/protocol（仅类型）

apps/web ──► @hl/client/ui
apps/desktop ──► @hl/host（macOS 内嵌）/ @hl/client（Windows 客户端）
~~~

- ai 不依赖任何内部包。
- core 只依赖 ai；不得依赖 harness 或 tui。
- tui 只依赖 core 的事件与端口类型；不得依赖 harness。
- harness 是核心组合根，可以依赖核心包；**不得反向依赖 web/client/apps**。
- web 组合 harness 并暴露 HTTP/SSE；client 只允许从 `@hl/host/protocol` 导入类型与校验，不导入服务端入口。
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
  web/src/
    protocol.ts       # 服务端/客户端共用 DTO、SSE 信封、错误码
    auth.ts           # bootstrap code、HttpOnly cookie、Host/Origin 校验
    manager.ts        # Bots、Session、Turn、SSE 环缓冲、usage
    store.ts          # JSON 会话、tool 输出、host.lock
    server.ts         # HTTP 路由、静态资源、SPA 回退
    main.ts           # hl-web 参数与启动
  client/src/
    core/             # fetch-SSE、API、错误
    ui/               # React：Bots、Chat、工具卡、会话列表、未认证引导
apps/
  web/                # Vite 入口、Tailwind、PWA 壳（后续）
  desktop/            # Electron（W3，尚未创建）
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
| surfaces | harness（CLI / daemon / RPC）；tui（终端渲染）；web/client（浏览器与桌面） |
| app | harness |

## 6. 为什么核心只有 4 个包

核心依赖规则保持 4 个包，新增的只有 Surface：

- 包太多会让核心依赖变成矩阵，难以维护。
- ai 与 core 是最稳定的两层，单独成包便于替换供应商与脱离产品测试。
- harness 承载所有场景与状态，天然是产品层。
- tui 独立成包，保证可以换掉界面而不碰业务。
- web/client 是新的输入/展示面：HTTP、SSE、React、鉴权与静态资源只在 Surface 层，避免 harness 变成 Web 框架；桌面壳（Electron）只复用 web 的 server 与 client 的 UI。

## 7. 边界验收

- dependency-cruiser 按包级规则检查，违规 CI 失败。
- core 的测试只用 FakeProvider，不依赖网络与数据库。
- tui 的测试只用 Fake UiPort，不依赖 harness。
- harness 的 e2e 用 FakeProvider + 临时目录，可离线跑。
- ai 的契约测试覆盖流式、工具调用、错误映射与用量。
- web 的 e2e 用 FakeProvider + 临时 dataDir：认证、SSE、幂等、工具输出、重启恢复；不调用真实模型。
- client 的组件测试用假 API/事件，不依赖真实 host；UI 冒烟由 Playwright + FakeProvider 驱动。

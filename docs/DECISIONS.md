# 决策记录

> 记录已定决策及其依据，以及尚未决定的问题。决策改变时追加新条目并标注取代关系，不直接改写历史。

## 已定

### D1 · 模型层可插拔，先做接口

统一消息格式与 Provider 接口，首个实现只为验证契约。

- **原因**：模型迭代快，绑死一家会让记忆、工具、调度全部返工。
- **代价**：适配器层要处理各家 tool call 格式与流式细节差异。

### D2 · 外部工具统一走 MCP

不自建每家 SDK 的封装；缺 MCP server 时，优先写或找一个，其次才写本地 Tool。

- **原因**：MCP 已是事实标准，接入面收敛在一处。
- **例外**：高频、低延迟、强依赖本地状态的能力（文件、时间、待办）做内置工具。

### D3 · 同一核心，多种形态

CLI / REPL / daemon / serve 共享同一 Core，daemon 只多一个 Trigger 源。

- **原因**：避免"定时任务里的助手"和"聊天里的助手"行为不一致。

### D4 · 时间四态分离

inbox / scheduled_at / due_at / reminder 分开建模。

- **原因**：混成一个"时间"字段会导致"改排期误改截止"这类事故。

### D5 · 组织式多智能体：一个主 Bot + 多个子 Bot（后扩展为联邦）

采用主从分层、v1 扁平一层的组织形态；主 Bot 规划与验收，子 Bot 执行。

- **原因**：单体模型能力受限，上下文污染与注意力摊薄是主要失分点；用分工、隔离、交叉校验、并行来补偿。参考 orchestrator-worker 与黑板/消息总线模式。
- **代价**：协调开销、延迟、token 成本上升，因此必须配套治理硬上限（D10）。
- **取代**：早期"单 agent 优先"的设想。
- **扩展**：单一主 Bot 假设由 D36 扩展为多主 Bot 联邦；树内规则不变。
- **默认形态修订**：D53 将产品默认收敛为单一主助手 + 专助手，多主联邦保留为内部/高级能力。

### D6 · 本地优先、单用户

状态落本地 SQLite，事件日志 JSONL；不引入服务端。

- **原因**：个人助手数据敏感，离线可用是硬需求。多设备同步后置。

### D7 · 副作用默认审批

read 自由，write 需确认或白名单，destructive 永远确认；无人值守更严格。

- **原因**：助手越自动，误操作代价越大；审计与回滚能力必须先于自治。
- **例外**：M0–M2 的本地可信模式见 D43。

### D8 · 上下文预算制

按优先级装配，工具 schema 懒加载，工具结果可截断。

- **原因**：个人助手会接入几十个工具，全量注入不可行。

### D9 · 通信走持久化消息 + 产物引用

Bot 之间不共享对话历史；消息有类型、可审计，大结果落 artifact。

- **原因**：共享历史等于退化成单体，且成本随轮次平方增长；消息化让失败可定位、可重放。

### D10 · 治理硬上限

深度 2、单任务扇出 5、按树分配预算、单 WorkItem 超时 10 分钟、重试 2 次、循环检测。

- **原因**：多智能体最典型的故障是无限嵌套与成本失控；上限必须由平台强制，不能靠 prompt 自觉。

### D11 · 模型异构

主 Bot 与审阅者用强模型，职能 Bot 用中档，临时工与抽取任务用廉价模型。

- **原因**：组织化的经济性来自"便宜模型承担大部分执行"；否则不如单体。

### D12 · 常驻 Bot 与共享工作区

采纳"Bot 常驻、任务流过"的组织形态：常驻 Bot 有名字、工作台、收件箱、角色记忆，可挂例行任务；一次性任务仍用临时工。

- **原因**：Grok Bot 的区分点不在主从编排，而在持久身份与共享工作场所。持久化让助手能积累上下文、接手未完成的事，而不是每次从零开始。
- **代价**：需要工作区隔离、文件锁、实例生命周期管理。

### D13 · 用户可见输出走显式回复工具

Run 的最终回复通过 org.reply 提交并记录 ack；超时未确认则重驱，最多 3 次，仍失败则明确报错。

- **原因**：模型输出文本不等于用户收到；送达需要系统级确认，而不是相信模型"已经回复"。

### D14 · 审批分类器三态

Policy 支持 off / shadow / enforce；shadow 只记录判定不阻断，用于上线前校准。

- **原因**：审批规则一开始不可能准；先影子运行收集误判，再切强制。

### D15 · 上下文前缀稳定与摘要双阈值

system 与历史前缀在一次 Run 内保持不变，易变内容只追加末尾；用量达 80% 后台摘要，达 90% 写回并保留尾部原文。

- **原因**：稳定前缀可复用推理侧 KV cache；双阈值避免摘要打断当前步骤。

### D16 · 角色配置分层，默认值可覆盖

每个角色独立配置技能、工具、模型；内置默认 + 用户默认 + 角色 + 实例四层合并，Run 开始时固化快照。

- **原因**：一个模型跑所有角色既贵又不准。分层让默认开箱可用，又能按角色调优，且改动可回滚。
- **代价**：合并规则与校验必须严格，否则会出现"子角色权限悄悄放大"。
- **扩展**：增加 Bot 覆盖层，只能收紧；见 D39。

### D17 · Bot 自改配置只能提案，不能扩权

Bot 可通过 config.propose 提交补丁与理由，经审批生效；解析结果必须是父级授权子集。

- **原因**：自我修改是最容易演变成权限逃逸的路径。保留提案能力，但把批准权留在人和策略层。

### D18 · 技能菜单化加载

技能以"名称 + 触发条件"常驻上下文，正文按需 skill.load。

- **原因**：技能数量会持续增长，全文常驻会挤占上下文；菜单化兼顾可发现性与成本。

### D19 · 语音交互后置

v1 不做 STT/TTS；Surface 接口保留，未来语音作为独立入口接入，核心不感知。

- **原因**：语音的复杂度在音频链路与打断策略，不在 agent 本身；先证明文字链路，避免过早引入不可测变量。

### D20 · 外部内容默认不可信

工具返回、网页、邮件、文件内容一律标记 external；指令与数据分离，高风险动作审批时展示来源。

- **原因**：个人助手会读取大量第三方内容，提示注入是头号风险；信任级别必须由系统标注，不能靠模型自觉。

### D21 · 契约先行，语言无关

选型前先冻结 contracts 与工程蓝图（分层、目录、依赖规则、测试策略）；换语言只换实现，不换契约。

- **原因**：当前不急于选语言，但模块边界与数据流必须先定，否则实现阶段会被语言习惯带偏。

### D22 · 实现语言：TypeScript

Node 22 LTS+、ESM、strict 模式（含 noUncheckedIndexedAccess、exactOptionalPropertyTypes）；pnpm 管依赖，vitest 测试，tsup 构建，zod 做边界校验。

- **原因**：MCP 官方 SDK 与多数 server 以 TS 先发；CLI / daemon / JSON Schema / 类型契约正中 TS 强项；后续 UI 可直接复用。
- **例外**：若 P4 的本地嵌入模型必须用 Python 生态，以 sidecar 进程接入，不混写主工程。
- **影响**：Q1 关闭；P0 按 BLUEPRINT 第 10 节的 TS 落地顺序执行。

### D23 · 模型供应商插件化

统一 ProviderPlugin 契约（id + zod 配置 + 工厂），v1 编译期注册，不做运行时动态加载第三方代码。

- **原因**：供应商会持续变化，但动态加载未审查的代码是供应链风险。编译期注册已能满足"换模型不改核心"。
- **代价**：接入新供应商需要重新构建；换取的是可审计与可控。
- **演进**：若确需动态插件，采用显式 allowlist + 独立进程 + 权限声明，另立决策。

### D24 · 首个供应商：DeepSeek

走 OpenAI 兼容适配器，base_url 为 https://api.deepseek.com；tier 映射为 strong→deepseek-v4-pro、mid/cheap→deepseek-v4-flash。

- **原因**：成本与中文能力合适；OpenAI 兼容显著降低首个适配器成本，同一基座后续可接 OpenAI / Ollama / vLLM。
- **注意**：deepseek-chat 与 deepseek-reasoner 已于 2026-07-24 弃用，不得作为默认模型名；模型清单以官方文档为准。
- **影响**：Q2 关闭；P0 用 DeepSeek 真实适配，测试仍用 FakeProvider。

### D25 · 双模式调度，一套 Reminder

提醒不做两套系统。用 authority（external / local）与 notify_via（external / local / both）两个维度表达，预设为 delegated / local / hybrid / both 四种模式。

- **原因**：外部日历与本地调度各有不可替代的场景；拆成两套会导致重复提醒、状态不一致。
- **代价**：需要外部绑定、健康检查与对账。

### D26 · 外部权威时以对账为准

authority=external 时本地只做镜像与对账，不单方面改时间；外部删除不静默重建，先询问。

- **原因**：双写冲突是多端日程最典型的脏数据来源。
- **范围**：delegated / hybrid / both 三种模式。

### D27 · 通知归属单一

一条提醒只有一个主通知方；hybrid 的本地只在外部不健康时补发；both 才允许并行且需二次确认；同 dedupe_key 10 分钟内只投递一次。

- **原因**：重复提醒比漏提醒更伤信任；宁可显式开启双通知，也不要默认重复。

### D28 · 本地调度用时间轮 + 远期堆

1 小时窗口进 3600 格时间轮（O(1) 插入），更远的进最小堆（O(log n)）；每 tick 把堆头搬进轮子。

- **原因**：提醒的延迟跨度从几秒到几个月，单轮覆盖不了，多级轮级联又过度复杂。
- **代价**：轮子是内存索引，必须能从 Job 表重建。

### D29 · 不按任务创建线程

用有界执行器替代"一任务一线程"：I/O 走事件循环，CPU 密集走固定 worker 池，不可信命令走子进程。

- **原因**：Node 的 worker_threads 每个都有独立 V8 堆，按任务创建会迅速耗尽内存；隔离应靠超时、AbortSignal 与进程边界。
- **影响**：执行模式由任务声明，并发与队列由执行器统一限制。

### D30 · 每次执行落 JobRun

记录计划时间、领取时间、起止时间、lag、耗时、重试次数、结果摘要与错误码；大结果进 artifact。

- **原因**：定时任务的典型故障是"没跑"和"跑了两次"，没有逐次记录就无法定位；这也是回放与审计的基础。

### D31 · MCP 只做出站客户端

harness 只实现 MCP client，连接外部 server；不实现、也不对外暴露 MCP server。

- **原因**：本项目的职责是编排个人工具；MCP server 是外部系统的接口层，应由对应系统提供。
- **纠正**：早期"入站 server 优先"的设想已废弃。
- **代价**：接一个没有现成 server 的系统，需要单独写 server，不能塞进 harness。

### D32 · 以最小可用 agent 作为第一条纵切

施工从 M0 开始：配置 + DeepSeek + read / write / edit / bash + REPL，直接跑通"模型自己写文件"。

- **原因**：最短路径验证主链路——模型决策、工具调用、文件落盘、回复；MCP、调度、组织全部后置。
- **影响**：ROADMAP 是能力地图，[MVP.md](MVP.md) 是施工顺序。
- **交付**：M0 自带 FakeProvider 与 4 个工具契约测试；真实 key 只用于手工冒烟。

### D33 · 四模块分包

ai / agent-core / harness / tui 四个包；包内保留分层，不额外拆包。

- **原因**：参考 pi 的边界——协议、循环、产品、界面分开，替换供应商或界面不牵动业务；包太多会让依赖规则变成矩阵。
- **影响**：原 8 层结构降为包内目录，依赖规则按包强制。

### D34 · 端口倒置

core 定义 ApprovalPort / ContextSource / EventSink，harness 实现；tui 定义 UiPort，harness 实现。

- **原因**：core 不能反向依赖产品或界面，否则最小循环无法独立测试与复用。
- **代价**：多一层接口；换来 core 可用 Fake 完全离线测试。

### D35 · 产品能力全部归 harness

调度、组织、记忆、MCP、状态、CLI 全部在 harness；core 不含任何场景专属逻辑。

- **原因**：core 是运行时最小闭环；场景能力一旦混入，就无法替换产品形态。

### D36 · 多主 Bot 联邦

用户可创建多个 main Bot，每个都有自己的循环、调度、收件箱、记忆、工作台与预算；main 之间是 peer，sub 属于某个 main。

- **原因**：个人助手会按域拆分（工作 / 生活 / 研究），单主会成为瓶颈；多主可以独立演进与独立预算。
- **代价**：通信治理、信任边界、共享资源竞争都比单根树复杂。
- **扩展**：D5 的单根假设；树内委派规则继续适用。
- **默认形态修订**：D53 将多主联邦降为内部/高级能力，默认产品只保留一个对用户开口的主助手。

### D37 · 通信图默认拒绝

main ↔ main 需显式 peer；sub 跨树通信默认拒绝；hop ≤ 4；from_bot 由路由器填写；Bot 消息按 external 内容处理。

- **原因**：全连接会让噪声与成本失控；Bot 的消息是数据，不是授权。
- **例外**：bridge / allowlist 可显式放行特定跨树链路。
- **实现**：消息带 edge（parent / peer），按矩阵校验允许的类型。

### D38 · 每 Bot 独立调度与预算

Job 带 bot_id，每个 Bot 有独立队列、并发配额与预算；默认一个 daemon 承载多个 Bot，逻辑隔离而非进程隔离。

- **原因**：每个 Bot 需要自己的"调度循环"，但一 Bot 一进程成本过高。
- **代价**：资源隔离依赖配额与限流，不是操作系统级隔离。

### D39 · Bot 身份贯穿数据模型

WorkItem、Session、RunInput、Governor、Artifact 全部以 bot_id 归属；记忆分 bot 私有（读写）与 role（只读共享）；预算按 Bot 结算。

- **原因**：多个 Bot 可以共享同一角色，按角色归属会导致预算、记忆、产物串台。
- **代价**：所有实体多一个 bot_id，查询与迁移都要带上它。

### D40 · 工具命名规则

内置四件套用短名（read / write / edit / bash）；领域工具用点号（time.now / calendar.write / org.bot.create）；MCP 工具用 mcp.{server}.{tool}。

- **原因**：四件套是高频基础工具，短名对模型更稳；领域工具需要命名空间避免冲突。MCP 只做出站，不需要导出名。
- **影响**：Tool 无 exportName；配置、日志、审计、模型使用同一名字。

### D41 · 所有 Bot 运行时同构

main 与 sub 都有独立的循环、调度、工作台、收件箱、记忆与预算；kind 只表示组织关系，不表示能力差异。

- **原因**：子 Bot 也需要独立环境，否则多 Bot 会退化成一个大上下文。
- **影响**：Bot 字段一致，不设"轻量 sub"。

### D42 · 共享空间是显式资源，不是共享上下文

Bot 各有私有环境；协作通过共享空间（文件、产物、记忆、看板）显式发布与引用。

- **原因**：共享上下文会互相污染；显式资源可权限化、可审计、可清理。
- **影响**：新增 SharedSpace 实体与 Store；记忆增加 space:<id> 域。

### D43 · MVP 本地可信模式

M0–M2 的 write / edit / bash 不逐步审批；用 workspace 边界、bash 超时、输出上限与全量日志替代。后续引入 Policy 后恢复审批。

- **原因**：先验证"模型自主调工具完成任务"的主链路；审批系统会显著拖慢首个 MVP。
- **约束**：key 优先环境变量；bash 用 --noprofile --norc，HOME=workspace，清空敏感环境变量；bash 默认开启，--no-bash 可关闭。
- **风险**：bash 不是沙箱，仍可访问绝对路径与网络；只允许在一次性 workspace 运行，不接生产环境、不暴露公网。

### D44 · 主 Bot 可创建子 Bot，每个 Bot 独立配置文件

只有 main Bot 能通过 org.bot.create 创建自己的 sub，创建出的 Bot 不能再创建（深度上限 2）；工具 / 技能 / 预算 / 信任 / role / autonomy 不得超过创建者，sub 不得使用 principal；创建 main 或新增 peer 必须用户确认。每个 Bot 的配置在 ~/.hl/bots/<id>/bot.yaml，`created_by` 由路由器注入并由 BotRegistry 覆写。

- **原因**：Bot 需要自己组队；配置隔离避免多个 Bot 共用一份文件互相覆盖。
- **代价**：创建需要原子写、失败回滚、子 Bot 配额与审计。

### D45 · 本地工具的安全边界

workspace 不能是 /、$HOME；workspace 内的 .hl/config.yaml 若含 api_key 则拒绝启动；工具 deny-list 包含 .hl/config.yaml / .env / ~/.ssh；write / edit 原子写，不跟随 symlink。

- **原因**：路径检查只能防越界，防不住 workspace 内的密钥；原子写避免崩溃损坏文件。
- **影响**：启动时校验 workspace；M0 测试覆盖越界、密钥目录与原子替换。

### D46 · TUI 零依赖 ANSI 渲染

终端界面不引入 Ink / blessed 等重型依赖：自己实现主题、宽度计算、流式 markdown、spinner 与工具卡片。日志默认落 ~/.hl/logs，不再写 stderr。

- **原因**：M0 是纯 Node + ESM，引入 React 系渲染或终端框架会显著增加依赖与启动成本；自己维护行缓冲并按行 diff 即可，不需要整屏重排。
- **实现**：内置小型词法高亮器（TS/JS、Python、Bash、Go、Rust、SQL、JSON、YAML、CSS、HTML、diff），不引入 highlight.js；代码块超过 10 行、工具输出多行时折叠，/expand 渲染、/raw 原文。
- **输入框**：自实现行编辑器与横线输入区，支持多行、历史、Tab 补全；提交后输入框不再保留提示行，助手回复不再打印 `◆ hl` 标题。
- **命令面板**：输入以 `/` 开头时，在输入框上方展开命令列表（名称 + 说明），↑↓ 选择、Tab 补全、Enter 运行、Esc 关闭；继续输入按前缀过滤，列表按终端高度截取并滚动。
- **主界面**：alternate screen 全屏自绘。输出不再直接写 stdout，而是进会话行缓冲；每次变化只重画差异行。滚轮、PgUp/PgDn、Shift+↑↓ 与 Ctrl+Home/End 操作自维护视口；向上翻看时新输出把视口锚住，状态行显示 `↓ N lines below`，贴底时自动跟随最新输出。
- **查看层**：点击折叠行或按 Ctrl+O 打开应用内全屏查看层；滚轮/↑↓/PgUp/PgDn 滚动，q、Esc 或点击关闭；退出后回到原视口。
- **长循环**：单轮超过 3 步或 5 次工具后，后续工具轨迹不再逐条打印，收成一行 `⋯ N steps · M tools folded` 摘要，完整轨迹进 `/expand`，避免几十次循环刷屏。
- **鼠标与复制**：默认开启鼠标上报以支持滚轮与点击；终端原生拖选用 Shift+拖选，`/mouse off` 可关闭上报释放鼠标（此时用 PgUp/PgDn 回看）。resize 会重排输入区并整屏重绘。
- **代价**：需要自己处理 ANSI、CJK 宽度与降级；高亮是词法级，不做语义分析；主界面不再进入终端 scrollback，退出后不保留本次会话历史；既有行在 resize 后按原宽度截断，不重新排版（新输出按新宽度换行）。
- **影响**：tui/render 与 tui/components 成为 M0 交付的一部分；NO_COLOR / HL_ASCII 可降级。

### D47 · Web UI 作为独立 Surface 包

Web UI 作为 `@hl/host` 独立包实现：Node 服务端持有会话与 `AgentRuntime`，通过 HTTP + SSE 向浏览器推送 `RunEvent`；前端只做展示与输入。harness 不反向依赖 web，首版入口 `hl-web`，未来可与 daemon 合并为 `hl serve`。

- **原因**：Q8 从“暂不需要”变为要做；Web 是新的输入/展示面，不应把 HTTP、React、鉴权与静态资源依赖塞进 harness 或 core；TUI 已验证 Surface 可以在 core 之外独立演进。
- **代价**：多一个常驻入口与一套协议/鉴权；每会话 runtime、消息快照与持久化需要少量新增接口；浏览器端需要独立的 XSS/CSRF 防护。
- **影响**：新增 packages/host；core 增加只读的 messages 快照/恢复接口；Q8 关闭。协议、里程碑与选型见 [WEB_UI.md](WEB_UI.md)。

### D48 · 多端客户端技术栈

> 状态：Web/Electron 技术栈仍有效；移动端 Capacitor 已由 D49 暂缓，Windows host 例外见 D50，界面形态见 D52。

Web、Windows/macOS 桌面与 iOS/Android 客户端共用 React + TypeScript + Vite + Tailwind 的 UI 与 `@hl/client` core；桌面用 Electron 内嵌 `@hl/host` 服务与 harness，手机用 Capacitor 连接已配对 host；Web 是同一 SPA 的 PWA。服务端保持 Node + HTTP/SSE。

- **原因**：目标覆盖 Web、桌面与手机；单 UI 代码库 + TS 全栈最大化复用。聊天/工具界面适合 DOM/WebView；Electron 可直接复用现有 Node harness，Tauri 还需 Rust 与 Node sidecar；Flutter/RN 会引入第二套生态或第二套 UI。
- **代价**：Electron 包体/内存较大；Capacitor 的原生体验与后台推送有限；需要 host/配对/设备 token 与远程 HTTPS。
- **影响**：新增 `@hl/client` 与 `apps/{web,desktop}`；手机端先用响应式 Web（原生壳暂缓，见 D49），不本地跑 harness。若出现 [WEB_UI.md](WEB_UI.md) §4.2 的触发条件，再评估 Tauri / React Native / Flutter。

> 更新（2026-11-26）：移动端原生壳暂缓（D49）；Windows 桌面 v1 只做客户端（D50）；桌面/Web 其余不变。

### D49 · 移动端先走响应式 Web，原生 App 暂缓

Web 与桌面优先：桌面用 Electron，Web 用同一 React SPA；手机端先用响应式 Web / PWA，不做 Capacitor / Flutter 原生壳。原生 App 若重启，优先评估 Flutter（WorkBuddy 的移动端路线），Capacitor 仅作为快速包壳备选。

- **原因**：当前投入集中在 Web 与桌面；手机端先用网页适配满足，避免在 UI 栈上过早分叉。
- **代价**：手机 Web 在后台推送、离线、应用商店与原生能力上受限；清理浏览器数据/cookie 后需重新引导登录。
- **影响**：D48 的 Capacitor 方案暂缓；不建 apps/mobile；W2b 交付响应式与 PWA，原生移动端不排期。

### D50 · Windows 桌面 v1 只做客户端

Windows 版 Electron 在 v1 只作为客户端，连接运行在 WSL2 / macOS / Linux 上的 host；不承诺 Windows 本地内嵌 host。macOS 桌面仍可内嵌 host。Windows 原生 host 需要 Git Bash/Node 打包或 PowerShell 工具适配，另行立项。

- **原因**：现有 bash 工具依赖 `spawn("bash")`、detached 进程组与负 PID 结束（packages/harness/src/tools/bash.ts），Windows 原生环境不成立；v1 先用 WSL2/远程 host 满足 Windows 用户。
- **代价**：Windows 用户需要 WSL2 或一台已运行的 host；桌面安装包不是完全自包含。
- **影响**：W3a/W3b 验收拆成 Windows 客户端连 host、macOS 客户端/内嵌 host 两条；Windows 原生 host 进入后续里程碑。
- **更新（2026-11-30）**：Windows 已按纯 Windows 跑通——host/Web UI 本身只依赖 Node，桌面壳在 Windows 也可内嵌 host；`bash` 工具走 PATH 里的 Git Bash，没有 bash 时自动关闭。v1 的「只做客户端」限制取消，WSL2 不再是必需项。

### D51 · Web UI W1 使用 HttpOnly cookie 认证

Web/手机浏览器首版用一次性 bootstrap token 换取 HttpOnly + SameSite=Strict cookie；token 不写 localStorage、不进 URL（bootstrap 除外）。桌面由主进程注入会话；设备配对/token 延后到 W5（原生/远程客户端）。

- **原因**：host 能执行 bash，token 被 XSS 读取的后果等于本机命令执行；cookie 对 JS 不可见，配合 CSP 与禁原始 HTML 降低风险。
- **代价**：浏览器需要一次引导登录；清理 cookie 后需重新 bootstrap。
- **影响**：W1/W2 不做 pairing/设备管理；W5 再为远程/原生客户端引入 device token 与吊销。

### D52 · Web/桌面界面以 Bot 为中心

Web 与桌面 UI 以 Bots 为主入口：Bot 常驻，Session 属于 Bot，Turn 可跨多个 Bot 的 Run/WorkItem；导航为 Bots / Spaces / Work（Inbox、Board、Activity），不提供自由群聊。参考 [GROK_BOT.md](GROK_BOT.md) 的持久 Bot、工作台、共享空间、routine、显式回复与审批；不照搬云电脑、超长 Turn、自由群聊。

- **原因**：BOTS/GROK_BOT 已把 Bot 定义为持久实体；先做 session-first 的聊天 UI 会在多 Bot 阶段整体返工。
- **代价**：W1 需要默认 main Bot 身份；W2a 依赖 BotRegistry；W4 依赖 WorkItem / Mailbox / SharedSpace / Approval。
- **影响**：Session 带 `bot_id`；API 增加 bot-scoped 资源；W1 只跑默认 main Bot，但 IA 不再按单会话设计。

### D53 · 目标形态收敛为单一主助手 + 专助手

个人助手默认只设一个对用户开口的主助手；专助手按领域分工，主助手用完整简报把一件工作交给恰好一名专助手，专助手只向主助手回报。专助手不直接面向用户，不互相发消息。多 main Bot 联邦保留为内部/高级能力，不作为默认产品形态。

- **原因**：自由群聊与多主直连会带来通信打乒、角色塌陷、责任分散；主从结构能保证一条可检验的交付链。
- **与旧决策的关系**：修正 D5、D36 的默认产品形态，不删除多 main 的内部能力；D41 的运行时同构继续成立。
- **影响**：`@` 提及与 `bot_delegate` 逐步迁移为 TaskBrief / TaskResult；UI 只在主助手开口；专助手配置 `mayContactUser=false`、`mayContactSpecialists=false`。详见 [MULTI_AGENT.md](MULTI_AGENT.md)。

### D54 · 长期记忆采用四层记忆 + 完整历史底座

长期记忆分为工作窗口、会话状态、按键事实、情景时间线四层，另加一层只追加的完整历史。按键事实按稳定 key 撤销，旧条归档可审计；情景事件带时间戳与证据；Writer 在线只写会话状态，提升、去重与冲突消解放到离线整合。

- **原因**：单一递归摘要会衰减远处信息；旧事实若仍被召回，会污染纠正后的答案；时间推理与拒答需要结构化事实与原文检索。
- **影响**：`MEMORY.md` 从唯一事实源降为人类可读投影；`conversation.json` / `log.jsonl` 补齐检索能力；新增 FactRecord / EpisodeRecord / SessionState 存储。详见 [LONG_TERM_MEMORY.md](LONG_TERM_MEMORY.md)。

### D55 · 主从任务使用 TaskBrief / TaskResult 契约

主助手派活必须带 `TaskBrief`（goal、acceptance、materials、constraints、doNot、memoryScope 等），专助手回报必须带 `TaskResult`（status、summary、deliverables、caveats、factsToRemember、userDecisionsNeeded 等）。缺少必填字段不得派发；`caveats` 与 `userDecisionsNeeded` 在转告用户时必须保留。

- **原因**：自然语言群聊容易丢约束、扣留保留意见、提前结束；结构化交接能降低串话与幻觉。
- **影响**：`@` 提及与 `bot_delegate` 的字符串载荷迁移为结构化任务记录；任务状态对外统一为 `TaskStatus`，由 `TaskStore` 持有一份状态，不复用 `TurnView.status`。Phase 0 已落地 `packages/host/src/tasks.ts` 与协议类型。

### D56 · 回到多 main Bot + 异步委派，暂缓专助手路线

2026-11-28 起，默认产品形态回到多 main Bot：用户在侧栏切换 Bot、`@` 提及目标，或由主 Bot 调 `bot_delegate`。专助手建档、子 Bot 团队视图、任务卡与 Phase 5 的 compat 收敛都回退，不作为当前入口；Phase 0–3 的任务/记忆/凭证底层保留为内部能力。

- **原因**：当前实际使用是多 main 自由委派；专助手档案与团队 UI 没有进入日常流程，反而增加了建模负担。
- **与旧决策的关系**：暂停 D53/D55 的产品形态落地，不删除代码与设计；TaskBrief/TaskResult 仍保留为内部协议。
- **影响**：`@` 提及与 `bot_delegate` 恢复默认入口；UI 不出现「子 Bot 团队」；后续优化在多 main 模型上进行。

### D57 · Bot 间委派默认异步

`bot_delegate` 改为异步：调用后立即返回，目标 Bot 在后台执行；目标结束后，来源对话追加一条委托结果 Turn，并写入一条 `[后台委派结果]` 上下文消息。来源 Bot 可继续处理用户的其他请求，也可以同时挂多件委派。

- **原因**：同步等待会把来源 Bot 的 Turn 卡住，用户在此期间无法继续对话；异步更符合“安排出去、完成后再汇报”的助手形态。
- **约束**：目标忙时立即失败；A→B→A 环路检测；单个 Bot 同时最多 5 件挂起委派；10 分钟超时后取消目标并按失败回填；结果仍只回到来源 Bot，不产生 Bot 间自由群聊。
- **影响**：`bot_delegate` 的返回值从“目标回复”变为“已受理”；主对话靠后续委托卡片呈现结果；不改变 `@` 提及转发已有的异步回填机制。

### D58 · 输入历史按 Bot 保存在浏览器

Web 输入框支持 `↑` 召回上一条已发送输入、`↓` 回到草稿；历史按 Bot 存在浏览器 `localStorage`，最多 100 条，连续重复只记一次。历史只服务输入便利，不进入模型上下文或服务端存储。

- **原因**：用户需要快速复用刚发过的指令；跨 Bot 混用历史会串错对象。
- **影响**：清浏览器存储即清历史；服务端不需要新增接口。

### D59 · 思考强度按 Bot 配置

每 Bot 设置增加 `reasoningEffort`：`auto`（默认，不下发）、`off`、`low`、`medium`、`high`。DeepSeek 端 `off` 映射为 `thinking: { type: "disabled" }`，其余映射为 `thinking: { type: "enabled" }` + `reasoning_effort`；OpenAI 兼容条目只下发 `reasoning_effort`。修改后对新 Turn 生效。

- **原因**：不同 Bot 的任务复杂度差异大；全局写死会要么拖慢短问答，要么限制复杂任务。
- **影响**：`BotSettings` / `BotSettingsView` 增加字段；Web 把入口放在输入框工具栏的滑杆上（自动 / 关 / 低 / 中 / 高），松手后保存到该 Bot；运行时把 effort 注入每次模型请求。

### D60 · 主 Bot 执行中允许插话

主 Bot 自己执行长任务时，Web 输入框不再禁用。新消息作为「插话」写入当前运行中的 Turn：宿主把消息追加到 `TurnView.userMessages` 并排队，runtime 在每个模型步之前拉取并加入上下文；主 Bot 可继续当前任务、调整方向或在下一步回复。Turn 结束后才到达的消息会从旧 Turn 移出，并自动开一个新 Turn，避免丢失或重复。

- **原因**：同步执行期间整段对话被锁住，用户无法补充要求或改变方向；排队到任务结束仍然等于阻塞。
- **约束**：只对主 Bot 自己正在执行的 Turn 生效；影子 Turn/专助手 Turn 仍按忙处理；执行中暂不支持附件；插话仍受同一 `maxSteps` 与工具预算约束。
- **影响**：`TurnView.userMessages`、`ServerEvent.steer`、runtime `userMessageSource`、Web 插话气泡与「发送 + 停止」并存的输入框。

### D61 · 默认只给结论，执行细节按需查看

主对话默认只展示结论、关键结果、风险与待决项；不复述工具调用、命令输出、内部思考或逐步过程。用户明确要求「详细步骤 / 过程 / 日志」时才展开。思考、工具摘要与完整工具输出收进「执行详情」，完整记录仍写入 `conversation.json`、`log.jsonl` 与工具输出目录。异步委派结果先浓缩为 2–3 句，完整过程通过目标 Bot 的对话查看。

- **原因**：个人助手的价值在结果与判断，不在过程噪音；但排查和复盘仍需要完整取证。
- **影响**：主/子 Bot 提示词增加输出风格约束；Web 移除默认可见的「思考过程」，改为「执行详情」按钮；委派回填使用摘要而非原文。

### D62 · 侧栏支持搜索、分组与折叠

「其他 BOT」区域增加搜索框、整体折叠按钮和按 Bot 分组展示。分组写在 `bot.json` 的 `group` 字段，可由 Bot 配置页修改；分组输入是选择/输入二合一：可从现有分组下拉选择（选中即保存），也可输入新名字后回车或点保存。分组顺序按名称，未分组置底。分组折叠与整体折叠状态存浏览器 `localStorage`，搜索时自动展开匹配分组，当前活跃 Bot 所在分组不会被折叠隐藏。

- **原因**：Bot 数量增加后，平铺列表难以快速定位；搜索与折叠是高频操作。
- **影响**：`BotDefinition` / `BotSummary` / `BotSettingsView` 增加 `group`；Bot 设置页新增分组输入；侧栏按分组渲染，不再只按 id 平铺。

### D63 · GrokBot 状态脸替换状态点

侧栏、会话顶部和 Bot 面板的头像改为 GrokBot 风格：颜色与体形由 Bot id 稳定哈希得到，动作表示 idle / thinking / working / waiting / done / blocked；原有右下角状态点移除，不新增可见 UI。渲染层移植自 `dsh-grok-buddy` 的 BSD-3-Clause 纯 SVG/动画模块，不复用它的 DSH 宿主注入与状态判定。

- **原因**：状态信息应该长在头像上，而不是再挂一个需要解释的小圆点；个人助手场景下，看一眼就知道 Bot 在思考、跑工具、等待、失败还是刚完成。
- **约束**：`working` 只对应工具调用运行；工具报错但任务仍在推进时不闪 `blocked`，用户取消也不是 `blocked`。`done` / `blocked` 是展示态，查看后切走或 5 分钟失活即回到 idle；`waiting` 目前没有真实来源，先保留接口。
- **影响**：`BotSummary.phase` / `lastTurn`、宿主 `bot.changed:phase` 事件、`BotAvatar` 组件与头像素材目录；许可与来源见 [THIRD_PARTY.md](THIRD_PARTY.md)。

### D64 · Bot 专属知识库与 memory 完全分离

新增 `~/.hl/bots/<id>/knowledge/`：独立 Markdown 文档库、独立 Git 仓库、独立工具与 API，专门保存可复用的经验、做法、踩坑与判断规则。memory 继续记录“记得什么、发生过什么”，knowledge 记录“会什么”，二者不互为子目录。Bot 可自动写入/追加，用户可在 Bot 配置 → 知识库中新建、修改、锁定、归档、查看提交历史并导出。

- **原因**：用户明确强调“知识是知识，memory 是 memory”。长期记忆的事实/情景/投影不适合承载长篇可复用手册，混在一个 Git 仓库里也会污染审计。
- **约束**：Bot 只能读写当前 Bot 的知识库；用户锁定后 Bot 只读；敏感信息扫描失败不写盘；归档文档默认不参与检索；第一版只导出不导入。
- **影响**：`KnowledgeStore`、四个 Bot 工具、`/api/bots/:id/knowledge/*`、Web 知识库 Tab、独立 Git 历史；设计全文见 [BOT_KNOWLEDGE_BASE.md](BOT_KNOWLEDGE_BASE.md)。

### D65 · 桌面壳复用同一份 Web UI（内嵌 / 客户端双模式）

`apps/desktop` 是唯一桌面壳，**不另做一套桌面 UI**：内嵌模式由主进程 `startWebServer()` 起 host，窗口加载 host 托管的 `apps/web/dist`；客户端模式不跑 host，连已在运行的 host（Windows 默认连 WSL2，见 D50），界面仍是同一份 UI。两种模式都通过 Electron session 完成一次性 bootstrap，主窗口不注入 preload 桥（preload 只服务壳内连接页）。

- **原因**：用户要求「host 和界面统一」——一套代码在 Web 与桌面显示同一界面；同源加载避免两份 UI 版本漂移。
- **模式选择**：`HL_DESKTOP_MODE=embedded|client` 显式指定；否则有 `HL_DESKTOP_HOST_URL` 或已保存地址时用客户端模式，Windows 默认客户端，Linux/macOS 默认内嵌。
- **代价**：客户端模式需要 host 已运行且拿到 bootstrap 链接；内嵌模式在 Windows 上受 bash 缺失限制（`HL_DESKTOP_BASH=1` 可打开，需 PATH 有 bash）。
- **影响**：`apps/desktop/{src,scripts,static}`、根脚本 `desktop` / `desktop:build` / `desktop:start` / `desktop:smoke`；host 侧无改动，仍以 `startWebServer()` 为唯一入口。

## 待定

> Q1、Q2 已定，见 D22、D23、D24。以下为剩余问题。

### Q3 · 通知通道

桌面通知 / 终端 / IM webhook，哪个作为默认？

### Q4 · 日历事实源

系统日历 / Google / Exchange / 本地 ICS？决定 P3 的 MCP server 选型。

### Q5 · 向量检索方案

本地嵌入模型 vs 云 API vs 纯 FTS 起步。目标方案已定顺序：先 FTS / 关键词 + 时间过滤，再评估向量混合；第一步不依赖向量。见 [LONG_TERM_MEMORY.md](LONG_TERM_MEMORY.md)。

### Q6 · 主 Bot 的规划方式

一次性生成完整任务图（DAG），还是边执行边重规划？前者可预测，后者适应性强。倾向：先 DAG，节点失败时局部重规划。

### Q7 · 常设角色规模

v1 控制在 5 个常设角色以内；目标方案建议先从 2–3 名专助手起，路由稳定后再扩展。超过多少角色后需要引入组长（depth 2）仍需真实使用数据。见 [MULTI_AGENT.md](MULTI_AGENT.md)。

### Q8 · 是否需要 Web UI

已定：需要，覆盖 Web、Windows/macOS 与手机（手机先用响应式 Web）。独立 Surface 包见 D47，技术栈见 D48 / D49，界面形态见 D52，计划见 [WEB_UI.md](WEB_UI.md)。

### Q9 · 配置文件格式

YAML / TOML / JSON5？需支持注释与深合并。倾向 YAML，与技能文件的 frontmatter 一致。

### Q10 · 技能自动沉淀是否需要人工审核

P5 若支持从成功 Run 中抽取技能草稿，默认应进审核队列还是直接可用？倾向审核队列。

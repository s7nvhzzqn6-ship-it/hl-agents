# Web 与桌面客户端计划

> 状态：**W1 已实现（Web 纵切，Bot 中心）**；**桌面壳已落地（D65，Linux/WSL 先行）**。优先级：**Web → 桌面**；手机先用响应式 Web/PWA；原生 App 暂缓（D48 / D49）。实现状态见 §17。
> 桌面（2026-11-30）：`apps/desktop` 内嵌 host 并加载同一份 `apps/web/dist`，**Web 与桌面显示同一界面、同一套代码**；不另做桌面 UI、不注入 preload 桥。见 §17.1。
> 界面基线：**Bot 常驻，只有一个持续对话线程，没有会话列表**；交流日志完整落盘，上下文自动压缩保持简洁。导航以 Bots / Spaces / Work 组织。参考 [GROK_BOT.md](GROK_BOT.md) 与 [BOTS.md](BOTS.md)。
> 关联：[ARCHITECTURE.md](ARCHITECTURE.md) §11、[INTERFACES.md](INTERFACES.md) §16、[DECISIONS.md](DECISIONS.md) D47–D53 / Q8。
> **目标形态**：[MULTI_AGENT.md](MULTI_AGENT.md) 规定用户只面对单一主助手；现有 Bot 列表后续收敛为管理视图，专助手不提供用户直接对话入口。
> **当前实现（2026-11-28）**：多 main Bot 列表 + `@` 提及 + 侧边对话面板继续作为默认入口；专助手/子 Bot 团队与任务卡暂不启用。`bot_delegate` 异步执行，结果完成后自动作为委托卡片出现在来源对话。
> 输入框支持 `↑` / `↓` 翻阅当前 Bot 的历史输入（浏览器本地保存，每 Bot 一份）；输入框工具栏内可直接拖动「思考强度」滑杆，档位为自动 / 关 / 低 / 中 / 高，松手后保存并对新 Turn 生效。
> 主 Bot 执行任务期间输入框保持可用：新消息作为「插话」写入当前 Turn，主 Bot 在下一个模型步看到，可继续或调整当前任务；附件在执行中暂不支持。主对话会在原用户消息下方显示插话气泡。
> 默认只展示结论、关键结果与保留意见；思考过程、工具调用和完整输出收进「执行详情」，由用户按需打开。详细记录仍完整保存在 `conversation.json`、`log.jsonl` 与工具输出目录。
> 侧栏、顶部和 Bot 面板头像改为 GrokBot 风格状态脸：颜色/体形表示 Bot 身份，动作表示 idle / thinking / working / waiting / done / blocked。完成与失败展示在查看后切走或 5 分钟后回到待命，完整记录仍保留。
> 知识库从对话顶部「知识库」按钮进入独立页面，不再放在配置弹窗内：每个 Bot 独立 Markdown 文档树、检索、阅读/编辑预览、元数据、用户锁定、归档、独立 Git 提交历史与四种导出。页面说明「先检索自己的库 → 没命中再外部查找 → 写回经验」的闭环，并可查看每轮实际注入的 INDEX.md（上限 2000 字），正文只按需检索、不进上下文。知识库按 type → 子目录树管理，支持新建/删除空目录、移动文档、归档与彻底删除（Git 可恢复），并有「整理建议」页处理重复/碎片/过期文档（需用户确认）。知识库与长期记忆完全分离。
>
> 「其他 BOT」区域支持搜索框、整体折叠与按 `group` 分组；分组与折叠状态保存在浏览器，活跃 Bot 所在分组会自动展开。Bot 配置页的分组是可选择现有分组、也可直接输入新名字的下拉输入框；选择即保存。

## 0. 本次修订摘要

| 编号 | 问题 | 本版结论 |
|---|---|---|
| P0-1 | Windows 桌面“内嵌 host”与 POSIX bash 工具冲突 | **v1 Windows 只做客户端**，host 跑在 macOS / Linux / WSL2；Windows 原生 host 后续单独评估 |
| P0-2 | Web token 放 localStorage，host 可执行 bash | **W1 用 HttpOnly cookie + 一次性 bootstrap token**；pairing/device token 延后到 W5；补 Host header 校验 |
| P0-3 | Turn 进行中刷新/断线会丢过程 | 增加 **activeTurn + lastSeq + 事件环形缓冲**；关键事件增量落盘 |
| P1-4 | 系统提示词写死 running in a terminal | 按 surface 参数化，Web 使用中性描述 |
| P1-5 | POST /turns 不幂等 | 增加 **clientTurnId**，服务端去重 |
| P1-6 | runtime 工厂与消息恢复不明确 | 拆 **HarnessFactory** + `snapshotMessages` / `restoreMessages`，明确 system prompt 处理 |
| P1-7 | 存储锁与崩溃一致性 | 增加 **host.lock**；Turn 开始先落 user message；重启标 interrupted |
| P1-8 | W1 范围偏大 | W1 不做 pairing/设备管理，只做 host token/cookie |
| P1-9 | Electron 打包与 host 地址 | 增加 server 构建产物；macOS host 使用稳定可配端口 |

### 0.1 第二轮修订（落地细节）

| 编号 | 问题 | 本版结论 |
|---|---|---|
| R1 | `/auth` 不在 `/api` 下，Vite/静态回退会断 | Vite 同时代理 `/auth` + `/api`；服务端先注册 `/auth`；dev Host 允许 5173 |
| R2 | bootstrap URL 是 127.0.0.1，手机不可达 | 增加 `--public-url` / `web.publicUrl` + 二维码；Host 白名单包含该地址 |
| R3 | Electron preload 暴露给 host UI | cookie 走 Electron session；preload 只服务本地 Host 连接页；外链走系统浏览器 |
| R4 | clientTurnId 遇到 interrupted / 全局第 3 并发未定义 | interrupted 返回可重试状态，客户端换新 id；第 3 个请求 429 + Retry-After |
| R5 | 错误 envelope / API 版本 / schemaVersion 缺失 | 统一 error 形状；apiVersion；会话文件 schemaVersion |
| R6 | 没有全局成本/配额 | W2a 增加 `web.dailyTokenBudget` / 每会话预算；超限 429 + UI 提示 |
| R7 | 乐观 UI 未定义 | 本地临时 user message + sending/running/interrupted/failed 状态 + 重发 |
| R8 | transcript 一次返回全部 | `?limit&before` 分页；前端懒加载 |
| R9 | 隐私与工具风险未提 | 首次使用/设置页说明模型数据流；bash/destructive 工具卡显示风险 |
| R10 | ActiveTurn 缺 thinking / tool 输出 | 补 thinking；tool 卡保留 args/output 摘要 |
| R11 | W2 范围再次膨胀 | pairing/设备管理移到 W5；W2 只做 Web + 手机 Web |
| R12 | 桌面打包/签名/更新太粗 | W3b 拆出 notarization、Windows 签名、CI、updater、crash reporting |

### 0.2 第三轮修订（行为与发布边界）

| 编号 | 问题 | 本版结论 |
|---|---|---|
| S1 | 乐观重试与 clientTurnId 语义冲突 | 网络失败用**同一个** clientTurnId 重试；只有 interrupted/aborted 或 retryable 的 error 才换新 id；pending 期间禁用发送 |
| S2 | usage 双计 / 事件去重 | `turn.end.usage` 为唯一权威，忽略 `done.usage`；turn.start/end 也带 `seq`；错误卡按 turnId 去重 |
| S3 | transcript 体量 | transcript 存 tool output 预览，完整输出按需取；分页之外再加按需接口 |
| S4 | 无 cookie 打开 / 退出登录 | 未认证显示引导页；cookie 设 Max-Age；设置页提供 logout |
| S5 | SSE 跨 host 重启 | session 增加 `epoch`；epoch 变化强制丢弃本地 seq/activeTurn 并整段替换 |
| S6 | 多标签页会话列表 | W1 focus 时重拉列表；W2a 增加 host 级 `/api/events` |
| S7 | 停止/断线状态机 | 明确 sending / running / done / interrupted / failed / aborted / stopping 与重连语义 |
| S8 | 导出/清理只有一句话 | 增加 session export 接口与 UI；超限时给出可用操作 |
| S9 | W2/W3 仍然太大 | 拆成 W2a/W2b、W3a/W3b |
| S10 | usage/lock/index 写入与恢复 | usage 串行写；host.lock 带 PID/心跳；index 损坏可扫描重建 |
| S11 | PWA / iOS 兼容 | service worker 只缓存 shell；iOS 16.4+ fetch SSE，旧版回退 EventSource/轮询 |
| S12 | 桌面发布前置条件 | 明确 Apple ID/证书/CI secret/updater feed/crash 上报 opt-in |
| S13 | 文档与开放问题 | MODULES/INTERFACES 补 Web 合约；D48 标注 superseded；TUI/Web 历史与 protocol/CSP 待确认 |

### 0.3 Bot 中心设计修订（Grok Bot 参考）

| 编号 | 设计点 | 本版结论 |
|---|---|---|
| B1 | Bot 是入口 | 导航以 Bots 为主，每个 Bot 只有一条持续对话；UI 不是会话列表 |
| B2 | Bot 列表与状态 | 主/子 Bot 树；active/paused/retired + sleeping/running/waiting；unread、currentActivity、budget |
| B3 | Bot 工作台 | Bot Home + Chat / Work / Inbox / Artifacts / Routines；右侧上下文栏 |
| B4 | Inbox / Board / Spaces | 用户收件箱、WorkItem 看板、共享空间资源；共享空间不是群聊 |
| B5 | 消息与送达 | 用户可见回复需显式送达；W1 provisional，W4 接 org.reply |
| B6 | Bot 间消息 | ASSIGN / RESULT 等结构化线程，只读 Trace；不提供自由群聊 |
| B7 | Grok Bot 取舍 | 借持久 Bot、工作台、常规任务、共享空间、审批；不借云电脑、超长 Turn、自由群聊 |
| B8 | 分期 | W1 默认 main Bot；W2a 多 Bot；W4 完整组织视图 |

### 0.4 对话模型修订（无会话 / 日志即事实）

| 编号 | 问题 | 本版结论 |
|---|---|---|
| C1 | Session 语义与原始设计冲突 | **删除会话概念**：W1 API/UI/存储全部改为每 Bot 一条 conversation，没有 session 列表、id 或 CRUD |
| C2 | 上下文会遗忘 | 增加滚动摘要：超过预算时把最早整轮压成摘要（`summary`），保留最近 35% 原文；runtime 把摘要拼进 system prompt |
| C3 | 交流需要长期留存 | 每个 Bot 追加 `log.jsonl`（turn.start / turn.end 含完整回复、thinking、工具引用）；历史线程仍存 `conversation.json` 供 UI 读取 |
| C4 | 每个 Bot 应管理自己的目录 | Bot 有独立 `workspace`，存 `settings.json`；设置页可改（绝对路径、必须已存在、运行中禁止切换）；多个 Bot 可指向同一目录 |
| C5 | 设置入口缺失 | 左下角提供「模型与设置」：模型、工作台目录、provider、步数/工具上限、API 版本、上下文策略、logout |

## 1. 平台矩阵

| 端 | 形态 | 运行位置 | 首版 |
|---|---|---|---|
| Web | 浏览器 SPA，可安装为 PWA | 由 host 提供页面与 API | W1 |
| Windows | Electron **客户端** | 连接 WSL2 / macOS / Linux host | W3a |
| macOS | Electron 客户端 + 可选内嵌 host | 本机 host 或远程 host | W3a |
| iOS / Android | 响应式 Web / PWA（手机浏览器） | 远程连接 host | W2b |
| 原生手机 App | 暂缓；未来候选 Flutter | 远程连接 host | 不排期 |
| Host | `hl-web` / macOS 桌面内嵌 | macOS、Linux、WSL2 | W1 / W3a |

### 1.1 Host OS 支持矩阵

| Host OS | v1 支持 | 说明 |
|---|---|---|
| macOS | 是 | 系统 bash 可用；桌面可内嵌 host |
| Linux | 是 | 直接运行 `hl-web` |
| WSL2 | 是 | 推荐给 Windows 用户；Windows 桌面通过 localhost 转发连接 |
| Windows 原生 | **否** | `bash` 工具依赖 `spawn("bash")`、`detached` 与负 PID 进程组（`packages/harness/src/tools/bash.ts:53/56/70`）；需要 Git Bash/PowerShell 适配与 Windows 路径测试，后续单独做 |

核心原则：

- **没有会话概念**：每个 Bot 只有一条持续对话线程；UI 不提供新建/切换/重命名会话。
- **日志完整保存**：所有交流以 append-only 日志记录（`bots/<botId>/log.jsonl`），后续统计、回放、检索都从日志取。
- **上下文保持简洁**：模型上下文只装滚动摘要 + 最近若干轮；旧轮次压缩成摘要，不直接丢弃历史。
- **Bot 是一等公民**：Bot 常驻，导航以 Bots 组织；每个 Bot 有自己的工作台目录，多个 Bot 可以共享同一目录。
- **用户与 main Bot 对话**：sub Bot 主要在 Work / Activity / Trace 中 inspect，不默认提供自由群聊。
- **共享空间不是群聊**：Spaces 是文件、产物、记忆与看板的资源集合。
- **可见回复要送达**：用户看到的回复必须有 delivery 状态；W1 用 provisional，W4 接 org.reply。
- **Host 拥有状态与能力**：BotRegistry、workspace、provider key、工具执行、持续对话、调度、Inbox、WorkItem 都在 host；客户端只做展示与输入。
- **macOS 桌面可同时是 host 和客户端**；Windows 桌面 v1 只做客户端，不启动本地 host。
- **手机不本地跑 harness**：手机浏览器只连接 host。
- **一套 Web UI**：React 组件、样式、状态与协议在 Web / Windows / macOS 复用；手机先用响应式布局。
- **原生手机后置**：只有需要应用商店、后台推送或鸿蒙时，再评估 Flutter。
- **Windows 原生 host 后置**：先通过 WSL2/远程 host 满足需求；不在 v1 承诺 Windows 本地执行 bash。

## 2. 非目标（首版）

- Windows 原生 host 与 Git Bash/PowerShell 适配
- 原生手机 App（先以响应式 Web/PWA 代替）
- 自由群聊 / 多 Bot 群聊（只做结构化消息与 Trace）
- W1/W2a 的 Bot 创建与配置编辑（W4 再做）
- W1/W2 的 pairing / 设备管理 / 设备吊销（W5 再做）
- 远程多人、组织级账号体系、RBAC、审计后台
- 浏览器里的文件编辑器 / 终端模拟器
- 公网 SaaS 与多租户；手机推送、应用商店上架不做
- 把 provider 调用或工具执行放到客户端

## 3. 客户端架构

```text
              ┌──────────── Host: macOS / Linux / WSL2 (Node) ────────────┐
              │ @hl/host: HTTP + SSE · BotRegistry · SessionManager · Store │
              │          Inbox · WorkItem · Spaces · Auth                 │
              │ @hl/harness → @hl/agent-core → @hl/ai                    │
              └──────────────────────▲────────────────────────────────────┘
                                     │ HttpOnly cookie（Web/手机浏览器）
                                     │ 本地会话 token（桌面）
        ┌────────────────────────────┼────────────────────────────┐
        │                            │                            │
  Web (browser/PWA)          Windows Electron              macOS Electron
  同一套 React UI            客户端，连 WSL/远程 host       客户端；可选内嵌 host
```

- 统一 HTTP + SSE；客户端核心用 `fetch` 读 SSE 流（支持 `Authorization` / cookie、统一重连与取消）。
- Web 与桌面展示同一套 `@hl/client` UI：桌面默认**加载 host 提供的同一份 Web UI**（同 origin），不另打一份 UI，避免版本漂移。
- Windows 桌面不启动本地 host；首次使用先显示壳内本地 Host 连接页，连接成功后窗口加载 host UI。Host UI 是远端 origin，**不向它注入 preload 桥**；认证通过 Electron session cookie 或一次 `/auth` 完成。
- macOS 桌面可以启动内嵌 host（加载本机 UI），也可以连接远程 host。
- 手机浏览器直接访问 host 页面，不引入原生壳。
- W1 使用默认 main Bot（bot:main）的 profile；W2a 接 BotRegistry 多 Bot；W4 接 WorkItem / Mailbox / SharedSpace / Approval。

## 4. 技术栈（已选）

| 层 | 选择 | 理由 |
|---|---|---|
| 语言 | TypeScript | 服务端、客户端、协议一套语言；现有代码全 TS |
| UI | React 19 + Vite + Tailwind CSS | 流式状态与组件生态成熟；Vite 同时服务 Web 与桌面 |
| 组件基础 | Radix primitives（按需）+ 自绘样式 | 可访问性有保障，不被整套设计系统绑死 |
| Markdown | `react-markdown` + `remark-gfm` | 默认不渲染原始 HTML，降低 XSS 面 |
| 代码高亮 | `rehype-highlight`（highlight.js） | 常用语言足够，包体可控；后续可换 Shiki |
| 客户端状态 | `@hl/client/core` 小 store + `useSyncExternalStore` | 不引入 Redux；事件归并逻辑可单测 |
| Web | 同一 SPA + PWA manifest | 零额外代码获得可安装的 Web 版本 |
| 桌面 | **Electron** | macOS 可内嵌 Node host；Windows 作为客户端；打包成熟 |
| 手机（当前） | **响应式 Web + PWA** | 复用同一页面；先满足手机浏览器 |
| 手机（原生，暂缓） | Flutter（候选） | WorkBuddy 移动端路线；需要应用商店/推送/鸿蒙时再评估 |
| 服务端 | Node 22 + 现有 harness | 不重写业务；HTTP/SSE 足够单向流 |
| 测试 | Vitest + Testing Library；Web 用 Playwright，桌面用 Playwright Electron | Web/桌面共用 core 测试，壳各自冒烟 |

### 4.1 为什么暂不做 Windows 原生 host / 原生手机 / Tauri

- **Windows 原生 host（暂缓）**：当前 `bash` 工具是 POSIX 语义（`bash`、`detached`、负 PID 进程组），Windows 需要 Git Bash/Node 打包或 PowerShell 适配，并重测路径与进程结束。WorkBuddy 的 Windows 包内置 PortableGit/Node/Python；我们 v1 先用 WSL2/远程 host，避免在桌面壳里塞一套运行时。
- **Flutter（暂缓，首选后备）**：WorkBuddy 移动端就是 Flutter + Dart，能覆盖 iOS/Android/鸿蒙；代价是第二套语言与 UI。当前手机用响应式 Web，需要上架/推送/鸿蒙时再启动。
- **React Native / Capacitor（备选）**：都会引入第二套 UI 或 WebView 限制；当前不做原生壳，不先引入。
- **Tauri 2（桌面备选）**：体积更小，但需要 Rust 与 Node sidecar；Electron 复用 Node 更直接。安装包体积成为硬约束时再切。
- **PWA**：手机端过渡方案；无应用商店与可靠后台推送，只适合“先凑合用”的远程页面。

### 4.2 何时重新评估

| 触发条件 | 备选 |
|---|---|
| Windows 必须本地执行 bash / 离线自包含 | 内置 Git Bash/Node（WorkBuddy 路线）或 PowerShell 工具适配 |
| 手机端要上架、推送、鸿蒙或原生体验 | Flutter（首选）；React Native 备选 |
| 桌面安装包体积/内存成为硬约束 | Tauri + Node sidecar |

## 5. 仓库结构

```text
packages/
  web/                 # @hl/host：Node 服务端 + protocol 导出 + bin/hl-web
    src/server/        # app / auth / manager / store / sse / static
    src/protocol/      # DTO、SSE 信封、错误码（纯类型 + 校验）
    bin/hl-web.mjs
  client/              # @hl/client：Web 与桌面共用
    src/core/          # fetch-SSE、认证、事件 store、reducer
    src/ui/            # React 组件、页面、样式、Tailwind（含手机响应式）
apps/
  web/                 # Vite 入口 + PWA manifest + service worker
  desktop/             # Electron 壳：主进程内嵌 host（startWebServer）+ 加载 apps/web/dist；esbuild 打包（D65）
```

- `pnpm-workspace.yaml` 增加 `apps/*`；根 `check` 增加 Web/客户端的 tsconfig（DOM + JSX）。
- 开发时 Vite 同时代理 `/auth` 与 `/api` 到 host；生产环境服务端把 `/auth` 注册在 SPA 静态回退之前，避免被 `index.html` 吃掉。
- `hl-web` 开发期可用 Node 类型剥离直接跑；**桌面壳内嵌 host 时必须使用构建产物**：`apps/desktop` 用 esbuild 把主进程 + host/harness/ai 打成单个 ESM（`dist/main.mjs`），不假设 Electron 的 Node 支持类型剥离。
- 协议放 `@hl/host/protocol` 纯入口，客户端只允许 type/校验导入，禁止从服务端 root 导入。
- 桌面壳在所有平台统一内嵌 `startWebServer()`，加载 host 托管的那份 `apps/web/dist`，不单独构建一份 client UI（D65）；不注入 preload 桥，认证用 Electron session 完成一次性 bootstrap。
- 桌面内嵌 host 使用**稳定端口**（默认 8787，可用 `HL_DESKTOP_PORT` 改；被占用时退回随机端口并继续启动），避免启动失败。

## 6. Bot、对话与运行时

| 概念 | 说明 |
|---|---|
| Bot | 常驻实体：id/name/kind/role/status/trust/workbench/inbox/scheduler/memory/spaces/budget |
| Conversation | 属于 Bot 的唯一持续对话线程：`conversation.json`（summary + messages + turns + clientTurns）+ 追加式 `log.jsonl` |
| Turn | 用户一次提交到入口 Bot；可包含多个 Run/WorkItem，可能跨 Bot |
| Run | 某个 Bot 的一次 `AgentRuntime.run`；对应一个 WorkItem |
| WorkItem | 组织工作项；状态、验收、预算、产物，流向 Board |

- **W1 使用默认 main Bot（bot:main）**：profile 来自配置/默认值；W2a 接 BotRegistry，W4 接 WorkItem / Mailbox / SharedSpace / Approval。
- `BotSummary`：`{ id, name, alias?, kind: main|sub, parentId?, roleId, purpose?, status: active|paused|retired, runtime: sleeping|running|waiting_input|error, unread, currentActivity?, budgetUsage, lastActiveAt }`；`currentActivity` 在 W2a 表示当前 Turn，W4 起可表示 WorkItem。
- `DeliveryStatus`：`streaming | provisional | pending | delivered | retrying | failed`；W1 只有 streaming/provisional，W4 接真实送达。
- **Bot 常驻、每 Bot 一条 Conversation**：同一 Bot 同一时刻只允许一个活跃 Turn（409 `TURN_BUSY`）；没有会话列表/新建/切换/重命名/删除。
- **用户与 main Bot 对话**；sub Bot 默认只在 Work / Activity / Trace 中 inspect，不提供自由群聊。
- **Turn 可跨 Bot**：W1 只有入口 Bot 的 Run；W4 起入口 Bot 委派给 sub 后，用户聊天区只显示入口 Bot 的可见回复；跨 Bot 消息与 WorkItem 进 Activity/Trace/Board。
- **可见回复送达**：目标状态由 org.reply 产生；W1 用 provisional（turn.end 视为送达），W4 接真实送达/重驱。
- **每个 Bot 一组 `AgentRuntime`**（按 workspace 维度共享）；provider 与 ToolRegistry 共享（工具无会话状态）。
- 当前 `createHarness` 返回单个 runtime（`packages/harness/src/app/index.ts:20`）；拆出 `HarnessFactory`：共享 provider/registry，按 Bot/workspace 创建 runtime，并支持传入初始 messages。
- **消息恢复**：`AgentRuntime` 已有 `getMessages()`（`packages/agent-core/src/runtime/index.ts:73`），增加只增不改的 `snapshotMessages()` / `restoreMessages(messages)`；恢复时替换非 system 消息，避免 system prompt 重复。
- **系统提示词**：当前写死 running in a terminal（`packages/harness/src/app/index.ts:28`）；Web 建 runtime 时传入 surface（`cli` / `web`）或改用中性描述。
- **上下文自动压缩**：超过 `maxContextChars` 约 70% 时，把最早的整轮经 provider 摘要进 `record.summary`（保留最近 35% 原文）；runtime 通过 `setContextSummary()` 把摘要拼进 system prompt。历史不丢——完整回复都在 `log.jsonl`。
- **输入框与模型面板**：输入框采用「输入区 + 底部工具条」结构，左下角是附件按钮，右下角是当前模型与发送/停止按钮。鼠标悬停（触屏点按）模型名会展开面板：显示供应商、模型 ID、上下文阈值与繁忙状态，并提供思考强度滑杆（Low / High / Max，分别对应 low / medium / high，松手即保存）；面板底部可直接切换模型。
- **界面字号**：全局设置里可选标准 / 较大 / 特大，选中即保存并同步到其他设备。
- **保管库**：全局设置侧栏「保管库」进入独立页面，按登录 / 联系人 / 笔记 / 密钥分类管理条目；非敏感字段明文可搜，敏感字段默认打码，点眼睛才经 `POST /api/vault/:id/reveal` 解密并记审计，可复制引用、编辑与删除。Bot 在对话里识别到账号密码时生成「待确认」卡片，由用户确认后才落库；`http_request` 可直接用字段引用注入 header、表单 / JSON 字段或查询参数，密码不会进入上下文。
- **记忆独立页面**：聊天页头部「记忆」入口打开 Bot 的独立记忆页，分「长期事实 / 情景时间线 / MEMORY.md / 提交历史」四段；可查看生效/已遗忘事实、编辑与遗忘、直接编辑保存 MEMORY.md 的手写部分（自动事实投影块由系统维护）、回看提交 diff；事实与情景都支持搜索。事实修改后立即刷新注入与投影。Bot 配置弹窗保留「基本 / 工具 / Skills / MCP / 人格」五个标签；Skills 页按 Bot 开关技能，MCP Tab 按 server 选择（`enabledMcpServers`）并可展开逐工具开关（`enabledMcpTools`）。全局设置侧栏「MCP」进入 server 管理页：新增/编辑/删除、启停、测试连接、重启，改动即时生效、无需重启 host；添加卡还能按「预设」填参数添加，或「导入」Claude Desktop / Cursor / CodeBuddy / Codex 已有配置。配置来源支持 `config.yaml`、`~/.hl/web/mcp.d/*.json` 与页面 `mcp.json` 三层，来源筛选与卡片标签对应；预设可写在 `~/.hl/web/mcp-catalog.json`。
- **工作台目录**：每个 Bot 有自己的 `workspace`（存 `bots/<id>/settings.json`），右键 Bot 卡片修改（绝对路径、必须已存在、运行中禁止切换）；多个 Bot 可指向同一目录，切换后按 workspace 重建 runtime。
- **配置分层**：左下角入口是全局配置（模型池 `models` + 默认模型 + provider/API 信息）；每个 Bot 右键卡片有专属配置（名字、工作目录、从池中选用模型），未单独选模型的 Bot 跟随全局默认。
- **Turn ID**：服务端为每个 Turn 分配 `turnId`；可选让 core 接受 `{ turnId, runId }`，避免日志里仍是 `cli-...`。不阻塞 W1。
- 同 Bot 同时只允许一个 Turn（409）；不同 Bot 可并行，全局默认最多 2 个运行（可配）。第 3 个并发请求 W1 直接 429 + `Retry-After`，不排队。
- **成本配额**：W1 记录每 Turn 与每日 token 用量并显示；W2a 增加 `web.dailyTokenBudget`，超限返回 429 `BUDGET_EXCEEDED`，UI 显示剩余额度。
- 取消是显式操作；关闭页面/锁屏不自动取消。
- **进行中的 Turn**：每 Bot 维护 `activeTurn` 与事件环形缓冲（如 2000 条），SSE 断线可按 `lastSeq` 续传；快照保留当前文本与工具卡。

## 7. 协议

**HTTP + SSE**：客户端→服务端是低频命令，普通 POST 足够；服务端→客户端是单向流，SSE 断线重连与快照恢复简单，代理友好。

### 7.1 API

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/api/health` | 存活检查（无需认证，不含敏感信息） |
| GET | `/auth?token=...` | 浏览器引导路由：校验一次性 code，设置 HttpOnly cookie 并重定向到 `/`；注册在 SPA 回退之前（不是 JSON API） |
| POST | `/api/auth/logout` | 清除 cookie |
| GET | `/api/meta` | 模型、工具、`apiVersion`、能力（不含 key） |
| GET | `/api/host` | host id / 名称 / 版本 / host OS |
| GET | `/api/bots` | Bot 列表：id/name/kind/parent/role/status/runtime/unread/currentActivity/budget（W1 默认 Bot；W2a 多 Bot） |
| GET | `/api/bots/:id` | Bot profile/status/workbench/inbox 摘要/budget/config 快照 |
| GET | `/api/settings` | 全局设置视图（左下角入口）：模型池 models、默认模型、provider、步数与工具上限、上下文策略（auto-summary） |
| PATCH | `/api/settings` | `{ models?, model? }`；维护全局模型池与默认模型；无效输入 422 |
| GET | `/api/bots/:id/settings` | Bot 专属设置视图（右键 Bot 卡片）：name、workspace、model（从池中选）、models、步数/工具上限 |
| PATCH | `/api/bots/:id/settings` | `{ name?, workspace?, model?, enabledSkills? }`；name ≤40 字符；workspace 非法 422、该 Bot Turn 运行中 409；model 必须在全局池中；切换 workspace 后重建 runtime；`enabledSkills` 决定该 Bot 可见的技能 |
| GET | `/api/skills` | 全局技能库：技能列表、来源/版本、本地扫描目录与每 Bot 启用数 |
| POST | `/api/skills/install` | `{ url, ref?, subdir?, confirm? }`；不带 `confirm` 返回预览清单，`confirm: true` 才落盘 |
| POST / DELETE | `/api/skills/local-dirs`、`/api/skills/local-dirs/:path` | 增删只读扫描目录 |
| POST | `/api/skills/refresh`、`/api/skills/check-updates` | 重扫目录 / 探测远端更新 |
| GET / PUT / DELETE | `/api/skills/:name` | 详情与 SKILL.md 原文 / 手动编辑（仅受管）/ 卸载 |
| POST | `/api/skills/:name/update`、`/rollback` | 升级（`force` 覆盖本地修改）/ 回滚到上一快照 |
| GET | `/api/mcp` | MCP server 列表、连接状态、工具、来源与启用 Bot 数（env/headers 只回 key） |
| POST / PATCH / DELETE | `/api/mcp`、`/api/mcp/:name` | 新增 / 编辑 / 启停 / 删除页面配置；stdio 需 `confirm`，config-only 不可编辑删除 |
| POST | `/api/mcp/test`、`/api/mcp/:name/restart`、`/api/mcp/reload` | 测试连接 / 单重启 / 全部重启；运行中 Turn 返回 409 |
| POST | `/api/mcp/demo` | 一键添加并启用内置示例 server `demo`（stdio，`examples/mcp-demo-server.mjs`） |
| GET | `/api/mcp/catalog` | 预设列表（内置 + `~/.hl/web/mcp-catalog.json`） |
| GET / POST | `/api/mcp/import` | 预览 / 导入其它客户端 `mcpServers`（仅固定路径；env/headers 只回 key；stdio 需 `confirm`） |
| GET | `/api/bots/:id/conversation` | `{ conversation, activeTurn, lastSeq, epoch }`：唯一持续对话线程的完整快照 |
| POST | `/api/bots/:id/turns` | `{ input, clientTurnId, attachments? }`，202 + `{ turnId }`；附件为上传接口返回的 `AttachmentView[]`（路径必须位于该 Bot workspace 的 `.hl/uploads/` 下），Host 会把路径清单拼进模型输入；Bot 忙返回 409 `TURN_BUSY`；全局并发满 429；重复 id 且 Turn running/done 返回原 turnId；interrupted/aborted 返回 409 `TURN_INTERRUPTED` + `retryable: true`；error 返回 409 `TURN_FAILED`，`retryable` 取原始 error 事件的值 |
| POST | `/api/bots/:id/uploads?name=<文件名>` | 原始二进制上传（Content-Type 即文件类型），单文件 ≤50 MB；落到 workspace 的 `.hl/uploads/<日期>/`，返回 `{ id, name, mime, size, path }` |
| GET | `/api/bots/:id/uploads?path=<相对路径>` | 读取已上传附件（仅 `.hl/uploads/` 下 host 生成的文件名，用于聊天里回看图片/文件） |
| POST | `/api/bots/:id/cancel` | 取消当前 Turn |
| GET | `/api/bots/:id/tools/:callId` | 按需返回完整工具输出（text/plain，受认证与大小上限保护） |
| GET | `/api/bots/:id/events?after=<seq>` | SSE 实时事件；带 after 时从环形缓冲补发 |
| GET | `/api/events` | W2a host 级 SSE：`bot.changed` / `turn.changed` / `inbox.changed` / `work.changed` |

> pairing / devices（`/api/pair`、`/api/devices`）**W5 再加**；W1/W2 只有 host cookie（手机 Web 也用 cookie）。

### 7.1.1 Bot / 组织资源（W2a / W4）

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/api/inbox` | 用户收件箱：bot 回复、问题、审批、通知、失败送达（W2a） |
| GET | `/api/bots/:id/inbox` | Bot 结构化消息线程（W4，只读） |
| GET | `/api/board?bot=&space=&status=` | WorkItem 看板（W4） |
| GET | `/api/work/:id` | WorkItem 详情：brief/acceptance/预算/产物/父子/timeline（W4） |
| GET | `/api/spaces` / `/api/spaces/:id` | 共享空间列表与详情：成员、资源、看板（W4） |
| GET | `/api/activity/:correlationId` | 一条用户目标的全链路消息/WorkItem 树（W4） |
| GET | `/api/artifacts?bot=&space=&task=` | 产物列表与版本（W4） |
| GET | `/api/approvals` / `POST /api/approvals/:id` | 审批队列与决议（W4） |
| GET | `/api/bots/:id/routines` | 该 Bot 的 routine / 下次运行（W4） |
| POST | `/api/bots` | 创建 main/sub（仅用户；策略校验；W4） |
| PATCH | `/api/bots/:id` | 改 role/model/tools/skills/budget/spaces/trust；只能收紧（W4） |
| POST | `/api/bots/:id/pause` / `resume` / `retire` | Bot 生命周期（W4） |

> W1 只有默认 main Bot；Bot 列表/状态/切换在 W2a 接 BotRegistry；Board / Spaces / Activity / Approvals / Routines / Bot 创建与配置在 W4。

### 7.2 SSE 信封

```ts
type ActiveTurn = {
  turnId: string
  clientTurnId: string
  status: "running"
  text: string
  thinking: string
  tools: Array<{
    callId: string
    name: string
    state: "running" | "done" | "error"
    arguments?: string
    output?: string
  }>
}

type ConversationMeta = {
  botId: string
  status: "idle" | "running"
  createdAt: number
  updatedAt: number
  usage: Usage
}

type ServerEvent =
  | { type: "conversation"; conversation: ConversationMeta; activeTurn: ActiveTurn | null; lastSeq: number; epoch: string }
  | { type: "turn.start"; turnId: string; clientTurnId: string; ts: number; seq: number }
  | { type: "run"; turnId: string; event: RunEvent; seq: number }
  | { type: "turn.end"; turnId: string; status: "done" | "error" | "aborted"; usage?: Usage; seq: number }
```

- SSE `id:` 使用每 Bot 递增 `seq`；所有事件（含 turn.start/end）都带 seq，客户端据此去重。
- 连接建立先发 `conversation` 快照事件（含 `lastSeq`、`epoch` 与 `activeTurn`）。
- 断线重连：优先 `GET /api/bots/:id/conversation` 取快照（含 activeTurn），再带 `after=lastSeq` 打开 SSE；环形缓冲不足时回退到快照，不要求逐 token 补发。
- **epoch**：host 每次启动生成新的 epoch；客户端发现 epoch 变化时丢弃本地 lastSeq/activeTurn，按快照整段替换。
- **usage 唯一来源**：只累加 `turn.end.usage`；忽略 `run` 中 `done` 事件的 usage。同一 turnId 的 `error` 事件与 `turn.end` 只显示一张错误卡。
- **host 级事件**（W2a）：`/api/events` 发 `{ type: "bot.changed" | "turn.changed" | "inbox.changed" | "work.changed", id, action, running? }`；客户端据此刷新 Bot/Inbox/看板，不传 transcript。
- 每 15s 心跳注释；每 Bot 订阅者上限（如 8），慢消费者用有界队列，溢出则断开让其重连。
- `POST /turns` 幂等：同一 Bot 内 `clientTurnId` 重复时返回已有 `turnId`，不再启动新 Run（interrupted/aborted 例外见 §7.1）。
- `activeTurn` 返回当前文本、thinking 与工具预览；完整工具输出仍以 `tool-output/` 的 `contentRef` 为准，避免重连后重复拼接。

### 7.3 错误与版本

~~~ts
type ApiError = {
  error: {
    code: string
    message: string
    retryable?: boolean
  }
}
~~~

- 所有 JSON 错误统一用 `ApiError`；HTTP 状态用 400 / 401 / 403 / 404 / 409 / 422 / 429 / 500。
- 主要错误码：`AUTH_REQUIRED`、`FORBIDDEN`、`BOT_NOT_FOUND`、`TURN_BUSY`、`TURN_INTERRUPTED`、`TURN_FAILED`、`INVALID_INPUT`、`WORKSPACE_INVALID`、`BUDGET_EXCEEDED`、`RATE_LIMITED`、`INTERNAL`。
- `/api/meta` 返回 `apiVersion`；客户端校验 major，破坏性变更提升 major；PWA 缓存旧 UI 时至少能提示刷新。
- `conversation.json` 与 `settings.json` 带 `schemaVersion`；迁移时先读版本，再升级或拒绝。

## 8. 持久化

首版用文件，避免提前引入 SQLite：

```text
~/.hl/web/
├── host.lock              # 单 host 写锁（PID/heartbeat）
├── admin-token            # 0600，首次启动生成
├── settings.json          # 全局配置：{ schemaVersion, models, model }
├── usage.json             # 每日/每 Bot token 用量（配额）
└── bots/
    └── <botId>/
        ├── settings.json      # Bot 专属配置：{ schemaVersion, name, workspace, model }
        ├── conversation.json  # { schemaVersion, summary, messages, turns, clientTurns }
        ├── log.jsonl      # append-only 交流日志：turn.start / turn.end（完整回复、thinking、工具引用）
        └── tool-output/
            └── <callId>.txt   # 完整工具输出；transcript 只存预览
```

- Bot 定义来自 harness 的 `~/.hl/bots/<id>/bot.yaml` / BotRegistry（W2a）；W1 使用默认 main Bot，不复制 bot 配置到 web 目录。
- `workspace` 指向 Bot 管理的本地目录（绝对路径、必须已存在）；多个 Bot 可指向同一目录。
- Inbox、WorkItem、SharedSpace、Approval 归 harness Store/Mailbox/Workspace（W4）；web 只读 API，不另存一份。
- `usage.json` 按日期 + bot_id 累计；W4 的 Bot 预算直接沿用该统计。
- **日志即事实**：`log.jsonl` 是 append-only 的完整交流记录；回放、检索、导出、统计都从日志取，`conversation.json` 只服务 UI 与运行时上下文。

- 目录 0700、文件 0600；temp + rename 原子写；`conversation.json` 与 `usage.json` 共用串行写队列，避免并发 Turn 互相覆盖。
- **写时机**：Turn 开始立即落 user message + `turn.start` 日志 + `clientTurnId → turnId` 映射；流式期间每 200ms 或每个 tool result 增量落 transcript；Turn 结束落 messages 快照、`turn.end` 日志与完整回复。
- **epoch**：host 每次启动生成新 epoch；seq 可重置。客户端发现 epoch 变化时丢弃本地 lastSeq/activeTurn，按快照整段替换。
- 崩溃恢复：启动时把 `running` 的 Turn 标为 `interrupted`，保留已产生的输出，不自动重发；下一条用户消息前可插入一条 interrupted 标记。
- `usage.json` 按本地日期累计 token；W1 记录并在 TurnFooter 显示，W2a 据此强制预算；跨天/重启读回；写入失败不阻断主流程但记录日志。
- transcript 的 tool 结果只存预览（如 8KB）+ `contentRef`；完整输出落 `tool-output/<callId>.txt`，工具卡展开时按需取，避免分页仍返回几 MB。
- 压缩触发：Turn 结束时检查 `conversation.json` 体量，超过 `maxContextChars` 约 70% 即把最早整轮摘要进 `summary`；摘要失败不影响 Turn 落盘，下次再试。
- `host.lock` 记录 PID、hostname、startedAt 与 heartbeat；超过阈值（如 2 分钟无心跳）视为 stale，允许接管；正常退出删除。桌面与 `hl-web` 共用数据目录时拒绝第二个 active host。
- W1 存量数据自动迁移：旧 `sessions/` 布局在启动时迁移为 per-Bot conversation（`migrateLegacy`），迁移失败的单个文件移入 `.bad/` 并跳过，不阻塞其他 Bot。
- M2 的 SQLite Store 落地后迁入，文件格式保留为导出格式。

## 9. 连接、认证与远程访问

### 9.1 Host 形态

- **macOS 桌面 host**：Electron 主进程内嵌服务，默认稳定端口 8787（可配）；窗口从本机加载 UI；托盘可保持后台运行。
- **常驻 host**：`hl-web` 监听 127.0.0.1，适合 Mac mini / Linux / WSL2；通过 `--public-url` 或 `web.publicUrl` 配置手机可达地址（Tailscale hostname / LAN 地址），再由反向代理或 Tailscale Serve 提供 HTTPS。
- **Windows 桌面**：只做客户端；启动时填写/发现 host URL，通过 WSL2 localhost 转发或远程 HTTPS 连接；不启动本地 host。
- **浏览器**：直接打开 host 页面；同一 origin，API 走相对路径。

### 9.2 W1 认证（cookie）

1. Host 首次启动生成 `admin-token`（0600，仅用于 cookie 签名/恢复）；每次启动生成一个**一次性 bootstrap code**（TTL 10 分钟，内存保存）。打印 URL 使用 `web.publicUrl`（未配置则 `http://127.0.0.1:8787`）+ `/auth?token=<code>`；终端打印二维码，桌面/设置页也显示同一二维码；手机扫码打开（不能给手机 127.0.0.1）。
2. 浏览器打开后，服务端校验 code（用后即废），设置 `HttpOnly; SameSite=Strict; Path=/; Max-Age=30d` cookie（非 loopback 加 `Secure`），重定向到 `/`，URL 中的 code 不再保留。
3. 之后 API 只认 cookie；cookie 用 admin-token 派生密钥签名，JS 读不到。
4. 桌面通过 Electron `session.cookies` 或一次 `/auth` 建立 cookie；**不通过 contextBridge 把 token 暴露给 host UI**。macOS 内嵌 host 自动完成。
5. 退出登录/轮换：删除 `admin-token` 并重启 host（bootstrap code 也重新生成）；所有旧 cookie 失效。
6. **未认证访问 `/`**：不要只返回 401。Web 显示 `/auth-required` 引导页（提示去 host 终端生成 bootstrap URL）；桌面显示 Host 连接页。设置页提供 logout。

### 9.3 W5+ 配对（延后）

远程/手机/未来原生客户端再引入设备配对：一次性码（TTL 10 分钟，只存哈希）→ device token（哈希存储）→ 设备列表/吊销。原生端 token 进 Keychain/Keystore；Web 仍用 HttpOnly cookie。W1/W2 不实现。

### 9.4 传输与浏览器安全

- 默认只监听 loopback；本机 Web 使用 HTTP。
- 非 loopback **必须** HTTPS 终止（Caddy/Nginx/Tailscale Serve）；服务端只信任来自 loopback 代理的 `X-Forwarded-Proto`。
- **Host header 校验**：只接受 `127.0.0.1`、`localhost`、`web.publicUrl` 的 host 与端口；开发模式额外允许 Vite 的 `localhost:5173`，防 DNS rebinding。
- 页面与 API 同 origin；CORS 默认关闭；写请求校验 `Origin`。
- cookie 不写入 URL；bootstrap token 一次性、短 TTL、不进日志。

### 9.5 手机 Web / PWA 行为

- 响应式布局 + 可安装 PWA；不引入 Capacitor/Flutter。
- **service worker**：只缓存版本化的 shell；`/api`、`/auth` 一律 network-only；新版本提示刷新或 `skipWaiting`，不缓存会话数据。
- **SSE 兼容**：`fetch` 流式读取需要 iOS Safari 16.4+；更旧版本回退到 `EventSource`（cookie 认证）或轮询，并在设置页说明最低版本。
- 切后台断流不视为错误；`visibilitychange` 回前台先拉会话快照（含 activeTurn），再重连 SSE。
- 浏览器 cookie 保存认证；清理站点数据后需重新用 bootstrap URL 登录。
- PWA 安装依赖 HTTPS（publicUrl）；推送、应用商店、Keychain 等原生能力不做；需要时按 D49 重新评估 Flutter。

## 10. 前端设计（Bot 中心）

### 10.0 Grok Bot 借鉴与取舍

| 借鉴 | 在本项目的落地 |
|---|---|
| Bot 是持久实体，不是任务临时工 | Bots 主导航；Bot Home、状态、工作台、Inbox、例行任务 |
| 多 Bot 共用工作区 | Spaces 资源集合；文件/产物/记忆/看板，不是共享上下文 |
| routine 到点唤醒 | Bot Routines；sleeping / running / paused 状态 |
| 用户可见输出必须显式提交 | `deliveryStatus`；W4 接 org.reply 与送达确认/重驱 |
| 审批分级 | Inbox 审批卡；shadow / enforce 标识 |

不照搬：云端虚拟电脑/视觉操作、数千步超长 Turn、Bot 自由群聊、把所有细节塞进入口 Bot 上下文。

### 10.1 信息架构

```text
Global rail
├─ Bots
│  ├─ main Bot
│  │  └─ sub Bot
│  └─ + 创建（W4）
├─ Spaces（W4）
├─ Work
│  ├─ Inbox（W2a）
│  ├─ Board（W4）
│  ├─ Activity / Trace（W4）
│  └─ Artifacts（W4）
└─ Settings / Devices（W5）
```

```text
Bot workspace
├─ Header      # avatar · name · role/purpose · status · model · trust
├─ Tabs        # Chat · Work · Inbox · Artifacts · Routines
└─ Context     # status · current Turn/WorkItem（W4） · budget · recent artifacts · unread
```

- 路由：`/bots`、`/bots/:botId/chat`、`/inbox`、`/board`、`/spaces/:id`、`/activity/:correlationId`、`/artifacts`、`/settings`。
- **W1**：Bots + Chat（默认 main Bot）；Inbox / Board / Spaces / Activity 先不展示，避免空壳。
- **W2a**：多 Bot 列表/切换、Bot Home、用户 Inbox。
- **W4**：Board、Spaces、Activity/Trace、Artifacts、Routines、Approvals、Bot 创建/配置。
- 用户只与 main Bot 对话；sub Bot 在主 Bot 下缩进展示，默认只 inspect，不直接开聊天。
- 不提供 Bot 群聊/自由对话；Bot 间消息只出现在 Activity/Trace 与 Bot Inbox。

### 10.2 Bot 列表与状态

- 主列表按 main Bot 分组，sub 缩进；当前入口 Bot 可置顶。
- Bot 卡片：头像、名字/别名、role、purpose、kind、status、runtime、unread、当前 Turn/Session（W4 起可为 WorkItem）、budget、last active。
- `status`：active / paused / retired；`runtime`：sleeping / running / waiting_input / error。
  - sleeping：空闲休眠，发消息唤醒；paused：调度冻结，Inbox 继续收但只入队；running：当前 WorkItem；waiting_input：等用户补充。
- 操作：打开 Chat、Bot Home、Pause/Resume、Settings（W4）。创建 main/sub 走向导（W4，策略校验 + 用户确认）。
- 空状态：只有默认 Bot 时显示“Bot 已就绪”，不伪造多个 Bot。

### 10.3 Bot Chat 与送达

- 每个 Bot 只有一条持续对话线程；Composer 的目标是当前 Bot；不提供 @all / 群聊；sub Bot 不在聊天列表。
- 消息显示：用户消息、Bot 的可见回复（`deliveryStatus`）、thinking/工具进度、工具卡、产物、WorkItem 链接、Trace 链接。
- `deliveryStatus` 取值：streaming / provisional / pending / delivered / retrying / failed。
  - W1 只有 streaming / provisional：turn.end 视为 provisional delivered；UI 明确显示“直接流式，未走 org.reply”。
  - W4 接 org.reply：pending 表示等待送达，retrying 显示重驱次数，failed 提供重试/上报。
- 没有可见回复时显示“Bot 正在处理 / 暂无交付”，不把内部 thinking 当作用户回复。
- 跨 Bot 消息不进入聊天流；显示“该任务涉及 N 个 Bot”，链接到 Activity/Trace。
- Bot 睡眠/暂停时仍可发消息：sleeping 唤醒；paused 排队并显示队列状态。

### 10.4 Inbox

- 用户 Inbox（W2a）：Bot 回复、需要补充的问题、通知、失败送达；审批在 W4 加入；按 Bot/类型筛选，未读计数。
- 点击条目打开对应 Bot Chat/Trace/Approval；审批卡显示来源 Bot、thread、风险等级。
- Bot Inbox（W4）：ASSIGN / RESULT / REQUEST / RESPONSE 等结构化消息线程，只读卡片，不做聊天气泡。
- 消息卡显示 from/to、type、hop、TTL、payload 摘要、artifact 引用；跨 Bot 请求不能伪装成用户指令。

### 10.5 Work Board

- WorkItem 看板（W4）：proposed / assigned / accepted / in_progress / waiting_input / blocked / done / verified / rejected / failed / cancelled。
- 过滤：Bot、Space、correlation、状态、截止时间；卡片显示 assignee Bot、父/子、预算、阻塞原因。
- 详情抽屉：brief、acceptance、constraints、预算/usage、artifact、timeline、关联 Turn/Session。
- 写操作类必须 verified 才能关闭；rejected 只允许一次；父取消级联子项。
- 看板通过 `/api/events` 的 work.changed 增量更新。

### 10.6 Spaces

- Spaces 是资源集合，不是聊天室：成员 owner/member/reader，资源含 files/artifacts/memory/board。
- 空间详情 tabs：Overview / Files / Artifacts / Board / Memory / Activity。
- 文件写入持锁并带版本；冲突显式报错；删除成员不删除已发布内容。
- 用户可创建空间/管理成员（W4）；Bot 的 spaces 来自 bot.yaml，不能自行扩权。

### 10.7 Activity / Trace

- 一条用户目标的全链路：Session/Turn → WorkItem 树 → Run → 结构化消息。
- 消息以卡片显示类型（ASSIGN/RESULT/REQUEST/NOTIFY…）、from/to、hop、TTL、摘要、artifact；不渲染成自由聊天。
- 展示每跳耗时、预算、失败/重试、审批；支持按 correlation/thread/Bot 过滤。
- 这是排查“为什么没回复/为什么被拒/预算花在哪”的主入口。

### 10.8 Bot Home / Artifacts / Routines / Budget / Approvals

- Bot Home（W2a）：profile、status、对话状态、当前 Turn、unread；W4 再加 WorkItem、最近产物、routines、预算、config 快照。
- Artifacts（W4）：按 Bot/Space/Task 列表，版本、provenance、预览/下载；markdown/code 优先。
- Routines（W4）：下次运行、暂停/恢复、最近 JobRun；routine 只在 Bot 自己的调度域。
- Budget（W4）：per-Bot tokens/tool calls/wall clock/concurrency；全局 Governor 上限；接近/超限提示。
- Approvals（W4）：Inbox 审批卡；来源 Bot/thread、风险、diff/摘要；shadow 只记录，enforce 阻断；决议进审计。
- Bot 配置（W4）：role/model/tools/skills/budget/spaces/trust/autonomy；只读快照 W2a；编辑需历史与回滚；只能收紧。

### 10.9 流式与性能

- SSE delta 30–60ms 合并后更新 store；Bot/Inbox/Board 事件只刷新列表，不重渲染聊天。
- 助手文本拆成「已完成块 + 未完成尾行」；块用 markdown 并 memo，尾行按纯文本，结束后整体重渲染一次。
- 发送时立即插入本地 user message（`sending`）；网络错误/5xx 用同一个 `clientTurnId` 重试；`TURN_INTERRUPTED` 或 retryable 的 `TURN_FAILED` 才换新 id。
- Turn 状态机：`sending → running → done | interrupted | failed | aborted`；cancel 请求期间 `stopping`，失败回 `running`；断线保持 `running` 并标 `reconnecting`，恢复后用 snapshot 校准。
- 刷新/重连：先比对 `epoch`；相同按 `activeTurn + lastSeq` 接上，不同则清空本地状态按快照重建。
- 多标签页：W1 focus 重拉对话快照；W2a 用 `/api/events` 同步 Bot/Inbox/Board。
- 自动跟随底部；上滚暂停并显示「回到底部」；长对话 W2a 虚拟列表 + 分页加载历史。

### 10.10 交互与可访问性

- `Enter` 发送、`Shift+Enter` 换行、`Esc` 停止/关闭；IME 组合输入不误发。
- `/` 行首命令面板；`Ctrl/Cmd+K` 全局命令；`Ctrl/Cmd+1..9` 切换 main Bot（W2a）。
- 滚轮、拖选、复制遵循浏览器默认；不劫持鼠标。
- 主题跟随系统；`prefers-reduced-motion` 关闭动画；`aria-live` 只在 Turn/送达状态变化时播报。
- 手机：底部导航 Bots / Inbox / Work / Settings；Bot 列表 → Chat；Board 只读；输入区适配软键盘与安全区。
- 空状态区分“没有 Bot”“Bot 休眠”“Bot 在等输入”“连接断开”，不要用同一个空白页。


## 11. 安全

- **认证**：W1 只认 HttpOnly + SameSite=Strict cookie；token 不落 localStorage、不进 URL（bootstrap 除外，且一次性）。桌面由主进程注入。
- **DNS rebinding**：校验 Host header；只监听 loopback；非 loopback 必须 HTTPS。
- **CSRF**：SameSite=Strict + Origin 校验；状态变更只接受 JSON POST。
- **XSS**：markdown 禁用原始 HTML（不加 `rehype-raw`）；`urlTransform` 只允许 http(s)/mailto，禁 `javascript:`/`data:`；图片默认不加载（CSP img-src self data:）；工具输出按纯文本/代码渲染并剥离 ANSI。
- **数据流**：首次使用/设置页明确说明 prompt、工具参数与结果会发给配置的模型供应商；本机 host 只保证执行在本机，不保证模型本地。日志仍脱敏。
- **Secrets**：`/api/meta` 只返回模型名；日志不记录 token、完整 prompt、文件内容，只记长度/哈希/耗时；访问日志对 bootstrap query 脱敏。
- **输入限制**：请求体 1MB、单条输入 32k 字符、SSE 订阅者上限、认证失败限流。
- **路径**：首版不提供文件读写 API；bot id / turn id 只接受生成格式。
- **Electron**：`contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`；host UI 不注入 preload 桥；cookie 走 Electron session；`setWindowOpenHandler` 把外链交给系统浏览器，`will-navigate` 拦截非 host 导航。
- **远程**：非 loopback 必须 HTTPS；不做默认的 `--insecure` 开关。

## 12. 里程碑

| 阶段 | 内容 | 验收 |
|---|---|---|
| W0 | 本文、D47–D52、P0/P1、R1–R12、S1–S13、B1–B8 修订 | 架构、协议、里程碑确认；不写实现代码 |
| W1 | Bot 中心 Web MVP：默认 main Bot、Bots 导航 + Bot Chat（单持续对话线程）；host cookie 认证、未认证引导/logout、设置页（模型/workspace）、流式、工具卡片/预览、停止、进行中刷新、持久化（conversation.json + log.jsonl）、滚动摘要压缩、clientTurnId、乐观发送/失败重发、状态机、usage、数据流说明、FakeProvider E2E | 打开默认 Bot 可聊天，无会话列表；每 Bot 一条 conversation；流式中刷新能看到部分输出；重启后历史在且 interrupted 正确；网络失败用同 id 重试不重复执行；interrupted 后用新 id 重试成功；无 cookie 有引导页且 logout 可用；401/409/429 正确；XSS 样例按文本显示；TurnFooter 用量只算一次；日志落盘可回放 |
| W2a | Bot 列表与 Web UX：多 Bot 列表/状态/切换、Bot Home（profile/status/对话状态/当前 Turn）、用户 Inbox（回复/问题/失败）；命令面板、diff、工具抽屉/按需全文、usage/错误重试、预算、虚拟列表、断线重连、多标签页同步、日志检索/导出 | 可从 Bots 切换 main Bot；sleeping/running/paused 状态正确；Inbox 能看回复/问题/失败；工具全文按需加载；超预算提示；日志检索/导出可用 |
| W2b | 手机 Web：响应式/PWA、publicUrl/HTTPS、service worker 缓存策略、iOS SSE 回退 | 手机经 publicUrl/HTTPS 可聊天、刷新恢复；旧 iOS 有降级 |
| W3a | Desktop core：`apps/desktop` 桌面壳内嵌 host + 同一份 Web UI（D65）；Linux/WSL 先行，Windows 用同一份代码编译（bash 默认关闭）；esbuild 构建产物、窗口、单实例 | Linux/WSL 启动即见与 Web 相同的界面且能完成 Turn；Windows 编译产物能启动（bash 关闭时工具降级） |
| W3b | Desktop distribution：macOS notarization、Windows 签名、macOS/Windows CI runner、electron-builder + updater feed、崩溃上报（opt-in） | 签名/公证安装包可运行；测试更新 feed 可升级；崩溃报告可控 |
| W4 | 组织视图：Board（WorkItem）、Spaces、Activity/Trace、Artifacts、Routines、Approvals、Budget、Bot 创建/配置；审批弹层、diff 预览、远程访问硬化 | 能从 Board/Trace 追一条任务；Spaces 资源与成员正确；审批/预算/配置可用且受策略约束；手机经 HTTPS 可用 |
| W5（可选） | 原生/远程：Windows 原生 host、原生手机 App（Flutter 首选）、pairing/设备管理 | 单独评审；不阻塞 Web/桌面 |

> 依赖：W2a 需要 harness BotRegistry；W4 需要 WorkItem / Mailbox / SharedSpace / Approval Store；W1 只使用默认 main Bot profile（bot:main）。
>
> W3b 前置：Apple Developer ID + notarization 凭证、Windows 代码签名证书、macOS/Windows CI runner 与 secrets、updater feed URL + 签名密钥；崩溃上报默认 opt-in 或仅本地。

## 13. 测试

- 单元（Node/Vitest）：协议校验、SSE 解析、事件 reducer、store、cookie 认证、Host header、clientTurnId 去重/网络重试同 id/interrupted 换 id、turn seq 去重、usage 单次计数、epoch 重置、全局 429、预算、ApiError/apiVersion/schemaVersion、snapshot/restore、host.lock stale/重建 index/并发 usage。
- Bot/组织单元：BotSummary/status 推导、bot_id 隔离、delivery 状态机、Inbox item、WorkItem 状态机、Space 权限、Trace 分组、Approval 决议。
- 多标签页：两个浏览器上下文共享 cookie，一侧刷新后另一侧 focus 或收到 host 级事件后同步对话状态。
- 组件（Testing Library）：BotList、BotHome、BotChat、DeliveryBadge、Inbox、Board、Space、Trace、Approval、ToolCard（预览/按需全文）、Composer、Palette、Host 连接页、AuthRequired、状态机。
- Web E2E（Playwright）：bootstrap 登录 → 默认 Bot Chat → 发消息 → 流式 → 工具 → 流式中刷新/重连 → 停止 → 双击去重 → 网络失败同 id 重试 → 重启恢复 → 压缩摘要 → workspace 切换 → log.jsonl 断言 → logout → 无 cookie 引导页。
- Bot/组织 E2E（W2a/W4）：切换 main Bot；Bot 状态 sleeping/running/paused；Inbox 回复/问题/失败；Board 状态流转；Space 成员/资源；Trace 关联；Approval 决议。
- Desktop（Playwright Electron）：Windows 客户端连 WSL host；macOS 内嵌 host；窗口/托盘/单实例；W3b 签名/公证安装包冒烟、测试 updater feed、崩溃上报 opt-in；host UI 无 token bridge；外链走系统浏览器。
- 手机浏览器：经 publicUrl/HTTPS 的 Playwright 移动视口 + 真机浏览器冒烟；底部 Bots/Inbox/Work 导航；PWA 安装与离线壳；service worker 更新；iOS 16.4+ fetch SSE 与旧版回退。
- 安全：401/403/409、Host header、Origin、cookie 属性、XSS（含 `javascript:` 链接/图片）、超大请求。
- 全部 CI 用 FakeProvider，不调用真实模型。

## 14. 风险与对策

| 风险 | 对策 |
|---|---|
| Windows 内嵌 host 缺 POSIX shell | 桌面壳统一内嵌 host（D65，部分修正 D50）；Windows 上 bash 默认关闭，`HL_DESKTOP_BASH=1` 可显式打开（需 PATH 有 bash）；完整工具能力仍建议 host 跑 WSL2 |
| 桌面签名/公证/更新链路缺失 | W3b 明确 macOS notarization、Windows 签名、CI runner、updater feed、崩溃上报；先确认 Apple/Windows 证书与 CI secrets，再做测试 feed |
| token 被 XSS 读取 | W1 用 HttpOnly cookie；markdown 禁原始 HTML/危险 URL；CSP；桌面 preload |
| 本地服务被 DNS rebinding | Host header 白名单 + loopback + Origin；远程必须 HTTPS |
| Turn 进行中断线/刷新 | activeTurn + lastSeq + 环形缓冲；关键事件增量落盘 |
| 双击/重试重复执行 | clientTurnId 幂等；同 Bot 单 active turn |
| Electron 打包不能跑 TS | 桌面主进程与 host 用 esbuild 打成 `apps/desktop/dist/main.mjs`；CI 打包冒烟 |
| 存储竞争/崩溃丢历史 | host.lock（PID/心跳/stale）；turn 开始先落 user message；重启标 interrupted；index 可扫描重建 |
| 慢 SSE 客户端拖垮 host | 有界队列；溢出断开重连；订阅者上限 |
| 手机 Web 原生能力受限 | 接受过渡；推送/上架/鸿蒙需求出现时上 Flutter（D49） |
| PWA 缓存旧 UI / iOS SSE 兼容 | service worker 只缓存版本化 shell；API/auth network-only；iOS 16.4+ fetch SSE，旧版回退 EventSource/轮询 |
| 与 TUI 行为漂移/历史不共享 | 共享 RunEvent 语义；TUI 尚无持久化，Web 历史独立，跨端续聊单独立项 |
| 流式渲染卡顿 | delta 合并、块级 memo、虚拟列表 |
| 对话文件泄密 | 0700/0600、不存 key、日志脱敏、导出显式 || W2a/W4 依赖 BotRegistry / Store | W1 只做默认 main Bot；W2a 前完成 BotRegistry 读取；W4 前完成 WorkItem/Mailbox/SharedSpace/Approval |
| 可见回复未真正送达 | W1 明确 provisional；W4 接 org.reply + 送达确认/重驱，UI 不把内部文本当最终回复 |
| Bot 间消息变成自由群聊 | 不做群聊；只做结构化线程/Activity，消息类型受 edge 矩阵约束 |
| sub Bot 被直接当聊天对象 | 用户只与 main Bot 对话；sub 默认只 inspect；如需直接对话单独立项 |
| Inbox/Board 数据量过大 | 服务端分页/过滤；默认只看未读、当前 WorkItem 和最近活动 |

## 15. 已定与下一步

已定（D48–D52）：TypeScript + React + Vite + Tailwind；Electron 桌面；Web 是同一 SPA/PWA；手机先用响应式 Web，原生 App 暂缓；Windows v1 只做客户端（D50）；W1 用 HttpOnly cookie（D51）；**UI 以 Bot 为中心**（D52）。Node + HTTP/SSE 服务端。

下一步（W1）按顺序：

1. `@hl/agent-core`：`snapshotMessages()` / `restoreMessages()`；system prompt 支持 surface；必要时让 `run` 接受 turn/run id。
2. `@hl/host`：`hl-web` 启动、cookie 认证、默认 main Bot profile、每 Bot 单 conversation（含滚动摘要）、log.jsonl、activeTurn/环形缓冲、增量持久化、host.lock、clientTurnId、设置（模型/workspace）。
3. `@hl/client` + `apps/web`：Bots 导航 + Bot Chat（默认 Bot）、流式、工具卡、持续对话线程、设置入口（左下角）、进行中刷新恢复。
4. Playwright + FakeProvider 跑通 W1 验收，再接真实 DeepSeek 手工冒烟。

W1 不做：多 Bot 列表/Inbox/Board/Spaces/Activity、Bot 创建与配置、pairing/设备管理、Electron 壳、Windows 原生 host、原生手机、命令面板、diff、审批、组织视图。

> 本版决策：D50（Windows 桌面 v1 只做客户端）、D51（W1 cookie 认证）、D52（UI 以 Bot 为中心）。

## 16. 开放问题与文档待办

- `docs/MODULES.md` 已补 `@hl/host` / `@hl/client` 与 `apps/*`。
- `docs/INTERFACES.md` 已补 §16.2 Web Surface（认证、SSE、错误码、版本）。
- D48 正文仍写手机 Capacitor；建议标记 superseded 或直接改正文，避免与 D49/D50/D51/D52 冲突。
- 默认 Bot 的身份来源：W1 用配置/默认值，还是先写 `~/.hl/bots/main/bot.yaml`？W2a 迁 BotRegistry 时不能丢历史对话。
- 可见回复的 org.reply 与 delivery 何时接入？W4 之前 provisional 的 UI 文案要让用户知道不是最终送达。
- sub Bot 是否允许用户直接聊天？当前按 BOTS 口径只与 main 对话，sub 只 inspect；需要产品确认。
- W2a 的 BotRegistry、W4 的 WorkItem/Mailbox/SharedSpace/Approval 都是后端前置；UI 不能先用假数据堆出来。
- TUI 尚无持久化，Web 历史独立（conversation.json + log.jsonl）；需要确认“终端聊到一半，网页接着聊”是否要支持，若要则让 TUI 复用同一存储模型。
- `@hl/client` 从 `@hl/host/protocol` 取类型：必须保证 protocol 入口零 Node 依赖；Radix 内联样式与严格 CSP 的 nonce/unsafe-inline 选择仍属 P2。

## 17. W1 实现状态（2026-11-26）

> 本轮已完成「无会话」改造（§0.4 C1–C5）：每 Bot 单持续对话 + 滚动摘要 + `log.jsonl` + 设置页（模型/workspace）。

已落地：

| 层 | 位置 | 说明 |
|---|---|---|
| Core | `packages/agent-core/src/runtime/index.ts` | `snapshotMessages()` / `restoreMessages()`（恢复保留 system prompt）、`setModel()`、`setContextSummary()` |
| Harness | `packages/harness/src/app/index.ts` | `surface: "cli" \| "web"`；Web 使用中性 system prompt |
| Web | `packages/host` | `hl-web`、cookie 认证、Host/Origin 校验、默认 main Bot、单 conversation（summary/messages/turns/clientTurns）、滚动摘要压缩（`compact.ts`）、`log.jsonl` 追加日志、tool 输出落盘、clientTurnId 幂等、SSE 环缓冲、epoch、host.lock、全局设置（模型池/默认模型）+ Bot 专属设置（name/workspace/model，`settings.ts`）、旧 sessions 布局迁移 |
| Client | `packages/client` | fetch-SSE、conversation API、Grok 风格 UI：Bots 导航（支持收缩/展开，右键 Bot 卡片打开 Bot 配置）、左下角全局设置弹窗（模型池管理/基本信息/logout）、Bot 配置弹窗（名字/目录/模型）、流式 markdown（含代码高亮）、工具卡、乐观发送/重试、停止、回到底部、复制、未认证引导 |
| App | `apps/web` | Vite + React + Tailwind；Grok 风格样式系统（渐变背景/orb/composer/status pill）；`/auth` 与 `/api` 代理；生产构建到 `dist` |
| 测试 | `tests/e2e/web.test.ts` | 认证/一次性 code/HttpOnly、持续对话流式 turn、幂等、tool 输出、流式中 activeTurn、重启 interrupted 与新 id 重试、log.jsonl 断言、压缩摘要（`record.summary`）、workspace 切换与重启持久化、SSE 404、关闭时 aborted 落盘 |
| UI 冒烟 | `scripts/ui-smoke.mjs` | Playwright + FakeProvider：流式渲染、XSS 样例、手机视口无横向溢出、未认证页文案 |

W1 验收对应：

- 浏览器完成真实 Turn：Playwright UI 冒烟（FakeProvider）通过。
- 流式中刷新看到部分输出：`GET /api/bots/:id/conversation` 返回 `activeTurn`（含 text/thinking/tool 状态与预览）。
- 重启后历史在、interrupted 标记正确：启动时把 running 标为 interrupted，保留部分输出，需换新 clientTurnId。
- 双击不重复跑 / 网络失败同 id 重试：服务端幂等；客户端 pending 期间禁用发送。
- 上下文自动压缩：超过预算时最早整轮被摘要进 `record.summary`，最近原文保留；完整历史都在 `log.jsonl`。
- 每个 Bot 可管理目录：设置页可改 workspace（绝对路径、必须已存在、运行中禁止切换），多个 Bot 可指向同一目录。
- 交流日志完整落盘：每次 Turn 写 `turn.start` / `turn.end`（完整回复、thinking、工具引用）到 `log.jsonl`。
- 无 cookie 引导页与 logout：`/auth-required` UI + `/api/auth/logout`。
- usage 只算一次：以 `turn.end.usage` 与快照 `turn.usage` 为准。

尚未实现（按计划排期）：

- W1 之外：多 Bot 列表/切换、Inbox、Board、Spaces、Activity、Artifacts、Approvals、Routines。
- pairing/设备管理（W5）；PWA/service worker（W2b）；桌面打包/签名/更新（W3b）。
- 全局预算（W2a）；虚拟列表、日志检索/导出 UI 与命令面板（W2a）。

### 17.1 桌面壳（W3a 第一步，2026-11-30）

一套代码、一份界面：Electron 主进程内嵌 host，窗口加载 host 托管的 `apps/web/dist`，Web 与桌面内容完全一致（D65）。

| 文件 | 作用 |
|---|---|
| `apps/desktop/src/main.ts` | 单实例、加载配置、`startWebServer()`、Electron session 完成 bootstrap、窗口/导航守卫、退出时关闭 host |
| `apps/desktop/scripts/build.mjs` | esbuild 打 `src/main.ts` → `dist/main.mjs`（bundle host/harness/ai，`electron` 保持 external） |
| `apps/desktop/scripts/dev.mjs` | 起 Vite（5173）→ 构建 → 起 Electron；退出时一起收掉 |
| `scripts/desktop-smoke.mjs` | 无头/有头冒烟：CDP 检查窗口加载、输入框渲染、`/api/bots` 认证态，并截图到 `/tmp/hl-desktop-smoke.png` |

运行：

```bash
pnpm web:build      # 先有界面产物（desktop:start 会自己构建主进程）
pnpm desktop        # 内嵌开发：Vite 热更新 + 壳内起 host
pnpm desktop:start  # 生产式：内嵌模式加载 dist 界面
pnpm desktop:smoke  # 冒烟：内嵌 + 客户端两种模式（需要图形环境）
```

两种模式：

| 模式 | 触发 | host | 界面 |
|---|---|---|---|
| embedded（内嵌） | Linux/macOS 默认；`HL_DESKTOP_MODE=embedded`；`pnpm desktop` | 壳内主进程 `startWebServer()` | 壳托管的 `apps/web/dist`（或 Vite） |
| client（客户端） | Windows 默认；`HL_DESKTOP_MODE=client`；有 `HL_DESKTOP_HOST_URL` / 已保存地址 | 不启动，连 WSL2/远程 host | 远端 host 托管的同一份 UI |

Windows 壳 + WSL2 host：

```bash
# WSL 里：启动 host，记下输出的 bootstrap 链接
cd ~/hl-agents && pnpm web
```

```powershell
# Windows 里：装依赖并启动壳（默认客户端模式）
cd D:\code\hl-agents
pnpm install
pnpm web:build
pnpm desktop:start
```

首次启动会显示壳内「连接到 Host」页，粘贴 WSL 输出的 `bootstrap:` 整行（含 token）；成功后地址保存到用户数据目录，下次直接进主界面。会话失效时重新复制新链接即可。

环境变量：

| 变量 | 默认 | 说明 |
|---|---|---|
| `HL_DESKTOP_MODE` | 按平台/地址推断 | `embedded` 或 `client`，显式覆盖模式 |
| `HL_DESKTOP_HOST_URL` | 空 | 客户端模式的 host 地址（如 `http://127.0.0.1:8787`） |
| `HL_DESKTOP_BOOTSTRAP` | 空 | 客户端模式首次连接用的 bootstrap 链接（脚本化/免连接页） |
| `HL_DESKTOP_PORT` | `8787` | 内嵌 host 端口；占用时退回随机端口 |
| `HL_DESKTOP_UI_URL` | 空 | 指向 Vite（内嵌开发），`pnpm desktop` 自动设置 |
| `HL_DESKTOP_CONFIG` | 空 | 显式配置文件，同 `hl-web --config` |
| `HL_DESKTOP_CWD` | `~/.hl/workspace` | 配置/工作区解析基准；默认用专用目录，避免从安装目录启动时把 workspace 指到程序目录或 `$HOME` |
| `HL_DESKTOP_DATA_DIR` | `~/.hl/web` | 会话数据目录（便携/冒烟隔离用） |
| `HL_DESKTOP_BASH` | 空 | Windows 内嵌模式下设为 `1` 才启用 bash 工具 |

已知边界：

- Electron 二进制走 `.npmrc` 的 `electron_mirror`（国内网络 GitHub 直连会超时）；pnpm 需要在 `pnpm-workspace.yaml` 的 `onlyBuiltDependencies` 放行 `electron` / `esbuild`。
- Linux 下以 root 运行需 `--no-sandbox`（`desktop` / `desktop:smoke` 已自动追加）。
- WSLg 提供显示；无 `DISPLAY`/`WAYLAND_DISPLAY` 时 `desktop:smoke` 跳过。
- Windows 直接用同一份代码编译（`electron-builder --win` 在 Windows 环境跑）；host 与 Web 端口/认证逻辑不变，仅 bash 能力降级。

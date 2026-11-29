# 接口契约

> 伪代码用 TS 风格描述形状，不绑定实现语言。约定优先于实现。

## 0. 通用约定

- 异步接口均接受 AbortSignal。
- 错误不穿越模块边界，统一 Result：{ ok: true, value } | { ok: false, error: { code, message, retryable } }。
- 时间一律 UTC 时间戳 + tz 字段；标识用 ULID。
- 所有副作用调用必须携带幂等键。

### 0.1 契约归属

| 契约 | 所属包 |
|---|---|
| Provider / ProviderPlugin / Message / ToolSchema / Usage | @hl/ai |
| Tool / ToolRegistry / AgentRuntime / RunEvent / ApprovalPort / ContextSource / EventSink | @hl/agent-core |
| BotRegistry / MessageRouter / SharedSpaceStore / ScheduleService / TaskBoard / Mailbox / ArtifactStore / MemoryStore / McpManager | @hl/harness |
| UiPort / TerminalOptions / Screen / Conversation | @hl/tui |

跨包只能引用公开导出，不得走相对路径直连内部文件。

## 1. Provider

~~~ts
interface Provider {
  id: string
  capabilities: { streaming: boolean; toolUse: boolean; vision: boolean; reasoning: boolean; maxContext: number }
  complete(req: CompletionRequest, signal?: AbortSignal): AsyncIterable<ProviderEvent>
}

interface CompletionRequest {
  system: string
  messages: Message[]
  tools: ToolSchema[]
  toolChoice?: "auto" | "required" | "none"
  temperature?: number
  maxTokens: number
  reasoning?: { enabled: boolean; effort?: "low" | "medium" | "high" }
  stop?: string[]
}

type ProviderEvent =
  | { type: "text"; delta: string }
  | { type: "thinking"; delta: string }
  | { type: "tool_call"; id: string; name: string; args: unknown }
  | { type: "usage"; inputTokens: number; outputTokens: number; cacheRead?: number }
  | { type: "done"; stopReason: "end" | "tool_use" | "length" | "refusal" | "error" }
~~~

适配器职责：消息与 schema 转换、流式增量归一化、错误映射、用量统计。
**不负责**：重试、预算、上下文裁剪（都在 Runtime）。

### 1.1 ProviderPlugin 与注册表

~~~ts
interface ProviderPlugin {
  id: string
  configSchema: ZodType
  create(cfg: unknown, deps: ProviderDeps): Provider
}

interface ProviderRegistry {
  register(plugin: ProviderPlugin): void
  create(id: string, cfg: unknown): Provider
  list(): { id: string; capabilities: ProviderCapabilities }[]
}
~~~

v1 只支持编译期注册；配置里的 kind 必须命中已注册插件，未知 kind 启动即失败。

## 2. 消息与内容块

~~~ts
type Message =
  | { role: "user"; content: ContentBlock[] }
  | { role: "assistant"; content: ContentBlock[] }
  | { role: "tool"; toolCallId: string; content: ContentBlock[] }

type ContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; mime: string; data: base64 }
  | { type: "artifact"; ref: string; summary: string }   // 大对象只放引用
  | { type: "tool_use"; id: string; name: string; args: unknown }
  | { type: "tool_result"; toolCallId: string; ok: boolean; content: string;
      meta?: object; trust: "system" | "user" | "external" }
~~~

## 3. Tool

~~~ts
interface Tool {
  name: string                    // 内部规范名：read / mcp.gcal.create_event / org.delegate
  description: string
  inputSchema: JSONSchema
  risk: "read" | "write" | "destructive"
  idempotent: boolean
  timeoutMs?: number
  outputLimitBytes?: number
  execute(input, ctx: ToolContext): Promise<ToolResult>
}

interface ToolContext {
  turnId, runId, workItemId?        // M0 的 CLI 生成 cli-<ulid>，不需要真实 Turn
  workspace: string
  secrets: SecretResolver          // 执行时按需取，不驻留
  signal: AbortSignal
  log: Logger
  dryRun: boolean
  budget: BudgetView
}

interface ToolResult {
  ok: boolean
  content: string                  // 进上下文的文本，已裁剪
  meta?: object                    // 不进上下文，只落日志
  truncated?: boolean
  error?: { code: string; message: string; retryable: boolean }
}
~~~

ToolResult.error.code 取值：INVALID_ARGS / NOT_FOUND / PATH_OUTSIDE_WORKSPACE / AMBIGUOUS_MATCH / TOO_LARGE / TIMEOUT / EXIT_NONZERO / PERMISSION。bash 的 meta 里带 exitCode。

## 4. Tool Registry

~~~ts
interface ToolRegistry {
  register(tool: Tool, source: "builtin" | "mcp" | "skill"): void
  unregister(name: string): void
  get(name: string): Tool | undefined
  visible(ctx: AgentView): ToolSchema[]     // 按角色白名单 + 预算筛选
  search(query: string, limit: number): ToolSchema[]
}
~~~

- 命名规则：内置四件套用短名（read / write / edit / bash）；领域工具用点号（time.now / calendar.write）；MCP 用 mcp.{server}.{tool}；组织工具用 org.*。
- 冲突：内置优先，MCP server 之间按注册顺序，冲突时要求显式改名。
- 只有一套名字：内部名即唯一标识；MCP 工具加 mcp.{server}. 前缀。
- 角色视角：visible 先按角色 allow/deny 过滤，再按预算决定是否全量注入或走检索。

## 5. MCP Manager

~~~ts
interface McpManager {
  addServer(cfg: McpServerConfig): Promise<void>
  removeServer(name: string): Promise<void>
  listServers(): McpServerStatus[]      // connected | degraded | down + 工具数 + 最近错误
  refresh(name?: string): Promise<void>
  invoke(server: string, tool: string, args: unknown, ctx: ToolContext): Promise<ToolResult>
}
~~~

- Transport：stdio 与 streamable HTTP。
- 配置：command/args/env 或 url/headers、超时、工具白名单/黑名单、结果最大字节。
- 懒连接：首次调用或首次列工具时启动；工具列表缓存，daemon 定时刷新（默认 10 分钟）。
- 单次调用超时 30s，超时标记 degraded，但不断开整个 server。
- 结果超限先截断并标注 truncated，由模型决定是否再取。

## 6. Agent（单体运行时）

~~~ts
interface AgentRuntime {
  run(input: RunInput, signal: AbortSignal): AsyncIterable<RunEvent>
}

interface RunInput {
  botId: string
  role: AgentRole
  brief: Brief                  // 有 WorkItem 时来自委派；主 Bot 来自用户目标
  contextRefs: ArtifactRef[]
  tools: ToolSchema[]
  budget: Budget
  mode: "interactive" | "unattended"
}

type RunEvent =
  | { type: "step.start"; step: number }
  | { type: "text"; delta: string }
  | { type: "tool.call"; name: string; argsHash: string }
  | { type: "tool.result"; name: string; ok: boolean; bytes: number }
  | { type: "approval.request"; callId: string; risk: RiskSummary }
  | { type: "run.end"; status: RunStatus; usage: Usage }
~~~

### 6.1 BotRegistry（常驻实例）

~~~ts
interface BotCreateRequest {
  name: string; alias?: string; purpose?: string; roleId: string
  kind: "main" | "sub"; parentId?: string; peers?: string[]
  spaces?: string[]
  budget?: Budget
}

type Caller =
  | { kind: "user" }
  | { kind: "bot"; botId: string; botKind: "main" | "sub" }

interface BotRegistry {
  defineRole(role: AgentRole): Promise<void>
  create(input: BotCreateRequest, caller: Caller): Promise<Bot>   // 写 bot.yaml + workspace + 注册
  get(id: string): Promise<Bot>
  list(filter?: { kind?: "main" | "sub"; status?: BotStatus }): Promise<Bot[]>
  reload(): Promise<void>                        // 扫描 ~/.hl/bots/*/bot.yaml
  pause(id: string): Promise<void>
  resume(id: string): Promise<void>
  retire(id: string): Promise<void>              // 保留 bot.yaml、工作台与记忆
}
~~~

create 只负责落地；是否允许创建由 Policy 判定：调用者必须 can_create_bots，目标是调用者的 sub，且工具 / 预算 / 信任不越级。caller 由路由器 / Policy 注入，不能来自模型参数；created_by 只是审计字段，不参与授权。

### 6.2 Workspace

~~~ts
interface Workspace {
  root: string
  read(path: string, opts: { as: AgentId }): Promise<Uint8Array>
  write(path: string, bytes: Uint8Array,
        opts: { as: AgentId; mode: "exclusive" | "append" }): Promise<void>
  lock(path: string, holder: AgentId, ttlMs: number): Promise<LockHandle>
  unlock(handle: LockHandle): Promise<void>
  conflicts(since: Date): Promise<ConflictRecord[]>
}
~~~

### 6.3 用户可见输出

Run 的最终回复必须通过 org.reply 提交并记录 ack。超过 5 分钟未确认，触发一次隐藏重驱；连续 3 次仍未确认，标记 max_redrives 并向用户显式报错。普通文本只用于过程展示，不视为送达。

### 6.4 ConfigResolver

~~~ts
interface ConfigResolver {
  resolve(roleId: string, instanceId?: string):
    Promise<{ config: ResolvedAgentConfig; hash: string }>
  update(scope: { kind: "defaults" | "role" | "instance"; id?: string },
         patch: DeepPartial<AgentConfig>, actor: Actor, reason: string): Promise<ConfigVersion>
  history(roleId: string): Promise<ConfigVersion[]>
  rollback(versionId: string, actor: Actor): Promise<void>
  validate(candidate: AgentConfig, parent?: AgentConfig): ValidationResult
}
~~~

validate 必须保证：结果工具集是父级授权的子集，模型档位不超过角色上限。

### 6.5 SkillRegistry

> 状态：已实现（2026-11-29）。实现见 `packages/harness/src/skills/index.ts`：`menu()` 按 Bot 的 `enabledSkills` 过滤，`load()` 返回正文并附来源标注；安装、更新与回滚在 `packages/host/src/skills.ts`。详见 [SKILLS.md](SKILLS.md)。

~~~ts
interface SkillRegistry {
  list(filter?: { role?: string }): Promise<SkillMeta[]>
  menu(roleId: string): Promise<SkillMeta[]>          // 常驻上下文：name + when_to_use
  load(name: string, ctx: ToolContext): Promise<SkillBody>
  search(query: string, limit: number): Promise<SkillMeta[]>
}
~~~

技能正文不常驻上下文；菜单项每条控制在 20 字以内，技能超过 50 个时只注入检索入口。

## 7. Task Board

~~~ts
interface WorkItemInput {
  turnId: string
  botId: string
  roleId?: string
  title: string
  brief: Brief
}

interface TaskBoard {
  create(items: WorkItemInput[]): Promise<WorkItem[]>
  assign(itemId: string, botId: string, brief: Brief): Promise<void>
  transition(itemId: string, from: WorkItemState, to: WorkItemState, meta?: object): Promise<void>
  claim(botId: string): Promise<WorkItem | null>
  list(filter: { turnId?: string; state?: WorkItemState[]; botId?: string }): Promise<WorkItem[]>
  cancelTree(itemId: string, reason: string): Promise<void>
}
~~~

状态转换必须带 from 做乐观并发控制；非法转换直接报错，不静默修正。

## 8. Mailbox

~~~ts
interface MessageEnvelope {
  threadId: string
  correlationId: string
  fromBot: string            // 由路由器填写，发送方不可伪造
  toBot: string
  replyTo?: string
  type: MessageType
  edge: "parent" | "peer"
  payload: unknown
  artifactRefs?: string[]
  hop: number
  ttl: number
  idempotencyKey: string
}

interface Mailbox {
  send(msg: MessageEnvelope): Promise<string>
  inbox(agentId: string, opts?: { unreadOnly?: boolean; limit?: number }): Promise<Message[]>
  ack(msgId: string): Promise<void>
  wait(agentId: string, filter: MessageFilter, timeoutMs: number): Promise<Message | null>
}
~~~

- 至少一次投递 + idempotency_key 去重。
- Bot 休眠时由 Mailbox 唤醒；wait 超时返回 null，不抛异常。
- 消息入队即持久化，进程重启不丢。
- Mailbox.send 只接受 MessageRouter 注入 fromBot 后的信封，业务代码不直接调用。

### 8.1 MessageRouter

~~~ts
interface MessageRouter {
  route(input: {
    threadId: string; correlationId: string; toBot: string; replyTo?: string
    type: MessageType; edge: "parent" | "peer"; payload: unknown
    artifactRefs?: string[]; ttl: number; idempotencyKey: string
  }, caller: Caller): Promise<{ messageId: string; hop: number }>
}
~~~

- Router 负责 edge / 类型矩阵校验、from_bot 注入、hop 递增；通过后交 Mailbox 投递。
- Mailbox 只负责存储、唤醒、去重与 ack。

## 9. Artifact Store

~~~ts
interface ArtifactStore {
  put(meta: { taskId, name, mime, spaceId?, visibility: "bot" | "space" | "role" | "task" | "org", ownerBot },
      bytes: Uint8Array): Promise<ArtifactRef>
  get(ref: string): Promise<{ meta: ArtifactMeta; bytes: Uint8Array }>
  list(taskId: string): Promise<ArtifactMeta[]>
  gc(now: Date): Promise<{ removed: number; bytes: number }>
}
~~~

## 10. Governor

~~~ts
interface Governor {
  admit(req: { parent?: WorkItem; botId: string; role: AgentRole; budget: Budget }):
    { ok: true; budget: Budget } | { ok: false; reason: string }
  charge(botId: string, usage: Usage): void
  remaining(botId: string): Budget
  health(): { activeRuns: number; queued: number; exhaustedTurns: string[] }
}
~~~

## 11. Scheduler

~~~ts
interface Scheduler {
  once(fireAt: Date, spec: TriggerSpec): Promise<string>
  cron(expr: string, tz: string, spec: TriggerSpec): Promise<string>
  cancel(id: string): Promise<void>
  list(filter?: object): Promise<ScheduledItem[]>
  claimDue(botId: string, now: Date, limit: number): Promise<ScheduledItem[]>
}

interface TriggerSpec {
  botId: string
  prompt: string
  sessionPolicy: "resume" | "new" | "fixed:<id>"
  mode: "unattended"
  notify: Channel[]
  maxSteps?: number
}
~~~

- 持久化在 Store；daemon 用"领取 - 标记 - 执行"避免重复。
- 重启后对过期项只补一次，并标注 late。
- 无人值守 Turn 的授权面来自预先配置的白名单，不继承上一次的临时批准。

### 11.1 ScheduleService（双模式）

~~~ts
interface ScheduleService {
  create(input: ScheduleInput): Promise<Reminder>
  update(id: string, patch: Partial<ScheduleInput>, actor: Actor): Promise<Reminder>
  cancel(id: string, reason: string): Promise<void>
  list(filter?: { mode?: Mode; from?: Date; to?: Date }): Promise<Reminder[]>
  reconcile(now: Date): Promise<ReconcileReport>
  health(): Promise<{ degraded: BindingRef[] }>
}

interface ScheduleInput {
  message: string
  fireAt?: Date
  rrule?: string
  leadTimeMin?: number
  mode: "delegated" | "local" | "hybrid" | "both"
  action: "notify" | "prompt"
  channel?: Channel[]
  attendees?: string[]
  externalSystem?: string
  idempotencyKey: string
}
~~~

### 11.2 ScheduleBackend（外部日历）

~~~ts
interface ScheduleBackend {
  id: string
  capabilities: {
    create: boolean; update: boolean; cancel: boolean; list: boolean
    recurrence: boolean; attendees: boolean; nativeNotify: boolean
  }
  create(input: ScheduleInput): Promise<ExternalRef>
  update(ref: ExternalRef, patch: object): Promise<void>
  cancel(ref: ExternalRef): Promise<void>
  list(range: { from: Date; to: Date }): Promise<ExternalEvent[]>
}
~~~

### 11.3 Notifier

~~~ts
interface Notifier {
  send(msg: { title: string; body: string; dedupeKey: string }, channels: Channel[]):
    Promise<{ ok: boolean; channel: Channel; error?: string }[]>
}
~~~

通知投递不经过模型：action=notify 的提醒由 Notifier 直接发送，零 token。

### 11.4 时间轮与执行器

~~~ts
type JobStatus = "pending" | "claimed" | "running" | "done" | "failed" | "dead" | "cancelled"

interface Job {
  id: string
  kind: "reminder" | "prompt" | "reconcile" | "maintenance"
  fireAt: Date
  timezone?: string
  rrule?: string
  payload?: unknown
  payloadRef?: string
  status: JobStatus
  priority: number
  attempts: number
  maxAttempts: number
  nextAttemptAt?: Date
  timeoutMs: number
  executionMode: "async" | "worker" | "process"
  concurrencyKey?: string
  dedupeKey: string
  idempotent: boolean
  misfirePolicy: "catch_up" | "fire_once" | "skip"
  originRef?: string
  lastRunId?: string
  lastErrorCode?: string
  createdAt: Date
  updatedAt: Date
  cancelledAt?: Date
  cancelReason?: string
}

type JobInput = Omit<Job, "id" | "status" | "attempts" | "lastRunId" | "lastErrorCode"
  | "createdAt" | "updatedAt" | "cancelledAt" | "cancelReason">

interface JobResult {
  ok: boolean
  digest?: string
  errorCode?: string
  artifactRefs?: string[]
}

interface TimerWheel {
  schedule(job: JobInput): Promise<JobId>
  cancel(jobId: string): Promise<void>
  nextFireAt(): Date | null
  size(): { wheel: number; heap: number }
}

interface JobExecutor {
  submit(job: Job, ctx: ExecCtx): Promise<JobRun>
  stats(): { running: number; queued: number; concurrency: number }
}

interface JobStore {
  claimDue(botId: string, now: Date, limit: number): Promise<Job[]>
  markRunning(jobId: string, runId: string): Promise<void>
  finish(runId: string, result: JobResult): Promise<void>
  recoverInterrupted(): Promise<{ retried: number; dead: number }>
}
~~~

轮子是内存索引，JobStore 是事实源；启动时从 Store 重建。

## 12. Memory

> 目标模型见 [LONG_TERM_MEMORY.md](LONG_TERM_MEMORY.md)：`MemoryStore` 保留为检索门面，内部拆成 SessionState / Fact / Episode / History 四类存储。`remember` 改为带证据的 `FactProposal` 审核，`revise` 按同一 key 撤销旧条而不是直接覆盖；完整历史只追加，`MEMORY.md` 降为人类可读投影。

~~~ts
interface MemoryStore {
  remember(entry: NewMemoryEntry): Promise<string>
  recall(query: string, opts: { scopes: Scope[]; kinds?: MemoryKind[]; limit: number }):
    Promise<Scored<MemoryEntry>[]>
  forget(id: string, reason: string): Promise<void>
  revise(id: string, text: string, reason: string): Promise<string>   // 新版本，旧版标记 superseded
  pendingReview(): Promise<MemoryCandidate[]>
}
~~~

当前 Web 管理面（2026-11-27）：

- 存储：`facts.jsonl` / `episodes.jsonl` / `pending.jsonl`，落在 `~/.hl/bots/<id>/memory/structured/`
- `GET /api/bots/:id/memory/facts`：事实列表（含已撤销）+ 待整合数量
- `PATCH /api/bots/:id/memory/facts/:factId`：同键写入新版本，旧条自动撤销
- `DELETE /api/bots/:id/memory/facts/:factId`：遗忘，写 `validTo` 并保留审计
- `GET /api/bots/:id/memory/episodes?limit=50`：情景时间线（最新在前）
- `GET /api/bots/:id/memory`：`MEMORY.md` 提交历史；`/memory/commits/:hash`：单次 diff

专属知识库（独立于 memory，`~/.hl/bots/<id>/knowledge/`）：

- `GET /api/bots/:id/knowledge`：文档树与索引
- `GET /api/bots/:id/knowledge/docs/:id`：单篇文档（id 已编码）
- `POST /api/bots/:id/knowledge/docs`：新建文档
- `PATCH /api/bots/:id/knowledge/docs/:id`：修改正文或元数据，含用户锁定
- `DELETE /api/bots/:id/knowledge/docs/:id`：归档；`POST .../restore`：恢复
- `POST /api/bots/:id/knowledge/search`：按关键词 / 标签 / 类型检索
- `GET /api/bots/:id/knowledge/commits[/:id]`、`/knowledge/diff/:hash`：独立 Git 历史
- `GET /api/bots/:id/knowledge/export?format=md|zip|json&doc=...&scope=bot|all`：单篇、单 Bot、JSON 备份或多 Bot 汇总导出

## 13. Policy & Approval

~~~ts
interface Policy {
  decide(call: ToolCall, ctx: { mode: "interactive" | "unattended"; role: AgentRole }): Decision
}

type Decision =
  | { kind: "allow" }
  | { kind: "deny"; reason: string }
  | { kind: "ask"; risk: RiskSummary; timeoutMs: number; onTimeout: "deny" }
~~~

默认矩阵：

| 风险 | 交互式 | 无人值守 |
|---|---|---|
| read | allow | allow |
| write | ask | 仅白名单 allow，其余 deny |
| destructive | ask | deny |

白名单粒度为"工具 + 参数模式"，不按 server 整体放行。

## 14. Event Log

~~~ts
type Event =
  | { type: "turn.start"; turnId; sessionId; trigger }
  | { type: "plan.created"; turnId; items: { id; role; title }[] }
  | { type: "work.assign"; turnId; itemId; role }
  | { type: "work.state"; turnId; itemId; from; to }
  | { type: "run.start"; turnId; runId; role }
  | { type: "provider.delta"; runId; text }
  | { type: "tool.call"; runId; callId; name; argsHash }
  | { type: "tool.result"; runId; callId; ok; durationMs; bytes; errorCode? }
  | { type: "approval"; runId; callId; decision; who }
  | { type: "message"; correlationId; type; from; to }
  | { type: "notify.sent"; turnId; channel; ok }
  | { type: "run.end"; runId; status; usage }
  | { type: "turn.end"; turnId; stopReason; usage }
~~~

只追加；按天轮转；敏感参数只存哈希。

## 15. Surface

~~~ts
interface Surface {
  id: string
  run(trigger: Trigger): AsyncIterable<OutputEvent>
  cancel(turnId: string): void
}
~~~

Surface 只做 I/O 与确认交互，不含业务逻辑。

## 16. 跨模块端口

core 与 tui 不反向依赖 harness，通过端口倒置：

~~~ts
interface ApprovalPort {
  decide(call: ToolCall, ctx: { mode: "interactive" | "unattended"; roleId: string }): Promise<Decision>
}

interface ContextSource {
  recall(query: string, scopes: string[], limit: number): Promise<Scored<MemoryEntry>[]>
  skills(roleId: string): Promise<SkillMeta[]>
}

interface EventSink {
  emit(event: RunEvent | ProductEvent): void
}

interface ToolRegistrar {
  register(tool: Tool, source: "builtin" | "mcp" | "skill"): void
}

interface UiPort {
  show(event: ProductEvent): void
  requestApproval(req: ApprovalRequest): Promise<boolean>
  onInput(): AsyncIterable<string>
  onCancel(turnId: string): void
}
~~~

ApprovalPort 由 harness 的 Policy 实现；EventSink 由 EventLog 与 TUI 共同实现。

### 16.1 TUI 终端入口

harness 只通过 `startTerminal` 启动界面，不直接操作终端的行缓冲：

~~~ts
interface TerminalOptions {
  run(input: string, signal: AbortSignal): AsyncIterable<RunEvent>
  reset(): void
  info: TerminalInfo
}

interface TerminalInfo {
  model: string
  workspace: string
  bashEnabled: boolean
  tools: { name: string; risk: string; description?: string }[]
  configPath?: string | null
}
~~~

- 界面运行在 alternate screen：`Screen` 持有会话行缓冲、视口 offset、状态行与查看层，按行差分重绘；输出不再写终端原生 scrollback。
- `InputBox` 只解析按键与编辑文本；渲染时通过 `ComposerFrame`（整块输入区 + 光标行列）交给 `Screen`，提交时把冻结的输入区追加进会话缓冲。输入以 `/` 开头时，按传入的 commands 渲染命令面板（↑↓ 选择、Tab 补全、Enter 运行、Esc 关闭）。
- 主界面滚轮、PgUp/PgDn、Shift+↑↓、Ctrl+Home/End、点击命中与 resize 均由 `Screen` 处理。鼠标上报默认开启以支持滚轮，原生拖选走 Shift+拖选；需要完全释放鼠标时用 `/mouse off`。
- 非 TTY（管道输入）不启动 `Screen`，由 harness 一次性输出。

### 16.2 Web Surface

`@hl/host` 只通过 `startWebServer` 启动 host；客户端只依赖 `@hl/host/protocol` 的纯类型。

~~~ts
interface WebServerOptions {
  config: AppConfig
  provider: Provider
  allowBash?: boolean
  dataDir?: string      // 默认 ~/.hl/web
  port?: number         // 默认 8787
  host?: string         // 默认 127.0.0.1
  publicUrl?: string    // 手机/远程可达地址
  staticDir?: string
  logger?: Logger
}

type ServerEvent =
  | { type: "session"; session: SessionMeta; activeTurn: TurnView | null; lastSeq: number; epoch: string }
  | { type: "turn.start"; turnId: string; clientTurnId: string; userContent: string; ts: number; seq: number }
  | { type: "run"; turnId: string; event: RunEvent; seq: number }
  | { type: "turn.end"; turnId: string; status: TurnStatus; usage?: Usage; errorCode?: string; seq: number }
~~~

- **认证**：`GET /auth?token=<一次性 code>` 设置 HttpOnly + SameSite=Strict cookie（非 loopback 加 Secure）；写请求校验 Origin；Host 白名单防 DNS rebinding。
- **会话**：Session 带 `botId`；每 Session 一个 runtime；同一 Bot 同时只允许一个 Turn（409 `TURN_BUSY`）；`clientTurnId` 幂等，interrupted/aborted/retryable error 需换新 id。
- **SSE**：每会话 `seq` 递增；`session` 快照带 `epoch / activeTurn / lastSeq`；断线按 `GET /api/sessions/:id` + `?after=seq` 重连。
- **错误**：统一 `{ error: { code, message, retryable? } }`；`/api/meta` 返回 `apiVersion`；会话文件带 `schemaVersion`。
- **静态资源**：`/auth` 与 `/api` 在 SPA 回退之前；其余路径回退 `index.html`；CSP `default-src 'self'`。
- **持久化**：`~/.hl/web`（0700/0600），tool 输出按 `bot/session/call` 单独存放；`host.lock` 限制单 host。

## 17. SharedSpace

~~~ts
interface SharedSpaceStore {
  create(input: { name: string; ownerBot: string }, actor: string): Promise<SharedSpace>
  addMember(spaceId: string, botId: string, role: "owner" | "member" | "reader", actor: string): Promise<void>
  removeMember(spaceId: string, botId: string, actor: string): Promise<void>
  publish(spaceId: string,
          resource: { kind: "file" | "artifact" | "memory" | "board"; ref: string },
          actor: string): Promise<void>
  list(spaceId: string, actor: string): Promise<SharedResource[]>
}
~~~

共享空间是成员共同引用的资源集合，不是共享上下文；Bot 仍各自装配自己的上下文。读写按 actor 校验：reader 只能 list，member 可 publish，owner 可管理成员。

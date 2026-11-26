# 工程蓝图

> 语言无关的实现蓝图：分层、目录、依赖规则、端到端走查、测试策略、构建顺序。
> 选型确定后按此落地，**换语言只换实现，不换契约**。契约见 [INTERFACES.md](INTERFACES.md)。

## 1. 分层与依赖方向

| 层 | 职责 | 允许依赖 |
|---|---|---|
| contracts | 类型、接口、错误码、常量 | 无 |
| state | 持久化、事件日志、审计、配置存储 | contracts |
| integrations | Provider 适配、MCP、内置工具、通知通道 | contracts, state |
| capabilities | 工具注册表、技能注册表、记忆、调度、策略 | contracts, state, integrations |
| core | 单实例运行时、上下文装配 | contracts, capabilities |
| org | 角色注册、任务板、邮箱、产物、治理、配置解析 | contracts, core |
| surfaces | CLI / REPL / daemon / webhook | contracts, org |
| app | 装配根：配置加载、依赖注入、生命周期 | 全部 |

依赖只能自上而下。**禁止反向依赖，禁止环。**

## 2. 目录

~~~text
src/
  contracts/          # 纯类型与接口，无逻辑、无 IO
  state/
    store/            # SQLite 实体读写
    eventlog/         # JSONL 追加、轮转、回放
    audit/            # 副作用审计
    config/           # 配置读写、版本、回滚
  integrations/
    providers/        # 每家模型一个适配器
    mcp/              # stdio / HTTP 客户端与工具桥接
    tools/            # 内置工具：time / fs / http / notify
    notify/           # 桌面、终端、IM webhook
  capabilities/
    tool-registry/
    skill-registry/
    memory/
    scheduler/
    policy/
  core/
    runtime/          # Step 循环
    context/          # 上下文装配与裁剪
  org/
    registry/         # 角色与常驻实例
    board/            # WorkItem 状态机
    mailbox/          # 消息投递与唤醒
    artifacts/        # 产物存储
    governor/         # 深度/扇出/预算/超时
    config/           # 分层配置解析
  surfaces/
    cli/
    repl/
    daemon/
    webhook/
  app/                # 组合根，唯一允许 new 具体实现的地方
tests/
  contract/           # 同一接口的多实现一致性
  replay/             # EventLog 回放
  e2e/                # 跨层场景
  fixtures/           # 录制数据、假 MCP server
~~~

## 3. 模块清单

| 目录 | 关键接口 | 说明 |
|---|---|---|
| contracts | 全部接口 | 任何实现都不得在契约之外暴露类型 |
| state/eventlog | EventLog.append / replay | 事实源；Store 是投影 |
| state/config | ConfigResolver | 四层合并、版本、回滚 |
| integrations/providers | Provider / ProviderRegistry | 插件注册、协议转换；不做重试与预算 |
| integrations/mcp | McpManager | 懒连接、缓存、超时、结果裁剪 |
| capabilities/tool-registry | ToolRegistry | 命名空间、可见性、检索 |
| capabilities/skill-registry | SkillRegistry | 菜单常驻、正文按需 |
| capabilities/scheduler | Scheduler / TimerWheel | 时间轮 + 远期堆、持久化 Job、领取-恢复 |
| capabilities/executor | JobExecutor | 有界并发、超时、重试、JobRun |
| capabilities/policy | Policy | 风险矩阵、审批、三态分类器 |
| core/runtime | AgentRuntime | 单实例 Step 循环 |
| core/context | Assembler | 预算、裁剪顺序、前缀稳定 |
| org/board | TaskBoard | 状态机、乐观并发 |
| org/mailbox | Mailbox | 至少一次 + 幂等 |
| org/governor | Governor | 上限强制、预算分摊 |
| surfaces/* | Surface | 只做 IO 与确认交互 |
| surfaces/mcp | McpServerSurface | 工具导出、stdio/HTTP、协议生命周期 |
| app | 无（组装） | 装配依赖，不含业务逻辑 |

## 4. 依赖图

~~~text
surfaces ──► org ──► core ──► capabilities ──► integrations ──► state ──► contracts
   │          │        │           │                │              │
   └──────────┴────────┴───────────┴────────────────┴──────────────┘
                        全部单向依赖 contracts
~~~

跨层例外只有一个：app 可以依赖全部层做装配。

## 5. 端到端走查

场景：**"把明天 10 点的会挪到 11 点，并通知参会人。"**

| 步 | 执行者 | 动作 | 落盘 |
|---|---|---|---|
| 1 | Surface → Gateway | CLI 输入归一化为 Trigger，建 Turn | turn.start |
| 2 | 主代理 Run | 装配组织规则 + 目标 + 轻量工具；模型产出计划 | plan.created |
| 3 | Task Board | 建 W1（改期，scheduler）、W2（通知，messenger），W2 依赖 W1 | work.assign |
| 4 | scheduler Run | 调 mcp.gcal.list_events（read，自动放行），定位会议 | tool.call / result |
| 5 | scheduler Run | 提议 calendar.update（write）→ Policy 判定 ask | approval |
| 6 | Surface | 弹确认，展示参数与触发来源；用户同意 | approval 决议 |
| 7 | scheduler Run | 执行改期，产出 event-diff.md | artifact + work.state=done |
| 8 | 主代理 | 对照验收标准（时间正确、无冲突）→ verified | work.state=verified |
| 9 | 主代理 | 派发 W2；messenger 起草消息，发送同样走审批 | message / approval |
| 10 | 主代理 | org.reply 汇总："已改到 11:00，已通知 5 人" | turn.end |

异常分支：

- 第 6 步用户拒绝 → W1 标记 blocked，主代理向用户说明，不自动重试。
- 第 7 步工具超时 → 幂等重试一次；仍失败则 RESULT=partial，主代理接管或上报。
- 进程在审批中退出 → 审批过期按拒绝处理；W1 保持 waiting_input，重启后可继续或取消。

## 6. 测试策略

| 层 | 测什么 | 怎么测 |
|---|---|---|
| contracts | 多实现一致性 | 每个 Provider / Tool / Surface 跑同一套 conformance suite |
| provider | 流式与工具调用归一化 | 固定 fixture 录制回放，断言事件序列 |
| mcp | 超时、断连、超大结果 | 假 server（stdio fixture）注入异常 |
| runtime | Step 循环与终止条件 | FakeProvider 按脚本返回 tool calls |
| org | 委派、验收、治理 | 断言委派树、预算耗尽、深度/扇出拒绝、越权拒绝 |
| scheduler | 到点与重启补偿 | FakeClock；模拟进程重启与 DST |
| 回放 | 同一 Turn 可复现 | 从 EventLog 重放，结果与原始一致 |
| e2e | 跨层可用 | P0 一条 CLI 冒烟；P1 一条跨角色场景 |
| 非功能 | 故障与资源 | 故障注入：超时、500、审批过期、磁盘满 |

## 7. 构建顺序

~~~text
M0: contracts/tool → tools(time, reminder) → surfaces/mcp → app/mcp-serve
P0: contracts → state/eventlog → providers/openai-compat + deepseek → tool-registry → runtime → cli → app
P1: org/{registry,board,mailbox,artifacts,governor,config} → skill-registry
P2: state/store(全量) → scheduler → notify → daemon
P3: mcp → policy → 真实服务接入
P4: memory → 检索与审核队列
P5: 技能编写/沉淀 → 链式触发 → 指标
~~~

每一步都以"接口先冻结、实现后补"推进；契约变更需要同步更新 INTERFACES 与契约测试。
完整的纵切与验收标准见 [MVP.md](MVP.md)。

## 8. 架构红线

1. 不跨层 import；core 不得引用 org 或 surfaces。
2. core 不读环境变量与配置文件，全部由 app 注入。
3. 工具不直接访问数据库，只通过 state 接口。
4. Surface 不含业务逻辑，不做重试与预算。
5. 任何副作用必须经过 Policy；任何外部内容不得改变本 Turn 的目标与授权面。
6. 大对象只走 artifact，不进消息与上下文。

## 9. 扩展点

| 要加什么 | 改哪里 | 是否动核心 |
|---|---|---|
| 新模型供应商 | integrations/providers + 注册 | 否 |
| 新内置工具 | integrations/tools + 注册 | 否 |
| 新外部系统 | 配一个 MCP server | 否 |
| 新角色 | 配置文件 roles.<id> | 否 |
| 新技能 | skills/<name>/SKILL.md | 否 |
| 新入口（语音、Web） | 实现 Surface | 否 |
| 新审批规则 | Policy 配置 | 否 |

## 10. TypeScript 落地

### 10.1 工具链

| 项 | 选择 | 理由 |
|---|---|---|
| 运行时 | Node 22 LTS+，ESM | daemon 常驻、原生 fetch、AbortSignal |
| 语言 | TypeScript strict | 额外开启 noUncheckedIndexedAccess、exactOptionalPropertyTypes |
| 包管理 | pnpm | 锁文件入库，依赖可控 |
| 测试 | vitest | 与 TS 同构，快照与 mock 够用 |
| 构建 | tsup（esbuild） | 输出 ESM + d.ts；开发期 tsx 直跑 |
| 边界校验 | zod | 配置、MCP 结果、模型 tool args；并导出 JSON Schema |
| SQLite | better-sqlite3 | 同步 API 简单可靠，开 WAL；必要时可迁 node:sqlite |
| 模型 SDK | openai | OpenAI 兼容基座，DeepSeek 直接复用；非标准字段由适配器透传 |
| 日志 | pino | JSONL，字段直接对齐 EventLog |

单体包，暂不做 monorepo；若未来拆包，contracts 先独立。

### 10.2 包与入口

~~~json
{
  "name": "hl-agents",
  "type": "module",
  "bin": { "hl": "./dist/surfaces/cli/index.js" },
  "engines": { "node": ">=22" }
}
~~~

### 10.3 目录（TS 版）

~~~text
src/
  contracts/          index.ts + provider.ts / tool.ts / agent.ts / org.ts / event.ts
  state/              store/ eventlog/ audit/ config/
  integrations/       providers/ mcp/ tools/ notify/
  capabilities/       tool-registry/ skill-registry/ memory/ scheduler/ executor/ policy/
  core/               runtime/ context/
  org/                registry/ board/ mailbox/ artifacts/ governor/ config/
  surfaces/           cli/ repl/ daemon/ webhook/ mcp/
  app/                main.ts（唯一组合根）
~~~

每个目录一个 index.ts 作为公开出口；子文件不跨目录直接引用。

### 10.4 用工具强制依赖规则

dependency-cruiser 规则，CI 违规即失败：

- contracts 不得依赖 src 内其他目录
- core 不得依赖 org、surfaces、app
- capabilities 不得依赖 core、org、surfaces
- integrations 不得依赖 core、org、capabilities
- surfaces 只能依赖 contracts、org、app
- 只有 app 可以依赖全部

### 10.5 类型与运行时边界

- 跨信任边界的数据（配置文件、MCP 返回、模型 tool args、HTTP 响应）必须先过 zod；禁止 as 断言。
- 内部模块之间只信类型，不重复校验。
- 对外只导出 contracts 中的接口，实现类型不出目录。

### 10.6 P0 的 TS 落地顺序

~~~text
package.json / tsconfig / eslint / depcruise
→ contracts（zod schema + 类型）
→ state/eventlog
→ integrations/providers/openai-compat + deepseek（D24）
→ capabilities/tool-registry + 4 个内置工具
→ core/runtime + core/context
→ surfaces/cli
→ app/main.ts
~~~

首个真实 provider 已定为 DeepSeek（D24）；契约测试仍用 FakeProvider，不依赖网络。

# 角色配置

> 每个 Bot 独立配置技能、工具、模型。本文给出文件格式、默认值、合并规则与修改方式。
> 模型与供应商见 [PROVIDERS.md](PROVIDERS.md)，实体定义见 [DOMAIN.md](DOMAIN.md)，组织规则见 [ORGANIZATION.md](ORGANIZATION.md) 2.2。

## 1. 文件位置

| 层 | 路径 | 说明 |
|---|---|---|
| 内置预设 | 随程序发布 | 不可直接编辑，升级时更新 |
| 用户默认 | ~/.hl/config.yaml 的 defaults | 所有角色的兜底 |
| 角色覆盖 | 同文件 roles.<id> | 按角色定制 |
| Bot 覆盖 | 同文件 bots.<id> / CLI | 按 Bot 定制，只能收紧 |

工作区可按需增加 .hl/config.yaml，优先级高于用户全局配置。

## 2. 完整示例

~~~yaml
# ~/.hl/config.yaml

providers:
  deepseek:
    kind: deepseek
    base_url: https://api.deepseek.com
    api_key_env: DEEPSEEK_API_KEY
    models: [deepseek-v4-pro, deepseek-v4-flash]
    tiers:
      strong: { model: deepseek-v4-pro, reasoning_effort: high }
      mid:    { model: deepseek-v4-flash, reasoning_effort: medium }
      cheap:  { model: deepseek-v4-flash, reasoning_effort: off }

scheduling:                       # 详见 SCHEDULING.md
  default_mode: local
  meeting_mode: delegated
  important_mode: hybrid
  lead_time_min: 10
  fallback_to_local: true
  reconcile_interval_min: 15

scheduler:                        # 详见 TIMER.md
  tick_ms: 1000
  wheel_slots: 3600
  max_concurrency: 4
  queue_limit: 1000
  job_timeout_ms: 30000
  max_attempts: 3
  worker_pool_size: 2
  catch_up_on_wake: true

mcp:
  servers:
    filesystem:
      transport: stdio
      command: npx
      args: ["-y", "@modelcontextprotocol/server-filesystem", "/path"]
      timeout_ms: 30000

defaults:
  model:
    provider: deepseek
    tier: mid
    temperature: 0.2
    max_tokens: 8192
  tools:
    allow: ["time.now", "fs.read", "http.fetch"]
    deny: []
    visibility: auto
  skills:
    allow: []
    auto_load: true
  budget: { tokens: 40000, tool_calls: 20, wall_clock_s: 600 }

roles:
  principal:
    extends: default
    model: { provider: deepseek, tier: strong, reasoning_effort: high }
    tools:
      allow: ["org.*", "task.*", "memory.*", "time.now", "notify.send"]
    skills: { allow: [daily-plan, weekly-review] }
    can_delegate: true
    max_depth: 2
    autonomy: write_confirm

  researcher:
    extends: default
    model: { tier: mid, temperature: 0.1 }
    tools:
      allow: ["web.*", "http.fetch", "fs.read"]
      deny: ["fs.write"]
    skills: { allow: [deep-research, source-check] }
    autonomy: read_free

  scheduler:
    extends: default
    model: { tier: mid }
    tools:
      allow: ["task.*", "reminder.*", "calendar.read", "notify.send"]
      deny: ["calendar.write"]
    skills: { allow: [daily-plan, weekly-review, timezone-check] }
    autonomy: write_confirm

  ephemeral:
    extends: default
    model: { tier: cheap }
    budget: { tokens: 15000, tool_calls: 8, wall_clock_s: 180 }

bots:                             # roles 是模板，bots 是实例
  chief:
    role: principal
    kind: main
    peers: [work]
    spaces: [home, work]
    model: { tier: strong }         # Bot 覆盖：不得高于角色上限
  work:
    role: principal
    kind: main
    peers: [chief]
    spaces: [work]
  life:
    role: scheduler
    kind: sub
    parent: chief
    spaces: [home]
    tools: { allow: ["task.*", "reminder.*"] }   # 必须是角色的子集
    budget: { tokens_per_day: 200000, max_concurrent_jobs: 2 }

spaces:                           # 共享空间：显式资源，不是共享上下文
  home:
    owner: chief
    members: [life]
  work:
    owner: work
    members: [chief]
~~~

## 3. 合并规则

合并顺序：**内置预设 → 用户默认 → 角色 → Bot**。

以 researcher 角色为例：

| 字段 | 用户默认 | 角色覆盖 | 结果 |
|---|---|---|---|
| model.provider | deepseek | 未写 | deepseek（继承） |
| model.tier | mid | mid | mid |
| model.name | 由 tier 解析 | 未写 | deepseek-v4-flash |
| model.reasoning_effort | 由 tier 解析为 medium | 未写 | medium |
| model.temperature | 0.2 | 0.1 | 0.1 |
| model.max_tokens | 8192 | 未写 | 8192（继承） |
| tools.allow | 3 项 | 3 项 | 替换为角色的 3 项 |
| tools.deny | 空 | fs.write | 叠加，fs.write 优先 |
| budget.tokens | 40000 | 未写 | 40000 |

Bot 覆盖只能收紧：

| 字段 | 角色 | Bot 覆盖 | 结果 |
|---|---|---|---|
| model.tier | strong | mid | mid（允许降档） |
| model.tier | mid | strong | 拒绝：不能超过角色上限 |
| tools.allow | 5 项 | 2 项 | 取交集，只能减少 |
| skills.allow | 3 项 | 4 项 | 拒绝写入：超出角色授权 |
| budget.tokens | 40000 | 20000 | 20000（取小） |

规则：

1. model 逐字段继承；只写 tier 时，由 provider 的 tiers 映射解析出 name 与默认 reasoning_effort。
2. tools.allow 子级替换；tools.deny 叠加且优先。
3. skills 子级替换。
4. budget 取各层最小值，只能收紧。
5. **Bot 覆盖不得放宽角色授权**：工具与技能必须是被角色的子集，模型档位不得高于角色上限，违规直接拒绝写入。
6. 每个 Run 的快照同时记录 bot_id 与 config_hash。

## 4. 修改方式

~~~bash
hl bot show chief                         # 查看合并后的最终配置
hl bot set chief model.tier=mid           # 改单个字段
hl bot diff chief                         # 与角色层对比
hl bot history chief                      # 变更记录
hl bot rollback chief 3                   # 回滚到版本 3
~~~

Bot 自己也能提，但只能提：

~~~json
{
  "tool": "config.propose",
  "patch": { "skills": { "allow": ["deep-research", "source-check", "pdf-extract"] } },
  "reason": "本任务需要解析 PDF，当前技能集缺少 pdf-extract"
}
~~~

提案进入审批；批准后写入 Bot 或角色配置并记录理由。**Bot 不能给自己加工具、不能跨角色修改、不能提升模型档位上限。**

## 5. 生效与回滚

- 配置在 Run 开始时解析并固化快照（config_hash 写入 Run 记录）。
- 修改只影响下一次 Run，进行中的 Run 不变。
- 每次修改生成版本，包含 diff、修改者、理由、时间，可回滚。
- 校验失败（越权、未知工具、模型不在目录内、tier 未映射）直接拒绝写入，不静默降级。

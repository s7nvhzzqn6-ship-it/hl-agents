# 角色配置

> 每个 Bot 独立配置技能、工具、模型。本文给出文件格式、默认值、合并规则与修改方式。
> 模型与供应商见 [PROVIDERS.md](PROVIDERS.md)，实体定义见 [DOMAIN.md](DOMAIN.md)，组织规则见 [ORGANIZATION.md](ORGANIZATION.md) 2.2。

## 0. 最小 MVP 配置

M0 只解析这一段；roles / bots / spaces / scheduling 都是后续能力。

~~~yaml
# ~/.hl/config.yaml 或 <project>/.hl/config.yaml
provider:
  kind: deepseek
  base_url: https://api.deepseek.com
  model: deepseek-v4-flash
  api_key: sk-...                  # 或 api_key_env: DEEPSEEK_API_KEY
workspace: .
max_steps: 16
~~~

- 项目配置优先于用户配置；key 优先读环境变量。写进配置时 chmod 0600，且不要放在 workspace 内。
- 全局运行把配置放 ~/.hl/config.yaml，不要写 workspace；不写时作用域就是当前目录。
- workspace 相对当前工作目录（cwd）；项目配置不会改变 cwd。要固定项目根，用绝对路径或从根启动。
- 启动校验：workspace 不能是 /、$HOME；workspace 内的 .hl/config.yaml 若含 api_key 则拒绝启动。
- 工具 deny-list：.hl/config.yaml / .env / ~/.ssh；配置中的 api_key 必须位于 workspace 之外。
- 完整多供应商配置用 `providers:`；M0 接受单 `provider:` 简写。
- M0 不做角色可见性，read / write / edit / bash 四个工具全部可用。
- 不要把带 key 的配置提交到仓库；.gitignore 已忽略 .hl/config.yaml。

## 1. 文件位置

| 层 | 路径 | 说明 |
|---|---|---|
| 内置预设 | 随程序发布 | 不可直接编辑，升级时更新 |
| 用户默认 | ~/.hl/config.yaml 的 defaults | 所有角色的兜底 |
| 角色模板 | ~/.hl/roles/<id>.yaml 或全局 roles.<id> | 按角色定制 |
| Bot 配置 | ~/.hl/bots/<id>/bot.yaml | 每个 Bot 自己的配置，只能收紧 |
| 项目覆盖 | <project>/.hl/config.yaml | 覆盖全局默认 |

Bot 配置是 canonical：运行时以 bot.yaml 为准，合并后写入 config_hash。

优先级：**bot.yaml > ~/.hl/roles/<id>.yaml > 全局 roles.<id> > defaults**。

## 2. 完整示例

~~~yaml
# ~/.hl/config.yaml

providers:
  deepseek:
    kind: deepseek
    base_url: https://api.deepseek.com
    api_key_env: DEEPSEEK_API_KEY   # 推荐；也可直接写 api_key
    # api_key: sk-...               # 本地方便用，注意不要提交
    models: [deepseek-v4-pro, deepseek-v4-flash]
    tiers:
      strong: { model: deepseek-v4-pro, reasoning_effort: high }
      mid:    { model: deepseek-v4-flash, reasoning_effort: medium }
      cheap:  { model: deepseek-v4-flash, reasoning_effort: off }

workspace: .                      # 工具只能在这个目录内读写
max_steps: 16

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
    allow: ["time.now", "read", "http.fetch"]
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
    can_create_bots: true
    max_children: 5
    max_depth: 2
    autonomy: write_confirm

  researcher:
    extends: default
    model: { tier: mid, temperature: 0.1 }
    tools:
      allow: ["web.*", "http.fetch", "read"]
      deny: ["write"]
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

spaces:                           # 共享空间：显式资源，不是共享上下文
  home:
    owner: chief
    members: [life]
  work:
    owner: work
    members: [chief]
~~~

### 2.1 每个 Bot 的配置文件

每个 Bot 在 ~/.hl/bots/<id>/bot.yaml 有独立配置；目录由 BotRegistry 创建，主 Bot 通过 org.bot.create 生成。created_by 由 BotRegistry 覆写，文件值不可信；sub 的 role / autonomy 不得高于创建者。

~~~yaml
# ~/.hl/bots/chief/bot.yaml
id: chief
name: 主助手
purpose: 统筹个人事务
kind: main
role: principal
peers: [work]
spaces: [home, work]
model: { tier: strong }
created_by: user
~~~

~~~yaml
# ~/.hl/bots/life/bot.yaml
id: life
name: 生活助手
purpose: 日程与家庭事务
kind: sub
role: scheduler
parent: chief
spaces: [home]
tools: { allow: ["task.*", "reminder.*"] }   # 必须是角色的子集
budget: { tokens_per_day: 200000, max_concurrent_jobs: 2 }
created_by: chief
~~~

目录布局：

~~~text
~/.hl/
├── config.yaml                 # providers、defaults、spaces
├── roles/<id>.yaml             # 角色模板（可选，也可写在 config.yaml）
└── bots/<id>/
    ├── bot.yaml                # 该 Bot 的配置
    └── workspace/              # 私有工作台
~~~

### 2.2 实现现状（Web host）

当前 Web host 的实际存储与上面的目标形态并行，尚未合并：

~~~text
~/.hl/bots/<id>/
├── bot.json          # 身份定义（id/name/alias/kind/roleId/purpose/group/status）
├── SOUL.md           # 人格（注入 system prompt）
├── memory/           # Git Memory 仓库（MEMORY.md + 历史 commit）
└── knowledge/        # 独立知识库 Git 仓库（与 memory 无关，按主题分类）

~/.hl/skills/         # 全局技能库（与单个 Bot 无关）
├── manifest.json     # 来源、版本与快照清单
├── installed/<name>/ # 从 GitHub / Git / 压缩包安装的技能
├── local/            # 手工放入的只读技能
└── .snapshots/       # 更新前快照

~/.hl/web/mcp.json          # 页面管理的 MCP server（可写）
~/.hl/web/mcp.d/*.json      # 目录化 MCP 配置（只读，丢文件即生效）
~/.hl/web/mcp-catalog.json  # 自定义预设（按 id 覆盖内置，可选）

~/.hl/web/bots/<id>/settings.json   # 运行配置
{
  "name": "...", "workspace": "...", "model": "...",
  "maxSteps": 16,          // 每轮步数（1–50）
  "maxToolCalls": 32,      // 每轮工具调用上限（0–200）
  "contextChars": 200000,  // 自动摘要阈值（字符，32000–2000000）
  "reasoningEffort": "auto", // auto/off/low/medium/high；auto 使用模型默认
  "enabledTools": ["read", "write", "edit", "bash", "bot_delegate"], // 省略=全部启用
  "enabledSkills": ["diagnose"],  // 省略=只启用已安装技能；空数组=全部关闭
  "enabledMcpServers": ["echo"],  // 省略=全部启用；空数组=全部关闭
  "enabledMcpTools": ["mcp.echo.echo"] // 省略=所选 server 全部工具
}
~~~

enabledTools 在创建 runtime 时过滤注册的工具；修改后重建 runtime，对新 Turn 生效。`reasoningEffort` 为 `auto` 时不下发思考参数；`off` 关闭思考；`low` / `medium` / `high` 提高推理预算。`group` 存在 `bot.json`，用于 Web 侧栏分组展示，最长 40 字符；空表示未分组。

`enabledSkills` 控制该 Bot 可见的技能菜单与 `skill_load` 范围：省略时只默认启用 `~/.hl/skills/installed/` 里的受管技能；本地扫描目录（含 `~/.codebuddy/skills/`）的技能默认关闭，需在 Bot 配置 → Skills 手动开启。技能正文不常驻上下文，由 `skill_load` 按需读取。安装、更新、回滚与安全边界见 [SKILLS.md](SKILLS.md)。

MCP 有两层开关：全局设置 → MCP 管理 server（页面配置 `~/.hl/web/mcp.json`，目录化配置 `~/.hl/web/mcp.d/*.json`，以及 `config.yaml` 的 `mcp.servers`；优先级依次升高，同名页面覆盖下层），启用后即时连接并重建 runtime，无需重启 host；Bot 配置 → MCP 用 `enabledMcpServers` / `enabledMcpTools` 选择 server 与工具，关闭的不会注入 runtime。直接改 `config.yaml` 或往 `mcp.d/` 丢文件都会热生效；预设可写在 `~/.hl/web/mcp-catalog.json`，新增 MCP server 不需要改代码。详见 [MCP.md](MCP.md) §2.1 / §2.3。

## 3. 合并规则

合并顺序：**内置预设 → 用户默认 → 角色模板 → Bot 的 bot.yaml**。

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
| tools.deny | 空 | write | 叠加，write 优先 |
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
6. 每个 Run 的快照同时记录 bot_id、config_path 与 config_hash。
7. **bot.yaml 不得设置 can_create_bots / max_children**：这两项只能来自角色或用户授权，出现即拒绝加载；role 与 autonomy 也不得高于创建者，sub 不得使用 principal。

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

提案进入审批；批准后写入 bot.yaml 或角色配置并记录理由。**Bot 不能给自己加工具、不能跨角色修改、不能提升模型档位上限。**

主 Bot 通过 org.bot.create 创建子 Bot 时，BotRegistry 会生成新的 bot.yaml、workspace 与调度命名空间；创建失败必须回滚目录与注册记录。

## 5. 生效与回滚

- 配置在 Run 开始时解析并固化快照（config_path 与 config_hash 写入 Run 记录）。
- 修改只影响下一次 Run，进行中的 Run 不变。
- 每次修改生成版本，包含 diff、修改者、理由、时间，可回滚。
- 校验失败（越权、未知工具、模型不在目录内、tier 未映射）直接拒绝写入，不静默降级。

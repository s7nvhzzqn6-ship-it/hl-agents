# Bot 专属知识库设计

- 文档类型：系统设计 / 待实现
- 日期：2026-11-28
- 状态：已实现（2026-11-28）
- 定位：每个 Bot 独立拥有、Bot 自己可检索和维护、用户可在独立页面按树状目录管理的“踩坑经验库”
- 相关文档：[LONG_TERM_MEMORY.md](LONG_TERM_MEMORY.md)、[MULTI_AGENT.md](MULTI_AGENT.md)、[CONFIG.md](CONFIG.md)、[WEB_UI.md](WEB_UI.md)

## 0. 一句话定义

给每个 Bot 一个独立的 Markdown 知识库，专门保存“以后还会用到的经验”：踩过的坑、验证过的做法、工具参数组合、项目约束、常用命令与判断规则。Bot 在工作中可以自动检索、追加和更新；用户可以从对话顶部的「知识库」入口进入独立页面，像管理文档一样查看、新增、修改、归档和导出。

它是**知识**，不是 **memory**。memory 回答“我和这个 Bot 之间记得什么、发生过什么”；knowledge 回答“这件事该怎么做、坑在哪里、怎么判断”。两者独立存储、独立生命周期、独立入口，不互为子目录。

## 1. 已确认的决策

| 问题 | 决策 |
|---|---|
| 与 memory 的关系 | **完全独立的域**：独立目录、独立 Git 仓库、独立 API 与工具；不合并进 `MEMORY.md` / facts / episodes / 私有笔记，也不从它们派生 |
| Bot 写入权限 | **Bot 自动写入 + 用户可改**；敏感信息拦截；用户可锁定文档防止覆盖 |
| 导出范围 | 单篇 Markdown、当前 Bot 全量 Markdown 包、JSON+Markdown 备份、多 Bot 汇总导出 |
| 目录组织 | **按主题分类**：pitfalls / runbooks / concepts / tools / projects / _archive |

## 2. 目标与非目标

### 2.1 目标

1. 每个 Bot 拥有自己独立的知识库，文件落在自己的目录里，天然隔离。
2. 知识库内容以 Markdown 保存，人可以直接阅读、编辑、版本对比。
3. Bot 能按主题、标签、关键词检索知识，并在回答或执行任务时引用。
4. Bot 能自动把“可复用的经验”写成文档，但不覆盖用户手工修改过的内容。
5. 用户从对话顶部「知识库」入口进入独立页面，可以查看、新增、修改、归档、导出。
6. 支持单篇、单 Bot 全量、JSON+Markdown 备份、多 Bot 汇总四种导出。
7. 所有写操作可审计、可回滚，知识库拥有自己的 Git 仓库，不写入 memory 的 Git 历史。

### 2.2 非目标

1. 不接管四层长期记忆：工作窗口、会话状态、按键事实、情景时间线仍按 `LONG_TERM_MEMORY.md` 运行，二者不共用存储与生命周期。
2. 不替代完整历史底座：`conversation.json` / `log.jsonl` 仍是只追加原文。
3. 不做跨 Bot 自动共享。每个知识库默认只对所属 Bot 和用户开放。
4. 不做全局知识图谱。
5. 不保存密码、密钥、验证码、卡号、证件号等敏感信息。
6. 第一版不做导入；先支持导出，导入待导出格式稳定后再做。

## 3. 与现有能力的关系

| 域 | 存什么 | 回答什么问题 | 与知识库的边界 |
|---|---|---|---|
| memory：`MEMORY.md` | 人和 Bot 可读的长期记忆投影 + 事实标记块 | “我记得关于你/这件事什么？” | 属于 memory，不写入知识库 |
| memory：facts | 按键事实，如用户偏好、项目约定 | “当前状态是什么？” | 结构化、短、可撤销；不是知识文档 |
| memory：episodes | 带时间戳的情景事件 | “发生过什么、什么时候？” | 用于时间推理；知识库不记录流水账 |
| memory：session-state | 当前事务、纠正、下一步 | “现在这件事做到哪了？” | 随会话生命周期变化；知识库跨会话稳定 |
| 私有笔记 notes | Bot 自己的临时私有笔记 | “我先记一下，免得忘” | 无 UI、无目录结构；知识库是正式文档，有索引、标签、版本和 UI |
| `history_search` | 检索已完成 Turn 和历史片段 | “原文里怎么说的？” | 找回原文；知识库检索的是方法论 |
| SOUL.md | 人格与行为约束 | “我是谁、我该怎么表现？” | 告诉 Bot 身份；知识库告诉 Bot 具体做法 |
| knowledge（本设计） | 可复用的经验、方法、坑、判断规则 | “这件事该怎么做、为什么、怎么验证？” | 独立域，不与 memory 混用 |

判断一句话：**memory 是“记得什么”，knowledge 是“会什么”。前者可以来自一次经历，后者必须能脱离原经历继续复用。**

## 4. 存储位置与目录结构

### 4.1 根目录

知识库是 Bot 目录下的**独立根**，并与 memory 分开初始化 Git 仓库：

```text
~/.hl/bots/<bot-id>/knowledge/          # 独立知识库，独立 Git 仓库
~/.hl/bots/<bot-id>/memory/             # 现有 memory 仓库，互不包含
```

选择独立目录而不是放进 `memory/knowledge/` 的原因：

- 概念上 knowledge 与 memory 是两个域，不能靠目录层级混在一起；
- 知识库有自己的保留策略、检索方式、导出格式和生命周期；
- 独立 Git 历史避免知识文档更新污染 `MEMORY.md` 的提交记录；
- 仍放在 Bot 自己的目录下，保留按 Bot 隔离和权限边界；
- 文件工具和 UI 必须显式授权 `knowledge/` 根，不自动继承 `memory/` 的授权。

### 4.2 目录结构

```text
~/.hl/bots/<bot-id>/knowledge/
├── INDEX.md                  # 自动生成的总索引，用户可读，不建议手改
├── README.md                 # 知识库使用约定，可手改
├── pitfalls/                 # 踩坑记录：现象、原因、正确做法、验证
│   └── deepseek-stream-abort.md
├── runbooks/                 # 可复现的操作流程 / 步骤清单
│   └── web-smoke-check.md
├── concepts/                 # 概念、架构判断、术语边界
│   └── task-vs-delegate.md
├── tools/                    # 工具参数、命令组合、坑与限制
│   └── playwright-ci-flags.md
├── projects/                 # 与特定项目/仓库相关的长期约束
│   └── hl-agents-tsc-quirks.md
│   └── deepseek/             # 一级目录仍是 type，下面可自由嵌套子目录
│       └── stream-abort.md
└── _archive/                 # 归档/失效文档，不参与默认检索
    └── old-auth-flow.md
```

子目录用 `.hl-folder` 占位文件持久化（Git 不跟踪空目录）。文档 id 形如 `pitfalls/deepseek/stream-abort`，一级目录仍然决定 `type`；归档时保留子目录路径写入 `_archive/`，恢复时回到原 type 下。

规则：

- 每个目录对应一个 `type`，不允许在根目录散放文档。
- 文件名用小写英文、数字和连字符；中文标题写在 frontmatter 和正文 H1。
- UI 的「归档」不物理移除，先移到 `_archive/`，并在 frontmatter 标 `status: archived`；「删除」才是彻底删除，会留 Git 提交供回滚。
- `INDEX.md` 由服务自动生成；用户修改会在下次写入时被覆盖，所以 UI 中设为只读。

### 4.3 单篇文档格式

文件名：`<type>/<slug>.md`

```markdown
---
id: pitfalls/deepseek-stream-abort
title: DeepSeek 流式请求中止后不要复用同一 runtime
type: pitfall
tags: [deepseek, sse, abort]
status: active          # active | draft | archived
confidence: high        # high | medium | low
createdAt: 2026-11-20T10:12:00+08:00
updatedAt: 2026-11-28T09:30:00+08:00
createdBy: bot          # bot | user
updatedBy: user         # bot | user
userEdited: true
lockedByUser: true
sourceTurns: [turn-xxx]
sourceTools: [call-yyy]
supersedes: []
---

# DeepSeek 流式请求中止后不要复用同一 runtime

## 结论

中止请求后必须重建 runtime；否则未消费的流事件会污染下一轮上下文。

## 现象

用户点停止后，下一次 Turn 偶发收到上一条回复的尾巴。

## 原因

provider 的 abort 信号没有等待 stream 完全关闭，runtime 仍持有旧消息缓冲。

## 做法

1. 停止时 abort controller。
2. 等待 stream reader cancel 完成。
3. 丢弃该 runtime，下一轮重建。

## 验证

连续停止 10 次后发送新消息，没有旧内容串入。

## 适用范围 / 反例

只适用于 DeepSeek 流式 provider；非流式调用不需要。

## 相关

- tools/deepseek-provider-notes
- runbooks/stop-turn-check
```

正文结构不是强制模板，但建议保留 `结论`、`做法`、`验证` 三段，便于 Bot 快速取用。

## 5. 写入规则

### 5.1 什么值得写入

Bot 只在满足以下条件之一时自动写入：

1. 排障成功，且原因/做法不是显然的。
2. 发现工具参数、命令组合、环境限制，未来可能再次遇到。
3. 用户纠正过某个做法，且后续验证过正确做法。
4. 某个项目有稳定约束、兼容性坑或构建/测试陷阱。
5. 同一类问题在近期对话中出现过两次以上。

### 5.2 什么禁止写入

1. 一次性闲聊、临时任务状态、未验证猜测。
2. 密码、API key、token、验证码、卡号、证件号、完整地址。
3. 工具原始大段输出；只写结论和必要片段。
4. 用户的私人信息，除非用户明确要求并经过脱敏。
5. 其他 Bot 的知识库内容。

写入前复用现有 `assertNoSecret` 做敏感信息扫描；命中则拒绝写入并给出提示。

### 5.3 更新与冲突

1. Bot 写入前必须先 `knowledge_search`，有相似文档则更新旧文档，不新建重复项。
2. 更新默认采用**追加式**：在文末写 `## 更新记录`，不覆盖用户正文。
3. `userEdited: true` 的文档，Bot 只能追加更新记录，不能改正文和 frontmatter 的结构字段。
4. `lockedByUser: true` 的文档，Bot 完全只读。
5. 用户可通过 UI 解锁、锁定、归档、恢复或手工改写文档。
6. 每次写入生成一个 Git commit，消息形如 `kb(<bot>): update pitfalls/xxx`。

### 5.4 大小与数量限制

单篇不超过 64 KB；单个 Bot 默认最多 500 篇；总目录不超过 20 MB。超限提示归档旧文档或拆分主题，不静默丢弃。

## 6. Bot 侧工具设计

新增四个专用工具，仅对所属 Bot 可见：

| 工具 | 用途 | 关键参数 |
|---|---|---|
| `knowledge_list` | 列出当前 Bot 知识库文档 | `type?`, `status?`, `limit?` |
| `knowledge_search` | 按关键词、标签、类型检索 | `query`, `type?`, `tags?`, `limit?` |
| `knowledge_read` | 读取一篇文档正文 | `id` |
| `knowledge_write` | 新建或追加更新文档 | `id`, `title`, `type`, `tags`, `body`, `mode` |

约束：

- `knowledge_write` 的 `mode` 为 `create` 或 `append`，不提供 `replace` 给 Bot，避免覆盖用户内容。
- 工具内部只能访问当前 Bot 的 `knowledge/`，路径由 `id` 反解并校验，禁止 `..` 和绝对路径。
- 不提供 Bot 删除工具；归档由用户决定。
- 工具结果只返回摘要和文档 id，完整正文由 `knowledge_read` 按需取。

### 6.1 提示词注入

每轮 Turn 开始时只注入知识库的精简索引，例如：

```text
## 专属知识库

可用主题：pitfalls(3)、runbooks(2)、tools(5)。
遇到踩坑、工具限制或可复用做法时，先用 knowledge_search 查找；
确认有长期价值后用 knowledge_write 追加，不要重复建档。
```

不把全部文档正文灌进 system prompt。用户在对话中问“你记得上次那个坑吗”时，由模型主动调用 `knowledge_search`。

`INDEX.md` 按 type → 子目录 → 文档输出树形结构。Bot 可用 `knowledge_maintenance` 读取整理建议，但合并/归档/删除只由用户在 UI 确认后执行。

### 6.2 检索策略

第一版采用简单可解释的排序：

1. frontmatter `id` / `title` / `tags` 精确匹配权重最高；
2. 正文按中文二元组和英文词匹配，复用 `history.ts` 的打分思路；
3. `status=active` 优先，`draft` 次之，`archived` 默认不返回；
4. `confidence=high` 略微加权；
5. 返回最多 10 条，附 `id`、标题、类型、标签和一段命中摘要。

后续若召回质量不足，再考虑向量检索或 SQLite FTS，不在第一版引入。

## 7. 用户侧界面

入口：对话顶部「知识库」按钮 → 当前 Bot 的独立知识库页面，不再放在配置弹窗内。

页面顶部有「Bot 怎么用知识库」四步说明（踩坑与验证 → 先检索自己的库 → 没有才去外部查 → 写回经验），强调只注入索引、正文按需读取。主体分两栏（窄屏纵向堆叠）：

```text
┌──────────────────────────────────────────────────────────┐
│ 搜索 / 类型筛选 / 标签筛选 / 导出菜单                    │
├──────────┬────────────────────────────────┬──────────────┤
│ 文件树   │ 打开的文档标签 + 面包屑         │ 属性 / 大纲   │
│ ▸ 踩坑   │ # 文档标题                      │ 类型 / 状态   │
│   ▸ deepseek                             │ ## 结论      │
│     · stream-abort                       │ ## 做法      │
│ ▸ 操作流程│ Markdown 阅读 / 编辑 + 预览     │ ## 验证      │
└──────────┴────────────────────────────────┴──────────────┘
```

功能：

1. 左侧是笔记软件式文件树：每个类型和子目录都有「在此新建文档」「新建子目录」入口，文档直接挂在目录下面；支持搜索、类型过滤、删除空目录，也可以像 Obsidian 一样把文档或子目录拖到另一个目录完成移动；右键文档或目录可打开 Windows 式菜单：重命名、移动、新建、复制 ID/路径、归档与删除。
2. 右侧查看和编辑 Markdown，有保存按钮与简单预览。
3. 元数据可编辑：标题、类型、标签、状态、置信度、用户锁定。
4. 顶部「新建」按当前主题创建文档。
5. 「归档」把文档移入 `_archive/`；「恢复」反向操作。
6. 「提交历史」查看该文档的 Git diff。
7. 「导出」提供四种格式。
8. 文档被 Bot 自动更新后，UI 显示“Bot 更新记录”。
9. 中间默认 Markdown 阅读视图（带多文档标签与面包屑），点「编辑」才进入表单；右侧显示属性与标题大纲，可点击跳转；「注入索引」标签页显示每轮实际进 system prompt 的 INDEX.md 与字数占比。
10. 「删除」彻底移除文档并留 Git 提交；「整理建议」标签页列出重复、碎片、长期未更新的候选，可合并为草稿、归档或删除，全部需要用户确认。

## 8. API 设计

所有路径以 `/api/bots/:id/knowledge` 为前缀。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/` | 返回目录树与 `INDEX.md` 摘要 |
| GET | `/docs/:id` | 读取文档正文 + frontmatter |
| POST | `/docs` | 新建文档 |
| PATCH | `/docs/:id` | 用户修改文档 / 元数据 / 锁定 / 归档 |
| DELETE | `/docs/:id` | 归档文档，不物理删除 |
| DELETE | `/docs/:id?hard=1` | 彻底删除文档，保留 Git 提交 |
| PATCH | `/docs/:id/folder` | 把文档移动到同类子目录 |
| POST | `/folders` | 新建子目录（`.hl-folder` 占位） |
| DELETE | `/folders/:id` | 删除空子目录 |
| GET | `/maintenance` | 整理建议（重复 / 碎片 / 过期，缓存 6 小时） |
| POST | `/maintenance/:id/apply` | 采纳建议：`merge` / `archive` / `delete` |
| POST | `/search` | 检索文档 |
| GET | `/commits/:id` | 文档提交历史 |
| GET | `/export` | 导出，参数见下 |

导出参数：

```text
?format=md|zip|json
&doc=<id>          # format=md 时导出单篇
&scope=bot|all     # bot=当前 Bot；all=多 Bot 汇总
```

导出内容：

- `md` + `doc`：单篇 Markdown 原文。
- `zip` + `scope=bot`：当前 Bot 全量 Markdown 包，保留目录结构与 `INDEX.md`。
- `zip` + `format=json`：JSON+Markdown 备份，含 `manifest.json`、正文与 frontmatter。
- `zip` + `scope=all`：多 Bot 汇总包，每个 Bot 一个目录，附总 manifest。

## 9. Git 与审计

1. 知识库目录 `~/.hl/bots/<bot-id>/knowledge/` 自己初始化 Git 仓库，与 `memory/` 的 Git 历史完全分开。
2. Bot 写入：`kb(<bot>): add <type>/<slug>` 或 `kb(<bot>): append <type>/<slug>`。
3. 用户写入：`kb(<bot>): user edit <type>/<slug>`。
4. 归档/恢复：`kb(<bot>): archive <id>` / `restore <id>`。
5. UI 的“提交历史”走知识库自己的 commit/diff 接口；可以复用 Git 读取实现，但不能读取 `memory/` 的提交。
6. 敏感信息扫描失败时不写文件、不提交，并在 UI 显示原因。

## 10. 安全与权限

1. 目录权限沿用现有约定：目录 `0700`，文件 `0600`。
2. 文档 id 由服务解析为安全相对路径，拒绝 `..`、绝对路径、符号链接。
3. 工具调用只能访问当前 Bot 的目录；用户通过 UI 也只能访问当前 Bot。
4. 其他 Bot 默认无法读取该知识库；后续如需共享，再设计显式授权。
5. 写入前做敏感信息扫描；导出时同样扫描一遍，避免把历史敏感内容带出去。
6. 用户锁定文档后，Bot 不可写入。
7. 归档文档默认不参与检索和索引，但仍可导出和查看。

## 11. 落地阶段

### 阶段 1：存储与 API

- 新建 `KnowledgeStore`。
- 定义 frontmatter 解析、安全路径、索引生成、敏感信息扫描。
- 实现列表、读取、新建、更新、归档、搜索、导出 API。
- 加单元测试：路径安全、frontmatter、检索、导出。

### 阶段 2：Bot 工具与提示词

- 实现 `knowledge_list/search/read/write` 四个工具。
- 在 Turn 开始时注入知识库索引摘要。
- 加 e2e：Bot 写入经验、下一轮检索并引用、敏感信息被拒。

### 阶段 3：Web UI

- 对话顶部新增「知识库」入口，Bot 配置弹窗只保留基本 / 工具 / 人格。
- 文档树、搜索筛选、Markdown 编辑/预览、元数据、锁定、归档。
- 提交历史与四种导出入口。
- UI 冒烟覆盖新建、编辑、搜索、导出入口。

### 阶段 4：文档与验收

- 更新 `CONFIG.md`、`INTERFACES.md`、`WEB_UI.md`、`DECISIONS.md`。
- 增加 C 类评测：Bot 能召回经验、用户修改不被覆盖、归档不参与检索、四种导出可打开。

## 12. 验收标准

1. 两个 Bot 的知识库互不可见，文件在不同目录。
2. Bot 能把一次排障结论写成文档，并在后续对话中检索到。
3. 用户修改并锁定文档后，Bot 不再覆盖正文。
4. 搜索能按标题、标签、正文命中，归档文档默认不返回。
5. 四类导出都能生成；导出的 Markdown 保留目录结构与 frontmatter。
6. 写入含 API key 的内容被拒绝，且不产生 Git commit。
7. 每次写入都能在 UI 看到对应提交历史。

## 13. 后续开放问题

1. 是否需要知识库之间的显式共享/引用？第一版不做。
2. 是否需要导入？第一版只导出，待格式稳定后补。
3. 检索质量若不达标，再评估 SQLite FTS 或向量检索。
4. Bot 自动写入频率需要在真实使用中调参，避免知识库变成流水账。

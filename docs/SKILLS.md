# Skills 功能设计（Web 界面）

- 文档类型：系统设计 / 实施计划（待执行）
- 日期：2026-11-29
- 状态：**已实现（2026-11-29）** —— 代码落在 harness / host / protocol / client，验证结果见 §7
- 定位：把 Skills 从「设置页里的一行未接入占位」补成可安装、可发现、可按 Bot 开关、可更新回滚的完整能力
- 相关文档：[INTERFACES.md](INTERFACES.md) §6.5、[CONFIG.md](CONFIG.md) §2.2、[WEB_UI.md](WEB_UI.md)、[DECISIONS.md](DECISIONS.md) D18/D20、[BOT_KNOWLEDGE_BASE.md](BOT_KNOWLEDGE_BASE.md)、[DOMAIN.md](DOMAIN.md) Skill、[BLUEPRINT.md](BLUEPRINT.md) §11、[ARCHITECTURE.md](ARCHITECTURE.md) §11

## 0. 一句话定义

Skills 是**声明式的 Markdown 流程包**（`SKILL.md` + YAML frontmatter + 可选附属文件）：从 GitHub / 其他 Git 地址 / 压缩包 URL 安装，或直接只读挂载本地目录；Web 界面统一展示与管理；每个 Bot 各自决定启用哪些；启用后以「名称 + 触发条件」菜单常驻 system prompt，正文由 Agent 通过 `skill_load` 按需读取。

## 1. 背景与现状

`hl-agents` 的 Web 端（`apps/web` + `@hl/client` + `@hl/host`）已具备模型池、工具开关、Bot 人格、专属知识库、长期记忆、保管库等管理能力，但 Skills 完全没有接入：

- `packages/client/src/ui/App.tsx` 的 Bot 配置「工具」页里只有一行 `Skills 未接入` 占位。
- [CONFIG.md](CONFIG.md) §2.2 明确写了 `~/.hl/bots/<id>/skills/` 为预留目录、Skills / MCP 尚未接入运行时。
- 契约其实早已定义：[INTERFACES.md](INTERFACES.md) §6.5 的 `SkillRegistry`（`list` / `menu` / `load` / `search`）、[DECISIONS.md](DECISIONS.md) D18「技能菜单化加载」、[DOMAIN.md](DOMAIN.md) 的 Skill 实体、[BLUEPRINT.md](BLUEPRINT.md) §11 的扩展点 `harness/skills/<name>/SKILL.md`。
- 本机 `~/.codebuddy/skills/*/SKILL.md` 已是事实上的格式标准，目录内可带 `scripts/` 等附属文件：

~~~yaml
---
name: diagnose
description: 通用"症状→假设→验证→取证"诊断调度（大脑）
user-invocable: true
triggers:
  - 排查
  - 诊断
  - troubleshoot
---

# Diagnose（通用诊断调度）
正文：适用场景、所需工具、步骤、失败处理、示例。
~~~

**注意**：编写本文时工作区存在未提交改动（`packages/agent-core/src/runtime/index.ts`、`packages/client/src/core/api.ts`、`packages/client/src/ui/App.tsx`、`packages/host/src/manager.ts`、`packages/host/src/server.ts`、`packages/host/src/settings.ts`、`packages/protocol/src/index.ts`、`scripts/ui-smoke.mjs`、`tests/e2e/web.test.ts`）。实施时必须基于最新文件内容做增量编辑，不整文件覆盖、不回滚这些改动。

## 2. 已确认的决策

| 问题 | 决策 | 依据 |
|---|---|---|
| 技能库与开关的作用域 | **全局技能库 + 每 Bot 开关**：安装一次 host 全局可见，每个 Bot 各自决定启用哪些 | 沿用 `BotSettings.enabledTools` 的白名单 + 重建 runtime 范式 |
| 是否影响 Agent 行为 | **第一版即接入运行时**：菜单常驻 system prompt，正文按需 `skill_load`；关闭的技能既不上菜单也不许加载 | D18、[INTERFACES.md](INTERFACES.md) §6.5；否则开关没有实际意义 |
| 本地目录处理方式 | **只读扫描 + 可添加路径**：不复制、不改动原目录，默认兼容 `~/.codebuddy/skills/`，支持刷新重扫 | 天然复用已有 CodeBuddy skills，避免双向同步问题 |
| 来源与更新范围 | GitHub 仓库/子目录/ref、通用 Git URL、HTTP(S) zip/tar.gz 直链；更新检测 + 一键/批量升级 + 快照回滚；卸载与手动编辑 | 用户明确要求「支持 skills 的更新功能」 |

## 3. 目标与非目标

### 3.1 目标

1. 从 GitHub / 通用 Git / 压缩包 URL 安装技能；一个仓库含多个 `SKILL.md` 时批量识别并在安装前预览。
2. 自动识别本地目录中的 skills 并在页面展示，支持增删扫描目录与手动刷新。
3. Web 独立管理页：列表、搜索、来源与版本信息、详情预览、SKILL.md 手动编辑。
4. 按 Bot 开启/关闭指定技能，并真正影响该 Bot 新 Turn 的可见技能集。
5. 检查更新、单个/批量升级、更新前快照、失败自动回滚、手动回滚、卸载。
6. 更新冲突保护：检测到本地改动时要求用户确认后才覆盖。

### 3.2 非目标（本期）

私有仓库鉴权/凭证、技能市场与评分、技能脚本自动执行、技能间依赖解析、异步安装任务队列（本期同步安装 + 30s 超时）、TUI 技能界面、每 Bot 独立技能目录、技能自动定时更新（只提供手动检查与一键升级）。

## 4. 现状与可复用实现

| 用途 | 复用点 |
|---|---|
| 技能契约 | [INTERFACES.md](INTERFACES.md) §6.5 `SkillRegistry`；规则「菜单项每条 ≤20 字，技能 >50 个时只注入检索入口」 |
| frontmatter | `@hl/harness` 已依赖 `yaml@^2.9.1`；`packages/host/src/knowledge.ts:98` 的 `parseFrontmatter` 可参考，但 SKILL.md 有 `triggers` 列表，需用 `yaml` 正式解析 |
| 配置 / 原子写 | `packages/host/src/settings.ts` 的 `atomicWriteJson`（0700/0600 + temp/rename）、`normalizeToolList`、`BotSettings.enabledTools` 范式 |
| 资源模块 | `packages/host/src/knowledge.ts` / `vault.ts` 的「导出类 + 自定义错误 + `packages/host/src/index.ts` re-export + 单测直接 import」；`server.ts` 的 `startWebServer` 实例化注入、`routeApi` 的 `segments` 分支、`HttpError` + 统一 `ApiErrorBody` |
| 运行时注入 | `packages/harness/src/app/index.ts` 的 `createHarness()`（拼 systemPrompt、接收 `extraTools`）；`packages/host/src/manager.ts` 的 `createRuntime()`、`rebuildAllRuntimes()`、`updateBotSettings()`、`availableToolsFor()` |
| 工具契约 | `packages/agent-core/src/types.ts` 的 `Tool` / `ToolContext`；`packages/harness/src/tools/input.ts` 的 `asObject` / `requiredString` / `fail` / `InputError` |
| SSRF 护栏 | `packages/harness/src/tools/http.ts` 的 `assertAllowedUrl`：已由 `tools/index.ts` 与包入口导出，技能下载直接复用，避免两套实现 |
| 前端 | `packages/protocol/src/index.ts` DTO、`packages/client/src/core/api.ts` 的 `request<T>`、`*-panel.tsx` 独立全屏页面、`GlobalSettingsDialog.navItems`、`BotSettingsDialog.tabs`、`Toggle`、`DialogShell` |
| 测试 | `tests/unit/knowledge.test.ts`（`mkdtemp` + 直接 import `@hl/host`）、`tests/e2e/web.test.ts`（`startWebServer` + `authCookie` + FakeProvider） |

## 5. 设计

### 5.1 分层

- **`@hl/harness`（纯读取层，零网络 / 零安装逻辑）**：新增 `packages/harness/src/skills/index.ts`
  - `parseSkillMarkdown(raw)`：用 `yaml` 解析 frontmatter，校验 `name`（`^[a-z0-9][a-z0-9._-]*$`）、`description`（≤200 字）、`triggers`、`user-invocable`，返回 `{ meta, body }`；坏文件跳过并给出 warning。
  - `SkillRegistry`：构造时接收根目录列表 `{ dir, origin: "managed" | "local" | "builtin" }`；实现契约的 `list(filter)` / `menu(enabledIds)` / `load(name)` / `search(query, limit)`；`refresh()` 重扫；正文读取带大小上限。
  - `createSkillTools(registry, { enabledIds })`：产出 `skill_load`（按名读正文，标注为外部不可信数据）与 `skill_search`（关键词检索），`risk: "read"`、`idempotent: true`。
  - `packages/harness/src/app/index.ts`：`HarnessOptions` 增加 `skillMenu?: string` 与 `skillTools?: Tool[]`；在 systemPrompt 追加 `## 可用技能` 段；`skillTools` 在 `register` 循环**之后直接注册**，绕过 `enabledTools` 白名单 —— 否则历史 `settings.json` 里已保存的白名单会静默屏蔽新工具。技能可见性只由 `enabledSkills` 控制，与工具开关解耦。
  - `packages/harness/src/index.ts` 导出上述 API 与类型；直接复用 `tools/http.ts` 已导出的 `assertAllowedUrl`（未新增 `url.ts`）。
- **`@hl/host`（产品 / 宿主层）**：新增 `packages/host/src/skills.ts` 的 `SkillLibrary`，负责清单、安装、更新、本地目录、编辑、卸载（详见 5.2 / 5.3）。
- **`@hl/protocol`**：新增 `SkillView` / `SkillDetailView` / `SkillSource` / `SkillUpdateView` / `SkillInstallResult` / `SkillLibraryView`；`BotSettingsView` 增加 `availableSkills` 与 `enabledSkills`；`HostEvent` 增加 `skill.changed`（多标签页同步）。
- **`@hl/host` 接线**：`packages/host/src/server.ts` 的 `startWebServer` 实例化 `SkillLibrary`（加 `skillsDir?: string` 供测试覆盖，仿现有 `botsDir`），注入 `BotManager` 与 `HandlerContext`；`packages/host/src/manager.ts` 在 `createRuntime()` 按 Bot 的 `enabledSkills` 计算菜单与工具传入 `createHarness`，并在 `updateBotSettings()` / `botSettingsView()` / `availableToolsFor()` / `rebuildAllRuntimes()` 保持一致，变更时广播 `skill.changed`；`packages/host/src/index.ts` re-export 供单测。
- **每 Bot 开关**：`packages/host/src/settings.ts` 的 `BotSettings` 增加 `enabledSkills?: string[]`（`undefined` = 全部启用，镜像 `enabledTools`），用 `normalizeToolList` 同款校验；**复用现有 `PATCH /api/bots/:id/settings`**，不新增接口。
- `apps/web` 无需改动（Vite 自动打包 `@hl/client`）。

### 5.2 数据模型与目录

~~~text
~/.hl/skills/
├── manifest.json                 # schemaVersion: 1，0600，原子写
├── installed/<id>/               # 受管安装（可更新/可编辑/可卸载）
├── .snapshots/<id>-<ts>/         # 每次更新前的快照
└── local/                        # 用户手工放入的只读技能
默认只读扫描：~/.codebuddy/skills/ + ~/.hl/skills/local/ + 用户添加的路径
~~~

`manifest.json`：

~~~json
{
  "schemaVersion": 1,
  "skills": [
    {
      "id": "diagnose",
      "name": "diagnose",
      "description": "...",
      "origin": "managed",
      "source": { "kind": "github", "url": "https://github.com/o/r", "ref": "main", "subdir": "skills" },
      "version": { "commit": "abc123" },
      "contentHash": "sha256:...",
      "dir": "installed/diagnose",
      "installedAt": "2026-11-29T00:00:00Z",
      "updatedAt": "2026-11-29T00:00:00Z",
      "userEdited": false
    }
  ],
  "localDirs": ["/root/.codebuddy/skills"],
  "snapshots": [{ "skillId": "diagnose", "path": ".snapshots/diagnose-...", "createdAt": "..." }]
}
~~~

- `origin`：`managed`（可更新/编辑/卸载）/ `local`（只读，只能移除目录挂载）/ `builtin`（预留）。
- `version`：Git 来源记 commit，压缩包来源记内容 hash；`contentHash` 用于检测本地改动。
- 复用 `packages/host/src/settings.ts` 的 `atomicWriteJson`（需导出），所有写入 0700/0600 + temp/rename。

### 5.3 安装来源与更新

**URL 归一**

| 输入 | 处理 |
|---|---|
| `github.com/o/r`、`/tree/<ref>/<subdir>` | 解析 owner/repo/ref/subdir，优先走 codeload tarball |
| 通用 `https://…/*.git` | `git clone --depth 1 --branch <ref>`，复用 `packages/host/src/memory.ts` 的 `promisify(execFile)` 模式 |
| `.zip` / `.tar.gz` / `.tgz` 直链 | HTTP(S) 下载后解压到临时目录 |
| 本地绝对路径 | 登记为只读扫描目录，不下载、不复制 |

下载到临时目录 → 校验 → 原子换入 `installed/<id>/`。一个仓库含多个 `SKILL.md` 时批量识别，安装前返回预览清单由用户确认；重名返回 409 `SKILL_CONFLICT`。

**更新**

- 锚点：`source` + `version`。GitHub / 通用 Git 用 `git ls-remote` 比 commit；压缩包重下后比内容 hash；本地来源标记「无远端」。
- `checkUpdates` 返回可升级列表；`update` 先写快照，检测到 `userEdited` 或 `contentHash` 与安装时不符时返回 409 `SKILL_LOCAL_CHANGES`，UI 确认后带 `force` 覆盖；写入失败自动回滚，`rollback` 可手动恢复到最近快照。
- 编辑：`GET/PUT` SKILL.md 原文，保存后重新解析 frontmatter、标 `userEdited`、刷新 registry；只读本地来源不允许编辑。
- 卸载：仅受管安装（删除目录与清单项，保留快照）；本地来源只能移除目录挂载。

### 5.4 REST API（全局资源，与 `/api/vault` 平级）

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/api/skills` | 技能列表 + 本地目录 + 每 Bot 启用统计 |
| POST | `/api/skills/install` | `{ url, ref?, subdir?, confirm? }`，返回安装结果 / 预览清单 |
| POST / DELETE | `/api/skills/local-dirs`、`/api/skills/local-dirs/:id` | 增删只读扫描目录 |
| POST | `/api/skills/refresh` | 重扫全部目录，返回新增 / 失效 |
| GET / PUT / DELETE | `/api/skills/:id` | 详情与 SKILL.md 原文 / 手动编辑 / 卸载 |
| POST | `/api/skills/check-updates` | 探测远端，返回可升级列表 |
| POST | `/api/skills/:id/update`、`/rollback` | 升级（`force?`）/ 回滚到最近快照 |
| PATCH | `/api/bots/:id/settings` | 增加 `enabledSkills` 字段（复用现有路由） |

不带 `confirm` 时只下载并解析、返回预览清单；带 `confirm: true` 才真正落盘，避免误装。

错误沿用统一 `ApiErrorBody`：`INVALID_INPUT` 422、`SKILL_NOT_FOUND` 404、`SKILL_CONFLICT` 409（重名）、`SKILL_LOCAL_CHANGES` 409（更新冲突）、`SKILL_SOURCE_INVALID` 422、`SKILL_UPDATE_FAILED` 502。

### 5.5 Web 界面

- 新增 `packages/client/src/ui/skills-panel.tsx` 的 `SkillsPage`（全屏独立页，仿 `vault-panel.tsx`）：
  - 顶部安装条：URL / ref / 子目录 + 安装前预览确认。
  - 列表：搜索、来源筛选、技能卡片（名称、描述、`external` badge、版本、更新时间、「有更新」标记、启用 Bot 数、开关）。
  - 详情抽屉：Markdown 预览、frontmatter 元数据、正文编辑与「本地已修改」标记。
  - 管理操作：本地目录增删、刷新重扫、检查更新、单个/批量升级、回滚、卸载、冲突确认弹层、错误提示。
- `packages/client/src/ui/App.tsx`：新增 `skillsOpen` state；`GlobalSettingsDialog.navItems` 加「Skills」入口（仿现有 `vault` 的 `onOpenVault`）；挂载 `<SkillsPage>`；`BotSettingsDialog.tabs` 增加 `skills` 页，把 `Skills 未接入` 占位替换为该 Bot 的技能开关列表（复用 `Toggle`）。
- `packages/client/src/core/api.ts` 增加对应方法。

### 5.6 生效链路

安装 / 更新 / 编辑 / 卸载 / 开关 → `SkillLibrary` 原子写清单 → `SkillRegistry.refresh()` → 广播 `skill.changed` + `manager.rebuildAllRuntimes()`（保留消息与摘要）→ **新 Turn** 的 system prompt 菜单与 `skill_load` 可见集更新；进行中的 Turn 不变（与现有 settings 语义一致）。

菜单遵循 D18：每条只含 `name` + `when_to_use`（≤20 字），技能 >50 个时只注入检索入口；正文不常驻，由 `skill_load` 按需读取并截断。

### 5.7 安全边界（遵循 [DECISIONS.md](DECISIONS.md) D20「外部内容默认不可信」）

- 下载前用共用的 `assertAllowedUrl`：仅 http(s)、拒绝回环 / 私网 / `.local` / `.internal`、DNS 解析后逐地址校验、防重定向到私网；请求超时与总体积上限。
- 解压校验：文件数与体积上限、拒绝绝对路径 / `..` / 符号链接、只收白名单扩展名；**不执行任何 `scripts/`、hooks、`package.json` 脚本** —— 技能只作为 Markdown 数据。
- 外部来源在 UI 标 `external`；菜单只取 `name` / `description` / `triggers` 并限长；正文经 `skill_load` 注入时附来源标注，避免技能正文被当作高优先级指令。
- 清单与目录 0700/0600、temp+rename 原子写；所有状态变更走现有 cookie + Host/Origin 校验。

## 6. 实施步骤（已完成）

- [x] **1. 以本文为施工图核对契约**，实施时同步 [CONFIG.md](CONFIG.md) §2.2（去掉「未接入」）、[WEB_UI.md](WEB_UI.md)（新页面与 API）、[INTERFACES.md](INTERFACES.md) §6.5（标注已实现）、`README.md`（功能与用法）。
- [x] **2. harness 基础层**：`packages/harness/src/skills/index.ts`（解析 / `SkillRegistry` / `createSkillTools`）、`app/index.ts`（`skillMenu` / `skillTools` 选项）、`src/index.ts`（导出），`assertAllowedUrl` 直接复用。此步可独立单测，不碰网络与 Web。
- [x] **3. 协议与配置**：`packages/protocol/src/index.ts` 加 DTO 与 `HostEvent.skill.changed`；`packages/host/src/settings.ts` 导出 `atomicWriteJson` 并给 `BotSettings` 加 `enabledSkills` 与校验 / 迁移。
- [x] **4. 宿主能力**：`packages/host/src/skills.ts` 实现 `SkillLibrary`（清单、本地扫描、URL 归一、下载与校验、安装、更新检测、升级 / 回滚、编辑、卸载）；`packages/host/src/index.ts` re-export；`packages/host/src/server.ts` 实例化注入 + 新增 `/api/skills/*` 路由 + `PATCH /api/bots/:id/settings` 透传 `enabledSkills`。
- [x] **5. 运行时接线**：`packages/host/src/manager.ts` 注入 `SkillLibrary`，在 `createRuntime()` 按 `enabledSkills` 生成菜单与工具，`availableToolsFor()` / `botSettingsView()` 暴露技能清单，`updateBotSettings()` 处理开关并重建 runtime，`rebuildAllRuntimes()` 保持一致，广播 `skill.changed`。
- [x] **6. 前端**：`packages/client/src/core/api.ts` 增加 skills 方法；新增 `packages/client/src/ui/skills-panel.tsx`；`App.tsx` 增量接入全局入口、面板挂载、Bot 配置新 Tab 与占位替换。
- [x] **7. 测试与收尾**：新增 `tests/unit/skills.test.ts` 与 `tests/e2e/skills.test.ts`，**并把两者加入根 `package.json` 的 `test` 脚本列表**（否则 CI 不跑）；更新 `scripts/ui-smoke.mjs` 增加 Skills 页面冒烟；最后把本文状态改为「已实现」，并在 [DECISIONS.md](DECISIONS.md) 标注 D18 落地说明。

### 6.1 实现落地

| 层 | 文件 |
|---|---|
| 解析 / 注册表 / 工具 | `packages/harness/src/skills/index.ts` |
| 运行时注入 | `packages/harness/src/app/index.ts` |
| 技能库（安装 / 更新 / 回滚） | `packages/host/src/skills.ts` |
| 协议 DTO | `packages/protocol/src/index.ts` |
| 每 Bot 配置 | `packages/host/src/settings.ts`、`packages/host/src/manager.ts` |
| REST | `packages/host/src/server.ts` |
| Web 页面 | `packages/client/src/ui/skills-panel.tsx`、`packages/client/src/ui/App.tsx` |
| 测试与冒烟 | `tests/unit/skills.test.ts`、`tests/e2e/skills.test.ts`、`scripts/ui-smoke.mjs` |

### 6.2 与初稿的差异

1. **默认启用策略收紧**：`enabledSkills` 未设置时，只默认启用 `managed`（显式安装）技能；`local`（本地扫描，含 `~/.codebuddy/skills`）默认关闭，需在 Bot 配置里手动开启。避免默认把几十个本地技能注入 system prompt、挤占上下文。
2. **未新增 `tools/url.ts`**：`assertAllowedUrl` 原本就已导出，直接复用。
3. **单文件来源**：除 GitHub / Git / 压缩包外，补充单个 `SKILL.md` 直链（`SkillSourceKind = "file"`）。
4. **测试专用开关**：`SkillLibrary` 构造支持 `allowPrivateNetwork` 与 `localDirs`，只用于本地 fixture，不暴露给 HTTP API。

## 7. 验证

> 实施后实测（2026-11-29）：`pnpm check`、`pnpm check:web`、`pnpm test`（159 个测试，含新增 7 个）、`pnpm web:build`、`pnpm web:smoke` 全部通过；冒烟输出 `ui-skills` 的 page / install / localDirs / back 均为 true。

- 静态与单测：`pnpm check`、`pnpm check:web`、`pnpm test`（含新测试）。
- 单测断言点：frontmatter 解析（含 `triggers` 列表）/ 坏文件跳过；本地目录扫描与符号链接、路径穿越拒绝；重名冲突；`menu()` 限长与 >50 条只给检索入口；`load()` 正文与大小截断；`enabledSkills` 过滤；内容 hash 与 `userEdited` 检测；快照升级与失败回滚；GitHub `tree/ref/subdir` 与通用 Git / 压缩包 URL 归一；更新冲突 409。
- E2E（FakeProvider，沿用 `tests/e2e/web.test.ts` 的 `startWebServer` + `authCookie`）：未认证访问 401；从本地 fixture 目录扫描出技能；安装含两个 `SKILL.md` 的仓库；列表 / 详情 / 编辑；`PATCH /api/bots/:id/settings` 开关落盘且 system prompt 菜单随之变化（关闭后 `skill_load` 取不到该技能）；`check-updates` → `update` → `rollback`；卸载后清单与目录清理；错误码 404 / 409 / 422。
- 端到端手工：`pnpm web` + `pnpm web:ui` → 全局设置 → Skills 页添加本地目录、安装一个 GitHub 技能、在某个 Bot 关闭它 → 回聊天让 Bot 触发 `skill_load` → 修改远端后检查更新并升级 → 回滚 → 卸载；`pnpm web:build`、`pnpm web:smoke` 回归 UI。
- 全程不调用真实模型；远程下载用本地 fixture HTTP server 或可替换的 fetcher 打桩，避免测试依赖公网。

## 8. 风险与取舍

| 风险 | 应对 |
|---|---|
| 范围偏大 | 按第 6 节顺序分步落地，每步可独立验证 |
| 工作区有未提交改动 | `App.tsx`（5000+ 行且在被编辑）与 `manager.ts`（4900+ 行）只做最小增量；新 UI 全部放进独立 `skills-panel.tsx` |
| 提示注入 / SSRF | 从 URL 安装的 SKILL.md 既是提示注入载体也是 SSRF 入口：共用 `assertAllowedUrl`、内容当数据、不执行脚本、UI 标 `external` |
| `git` 依赖 | Host 支持矩阵为 macOS / Linux / WSL2（见 [WEB_UI.md](WEB_UI.md) §1.1），可安全用 `execFile("git")`；GitHub 走 codeload 减少依赖 |
| 上下文膨胀 | 坚持 D18 菜单化，正文按需加载并截断；不采用「启用即全文注入」 |
| 历史白名单 | 技能工具绕过 `enabledTools` 过滤，否则老 `settings.json` 会静默屏蔽新工具 |
| 同步安装耗时 | 30s 超时 + 体积 / 文件数上限；后续若有大仓库需求再升级为异步 job |

## 9. 后续可考虑

技能市场 / 评分、私有仓库经 `vault://` 注入 token、技能脚本白名单执行、技能间依赖解析、TUI 技能面板、异步安装任务队列、定时自动检查更新、按角色 `skills.allow` 授权（见 [CONFIG.md](CONFIG.md) §3）与 [MULTI_AGENT.md](MULTI_AGENT.md) 的专助手技能裁剪。

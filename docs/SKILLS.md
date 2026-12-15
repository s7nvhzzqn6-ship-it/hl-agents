# Skills

技能是一组按需注入的 `SKILL.md` 指令与附属文件。技能正文不常驻上下文，由 Bot 通过 `skill_load` 读取，可用 `skill_search` 按关键词查找已启用技能。

## 1. 技能库

根目录：`~/.hl/skills/`。

- `manifest.json`：来源、版本、内容哈希与本地修改标记。
- `installed/<name>/`：受管技能（远端安装与自建技能）。
- `local/`：本地技能目录。
- `.snapshots/`：更新前快照，用于回滚。

本地扫描目录默认包含 `~/.codebuddy/skills` 与 `<root>/local`，WSL 默认目录为发行版内 `~/.codebuddy/skills` 与 `~/.hl/skills`，可在页面增删。扫描只识别含 `SKILL.md` 的目录，并限制深度与数量。WSL 默认目录在首次访问 WSL 时才计算；界面数据就绪后宿主会在后台保活默认发行版，避免首次扫描等待 VM 冷启动，也不拖慢桌面端启动。可用 `HL_WSL_KEEPALIVE=0` 关闭。

## 2. 安装与维护

界面：左下角「全局设置 → Skills」。支持：

- 预览并安装 GitHub 仓库 / tree 子目录、通用 Git URL、zip 或 tar.gz 直链、单个 `SKILL.md`。
- 检查更新、一键升级；有本地修改时需要确认强制覆盖。
- 快照回滚、卸载（仅受管技能）、正文编辑与重新扫描。

## 3. 按 Bot 启用

Bot 配置 → Skills 设置 `enabledSkills`（每个工作区环境各存一份：`enabledSkills` / `enabledSkillsWsl` / `enabledSkillsRemote`）：省略时只启用 `installed/` 中的受管技能（自建技能仅对作者 Bot 可见），空数组全部关闭；本地目录技能需手动开启。修改后对新 Turn 生效。

## 4. 自建技能

Bot 可以用 `skill_author` 创建、改写、删除自己创建的技能：

- 写入 `installed/<name>/SKILL.md`，`source.kind` 为 `authored`，frontmatter 记录 `authored-by: <botId>`；
- 默认只对作者 Bot 可见；其他 Bot 即使省略启用列表也看不到，需要在 Bot 配置里显式启用；
- 正文必须包含「触发条件 / 前置检查 / 步骤 / 验证 / 已知坑」五段；
- 改写前自动快照，保留最近 5 份；用户手动改过的正文不会被静默覆盖，需要确认强制覆盖；
- 每个 Bot 最多 20 个自建技能；名字全局唯一，冲突时返回错误。

`skill_author` 只允许操作 `authored` 技能；从 GitHub / 本地目录安装的技能仍然只读。页面 Skills 列表会把这些技能标为「自建」。

自学习也可以沉淀技能：`runbook` 召回成功 2 次后会升级为 `authored` 技能；流程正文改进且再次成功后会继续改写同一个技能。升级与改写只发生在作者 Bot 名下，用户手动改过的技能不会被覆盖，关系记录在 `~/.hl/bots/<id>/learning/skills.json`。用 `PATCH /api/bots/<id>/learning/config` 的 `autoSkills: false` 可关闭自动升级。

## 5. Bot 专属扫描目录与远端技能

Bot 配置 → Skills → 专属扫描目录可添加 `skillDirs`（Windows 绝对路径）、`skillDirsWsl`（WSL Linux 绝对路径）与 `skillDirsRemote`（远端绝对路径），三个环境各存一份，保存在 `~/.hl/web/bots/<id>/settings.json`。目录只对当前 Bot 生效，并与全局扫描目录叠加；同名技能沿用全局优先（first-wins），Bot 目录里的同名 `SKILL.md` 会被跳过并记 warning。新增目录中的技能需在同一个 Skills Tab 里手动开启；修改后对新 Turn 生效。

「远端」环境扫描对应 SSH 服务器上的技能目录（只读），默认包含 `$HOME/.claude/skills`、`$HOME/.hl/skills`、`$HOME/.agents/skills`；不可在远端安装技能，需在远端主机自行放置文件。

添加或移除目录后会自动重扫并刷新技能列表；目录内容在外部变化时，可点 Skills 页右上角的「刷新」按钮重新扫描当前环境。

Bot 挂载编码执行手（CodeBuddy / pi）后，能力范围里的 Skills 以列表 + 开关显示，默认全部关闭；逐项打开才会把该技能目录交给执行手（包括 Bot 专属目录里的技能）。

测试：`tests/unit/skills.test.ts`、`tests/unit/skills-authored.test.ts`、`tests/unit/skill-author-tool.test.ts`、`tests/e2e/skills.test.ts`。

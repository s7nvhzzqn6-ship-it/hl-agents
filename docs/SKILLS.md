# Skills

技能是一组按需注入的 `SKILL.md` 指令与附属文件。技能正文不常驻上下文，由 Bot 通过 `skill_load` 读取。

## 1. 技能库

根目录：`~/.hl/skills/`。

- `manifest.json`：来源、版本、内容哈希与本地修改标记。
- `installed/<name>/`：从远端安装的受管技能。
- `local/`：本地技能目录。
- `.snapshots/`：更新前快照，用于回滚。

本地扫描目录默认包含 `~/.codebuddy/skills` 与 `<root>/local`，可在页面增删。扫描只识别含 `SKILL.md` 的目录，并限制深度与数量。

## 2. 安装与维护

界面：左下角「全局设置 → Skills」。支持：

- 预览并安装 GitHub 仓库 / tree 子目录、通用 Git URL、zip 或 tar.gz 直链、单个 `SKILL.md`。
- 检查更新、一键升级；有本地修改时需要确认强制覆盖。
- 快照回滚、卸载（仅受管技能）、正文编辑与重新扫描。

## 3. 按 Bot 启用

Bot 配置 → Skills 设置 `enabledSkills`：省略时只启用 `installed/` 中的受管技能；空数组全部关闭；本地目录技能需手动开启。修改后对新 Turn 生效。

测试：`tests/unit/skills.test.ts`、`tests/e2e/skills.test.ts`。
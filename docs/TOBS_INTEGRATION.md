# Tobs 功能集成计划（4 项）

> 来源：tobs.app 功能调研（2026-11-26）。选定 4 项落地：持久身份（SOUL/MEMORY）、Git Memory、总管对话式管理、像素头像。
> **状态：已全部实现（2026-11-26）**。实现过程中发现并修复了一个架构冲突：runtime 的静默 trimHistory 会在 Turn 中途裁剪历史，使 manager 的摘要压缩永远无法获得有效切分——现已加 `trimHistory` 开关，Web surface 关闭静默裁剪，由 maybeCompact 统一负责（含摘要）。
> 参考 [GROK_BOT.md](GROK_BOT.md)：Bot 是有身份、有记忆的持久实体；用户可见输出显式提交。

## 1. 持久身份：SOUL.md + MEMORY.md

**现状**：Bot 定义只有 bot.json（name/purpose/roleId），system prompt 是写死的英文短句，Bot 之间毫无个性，也没有跨对话记忆。

**设计**：

| 文件 | 位置 | 谁维护 | 作用 |
|---|---|---|---|
| SOUL.md | `~/.hl/bots/<id>/SOUL.md` | 用户（设置弹窗可编辑） | 人格：角色、表达方式、工作原则 |
| MEMORY.md | `~/.hl/bots/<id>/memory/MEMORY.md` | Bot 自己（read/write/edit 工具） | 核心记忆：偏好、结论、进行中的事 |

- 创建 Bot 时若 SOUL.md 不存在，按 name/purpose 生成默认模板；MEMORY.md 首次由 memory 仓库初始化。
- system prompt 追加两段：人格全文 + 记忆全文（截断到 4KB 防爆上下文），并告知 Bot 记忆文件的绝对路径，让它「需要记住时直接编辑该文件」。
- 记忆更新后下一次 Turn 自动生效（每 Turn 开始重新读文件）。
- API：`botSettingsView` 返回 `soul`；`PATCH /api/bots/:id/settings` 接受 `soul`。MEMORY 不经 UI 编辑（Bot 自己维护）。

**决策**：记忆与人格放 Bot 定义目录（`~/.hl/bots/<id>/`）而不是 web 数据目录——身份属于 Bot 本体，与 BOTS.md 的 `~/.hl/bots/<id>/` 约定一致；W2a 的 bot settings（workspace/model）仍留 `~/.hl/web/bots/<id>/settings.json`（运行期配置）。

## 2. Git Memory：记忆版本化

**现状**：log.jsonl 是追加日志（完整对话事实），但记忆文件改了就改了，没有历史。

**设计**：
- 每个 Bot 一个 git 仓库：`~/.hl/bots/<id>/memory/`（首次使用 `git init`，无全局 git config 依赖，commit 时用 `-c user.name=hl -c user.email=hl@local`）。
- **提交时机**：每个 Turn 结束后，若 memory 目录有变更 → 自动 `git add -A && git commit -m "turn: <用户消息首行>"`。一次 Turn 的多次记忆修改合并为一个 commit（Tobs 同款语义：一次「记住」一个 commit）。
- **API**：`GET /api/bots/:id/memory`（commit 列表：hash/subject/date）；`GET /api/bots/:id/memory/commits/:hash`（该次提交 diff）。
- **UI**：Bot 配置弹窗新增「记忆历史」折叠区：commit 列表，点击展开 diff。恢复历史版本暂不做（W 后续），先只读可溯。
- 安全：diff 大小截断（16KB）；git 命令全部 execFile 固定参数，无用户拼接。

## 3. 总管对话式管理

**现状**：创建 Bot、改配置只能走 UI；main Bot 自己没有管理能力。

**设计**：
- HarnessOptions 增加 `extraTools?: Tool[]`——web 层注入，闭包持有 manager。
- 仅默认主 Bot（id === "main"）注入三个管理工具：
  - `bot_list` → 所有 Bot 的 id/name/状态/当前活动
  - `bot_create` `{ name, purpose? }` → 复用 manager.createBot（id 自动生成、去重）
  - `bot_configure` `{ id, name?, workspace?, model? }` → 复用 updateBotSettings（校验一致：workspace 必须存在、model 必须在池中）
- 审批：这三个操作当前直接执行（创建/改名/换目录/换模型都可控、可逆；模型调用有预算约束）。W4 Approvals 落地后可挂审批。
- 其他 Bot 不注入（防止 Bot 互相创建 Bot）。

## 4. 像素头像（BotPixel 风格）

**现状**：头像 = 姓名首字母文字圆球，所有 Bot 长一样。

**设计**：
- 纯前端 SVG：`BotAvatar({ name, size, working })`——对 name 做 FNV 哈希，推导色相 + 6×6 对称像素网格 + 眼睛行，同名永远同脸；无任何依赖。
- `working`（Bot 有活跃 Turn）时头像加动画（呼吸/闪烁），模拟「工作时变身」。
- 替换点：侧栏主 Bot 卡、其他 Bot 卡（展开 + 收缩态）、聊天回复头像、@ 候选菜单。首字母方案仅在头像组件内部作保底。

## 实施顺序

1. ① SOUL/MEMORY（人格注入 + 设置弹窗编辑 SOUL）
2. ② Git Memory（memory 仓库 + 自动 commit + 历史查看）
3. ⑤ 管理工具（extraTools + main Bot 注入）
4. ⑥ 像素头像（纯前端替换）

每步独立提交；e2e 补：SOUL 注入断言、memory commit 断言、bot_create 工具断言。

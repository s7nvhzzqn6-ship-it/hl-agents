# 多 Bot 协作

当前形态：默认一个主 Bot 面向用户；其他 Bot 都是可直接对话的普通 Bot，通过侧栏分组管理。系统不再有 sub / specialist 类型，也不再有结构化主从任务链。

## Bot 类型

- 主 Bot：默认 `main`，用户的主要对话入口。
- 其他 Bot：同样可直接对话，能力来自各自的工作区、模型、人格与工具配置；在侧栏按 `group` 分组展示。

Bot 身份在 `~/.hl/bots/<id>/bot.json`；运行设置在 `~/.hl/web/bots/<id>/settings.json`。每个 Bot 的 SOUL.md、记忆、知识库和私有笔记各自隔离。

## 协作方式

- `@`：在对话中提及另一个 Bot，可把消息转给它执行，结果回到当前对话。
- `bot_delegate`：所有 Bot 均可用，后台异步委派给另一个 Bot，完成后把结果回填到当前对话；不要等待或轮询。

`bot_delegate` 和 `@` 都不依赖任何角色档案或任务契约，只按 Bot 的名称、id 或别名定位目标。

## 工具

所有 Bot 都可使用：文件与命令工具、知识库工具、私有笔记 `note_write/read/list`、`bot_delegate`、`bot_list/create/configure`、挂载的模型能力与 code agent。默认主 Bot 额外拥有 `bot_list/create/configure` 等管理入口。

## 记忆边界

事实、历史检索和私有笔记按 Bot 隔离；`@` 与 `bot_delegate` 的结果会进入当前对话，但不会把另一个 Bot 的私有记忆合并进来。

定时任务指定某个 Bot 时，直接以该 Bot 的普通对话 Turn 执行，结果写入定时任务运行记录，见 [SCHEDULING.md](SCHEDULING.md)。

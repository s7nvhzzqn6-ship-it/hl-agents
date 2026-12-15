# Connectors

当前实现的是本地能力包安装器：把带 `connector.json` 的目录安装到本地，经信任后把工具注入 Bot runtime。它不是用户侧 OAuth 连接器，也没有内置第三方账号授权流程。

## 1. 安装

界面：左下角「全局设置 → 连接器」。安装来源支持 GitHub 仓库 / tree 子目录、通用 Git URL、zip 或 tar.gz 直链与本地目录；先预览清单，勾选信任确认后再安装。示例包在 `examples/connectors/windows-notify/`，也可把 `connector.json` 目录加入本地扫描目录。

清单文件 `connector.json` 描述 `id`、`title`、`kind`（`notify` / `stdio`）、`tools`（含 `inputSchema`、`risk`、可选 `hint`）与运行入口（`bridge.script` 等）。客户端不硬编码具体连接器标签，工具说明来自包自身清单。

安装与状态均在 `~/.hl/web/connectors/`：`installed/` 放受管包，`local/` 放本地扫描包，另有 `.snapshots/` 与 `manifest.json`（权限、启用状态、来源与快照）。

## 2. 信任与启用

安装后默认不启用：需要逐个点「信任此连接器」再启用。连接器会在本机执行清单声明的代码，等同于运行外部脚本。

Bot 配置 → 连接器用 `enabledConnectors` 选择该 Bot 可用的连接器；省略为全部启用，空数组为全部关闭。关闭后其工具不注入该 Bot 的 runtime；连接器工具同时受 `enabledTools` 约束。

## 3. 用于运行通知

定时任务与工作流可以在终态时把结果推送到通知通道。连接器通道由宿主直接调用包内工具（`connectorId` + `tool`），不内置邮件 / 飞书 / 钉钉 / Telegram 实现：需要哪种推送，就安装对应 connector 包并信任、启用它；邮件推送同样由用户自建 connector 承担。

模板变量：`{{event.kind}}`、`{{task.name}}`、`{{run.status}}`、`{{run.summary}}`、`{{run.error}}`、`{{workflow.name}}`、`{{step.label}}`，以及 `{{title}}`、`{{message}}`。模板只做字符串替换，不执行表达式。connector 通道的 `input` 可写 `vault://<id>/<key>` 引用，但必须把对应字段名列入 `secrets`；明文只在调用边界解析，不写入任务定义、运行记录或日志。

skill 通道通过指定 Bot 的 Turn 调用技能完成推送，属于非确定性通道，会消耗模型额度；连接器通道是确定性主通道。

测试：`tests/unit/connectors.test.ts`、`tests/e2e/connectors.test.ts`、`tests/unit/notifications.test.ts`。
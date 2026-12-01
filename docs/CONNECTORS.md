# Connectors

当前实现的是本地能力包安装器：把带 `connector.json` 的目录安装到本地，经信任后把工具注入 Bot runtime。它不是用户侧 OAuth 连接器，也没有内置第三方账号授权流程。

## 1. 安装

界面：左下角「全局设置 → 连接器」。可以安装本地目录，也可以预览远端清单后再确认。示例包在 `examples/connectors/windows-notify/`。

清单文件 `connector.json` 描述 id、标题、工具与运行入口。客户端不硬编码具体连接器标签，工具说明来自包自身清单。

安装与状态均在 `~/.hl/web/connectors/`：`installed/` 放受管包，`local/` 放本地扫描包。

## 2. 信任与启用

安装后默认不启用：需要逐个点「信任此连接器」再启用。连接器会在本机执行清单声明的代码，等同于运行外部脚本。

Bot 配置 → 连接器用 `enabledConnectors` 选择该 Bot 可用的连接器；省略为全部启用，空数组为全部关闭。关闭后其工具不注入该 Bot 的 runtime。

测试：`tests/unit/connectors.test.ts`、`tests/e2e/connectors.test.ts`。
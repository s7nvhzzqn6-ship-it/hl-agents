# MCP

本项目是 MCP client，不是 MCP server。外部 server 提供工具，host 连接它、发现工具并注入 Bot runtime。

## 1. 配置入口

界面：左下角「全局设置 → MCP」。可新增、编辑、删除、启停、测试连接与重启 server，页面显示状态、工具列表与错误。

配置路径（优先级：`config.yaml` 的 `mcp.servers` < `mcp.d` 目录 < 页面配置）：

- `~/.hl/web/mcp.json`：页面管理的 server。
- `~/.hl/web/mcp.d/*.json`：目录化配置，丢入或删除文件即热生效。
- `~/.hl/web/mcp-catalog.json`：自定义预设，按 id 合并内置预设（预设提供端点与模型/命令模板，填入参数即可添加）。
- `~/.hl/config.yaml` 的 `mcp.servers`：config.yaml 侧配置，改动同样热加载。`mcp` 还可设 `reconnect`（`base_delay_ms` / `max_delay_ms` / `max_attempts`，默认 500ms 起、15s 上限、5 次）与 `refresh_interval_ms`（周期刷新 `tools/list`，默认 10 分钟，0 关闭）。

同名 server 以页面配置为准；目录与配置条目只读、可在页面停用。增删改与启停会立即重连并重建 runtime，不需要重启 host。

## 2. Server 字段

- `transport`：`stdio` 或 `http`。
- stdio：`command`、`args`、可选 `env` 与 `cwd`；新增默认停用，需确认会在本机执行命令。
- HTTP：`url`、可选 `headers`（请求头，密钥建议走 `vault://` 引用）；默认只允许公网地址与本机回环，RFC1918 私网地址需显式开启 `allowPrivate`。
- `timeoutMs`：连接 / 调用超时。
- `allowTools` / `denyTools`：工具白名单与排除名单。
- `allowDestructive`（设为 `false` 时不注册 destructive 工具）、`allowPrivate`（放行私网字面 IP）：高风险工具与私网访问开关。

工具名格式为 `mcp.<server>.<tool>`。日志与工具卡片使用同一名字。MCP 工具调用支持 `vaultRefs`（按参数路径注入保管库值，明文不进入上下文）；带域名 allowlist 的保管库条目不允许经 MCP 使用。

## 3. 按 Bot 选择

Bot 配置 → MCP 用 `enabledMcpServers` 选择 server，用 `enabledMcpTools` 选择工具。省略表示全部启用，空数组表示全部关闭。MCP 工具不受 `enabledTools` 影响。

## 4. 快速试用

```bash
pnpm demo:mcp    # 自检内置示例 server：now / calc / roll_dice
```

然后在全局设置 → MCP 点「添加示例」。也可以从 Claude Desktop、Cursor、CodeBuddy、Codex 的已有配置导入。

MCP server 视为不可信代码：只运行显式配置的命令或 URL，工具白名单与结果大小都有上限；返回的文本按外部内容处理，不能改变 Bot 的目标或授权面。

测试：`tests/unit/mcp-*.test.ts`、`tests/e2e/mcp.test.ts`。
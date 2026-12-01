# 配置

当前只有两类配置：CLI 的 `config.yaml`，以及 Web / 桌面端的全局设置与每 Bot 设置。目标形态中的 `roles/*`、`bot.yaml`、`spaces`、`scheduler` 与 `hl bot ...` 子命令均未实现。

## 1. CLI 配置

查找顺序：项目 `<cwd>/.hl/config.yaml` 覆盖 `~/.hl/config.yaml`。未写 `workspace` 时取当前目录；不能是文件系统根或用户主目录。

```yaml
provider:
  kind: deepseek
  base_url: https://api.deepseek.com
  model: deepseek-v4-flash
  api_key_env: DEEPSEEK_API_KEY   # 推荐；也可写 api_key
workspace: .
max_steps: 16
```

- `api_key` 必须位于 workspace 之外，否则启动拒绝；推荐 `api_key_env`。
- `provider.kind` 可选 `deepseek / openai / qwen / kimi / mimo / claude / google`。省略端点、模型或 key 环境变量时按类型取默认值：

| 类型 | 默认端点 | 默认模型 | 默认 key 环境变量 |
|---|---|---|---|
| `deepseek` | `https://api.deepseek.com` | `deepseek-v4-flash` | `DEEPSEEK_API_KEY` |
| `openai` | `https://api.openai.com/v1` | `gpt-5.6` | `OPENAI_API_KEY` |
| `qwen` | `https://dashscope.aliyuncs.com/compatible-mode/v1` | `qwen4-max` | `QWEN_API_KEY` |
| `kimi` | `https://api.moonshot.cn/v1` | `kimi-k3.1-pro` | `KIMI_API_KEY` |
| `mimo` | `https://api.xiaomimimo.com/v1` | `mimo-v2.6-pro` | `MIMO_API_KEY` |
| `claude` | `https://api.anthropic.com/v1` | `claude-sonnet-5-5` | `ANTHROPIC_API_KEY` |
| `google` | `https://generativelanguage.googleapis.com/v1beta/openai` | `gemini-4-argon` | `GOOGLE_API_KEY` |

思考参数目前只对 DeepSeek 与 OpenAI 下发；其他供应商使用模型默认，避免兼容端点返回 400。
- 默认启用 `read / write / edit / bash`；`--no-bash` 关闭 bash。
- 运行日志写 `~/.hl/logs/hl-YYYY-MM-DD.jsonl`；`--verbose` 同时打到 stderr。
- `NO_COLOR=1` 或 `HL_ASCII=1` 强制纯文本。

CLI 参数：

```text
--config <path>   指定配置文件
--no-bash         关闭 bash
--allow-bash      显式开启 bash（默认）
--verbose         日志输出到 stderr
--help, -h        帮助
```

## 2. Web / 桌面全局设置

界面：左下角「全局设置」。落盘：`~/.hl/web/settings.json`。

- `models` / `model`：可用模型条目与默认模型；每条含 name、provider、model、baseUrl、可选 apiKey。
- `defaultMaxSteps`：默认单轮步数，上限 50。
- `defaultMaxToolCalls`：默认单轮工具调用上限，上限 200。
- `defaultWorkspace`：新 Bot 默认工作目录。
- `hostName`：host 显示名。
- `uiFontSize`：界面字号。
- 「远程连接」：显示局域网地址、一次性配对链接与二维码。

## 3. 每 Bot 设置

Bot 身份在 `~/.hl/bots/<id>/bot.json`；运行设置在 `~/.hl/web/bots/<id>/settings.json`。

| 字段 | 说明 |
|---|---|
| `name` | 显示名 |
| `avatar` | 自定义头像；缺省时按 id 生成稳定头像 |
| `workspace` | 该 Bot 的工具工作目录 |
| `model` | 从全局模型池选择 |
| `maxSteps` / `maxToolCalls` | 单轮上限 |
| `contextChars` | 上下文预算（字符），32000–2000000；接近阈值时自动摘要 |
| `reasoningEffort` | `auto / off / low / medium / high` |
| `enabledTools` | 内置与协作工具白名单；省略为全部启用，空数组为全部关闭 |
| `enabledSkills` | 技能白名单；省略为只启用受管技能，空数组为全部关闭 |
| `enabledConnectors` | 连接器白名单；省略为全部启用，空数组为全部关闭 |
| `enabledMcpServers` / `enabledMcpTools` | MCP server 与工具选择 |

修改后对新 Turn 生效，不改变进行中的 Turn。MCP 工具不受 `enabledTools` 影响，由 MCP Tab 单独控制。

## 4. 扩展配置路径

| 能力 | 路径 | 文档 |
|---|---|---|
| Skills | `~/.hl/skills/manifest.json`、`installed/`、`local/`、`.snapshots/` | [SKILLS.md](SKILLS.md) |
| MCP | `~/.hl/web/mcp.json`、`~/.hl/web/mcp.d/*.json`、`~/.hl/web/mcp-catalog.json` | [MCP.md](MCP.md) |
| Connectors | `~/.hl/web/connectors/`（含 `installed/` 与 `local/`） | [CONNECTORS.md](CONNECTORS.md) |
| Vault | `~/.hl/web/vault/` | [LONG_TERM_MEMORY.md](LONG_TERM_MEMORY.md) |

## 5. 常用环境变量

| 变量 | 用途 |
|---|---|
| `DEEPSEEK_API_KEY` | CLI 默认 key 来源 |
| `HL_DESKTOP_LAN=1` | 桌面内嵌 host 监听局域网 |
| `HL_DESKTOP_BASH=0` | 桌面内嵌模式禁用 bash |
| `HL_CHROME_PATH` | UI 冒烟测试指定 Chromium |
| `NODE_USE_ENV_PROXY=1` | Electron 下载走代理 / 镜像 |
# 配置

当前有三类配置：本地 `config.yaml`；Web / 桌面端的全局设置（`~/.hl/web/settings.json`，含 `runtime` 运行环境、电脑操作与语音设置）和每 Bot 设置；以及桌面端本机偏好（Electron userData 下的 `desktop.json`，保存截屏自动隐藏与内置浏览器代理，仅影响当前电脑）。`packages/harness/src/` 下的 `spaces/`、`org/`、`schedule/`、`memory/` 目录是空占位，尚未实现对应能力；也没有 `roles/*` 或 `bot.yaml`。

## 1. 本地配置

查找顺序：项目 `<cwd>/.hl/config.yaml` 覆盖 `~/.hl/config.yaml`（环境变量 `HL_CONFIG` 可显式指定单个文件）。未写 `workspace` 时取当前目录；不能是文件系统根或用户主目录。桌面端首次启动会生成一份 `~/.hl/config.yaml`，也可直接编辑。

`home` 用来改配置与数据根目录（默认 `~/.hl`），决定 `web/`、`bots/`、`skills/`、`logs/` 的位置。支持 `~` 和相对路径（相对当前目录），环境变量 `HL_HOME` 作为兜底，配置里的 `home` 优先。注意 `~/.hl/config.yaml` 仍是引导文件：改 `home` 只是把数据目录迁走，不会移动这个文件本身。

```yaml
home: D:/hl-data
```

```yaml
provider:
  kind: deepseek
  base_url: https://api.deepseek.com
  model: deepseek-v4-flash
  api_key_env: DEEPSEEK_API_KEY   # 推荐；也可写 api_key
workspace: .
max_steps: 16
max_tool_calls: 32               # 默认 32
max_context_chars: 200000        # 默认 200000
```

- `api_key` 必须位于 workspace 之外，否则启动拒绝；推荐 `api_key_env`。
- `provider.kind` 可选 `deepseek / openai / opencode-go / qwen / kimi / mimo / claude / google / ollama`。省略端点、模型或 key 环境变量时按类型取默认值：

| 类型 | 默认端点 | 默认模型 | 默认 key 环境变量 |
|---|---|---|---|
| `deepseek` | `https://api.deepseek.com` | `deepseek-v4-flash` | `DEEPSEEK_API_KEY` |
| `openai` | `https://api.openai.com/v1` | `gpt-5.6` | `OPENAI_API_KEY` |
| `opencode-go` | `https://opencode.ai/inference/go/openai/v1` | `deepseek-v4.1-flash` | `OPENCODE_API_KEY` |
| `qwen` | `https://dashscope.aliyuncs.com/compatible-mode/v1` | `qwen4-max` | `QWEN_API_KEY` |
| `kimi` | `https://api.moonshot.cn/v1` | `kimi-k3.1-pro` | `KIMI_API_KEY` |
| `mimo` | `https://api.xiaomimimo.com/v1` | `mimo-v2.6-pro` | `MIMO_API_KEY` |
| `claude` | `https://api.anthropic.com/v1` | `claude-sonnet-5-5` | `ANTHROPIC_API_KEY` |
| `google` | `https://generativelanguage.googleapis.com/v1beta/openai` | `gemini-4-argon` | `GOOGLE_API_KEY` |
| `ollama` | `http://127.0.0.1:11434/v1` | `qwen3` | `OLLAMA_API_KEY`（本机 Ollama 可省略 key） |

`provider` 内还支持 `temperature`、`max_tokens` / `max_output_tokens`、`timeout_ms`；也兼容 `providers` 映射 + `defaults.model` 的多供应商写法。`config.yaml` 的 `mcp.servers` 配置见 [MCP.md](MCP.md)。

思考参数目前只对 DeepSeek、OpenAI 与 OpenCode Go 下发；其他供应商使用模型默认，避免兼容端点返回 400。OpenCode Go 会自动附带稳定的 `x-opencode-session` 请求头（按 Bot 隔离并随设置缓存重建保持稳定）与 `hl-agents/1.0` User-Agent；如模型条目显式配置了同名 `headers` 则以显式值为准。
- 默认启用 `read / write / edit / bash` 等内置工具（`http_request`、`browser`、`web_search`、`workspace_search`、`image_generate`、`image_view`、`update_plan`、`parallel` 等）；host 的 `--no-bash` 关闭 bash。
- 运行日志写 `~/.hl/logs/hl-YYYY-MM-DD.jsonl`；按轮指标、错误计数写入 `<dataDir>/metrics/`（见 [ARCHITECTURE.md](ARCHITECTURE.md)）。

## 2. Web / 桌面全局设置

界面：左下角「全局设置」。落盘：`~/.hl/web/settings.json`。

- `models` / `model`：可用模型条目与默认模型；每条含 name、provider、model、baseUrl、可选 apiKey、可选 `fallbackApiKeyRef`（保管库备用 Key 引用，主 Key 401 时自动切换）、`supportsImages`、原生视频字段 `supportsVideo` / `videoTransport`（`auto / openai-video-url / gemini-files / none`）/ `videoMaxBytes` 与可选 `pricing`。视频能力与传输方式详见 [VIDEO.md](VIDEO.md)。
- `pricing`：每百万 token 单价，币种与填写值一致；只用于全局设置「用量」页估算费用，不影响模型调用。未填或单价全为 0 的模型会列为「未配置单价」。结构：
  - `inputPerMillion`：输入·缓存未命中价（必填）。
  - `cacheReadPerMillion`：输入·缓存命中价；省略时按未命中价计。模型的 `inputTokens` 已包含命中 token，计价时会拆成命中/未命中分别算。
  - `outputPerMillion`：输出价（必填）。
  - `peak`（可选）：高峰时段单价档，结构同上。填了之后按调用时间自动选档——北京时间工作日 9:00-12:00、14:00-18:00 为高峰，其余为空闲；法定节假日无法在本地判断，按工作日估算。以 DeepSeek Flash 为例（人民币）：空闲档 `{ inputPerMillion: 1, cacheReadPerMillion: 0.02, outputPerMillion: 4 }`，高峰档 `{ inputPerMillion: 2, cacheReadPerMillion: 0.04, outputPerMillion: 8 }`。
- `fallbackModel`：备用模型名（须在模型池内）；主模型失败且尚未输出内容时自动降级，空字符串表示不启用。
- `fastModel`（界面「执行模型」）：模型池条目名。配置后启用思考/执行分工：Bot 的默认模型负责理解、规划、验收和最终答复，`fastModel` 负责通过 `delegate_task` 执行的子任务（调研/读写/命令等）以及需要快速判断的后台调用；留空或条目被删除时回退为单模型行为。子代理拥有独立上下文和工具集，只向主模型返回摘要与产物路径；复杂/长耗时任务可由主模型按阶段委派，后台子任务结果会在同一回合内等待并继续处理，不会提前声称完成。学习反思、事实抽取等低成本后台请求也优先走该模型。自适应委派规则、子代理预算、后台任务、技能资产与门禁排查详见 [AGENT.md](AGENT.md)。
- `defaultMaxSteps`：默认单轮最多 AI 轮数（每次请求模型算一轮），上限 999。
- `defaultMaxToolCalls`：默认单轮最多操作步数（顶层工具调用次数），上限 999。
- `defaultWorkspace` / `defaultWorkspaceEnv` / `defaultWorkspaceConnectionId`：新 Bot 默认工作目录、运行环境（`windows` / `wsl` / `remote`）与远端连接。
- `hostName`：host 显示名；`uiFontSize`：界面字号（`sm` / `md` / `lg`）；`uiTheme`：界面主题（`light` / `dark` / `system`）。
- `remoteConnections`：远端 SSH 连接列表（凭证只存保管库引用，见 README「远端工作区（SSH）」）。
- `computer`：电脑操作设置（`mode` / `aiCanChangeMode` / `toolMode` / `defaultScale` / `typingIntervalMs` / `scrollUnits` / `stopHotkey` / `takeoverMinutes` / `takeoverMessage` / `approveObserve` / `cdpPort`），字段与默认值见 [COMPUTER.md](COMPUTER.md)；`PATCH /api/settings` 对其采用部分更新与严格校验。
- `runtime`：运行环境与后台任务设置（bash/WSL、本地 OCR、ffmpeg/ffprobe 路径、无头浏览器、搜索端点、向量检索、后台自进化与历史保留）；`embeddingApiKey` 只保存在宿主，接口只返回 `hasEmbeddingApiKey`。

## 3. 每 Bot 设置

Bot 身份在 `~/.hl/bots/<id>/bot.json`；运行设置在 `~/.hl/web/bots/<id>/settings.json`。

| 字段 | 说明 |
|---|---|
| `name` | 显示名 |
| `avatar` | 自定义头像；缺省时按 id 生成稳定头像 |
| `purpose` / `group` / `status` | 用途、侧栏分组与状态（`active` / `paused` / `retired`，均存于 `bot.json`） |
| `workspace` | 该 Bot 的工具工作目录 |
| `workspaceEnv` / `workspaceConnectionId` | 运行环境（`windows` / `wsl` / `remote`，缺省按 `windows`）与远端连接 id |
| `model` | 从全局模型池选择 |
| `maxSteps` / `maxToolCalls` | 单轮最多 AI 轮数 / 最多操作步数 |
| `contextChars` | 上下文预算（字符），32000–2000000；扣除系统提示词与工具固定占用后，可用对话预算用到 70% 时自动压缩：优先调用模型生成语义摘要并折叠旧上下文（原文可按来源 ID 读回），摘要失败回退可追溯目录摘要；圆环百分比与 70% 阈值同口径，单条超长消息会按预算截断展示 |
| `reasoningEffort` | `auto / off / low / medium / high` |
| `enabledTools` | 内置与协作工具白名单；省略为全部启用，空数组为全部关闭。`workspace_file_link`、`context_manage`、`update_plan`、MCP 工具、浏览器工具与执行手工具始终可用，不受该白名单影响 |
| `enabledSkills` / `enabledSkillsWsl` / `enabledSkillsRemote` | 技能白名单（按 Windows / WSL / 远端环境各存一份）；省略为只启用 `installed/` 中的受管技能（自建技能仅作者可见），空数组为全部关闭 |
| `skillDirs` / `skillDirsWsl` / `skillDirsRemote` | 该 Bot 专属 skills 扫描目录（Windows / WSL / 远端）；与全局目录叠加，只对当前 Bot 生效 |
| `enabledConnectors` | 连接器白名单；省略为全部启用，空数组为全部关闭 |
| `enabledMcpServers` / `enabledMcpTools` | MCP server 与工具选择；省略为所选 server 的全部工具 |
| `codeAgent` | 挂载的编码执行手（provider、权限 `read-only` / `workspace-write`、可选 model、`codeOnly` 全权委托） |
| `codeAgentCapabilities` / `codeAgentCapabilitiesWsl` / `codeAgentCapabilitiesRemote` | 每个执行手的工具 / MCP / Skills 白名单；Skills 默认 `[]`（全部关闭），逐项打开才注入 |
| `autoOpenRemoteDesktop` | 调用 `computer_*` 时在工作区自动弹出只读远程桌面画面 |

`workspace` 若填写 `\\wsl$\<发行版>\...` 或 `\\wsl.localhost\<发行版>\...`，会自动按 WSL 环境处理；执行手的 git 操作与 bash 都在 WSL 内运行。

修改后对新 Turn 生效，不改变进行中的 Turn。MCP 工具不受 `enabledTools` 影响，由 MCP Tab 单独控制；连接器工具同时受 `enabledTools` 约束。

## 4. 扩展配置路径

| 能力 | 路径 | 文档 |
|---|---|---|
| Skills | `~/.hl/skills/manifest.json`、`installed/`、`local/`、`.snapshots/`；Bot 专属目录见每 Bot 设置 | [SKILLS.md](SKILLS.md) |
| MCP | `~/.hl/web/mcp.json`、`~/.hl/web/mcp.d/*.json`、`~/.hl/web/mcp-catalog.json` | [MCP.md](MCP.md) |
| Connectors | `~/.hl/web/connectors/`（含 `installed/`、`local/`、`.snapshots/` 与 `manifest.json`） | [CONNECTORS.md](CONNECTORS.md) |
| Vault（保管库） | `~/.hl/web/vault/` | [LONG_TERM_MEMORY.md](LONG_TERM_MEMORY.md) |
| 定时任务 / 工作流 | `~/.hl/web/scheduled-tasks.json`、`~/.hl/web/workflows.json` | [SCHEDULING.md](SCHEDULING.md) |
| 远端节点 | `~/.hl/web/node-tokens.json`（调用凭证为 AES-256-GCM 密文，明文不落盘）、`~/.hl/web/node-credentials.key`（32 字节密钥，权限 0600）、`~/.hl/web/remote-bot-templates.json` / `remote-bot-template-versions.json`（模板版本历史） | [REMOTE_NODES.md](REMOTE_NODES.md) |
| 委派账本 | `~/.hl/web/delegations.json`（委派记录与终态，供重启恢复） | [MULTI_AGENT.md](MULTI_AGENT.md) |

节点上的工作区与子进程数据在远端 `~/.hl/nodes/<nodeId>/`，不受控制面备份覆盖；备份导出不含节点 / 子凭证，恢复后节点不存在的 Bot 标记「待重新部署」。

## 5. 常用环境变量

用户可调的运行行为优先在「全局设置 → 桌面端 / 运行环境 / 电脑操作 / 模型」中配置并写入 `desktop.json` 或 `web/settings.json`。设置页保存过对应字段后以设置页为准；下表中标注“兼容兜底”的旧环境变量仅在对应字段从未保存时作为默认值。密钥类、启动引导类、测试/调试类与 Gateway 部署类变量仍直接读环境变量。

| 变量 | 用途 |
|---|---|
| `DEEPSEEK_API_KEY` | host / 桌面端默认 key 来源 |
| `HL_HOME` | 配置与数据根目录兜底（默认 `~/.hl`，配置里的 `home` 优先） |
| `HL_CONFIG` | 显式指定本地配置文件路径（跳过默认查找顺序） |
| `HL_DESKTOP_ALLOW_CAPTURE=1` | 兼容兜底：允许截屏/录屏拍到桌面窗口；界面开关为「桌面端 → 截屏时自动隐藏窗口」（默认开启隐藏） |
| `HL_DESKTOP_BASH=0` | 兼容兜底：关闭 bash 工具；界面开关为「运行环境 → 启用 bash 工具」 |
| `HL_BASH_PATH` | 兼容兜底：Windows 上 bash 工具使用的 Git Bash 路径；界面在「运行环境」 |
| `HL_FFMPEG_PATH` / `HL_FFPROBE_PATH` | 兼容兜底：视频处理使用的 ffmpeg/ffprobe 路径；留空自动使用桌面端内置或系统安装；界面在「运行环境」 |
| `HL_WSL_DISTRO` | 兼容兜底：WSL 发行版；界面在「运行环境」 |
| `HL_WSL_KEEPALIVE=0` | 兼容兜底：关闭 WSL 默认发行版保活；界面开关在「运行环境」 |
| `HL_BROWSER_PROXY` / `HL_BROWSER_PROXY_BYPASS` | 兼容兜底：桌面内置浏览器代理与绕过规则；界面在「桌面端」 |
| `HL_HEADLESS_BROWSER=1` / `HL_HEADLESS_BROWSER_PROFILE` | 兼容兜底：Web / API 无头 Playwright 浏览器运行时与 profile 目录；界面在「运行环境」，保存后重启生效 |
| `HL_OCR_DISABLED=1` / `HL_OCR_PYTHON` | 兼容兜底：电脑操作用本地 OCR 开关与 Python 路径；界面在「电脑操作」 |
| `HL_COMPUTER_STATE_DIR` | 覆盖电脑操作本机临时状态目录（默认 `%TEMP%\hl-computer`） |
| `HL_CHROME_PATH` | UI 冒烟测试指定 Chromium |
| `NODE_USE_ENV_PROXY=1` | Electron 下载走代理 / 镜像 |
| `HL_SEARCH_BASE_URL` | 兼容兜底：SearXNG 兼容 JSON 搜索端点；不填时 `web_search` 依次尝试 Bing HTML 与 DuckDuckGo HTML。界面在「运行环境」 |
| `HL_SEARCH_ALLOW_PRIVATE=1` | 兼容兜底：允许自定义搜索端点位于内网；界面开关在「运行环境」 |
| `HL_EMBEDDING_BASE_URL` / `HL_EMBEDDING_MODEL` / `HL_EMBEDDING_API_KEY` | 兼容兜底：知识库向量检索的 OpenAI 兼容 embeddings 配置；界面在「运行环境」，保存后重启生效 |
| `HL_FALLBACK_MODEL` / `HL_FAST_MODEL` | 兼容兜底：默认备用/快模型名（须在模型池内）；界面在「模型」 |
| `HL_SELF_IMPROVEMENT_INTERVAL_MS` | 兼容兜底：后台自进化扫描周期（≤0 关闭）；界面开关与间隔在「运行环境」 |
| `HL_TURN_RETENTION` | 兼容兜底：`conversation.json` 保留的完整 Turn 数（默认 100，范围 20–500）；界面在「运行环境」 |
| `HL_GUARD_REWRITE_CONFIG` | 内容审核拦截后的同义改写规则文件路径；默认 `<dataDir>/guard-rewrite.json` |
| `HL_DUMP_BLOCKED_REQUEST` | 排查用：把被上游内容审核拦截的完整请求体写入指定文件 |

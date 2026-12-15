# 编码执行手

执行手是挂在单个 Bot 上的外部编码代理（pi / CodeBuddy）。它与 Bot 共享工作区，但会话、运行记录和占用状态由宿主隔离管理。

## 启用与配置

- 在 Bot 配置 → **编码助手** 标签选择 provider，并设置权限 `read-only` 或 `workspace-write`；支持 `工作区环境` 对应的 Windows / WSL / 远端三套安装与凭据（远端安装到 `~/.hl/code-agents`）。
- provider 必须先安装并通过状态探测；每个 Bot 独立保存配置，全局执行手配置（在配置弹窗里修改）保存默认值、超时（任务超时 30–7200 秒、空闲超时 30–1800 秒）、认证方式与凭据引用，落在 `~/.hl/web/code-agents/configs/<provider>.json`。
- 模型优先级：Bot 端执行手模型 > Bot 自己的模型（仅 pi，会做模型名映射，如 `deepseek-v4-flash` → `deepseek-flash`）> 执行手全局默认；模型变化后不会续用旧会话。
- workspace 不是 Git 仓库时会自动初始化；同一 workspace 同时只允许一个执行手任务，重复派活返回 `BUSY`。

## 工具与提示词策略

- 挂执行手后仍保留 `read / write / edit / bash`，不做代码层强制移除。
- 角色提示词引导模型：写代码、改代码、跑构建或测试等编码任务优先通过 `code_task` 派给执行手并验收改动清单。
- `codeOnly`（全权委托给执行手）只停止注入 Skills / MCP / 连接器，并强化提示词；内置读写工具仍在。
- `code_redirect` 当前不支持运行中追加指令，需要先 `code_cancel` 再重新 `code_task`。

## 会话与日志

- 会话记录：`~/.hl/web/code-agents/<botId>/session.json`；运行日志按 provider 合并为 `pi.log` / `codebuddy.log`（自动轮转，保留主日志与历史分片），包含完整任务 brief。也可在「全局设置 → 运行日志 → 执行手日志」或通过 `host_logs`（`source=code`）查看。
- 「会话」面板可接管当前执行手进程直接交互；关闭面板会自动退出接管并释放 workspace。
- 接管期间 `code_task` 返回 `BUSY`；有存活客户端的超时任务同样不允许接管。

## 数据边界

- API Key 写入 Vault（保管库），配置只保存引用，不落明文。
- 执行细节留在运行日志，不进入用户记忆或知识库；只有结论、改动文件和摘要回填到对话。

相关实现：`packages/code-agents/src`、`packages/host/src/manager/code-agent-api.ts`、`packages/client/src/ui/code-agent-panel.tsx`、`packages/client/src/ui/code-agent/config-dialog.tsx`。

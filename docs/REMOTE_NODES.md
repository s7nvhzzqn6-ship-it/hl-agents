# 远端节点与执行器协议

本项目的「远端 Bot 部署」采用**控制面 + 节点 agent + 每 Bot 独立子进程**三级模型。AgentRuntime、模型调用、上下文 / 记忆 / 学习、审批与计划全部留在控制面；远端只提供受控工具执行与工作区文件系统 RPC。这样模型密钥不下发、不落盘，事件顺序与去重由控制面统一掌管。

## 架构

- **控制面（host）**：运行 AgentRuntime 与全部领域能力；按 `deployment.ownerNodeId` 把工具与文件操作路由到节点。`NodeExecutorClient` 经 SSH 隧道（或直连 endpoint）访问节点 agent；`NodeExecutorWorkspaceFs` 实现 harness 的 `WorkspaceFs`，让 read/write/edit/workspace_search 等工具透明访问远端工作区。
- **节点 agent**（`remote-node-agent.ts`，下发为 `node-agent.mjs`）：常驻远端，监听 `127.0.0.1`，为每个绑定该节点的 Bot 用 `child_process.spawn` 拉起一个独立子进程（身份 `botId`），管理目录 / 端口 / 日志 / 重启 / 凭证。支持 desired-state reconcile（`/v1/state`）、drain、配置热更新与双凭证轮换。
- **Bot 子进程**（`remote-agent-worker.ts`，下发为 `agent-worker.mjs`）：纯执行器，只提供工具与 FS RPC，不含模型 Provider / 会话 / 记忆。每个进程独立目录 `~/.hl/nodes/<nodeId>/bots/<botId>/`、独立端口、独立凭证、独立日志。

一个节点可承载多个 Bot；进程级隔离是故障 / 资源隔离，不是对抗性安全隔离（同一 SSH 用户下进程可读同主机文件）。因此**节点按租户归属，本轮禁止跨租户共享同一节点**。

## 协议

所有端点经节点调用凭证（invokeCredential）Bearer 鉴权，恒定时间比较，body 大小上限 4MB。控制面只经 SSH 隧道或显式 HTTPS endpoint 访问，节点与子进程默认只监听回环地址。

### 节点 agent（`/v1/...`）

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/health` | 节点与子进程状态、协议版本、维护 / drain 标记 |
| GET | `/v1/state` | desired state 汇总，供控制面 reconcile |
| PATCH | `/v1/config` | 维护 / drain / 配额 / 允许根目录 / 凭证轮换 |
| POST | `/v1/bots/:botId/ensure` | 创建或更新该 Bot 子进程（下发 workspace / 凭证 / 模板） |
| POST/GET | `/v1/bots/:botId/start\|stop\|restart\|logs\|health` | 子进程生命周期与日志 |
| POST | `/v1/bots/:botId/tools/exec` | 转发受控工具调用到子进程 |
| POST | `/v1/bots/:botId/exec` | 转发命令执行（bash 工具） |
| POST | `/v1/bots/:botId/fs` | 转发工作区 FS RPC |

### Bot 子进程执行器

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/health` | `protocolVersion:2`、`executor:true`、`tools[]` |
| POST | `/tools/exec` | `{ tool, input, workspace, timeoutMs? }` → `ToolResult`，工具含 bash/read/write/edit/list |
| POST | `/exec` | `{ command, cwd, timeoutMs?, env? }` → 命令结果（供 bash 工具路由） |
| POST | `/fs` | `{ op, path, ... }` → `WorkspaceFs` 对应的 FS RPC（stat/lstat/realpath/readFile/writeFile/readdir/mkdir/rename/rm/chmod/isDirectory） |

工作区路径必须在允许根目录内，且不能指向节点内部目录 `~/.hl/nodes`；工具内相对路径用 `path.relative` 校验，防止 `/ws` 与 `/ws-evil` 前缀绕过。命令与工具都有超时、输出上限与取消（AbortSignal）。

## 部署与运维

- 节点创建：`POST /api/nodes/deploy` 经 SSH 下发节点 agent、worker bundle 与模板，探活后登记。
- Bot 部署：`POST /api/bots/:id/deploy { nodeId, workspace, templateId }`，在节点上 ensure 出独立子进程；`undeploy` 停止并移除子进程与凭证。
- 节点编辑：`PATCH /api/nodes/:id` 可改名称 / 描述 / 标签 / 最大 Bot 数 / 每 Bot 内存 / 允许根目录 / 维护模式，按需下发节点 agent 并记录审计（操作者、前后值）。
- 运维：`POST /api/nodes/:id/drain|undrain|probe|state`、`GET/POST /api/nodes/:id/agent/versions|upgrade|rollback`、节点与 Bot 级 `credentials/rotate`（双凭证过渡，零停机）。
- 模板版本化：模板保存生成单调版本快照并保留历史；`GET /api/remote-bot-templates/:id/impact` 预览受影响 Bot 与差异，`apply` 批量滚动更新，`rollback` 回滚；Bot 记录 `appliedTemplateVersion` 与同步状态。
- 每个已部署 Bot 都记录 `appliedTemplateVersion`；模板变更默认 `whenIdle`/`rolling`，不会在执行中禁用正在使用的工具。

## 安全边界

- 节点凭证与 Bot 子凭证分离，控制面只存哈希 / 加密密文（`node-tokens.json` 不含明文，密钥单独文件）；节点侧双凭证过渡期内旧凭证仍有效，TTL 后失效。
- SSH 可配置 `hostFingerprint` 严格校验主机公钥；控制面经 `forwardOut` 把节点回环端口映射到本地，避免明文暴露到公网。
- 跨租户 Bot 路由、节点归属、部署与管理端点均有授权校验；缺失凭证 / 过期会话一律 401。
- 节点上的工作区与子进程数据不受控制面备份覆盖；备份导出不含节点 / 子凭证，恢复后节点不存在的 Bot 标记「待重新部署」。

## 故障与恢复

- 节点离线 / 子进程崩溃：回合统一落盘为失败 turn（错误码 `NODE_OFFLINE` / `NODE_PROCESS_DOWN`），用户消息不丢，可在任务中心重试。
- 子进程异常退出由节点 agent 指数退避重启，超过上限标 `crashed` 并上报；重启不影响同节点其它 Bot。
- agent 重启不杀运行中的 Bot 子进程，而是重新发现并接管；控制面定时按 desired state reconcile 漂移。
- 协议版本不兼容时控制面拒绝派发并提示重新部署；旧协议（fabric 长轮询）已移除。

详见 `docs/111.txt` 的方案背景与各阶段验收点。

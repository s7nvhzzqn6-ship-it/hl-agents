# MCP 客户端

> 本项目是 MCP **client**，不是 MCP server。
> MCP server 是外部工具进程/服务；harness 连接它、发现工具、调用工具。

## 1. 两个角色

| 角色 | 是谁 | 例子 |
|---|---|---|
| MCP server | 外部进程或服务，暴露 tools / resources / prompts | filesystem、飞书、GitHub、数据库 |
| MCP client | 本项目的 harness | 连接 server，把工具注册给 agent |

- 我们不实现 server，也不对外暴露 MCP 协议。
- 需要接新系统时，优先找现成 server；没有就单独写一个 server，不塞进 harness。

## 2. 配置

~~~yaml
mcp:
  servers:
    filesystem:
      transport: stdio
      command: npx
      args: ["-y", "@modelcontextprotocol/server-filesystem", "/path"]
      timeout_ms: 30000
    remote:
      transport: http
      url: https://mcp.example.com/mcp
      headers: { "X-Client": "hl" }
      timeout_ms: 30000
~~~

- 传输：stdio 与 Streamable HTTP。
- 密钥只写环境变量引用，配置与日志不出现明文。

## 2.1 Bot 内 MCP 工具开关（2026-11-29）

- Web 只在 **Bot 配置 → MCP** Tab 展示该 Bot 可见的 MCP 工具（`mcp.<server>.<tool>`），按 server 分组、逐个开关，写入 `enabledTools`；关闭后该 Bot 的 runtime 不再注册它，下一个 Turn 生效。
- MCP server 仍由 `~/.hl/config.yaml` 的 `mcp.servers` 配置；当前不提供 Web 端 server 管理入口。
- 管理页代码保留在 `packages/client/src/ui/mcp-panel.tsx`（未挂载）；后端 `/api/mcp/*` 与 `~/.hl/web/mcp.json` 合并逻辑也保留，`config.yaml` 仍是主配置来源。
- 若存在 `~/.hl/web/mcp.json`，与 `config.yaml` 同名时页面配置优先；新增 stdio 默认停用，stdio 保存/测试需要确认会在本机执行命令。

### 配置项补充

| 字段 | 说明 |
|---|---|
| `allow_private` | http transport 额外放行 RFC1918 字面 IP；loopback 始终允许，`169.254/16`（metadata）始终拒绝 |
| `allow_destructive` | `false` 时不注册带 `destructiveHint` 的工具；省略保持注册并标记 risk |
| `mcp.reconnect` | `base_delay_ms` / `max_delay_ms` / `max_attempts` |
| `mcp.refresh_interval_ms` | 周期 `tools/list` 刷新；0 关闭 |

## 3. 连接与生命周期

- 懒连接：首次列工具或首次调用时启动。
- 启动后调用 initialize → tools/list，缓存工具 schema。
- server 崩溃（stdio）：标记 down 并按指数退避后台重连（默认 500ms 起、上限 15s、最多 5 次；可用 `mcp.reconnect` 配置调整）；重连成功后重新 tools/list 并刷新缓存。期间工具调用返回明确错误。
- 周期刷新：默认每 10 分钟重新 tools/list，server 侧工具增删/上下线自动反映到注册表（可配 `refreshIntervalMs`，0 关闭）；stdio 只在子进程存活时刷新，避免反复拉起崩溃进程。
- http 传输：POST JSON-RPC 到 endpoint，接受 JSON 或 SSE 响应；`Mcp-Session-Id` 保持会话，404 会话失效时自动重新握手并重试一次；close 时按规范 DELETE 会话。
- 次数用尽后停止后台重连，但下一次工具调用仍会惰性尝试重连。
- 主动 close 不触发重连，等待中的重连定时器会被取消。
- daemon 退出时关闭所有连接，避免僵尸进程。

## 4. 工具映射

- 内部名：mcp.{server}.{tool}，例如 mcp.filesystem.read_file。
- server 提供的 JSON Schema 原样转成内部 ToolSchema，不二次改写。
- 冲突：server 名重复直接拒绝启动；同一 server 内工具重名按后注册覆盖并告警。
- **只有一套名字**：配置、日志、审计、模型看到的都是内部名，不存在第二套导出名。

## 4.1 vaultRefs：凭证注入到工具参数

- MCP 工具的 inputSchema 会附加一个可选的 `vaultRefs` 属性：
  `[{ ref: "vault://<id>", arg: "credentials.token", prefix?: "Bearer " }]`。
- 宿主在执行边界解析引用，按 `arg` 的点分路径把 secret 写进工具参数；server 收到的参数里没有 `vaultRefs`。
- 权限与 bash/http 相同：凭证 `ownerBotId` 必须匹配当前 Bot；专助手还要求 ref 出现在当前任务 materials 中。
- 工具返回结果对 secret 及其 URL 编码/Base64 变体做 `[REDACTED]`；审计只记录 bot、ref、arg、purpose 与 taskId。
- `arg` 路径最多 4 层，禁止 `__proto__` 等原型键；路径不存在时会创建中间对象。

## 5. 调用与结果

- 结果 content 块转成 ToolResult.content；超大结果先截断并标注 truncated。
- 图片与 resource link 保留类型，不强行转字符串。
- 执行失败用 isError 语义转成 ToolResult.ok=false，并保留 error code。
- 单次调用默认 30s 超时；超时标记 server degraded，但不杀死整个连接。
- 同一 Step 内不同 server 的调用可以并行；同一 server 的调用按连接并发上限排队。

## 6. 安全

- **外部 server 视为不可信代码**：只允许配置里显式列出的 command / url。
- 每个 server 配工具白名单/黑名单；destructive 工具默认注册并标记 `risk: destructive`，`allow_destructive: false` 可屏蔽；Web 新建默认屏蔽。
- 工具结果标记 trust=external，进入上下文后不得改变任务目标。
- 不在命令行拼接用户输入；参数只走 MCP 协议。
- server 进程继承最小环境变量，不下发无关密钥。

## 7. 可观测

每次调用记录：server、tool、duration_ms、bytes、ok、error_code、request_id。
日志落 ~/.hl/logs（--verbose 时写 stderr），EventLog 记 mcp.connect / mcp.list / mcp.call / mcp.error / mcp.down。

## 8. 测试

| 测试 | 方法 |
|---|---|
| 连接与发现 | 假 server fixture，断言 tools/list 结果 |
| 超时与崩溃 | fixture 注入 hang / exit，断言 degraded 与错误码 |
| 大结果 | 返回超限内容，断言截断标记 |
| schema 变化 | 刷新后工具集更新，旧调用报 unknown tool |
| 安全 | 未配置的 server 拒绝启动；destructive 默认不可见 |

## 9. 迭代

1. M1：McpManager + 工具桥接，CLI 可直接调用外部 server 的工具。
2. M3：接日历、飞书等真实 server，供调度与组织层使用。

## 10. 与 agent 的关系

MCP 只是工具来源之一。agent 看到的是统一的 Tool，不关心它来自内置还是 MCP。
工具可见性、审批、超时、结果裁剪统一由 ToolRegistry 与 Policy 处理。

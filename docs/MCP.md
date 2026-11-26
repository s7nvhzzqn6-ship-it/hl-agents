# MCP：双向接入

> MCP 在本项目里有两个方向，不要混为一谈。

| 方向 | 角色 | 用途 | 落地顺序 |
|---|---|---|---|
| 出站 | Client | 接日历、邮件、笔记、IM 等外部工具 | M1 起，P3 完善 |
| 入站 | Server | 把 harness 的能力暴露给其他 agent / 客户端 | **M0 先做** |

先做入站的理由：不需要模型、不需要组织层，就能验证协议、工具 schema、错误处理和日志。任何 MCP 客户端都能当测试台。

## 1. 最小服务（M0）

- 传输：stdio。**stdout 只允许 JSON-RPC 报文，日志一律写 stderr**，否则协议会被日志污染。
- 启动：hl mcp serve --stdio
- 首版三个工具：

| 内部名 | MCP 导出名 | 风险 | 幂等 | 说明 |
|---|---|---|---|---|
| time.now | time_now | read | 是 | 返回指定时区的当前时间 |
| reminder.create | reminder_create | write | 是（按 dedupe_key） | 创建本地提醒，返回 id |
| reminder.list | reminder_list | read | 是 | 按时间范围列出提醒 |

- 存储：先用内存 Repository，接口与后续 SQLite 版一致，M3 直接替换实现。
- **内部名用点号，MCP 导出名把点换成下划线**；命名空间由 server 名承担。冲突必须显式 exportName，否则启动失败。

## 2. 协议要点

- 生命周期：initialize → notifications/initialized → tools/list → tools/call → shutdown。
- 工具定义：name、description、inputSchema（JSON Schema）、annotations。
- 注解映射：readOnlyHint ← risk=read；destructiveHint ← risk=destructive；idempotentHint ← idempotent；openWorldHint ← 是否访问外部网络。
- 结果：content 数组（text / image / resource_link），可带 structuredContent；执行失败用 isError=true，而不是协议错误。
- 大结果：返回 resource link 或 artifact 引用，不把长文塞进 content。
- 不支持 sampling：模型调用由本项目的 Provider 负责，不借用客户端的模型。
- elicitation（向用户要确认）后置；M0 的写操作只做本地低风险提醒。

## 3. 工具映射

MCP 工具与内部 Tool 是同一份定义，只是换了外壳：

~~~text
Tool { name, exportName?, description, inputSchema, risk, idempotent, execute }
        │
        ├── 注册到 ToolRegistry（agent 用）
        └── 导出为 MCP tool（外部客户端用）
~~~

- 输入校验统一走 zod，再导出 JSON Schema，避免两套 schema 漂移。
- 配置与注册表只认内部名；MCP 客户端只看到导出名。两者由同一 Tool 定义派生。
- 超时、结果截断、错误码在导出层与 registry 层保持一致。
- 同一个工具不允许在两处有不同语义。

## 4. 出站客户端

- 配置：stdio（command/args/env）或 Streamable HTTP（url/headers）。
- 懒连接：首次列工具或首次调用时启动。
- 工具缓存：daemon 内默认 10 分钟刷新。
- 命名：mcp.{server}.{tool}，与内置工具隔离。
- 超时：单次 30s；超时标记 degraded，不断开整个 server。
- 结果：超过上限先截断并标注 truncated。
- 防环：A 调 B、B 又调 A 的链路按 correlation_id + 深度拒绝，避免无限回环。

## 5. 安全

- stdio：信任边界等于调用方进程，**默认只暴露只读工具**；写工具必须出现在显式 expose 列表（M0 的 reminder.create 就是显式列出，不是默认放行）。
- HTTP：只绑 127.0.0.1，必须带 bearer token，默认只读；写工具需要额外开启。
- 输入：一律 zod 校验，拒绝未知字段与超长字符串。
- 输出：不回显密钥；工具结果标记 trust=external，进入上下文后不得改变任务目标。
- destructive 工具默认不导出。

## 6. 可观测

每次请求记录：request_id、tool、duration_ms、bytes、ok、error_code、client_info。
日志写 stderr（pino），EventLog 记 mcp.request / mcp.response / mcp.error。

## 7. 测试

| 测试 | 方法 |
|---|---|
| 协议连通 | 官方 Inspector 手工验证 |
| stdout 纯净 | 捕获 stdout，断言只有 JSON-RPC 行 |
| 工具契约 | 同一套 conformance 测试跑内存版与 SQLite 版 |
| 非法输入 | 缺字段、超长、错误类型，断言 isError 而非崩溃 |
| 客户端桥接 | 假 server fixture，覆盖超时、断连、超大结果 |

## 8. 迭代

1. M0：入站 server + 三个工具 + Inspector 验证。
2. M1：出站 client + ToolRegistry 桥接，CLI 可直接调工具。
3. M3：接真实外部 server（日历、飞书），启用 delegated 模式。

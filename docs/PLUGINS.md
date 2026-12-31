# 插件（应用型插件 v2）

插件 = **manifest（声明）+ 独立子进程（执行）+ UI 适配器（可选）**。一个插件既可以像应用一样拥有自己的主界面（例如智能家居的 3D 户型），也可以像 MCP / Skills 一样向 AI 提供工具与提示词片段。

- 内置插件：随仓库分发（`packages/plugin-smart-home`），仍运行在独立子进程中。
- 外置插件：放在 `~/.hl/plugins/<id>/`（与 `~/.hl/web` 同级），由 `plugin.json` 描述。
- 旧版工具级插件（`<dataDir>/plugins/*.json`，通过同名连接器执行）继续兼容，行为不变。

## 1. 目录结构

外置插件：

```text
~/.hl/plugins/hello-iframe/
  plugin.json          # manifest v2（见下）
  server.mjs           # 后端进程入口（runtime.command / args 指定，cwd 为插件目录）
  ui/index.html        # 可选：iframe 界面（ui.mode = "iframe"）
```

内置插件示例：`packages/plugin-smart-home/`（后端进程 + manifest），前端界面在 `packages/client-next/src/features/plugins/builtin/smart-home/`。

## 2. manifest v2

```jsonc
{
  "schemaVersion": 2,
  "id": "hello-iframe",              // ^[a-z][a-z0-9-]{1,63}$，外置插件必须与目录名一致
  "name": "Hello 外置插件",
  "version": "1.0.0",
  "description": "...",
  "icon": "puzzle",                  // 图标 token（lucide 名称），可选
  "runtime": { "command": "node", "args": ["server.mjs"] },  // 内置插件由宿主解析
  "permissions": [{ "kind": "tools", "names": ["hello_world"] }],
  "contributes": {
    "tools": [
      {
        "name": "hello_world",       // ^[a-z][a-z0-9_]{1,63}$，且必须在 permissions.tools 中声明
        "description": "...",
        "inputSchema": { "type": "object", "properties": {} },
        "risk": "read",              // read | write | destructive
        "idempotent": true
      }
    ],
    "promptSection": "...",          // ≤ 4000 字符，注入启用该插件的 Bot 提示词
    "ui": { "mode": "iframe", "entry": "ui/index.html", "title": "Hello 外置插件" },
    "uiApi": ["getGreeting", "bump"] // UI 允许调用的 RPC 方法白名单
  },
  "timeouts": { "toolMs": 15000, "uiMs": 10000 } // 可选；上限 120000 / 30000
}
```

说明：

- `tools`、`uiApi` 以 manifest 为唯一来源：宿主不启动进程就能把工具注入 Bot；进程 `initialize` 上报的工具/方法集合必须 ⊆ manifest 声明，否则拒绝启动。
- `contributes.ui.mode`：`component`（React 组件，由前端内置注册表按 id 提供）或 `iframe`（静态文件由宿主托管）。未指定时内置插件默认 `component`，外置默认 `iframe`；不做按来源的硬限制，外置插件使用 `component` 需要先被信任。
- `permissions`：`fs` / `network` 属于敏感权限，未信任插件不会生效。v1 的权限是声明与信任依据，不是 OS 级沙箱（见「安全边界」）。
- 外置插件的 `runtime.args` 中相对路径会相对插件目录解析，解析结果不得越出插件目录。

## 3. 进程协议（stdio NDJSON JSON-RPC 2.0）

宿主以子进程方式启动插件后端，通过 stdin/stdout 交换**每行一条 JSON** 的消息（UTF-8）。stdout 只能写协议消息，日志一律写 stderr（SDK 会把 `console.log` 重定向到 stderr）。宿主注入环境变量 `HL_PLUGIN_ID`、`HL_PLUGIN_DATA_DIR`，并把 cwd 设为插件目录。

宿主 → 插件：

| 方法 | 参数 | 结果 |
|---|---|---|
| `initialize` | `{ protocolVersion: 1, pluginId, dataDir, config }` | `{ protocolVersion: 1, tools: string[], uiApi: string[] }` |
| `ping` | — | `{ ok: true, ts }`（SDK 自动应答） |
| `tools/call` | `{ name, args }` | `{ ok, content, meta?, error? }` |
| `ui/call` | `{ method, params }` | 任意 JSON 结果；错误用 JSON-RPC error 返回 |

插件 → 宿主通知：

```json
{ "jsonrpc": "2.0", "method": "event", "params": { "type": "device.changed", "payload": { "device": { } } } }
```

事件会进入宿主 SSE 的 `plugin.event`（`{ pluginId, event: { type, payload } }`），前端用 `useHostEvent("plugin.event", ...)` 订阅。payload ≤ 64KB，默认限流 100 条/秒，超限丢弃并记日志。

### 用 SDK 写插件（推荐）

```ts
// packages/plugin-smart-home/src/plugin.ts 风格
import { runPlugin, type PluginDefinition } from "@hl/plugin-sdk";

export function createPlugin(): PluginDefinition {
  return {
    tools: {
      hello_world: async (args, ctx) => {
        ctx.emit("greeting.changed", { at: Date.now() });
        return { ok: true, content: "你好，" + String(args.name ?? "世界") };
      },
    },
    ui: {
      getGreeting: async (_params, ctx) => ({ message: "你好", dataDir: ctx.dataDir }),
      bump: async (_params, ctx) => {
        ctx.emit("greeting.changed", { count: 1 });
        return { count: 1 };
      },
    },
    onInitialize: async (ctx) => { /* 读取 ctx.dataDir / ctx.config 初始化状态 */ },
  };
}

// 入口文件 server.ts
runPlugin(createPlugin());
```

不依赖 SDK 也可以实现协议（见 `examples/plugins/hello-iframe/server.mjs`）。

## 4. 故障隔离（Supervisor）

所有插件后端（包括内置插件）都在独立子进程中运行，由宿主 `PluginSupervisor` 监护。**插件崩溃、死循环、内存泄漏不会影响宿主进程**。

| 项 | 默认值 | 说明 |
|---|---|---|
| 启动握手超时 | 10s | `initialize` 超时 → 杀进程并标记失败 |
| 工具调用超时 | 30s（manifest 可设，上限 120s） | 超时返回 `PLUGIN_TIMEOUT` 并重启插件 |
| UI RPC 超时 | 10s（上限 30s） | 超时返回错误并重启插件 |
| 心跳 | 每 15s 发 `ping`，5s 无响应判挂死 | 同步死循环会错过心跳 → 杀进程重启 |
| 并发 / 队列 | 每插件并发 4，队列 32 | 超出返回 `PLUGIN_QUEUE_FULL` |
| 崩溃熔断 | 60s 内 3 次崩溃 → `failed` | 停止自动重启，管理页可手动重试 |
| 重启退避 | 0.5s → 1s → 2s（上限 5s） | 稳定运行 60s 后重置崩溃计数 |
| 日志 | 每插件环形缓冲 500 行 / 256KB | 插件详情 `GET /api/plugins/:id/logs` 可查 |

- 懒启动：首次工具调用 / UI RPC / 打开插件界面时才启动进程；宿主启动不等待插件。
- 杀进程：POSIX 杀进程组（SIGTERM → SIGKILL），Windows 使用 `taskkill /T /F` 兜底；SDK 在 stdin 关闭时 1s 内自退，避免留下孤儿进程。
- 工具调用永远不抛异常：失败统一返回 `{ ok: false, content, error: { code, message, retryable } }`，Agent 回合不会卡死。错误码：`PLUGIN_NOT_TRUSTED`、`PLUGIN_TIMEOUT`、`PLUGIN_CRASHED`、`PLUGIN_UNAVAILABLE`、`PLUGIN_QUEUE_FULL`、`PLUGIN_METHOD_NOT_ALLOWED`、`PLUGIN_BAD_RESPONSE`、`PLUGIN_TOOL_ERROR`、`PLUGIN_UNKNOWN`。
- 状态变化通过 `plugin.status` SSE 事件推送：`stopped | starting | ready | restarting | failed`。
- 宿主关闭时 `shutdownAll()` 清理全部子进程。

### 空闲自动停止与 UI 租约（按需占用资源）

- 插件后端**懒启动**：宿主启动时不创建进程；首次工具调用、UI RPC 或打开插件界面时才拉起。
- **空闲自动停止**：默认 `idleTimeoutMs = 60_000`（可配置，0 关闭）。没有在途请求、队列为空且没有活跃 UI 租约时，从最后一次用户活动（工具调用 / UI RPC / 租约获取、续期、释放）开始计时；心跳 `ping` 不算活动。到点后向插件发送协议方法 `shutdown`（SDK 先回复 `{ok:true}`，执行 `onShutdown` 后 `exit(0)`），宽限期后仍未退出则强杀。预期停止记为 `stopped`（`stoppedReason: "idle"`），不计入崩溃与熔断；下次调用自动冷启动。
- **UI 租约**：插件宿主页打开期间 `POST /api/plugins/:id/lease` 获取租约（TTL 30s，每 10s 续期，卸载时释放；标签页崩溃时租约自动过期）。租约只保活、不启动进程；页面关闭后释放租约，60s 后进程自动退出释放内存。
- **手动停止**：插件中心「停止」→ `POST /api/plugins/:id/stop`，优雅停止并标记 `stoppedReason: "manual"`；插件宿主页显示“插件已停止”与「启动」按钮，不自动重启。`POST /api/plugins/:id/restart` 同时承担启动语义。
- **全局启用/停用**（v2 内置/外置插件）：`PATCH /api/plugins/:id/enabled` `{ enabled }`；停用后不注入工具与提示词、不可打开 UI、进程停止、`rpc/restart/lease` 返回 403 `PLUGIN_DISABLED`；重新启用后恢复工具与入口，仍为懒启动。
- **资源可观测**：`PluginView` 提供 `disabled`、`stoppedReason`、`pid`、`rssMb`（宿主按平台 best-effort 读取并缓存 5s）、`lastActivityAt`、`idleTimeoutMs`。

## 5. 数据与状态

- 每个插件拥有独立数据目录 `<dataDir>/plugin-data/<id>/`（默认 `~/.hl/web/plugin-data/<id>/`），在 `initialize` 前创建，重启后保留；卸载默认保留数据。
- SDK 提供 `PluginJsonStore` / `writeJsonFileAtomic` 做原子 JSON 持久化。
- 内置/外置目录插件的信任与启用状态保存在 `<dataDir>/plugins/state.json`；旧版 `<dataDir>/plugins/<id>.json` 记录保持原格式。
- 插件数据目前不进入备份导出。

## 6. UI Bridge 与承载方式

插件 UI 只依赖统一 Bridge，不直接访问宿主 HTTP/SSE：

```ts
interface PluginUiBridge {
  pluginId: string;
  invoke<T>(method: string, params?: unknown): Promise<T>; // 仅 uiApi 白名单方法
  onEvent(handler: (event: { type: string; payload: unknown }) => void): () => void;
  onStatus(handler: (status: PluginRuntimeStatus) => void): () => void;
  host: { theme: "light" | "dark" };
}
```

前端提供 hooks：`usePluginBridge()`、`usePluginInvoke()`、`usePluginEvent(type, handler)`、`usePluginStatus()`（`packages/client-next/src/features/plugins/bridge.tsx`）。

### component 模式

前端内置注册表 `features/plugins/builtin/registry.tsx` 按插件 id 映射懒加载组件：

```ts
const registry = { "smart-home": lazy(() => import("./smart-home/index.tsx")) };
```

组件通过 Bridge hooks 调用 `uiApi`、订阅事件。外层有 ErrorBoundary 兜底。

### iframe 模式

- 静态 UI 托管在 `GET /api/plugins/:id/ui/*`（继承 `/api/plugins` 的鉴权；只读、防路径穿越、带 CSP 与 `X-Content-Type-Options: nosniff`）。
- `<iframe sandbox="allow-scripts">`（不开启 same-origin，无法读取 cookie 或访问宿主 DOM）。
- 握手：iframe 加载后 `window.parent.postMessage({ source: "hl-plugin", type: "ready" }, "*")`；宿主在 iframe `onLoad` 时若尚未握手，会补发 `{ source: "hl-host", type: "handshake" }`，插件页面收到后需再次发送 `ready`（避免 `ready` 早于宿主监听器挂载而丢失）。宿主收到 `ready` 后创建 `MessageChannel`，向 iframe 发送 `{ source: "hl-host", type: "init", pluginId, theme, port }`（transfer port）→ 之后所有 RPC / 事件 / 状态走该端口：
  - iframe → 宿主：`{ id, method, params }`
  - 宿主 → iframe：`{ id, ok: true, result }` / `{ id, ok: false, error: { code, message } }` / `{ type: "event", event: { type, payload } }` / `{ type: "status", status }`
- 完整示例见 `examples/plugins/hello-iframe/`。

## 7. 宿主 HTTP 接口

| 方法与路径 | 说明 |
|---|---|
| `GET /api/plugins` | `{ plugins: PluginView[] }`（含 kind、ui、status、runtimeError 等） |
| `POST /api/plugins` | 安装旧版工具级插件（`{ manifest, contribution }`） |
| `DELETE /api/plugins/:id` | 卸载旧版插件（内置/外置目录插件不可在此卸载） |
| `PATCH /api/plugins/:id/trust` | `{ trusted }`；外置插件未信任时界面与工具都不可用 |
| `PATCH /api/plugins/:id/enable` | `{ botId, enabled }`；只控制 AI 工具注入，不影响用户打开插件 UI |
| `POST /api/plugins/:id/rpc` | `{ method, params }` → `{ ok: true, result }`；方法必须在 `uiApi` 中 |
| `POST /api/plugins/:id/restart` | 手动重试/启动/重启插件进程 |
| `POST /api/plugins/:id/stop` | 手动优雅停止插件进程（`stoppedReason: "manual"`） |
| `PATCH /api/plugins/:id/enabled` | `{ enabled }` 全局启用/停用（v2 插件）；停用后工具/入口/进程全部停止 |
| `POST /api/plugins/:id/lease` | UI 租约 `{ action: "acquire" \| "renew" \| "release", leaseId? }` |
| `GET /api/plugins/:id/logs` | `{ logs: string[] }` |
| `GET /api/plugins/:id/ui/*` | iframe 插件静态资源 |

`/api/plugins` 属于敏感前缀，仅宿主 owner 可访问；`plugin.*` 事件对 member/viewer 角色不下发（沿用 `packages/host/src/visibility.ts`）。

## 8. 安全边界（v1）

- 进程隔离解决的是**故障隔离**（挂死、崩溃、OOM 不拖垮宿主），不是安全沙箱。
- `fs` / `network` 权限是声明与信任提示，v1 不做 OS 级强制拦截；不要安装来源不明的插件。
- 未信任的外置插件不会启动进程、不会注入工具、不能打开 UI；`component` 模式会把代码执行在宿主页面中，因此外置插件使用 `component` 必须先显式信任。
- iframe 运行在 opaque origin（`sandbox="allow-scripts"`），只能通过 MessagePort Bridge 调用声明过的 `uiApi`。
- 工具名在插件间及与旧插件间不得重复；重名记录会被标记错误并禁用。

## 9. 内置示例：智能家居（smart-home）

- 后端：`packages/plugin-smart-home/`（独立 Node 进程，`src/server.ts` 为入口）。模拟 8 个房间、约 20 个设备：灯（开关/亮度/色温）、插座、空调（开关/温度/模式）、窗帘（开合度），状态原子写入 `plugin-data/smart-home/state.json`。
- 工具：`smart_home_list_devices`、`smart_home_get_state`、`smart_home_control`（`risk: write`，幂等）。AI 调用工具改状态 → 插件发 `device.changed` 事件 → 前端 3D 场景实时更新。
- 前端：`packages/client-next/src/features/plugins/builtin/smart-home/`，`three` + `@react-three/fiber` + `@react-three/drei` 程序化 3D 户型（懒加载，`three` 独立分包）；WebGL 不可用时降级为列表控制（编辑面板/弹窗/撤销重做仍可用）。
- 数据契约：`packages/contracts/src/smart-home.ts`；manifest：`packages/plugin-smart-home/src/manifest.ts`。

### 3D 编辑与撤销/重做（v1.1）

- **浏览 / 编辑模式**：默认浏览（左键旋转、右键平移、滚轮缩放、双击重置）；进入编辑模式后可拖拽设备（XZ 平面、0.1m 吸附、限制在房间内、跨房间自动更新所属房间）、拖拽房间中心手柄整体平移房间与设备、点击地面选中房间、工具栏「添加设备」（放置模式或表单添加）与「添加房间」弹窗、设备/房间编辑面板（改名、换房间、颜色、X/Z/宽/深、删除）。家具坐标为房间局部偏移，随房间移动。
- **uiApi**（manifest 同步声明）：
  - `getState` → `SmartHomeState`；`getHistory` → `{ structuralRevision, canUndo, canRedo, undoLabel?, redoLabel? }`
  - `setDevice({ deviceId, patch })` → `{ device }`（状态控制，不入撤销历史）
  - 结构编辑（均需 `expectedRevision`，返回 `{ state, history, ...实体 }`）：`addDevice`、`updateDevice`、`removeDevice`、`addRoom`、`updateRoom`、`removeRoom`
  - `undo({ expectedRevision })` / `redo({ expectedRevision })` → `{ state, history, undoneLabel? / redoneLabel? }`
  - `resetDefault({ expectedRevision })` → `{ state, history }`（破坏性重置，清空撤销/重做历史）
- **事件**：`device.changed { device }`（仅状态控制）；`state.changed { structuralRevision, reason, entity? }`（轻量通知，前端按 revision 合并刷新 `getState`）；`history.changed SmartHomeHistorySummary`。
- **撤销/重做**：后端命令历史（`history.json`，最多 50 条），只覆盖设备/房间结构编辑；`structuralRevision` 仅结构变更递增，用作 `expectedRevision` 并发令牌；`SMART_HOME_VERSION_CONFLICT`（HTTP 409）触发前端刷新；`state.json` 与 `history.json` revision 不一致时安全丢弃历史。快捷键 `Ctrl/⌘+Z`、`Ctrl/⌘+Shift+Z` / `Ctrl+Y`（编辑模式、焦点不在输入框/弹窗内）。
- **状态文件**：`state.json` 使用 `schemaVersion: 2`（家具坐标迁移为房间局部偏移）；损坏或校验失败时先备份为 `state.corrupt-<时间戳>.json` 再回退默认。zod 校验入参与状态；领域错误码通过 JSON-RPC `error.data.code` 透传到 Host HTTP 状态码（409 冲突 / 404 不存在 / 400 校验失败）。

## 10. 安装外置插件示例

把 `examples/plugins/hello-iframe/` 复制到 `~/.hl/plugins/hello-iframe/`，重启宿主（或重新加载插件列表）后在「插件」应用中心信任并打开即可；工具 `hello_world` 会出现在启用了该插件的 Bot 的工具中。

## 11. 测试

- 基座混沌测试：`tests/unit/plugin-supervisor.test.ts`（正常调用、超时、同步死循环心跳、崩溃重启、崩溃熔断、队列满、事件限流、日志、清理子进程）。
- 集成测试：`tests/unit/plugin-service.test.ts`（外置目录扫描、信任/启用、静态 UI 防护、rpc 白名单、内置插件视图、旧插件兼容）。
- 智能家居：`tests/unit/plugin-smart-home.test.ts`（布局完整性、校验边界、事件、持久化）。
- 既有测试：`tests/unit/plugin-contract.test.ts`、`tests/unit/plugin-registry.test.ts`。

```bash
pnpm exec vitest run --config vitest.config.ts --project=unit tests/unit/plugin-supervisor.test.ts tests/unit/plugin-service.test.ts tests/unit/plugin-smart-home.test.ts
pnpm check && pnpm check:web && pnpm check:next
```

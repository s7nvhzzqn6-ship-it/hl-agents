# 测试指南

项目测试已从 `node:test` 迁移到 **Vitest**，统一入口是 `scripts/test.mjs`，配置入口是根目录的 `vitest.config.ts`。本文说明项目分层、常用命令、报告产物、fixture 约定、CI 流水线以及 flaky / 挂起问题的排查方式。

## 1. 测试框架结构

根 `vitest.config.ts` 定义了 4 个 Node 侧 project，并通过 `./packages/client-next/vitest.config.ts` 引入第 5 个 `client-next` project：

| Project | 范围 | 环境 | 默认超时（test / hook / teardown） | 默认并发 |
|---|---|---|---|---|
| `unit` | `tests/unit/**/*.test.ts` | node | 30s / 15s / 10s | `maxWorkers = 8`，可用 `HL_UNIT_WORKERS` 覆盖 |
| `contract` | `tests/contract/**/*.test.ts` | node | 20s / 15s / 10s | `maxWorkers = 8`（与 unit 共用 `HL_UNIT_WORKERS`） |
| `e2e` | `tests/e2e/**/*.test.ts` | node | 90s / 30s / 15s | `maxWorkers = 4`（`HL_E2E_WORKERS`），`maxConcurrency = 4` |
| `next` | `tests/next/**/*.test.ts` | node + Playwright Chromium | 90s / 30s / 15s | 与 e2e 共用重型组 `maxWorkers = 4`（`HL_E2E_WORKERS`） |
| `client-next` | `packages/client-next/src/**/*.test.{ts,tsx}` | jsdom + React Testing Library | Vitest 默认 | Vitest 默认 |

公共约定：

- Node 侧 4 个 project 共享 `pool: forks` 进程池与 `tests/setup/node-setup.ts`（设置 `HL_TEST_MODE=1`，放宽监听器数量上限）。
- `rawScriptPlugin` 把 `.ps1 / .cs / .py / .sh / .swift / .txt / .md / .sql` 作为文本模块加载，保持与旧的 `workspace-ts-loader` 语义一致。
- 根配置为 `@hl/transport` 提供源码 alias；`client-next` 为 `@hl/contracts`、`@hl/client`、`@hl/client-next` 提供 alias。
- `client-next` 使用 `packages/client-next/src/test/setup.ts`：注册 `@testing-library/jest-dom/vitest`，并在 jsdom 中补齐 `matchMedia`、`ResizeObserver`、`IntersectionObserver`、`scrollIntoView`、`EventSource` 等浏览器 API mock。
- 设置 `HL_TEST_REPORT_DIR` 时，Vitest 的 reporters 会从 `default` 扩展为 `default + json + junit`，对应 `report.json` 与 `junit.xml`。

## 2. 本地命令

| 命令 | 说明 |
|---|---|
| `pnpm test` | 默认快速门禁：`unit + contract + client-next`（不需要安装浏览器） |
| `pnpm test:all` | 全部 5 个 project：`unit / contract / e2e / next / client-next` |
| `pnpm test:unit` | 只跑 `unit` |
| `pnpm test:contract` | 只跑 `contract` |
| `pnpm test:e2e` | 只跑 `e2e` |
| `pnpm test:ui` | `next + client-next` |
| `pnpm test:next` | 只跑 `client-next`（jsdom + RTL，不需要真实浏览器） |
| `pnpm test:next:ui` | 只跑 `next`（Playwright Chromium 浏览器回归） |
| `pnpm test:changed` | 只跑受当前 git 改动影响的测试 |
| `pnpm test:watch` | watch 模式（默认快速 project 集） |
| `pnpm test:serial` | 全部 project 串行（`--maxWorkers=1 --no-file-parallelism`） |

运行浏览器相关测试前需要一次性准备：

```bash
pnpm web:build                       # next / UI e2e 依赖 apps/web/dist
pnpm exec playwright install chromium

# Linux 若缺系统库，用：
pnpm exec playwright install chromium --with-deps
```

`scripts/test.mjs` 是包装入口：

- 每次运行自动创建 `tmp/test-results/<run-id>/` 并注入 `HL_TEST_REPORT_DIR`（即使外部已设置，也会被包装器覆盖为该次运行目录）。
- 结束后打印 project、耗时、`total/passed/failed/skipped`、最慢 10 个用例与失败用例（读取 `report.json`）。
- 支持 `--project=...`（可用逗号组合）、`--watch`、`--serial`、`--changed[=<ref>]`、`--suite=fast|all|...`；其余参数原样透传给 Vitest（如 `--shard=1/4`、文件名、`--bail=1`、`--reporter=verbose`）。
- 唯一测试入口是 `scripts/test.mjs`，`package.json` 中所有 `test:*` 脚本都走它。

> 注意命名：`pnpm test:next` 跑的是 `client-next`（jsdom 组件/单测）；`pnpm test:next:ui` 才是 `next`（真实浏览器 Playwright）。

## 3. 运行特定范围

### 单文件 / 单个用例

```bash
# 通过包装入口（自动生成报告，位置见下一节）
pnpm test:unit tests/unit/atomic-write.test.ts
pnpm test:e2e tests/e2e/turn-concurrency.test.ts

# 直接调用 Vitest（可自行控制 reporter 与过滤）
pnpm exec vitest run --project unit tests/unit/atomic-write.test.ts
pnpm exec vitest run --project next tests/next/frontend-next-pages.test.ts
pnpm exec vitest run --project unit -t "atomicWriteJson"
```

E2E 用例常依赖 `pnpm web:build` 生成的 `apps/web/dist`（尤其 UI 类测试与 `tests/next`）。

### 按 project / 组合

```bash
pnpm exec vitest run --project unit --project contract
pnpm exec vitest run --project e2e
pnpm test --project=unit,contract,client-next,next
pnpm test:ui                # next + client-next
```

### 分片（shard）

Vitest 原生支持 `--shard=<index>/<count>`，在所选 project 的测试文件间切分。CI 的 Linux e2e 就是 4 分片矩阵：

```bash
pnpm test:e2e --shard=1/4
pnpm exec vitest run --project e2e --shard=2/4
```

分片只改变文件分配，不改变单个用例的超时与并发配置。

### 改动相关（changed）

```bash
pnpm test:changed
pnpm test:changed --changed=origin/main
pnpm exec vitest run --changed=origin/main --project unit
```

需要本地有可比较的 git 历史（CI 里若使用需确保 fetch 足够深度）。

### watch / 串行 / 过滤日志

```bash
pnpm test:watch
pnpm test:watch --project=unit
pnpm test:serial
pnpm exec vitest run --project e2e --bail=1 --reporter=verbose
```

## 4. 测试分层与超时

- **`unit`（单元）**：纯逻辑与模块级测试，比如配置解析、契约转换、存储与状态机。尽量不启动真实服务、不访问外网；需要依赖时使用 `FakeProvider` 或内存替身。
- **`contract`（契约）**：模型提供方请求/响应格式等对外契约测试（`tests/contract/claude.test.ts`、`deepseek.test.ts`），与 unit 共用 worker 上限。
- **`e2e`（端到端）**：通过 `startWebServer` 启动真实 Host（`port: 0` 随机端口），在 `os.tmpdir()` 下创建独立工作区 / `dataDir` / `botsDir`，覆盖 HTTP API、SSE、Gateway、多 Bot、连接器、附件等完整流程。默认 4 个 worker，`maxConcurrency = 4`（文件内并发）。
- **`next`（新前端浏览器回归）**：Playwright Chromium 驱动真实页面，覆盖壳层、路由、关键交互与 UX 基线。与 e2e 共用重型组并发上限（默认 4 个 worker），可用 `HL_E2E_WORKERS` 调整。
- **`client-next`（新前端组件/单测）**：jsdom + React Testing Library，覆盖组件、hooks、feature 逻辑，不启动真实浏览器。

超时层级：

1. 单个用例 / hook / teardown 超时由各 project 配置决定（见上表），可通过 `testTimeout`、`hookTimeout`、`teardownTimeout` 调整；单个用例也可用 `test("...", { timeout: ... }, fn)` 覆盖。
2. CLI `--testTimeout` 可临时覆盖全局默认值。
3. CI job 级别 `timeout-minutes`：`linux-verify` 30 分钟，其余 Linux/Windows job 45 分钟。
4. `--serial` 或环境变量 `HL_UNIT_WORKERS=1`、`HL_E2E_WORKERS=1` 可降低并发，定位资源竞争或机器较慢的问题。

## 5. 测试报告与产物

- 包装器每次运行生成 `tmp/test-results/<run-id>/`，其中 `<run-id>` 来自 ISO 时间戳（例如 `2026-12-30T12-34-56-789Z`）。
- 设置 `HL_TEST_REPORT_DIR` 时生成：
  - `report.json`：Vitest JSON reporter 输出，包含 `testResults[]`（每文件 `name`、`status`）与每个用例的 `assertionResults[]`（`fullName`、`status`、`duration`、`failureMessages` 等）。
  - `junit.xml`：标准 JUnit XML，供 CI 平台或本地工具消费。
- `scripts/test.mjs` 的控制台摘要会解析 `report.json`，列出总数、失败用例（名称 + 相对路径）以及耗时最长的 10 个用例。
- `tmp/` 已被 `.gitignore` 忽略，不会进入提交；本地报告可保留用于对比，CI 通过 `actions/upload-artifact@v7` 上传 `tmp/test-results`，保留 14 天。
- 直接运行 `pnpm exec vitest run` 默认不写报告文件；如需自定义报告目录，直接给 Vitest 设置环境变量：

```bash
# Linux / macOS
HL_TEST_REPORT_DIR=tmp/test-results/local pnpm exec vitest run --project unit

# Windows PowerShell
$env:HL_TEST_REPORT_DIR = "tmp/test-results/local"; pnpm exec vitest run --project unit
```

- 解读建议：先看失败用例的 `failureMessages`，再结合最慢用例判断是否超时/资源竞争；`status` 为 `skipped`/`pending` 的用例要确认是平台 skip（WSL、Chromium 不可用等）还是误跳过。

## 6. 编写测试与 fixture 指南

### 通用约定

- 测试文件命名：`*.test.ts` / `*.test.tsx`，Node 侧用 `import { test } from "vitest"`，断言主要用 `node:assert/strict`；`client-next` 用 `describe/it` + `expect` + RTL。
- 每个用例自包含：在 `os.tmpdir()` 下用 `mkdtemp` 创建隔离目录，使用 `startWebServer({ port: 0, dataDir, botsDir, skillsDir, ... })`，不要读写用户真实 `~/.hl` 或共享工作区。
- 所有资源要在 `finally` 清理：关闭 server / browser / context / SSE reader，再 `rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: ... })`（Windows 文件占用时重试很重要）。
- 用轮询等待终态而不是固定 `sleep`：`waitForTurns`、`waitForFile` 等 helper 会轮询状态；只有模拟延迟 provider 的显式测试场景才使用受控延时。
- 平台相关能力用 `process.platform` 判断或 `test("...", { skip: ... })` 跳过，避免 Linux 上跑 WSL 测试、或 Windows 上依赖 Linux helper 时硬失败。
- 需要读取 `.ps1 / .py / .sh / .sql` 等文本资产时直接 import，配置里的 `rawScriptPlugin` 会处理。

### 宿主与 Web E2E fixture

- **`tests/fixtures/test-host.ts`（统一宿主 fixture）**：把 `startWebServer` 启动、临时目录创建、provider 注入、等待 helper（`waitForTurns` / `waitForEvent` / `waitForFile`）、带超时的 `close()/dispose()` 和失败诊断收敛到统一入口。`tests/e2e` 与 `tests/next` 中所有会启动 Host 的用例均已迁移到 `createTestHost()` / `withTestHost()`（通过 `testContext` 或自动 `onTestFinished` 注册清理）；新测试不要再直接调用 `startWebServer` 或手写 mkdtemp/rm/close 样板。`botsDir`、`skillsDir`、`extraServerOptions`、`prepareWorkspace` 等选项覆盖自定义路径、Gateway/Node 注入和启动前文件准备。
- **`tests/fixtures/scripted-provider.ts`**：统一脚本 Provider 工厂 `createScriptedProvider()`；后台复盘/诊断/摘要等非对话维护请求默认返回 `{}` 且不消耗脚本回合，可用 `handler` / `maintenanceHandler` / `turnHandler` 定制；`FakeProvider` 保持向后兼容。
- **`tests/fixtures/web-harness.ts`（底层 Web 宿主 helper，供 test-host 与保留兼容的简单测试使用）**：
  - `BOT`（主 Bot 路径 `/api/bots/main`）、`config(workspace)`。
  - `start(workspace, dataDir, provider, overrides, options)`：启动 Web Host，`port: 0`，可覆盖模型配置或开启/关闭 bash。
  - `authCookie(server)`、`conversation(server, headers, botPath)`、`waitForTurns(server, headers, count)`、`waitForFile(file, label, predicate)`、`collectUntilTurnEnd(url, cookie)`。
  - 消息判断：`isInjectedContextMessage`、`lastRealMessage`、`lastRealUser`（过滤系统注入上下文，只断言真实对话）。
  - 可复用 provider：`SlowProvider`、`PhaseProvider`、`CompactProvider`、`CheckpointProvider`、`RebuildProvider`、`RememberProvider`、`HistoryProvider`、`PrefixProvider`。
- **`tests/fixtures/fake-provider.ts`**：`FakeProvider` 按脚本回合返回 `ProviderEvent`；事实提案、后台记忆整理、诊断、复盘等维护调用默认返回空结果、不消耗脚本回合（`isBackgroundMaintenancePrompt` / `isScriptedTurnPrompt` 可判断调用类型）。确需为复盘/诊断等维护调用写脚本时，构造时传 `{ scriptedMaintenance: true }`（或改用 `createScriptedProvider()` 的 `maintenanceHandler`）。
- **`tests/fixtures/gateway-auth.ts`**：需要真实 Gateway 身份源时使用 `startTestGateway`、`gatewayLogin`、`createGatewayUser`、`inviteGatewayUserToHost`，并像 Host 一样在 `finally` 关闭。
- **浏览器用例（`tests/next`、UI e2e）**：用 `chromium.launch({ headless: true })`，捕获 `pageerror`；Chromium 不可用时用 `t.skip("Playwright Chromium 不可用：...")` 明确 skip 而不是失败；`finally` 中关闭 context/browser/server。`tests/next` 用例需设置 `staticDir: path.resolve("apps/web/dist")` 并先执行 `pnpm web:build`。

## 7. Windows / Linux 差异

- **Playwright 安装**：Linux job 使用 `pnpm exec playwright install chromium --with-deps` 安装系统依赖；Windows job 使用 `pnpm exec playwright install chromium`（无 `--with-deps`）。
- **平台专用测试**：`tests/e2e/wsl-runtime.test.ts` 和 `tests/unit/wsl-*.test.ts` 只在 Windows 且检测到 WSL 时运行，Linux 上自动 skip；Windows runner 若没有 WSL 也会 skip。Linux 专属 helper 测试依赖系统 Python 等工具，在缺少环境时会 skip 或按平台判断。
- **路径与文件系统**：Windows 路径分隔符、盘符映射、`chmod` 语义与文件删除占用不同；测试里使用 `path.join`、`os.tmpdir()`，清理临时目录加 `maxRetries`，不要假设 POSIX 权限或 symlink 行为。
- **Shell 差异**：GitHub Windows job 默认 `pwsh`（支持 `&&`），Linux 默认 `bash`；项目内 bash 工具在 Windows 上走 Git Bash。不要在测试命令里写依赖 `export` / 单引号嵌套的 POSIX shell 语法，跨平台脚本优先写成 `.mjs`。
- **CI 覆盖**：Linux 跑完整 e2e 4 分片 + `next` UI 全量；Windows 每次 PR 跑快速套件 + e2e 核心子集（`turn-concurrency`、`web/task-execution`、`attachments`、`connectors`），全量 Windows e2e 在夜间定时或手动触发时运行。

## 8. CI 流水线

`.github/workflows/ci.yml` 触发条件：`push` 到 `main`、任意 `pull_request`、`workflow_dispatch` 手动触发，以及每日 18:00 UTC 的 `schedule`。

| Job | Runner | 触发 | 内容 |
|---|---|---|---|
| `linux-verify` | ubuntu-latest（30 分钟） | 全部 | `pnpm install --frozen-lockfile`；typecheck（`pnpm check && pnpm check:web && pnpm check:next`）；`pnpm lint`；`pnpm arch:check`；`pnpm web:build`；快速测试 `pnpm test`；上传报告 |
| `linux-e2e` | ubuntu-latest（45 分钟） | 全部 | matrix `shard: 1..4`，`fail-fast: false`；安装依赖与 Chromium（`--with-deps`）；`pnpm web:build`；`pnpm test:e2e --shard=<n>/4`；各自上传报告 |
| `linux-ui` | ubuntu-latest（45 分钟） | 全部 | 安装依赖与 Chromium（`--with-deps`）；`pnpm web:build`；`pnpm test:next:ui`（`next` project 浏览器回归）；上传报告 |
| `windows-verify` | windows-latest（45 分钟） | 全部 | 安装依赖；typecheck；安装 Chromium（无 `--with-deps`）；`pnpm web:build`；`pnpm test` + `pnpm test:next:ui`；e2e 核心子集；上传报告 |
| `windows-e2e-full` | windows-latest（45 分钟） | `schedule` / `workflow_dispatch` | `needs: windows-verify`；安装依赖与 Chromium；`pnpm web:build`；`pnpm test:e2e` 全量；上传报告 |

说明：

- Linux 的 verify / e2e / ui 相互独立，可并行；`linux-e2e` 通过 matrix 并行 4 个分片。
- `windows-e2e-full` 依赖 `windows-verify` 先通过，且只在夜间定时或手动触发时运行。
- 每个 job 都设置 `if: always()` 上传 `tmp/test-results`，即使测试失败也能拿到 `report.json` / `junit.xml` 诊断；artifacts 名为 `test-reports-<job>[-<shard>]`，保留 14 天。
- 所有 job 统一 Node 22、`pnpm/action-setup@v6`、`actions/setup-node@v7` 与 pnpm 缓存；依赖安装使用 `--frozen-lockfile`。
- `e2e` / `next` 用例依赖 `apps/web/dist`，因此所有运行这些测试的 job 都先执行 `pnpm web:build`。

## 9. 排查 flaky / 挂起

1. **单文件复现**：用 `pnpm test:unit tests/unit/foo.test.ts` 或 `pnpm exec vitest run --project e2e tests/e2e/foo.test.ts --reporter=verbose`，观察是断言失败、超时还是未退出。
2. **降低并发**：`pnpm test:serial` 或设置 `HL_E2E_WORKERS=1`、`HL_UNIT_WORKERS=1`、`HL_NEXT_WORKERS=1`；若串行通过，多半是端口、临时目录、全局环境变量或资源竞争问题。
3. **重复运行**：`pnpm exec vitest run --project e2e tests/e2e/foo.test.ts --repeats=5` 复现偶发失败；`--retry 2` 可验证是否随机抖动，但不要把 flaky 用 retry 掩盖。
4. **检查超时与等待**：挂起常见原因是未关闭的 `RunningWebServer`、SSE `AbortController`、Playwright `browser/context`、子进程或未 `await` 的 promise。确认 `finally` 中按顺序关闭，并用 `waitForTurns` / `waitForFile` 等状态轮询替代固定长 sleep。
5. **看报告**：查看 `tmp/test-results/<run-id>/report.json` 中失败用例的 `failureMessages` 与耗时；对比最慢用例是否接近 project 超时，必要时用 `HL_E2E_WORKERS` 降并发或调整单用例 timeout。
6. **平台差异**：Windows 文件占用删除失败时检查是否等待 server/browser 关闭后再 `rm` 并启用重试；Linux 上检查是否缺失系统依赖（Playwright `--with-deps`、Python 等）导致 skip/失败。
7. **定位最后卡住的用例**：使用 `--reporter=verbose` 或 `pnpm test:serial` 查看输出停在哪一个文件；CI 上可下载对应 artifact 的 `report.json` / `junit.xml` 辅助定位。




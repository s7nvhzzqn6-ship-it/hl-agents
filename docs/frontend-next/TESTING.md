# 新前端测试与性能基线

## 命令

- `pnpm check:next`：新包 + web-next 类型检查
- `pnpm test:next`：Vitest（jsdom + RTL）
- `pnpm arch:check:next`：新前端架构门禁
- `pnpm web:next:build`：新前端生产构建
- `pnpm test:next:ui`：新前端 Playwright 壳层/页面回归（需先构建 `apps/web/dist`）
- `pnpm web:smoke`：新前端 UI 冒烟脚本

## 测试分层

- 单元/组件（Vitest + RTL）：Kit、Overlays、AppShell/PageHeader、表单、feature 逻辑与 hooks。
- 集成：React Query + MSW mock HTTP/SSE + feature hooks。
- E2E（Playwright）：路由可达、PageHeader 固定按钮、移动端 Sheet、群聊/对话/连接/设置关键路径。
- 无障碍：`@axe-core/playwright`（关键页面扫描）。

## 已覆盖基线

- `src/ui/kit/kit.test.tsx`：Button/Badge/Avatar/EmptyState、AppShell 自动侧栏切换与关闭 X、Modal 语义与关闭。
- `tests/next/frontend-next-shell.test.ts`：路由、统一 PageHeader 按钮、旧深链重定向与移动端侧栏。
- `tests/next/frontend-next-pages.test.ts`：全部页面路由可达与 PageHeader 基线。
- `tests/next/frontend-next-flow.test.ts`：对话发送/流式回复、新建本地群聊弹窗。
- `tests/next/frontend-next-ux.test.ts`：分组侧栏、搜索与折叠持久化、头部固定（滚到底不消失）、根页面/子页面关闭语义、Windows 风格窗口控制（mock 桌面 bridge）、登录页窗口控制、移动端无横向溢出与抽屉 Esc/角色。
- `tests/next/frontend-next-interact.test.ts`：逐页模拟人工点击：对话/今天/助理（新建 Bot、完整配置 Tab）/连接/Gateway/能力/资源库/例行任务/设置/UI Kit/本地群聊。
- `tests/next/frontend-next-gateway-interact.test.ts`：Gateway 模式点击交互：好友分组、连接页三 Tab、邀请中心、共享群聊进入/发送/关闭返回。
- `tests/next/frontend-next-right-sidebar.test.ts`：右侧多标签侧边栏点击 E2E：打开/新建文件·终端·浏览器·产物·远程桌面标签、切换与关闭标签、拖拽宽度持久化、最大化/还原、Esc 收起与焦点归还、仅在对话页显示、移动端弹窗无横向溢出。
- `tests/next/frontend-next-execution-trace.test.ts`：对话执行过程显示 E2E：折叠态轮数/步数/用时/异常与首次调用摘要、展开轮次分组、展开步骤参数输出详情、展开全部/折叠、旧记录按顺序平铺与分页、移动端无横向溢出。
- `tests/next/frontend-next-avatar.test.ts`：桌面形象「悦悦」占位页（`/avatar.html`）：浏览器预览状态切换、字幕气泡、透明窗口尺寸适配与无横向溢出；桌面冒烟脚本额外校验桌宠窗口与 preload 桥。
- 旧 UI 回归已适配新界面：`tests/e2e/today-ui.test.ts`（新事项弹窗标题/详情）、`tests/e2e/local-anonymous-ui.test.ts`（侧栏「连接」入口与本地匿名不请求 Gateway）、`tests/e2e/memory-ui.test.ts`。
- `pnpm ios:smoke`：iOS PWA 视口/键盘避让（`.app-shell`/`keyboard-open`/`.composer-dock`）、触屏输入 ≥16px、多行自增高、`?turn=` 深链与 SW postMessage 高亮、新版本提示。

## 性能关注

- 路由级懒加载与 chunk 拆分；Markdown/高亮/重型组件跟随所在页面 chunk。
- 流式文本增量局部更新（不触发整页/全部回合重渲染）；SSE 刷新合并；长列表使用虚拟滚动。
- 构建体积用 `rollup-plugin-visualizer` 分析；`pnpm web:next:build` 输出 chunk 体积作为基线。

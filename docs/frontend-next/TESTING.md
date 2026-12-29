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
- `tests/next/`：新前端 Playwright 冒烟（待接入真实 Host Harness 后补充）。

## 性能关注

- 路由级懒加载与 chunk 拆分；Markdown/高亮/重型组件跟随所在页面 chunk。
- 流式文本增量局部更新（不触发整页/全部回合重渲染）；SSE 刷新合并；长列表使用虚拟滚动。
- 构建体积用 `rollup-plugin-visualizer` 分析；`pnpm web:next:build` 输出 chunk 体积作为基线。

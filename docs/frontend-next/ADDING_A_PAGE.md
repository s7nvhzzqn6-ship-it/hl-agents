# 新增页面 / Feature 规范（DoD）

1. **目录**：`packages/client-next/src/features/<feature>/`
   - `index.tsx` 只导出页面/公共组件；内部实现拆分到 `components/`、`hooks/`、`model.ts`。
2. **路由**：在 `src/app/routes.tsx` 注册（按需 `lazyNamed` 加载）；旧深链在 `LEGACY_PAGE_ROUTES` 或兼容层处理。
3. **布局**：页面必须使用 `PageLayout` + `PageHeader`；禁止自行实现侧栏按钮 / 关闭 X。
4. **组件**：只组合 `ui/kit`、`ui/overlays`、`ui/layout`、`ui/patterns`；禁止直接 import Radix/sonner/cmdk 或旧 `packages/client/src/ui`。
5. **数据**：服务端数据用 React Query + feature hooks；不直接 `fetch`；不 `new EventSource`（用 `core` 的事件 hooks）。
6. **状态**：loading / empty / error / 无权限 / 离线状态齐全；错误用 `ErrorState` 或原位提示。
7. **权限**：客户端只做展示与交互门禁，真实权限由 Host/Gateway 校验。
8. **响应式**：桌面 1440px 与移动 390px 验证；弹层在移动端使用统一底部 Sheet 行为。
9. **无障碍**：按钮/图标按钮有 `aria-label`，键盘可操作，Escape 可关闭弹层，焦点可归还。
10. **测试**：至少一个 Vitest/RTL 用例（组件或交互）；关键流程补 Playwright（`tests/next/`）。
11. **检查**：`pnpm check:next`、`pnpm test:next`、`pnpm arch:check:next`、`pnpm web:next:build` 通过。

## 模板

```tsx
import { PageHeader, PageLayout } from "../../ui/layout/index.ts";
import { Button } from "../../ui/kit/index.ts";

export function ExamplePage() {
  return (
    <PageLayout header={<PageHeader title="示例" subtitle="说明" actions={<Button variant="primary">操作</Button>} />}>
      {/* 页面内容 */}
    </PageLayout>
  );
}
```

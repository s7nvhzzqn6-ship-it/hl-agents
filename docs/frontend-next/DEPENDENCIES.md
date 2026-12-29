# 新前端依赖清单（frontend-next）

## 运行时

| 依赖 | 用途 | 封装边界 |
|---|---|---|
| `@radix-ui/react-*`（dialog/alert-dialog/popover/dropdown-menu/tabs/tooltip/select/checkbox/switch/label/separator/collapsible/accordion） | 无障碍基础交互 | 仅限 `ui/kit`、`ui/overlays`，features 不得直接引用 |
| `sonner` | Toast | `ui/overlays/Toast.tsx` |
| `cmdk` | 命令面板/搜索 | `ui/overlays/CommandMenu.tsx` |
| `react-router-dom` | 路由 | `app/routes.tsx` / 页面 hooks |
| `@tanstack/react-query` | 服务端数据缓存/失效 | `core/query.ts` + feature hooks |
| `@tanstack/react-virtual` | 长列表虚拟滚动 | feature 内部（按需） |
| `react-hook-form` + `@hookform/resolvers` + `zod` | 表单与校验 | feature 表单 |
| `clsx` + `tailwind-merge` + `class-variance-authority` | class 合并与变体 | `ui/kit` |
| `lucide-react` | 图标 | 全应用（按图标引入） |
| `react-resizable-panels` | 可拖拽分栏（按需） | `features/panels` 等 |
| `react-markdown` + `remark-gfm` + `rehype-highlight` | Markdown 渲染 | `ui/patterns/Markdown.tsx` |
| `@hl/contracts`、`@hl/client/core` | 类型与既有稳定 Host 传输 | `core/` 统一 re-export |

## 开发/测试

- `vitest`、`@testing-library/react`、`@testing-library/user-event`、`@testing-library/jest-dom`、`msw`、`jsdom`
- `playwright`（根依赖）、`@axe-core/playwright`（根依赖）
- `rollup-plugin-visualizer`（根依赖）

## 明确未引入

Mantine、Ant Design、MUI、Chakra UI、PrimeReact、Storybook、framer-motion、lodash、moment。

## 新增依赖规则

1. 写明用途、替代方案评估、gzip 影响、license、React 19/Vite 7 兼容性。
2. 第三方 UI 依赖必须封装在 `ui/kit` / `ui/overlays`。
3. 构建后检查 chunk 体积；超过预算需拆分或替换。

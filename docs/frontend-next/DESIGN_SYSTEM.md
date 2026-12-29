# 新前端设计系统

## 组件分层

1. **Tokens**：`packages/client-next/src/ui/design/tokens.css`（颜色、间距、圆角、阴影、字体、动效、层级）。
   - 浅色/深色通过 `<html data-theme="dark|light">` 切换；强调色支持 `data-accent="teal|indigo|rose"`（默认 copper）。
   - 业务组件禁止硬编码 hex / 手写 z-index / 手写弹层阴影。
2. **Kit**：`ui/kit` — Button、IconButton、Badge、Avatar、Card、Input、Textarea、Select、FieldLabel、Spinner、Skeleton、EmptyState、ErrorState、LoadingState、Tabs、Tooltip、Checkbox、Switch。
3. **Overlays**：`ui/overlays` — Modal、ConfirmDialog、Popover、DropdownMenu、CommandMenu、Toaster/toast。
   - Modal 桌面居中、移动端底部 Sheet；自动焦点陷阱、Escape、遮罩关闭、关闭按钮与焦点归还。
4. **Layout**：`ui/layout` — AppShell、PageHeader、PageLayout、SidebarSection、SidebarRow、ShellContext。
   - `PageHeader` 自动提供侧栏开合按钮与关闭 X；页面只声明 title / badges / subtitle / actions / menu。
5. **Patterns**：`ui/patterns` — MarkdownBody 等业务无关组合组件。
6. **Features**：业务页面只组合上述组件与 feature hooks。

## 使用规则

- 页面统一使用 `PageLayout` + `PageHeader`，不手写头部按钮、不手写弹层。
- 图标使用 `lucide-react`（按图标导入）。
- 表单使用 `Input/Textarea/Select/FieldLabel` + react-hook-form + zod；校验错误就近展示。
- 通知使用 `toast`（`ui/overlays`）。
- 加载/空/错误/无权限状态使用 `LoadingState / EmptyState / ErrorState`。
- 展示页：`/ui-kit`（需登录后访问），用于审阅组件默认样式与交互。

## 主题

- `useThemeStore` 管理 `theme` 与 `accent`，持久化到 `localStorage`（`hl.theme` / `hl.accent`），`ThemeEffect` 同步到 `<html data-theme data-accent>`。
- 深色模式选择器：`@custom-variant dark (&:where([data-theme="dark"], [data-theme="dark"] *));`（见 `apps/web-next/src/styles.css`）。

/** MCP 侧栏叠层。数值越大越靠上，Escape 按这个顺序从外往里关。 */
export type McpOverlay = "draft" | "import" | "catalog" | "detail";

/**
 * 当前最上面的一层。
 * 编辑草稿盖住详情（否则「编辑」表单会被详情挡住）；
 * 导入 / 预设与详情同级时，后打开的导入盖住预设，二者都盖住详情。
 */
export function topMcpOverlay(flags: {
  draft: boolean;
  importOpen: boolean;
  catalogOpen: boolean;
  detail: boolean;
}): McpOverlay | null {
  if (flags.draft) return "draft";
  if (flags.importOpen) return "import";
  if (flags.catalogOpen) return "catalog";
  if (flags.detail) return "detail";
  return null;
}

// 已迁至 @hl/domain-bots，此处显式重导出保持 host 引用兼容。
export {
  MCP_DEMO_SERVER,
  McpServerError,
  normalizeMcpServer,
  parseServerDocument,
  McpServerStore,
  toMcpToolView,
  buildMcpViews,
} from "@hl/domain-bots";
export type {
  McpServerErrorCode,
  McpManifest,
  MergedMcpServer,
  ParsedServerDocument,
} from "@hl/domain-bots";

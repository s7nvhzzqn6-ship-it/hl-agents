/** 领域门面聚合 barrel：新增门面只需在此登记一处。 */
export * from "@hl/domain-bots";
export * from "@hl/capabilities";
export * from "./capability-changes.ts";
export * from "@hl/domain-memory";
export * from "@hl/contracts";
export * from "@hl/domain-intelligence";
export * from "./runtime.ts";
export * from "@hl/domain-automation";
export * from "./tasks-api.ts";
export * from "./web-jobs-api.ts";
export * from "./documents-api.ts";
export * from "@hl/domain-observability";
export * from "@hl/domain-security";
// 名称在领域包与契约包间重复时，保持原先由 @hl/contracts 提供的定义。
export type { ConnectorKind, ConnectorSourceKind, FactProposal } from "@hl/contracts";
export * from "./tools/gateway-tools.ts";
export * from "./tools/mcp-tools.ts";

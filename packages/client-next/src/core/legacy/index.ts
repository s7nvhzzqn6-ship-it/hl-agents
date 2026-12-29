/**
 * 旧前端纯逻辑模块的兼容出口。
 * 这些模块不依赖 React/DOM，供单元测试与迁移期的新前端代码复用；
 * 旧 packages/client/src/ui 下的实现暂时保留，待最终清理时再移除。
 */
export * from "./artifact-kinds.ts";
export * from "./artifacts.ts";
export * from "./bot-settings-registry.ts";
export * from "./conversation-cache.ts";
export * from "./delegation-detail.ts";
export * from "./execution-groups.ts";
export * from "./pcap.ts";
export * from "./proactive-model.ts";
export * from "./router-core.ts";
export * from "./bot-settings/tool-labels.ts";
export * from "./code-agent/run-log.ts";
export * from "./i18n/index.ts";
export * from "./mcp/draft.ts";
export * from "./mcp/overlays.ts";

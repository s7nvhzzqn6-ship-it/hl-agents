import type { DomainModule } from "@hl/contracts";

/** 记忆/知识/上下文压缩 */
export * from "./memory.ts";
export * from "./local-git.ts";
export * from "./facts.ts";
export * from "./episodes.ts";
export * from "./knowledge.ts";
export * from "./knowledge-share.ts";
export * from "./context-cache.ts";
export * from "./context-plan.ts";
export * from "./workspace-changes.ts";
export * from "./fact-proposals.ts";
export * from "./categories.ts";
export * from "./memory-history.ts";
export * from "./timeline.ts";
export * from "./memory-tidy.ts";

export * from "./consolidation-runner.ts";
export * from "./consolidation.ts";
export * from "./context-tools.ts";
export * from "./fact-extractor.ts";
export * from "./knowledge-api.ts";
export * from "./knowledge-tools.ts";
export * from "./memory-api.ts";
export * from "./memory-tools.ts";
export const memoryDomain: DomainModule = { id: "memory", execution: "control" };

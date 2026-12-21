import type { DomainModule } from "@hl/contracts";

/** 记忆/知识/上下文压缩 */
export * from "./memory.ts";
export * from "./local-git.ts";
export * from "./facts.ts";
export * from "./episodes.ts";
export * from "./knowledge.ts";
export * from "./context-cache.ts";
export * from "./context-plan.ts";
export * from "./workspace-changes.ts";
export * from "./fact-proposals.ts";

export const memoryDomain: DomainModule = { id: "memory", execution: "control" };

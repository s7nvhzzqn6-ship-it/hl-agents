import type { DomainModule } from "@hl/contracts";

/** 定时/工作流/文件触发 */
export * from "./scheduled-tasks.ts";
export * from "./workflows.ts";

export * from "./automation-tools.ts";
export * from "./file-watcher.ts";
export * from "./notifications.ts";
export * from "./scheduled-api.ts";
export * from "./workflow-api.ts";
export * from "./workflow-expression.ts";
export * from "./workflow-glue.ts";
export const automationDomain: DomainModule = { id: "automation", execution: "control" };

import type { DomainModule } from "@hl/contracts";

/** 定时/工作流/文件触发 */
export * from "./scheduled-tasks.ts";
export * from "./workflows.ts";

export const automationDomain: DomainModule = { id: "automation", execution: "control" };

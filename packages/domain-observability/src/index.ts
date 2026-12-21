import type { DomainModule } from "@hl/contracts";

/** usage/diagnostics/backup */
export * from "./usage.ts";
export * from "./diagnostics.ts";
export * from "./backup.ts";

export * from "./diagnostics-tools.ts";
export * from "./usage-api.ts";
export const observabilityDomain: DomainModule = { id: "observability", execution: "control" };

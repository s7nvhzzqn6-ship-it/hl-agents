import type { DomainModule } from "@hl/contracts";

/** vault/secrets/信任 */
export * from "./secrets.ts";
export * from "./vault.ts";
export * from "./notes.ts";

export const securityDomain: DomainModule = { id: "security", execution: "control" };

export * from "./state-types.ts";
import type { DomainModule } from "@hl/contracts";

/** 身份/CRUD/委派/收件箱/会话状态 */
export * from "./bots.ts";

export * from "./connector-library.ts";
export * from "./settings.ts";
export const botsDomain: DomainModule = { id: "bots", execution: "control" };
import type { DomainModule } from "@hl/contracts";

/** 用户认证与会话：用户名密码登录、Session、角色权限 */
export * from "./password.ts";
export * from "./users.ts";
export * from "./sessions.ts";

export const authDomain: DomainModule = { id: "auth", execution: "control" };

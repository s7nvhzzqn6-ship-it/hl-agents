import type { DomainModule } from "@hl/contracts";

/** 自学习/诊断/主动思考 */
export * from "./learning-guard.ts";
export * from "./learning-relevance.ts";
export * from "./learning.ts";
export * from "./learning-rules.ts";
export * from "./learning-preferences.ts";
export * from "./learning-soul.ts";
export * from "./learning-recall.ts";
export * from "./learning-reflect.ts";
export * from "./learning-outcome.ts";
export * from "./learning-eval.ts";
export * from "./improvement-ledger.ts";
export * from "./self-improvement.ts";
export * from "./learning-skill-outcomes.ts";
export * from "./learning-skills.ts";
export * from "./diagnosis.ts";
export * from "./diagnosis-engine.ts";
export * from "./json.ts";

export * from "./learning-relevance.ts";

export * from "./notification-preferences.ts";
export * from "./proactive-api.ts";
export * from "./proactive-engine.ts";
export * from "./proactive.ts";
export const intelligenceDomain: DomainModule = { id: "intelligence", execution: "control" };
export interface PermissionOption {
  optionId?: string;
  kind?: string;
  name?: string;
}

export interface PermissionRequest {
  sessionId?: string;
  toolCall?: unknown;
  options?: PermissionOption[];
}

export interface PermissionDecision {
  allow: boolean;
  optionId?: string;
  reason: string;
}

/**
 * 审批策略。
 *
 * v1 只有 allowAll；P4 的分级链（静态规则 → 子 Bot → 主 Bot → 用户）实现同一个接口即可替换，
 * 不需要改 ACP 客户端。
 */
export interface ApprovalPolicy {
  decide(request: PermissionRequest): Promise<PermissionDecision>;
}

export interface AuditSink {
  record(entry: {
    tier: number;
    request: string;
    decision: string;
    reason: string;
    latencyMs: number;
  }): Promise<void> | void;
}

function pickOption(options: PermissionOption[] | undefined): PermissionOption | undefined {
  if (!options || options.length === 0) return undefined;
  return (
    options.find((option) => option.kind === "allow_always") ??
    options.find((option) => option.kind === "allow_once") ??
    options[0]
  );
}

/** v1：一律放行，但仍落审计；真正的第一道闸是 code_task 的 destructive 确认 */
export function allowAllPolicy(audit?: AuditSink): ApprovalPolicy {
  return {
    async decide(request) {
      const started = Date.now();
      const option = pickOption(request.options);
      const decision: PermissionDecision = {
        allow: true,
        optionId: option?.optionId,
        reason: "v1 auto-approve",
      };
      await audit?.record({
        tier: 0,
        request: describeRequest(request),
        decision: "allow",
        reason: decision.reason,
        latencyMs: Date.now() - started,
      });
      return decision;
    },
  };
}

/**
 * 只读档：除了「退出只读模式」之外全部放行。
 *
 * 关键点是拒绝 ExitPlanMode —— CodeBuddy 在 plan 模式下会请求退出计划模式，
 * 一旦放行它就获得写权限，前面的只读就形同虚设。这里必须由宿主拒绝。
 */
export function readOnlyPolicy(audit?: AuditSink): ApprovalPolicy {
  return {
    async decide(request) {
      const started = Date.now();
      const name = toolNameOf(request);
      const escalate = /exitplanmode|switch.?mode|set.?mode|approve/i.test(name);
      const option = pickOption(request.options);
      const decision: PermissionDecision = escalate
        ? { allow: false, reason: `只读挂载拒绝提升权限：${name}` }
        : { allow: true, optionId: option?.optionId, reason: "只读挂载：允许只读动作" };
      await audit?.record({
        tier: 0,
        request: name,
        decision: decision.allow ? "allow" : "deny",
        reason: decision.reason,
        latencyMs: Date.now() - started,
      });
      return decision;
    },
  };
}

/** 从不同 provider 的 toolCall 结构里取一个稳定的工具名 */
export function toolNameOf(request: PermissionRequest): string {
  const call = request.toolCall as Record<string, unknown> | undefined;
  if (!call) return "unknown";
  const meta = call._meta as Record<string, unknown> | undefined;
  const fromMeta = meta?.["codebuddy.ai/toolName"];
  if (typeof fromMeta === "string" && fromMeta) return fromMeta;
  if (typeof call.toolName === "string" && call.toolName) return call.toolName;
  if (typeof call.title === "string" && call.title) return call.title;
  if (typeof call.kind === "string" && call.kind) return call.kind;
  return "unknown";
}

export function describeRequest(request: PermissionRequest): string {
  return toolNameOf(request).slice(0, 200);
}

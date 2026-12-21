/**
 * 挂起/恢复原语接口（铺路：本次只定义契约）。
 * 蓝本：packages/host/src/manager/approvals.ts 的
 *      requestToolApproval / resolveApproval（Promise + Map + 定时器 + 外部事件 resolve）。
 */

export interface SuspendedRequest<TResult = unknown> {
  id: string;
  kind: "approval" | "wait" | "queue" | "steer";
  createdAt: number;
  /** 超时时间（毫秒）；到期按 rejected/timeout 处理 */
  timeoutMs?: number;
  /** 恢复时需要携带的上下文 */
  context?: Record<string, unknown>;
}

export interface SuspendedRegistry<TResult = unknown> {
  suspend(request: SuspendedRequest<TResult>): Promise<TResult>;
  resume(id: string, result: TResult): boolean;
  cancel(id: string, reason?: string): boolean;
  /** 重启后按同一 id 重新注册（工作流审批恢复用） */
  reregister(request: SuspendedRequest<TResult>): Promise<TResult>;
  readonly pending: readonly string[];
  dispose(): void;
}

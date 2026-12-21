/**
 * 通用状态机内核接口（铺路：本次只定义契约，不替换现有流转逻辑）。
 * 蓝本：packages/host/src/manager/workflow-api.ts 的 continueWorkflowRun
 *      （持久化状态 + 挂起/恢复 + 重启恢复）。
 *
 * 设计约束：
 *   - 内核不感知并发准入/资源闸门（TurnAdmission 留在 runtime 层）
 *   - origin / 跨基座 seq 为可选字段，内核不感知分布式语义
 *   - 状态快照可持久化，支持外部事件恢复挂起态
 */

export interface FsmEvent<TPayload = unknown> {
  type: string;
  payload?: TPayload;
  /** 事件来源（未来多节点）；本次不赋值 */
  origin?: { hostId?: string; nodeId?: string };
  /** 事件序号（未来跨基座去重）；本次可选 */
  seq?: number;
}

export interface TransitionContext<TState, TPayload = unknown> {
  state: TState;
  event: FsmEvent<TPayload>;
  /** 副作用提交器：由宿主注入，内核不直接做 IO */
  emit: (effect: string, data?: unknown) => void;
}

export interface TransitionResult<TState> {
  state: TState;
  /** 进入/退出动作名，由宿主执行 */
  actions?: string[];
}

export interface FsmDefinition<TState, TPayload = unknown> {
  id: string;
  initial: TState;
  /** 状态转移：返回新状态；返回 null 表示该事件在此状态被忽略 */
  transition: (ctx: TransitionContext<TState, TPayload>) => TransitionResult<TState> | null;
  /** 终止态判定 */
  isTerminal?: (state: TState) => boolean;
}

/** 持久化快照：含代次与序号，支持崩溃恢复 */
export interface FsmSnapshot<TState> {
  version: number;
  fsmId: string;
  state: TState;
  seq: number;
  updatedAt: number;
  /** 挂起态令牌（如有） */
  suspended?: SuspendedToken;
}

/** 状态机运行实例接口（由宿主实现） */
export interface FsmRuntime<TState, TPayload = unknown> {
  readonly definition: FsmDefinition<TState, TPayload>;
  readonly snapshot: FsmSnapshot<TState>;
  dispatch(event: FsmEvent<TPayload>): Promise<TransitionResult<TState>>;
  restore(snapshot: FsmSnapshot<TState>): Promise<void>;
}

/** 挂起态令牌：外部事件恢复的锚点（审批/等待/排队统一抽象） */
export interface SuspendedToken {
  kind: "approval" | "wait" | "queue" | "steer";
  id: string;
  resumeAt?: number;
}

import type { WorkspaceEnvironment } from "@hl/contracts";
import {
  botsAffectedByConnector as byConnector,
  botsAffectedByMcp as byMcp,
  botsAffectedBySkill as bySkill,
  type RuntimeCtx,
} from "./runtime.ts";
import {
  hostEventForChange,
  type CapabilityChange,
  type CapabilityCoordinatorOptions,
  type CapabilityKind,
} from "@hl/capabilities";

// 纯契约与 hostEventForChange 已迁至 @hl/capabilities，此处重导出保持 host 内部引用兼容。
export { hostEventForChange } from "@hl/capabilities";
export type { CapabilityChange, CapabilityCoordinatorOptions, CapabilityKind } from "@hl/capabilities";

/** 统一影响面计算：分派到各能力的现有实现，新增能力在此登记即可 */
export function botsAffectedByCapability(
  ctx: RuntimeCtx,
  kind: CapabilityKind,
  id?: string,
  env?: WorkspaceEnvironment,
): string[] {
  switch (kind) {
    case "mcp":
      return byMcp(ctx, id);
    case "skill":
      return bySkill(ctx, id, env);
    case "connector":
      return byConnector(ctx, id);
    case "plugin":
      return [...ctx.states.keys()];
    default:
      return [];
  }
}

/** 变更协调器：合并"计算影响面 → 重建 → 广播"三步（依赖 host 的 RuntimeCtx，保留在 host） */
export class CapabilityChangeCoordinator {
  private timer: NodeJS.Timeout | null = null;
  private pending = new Map<string, CapabilityChange>();
  private readonly ctx: RuntimeCtx;
  private readonly options: CapabilityCoordinatorOptions;

  constructor(ctx: RuntimeCtx, options: CapabilityCoordinatorOptions) {
    this.ctx = ctx;
    this.options = options;
  }

  submit(change: CapabilityChange): void {
    const key = change.kind + ":" + (change.id ?? "*");
    this.pending.set(key, change);
    if (this.timer) return;
    const delay = this.options.debounceMs ?? 0;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, delay);
    this.timer.unref?.();
  }

  async notifyNow(change: CapabilityChange, broadcast = true): Promise<void> {
    const affected = botsAffectedByCapability(this.ctx, change.kind, change.id, change.env);
    if (affected.length > 0) await this.options.rebuild(affected);
    if (broadcast) {
      const event = hostEventForChange(change);
      if (event) this.options.broadcast(event);
    }
  }

  flush(): void {
    const changes = [...this.pending.values()];
    this.pending.clear();
    const affected = new Set<string>();
    for (const change of changes) {
      for (const botId of botsAffectedByCapability(this.ctx, change.kind, change.id, change.env)) {
        affected.add(botId);
      }
    }
    if (affected.size > 0) {
      void Promise.resolve(this.options.rebuild(affected)).catch((error) => {
        console.error("[capability] rebuild failed", error);
      });
    }
    for (const change of changes) {
      const event = hostEventForChange(change);
      if (event) this.options.broadcast(event);
    }
  }

  dispose(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.pending.clear();
  }
}

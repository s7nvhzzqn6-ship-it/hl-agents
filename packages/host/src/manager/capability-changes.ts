import type { HostEvent, WorkspaceEnvironment } from "@hl/contracts";
import {
  botsAffectedByConnector as byConnector,
  botsAffectedByMcp as byMcp,
  botsAffectedBySkill as bySkill,
  type RuntimeCtx,
} from "./runtime.ts";

/**
 * 能力变更统一通道（P1）。
 *
 * 背景：MCP / Skills / Connectors 三套能力此前各自维护
 *   - botsAffectedByXxx 影响面计算
 *   - 变更后的 runtime 重建与防抖（MCP 有 1s 定时器，其余直接重建）
 *   - HostEvent 广播
 * 本模块把这些收敛为单一入口，供现有 API 与后续插件系统共用。
 *
 * 注意：这里只统一"影响面计算 + 变更通知的编排"，不改变
 * createRuntime 的工具装配语义——各能力仍按原通道注入，行为不变。
 */

export type CapabilityKind = "mcp" | "skill" | "connector" | "plugin";

export interface CapabilityChange {
  kind: CapabilityKind;
  /** 能力项标识（server 名 / 技能名 / 连接器 id / 插件 id）；省略表示整类变化 */
  id?: string;
  action: "created" | "updated" | "removed" | "toggled" | "refreshed" | "installed" | "uninstalled" | "enabled" | "disabled" | "status" | "token";
  env?: WorkspaceEnvironment;
}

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
      // 插件在 P2 接入：默认全部 Bot（插件按 enabledPlugins 自行过滤前的安全兜底）
      return [...ctx.states.keys()];
    default:
      return [];
  }
}

function connectorActionOf(action: CapabilityChange["action"]): "enabled" | "disabled" | "token" | "status" {
  if (action === "installed" || action === "created" || action === "toggled" || action === "updated") return "enabled";
  if (action === "uninstalled" || action === "removed") return "disabled";
  if (action === "token") return "token";
  return "status";
}

/** 把能力变更转成对外广播的 HostEvent；集中类型映射，避免各 API 各写一套 */
export function hostEventForChange(change: CapabilityChange): HostEvent | null {
  const { kind, id, action } = change;
  switch (kind) {
    case "mcp":
      return { type: "mcp.changed", action: action === "installed" ? "created" : action === "uninstalled" ? "removed" : (action as "created" | "updated" | "removed" | "toggled" | "restarted" | "refreshed") };
    case "skill":
      return { type: "skill.changed", id: id ?? "", action: action as "installed" | "removed" | "updated" | "refreshed" };
    case "connector":
      return { type: "connector.changed", action: connectorActionOf(action) };
    case "plugin":
      return { type: "plugin.changed", id, action: action as "installed" | "removed" | "updated" | "refreshed" };
    default:
      return null;
  }
}

export interface CapabilityCoordinatorOptions {
  /** 变更提交后的实际重建回调；由宿主注入 rebuildRuntimesFor 等 */
  rebuild: (botIds: Iterable<string>) => void | Promise<void>;
  broadcast: (event: HostEvent) => void;
  /** 防抖毫秒数；MCP 周期刷新用 1000，其他能力默认 0（立即） */
  debounceMs?: number;
}

/**
 * 变更协调器：合并"计算影响面 → 重建 → 广播"三步。
 * MCP 用它取代私有 mcpRebuildTimer；skills/connectors 后续可复用。
 */
export class CapabilityChangeCoordinator {
  private timer: NodeJS.Timeout | null = null;
  private pending = new Map<string, CapabilityChange>();
  private readonly ctx: RuntimeCtx;
  private readonly options: CapabilityCoordinatorOptions;

  constructor(ctx: RuntimeCtx, options: CapabilityCoordinatorOptions) {
    this.ctx = ctx;
    this.options = options;
  }

  /**
   * 提交一个能力变更；节流语义：首个变更启动计时器，窗口内后续变更合并，
   * 到点统一处理。不能重置计时器——否则频繁触发（MCP 多 server 刷新）会饿死重建。
   */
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

  /**
   * 立即应用单条变更（await 重建完成），供要求同步语义的能力 API 使用。
   * broadcast=false 用于广播已由其它通道负责的能力（如 connector 的 onChange）。
   */
  async notifyNow(change: CapabilityChange, broadcast = true): Promise<void> {
    const affected = botsAffectedByCapability(
      this.ctx, change.kind, change.id, change.env,
    );
    if (affected.length > 0) await this.options.rebuild(affected);
    if (broadcast) {
      const event = hostEventForChange(change);
      if (event) this.options.broadcast(event);
    }
  }

  /** 立即处理所有挂起的变更 */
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
        // 重建失败不能变成未处理的 Promise 拒绝；记录后仍继续广播变更事件
        console.error("[capability] rebuild failed", error);
      });
    }
    for (const change of changes) {
      const event = hostEventForChange(change);
      if (event) this.options.broadcast(event);
    }
  }

  /** 关闭时清理定时器，避免进程退出前残留 */
  dispose(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.pending.clear();
  }
}
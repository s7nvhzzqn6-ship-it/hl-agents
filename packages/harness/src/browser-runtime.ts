import type {
  BrowserAuditEvent,
  BrowserEvent,
  BrowserHandoffResult,
  BrowserPageOpenInput,
  BrowserPageView,
  BrowserRisk,
  BrowserRuntime,
  BrowserRuntimeContext,
  BrowserScriptRequest,
  BrowserScriptResult,
  BrowserSnapshotOptions,
  BrowserSnapshotView,
  BrowserSpaceCreateInput,
  BrowserSpaceView,
  BrowserStorageState,
} from "@hl/contracts";
import type { BrowserControl } from "./tools/browser-ui.ts";

export type { BrowserRuntime } from "@hl/contracts";

/** 保留底层 control，便于现有 browser_* 工具在 Phase B 零行为变更地继续工作。 */
export interface BrowserRuntimeAdapter extends BrowserRuntime {
  readonly control: BrowserControl;
}

function callerMeta(ctx?: BrowserRuntimeContext): Record<string, unknown> | undefined {
  if (!ctx) return undefined;
  return {
    botId: ctx.botId,
    turnId: ctx.turnId,
    ...(ctx.workspace ? { workspace: ctx.workspace } : {}),
    ...(ctx.policy ? { policy: ctx.policy } : {}),
  };
}

/**
 * 把底层 BrowserControl 包装成类型化 BrowserRuntime。
 * 现有 control.invoke 是临时 transport；新能力通过类型化方法自动携带调用身份与策略。
 */
export function createBrowserRuntime(control: BrowserControl): BrowserRuntimeAdapter {
  const transport = (method: string, args: Record<string, unknown> = {}): Promise<unknown> =>
    control.invoke(method, args);

  const call = <T>(
    method: string,
    args: Record<string, unknown>,
    ctx?: BrowserRuntimeContext,
  ): Promise<T> => {
    const meta = callerMeta(ctx);
    return transport(method, meta ? { ...args, caller: meta } : args) as Promise<T>;
  };

  return {
    control,

    invoke: transport,

    createSpace(ctx, input: BrowserSpaceCreateInput = {}): Promise<BrowserSpaceView> {
      return call("space.create", { ...input }, ctx);
    },

    listSpaces(ctx): Promise<BrowserSpaceView[]> {
      return call("space.list", {}, ctx);
    },

    selectSpace(ctx, spaceId): Promise<BrowserSpaceView> {
      return call("space.select", { spaceId }, ctx);
    },

    closeSpace(ctx, spaceId): Promise<boolean> {
      return call("space.close", { spaceId }, ctx);
    },

    openPage(
      ctx,
      spaceId,
      url,
      input: BrowserPageOpenInput = {},
    ): Promise<BrowserPageView> {
      return call("page.open", { spaceId, url, ...input }, ctx);
    },

    snapshot(
      ctx,
      pageId,
      input: BrowserSnapshotOptions = {},
    ): Promise<BrowserSnapshotView> {
      return call("snapshot.v2", { pageId, ...input }, ctx);
    },

    runScript(ctx, input: BrowserScriptRequest): Promise<BrowserScriptResult> {
      return call("script.run", { ...input }, ctx);
    },

    events(ctx, spaceId?: string): Promise<BrowserEvent[]> {
      return call("events.read", spaceId ? { spaceId } : {}, ctx);
    },

    pause(ctx, spaceId): Promise<void> {
      return call("space.pause", { spaceId }, ctx);
    },

    resume(ctx, spaceId): Promise<void> {
      return call("space.resume", { spaceId }, ctx);
    },

    takeover(ctx, spaceId): Promise<void> {
      return call("space.takeover", { spaceId }, ctx);
    },

    handoff(
      ctx,
      spaceId,
      reason,
    ): Promise<BrowserHandoffResult> {
      return call("handoff", { spaceId, reason }, ctx);
    },

    resolveHandoff(ctx, id): Promise<boolean> {
      return call("handoff.resolve", { id }, ctx);
    },

    cancelHandoff(ctx, id): Promise<boolean> {
      return call("handoff.cancel", { id }, ctx);
    },

    exportStorage(ctx, spaceId): Promise<BrowserStorageState> {
      return call("storage.export", { spaceId }, ctx);
    },

    importStorage(ctx, spaceId, state): Promise<boolean> {
      return call("storage.import", { spaceId, state }, ctx);
    },
  };
}

/** 仅供测试与诊断使用：构造一条审计事件的本地形状。 */
export function browserAuditEvent(input: {
  ctx: BrowserRuntimeContext;
  action: string;
  risk: BrowserRisk;
  ok: boolean;
  spaceId?: string;
  pageId?: string;
  target?: string;
  detail?: string;
}): BrowserAuditEvent {
  return {
    at: Date.now(),
    botId: input.ctx.botId,
    turnId: input.ctx.turnId,
    action: input.action,
    risk: input.risk,
    ok: input.ok,
    ...(input.spaceId ? { spaceId: input.spaceId } : {}),
    ...(input.pageId ? { pageId: input.pageId } : {}),
    ...(input.target ? { target: input.target } : {}),
    ...(input.detail ? { detail: input.detail } : {}),
  };
}

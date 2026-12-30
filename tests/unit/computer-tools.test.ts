import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ToolContext, ToolResult } from "@hl/agent-core";
import type { Provider } from "@hl/ai";
import {
  ComputerError,
  assessDanger,
  resetDangerState,
  parseComputerActionLine,
  parseLocalComputerCommand,
  resolveComputerVisualMode,
  createLinuxLocalBackend,
  createMacLocalBackend,
  createComputerBackend,
  createComputerTools,
  computerToolSummaries,
  probeComputer,
  type ComputerBackend,
  type ComputerStopReason,
  type ComputerToolsOptions,
  type GuardPayload,
} from "@hl/harness";
import type { ComputerUseSettingsView } from "@hl/contracts";
import { DEFAULT_COMPUTER_SETTINGS } from "@hl/contracts";

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
/** 1x1 JPEG（仅用于断言默认截图走 JPEG 字节与 mime） */
const JPEG_1X1 = Buffer.from(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==",
  "base64",
);
function shotBytesFor(outPath: string): Buffer {
  return /\.jpe?g$/i.test(outPath) ? JPEG_1X1 : PNG_1X1;
}

function context(workspace: string, signal = new AbortController().signal): ToolContext {
  return {
    turnId: "turn-test",
    runId: "run-test",
    workspace,
    signal,
    log: () => {},
    budget: { maxSteps: 8, maxToolCalls: 8 },
    callId: "call-test",
  };
}

interface FakeOptions {
  platform?: string;
  stopped?: boolean;
  stopReason?: ComputerStopReason | null;
  results?: Record<string, (payload: Record<string, unknown>) => Record<string, unknown>>;
}

function fakeBackend(options: FakeOptions = {}) {
  const platform = options.platform ?? "win32";
  const stateDir = path.join(os.tmpdir(), `hl-fake-computer-${Math.random().toString(36).slice(2)}`);
  const calls: Array<{ script: string; payload: Record<string, unknown> }> = [];
  const guards: GuardPayload[] = [];
  const stops: Array<{ hard?: boolean } | undefined> = [];
  let stopped = options.stopped ?? false;
  let reason: ComputerStopReason | null = options.stopReason ?? (stopped ? "hotkey" : null);
  let running = false;

  const runPs: ComputerBackend["runPs"] = async (script, payload) => {
    calls.push({ script, payload });
    const key = `${script}:${String(payload.action ?? "")}`;
    const custom = options.results?.[key];
    if (custom) return { ok: true, ...custom(payload) };
    if (key === "input.ps1:getpos") return { ok: true, cursor: [10, 20] };
    if (key === "input.ps1:type") {
      return { ok: true, chars: String(payload.text ?? "").length, sendEnter: payload.sendEnter === true };
    }
    if (script === "capture.ps1") {
      const outPath = String(payload.outPath ?? "");
      if (outPath) {
        await mkdir(path.dirname(outPath), { recursive: true });
        await writeFile(outPath, shotBytesFor(outPath));
      }
      return {
        ok: true,
        path: outPath,
        width: 100,
        height: 50,
        virtual_offset: [0, 0],
        scale: Number(payload.scale ?? 1),
      };
    }
    if (key === "observe.ps1:foreground") {
      return { ok: true, foreground: { handle: 100, title: "Demo", pid: 42 } };
    }
    if (key === "observe.ps1:windows") {
      return {
        ok: true,
        windows: [
          {
            handle: 100,
            title: "Demo",
            process: "app",
            rect: { x: 0, y: 0, w: 800, h: 600 },
            focused: true,
          },
        ],
      };
    }
    if (key === "observe.ps1:snapshot") {
      return {
        ok: true,
        observation: {
          window: { handle: 100, title: "Demo", process: "app" },
          capturedAt: "2026-01-01T00:00:00Z",
          truncated: false,
        },
        elements: [
          {
            id: "hwnd=100|role=Button|name=OK|nth=0|auto=okBtn",
            role: "Button",
            name: "OK",
            autoId: "okBtn",
            rect: { x: 1, y: 2, w: 3, h: 4 },
            enabled: true,
            value: null,
          },
        ],
      };
    }
    if (key === "observe.ps1:act") {
      return { ok: true, action: payload.kind, window: { handle: 100, title: "Demo" } };
    }
    if (key === "observe.ps1:window") {
      return {
        ok: true,
        action: payload.kind,
        handle: payload.handle,
        ...(payload.kind === "move" ? { rect: payload.rect } : {}),
      };
    }
    if (key === "observe.ps1:wait") return { ok: true, found: true };
    if (key === "observe.ps1:probe") {
      return {
        ok: true,
        powershell: "5.1",
        edition: "Desktop",
        uia: true,
        tempDir: stateDir,
        tempWritable: true,
      };
    }
    return { ok: true };
  };

  const backend: ComputerBackend = {
    platform,
    supported: platform === "win32",
    stateDir,
    runPs,
    ensureGuard: async (payload = {}) => {
      guards.push(payload);
      running = true;
      return true;
    },
    stopGuard: async (opts) => {
      stops.push(opts);
      if (opts?.hard) {
        stopped = true;
        reason = "tool";
      } else {
        stopped = false;
        reason = null;
        running = false;
      }
      return { killed: true, hard: opts?.hard === true };
    },
    guardState: async () => ({ running, stopped, stateDir }),
    isStopped: async () => stopped,
    stopReason: async () => (stopped ? reason : null),
    requestStop: async (why = "agent") => {
      stopped = true;
      reason = why as ComputerStopReason;
    },
    clearStop: async () => {
      stopped = false;
      reason = null;
    },
  };

  return {
    backend,
    calls,
    guards,
    stops,
    setRunning: (value: boolean) => {
      running = value;
    },
  };
}

function buildTools(
  overrides: Partial<ComputerUseSettingsView> = {},
  options: Partial<ComputerToolsOptions> & { fake?: ReturnType<typeof fakeBackend> } = {},
) {
  const fake = options.fake ?? fakeBackend();
  const config: ComputerUseSettingsView = { ...DEFAULT_COMPUTER_SETTINGS, mode: "auto", ...overrides };
  const tools = createComputerTools({
    botId: "bot-1",
    getConfig: () => config,
    isApproved: options.isApproved ?? (() => true),
    setMode: options.setMode,
    backend: fake.backend,
    fetchJson: options.fetchJson,
    ...(options.localOcr !== undefined ? { localOcr: options.localOcr } : { localOcr: false }),
    ...(options.fastVision ? { fastVision: options.fastVision } : {}),
  });
  const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool])) as Record<
    string,
    (typeof tools)[number]
  >;
  return { tools, byName, fake, config };
}

async function withWorkspace(run: (workspace: string) => Promise<void>): Promise<void> {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-computer-"));
  try {
    await run(workspace);
  } finally {
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

async function runTool(
  tool: { run: (input: unknown, ctx: ToolContext) => Promise<ToolResult> },
  input: unknown,
  workspace: string,
  signal?: AbortSignal,
): Promise<ToolResult> {
  return await tool.run(input, context(workspace, signal));
}

test("computer: 模式门禁 disabled / readonly / manual / auto", async () => {
  await withWorkspace(async (workspace) => {
    const disabled = buildTools({ mode: "disabled" });
    const shotDisabled = await runTool(disabled.byName.computer_screenshot!, {}, workspace);
    assert.equal(shotDisabled.ok, false);
    assert.equal(shotDisabled.error?.code, "COMPUTER_DISABLED");

    const readonly = buildTools({ mode: "readonly" });
    const clickReadonly = await runTool(
      readonly.byName.computer_click!,
      { coordinate: [1, 2] },
      workspace,
    );
    assert.equal(clickReadonly.ok, false);
    assert.equal(clickReadonly.error?.code, "COMPUTER_READONLY");
    const shotReadonly = await runTool(readonly.byName.computer_screenshot!, {}, workspace);
    assert.equal(shotReadonly.ok, true);
    assert.equal(readonly.fake.guards.length, 0, "只读观测不弹提示条");

    const manual = buildTools({ mode: "manual" }, { isApproved: () => false });
    const clickManual = await runTool(
      manual.byName.computer_click!,
      { coordinate: [1, 2] },
      workspace,
    );
    assert.equal(clickManual.ok, false);
    assert.equal(clickManual.error?.code, "COMPUTER_APPROVAL_REQUIRED");
    assert.match(String(clickManual.content), /\/computer/);
    const shotManual = await runTool(manual.byName.computer_screenshot!, {}, workspace);
    assert.equal(shotManual.ok, true, "默认 manual 模式允许观测工具");

    const lockedObserve = buildTools(
      { mode: "manual", approveObserve: true },
      { isApproved: () => false },
    );
    const shotLocked = await runTool(lockedObserve.byName.computer_screenshot!, {}, workspace);
    assert.equal(shotLocked.ok, false);
    assert.equal(shotLocked.error?.code, "COMPUTER_APPROVAL_REQUIRED");

    const approved = buildTools({ mode: "manual" }, { isApproved: () => true });
    const clickApproved = await runTool(
      approved.byName.computer_click!,
      { coordinate: [1, 2] },
      workspace,
    );
    assert.equal(clickApproved.ok, true);
    assert.equal(approved.fake.guards.length, 1, "有副作用的操作拉起接管提示条");
    assert.equal(approved.fake.guards[0]?.hotkey, "ctrl+alt+esc");
  });
});

test("computer: 急停后除自检与停止外一律拒绝，/computer 恢复语义由 stop flag 驱动", async () => {
  await withWorkspace(async (workspace) => {
    const fake = fakeBackend({ stopped: true, stopReason: "hotkey" });
    const { byName } = buildTools({ mode: "auto" }, { fake });

    const click = await runTool(byName.computer_click!, { coordinate: [1, 2] }, workspace);
    assert.equal(click.ok, false);
    assert.equal(click.error?.code, "COMPUTER_STOPPED");
    assert.match(String(click.content), /按下.*停止热键/);
    assert.match(String(click.content), /\/computer/);

    const wait = await runTool(byName.computer_wait!, { ms: 1 }, workspace);
    assert.equal(wait.error?.code, "COMPUTER_STOPPED");

    const doctor = await runTool(byName.computer_doctor!, {}, workspace);
    assert.equal(doctor.ok, true);
    assert.match(String(doctor.content), /急停：是/);

    const stop = await runTool(byName.computer_stop!, {}, workspace);
    assert.equal(stop.ok, true);
    assert.equal(fake.stops.at(-1)?.hard, false);
  });
});

test("computer: 自动超时急停下一次操作自动恢复，无需用户输 /computer", async () => {
  await withWorkspace(async (workspace) => {
    const fake = fakeBackend({ stopped: true, stopReason: "timeout" });
    const { byName } = buildTools({ mode: "auto" }, { fake });

    // 只读截图先自动清掉超时标记
    const shot = await runTool(byName.computer_screenshot!, {}, workspace);
    assert.equal(shot.ok, true);
    assert.equal(await fake.backend.isStopped(), false);

    // 后续动作照常执行，并重新拉起接管提示条
    const click = await runTool(byName.computer_click!, { coordinate: [10, 20] }, workspace);
    assert.equal(click.ok, true);
    assert.deepEqual(fake.calls.at(-1)?.payload.coordinate, [10, 20]);
    assert.ok(fake.guards.length > 0);
  });
});

test("computer: 停止标记与提示条状态目录", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-computer-state-"));
  try {
    const state = await import("../../packages/harness/src/computer/state.ts");
    assert.equal(state.isComputerStopped(dir), false);
    state.requestComputerStop(dir, "button");
    assert.equal(state.isComputerStopped(dir), true);
    assert.equal(state.readComputerStopReason(dir), "button");
    await writeFile(path.join(dir, "guard.pid"), String(process.pid), "utf8");
    const guard = state.readGuardState(dir);
    assert.equal(guard.running, true);
    assert.equal(guard.stopped, true);
    state.clearComputerStop(dir);
    assert.equal(state.isComputerStopped(dir), false);
    state.clearGuardFiles(dir);
    assert.equal(state.readGuardState(dir).running, false);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("computer_stop hard 急停与非 hard 收尾", async () => {
  const { byName, fake } = buildTools();
  const soft = await runTool(byName.computer_stop!, {}, os.tmpdir());
  assert.equal(soft.ok, true);
  assert.equal(fake.stops.at(-1)?.hard, false);
  const hard = await runTool(byName.computer_stop!, { hard: true }, os.tmpdir());
  assert.equal(hard.ok, true);
  assert.equal(fake.stops.at(-1)?.hard, true);
  assert.equal(await fake.backend.isStopped(), true);
  assert.match(String(hard.content), /\/computer/);
});

test("computer: toolMode lite 只注册常用工具，摘要与工具单一事实来源", () => {
  const all = buildTools({ toolMode: "all" }).tools.map((tool) => tool.name);
  const lite = buildTools({ toolMode: "lite" }).tools.map((tool) => tool.name);
  assert.equal(all.length, 26);
  assert.ok(lite.length > 0 && lite.length < all.length);
  for (const name of lite) assert.ok(all.includes(name));
  assert.ok(lite.includes("computer_screenshot"));
  assert.ok(lite.includes("computer_stop"));
  assert.ok(lite.includes("computer_click_text"));
  assert.equal(computerToolSummaries("all").length, 26);
  assert.equal(computerToolSummaries("lite").length, lite.length);
});

test("computer_set_mode：默认拒绝，允许后写回设置", async () => {
  const calls: string[] = [];
  const denied = buildTools(
    { mode: "auto", aiCanChangeMode: false },
    { setMode: async (mode) => void calls.push(mode) },
  );
  const refused = await runTool(denied.byName.computer_set_mode!, { mode: "readonly" }, os.tmpdir());
  assert.equal(refused.ok, false);
  assert.match(String(refused.content), /未允许/);
  assert.equal(calls.length, 0);

  const allowed = buildTools(
    { mode: "auto", aiCanChangeMode: true },
    { setMode: async (mode) => void calls.push(mode) },
  );
  const changed = await runTool(allowed.byName.computer_set_mode!, { mode: "readonly" }, os.tmpdir());
  assert.equal(changed.ok, true);
  assert.deepEqual(calls, ["readonly"]);
  assert.equal((changed.meta as { changed_by?: string })?.changed_by, "ai");

  const invalid = await runTool(allowed.byName.computer_set_mode!, { mode: "root" }, os.tmpdir());
  assert.equal(invalid.ok, false);
  assert.equal(invalid.error?.code, "INVALID_ARGS");
});

test("computer_click / type / keypress / scroll / drag / move 参数与返回", async () => {
  await withWorkspace(async (workspace) => {
    const { byName, fake } = buildTools({ scrollUnits: 3, typingIntervalMs: 25 });
    const ctx = context(workspace);

    const click = await byName.computer_click!.run(
      { coordinate: [120, 340], action: "double_click" },
      ctx,
    );
    assert.equal(click.ok, true);
    assert.deepEqual(fake.calls.at(-1)?.payload, {
      action: "click",
      coordinate: [120, 340],
      action2: "double_click",
    });

    const badClick = await byName.computer_click!.run({ coordinate: [1] }, ctx);
    assert.equal(badClick.ok, false);
    assert.equal(badClick.error?.code, "INVALID_ARGS");

    const typed = await byName.computer_type!.run({ text: "你好", send_enter: true }, ctx);
    assert.equal(typed.ok, true);
    assert.deepEqual(fake.calls.at(-1)?.payload, {
      action: "type",
      text: "你好",
      sendEnter: true,
      typingIntervalMs: 25,
    });
    assert.match(String(typed.content), /2 个字符.*回车/);

    const keys = await byName.computer_keypress!.run({ keys: ["ctrl", "c"] }, ctx);
    assert.equal(keys.ok, true);
    assert.deepEqual(fake.calls.at(-1)?.payload, { action: "keypress", keys: ["ctrl", "c"] });
    const emptyKeys = await byName.computer_keypress!.run({ keys: [] }, ctx);
    assert.equal(emptyKeys.error?.code, "INVALID_ARGS");

    const scroll = await byName.computer_scroll!.run(
      { coordinate: [5, 6], direction: "up" },
      ctx,
    );
    assert.equal(scroll.ok, true);
    assert.deepEqual(fake.calls.at(-1)?.payload, {
      action: "scroll",
      coordinate: [5, 6],
      direction: "up",
      clicks: 3,
    });

    const drag = await byName.computer_drag!.run(
      { start_coordinate: [1, 2], end_coordinate: [3, 4], hold_keys: ["shift"] },
      ctx,
    );
    assert.equal(drag.ok, true);
    assert.deepEqual(fake.calls.at(-1)?.payload, {
      action: "drag",
      from: [1, 2],
      to: [3, 4],
      holdKeys: ["shift"],
    });

    const moved = await byName.computer_move_mouse!.run({ coordinate: [7, 8] }, ctx);
    assert.equal(moved.ok, true);
    assert.deepEqual(fake.calls.at(-1)?.payload, { action: "move", coordinate: [7, 8] });
  });
});

test("computer_screenshot：保存到工作区、内联图片、坐标参数与 expected_window 围栏", async () => {
  await withWorkspace(async (workspace) => {
    const { byName, fake } = buildTools({ defaultScale: 0.5 });
    const shot = await runTool(
      byName.computer_screenshot!,
      { expected_window: 100, region: [0, 0, 1, 1] },
      workspace,
    );
    assert.equal(shot.ok, true);
    const meta = shot.meta as { path: string; width: number; height: number; scale: number };
    assert.match(meta.path, /^\.hl\/screenshots\/shot-.*\.jpg$/);
    assert.equal(meta.width, 100);
    assert.equal(meta.height, 50);
    assert.equal(meta.scale, 0.5);
    const file = await readFile(path.join(workspace, meta.path));
    assert.deepEqual(file, JPEG_1X1);
    assert.equal(shot.images?.length, 1);
    assert.match(shot.images?.[0]?.url ?? "", /^data:image\/jpeg;base64,/);
    const capture = fake.calls.find((call) => call.script === "capture.ps1");
    assert.deepEqual(capture?.payload.region, [0, 0, 1, 1]);
    assert.equal(capture?.payload.scale, 0.5);

    const stale = await runTool(
      byName.computer_screenshot!,
      { expected_window: 999 },
      workspace,
    );
    assert.equal(stale.ok, false);
    assert.equal(stale.error?.code, "COMPUTER_FAILED");
    assert.match(String(stale.content), /前台窗口已变化/);
    // 围栏失败时不再调用 capture
    assert.equal(fake.calls.filter((call) => call.script === "capture.ps1").length, 1);

    const custom = await runTool(
      byName.computer_screenshot!,
      { path: "shots/demo.png", scale: 0.2 },
      workspace,
    );
    assert.equal(custom.ok, true);
    assert.equal((custom.meta as { path: string }).path, "shots/demo.png");

    const outside = await runTool(
      byName.computer_screenshot!,
      { path: "../escape.png" },
      workspace,
    );
    assert.equal(outside.ok, false);
    assert.equal(outside.error?.code, "PATH_OUTSIDE_WORKSPACE");

    const wrongExt = await runTool(
      byName.computer_screenshot!,
      { path: "shots/demo.txt" },
      workspace,
    );
    assert.equal(wrongExt.ok, false);
    assert.equal(wrongExt.error?.code, "INVALID_ARGS");
  });
});

test("computer_snapshot / invoke / set_value / focus / 窗口工具", async () => {
  await withWorkspace(async (workspace) => {
    const { byName, fake } = buildTools();
    const ctx = context(workspace);

    const snap = await byName.computer_snapshot!.run({ max_nodes: 50 }, ctx);
    assert.equal(snap.ok, true);
    assert.match(String(snap.content), /\[Button\] OK @1,2 3x4/);
    assert.match(String(snap.content), /id=h=100\|r=Button\|n=OK\|i=0\|a=okBtn/);
    assert.deepEqual(fake.calls.at(-1)?.payload, {
      action: "snapshot",
      maxDepth: 6,
      maxNodes: 50,
    });

    const invoke = await byName.computer_invoke!.run(
      { target: "h=100|r=Button|n=OK|i=0|a=okBtn" },
      ctx,
    );
    assert.equal(invoke.ok, true);
    assert.deepEqual(fake.calls.at(-1)?.payload, {
      action: "act",
      kind: "invoke",
      locator: "h=100|r=Button|n=OK|i=0|a=okBtn",
      requireForeground: true,
    });

    const setValue = await byName.computer_set_value!.run(
      { target: "h=100|r=Edit|n=Name|i=0|a=", value: "hello", require_foreground: false },
      ctx,
    );
    assert.equal(setValue.ok, true);
    assert.deepEqual(fake.calls.at(-1)?.payload, {
      action: "act",
      kind: "set_value",
      locator: "h=100|r=Edit|n=Name|i=0|a=",
      requireForeground: false,
      value: "hello",
    });

    const focus = await byName.computer_focus!.run({ target: "h=100|r=Edit|n=Name|i=0|a=" }, ctx);
    assert.equal(focus.ok, true);

    const activate = await byName.computer_activate_window!.run({ window: 100 }, ctx);
    assert.equal(activate.ok, true);
    assert.deepEqual(fake.calls.at(-1)?.payload, {
      action: "window",
      kind: "activate",
      handle: 100,
    });

    const move = await byName.computer_move_window!.run(
      { window: 100, rect: { x: 1, y: 2, w: 300, h: 200 } },
      ctx,
    );
    assert.equal(move.ok, true);
    assert.deepEqual((move.meta as { rect?: unknown }).rect, { x: 1, y: 2, w: 300, h: 200 });

    const badMove = await byName.computer_move_window!.run({ window: 100, rect: { x: 1 } }, ctx);
    assert.equal(badMove.error?.code, "INVALID_ARGS");

    const close = await byName.computer_close_window!.run({ window: 100 }, ctx);
    assert.equal(close.ok, true);
    assert.equal(fake.calls.at(-1)?.payload.kind, "close");
  });
});

test("computer_wait：固定等待、条件等待与超时", async () => {
  await withWorkspace(async (workspace) => {
    const fake = fakeBackend({
      results: {
        "observe.ps1:wait": () => ({ found: false }),
      },
    });
    const { byName } = buildTools({}, { fake });
    const ctx = context(workspace);

    const duration = await byName.computer_wait!.run({ ms: 5 }, ctx);
    assert.equal(duration.ok, true);
    assert.match(String(duration.content), /已等待 5ms/);

    const timedOut = await byName.computer_wait!.run(
      { title_contains: "Demo", timeout_ms: 500 },
      ctx,
    );
    assert.equal(timedOut.ok, false);
    assert.equal(timedOut.error?.code, "TIMEOUT");
    assert.deepEqual(fake.calls.at(-1)?.payload, {
      action: "wait",
      titleContains: "Demo",
      timeoutMs: 500,
    });

    const controller = new AbortController();
    controller.abort();
    const cancelled = await byName.computer_wait!.run({ ms: 1000 }, context(workspace, controller.signal));
    assert.equal(cancelled.ok, false);
    assert.match(String(cancelled.content), /取消/);
  });
});

test("computer_doctor / computer_browser / 平台不支持", async () => {
  await withWorkspace(async (workspace) => {
    const { byName } = buildTools({ mode: "readonly" });
    const doctor = await byName.computer_doctor!.run({}, context(workspace));
    assert.equal(doctor.ok, true);
    assert.match(String(doctor.content), /PowerShell：5\.1/);
    assert.match(String(doctor.content), /UI Automation：可用/);

    const noPort = await buildTools({ cdpPort: 0 }).byName.computer_browser!.run(
      {},
      context(workspace),
    );
    assert.equal(noPort.ok, true);
    assert.match(String(noPort.content), /CDP 未配置/);

    const withPort = await buildTools(
      { cdpPort: 9222 },
      {
        fetchJson: async (url) => {
          assert.equal(url, "http://127.0.0.1:9222/json/list");
          return [{ id: "p1", type: "page", title: "Demo", url: "https://example.com" }];
        },
      },
    ).byName.computer_browser!.run({}, context(workspace));
    assert.equal(withPort.ok, true);
    assert.match(String(withPort.content), /page \| Demo \| https:\/\/example\.com \| id=p1/);

    const failing = await buildTools(
      { cdpPort: 9333 },
      {
        fetchJson: async () => {
          throw new Error("ECONNREFUSED");
        },
      },
    ).byName.computer_browser!.run({}, context(workspace));
    assert.equal(failing.ok, true);
    assert.match(String(failing.content), /CDP 端点不可达/);
  });

  const linuxStateDir = await mkdtemp(path.join(os.tmpdir(), "hl-computer-linux-"));
  try {
    const linuxBackend = createComputerBackend({ platform: "linux", stateDir: linuxStateDir });
    const linuxView = await probeComputer({ backend: linuxBackend, config: { mode: "auto" } });
    assert.equal(linuxView.supported, false);
    assert.match(linuxView.error ?? "", /当前平台不支持/);

    const linuxTools = createComputerTools({
      botId: "bot-1",
      getConfig: () => ({ ...DEFAULT_COMPUTER_SETTINGS, mode: "auto" }),
      isApproved: () => true,
      backend: linuxBackend,
    });
    const linuxShotTool = linuxTools.find((tool) => tool.name === "computer_screenshot")!;
    const linuxShot = await runTool(linuxShotTool, {}, os.tmpdir());
    assert.equal(linuxShot.ok, false);
    assert.equal(linuxShot.error?.code, "COMPUTER_UNSUPPORTED");
  } finally {
    await rm(linuxStateDir, { recursive: true, force: true });
  }
});

test("computer: 后端返回 ok:false 时转换为 COMPUTER_FAILED 并带原始错误", async () => {
  await withWorkspace(async (workspace) => {
    const fake = fakeBackend({
      results: {
        "observe.ps1:windows": () => ({ ok: false, error: "UI Automation 初始化失败" }),
      },
    });
    // fake 固定合并 ok:true，直接替换 runPs 模拟失败
    const original = fake.backend.runPs;
    fake.backend.runPs = async (script, payload, opts) => {
      if (payload.action === "windows") {
        throw new ComputerError("COMPUTER_FAILED", "电脑操作执行失败：UI Automation 初始化失败");
      }
      return await original(script, payload, opts);
    };
    const { byName } = buildTools({}, { fake });
    const list = await runTool(byName.computer_list_windows!, {}, workspace);
    assert.equal(list.ok, false);
    assert.equal(list.error?.code, "COMPUTER_FAILED");
    assert.match(String(list.content), /UI Automation 初始化失败/);
  });
});

test("computer: 行式动作解析覆盖点击、输入、组合键与滚动", () => {
  assert.deepEqual(parseComputerActionLine("click 412 88"), {
    name: "computer_click",
    input: { coordinate: [412, 88] },
  });
  assert.deepEqual(parseComputerActionLine('type "hello world"'), {
    name: "computer_type",
    input: { text: "hello world" },
  });
  assert.deepEqual(parseComputerActionLine("press ctrl+c"), {
    name: "computer_keypress",
    input: { keys: ["ctrl", "c"] },
  });
  assert.deepEqual(parseComputerActionLine("scroll 100 200 down 3"), {
    name: "computer_scroll",
    input: { coordinate: [100, 200], direction: "down", clicks: 3 },
  });
  assert.deepEqual(parseComputerActionLine("press #3"), {
    name: "computer_invoke",
    input: { target: "#3" },
  });
  assert.deepEqual(parseComputerActionLine('type #2 "hello"'), {
    name: "computer_set_value",
    input: { target: "#2", value: "hello" },
  });
  assert.deepEqual(parseComputerActionLine("focus #1"), {
    name: "computer_focus",
    input: { target: "#1" },
  });
  assert.deepEqual(parseComputerActionLine("click #4"), {
    name: "computer_click",
    input: { target: "#4" },
  });
  assert.deepEqual(parseComputerActionLine("double_click #4"), {
    name: "computer_click",
    input: { target: "#4", action: "double_click" },
  });
  assert.deepEqual(parseComputerActionLine("scroll 10 20 down 99"), {
    name: "computer_scroll",
    input: { coordinate: [10, 20], direction: "down", clicks: 20 },
  });
  assert.deepEqual(parseComputerActionLine("screenshot --no-context"), {
    name: "computer_screenshot",
    input: { no_context: true },
  });
  assert.deepEqual(parseComputerActionLine("snapshot --only buttons --offset 0 --limit 5"), {
    name: "computer_snapshot",
    input: { only: "buttons", offset: 0, limit: 5 },
  });
  assert.equal(parseComputerActionLine("snapshot --only nope"), null);
  assert.equal(parseComputerActionLine("snapshot --offset -1"), null);
  assert.deepEqual(parseComputerActionLine("drag 10 20 30 40"), {
    name: "computer_drag",
    input: { start_coordinate: [10, 20], end_coordinate: [30, 40] },
  });
  assert.deepEqual(parseComputerActionLine("hold ctrl"), {
    name: "computer_hold",
    input: { key: "ctrl" },
  });
  assert.deepEqual(parseComputerActionLine("release mouse left"), {
    name: "computer_release",
    input: { key: "mouse:left" },
  });
  assert.deepEqual(parseComputerActionLine("windows"), {
    name: "computer_list_windows",
    input: {},
  });
  assert.deepEqual(parseComputerActionLine("cursor"), {
    name: "computer_get_cursor_position",
    input: {},
  });
  assert.deepEqual(parseComputerActionLine("doctor"), {
    name: "computer_doctor",
    input: {},
  });
  assert.deepEqual(parseComputerActionLine("activate 12345"), {
    name: "computer_activate_window",
    input: { window: 12345 },
  });
  assert.deepEqual(parseComputerActionLine("close_window 12345"), {
    name: "computer_close_window",
    input: { window: 12345 },
  });
  assert.deepEqual(parseComputerActionLine("move_window 12345 10 20 800 600"), {
    name: "computer_move_window",
    input: { window: 12345, rect: { x: 10, y: 20, w: 800, h: 600 } },
  });
  assert.equal(parseComputerActionLine("close_window abc"), null);
  assert.deepEqual(parseComputerActionLine("click_text 等号"), {
    name: "computer_click_text",
    input: { text: "等号" },
  });
  assert.deepEqual(parseComputerActionLine('locate "保存 按钮"'), {
    name: "computer_locate_text",
    input: { text: "保存 按钮" },
  });
  assert.equal(parseComputerActionLine("click_text"), null);
  assert.equal(parseComputerActionLine("done"), null);
  assert.equal(parseComputerActionLine("unknown x"), null);
});

test("快模型视觉定位：locate 换算坐标、click_text 定位后点击", async () => {
  await withWorkspace(async (workspace) => {
    const fake = fakeBackend();
    const requests: Array<Record<string, unknown>> = [];
    const provider = {
      id: "fake-fast-vision",
      async *complete(request: Record<string, unknown>) {
        requests.push(request);
        yield { type: "text" as const, delta: '```json\n{"x":200,"y":160}\n```' };
        yield { type: "done" as const, stopReason: "end" as const };
      },
    } as unknown as Provider;
    const { byName } = buildTools(
      { defaultScale: 0.5 },
      { fake, fastVision: { provider, model: "fast-vision" } },
    );

    const located = await runTool(
      byName.computer_locate_text!,
      { text: "等号" },
      workspace,
    );
    assert.equal(located.ok, true);
    // fake 截图 100x50 scale=0.5 -> 图片 50x25；归一化 [200,160] -> 图片像素 [10,4] -> 点击空间 [20,8]
    const meta = located.meta as {
      coordinate: number[];
      image_coordinate: number[];
      scale: number;
      model: string;
      source: string;
    };
    assert.deepEqual(meta.coordinate, [20, 8]);
    assert.deepEqual(meta.image_coordinate, [10, 4]);
    assert.equal(meta.scale, 0.5);
    assert.equal(meta.model, "fast-vision");
    assert.equal(meta.source, "fast-vision");
    assert.match(String(located.content), /点击坐标 \[20, 8\]/);

    const request = requests[0] as {
      reasoningEffort?: string;
      tools?: unknown[];
      messages?: Array<{ content?: string; images?: Array<{ url?: string }> }>;
    };
    assert.equal(request.reasoningEffort, "off");
    assert.deepEqual(request.tools, []);
    assert.match(String(request.messages?.[1]?.content), /等号/);
    assert.match(String(request.messages?.[1]?.images?.[0]?.url), /^data:image\/jpeg;base64,/);

    const clicked = await runTool(byName.computer_click_text!, { text: "保存" }, workspace);
    assert.equal(clicked.ok, true);
    const clickCall = fake.calls.filter((call) => call.script === "input.ps1").at(-1);
    assert.deepEqual(clickCall?.payload, {
      action: "click",
      coordinate: [20, 8],
      action2: "click",
    });
    assert.match(String(clicked.content), /快模型定位并已点击「保存」/);

    // 控件树有唯一同名元素时优先走无障碍定位，不再调用快模型
    const requestsBefore = requests.length;
    const viaUia = await runTool(byName.computer_locate_text!, { text: "OK" }, workspace);
    assert.equal(viaUia.ok, true);
    const uiaMeta = viaUia.meta as { source: string; coordinate: number[]; element_name: string };
    assert.equal(uiaMeta.source, "uia");
    assert.equal(uiaMeta.element_name, "OK");
    // fake snapshot 的元素 rect={x:1,y:2,w:3,h:4} → 中心 [3, 4]
    assert.deepEqual(uiaMeta.coordinate, [3, 4]);
    assert.equal(requests.length, requestsBefore);
    const viaUiaClick = await runTool(byName.computer_click_text!, { text: "OK" }, workspace);
    assert.equal(viaUiaClick.ok, true);
    assert.match(String(viaUiaClick.content), /无障碍控件定位并已点击「OK」/);
    const uiaClickCall = fake.calls.filter((call) => call.script === "input.ps1").at(-1);
    assert.deepEqual(uiaClickCall?.payload, {
      action: "click",
      coordinate: [3, 4],
      action2: "click",
    });
  });
});

test("本地 OCR 定位：匹配文字取框中心、换算点击坐标，未命中回退快模型", async () => {
  await withWorkspace(async (workspace) => {
    const fake = fakeBackend();
    const ocrCalls: string[] = [];
    const lines = [
      { text: "=", score: 0.9, box: [0, 0, 4, 4] as [number, number, number, number] },
      { text: "等号", score: 0.96, box: [8, 10, 28, 14] as [number, number, number, number] },
      { text: "等号按钮", score: 0.99, box: [0, 0, 50, 25] as [number, number, number, number] },
    ];
    const localOcr = async (imagePath: string) => {
      ocrCalls.push(imagePath);
      return { width: 50, height: 25, elapsedMs: 7, lines };
    };
    const { byName } = buildTools(
      { defaultScale: 0.5 },
      { fake, localOcr, fastVision: undefined },
    );

    // 精确匹配「等号」→ 框中心 (18,12) 图片像素 → /0.5 = 点击坐标 (36,24)
    const located = await runTool(byName.computer_locate_text!, { text: "等号" }, workspace);
    assert.equal(located.ok, true);
    const meta = located.meta as {
      source: string;
      coordinate: number[];
      image_coordinate: number[];
      ocr_text: string;
      scale: number;
      model: string;
    };
    assert.equal(meta.source, "local-ocr");
    assert.deepEqual(meta.coordinate, [36, 24]);
    assert.deepEqual(meta.image_coordinate, [18, 12]);
    assert.equal(meta.ocr_text, "等号");
    assert.equal(meta.model, "local-ocr");
    assert.match(String(located.content), /本地 OCR/);
    assert.equal(ocrCalls.length, 1);
    assert.ok(ocrCalls[0]!.endsWith(".jpg"));

    // click_text 用同一份 OCR 结果定位后点击（坐标 [36,24]）
    const clicked = await runTool(byName.computer_click_text!, { text: "等号" }, workspace);
    assert.equal(clicked.ok, true);
    assert.match(String(clicked.content), /本地 OCR 定位并已点击「等号」/);
    const clickCall = fake.calls.filter((call) => call.script === "input.ps1").at(-1);
    assert.deepEqual(clickCall?.payload, {
      action: "click",
      coordinate: [36, 24],
      action2: "click",
    });

    // 控件树精确命中时优先 UIA，不调用本地 OCR
    const ocrBefore = ocrCalls.length;
    const viaUia = await runTool(byName.computer_locate_text!, { text: "OK" }, workspace);
    assert.equal(viaUia.ok, true);
    assert.equal((viaUia.meta as { source: string }).source, "uia");
    assert.equal(ocrCalls.length, ocrBefore);

    // 本地 OCR 未命中且没有快模型时给出明确错误
    const { byName: noFast } = buildTools(
      { defaultScale: 0.5 },
      { fake, localOcr },
    );
    const missed = await runTool(noFast.computer_locate_text!, { text: "不存在的按钮" }, workspace);
    assert.equal(missed.ok, false);
    assert.match(String(missed.content), /本地文字识别/);

    // 本地 OCR 未命中时回退快模型视觉定位
    const provider = {
      id: "fake-fast-vision",
      async *complete() {
        yield { type: "text" as const, delta: '{"x":200,"y":160}' };
        yield { type: "done" as const, stopReason: "end" as const };
      },
    } as unknown as Provider;
    const { byName: withFast } = buildTools(
      { defaultScale: 0.5 },
      { fake, localOcr, fastVision: { provider, model: "fast-vision" } },
    );
    const fallback = await runTool(withFast.computer_locate_text!, { text: "不存在的按钮" }, workspace);
    assert.equal(fallback.ok, true);
    assert.equal((fallback.meta as { source: string }).source, "fast-vision");
    assert.deepEqual((fallback.meta as { coordinate: number[] }).coordinate, [20, 8]);

    // 本地 OCR 抛错也静默回退到快模型
    const brokenOcr = async () => {
      throw new Error("python missing");
    };
    const { byName: withBroken } = buildTools(
      { defaultScale: 0.5 },
      { fake, localOcr: brokenOcr, fastVision: { provider, model: "fast-vision" } },
    );
    const rescued = await runTool(withBroken.computer_locate_text!, { text: "保存" }, workspace);
    assert.equal(rescued.ok, true);
    assert.equal((rescued.meta as { source: string }).source, "fast-vision");
  });
});

test("本地 OCR 定位只匹配前台窗口内的文字，后台同名文字不会误命中", async () => {
  await withWorkspace(async (workspace) => {
    const fake = fakeBackend({
      results: {
        "observe.ps1:windows": () => ({
          windows: [
            {
              handle: 100,
              title: "Demo",
              process: "app",
              rect: { x: 0, y: 0, w: 20, h: 20 },
              focused: true,
            },
          ],
        }),
      },
    });
    const localOcr = async () => ({
      width: 50,
      height: 25,
      elapsedMs: 5,
      lines: [
        // 后台窗口同名文字：换算到点击坐标 [70,80]，在前台矩形 (0,0,20,20) 外
        { text: "等号", score: 0.99, box: [30, 30, 40, 40] as [number, number, number, number] },
        // 前台窗口文字：换算到点击坐标 [8,8]
        { text: "等号", score: 0.9, box: [2, 2, 6, 6] as [number, number, number, number] },
      ],
    });
    const { byName } = buildTools({ defaultScale: 0.5 }, { fake, localOcr });
    const result = await runTool(byName.computer_locate_text!, { text: "等号" }, workspace);
    assert.equal(result.ok, true);
    const meta = result.meta as { source: string; coordinate: number[]; ocr_scope: string };
    assert.equal(meta.source, "local-ocr");
    assert.deepEqual(meta.coordinate, [8, 8]);
    assert.equal(meta.ocr_scope, "foreground-window");
  });
});

test("本地即时命令支持多行批量短路（不调用模型）", () => {
  assert.deepEqual(parseLocalComputerCommand("screenshot"), {
    name: "computer_screenshot",
    input: {},
  });
  assert.deepEqual(
    parseLocalComputerCommand("click 10 20\nwait 300\ntype hello\nscreenshot\ndone"),
    {
      name: "computer_batch",
      input: { commands: ["click 10 20", "wait 300", "type hello", "screenshot"] },
    },
  );
  // 任一行非法则不当作本地命令，交回模型处理
  assert.equal(parseLocalComputerCommand("click 10 20\n普通聊天文字"), null);
  assert.equal(parseLocalComputerCommand("click 10 20\nunknown 1 2"), null);
  assert.equal(parseLocalComputerCommand("done"), null);
});


test("computer: dry-run 与 guide 模式不落地副作用动作", async () => {
  await withWorkspace(async (workspace) => {
    for (const mode of ["dry-run", "guide"] as const) {
      const { byName } = buildTools({ mode }, { fake: fakeBackend() });
      const result = await runTool(byName.computer_click!, { coordinate: [10, 10] }, workspace);
      assert.equal(result.ok, false);
      assert.equal(result.error?.code, "COMPUTER_READONLY");
      assert.match(String(result.content), new RegExp(mode === "dry-run" ? "干跑" : "引导"));
    }
  });
});

test("computer: 画面未变化时截图不再重复附加图片", async () => {
  await withWorkspace(async (workspace) => {
    const { byName } = buildTools({}, { fake: fakeBackend() });
    const first = await runTool(byName.computer_screenshot!, { path: ".hl/screenshots/gate.png" }, workspace);
    const second = await runTool(byName.computer_screenshot!, { path: ".hl/screenshots/gate.png" }, workspace);
    assert.equal(first.ok, true);
    assert.equal((first.images?.length ?? 0) > 0, true);
    assert.equal(second.ok, true);
    assert.equal(second.images, undefined);
    assert.equal(second.meta?.unchanged, true);
    assert.match(String(second.content), /画面与上一张截图相同/);
  });
});

test("computer: 拖动后画面未变化时给出针对性诊断，不再让模型只会 Ctrl+Z", async () => {
  await withWorkspace(async (workspace) => {
    const { byName } = buildTools({}, { fake: fakeBackend() });
    assert.equal((await runTool(byName.computer_batch!, { commands: ["screenshot"] }, workspace)).ok, true);
    const batch = await runTool(
      byName.computer_batch!,
      { commands: ["drag 10 10 20 20", "screenshot"] },
      workspace,
    );
    assert.equal(batch.ok, true);
    assert.match(String(batch.content), /画面与上一张截图相同/);
    assert.match(String(batch.content), /先按 Escape 关掉仍打开的下拉菜单/);
    assert.match(String(batch.content), /形状填充不是『无填充』/);
    assert.match(String(batch.content), /drag 起终点都在白色画布内/);
  });
});

test("computer: DeepSeek 回退离散截图，显式视频流模型优先连续视频", () => {
  assert.equal(
    resolveComputerVisualMode({ providerId: "deepseek", model: "deepseek-flash", supportsImages: true }),
    "frames",
  );
  assert.equal(
    resolveComputerVisualMode({ providerId: "google", model: "gemini-live", supportsImages: true }),
    "video-stream",
  );
  assert.equal(
    resolveComputerVisualMode({ providerId: "ollama", model: "llama", supportsImages: false }),
    "text-only",
  );
});



test("computer_batch 一次提交多条行命令并只回最后一帧", async () => {
  await withWorkspace(async (workspace) => {
    const { byName, fake } = buildTools();
    const result = await runTool(
      byName.computer_batch!,
      { commands: ["screenshot", "click 412 88", "type hello", "done"] },
      workspace,
    );
    assert.equal(result.ok, true);
    assert.equal(fake.calls.filter((c) => c.script === "input.ps1").length, 2);
    assert.ok(result.images && result.images.length > 0);
    assert.match(String(result.content), /批量执行完成/);
    assert.equal(result.meta?.count, 3);
  });
});

test("computer_batch 保留 windows 与 snapshot 的完整多行观测结果", async () => {
  await withWorkspace(async (workspace) => {
    const { byName } = buildTools({}, { fake: fakeBackend() });
    const result = await runTool(
      byName.computer_batch!,
      { commands: ["windows", "snapshot"] },
      workspace,
    );
    assert.equal(result.ok, true);
    const content = String(result.content);
    // 不能只保留首行：窗口行、控件行和控件 id 都要带给模型
    assert.match(content, /hwnd=100 \[app\] Demo/);
    assert.match(content, /\[Button\] OK/);
    assert.match(content, /id=h=100\|r=Button\|n=OK/);
  });
});

test("computer: 默认截图 1:1 原生分辨率，显式 scale 才换算", async () => {
  await withWorkspace(async (workspace) => {
    const fake = fakeBackend();
    const originalRunPs = fake.backend.runPs;
    const capturePayloads: Array<Record<string, unknown>> = [];
    fake.backend.runPs = async (script, payload, opts) => {
      if (script === "capture.ps1") {
        capturePayloads.push(payload);
        const outPath = String(payload.outPath ?? "");
        if (outPath) {
          await mkdir(path.dirname(outPath), { recursive: true });
          await writeFile(outPath, shotBytesFor(outPath));
        }
        return {
          ok: true,
          path: outPath,
          width: 2560,
          height: 1600,
          virtual_offset: [0, 0],
          scale: Number(payload.scale ?? 1),
        };
      }
      return await originalRunPs(script, payload, opts);
    };
    const { byName } = buildTools({}, { fake });
    const batch = await runTool(
      byName.computer_batch!,
      { commands: ["screenshot"] },
      workspace,
    );
    assert.equal(batch.ok, true);
    assert.ok(batch.images && batch.images.length > 0);
    assert.match(String(batch.content), /前台应用：Demo/);
    assert.match(String(batch.content), /可直接按图片像素坐标继续操作/);
    assert.doesNotMatch(String(batch.content), /乘以/);
    // 默认按原生分辨率抓屏：不自动带 maxEdge 缩放
    assert.equal(capturePayloads[0]?.maxEdge, undefined);
    assert.equal(capturePayloads[0]?.scale, 1);

    const shot = await runTool(
      byName.computer_screenshot!,
      { path: ".hl/screenshots/big.png" },
      workspace,
    );
    assert.equal(shot.ok, true);
    assert.equal(shot.meta?.scale, 1);
    assert.match(String(shot.content), /图片像素即坐标/);
    assert.doesNotMatch(String(shot.content), /乘以/);

    const explicit = await runTool(
      byName.computer_screenshot!,
      { path: ".hl/screenshots/half.png", scale: 0.5 },
      workspace,
    );
    assert.equal(explicit.ok, true);
    assert.equal(explicit.meta?.scale, 0.5);
    assert.match(String(explicit.content), /直接按图片上的像素位置给坐标/);
    assert.match(String(explicit.content), /附带图片 1280x800/);
  });
});

test("computer_screenshot 默认不传 maxEdge，只抓屏一次", async () => {
  await withWorkspace(async (workspace) => {
    const fake = fakeBackend();
    const originalRunPs = fake.backend.runPs;
    let captures = 0;
    let seenMaxEdge: unknown;
    fake.backend.runPs = async (script, payload, opts) => {
      if (script === "capture.ps1") {
        captures += 1;
        seenMaxEdge = payload.maxEdge;
        const outPath = String(payload.outPath ?? "");
        await mkdir(path.dirname(outPath), { recursive: true });
        await writeFile(outPath, shotBytesFor(outPath));
        return {
          ok: true,
          path: outPath,
          width: 2560,
          height: 1600,
          virtual_offset: [0, 0],
          scale: Number(payload.scale ?? 1),
        };
      }
      return await originalRunPs(script, payload, opts);
    };
    const { byName } = buildTools({}, { fake });
    const shot = await runTool(byName.computer_screenshot!, {}, workspace);
    assert.equal(shot.ok, true);
    assert.equal(captures, 1);
    assert.equal(seenMaxEdge, undefined);
    assert.equal(shot.meta?.scale, 1);
    assert.doesNotMatch(String(shot.content), /乘以/);
  });
});

test("computer_batch 失败即中断并报告已完成条数，不重放成功前缀", async () => {
  await withWorkspace(async (workspace) => {
    const fake = fakeBackend();
    const original = fake.backend.runPs;
    const clicks: number[] = [];
    let typed = 0;
    fake.backend.runPs = async (script, payload, opts) => {
      if (payload.action === "click") {
        const x = Number((payload.coordinate as number[])[0]);
        clicks.push(x);
        if (x === 200) throw new ComputerError("COMPUTER_FAILED", "模拟点击失败");
      }
      if (script === "input.ps1" && payload.action === "type") typed += 1;
      return await original(script, payload, opts);
    };
    const { byName } = buildTools({}, { fake });
    const result = await runTool(
      byName.computer_batch!,
      { commands: ["click 100 100", "click 200 100", "type hello"] },
      workspace,
    );
    assert.equal(result.ok, false);
    assert.deepEqual(clicks, [100, 200]);
    assert.equal(typed, 0);
    assert.match(
      String(result.content),
      /第 2 条失败（已完成 1 条；后续命令已中断，未执行）/,
    );
  });
});

test("computer_snapshot 编号 #N 驱动 click / invoke / set_value / wait，过期编号明确报错", async () => {
  await withWorkspace(async (workspace) => {
    const { byName, fake } = buildTools();
    const ctx = context(workspace);

    const snap = await byName.computer_snapshot!.run({}, ctx);
    assert.equal(snap.ok, true);
    assert.match(String(snap.content), /#1 \[Button\] OK/);

    const click = await byName.computer_click!.run({ target: "#1" }, ctx);
    assert.equal(click.ok, true);
    assert.deepEqual(fake.calls.at(-1)?.payload, {
      action: "click",
      coordinate: [3, 4],
      action2: "click",
    });
    assert.equal((click.meta as { target?: string }).target, "#1");

    const invoke = await byName.computer_invoke!.run({ target: "#1" }, ctx);
    assert.equal(invoke.ok, true);
    assert.deepEqual(fake.calls.at(-1)?.payload, {
      action: "act",
      kind: "invoke",
      locator: "hwnd=100|role=Button|name=OK|nth=0|auto=okBtn",
      requireForeground: true,
    });

    const setValue = await byName.computer_set_value!.run({ target: "#1", value: "x" }, ctx);
    assert.equal(setValue.ok, true);
    assert.equal(
      (setValue.meta as { locator?: string }).locator,
      "hwnd=100|role=Button|name=OK|nth=0|auto=okBtn",
    );

    const waited = await byName.computer_wait!.run({ target: "#1", timeout_ms: 500 }, ctx);
    assert.equal(waited.ok, true);
    assert.deepEqual(fake.calls.at(-1)?.payload, {
      action: "wait",
      locator: "hwnd=100|role=Button|name=OK|nth=0|auto=okBtn",
      timeoutMs: 500,
    });

    const stale = await byName.computer_invoke!.run({ target: "#9" }, ctx);
    assert.equal(stale.ok, false);
    assert.equal(stale.error?.code, "COMPUTER_FAILED");
    assert.match(String(stale.content), /元素编号 #9 不存在或已过期/);
  });
});

test("computer_batch 支持 stop_on_text 与 stop_on_window_change 提前停止", async () => {
  await withWorkspace(async (workspace) => {
    const fake = fakeBackend();
    const original = fake.backend.runPs;
    let typed = 0;
    fake.backend.runPs = async (script, payload, opts) => {
      if (script === "input.ps1" && payload.action === "type") typed += 1;
      return await original(script, payload, opts);
    };
    const { byName } = buildTools({}, { fake });
    const byText = await runTool(
      byName.computer_batch!,
      { commands: ["type first", "type second", "type third"], stop_on_text: "OK" },
      workspace,
    );
    assert.equal(byText.ok, true);
    assert.equal(typed, 1);
    assert.equal((byText.meta as { stopped_early?: boolean }).stopped_early, true);
    assert.match(String(byText.content), /满足停止条件/);
    assert.match(String(byText.content), /后续 2 条未执行/);
  });

  await withWorkspace(async (workspace) => {
    const fake = fakeBackend();
    const original = fake.backend.runPs;
    let fgCalls = 0;
    let typed = 0;
    fake.backend.runPs = async (script, payload, opts) => {
      if (script === "input.ps1" && payload.action === "type") typed += 1;
      if (payload.action === "foreground") {
        fgCalls += 1;
        return {
          ok: true,
          foreground: {
            handle: fgCalls === 1 ? 100 : 200,
            title: fgCalls === 1 ? "Demo" : "Popup",
            pid: 42,
          },
        };
      }
      return await original(script, payload, opts);
    };
    const { byName } = buildTools({}, { fake });
    const byWindow = await runTool(
      byName.computer_batch!,
      { commands: ["type first", "type second"], stop_on_window_change: true },
      workspace,
    );
    assert.equal(byWindow.ok, true);
    assert.equal(typed, 1);
    assert.equal((byWindow.meta as { stopped_early?: boolean }).stopped_early, true);
    assert.match(String(byWindow.content), /前台窗口已切换/);
  });
});

test("computer_screenshot no_context 只留档不内联，批量也跳过图片", async () => {
  await withWorkspace(async (workspace) => {
    const { byName } = buildTools();
    const direct = await runTool(
      byName.computer_screenshot!,
      { no_context: true },
      workspace,
    );
    assert.equal(direct.ok, true);
    assert.equal(direct.images, undefined);
    assert.equal(direct.meta?.no_context, true);
    assert.equal(direct.meta?.inlined, false);
    assert.match(String(direct.content), /已留档未发送模型（no_context）/);

    const batch = await runTool(
      byName.computer_batch!,
      { commands: ["screenshot --no-context"] },
      workspace,
    );
    assert.equal(batch.ok, true);
    assert.equal(batch.images, undefined);
    assert.match(String(batch.content), /截图已留档但未发送模型（no_context）/);
    assert.match(String(batch.content), /\[screenshot --no-context\] 截图已保存/);
  });
});

test("computer_list_windows 过滤零尺寸窗口并标出同应用最新实例", async () => {
  await withWorkspace(async (workspace) => {
    const fake = fakeBackend({
      results: {
        "observe.ps1:windows": () => ({
          ok: true,
          windows: [
            {
              handle: 101,
              pid: 10,
              process: "notepad",
              title: "旧文档",
              rect: { x: 0, y: 0, w: 800, h: 600 },
              startedAt: "2026-01-01T00:00:00.000Z",
            },
            {
              handle: 102,
              pid: 11,
              process: "notepad",
              title: "新文档",
              rect: { x: 0, y: 0, w: 800, h: 600 },
              startedAt: "2026-01-02T00:00:00.000Z",
            },
            {
              handle: 103,
              pid: 12,
              process: "ghost",
              title: "零尺寸",
              rect: { x: 0, y: 0, w: 0, h: 0 },
            },
          ],
        }),
      },
    });
    const { byName } = buildTools({}, { fake });
    const res = await runTool(byName.computer_list_windows!, {}, workspace);
    assert.equal(res.ok, true);
    const content = String(res.content);
    assert.match(
      content,
      /hwnd=101 \[notepad\] 旧文档 @0,0 800x600 pid=10 startedAt=2026-01-01T00:00:00\.000Z/,
    );
    assert.match(
      content,
      /hwnd=102 \[notepad\] 新文档 @0,0 800x600 pid=11 startedAt=2026-01-02T00:00:00\.000Z \(最新\)/,
    );
    assert.doesNotMatch(content, /hwnd=103/);
    assert.equal((res.meta as { count: number }).count, 2);
  });
});

test("computer_snapshot 支持 only / offset / limit 分页", async () => {
  await withWorkspace(async (workspace) => {
    const elements = [
      { id: "e1", role: "Button", name: "确定", rect: { x: 0, y: 0, w: 10, h: 10 }, value: null },
      { id: "e2", role: "Edit", name: "名称", rect: { x: 0, y: 0, w: 10, h: 10 }, value: "abc" },
      { id: "e3", role: "Button", name: "取消", rect: { x: 0, y: 0, w: 10, h: 10 }, value: null },
      { id: "e4", role: "Text", name: "提示", rect: { x: 0, y: 0, w: 10, h: 10 }, value: null },
    ];
    const fake = fakeBackend({
      results: {
        "observe.ps1:snapshot": () => ({
          ok: true,
          observation: {
            window: { handle: 100, title: "Demo", process: "app" },
            capturedAt: "2026-01-01T00:00:00Z",
            truncated: false,
          },
          elements,
        }),
      },
    });
    const { byName } = buildTools({}, { fake });
    const page = await runTool(
      byName.computer_snapshot!,
      { only: "buttons", offset: 1, limit: 1 },
      workspace,
    );
    assert.equal(page.ok, true);
    assert.match(String(page.content), /#1 \[Button\] 取消/);
    assert.match(
      String(page.content),
      /分页：显示第 2-2 个（共 2 个控件，only=buttons）/,
    );
    const meta = page.meta as { total: number; offset: number; count: number; only: string };
    assert.equal(meta.total, 2);
    assert.equal(meta.offset, 1);
    assert.equal(meta.count, 1);
    assert.equal(meta.only, "buttons");
  });
});

test("computer_list_windows 列出最小化窗口并标记 [已最小化]", async () => {
  await withWorkspace(async (workspace) => {
    const fake = fakeBackend({
      results: {
        "observe.ps1:windows": () => ({
          ok: true,
          windows: [
            {
              handle: 201,
              pid: 20,
              process: "CodeBuddy",
              title: "CodeBuddy",
              rect: null,
              minimized: true,
            },
            {
              handle: 202,
              pid: 21,
              process: "notepad",
              title: "文档",
              rect: { x: 0, y: 0, w: 800, h: 600 },
            },
          ],
        }),
      },
    });
    const { byName } = buildTools({}, { fake });
    const res = await runTool(byName.computer_list_windows!, {}, workspace);
    assert.equal(res.ok, true);
    const content = String(res.content);
    assert.match(content, /hwnd=201 \[CodeBuddy\] CodeBuddy \[已最小化\]/);
    assert.match(content, /hwnd=202 \[notepad\] 文档 @0,0 800x600/);
    assert.equal(/hwnd=202 .*已最小化/.test(content), false);
    const meta = res.meta as { windows: Array<{ handle?: number; minimized?: boolean }> };
    assert.equal(meta.windows.find((w) => w.handle === 201)?.minimized, true);
  });
});

test("computer_snapshot 去重、[disabled] 标记、brief 与 grep 过滤", async () => {
  const elements = [
    {
      id: "e1",
      role: "Edit",
      name: "查找内容",
      autoId: "findEdit",
      rect: { x: 10, y: 20, w: 100, h: 24 },
      enabled: true,
      value: null,
    },
    {
      id: "e2",
      role: "Edit",
      name: "查找内容",
      autoId: "findEdit",
      rect: { x: 10, y: 20, w: 100, h: 24 },
      enabled: true,
      value: null,
    },
    {
      id: "e3",
      role: "Button",
      name: "替换",
      autoId: "replaceBtn",
      rect: { x: 200, y: 20, w: 60, h: 24 },
      enabled: false,
      value: null,
    },
    {
      id: "e4",
      role: "Button",
      name: "全部替换",
      autoId: "replaceAllBtn",
      rect: { x: 270, y: 20, w: 80, h: 24 },
      enabled: true,
      value: null,
    },
  ];
  const fake = fakeBackend({
    results: {
      "observe.ps1:snapshot": () => ({
        ok: true,
        observation: {
          window: { handle: 100, title: "替换", process: "notepad" },
          capturedAt: "2026-01-01T00:00:00Z",
          truncated: false,
        },
        elements,
      }),
    },
  });
  await withWorkspace(async (workspace) => {
    const { byName } = buildTools({}, { fake });
    const full = await runTool(byName.computer_snapshot!, {}, workspace);
    assert.equal(full.ok, true);
    const fullText = String(full.content);
    assert.equal((fullText.match(/\[Edit\] 查找内容/g) ?? []).length, 1);
    assert.match(fullText, /\[Button\] 替换 @200,20 60x24 \[disabled\]/);
    assert.match(fullText, /#3 \[Button\] 全部替换/);
    const meta = full.meta as { total: number };
    assert.equal(meta.total, 3);

    const brief = await runTool(byName.computer_snapshot!, { brief: true }, workspace);
    assert.equal(brief.ok, true);
    const briefText = String(brief.content);
    assert.match(briefText, /#1 查找内容/);
    assert.match(briefText, /#3 全部替换/);
    assert.equal(/@10,20/.test(briefText), false);
    assert.equal(/id=/.test(briefText), false);
    assert.equal(/\[Edit\]/.test(briefText), false);
    assert.equal(/\[disabled\]/.test(briefText), false);
    assert.equal((brief.meta as { brief?: boolean }).brief, true);

    const grep = await runTool(
      byName.computer_snapshot!,
      { only: "buttons", grep: "替换" },
      workspace,
    );
    assert.equal(grep.ok, true);
    const grepText = String(grep.content);
    assert.match(grepText, /\[Button\] 替换 @200,20 60x24 \[disabled\]/);
    assert.match(grepText, /\[Button\] 全部替换 @270,20 80x24/);
    assert.equal(/查找内容/.test(grepText), false);
    assert.match(grepText, /共 2 个控件，only=buttons，grep=替换/);
    assert.equal((grep.meta as { grep?: string }).grep, "替换");

    const grepRole = await runTool(byName.computer_snapshot!, { grep: "EDIT" }, workspace);
    assert.equal(grepRole.ok, true);
    assert.match(String(grepRole.content), /查找内容/);
    assert.equal(/全部替换/.test(String(grepRole.content)), false);

    const none = await runTool(byName.computer_snapshot!, { grep: "不存在" }, workspace);
    assert.equal(none.ok, true);
    assert.match(String(none.content), /没有匹配控件/);
  });
  assert.deepEqual(parseComputerActionLine('snapshot --only inputs --brief --grep "查找 内容"'), {
    name: "computer_snapshot",
    input: { only: "inputs", brief: true, grep: "查找 内容" },
  });
});

test("computer_snapshot brief 视图补上控件 value（形状按钮 name 都是「选择」，形状名在 value）", async () => {
  const elements = [
    {
      id: "s1",
      role: "RadioButton",
      name: "选择",
      autoId: "",
      rect: { x: 100, y: 40, w: 24, h: 24 },
      enabled: true,
      value: "椭圆",
    },
    {
      id: "s2",
      role: "RadioButton",
      name: "选择",
      autoId: "",
      rect: { x: 130, y: 40, w: 24, h: 24 },
      enabled: true,
      value: "矩形",
    },
    {
      id: "s3",
      role: "Button",
      name: "形状填充",
      autoId: "",
      rect: { x: 200, y: 40, w: 24, h: 24 },
      enabled: true,
      value: null,
    },
  ];
  const fake = fakeBackend({
    results: {
      "observe.ps1:snapshot": () => ({
        ok: true,
        observation: {
          window: { handle: 200, title: "无标题 - 画图", process: "mspaint" },
          capturedAt: "2026-01-01T00:00:00Z",
          truncated: false,
        },
        elements,
      }),
    },
  });
  await withWorkspace(async (workspace) => {
    const { byName } = buildTools({}, { fake });
    const brief = await runTool(byName.computer_snapshot!, { brief: true, only: "buttons" }, workspace);
    assert.equal(brief.ok, true);
    const text = String(brief.content);
    assert.match(text, /#1 选择 \[椭圆\]/);
    assert.match(text, /#2 选择 \[矩形\]/);
    assert.match(text, /#3 形状填充(?:\n|$)/);
    assert.doesNotMatch(text, /形状填充 \[/);
  });
});

test("computer_snapshot 合并空 automationId 影子节点且 brief 合并跨角色同名重复项", async () => {
  const elements = [
    {
      id: "shadow-1",
      role: "Edit",
      name: "替换",
      autoId: "",
      rect: { x: 818, y: 603, w: 845, h: 48 },
      enabled: true,
      value: "行三（已替换）",
    },
    {
      id: "real-1",
      role: "Edit",
      name: "替换",
      autoId: "ReplaceTextBox",
      rect: { x: 818, y: 603, w: 845, h: 48 },
      enabled: true,
      value: null,
    },
    {
      id: "menu-1",
      role: "MenuItem",
      name: "文件",
      autoId: "",
      rect: { x: 0, y: 0, w: 40, h: 24 },
      enabled: true,
      value: null,
    },
    {
      id: "btn-1",
      role: "Button",
      name: "文件",
      autoId: "",
      rect: { x: 0, y: 0, w: 40, h: 24 },
      enabled: true,
      value: null,
    },
  ];
  const fake = fakeBackend({
    results: {
      "observe.ps1:snapshot": () => ({
        ok: true,
        observation: {
          window: { handle: 100, title: "替换", process: "notepad" },
          capturedAt: "2026-01-01T00:00:00Z",
          truncated: false,
        },
        elements,
      }),
    },
  });
  await withWorkspace(async (workspace) => {
    const { byName } = buildTools({}, { fake });
    const full = await runTool(byName.computer_snapshot!, {}, workspace);
    assert.equal(full.ok, true);
    const fullText = String(full.content);
    // 影子节点被合并：只留带 automationId 的实体节点，不展示残留值
    assert.equal((fullText.match(/\[Edit\] 替换/g) ?? []).length, 1);
    assert.equal(fullText.includes("行三（已替换）"), false);
    // 全量视图保留不同角色的同名项；brief 合并同矩形同名项
    assert.equal((fullText.match(/文件/g) ?? []).length, 2);
    const brief = await runTool(byName.computer_snapshot!, { brief: true }, workspace);
    assert.equal(brief.ok, true);
    const briefText = String(brief.content);
    assert.equal(briefText.match(/#\d+ 文件/g)?.length, 1);
    assert.equal((brief.meta as { total: number }).total, 2);
  });
});

test("动作工具返回操作前后变化摘要（标题与焦点控件）", async () => {
  const fake = fakeBackend({
    results: {
      "observe.ps1:snapshot": () => ({
        ok: true,
        observation: {
          window: { handle: 100, title: "Notepad", process: "notepad" },
          capturedAt: "2026-01-01T00:00:00Z",
          truncated: false,
        },
        elements: [
          {
            id: "hwnd=100|role=Edit|name=查找内容|nth=0|auto=",
            role: "Edit",
            name: "查找内容",
            autoId: "",
            rect: { x: 10, y: 20, w: 100, h: 24 },
            enabled: true,
            value: null,
          },
        ],
      }),
      "input.ps1:click": () => ({
        ok: true,
        cursor: [60, 32],
        state: {
          before: {
            window: { handle: 100, title: "Notepad" },
            focus: { role: "Edit", name: "查找内容", value: "abc" },
          },
          after: {
            window: { handle: 200, title: "替换" },
            focus: { role: "Edit", name: "替换为", value: "xyz" },
          },
        },
      }),
      "observe.ps1:act": () => ({
        ok: true,
        action: "invoke",
        window: { handle: 100, title: "Notepad" },
        state: {
          before: { window: { handle: 100, title: "Notepad" }, focus: null },
          after: { window: { handle: 100, title: "Notepad" }, focus: null },
        },
      }),
    },
  });
  await withWorkspace(async (workspace) => {
    const { byName } = buildTools({}, { fake });
    const ctx = context(workspace);
    const snap = await byName.computer_snapshot!.run({}, ctx);
    assert.equal(snap.ok, true);
    assert.match(String(snap.content), /#1 \[Edit\] 查找内容/);

    const click = await byName.computer_click!.run({ target: "#1" }, ctx);
    assert.equal(click.ok, true);
    const clickText = String(click.content);
    assert.match(clickText, /已点击（#1 查找内容）/);
    assert.match(clickText, /变化摘要：/);
    assert.match(clickText, /标题：已变化：「Notepad」 → 「替换」/);
    assert.match(
      clickText,
      /焦点控件：已变化（\[Edit\] 查找内容 文本\/值=abc → \[Edit\] 替换为 文本\/值=xyz）/,
    );
    const clickChange = (click.meta as { change?: Record<string, unknown> }).change;
    assert.equal((clickChange?.title as { changed?: boolean })?.changed, true);
    assert.equal((clickChange?.focus as { changed?: boolean })?.changed, true);

    const invoke = await byName.computer_invoke!.run({ target: "#1" }, ctx);
    assert.equal(invoke.ok, true);
    assert.match(String(invoke.content), /标题：未变化（Notepad）/);
    assert.match(String(invoke.content), /焦点控件：未变化（（无焦点控件））/);

    // 批量逐条摘要也保留变化摘要
    const batch = await byName.computer_batch!.run({ commands: ["click #1"] }, ctx);
    assert.equal(batch.ok, true);
    assert.match(String(batch.content), /\[click #1\].*变化摘要：.*标题：已变化/);

    // 后端未返回前后状态时明确标注未检测到，不误报变化
    const typed = await byName.computer_type!.run({ text: "hi" }, ctx);
    assert.equal(typed.ok, true);
    assert.match(String(typed.content), /变化摘要：/);
    assert.match(String(typed.content), /未检测到/);
  });
});

test("变化摘要对超长焦点文本只输出首尾或追加片段", async () => {
  const base = "回归测试：" + "第一行内容".repeat(40);
  const longX = "x".repeat(150);
  const fake = fakeBackend({
    results: {
      "input.ps1:type": () => ({
        ok: true,
        chars: 2,
        state: {
          before: {
            window: { handle: 1, title: "记事本" },
            focus: { role: "Document", name: "文本编辑器", value: base },
          },
          after: {
            window: { handle: 1, title: "记事本" },
            focus: { role: "Document", name: "文本编辑器", value: `${base}苹果` },
          },
        },
      }),
      "input.ps1:keypress": () => ({
        ok: true,
        keys: "end",
        state: {
          before: {
            window: { handle: 1, title: "记事本" },
            focus: { role: "Document", name: "文本编辑器", value: `${longX}A` },
          },
          after: {
            window: { handle: 1, title: "记事本" },
            focus: { role: "Document", name: "文本编辑器", value: `${longX}B` },
          },
        },
      }),
    },
  });
  await withWorkspace(async (workspace) => {
    const { byName } = buildTools({}, { fake });
    const ctx = context(workspace);
    const typed = await byName.computer_type!.run({ text: "苹果" }, ctx);
    assert.equal(typed.ok, true);
    const typeText = String(typed.content);
    assert.match(typeText, /文本 已追加「苹果」（共 207 字符，尾部：/);
    assert.equal(typeText.includes(base), false);
    assert.ok(typeText.length < 400);

    const pressed = await byName.computer_keypress!.run({ keys: ["end"] }, ctx);
    assert.equal(pressed.ok, true);
    const pressText = String(pressed.content);
    assert.match(pressText, /文本 已变化：「x{60}…x{29}A」 → 「x{60}…x{29}B」（共 151 → 151 字符）/);
    assert.equal(pressText.includes("x".repeat(100)), false);
  });
});

test("computer_scroll 超过 20 格自动截断到 20", async () => {
  await withWorkspace(async (workspace) => {
    const { byName, fake } = buildTools();
    const res = await runTool(
      byName.computer_scroll!,
      { coordinate: [10, 20], direction: "down", clicks: 99 },
      workspace,
    );
    assert.equal(res.ok, true);
    assert.deepEqual(fake.calls.at(-1)?.payload, {
      action: "scroll",
      coordinate: [10, 20],
      direction: "down",
      clicks: 20,
    });
    assert.match(String(res.content), /滚动 20 格/);
  });
});

test("computer_move_window 返回实际 rect 并提示重新校正坐标", async () => {
  await withWorkspace(async (workspace) => {
    const fake = fakeBackend({
      results: {
        "observe.ps1:window": (payload) => ({
          ok: true,
          action: payload.kind,
          handle: payload.handle,
          ...(payload.kind === "move" ? { rect: { x: 18, y: 42, w: 320, h: 210 } } : {}),
        }),
      },
    });
    const { byName } = buildTools({}, { fake });
    const res = await runTool(
      byName.computer_move_window!,
      { window: 100, rect: { x: 1, y: 2, w: 300, h: 200 } },
      workspace,
    );
    assert.equal(res.ok, true);
    assert.deepEqual((res.meta as { rect?: unknown }).rect, { x: 18, y: 42, w: 320, h: 210 });
    assert.match(String(res.content), /实际 rect=@18,42 320x210/);
    assert.match(String(res.content), /重新 screenshot 或 snapshot 校正/);
  });
});

test("危险上下文评估区分凭证、敏感操作与普通文本", () => {
  assert.equal(assessDanger("computer_type", { text: "hello world" }).level, "none");
  assert.equal(assessDanger("computer_type", { text: "请输入支付密码 1234" }).level, "critical");
  assert.equal(assessDanger("computer_type", { text: "发送消息给张三" }).level, "sensitive");
  assert.equal(assessDanger("computer_keypress", { keys: ["ctrl", "enter"] }).level, "sensitive");
  // 物理按键名不参与文本危险上下文匹配（绘图软件按 delete 清空画布不应被拦截）
  assert.equal(assessDanger("computer_keypress", { keys: ["delete"] }).level, "none");
  assert.equal(assessDanger("computer_keypress", { keys: ["ctrl", "a"] }).level, "none");
  assert.equal(assessDanger("computer_keypress", { keys: ["ctrl", "delete"] }).level, "none");
  assert.equal(assessDanger("computer_hold", { key: "delete" }).level, "none");
  assert.equal(assessDanger("computer_keypress", { keys: ["control", "enter"] }).level, "sensitive");
});

test("自动模式危险文本不拦截，手动未批准时仍拦截并计数", async () => {
  resetDangerState();
  await withWorkspace(async (workspace) => {
    const { byName } = buildTools({ mode: "auto" });
    const input = { text: "确认支付 100 元 " + Math.random().toString(36).slice(2) };
    const autoRun = await runTool(byName.computer_type!, input, workspace);
    assert.equal(autoRun.ok, true);

    const deleteKey = await runTool(byName.computer_keypress!, { keys: ["delete"] }, workspace);
    assert.equal(deleteKey.ok, true);

    const submitKeys = await runTool(byName.computer_keypress!, { keys: ["ctrl", "enter"] }, workspace);
    assert.equal(submitKeys.ok, true);

    const manual = buildTools({ mode: "manual" }, { isApproved: () => false });
    const blockedInput = { text: "删除测试文件 " + Math.random().toString(36).slice(2) };
    for (let i = 0; i < 2; i += 1) {
      const denied = await runTool(manual.byName.computer_type!, blockedInput, workspace);
      assert.equal(denied.error?.code, "COMPUTER_DANGER_APPROVAL_REQUIRED");
      const key = assessDanger("computer_type", blockedInput).key;
      assert.match(String(denied.content), new RegExp(key));
    }
    const third = await runTool(manual.byName.computer_type!, blockedInput, workspace);
    assert.equal(third.error?.code, "COMPUTER_DANGER_BLOCKED");

    const manualApproved = buildTools({ mode: "manual" }, { isApproved: () => true });
    const approvedRun = await runTool(manualApproved.byName.computer_type!, input, workspace);
    assert.equal(approvedRun.ok, true);
  });
  resetDangerState();
});

test("后台模式拒绝坐标输入，控件动作强制不抢前台", async () => {
  await withWorkspace(async (workspace) => {
    const { byName, fake } = buildTools({ mode: "background" });
    const click = await runTool(byName.computer_click!, { coordinate: [10, 10] }, workspace);
    assert.equal(click.error?.code, "COMPUTER_BACKGROUND_BLOCKED");
    const focus = await runTool(byName.computer_focus!, { target: "i=1" }, workspace);
    assert.equal(focus.ok, true);
    const last = fake.calls.at(-1);
    assert.equal(last?.payload.requireForeground, false);
  });
});

test("归一化坐标按最近截图尺寸换算为像素", async () => {
  await withWorkspace(async (workspace) => {
    const { byName, fake } = buildTools();
    const shot = await runTool(byName.computer_screenshot!, {}, workspace);
    assert.equal(shot.ok, true);
    const parsed = parseComputerActionLine("click @500 500");
    assert.equal(parsed?.input.normalized, true);
    const clicked = await runTool(byName.computer_click!, parsed!.input, workspace);
    assert.equal(clicked.ok, true);
    const last = fake.calls.at(-1);
    assert.deepEqual(last?.payload.coordinate, [50, 25]);
    assert.equal("normalized" in (last?.payload ?? {}), false);
  });
});

test("行命令严格校验非法参数", () => {
  assert.equal(parseComputerActionLine("click 1"), null);
  assert.equal(parseComputerActionLine("click 1 2 3"), null);
  assert.equal(parseComputerActionLine("click @1200 100"), null);
  assert.equal(parseComputerActionLine("press ctrl+unknown"), null);
  assert.equal(parseComputerActionLine("scroll 1 2 sideways"), null);
  assert.equal(parseComputerActionLine("wait -5"), null);
  assert.deepEqual(parseComputerActionLine("click @500 200"), {
    name: "computer_click",
    input: { coordinate: [500, 200], normalized: true },
  });
});

test("本机 Linux 后端通过本地 helper 执行动作", async () => {
  const calls: Array<{ command: string; args: string[] }> = [];
  const backend = createLinuxLocalBackend({
    stateDir: await mkdtemp(path.join(os.tmpdir(), "hl-linux-local-")),
    runCommand: async (command, args) => {
      calls.push({ command, args });
      return { code: 0, stdout: JSON.stringify({ ok: true, cursor: [7, 9] }) + "\n", stderr: "" };
    },
  });
  const result = await backend.execute!({ kind: "cursor" });
  assert.equal(result.ok, true);
  assert.deepEqual(result.cursor, [7, 9]);
  assert.equal(calls[0]?.command, "python3");
  assert.deepEqual(calls[0]?.args.slice(1, 3), ["run", "input.ps1"]);
});

test("macOS 本机后端截图与点击走系统命令", async () => {
  // 该用例用 fake runner 验证兼容路径，禁用常驻截图缓存以避免触发真实 swiftc/进程。
  const prevCache = process.env.HL_MAC_SHOT_CACHE;
  process.env.HL_MAC_SHOT_CACHE = "0";
  try {
  const calls: Array<{ command: string; args: string[] }> = [];
  const backend = createMacLocalBackend({
    stateDir: await mkdtemp(path.join(os.tmpdir(), "hl-mac-local-")),
    runCommand: async (command, args) => {
      calls.push({ command, args });
      if (command === "sips") return { code: 0, stdout: "pixelWidth: 1200\npixelHeight: 800\n", stderr: "" };
      return { code: 0, stdout: JSON.stringify({ ok: true }) + "\n", stderr: "" };
    },
  });
  const shot = await backend.execute!({ kind: "screenshot", outPath: "/tmp/shot.png", scale: 1 });
  assert.deepEqual([shot.width, shot.height], [1200, 800]);
  const click = await backend.execute!({ kind: "click", coordinate: [12, 34], action2: "click" });
  assert.equal(click.ok, true);
  assert.deepEqual(calls.map((c) => c.command), ["screencapture", "sips", "osascript"]);
  assert.match(calls[2]?.args[3] ?? "", /CGEventCreateMouseEvent/);
  } finally {
    if (prevCache === undefined) delete process.env.HL_MAC_SHOT_CACHE;
    else process.env.HL_MAC_SHOT_CACHE = prevCache;
  }
});

test("macOS 本机后端键鼠输入映射到正确的 CoreGraphics 键码与滚动方向", async () => {
  const calls: string[] = [];
  const backend = createMacLocalBackend({
    stateDir: await mkdtemp(path.join(os.tmpdir(), "hl-mac-local-input-")),
    runCommand: async (_command, args) => {
      calls.push(args[args.length - 1] ?? "");
      return { code: 0, stdout: JSON.stringify({ ok: true }) + "\n", stderr: "" };
    },
  });
  // w/t/y/z 必须映射到各自的 Apple 虚拟键码（13/17/16/6），此前 w/t/y 整体错位
  await backend.execute!({ kind: "keypress", keys: ["cmd", "y"] });
  assert.match(calls[0] ?? "", /var cs=\[55,16\]/);
  await backend.execute!({ kind: "keypress", keys: ["z"] });
  assert.match(calls[1] ?? "", /var cs=\[6\]/);
  await backend.execute!({ kind: "keypress", keys: ["w", "t"] });
  assert.match(calls[2] ?? "", /var cs=\[13,17\]/);
  // 文本通过 Unicode 逐字符注入
  await backend.execute!({ kind: "type", text: "Hi", sendEnter: false, typingIntervalMs: 0 });
  assert.match(calls[3] ?? "", /CGEventKeyboardSetUnicodeString/);
  assert.match(calls[3] ?? "", /var s="Hi"/);
  // 垂直滚动的 delta 落在 wheel2：向上为负、向下为正
  await backend.execute!({ kind: "scroll", coordinate: [5, 5], direction: "up", clicks: 2 });
  assert.match(calls[4] ?? "", /CGEventCreateScrollWheelEvent[\s\S]*2,0,-240/);
  await backend.execute!({ kind: "scroll", coordinate: [5, 5], direction: "down", clicks: 1 });
  assert.match(calls[5] ?? "", /CGEventCreateScrollWheelEvent[\s\S]*2,0,120/);
});

test("macOS 本机后端对不支持的动作与未知键明确报错", async () => {
  const backend = createMacLocalBackend({
    stateDir: await mkdtemp(path.join(os.tmpdir(), "hl-mac-local-unsupported-")),
    runCommand: async () => ({ code: 0, stdout: JSON.stringify({ ok: true }) + "\n", stderr: "" }),
  });
  await assert.rejects(
    async () => await backend.execute!({ kind: "keypress", keys: ["fn"] }),
    (e: unknown) => e instanceof ComputerError && e.code === "COMPUTER_UNSUPPORTED",
  );
});

test("macOS executeBatch 把连续键鼠动作合成一次注入调用并保持顺序", async () => {
  const calls: Array<Record<string, unknown>> = [];
  const backend = createMacLocalBackend({
    stateDir: await mkdtemp(path.join(os.tmpdir(), "hl-mac-local-batch-")),
    runCommand: async () => ({ code: 0, stdout: JSON.stringify({ ok: true }) + "\n", stderr: "" }),
    inputInjector: async (action) => {
      calls.push(action as Record<string, unknown>);
      const actions = action.kind === "batch" ? (action as { actions?: unknown[] }).actions ?? [] : [action];
      return { ok: true, batch: true, results: actions.map(() => ({ ok: true })) };
    },
  });
  const results = await backend.executeBatch!([
    { kind: "click", coordinate: [10, 20], action2: "click" },
    { kind: "type", text: "hi", sendEnter: false, typingIntervalMs: 0 },
    { kind: "keypress", keys: ["return"] },
  ]);
  // 三条连续键鼠动作只触发一次注入器调用，且是 batch 形状。
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.kind, "batch");
  assert.deepEqual(((calls[0]!.actions as Array<{ kind: string }>) ?? []).map((a) => a.kind), ["click", "type", "keypress"]);
  assert.equal(results.length, 3);
  assert.ok(results.every((r) => r.ok));
});

test("macOS executeBatch 截图自动创建目录并把图片内联回传", async () => {
  const prevCache = process.env.HL_MAC_SHOT_CACHE;
  process.env.HL_MAC_SHOT_CACHE = "0";
  try {
    const stateDir = await mkdtemp(path.join(os.tmpdir(), "hl-mac-shot-inline-"));
    const outPath = path.join(stateDir, "screenshots", "batch-0.png");
    const backend = createMacLocalBackend({
      stateDir,
      runCommand: async (command, args) => {
        if (command === "screencapture") {
          const file = args[args.length - 1] ?? "";
          await mkdir(path.dirname(file), { recursive: true });
          await writeFile(file, PNG_1X1);
          return { code: 0, stdout: "", stderr: "" };
        }
        if (command === "sips") return { code: 0, stdout: "pixelWidth: 1280\npixelHeight: 800\n", stderr: "" };
        return { code: 0, stdout: JSON.stringify({ ok: true }) + "\n", stderr: "" };
      },
      inputInjector: async () => ({ ok: true }),
    });
    const results = await backend.executeBatch!([{ kind: "screenshot", outPath, scale: 1 }]);
    assert.equal(results[0]?.ok, true);
    assert.equal(results[0]?.imageMime, "image/png");
    assert.equal(results[0]?.imageBase64, PNG_1X1.toString("base64"));
    await rm(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } finally {
    if (prevCache === undefined) delete process.env.HL_MAC_SHOT_CACHE;
    else process.env.HL_MAC_SHOT_CACHE = prevCache;
  }
});

test("macOS 本机后端自检报告采集/输入可用（本机远程桌面可连接）", async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "hl-mac-probe-"));
  const backend = createMacLocalBackend({
    stateDir,
    runCommand: async () => ({ code: 0, stdout: JSON.stringify({ ok: true }) + "\n", stderr: "" }),
    inputInjector: async () => ({ ok: true, foreground: { handle: 0, title: "Finder" } }),
  });
  const doctor = await probeComputer({ backend, lightweight: true });
  assert.equal(doctor.platform, "darwin");
  assert.equal(doctor.target, "local");
  assert.equal(doctor.capture, true);
  assert.equal(doctor.input, true);
  assert.equal(typeof backend.openLiveStream, "function");
  await rm(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test("macOS 把截图图片像素坐标映射回屏幕逻辑点", async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "hl-mac-map-"));
  const seen: Array<{ kind: string; coordinate?: [number, number] }> = [];
  const backend = createMacLocalBackend({
    stateDir,
    inputInjector: async (action) => {
      const a = action as { kind?: string; actions?: Array<{ kind: string; coordinate?: [number, number] }> };
      if (a.kind === "batch" && Array.isArray(a.actions)) {
        for (const inner of a.actions) seen.push(inner);
        return { ok: true, results: a.actions.map(() => ({ ok: true })) };
      }
      seen.push(action as { kind: string; coordinate?: [number, number] });
      return { ok: true };
    },
  });
  await writeFile(path.join(stateDir, "shot-map.json"), JSON.stringify({ imageWidth: 1280, imageHeight: 800, screenWidth: 1440, screenHeight: 900 }), "utf8");
  await backend.executeBatch!([
    { kind: "click", coordinate: [640, 400], action2: "click" },
    { kind: "scroll", coordinate: [128, 80], direction: "down", clicks: 1 },
  ]);
  assert.deepEqual(seen[0]?.coordinate, [720, 450]);
  assert.deepEqual(seen[1]?.coordinate, [144, 90]);
  await rm(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test("computer_batch 快路径支持 type 并把末尾截图作为图片返回", async () => {
  await withWorkspace(async (workspace) => {
    const fake = fakeBackend({ platform: "darwin" });
    const seen: Array<{ kind: string; text?: string; typingIntervalMs?: number }> = [];
    fake.backend.executeBatch = async (actions) =>
      actions.map((action) => {
        seen.push(action as { kind: string; text?: string; typingIntervalMs?: number });
        if (action.kind === "screenshot") {
          return { ok: true, width: 1440, height: 900, virtual_offset: [0, 0], scale: 0.889, imageBase64: PNG_1X1.toString("base64"), imageMime: "image/png" };
        }
        return { ok: true };
      });
    const { byName } = buildTools({ typingIntervalMs: 20 }, { fake });
    const result = await runTool(
      byName.computer_batch!,
      { commands: ["click 700 57", "type 大模型", "screenshot"] },
      workspace,
    );
    assert.equal(result.ok, true);
    assert.deepEqual(seen.map((a) => a.kind), ["click", "type", "screenshot"]);
    assert.equal(seen[1]?.text, "大模型");
    assert.equal(seen[1]?.typingIntervalMs, 20);
    assert.ok(result.images && result.images.length > 0);
    assert.match(String(result.content), /截图已作为视觉输入/);
    assert.equal(result.meta?.batch, true);
  });
});

test("computer_batch 快路径识别同比例缩小截图并记录坐标换算基准", async () => {
  await withWorkspace(async (workspace) => {
    const fake = fakeBackend({ platform: "darwin" });
    const header = Buffer.alloc(24);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header);
    header.writeUInt32BE(13, 8);
    header.write("IHDR", 12, "ascii");
    header.writeUInt32BE(1600, 16);
    header.writeUInt32BE(1000, 20);
    const seen: Array<{ kind: string; coordinate?: unknown }> = [];
    fake.backend.executeBatch = async (actions) =>
      actions.map((action) => {
        seen.push(action as { kind: string; coordinate?: unknown });
        if (action.kind === "screenshot") {
          return { ok: true, width: 2560, height: 1600, virtual_offset: [0, 0], scale: 1, imageBase64: header.toString("base64"), imageMime: "image/png" };
        }
        return { ok: true };
      });
    const { byName } = buildTools({}, { fake });
    assert.equal((await runTool(byName.computer_batch!, { commands: ["screenshot", "wait 10"] }, workspace)).ok, true);
    const click = await runTool(byName.computer_batch!, { commands: ["click 100 100", "wait 10"] }, workspace);
    assert.equal(click.ok, true);
    assert.deepEqual(seen.find((a) => a.kind === "click")?.coordinate, [160, 160]);
  });
});

test("computer_screenshot 超上限图片先自缩并报告真实换算倍数", async () => {
  await withWorkspace(async (workspace) => {
    const fake = fakeBackend();
    const original = fake.backend.runPs;
    const scales: number[] = [];
    fake.backend.runPs = async (script, payload, opts) => {
      if (script === "capture.ps1") {
        const shotScale = Number(payload.scale ?? 1);
        scales.push(shotScale);
        const outPath = String(payload.outPath ?? "");
        await mkdir(path.dirname(outPath), { recursive: true });
        const width = Math.round(2560 * shotScale);
        const height = Math.round(1600 * shotScale);
        const header = Buffer.alloc(24);
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header);
        header.writeUInt32BE(13, 8);
        header.write("IHDR", 12, "ascii");
        header.writeUInt32BE(width, 16);
        header.writeUInt32BE(height, 20);
        await writeFile(outPath, header);
        return {
          ok: true,
          path: outPath,
          width: 2560,
          height: 1600,
          virtual_offset: [0, 0],
          scale: shotScale,
        };
      }
      return await original(script, payload, opts);
    };
    const { byName } = buildTools({}, { fake });
    const shot = await runTool(byName.computer_screenshot!, {}, workspace);
    assert.equal(shot.ok, true);
    assert.deepEqual(scales, [1, 0.625]);
    assert.match(String(shot.content), /附带图片 1600x1000/);
    assert.match(String(shot.content), /工具层自动换算/);
    assert.equal((shot.meta as { image_width?: number }).image_width, 1600);
    assert.equal((shot.meta as { click_scale?: number }).click_scale, 1.6);
  });
});


test("computer_screenshot 同比例缩小（后端报坐标空间但图片字节更小）也报真实换算倍数", async () => {
  await withWorkspace(async (workspace) => {
    const fake = fakeBackend();
    const original = fake.backend.runPs;
    fake.backend.runPs = async (script, payload, opts) => {
      if (script === "capture.ps1") {
        const outPath = String(payload.outPath ?? "");
        await mkdir(path.dirname(outPath), { recursive: true });
        // 图片字节是 1600x1000（同比例缩小），但后端仍报 2560x1600 坐标空间、scale=1
        const header = Buffer.alloc(24);
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header);
        header.writeUInt32BE(13, 8);
        header.write("IHDR", 12, "ascii");
        header.writeUInt32BE(1600, 16);
        header.writeUInt32BE(1000, 20);
        await writeFile(outPath, header);
        return { ok: true, path: outPath, width: 2560, height: 1600, virtual_offset: [0, 0], scale: 1 };
      }
      return await original(script, payload, opts);
    };
    const { byName } = buildTools({}, { fake });
    const shot = await runTool(byName.computer_screenshot!, {}, workspace);
    assert.equal(shot.ok, true);
    // 工具层必须记住缩小后的画面，后续按图片像素给坐标的动作自动换算
    assert.match(String(shot.content), /附带图片 1600x1000/);
    assert.match(String(shot.content), /工具层自动换算/);
    assert.doesNotMatch(String(shot.content), /图片像素即坐标/);
    assert.equal((shot.meta as { click_scale?: number }).click_scale, 1.6);
  });
});

test("type #N 对不支持 ValuePattern 的控件回退为点击后输入", async () => {
  const fake = fakeBackend({
    results: {
      "observe.ps1:snapshot": () => ({
        ok: true,
        observation: {
          window: { handle: 100, title: "另存为", process: "app" },
          capturedAt: "2026-01-01T00:00:00Z",
          truncated: false,
        },
        elements: [
          {
            id: "h=100|r=Pane|n=FileNameControlHost|i=0|auto=",
            role: "Pane",
            name: "文件名",
            autoId: "",
            rect: { x: 100, y: 100, w: 200, h: 30 },
            enabled: true,
            value: null,
          },
        ],
      }),
    },
  });
  const original = fake.backend.runPs;
  fake.backend.runPs = async (script, payload, opts) => {
    if (script === "observe.ps1" && payload.action === "act" && payload.kind === "set_value") {
      return { ok: false, error: "target does not support ValuePattern" };
    }
    return await original(script, payload, opts);
  };
  await withWorkspace(async (workspace) => {
    const { byName } = buildTools({}, { fake });
    const ctx = context(workspace);
    const snap = await byName.computer_snapshot!.run({}, ctx);
    assert.equal(snap.ok, true);
    const typed = await byName.computer_set_value!.run(
      { target: "#1", value: "hl-paint-test2.png" },
      ctx,
    );
    assert.equal(typed.ok, true);
    assert.match(String(typed.content), /控件不支持 ValuePattern，已点击控件中心后按焦点输入/);
    assert.equal((typed.meta as { fallback?: string }).fallback, "click_then_type");
    assert.ok(
      fake.calls.some(
        (call) =>
          call.script === "input.ps1" &&
          call.payload.action === "click" &&
          JSON.stringify(call.payload.coordinate) === "[200,115]",
      ),
    );
    assert.ok(
      fake.calls.some(
        (call) =>
          call.script === "input.ps1" &&
          call.payload.action === "type" &&
          call.payload.text === "hl-paint-test2.png",
      ),
    );
  });
});

test("snapshot 过滤 System.* 属性格、越界分页并保留编号表", async () => {
  const elements = [
    {
      id: "realFileInput",
      role: "Edit",
      name: "文件名",
      autoId: "FileNameControlHost",
      rect: { x: 10, y: 20, w: 100, h: 24 },
      enabled: true,
      value: null,
    },
    ...Array.from({ length: 32 }, (_, index) => ({
      id: `prop-${index}`,
      role: "Edit",
      name: `列 ${index}`,
      autoId: `System.ItemNameDisplay.${index}`,
      rect: { x: 300, y: 20 + index * 24, w: 100, h: 24 },
      enabled: true,
      value: null,
    })),
  ];
  const fake = fakeBackend({
    results: {
      "observe.ps1:snapshot": () => ({
        ok: true,
        observation: {
          window: { handle: 100, title: "另存为", process: "app" },
          capturedAt: "2026-01-01T00:00:00Z",
          truncated: false,
        },
        elements,
      }),
    },
  });
  await withWorkspace(async (workspace) => {
    const { byName } = buildTools({}, { fake });
    const ctx = context(workspace);
    const filtered = await byName.computer_snapshot!.run({ only: "inputs" }, ctx);
    assert.equal(filtered.ok, true);
    assert.equal((filtered.meta as { total?: number }).total, 1);
    assert.doesNotMatch(String(filtered.content), /System\./);

    const outOfRange = await byName.computer_snapshot!.run(
      { only: "inputs", offset: 33 },
      ctx,
    );
    assert.equal(outOfRange.ok, true);
    assert.match(String(outOfRange.content), /offset=33 超出范围：共 1 个控件/);
    assert.doesNotMatch(String(outOfRange.content), /显示第 34-/);
    assert.equal((outOfRange.meta as { offset_out_of_range?: boolean }).offset_out_of_range, true);

    const empty = await byName.computer_snapshot!.run({ grep: "不存在" }, ctx);
    assert.match(String(empty.content), /保留上一次的编号表 #1\.\.#1/);
    assert.doesNotMatch(String(empty.content), /分页：/);
    assert.equal((empty.meta as { refs_preserved?: boolean }).refs_preserved, true);

    const batch = await byName.computer_batch!.run(
      {
        commands: [
          "snapshot --only inputs",
          "snapshot --only inputs --offset 33",
          "type #1 hello",
        ],
      },
      ctx,
    );
    assert.equal(batch.ok, true);
    assert.ok(
      fake.calls.some(
        (call) =>
          call.script === "observe.ps1" &&
          call.payload.action === "act" &&
          call.payload.kind === "set_value" &&
          call.payload.value === "hello",
      ),
    );
  });
});

test("本机后端急停标记对所有后端一致", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-local-stop-"));
  const backend = createLinuxLocalBackend({ stateDir: dir, runCommand: async () => ({ code: 0, stdout: "", stderr: "" }) });
  assert.equal(await backend.isStopped(), false);
  await backend.requestStop("hotkey");
  assert.equal(await backend.isStopped(), true);
  assert.equal(await backend.stopReason(), "hotkey");
  await backend.clearStop();
  assert.equal(await backend.isStopped(), false);
});

/** 让假后端交回一张 1600x1000 的图片，但报告 2560x1600 的点击坐标空间 */
function injectScaledShot(fake: ReturnType<typeof fakeBackend>, size: { imageW: number; imageH: number; width: number; height: number; offset?: [number, number] }) {
  const original = fake.backend.runPs;
  fake.backend.runPs = async (script, payload, opts) => {
    if (script === "capture.ps1") {
      const outPath = String(payload.outPath ?? "");
      await mkdir(path.dirname(outPath), { recursive: true });
      const header = Buffer.alloc(24);
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header);
      header.writeUInt32BE(13, 8);
      header.write("IHDR", 12, "ascii");
      header.writeUInt32BE(size.imageW, 16);
      header.writeUInt32BE(size.imageH, 20);
      await writeFile(outPath, header);
      return {
        ok: true,
        path: outPath,
        width: size.width,
        height: size.height,
        virtual_offset: size.offset ?? [0, 0],
        scale: 1,
      };
    }
    return await original(script, payload, opts);
  };
}

test("缩小截图后 click / drag / move / scroll 直接按图片像素给坐标，工具层自动换算", async () => {
  await withWorkspace(async (workspace) => {
    const fake = fakeBackend();
    injectScaledShot(fake, { imageW: 1600, imageH: 1000, width: 2560, height: 1600 });
    const { byName } = buildTools({}, { fake });
    const shot = await runTool(byName.computer_screenshot!, {}, workspace);
    assert.equal(shot.ok, true);

    const click = await runTool(byName.computer_click!, { coordinate: [456, 78] }, workspace);
    assert.equal(click.ok, true);
    assert.deepEqual(fake.calls.at(-1)?.payload.coordinate, [730, 125]);
    assert.match(String(click.content), /\[456, 78\]（截图图片像素）/);

    const drag = await runTool(
      byName.computer_drag!,
      { start_coordinate: [900, 250], end_coordinate: [1200, 450] },
      workspace,
    );
    assert.equal(drag.ok, true);
    assert.deepEqual(fake.calls.at(-1)?.payload.from, [1440, 400]);
    assert.deepEqual(fake.calls.at(-1)?.payload.to, [1920, 720]);

    const move = await runTool(byName.computer_move_mouse!, { coordinate: [100, 200] }, workspace);
    assert.equal(move.ok, true);
    assert.deepEqual(fake.calls.at(-1)?.payload.coordinate, [160, 320]);

    const scroll = await runTool(byName.computer_scroll!, { coordinate: [10, 20] }, workspace);
    assert.equal(scroll.ok, true);
    assert.deepEqual(fake.calls.at(-1)?.payload.coordinate, [16, 32]);

    // 光标回报也用图片像素，模型可以直接拿去 click
    const cursor = await runTool(byName.computer_get_cursor_position!, {}, workspace);
    assert.match(String(cursor.content), /\[6, 13\]（截图图片像素）/);

    // 新一轮没有截图时不再套用旧画面的换算
    const fresh = await byName.computer_click!.run(
      { coordinate: [456, 78] },
      { ...context(workspace), turnId: "turn-other" },
    );
    assert.equal(fresh.ok, true);
    assert.deepEqual(fake.calls.at(-1)?.payload.coordinate, [456, 78]);
  });
});

test("computer_batch 按批次开始时的截图换算坐标，批次内截图不改变基准", async () => {
  await withWorkspace(async (workspace) => {
    const fake = fakeBackend();
    injectScaledShot(fake, { imageW: 1600, imageH: 1000, width: 2560, height: 1600 });
    const { byName } = buildTools({}, { fake });
    // 先有一张发给模型的截图作为坐标基准
    assert.equal((await runTool(byName.computer_screenshot!, {}, workspace)).ok, true);

    const batch = await runTool(
      byName.computer_batch!,
      { commands: ["click 456 78", "drag 900 250 1200 450", "screenshot"] },
      workspace,
    );
    assert.equal(batch.ok, true);
    assert.doesNotMatch(String(batch.content), /乘以/);
    const click = fake.calls.find((call) => call.payload.action === "click");
    const drag = fake.calls.find((call) => call.payload.action === "drag");
    assert.deepEqual(click?.payload.coordinate, [730, 125]);
    assert.deepEqual(drag?.payload.from, [1440, 400]);
    assert.deepEqual(drag?.payload.to, [1920, 720]);
  });
});

test("region 裁剪截图按虚拟屏原点与缩放一起换算坐标", async () => {
  await withWorkspace(async (workspace) => {
    const fake = fakeBackend();
    injectScaledShot(fake, {
      imageW: 400,
      imageH: 250,
      width: 800,
      height: 500,
      offset: [1600, 1000],
    });
    const { byName } = buildTools({}, { fake });
    const shot = await runTool(
      byName.computer_screenshot!,
      { region: [0.625, 0.625, 0.9375, 0.9375] },
      workspace,
    );
    assert.equal(shot.ok, true);
    const click = await runTool(byName.computer_click!, { coordinate: [100, 50] }, workspace);
    assert.equal(click.ok, true);
    assert.deepEqual(fake.calls.at(-1)?.payload.coordinate, [1800, 1100]);
  });
});

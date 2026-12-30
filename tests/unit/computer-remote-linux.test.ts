import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ToolContext, ToolResult } from "@hl/agent-core";
import {
  createComputerTools,
  createRemoteLinuxBackend,
  probeComputer,
  LINUX_HELPER_PY,
  REMOTE_HELPER_PATH,
  type RemoteLinuxTransport,
} from "@hl/harness";
import type { ExecResult } from "@hl/harness";
import type { ComputerUseSettingsView } from "@hl/contracts";
import { DEFAULT_COMPUTER_SETTINGS } from "@hl/contracts";

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

function context(workspace: string): ToolContext {
  return {
    turnId: "turn-test",
    runId: "run-test",
    workspace,
    signal: new AbortController().signal,
    log: () => {},
    budget: { maxSteps: 8, maxToolCalls: 8 },
    callId: "call-test",
  };
}

interface FakeRemote {
  transport: RemoteLinuxTransport;
  files: Map<string, Buffer>;
  written: Map<string, string | Buffer>;
  calls: Array<{ script: string; subcommand: string; args: string[]; payload?: Record<string, unknown> }>;
  state: { stopped: boolean; reason: string | null; guardRunning: boolean };
  failNextRunOnce: boolean;
}

function fakeRemote(): FakeRemote {
  const files = new Map<string, Buffer>();
  const written = new Map<string, string | Buffer>();
  const calls: FakeRemote["calls"] = [];
  const state = { stopped: false, reason: null as string | null, guardRunning: false };
  const remote: FakeRemote = {
    files,
    written,
    calls,
    state,
    failNextRunOnce: false,
    transport: {
      async exec(script: string): Promise<ExecResult> {
        const base = { code: 0, stdout: "", stderr: "", timedOut: false };
        const tokens = (script.match(/'[^']*'|\S+/g) ?? []).map((token) =>
          token.startsWith("'") && token.endsWith("'") ? token.slice(1, -1) : token,
        );
        if (tokens[0] === "chmod") {
          calls.push({ script, subcommand: "chmod", args: [] });
          return base;
        }
        if (tokens[0] !== "python3" || tokens[1] !== REMOTE_HELPER_PATH) {
          return { ...base, code: 127, stderr: "unexpected command" };
        }
        const subcommand = tokens[2] ?? "";
        const args = tokens.slice(3);
        let payload: Record<string, unknown> | undefined;
        if (args[0] && (subcommand === "run" || subcommand === "guard-start")) {
          const raw = subcommand === "run" ? args[1] : args[0];
          payload = JSON.parse(Buffer.from(raw ?? "", "base64").toString("utf8")) as Record<
            string,
            unknown
          >;
        }
        calls.push({ script, subcommand, args, ...(payload ? { payload } : {}) });
        const reply = (obj: Record<string, unknown>): ExecResult => ({
          ...base,
          stdout: JSON.stringify(obj) + "\n",
        });
        if (remote.failNextRunOnce && subcommand === "run") {
          remote.failNextRunOnce = false;
          return { ...base, code: 2, stderr: `python3: can't open file '${REMOTE_HELPER_PATH}': [Errno 2] No such file or directory` };
        }
        switch (subcommand) {
          case "state":
            return reply({
              ok: true,
              stopped: state.stopped,
              ...(state.reason ? { reason: state.reason } : {}),
            });
          case "stop":
            state.stopped = true;
            state.reason = args[0] ?? "agent";
            return reply({ ok: true });
          case "clear-stop":
            state.stopped = false;
            state.reason = null;
            return reply({ ok: true });
          case "guard-start":
            state.guardRunning = !state.stopped;
            return reply({ ok: true, running: state.guardRunning });
          case "guard-stop": {
            const hard = args[0] === "1";
            state.guardRunning = false;
            if (hard) {
              state.stopped = true;
              state.reason = "tool";
            } else {
              state.stopped = false;
              state.reason = null;
            }
            return reply({ ok: true, killed: true, hard });
          }
          case "guard-state":
            return reply({
              ok: true,
              running: state.guardRunning,
              stopped: state.stopped,
              stateDir: "/tmp/hl-computer",
              sessionLocked: false,
            });
          case "run": {
            const scriptName = args[0];
            if (!payload) return { ...base, code: 1, stderr: "missing payload" };
            if (scriptName === "capture.ps1") {
              files.set(String(payload.outPath), PNG_1X1);
              return reply({
                ok: true,
                path: payload.outPath,
                width: 100,
                height: 50,
                virtual_offset: [0, 0],
                scale: Number(payload.scale ?? 1),
              });
            }
            if (scriptName === "input.ps1") {
              if (payload.action === "getpos") return reply({ ok: true, cursor: [10, 20] });
              if (payload.action === "type") {
                return reply({
                  ok: true,
                  chars: String(payload.text ?? "").length,
                  sendEnter: payload.sendEnter === true,
                });
              }
              if (payload.action === "click") {
                return reply({ ok: true, cursor: payload.coordinate });
              }
              if (payload.action === "keypress") return reply({ ok: true, keys: payload.keys });
              return reply({ ok: true });
            }
            if (scriptName === "observe.ps1") {
              const action = String(payload.action ?? "");
              if (action === "probe") {
                return reply({
                  ok: true,
                  platform: "linux",
                  os: "Ubuntu 22.04 LTS / Linux 6.8",
                  tempDir: "/tmp/hl-computer",
                  tempWritable: true,
                  atspi: true,
                  uinput: true,
                  helperVersion: "1",
                  session: { user: "byzoro", type: "wayland", locked: false },
                });
              }
              if (action === "foreground") {
                return reply({ ok: true, foreground: { handle: 100, title: "Demo", pid: 42 } });
              }
              if (action === "windows") {
                return reply({
                  ok: true,
                  windows: [
                    { handle: 100, title: "Demo", process: "demo", rect: null, focused: true },
                  ],
                });
              }
              if (action === "snapshot") {
                return reply({
                  ok: true,
                  observation: {
                    window: { handle: 100, title: "Demo", process: "demo" },
                    capturedAt: "2026-01-01T00:00:00",
                    truncated: false,
                  },
                  elements: [
                    {
                      id: "h=100|r=push button|n=确定|i=0|a=0.1",
                      role: "push button",
                      name: "确定",
                      autoId: "0.1",
                      rect: null,
                      enabled: true,
                      value: null,
                    },
                  ],
                });
              }
              if (action === "act") {
                return reply({
                  ok: true,
                  action: payload.kind,
                  window: { handle: 100, title: "Demo" },
                });
              }
              if (action === "window") {
                return reply({ ok: true, action: payload.kind, handle: payload.handle });
              }
              if (action === "wait") return reply({ ok: true, found: true });
            }
            return reply({ ok: false, error: `unexpected payload ${scriptName}` });
          }
          case "batch": {
            const items = JSON.parse(Buffer.from(args[0] ?? "", "base64").toString("utf8")) as Array<{
              script: string;
              payload: string;
            }>;
            const results = items.map((item) => {
              const p = JSON.parse(Buffer.from(item.payload, "base64").toString("utf8")) as Record<
                string,
                unknown
              >;
              if (item.script === "capture.ps1" && p.inlineBase64 === true) {
                return {
                  ok: true,
                  width: 100,
                  height: 50,
                  virtual_offset: [0, 0],
                  scale: Number(p.scale ?? 1),
                  imageBase64: PNG_1X1.toString("base64"),
                  imageMime: "image/png",
                };
              }
              return { ok: true, ...(p.action === "click" ? { cursor: p.coordinate } : {}) };
            });
            return reply({ ok: true, batch: true, results });
          }
          default:
            return reply({ ok: false, error: `unexpected subcommand ${subcommand}` });
        }
      },
      async mkdirp(target) {
        written.set(`mkdir:${target}`, "");
      },
      async writeFile(target, data) {
        written.set(target, data);
      },
      async readFile(target) {
        const data = files.get(target);
        if (!data) throw new Error(`ENOENT ${target}`);
        return data;
      },
      async unlink(target) {
        files.delete(target);
      },
    },
  };
  return remote;
}

function buildRemoteTools(remote: FakeRemote, stateDir: string) {
  const backend = createRemoteLinuxBackend({ resolve: async () => undefined, transport: remote.transport, stateDir });
  const config: ComputerUseSettingsView = { ...DEFAULT_COMPUTER_SETTINGS, mode: "auto" };
  const tools = createComputerTools({
    botId: "bot-remote",
    getConfig: () => config,
    isApproved: () => true,
    backend,
    screenshotInWorkspace: false,
  });
  const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool])) as Record<
    string,
    (typeof tools)[number]
  >;
  return { backend, tools, byName, config };
}

async function withWorkspace(run: (workspace: string) => Promise<void>): Promise<void> {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-remote-computer-"));
  try {
    await run(workspace);
  } finally {
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

test("remote linux: 后端元信息、上传 helper、截图取回与内联图片", async () => {
  await withWorkspace(async (workspace) => {
    const remote = fakeRemote();
    const stateDir = await mkdtemp(path.join(os.tmpdir(), "hl-remote-state-"));
    try {
      const { backend, byName } = buildRemoteTools(remote, stateDir);
      assert.equal(backend.platform, "linux");
      assert.equal(backend.target, "remote");
      assert.equal(backend.supported, true);
      assert.equal(backend.stateDir, stateDir);

      const shot = await byName.computer_screenshot!.run({}, context(workspace));
      assert.equal(shot.ok, true);
      assert.equal(shot.images?.length, 1);
      assert.match(String(shot.content), /100x50/);
      assert.match(String(shot.content), /前台窗口：hwnd=100/);
      const captureCall = remote.calls.find(
        (call) => call.subcommand === "run" && call.args[0] === "capture.ps1",
      );
      assert.ok(captureCall?.payload, "应调用 capture.ps1");
      const remoteOut = String(captureCall.payload.outPath);
      assert.match(remoteOut, /^\/tmp\/hl-computer\/shots\/shot-.*\.png$/);
      assert.equal(remote.files.has(remoteOut), false, "截图取回后应删除远端临时文件");
      const meta = shot.meta as { path?: string; bytes?: number };
      assert.ok(meta.path?.startsWith(path.join(stateDir, "screenshots")));
      assert.equal(await readFile(String(meta.path)).then((buf) => buf.length), PNG_1X1.length);

      const rejectedPath = await byName.computer_screenshot!.run(
        { path: "local-shot.png" },
        context(workspace),
      );
      assert.equal(rejectedPath.ok, false);
      assert.equal(rejectedPath.error?.code, "INVALID_ARGS");

      const uploaded = remote.written.get(REMOTE_HELPER_PATH);
      assert.equal(typeof uploaded, "string");
      assert.equal(uploaded, LINUX_HELPER_PY);
    } finally {
      await rm(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});

test("remote linux: 键鼠、控件树与门禁动作走 helper 协议", async () => {
  await withWorkspace(async (workspace) => {
    const remote = fakeRemote();
    const stateDir = await mkdtemp(path.join(os.tmpdir(), "hl-remote-state-"));
    try {
      const { byName } = buildRemoteTools(remote, stateDir);
      const click = await byName.computer_click!.run({ coordinate: [120, 200] }, context(workspace));
      assert.equal(click.ok, true);
      const clickCall = remote.calls.filter(
        (call) => call.subcommand === "run" && call.args[0] === "input.ps1" && call.payload?.action === "click",
      );
      assert.ok(clickCall.length > 0);
      assert.deepEqual(clickCall.at(-1)?.payload?.coordinate, [120, 200]);
      // 有副作用的动作会拉起远端提示条
      assert.ok(remote.calls.some((call) => call.subcommand === "guard-start"));
      assert.equal(remote.state.guardRunning, true);

      const typed = await byName.computer_type!.run({ text: "中文abc", send_enter: true }, context(workspace));
      assert.equal(typed.ok, true);
      assert.match(String(typed.content), /5/);
      const typeCall = remote.calls.filter(
        (call) => call.subcommand === "run" && call.args[0] === "input.ps1" && call.payload?.action === "type",
      );
      assert.equal(typeCall.at(-1)?.payload?.text, "中文abc");

      const snapshot = await byName.computer_snapshot!.run({}, context(workspace));
      assert.equal(snapshot.ok, true);
      assert.match(String(snapshot.content), /确定/);
      assert.match(String(snapshot.content), /id=h=100\|r=push button/);

      const invoked = await byName.computer_invoke!.run(
        { target: "h=100|r=push button|n=确定|i=0|a=0.1" },
        context(workspace),
      );
      assert.equal(invoked.ok, true);
      const actCall = remote.calls.filter(
        (call) => call.subcommand === "run" && call.args[0] === "observe.ps1" && call.payload?.action === "act",
      );
      assert.equal(actCall.at(-1)?.payload?.kind, "invoke");

      const windows = await byName.computer_list_windows!.run({}, context(workspace));
      assert.equal(windows.ok, true);
      assert.match(String(windows.content), /hwnd=100/);

      const doctor = await byName.computer_doctor!.run({}, context(workspace));
      assert.equal(doctor.ok, true);
      assert.match(String(doctor.content), /AT-SPI 控件树：可用/);
      assert.match(String(doctor.content), /桌面会话：byzoro（wayland）/);
      assert.match(String(doctor.content), /未锁屏/);
      assert.match(String(doctor.content), /uinput 键鼠注入：可用/);
    } finally {
      await rm(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});

test("remote linux: computer_batch 单次 SSH 执行多动作并内联回传最后一帧", async () => {
  await withWorkspace(async (workspace) => {
    const remote = fakeRemote();
    const stateDir = await mkdtemp(path.join(os.tmpdir(), "hl-remote-state-"));
    try {
      const { byName } = buildRemoteTools(remote, stateDir);
      const result = await byName.computer_batch!.run(
        { commands: ["screenshot", "click 412 88", "screenshot", "done"] },
        context(workspace),
      );
      assert.equal(result.ok, true);
      const batchCalls = remote.calls.filter((call) => call.subcommand === "batch");
      assert.equal(batchCalls.length, 1, "整批只走一次 SSH exec");
      // 端到端只回最后一帧：helper 内联的 base64 由工具层构造成 data URL，不经 SFTP 落盘读取
      assert.equal(result.images?.length, 1);
      assert.equal(result.images?.[0]?.url, `data:image/png;base64,${PNG_1X1.toString("base64")}`);
      assert.match(String(result.content), /批量完成（单次连接）/);
      assert.equal(result.meta?.batch, true);
      assert.equal(result.meta?.count, 3);
    } finally {
      await rm(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});

test("remote linux: 急停标记拒绝调用，清楚易停后可恢复", async () => {
  await withWorkspace(async (workspace) => {
    const remote = fakeRemote();
    const stateDir = await mkdtemp(path.join(os.tmpdir(), "hl-remote-state-"));
    try {
      const { byName, backend } = buildRemoteTools(remote, stateDir);
      await backend.requestStop("hotkey");
      assert.equal(await backend.isStopped(), true);
      assert.equal(await backend.stopReason(), "hotkey");

      const blocked = await byName.computer_click!.run({ coordinate: [1, 2] }, context(workspace));
      assert.equal(blocked.ok, false);
      assert.equal(blocked.error?.code, "COMPUTER_STOPPED");
      assert.match(String(blocked.content), /急停/);

      const doctor = await byName.computer_doctor!.run({}, context(workspace));
      assert.equal(doctor.ok, true);
      assert.match(String(doctor.content), /急停：是（hotkey）/);

      await backend.clearStop();
      const ok = await byName.computer_click!.run({ coordinate: [1, 2] }, context(workspace));
      assert.equal(ok.ok, true);

      const stopped = await byName.computer_stop!.run({ hard: true }, context(workspace));
      assert.equal(stopped.ok, true);
      assert.equal(await backend.isStopped(), true);
      assert.equal(await backend.stopReason(), "tool");
    } finally {
      await rm(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});

test("remote linux: 自检映射、helper 丢失自动重传与连接缺失报错", async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "hl-remote-state-"));
  try {
    const remote = fakeRemote();
    const backend = createRemoteLinuxBackend({
      resolve: async () => undefined,
      transport: remote.transport,
      stateDir,
    });
    // helper 自检映射到 ComputerDoctorView
    const view = await probeComputer({
      backend,
      config: { ...DEFAULT_COMPUTER_SETTINGS, mode: "auto" },
    });
    assert.equal(view.target, "remote");
    assert.equal(view.platform, "linux");
    assert.equal(view.os, "Ubuntu 22.04 LTS / Linux 6.8");
    assert.equal(view.atspi, true);
    assert.equal(view.uinput, true);
    assert.equal(view.sessionUser, "byzoro");
    assert.equal(view.sessionType, "wayland");
    assert.equal(view.sessionLocked, false);
    assert.equal(view.foreground?.title, "Demo");

    // 第一次 run 报 helper 不存在：自动重新上传并重试成功
    remote.failNextRunOnce = true;
    const probe = await backend.runPs("observe.ps1", { action: "foreground" });
    assert.equal(probe.ok, true);
    const uploads = remote.calls.filter((call) => call.subcommand === "chmod").length;
    assert.equal(uploads, 2);

    // 没有可用连接（且未注入 transport）时返回明确错误
    const missing = createRemoteLinuxBackend({
      resolve: async () => undefined,
      stateDir,
    });
    await assert.rejects(
      () => missing.runPs("observe.ps1", { action: "windows" }),
      /远端电脑操作不可用/,
    );
    // 自检也要返回结构化视图（带 error），不能让工具调用直接抛错
    const missingView = await probeComputer({
      backend: missing,
      config: { ...DEFAULT_COMPUTER_SETTINGS, mode: "auto" },
    });
    assert.equal(missingView.supported, true);
    assert.equal(missingView.target, "remote");
    assert.equal(missingView.platform, "linux");
    assert.match(missingView.error ?? "", /远端电脑操作不可用/);

    const guard = await backend.guardState();
    assert.equal(guard.sessionLocked, false);
  } finally {
    await rm(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

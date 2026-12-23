import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { wslEnv } from "./wsl.ts";

/**
 * WSL 常驻执行器：每个 (distro, workspace) 复用一个 WSL 内 Python 工作进程，
 * 后续 bash 命令只经 stdio 收发请求，不再每次重新启动 wsl.exe（实测省 ~250ms/条）。
 * 工作进程内部每条命令仍启动独立的 `/bin/bash --noprofile --norc -c <command>`，
 * 保留与原 bash 工具一致的隔离/退出码/超时/并发语义；python3 不可用时返回 null 由调用方回退直连。
 */

const IDLE_CLOSE_MS = 5 * 60_000;
const KILL_GRACE_MS = 2_000;

const WORKER_SCRIPT = String.raw`
import json, os, signal, subprocess, sys, threading

LIMIT = 1024 * 1024
lock = threading.Lock()
procs = {}

def send(obj):
    data = json.dumps(obj, ensure_ascii=False)
    with lock:
        sys.stdout.write(data + "\n")
        sys.stdout.flush()

def kill_proc(p):
    try:
        os.killpg(os.getpgid(p.pid), signal.SIGKILL)
    except Exception:
        try:
            p.kill()
        except Exception:
            pass

def pump(pipe, box, on_overflow):
    chunks = []
    total = 0
    try:
        while True:
            chunk = pipe.read(65536)
            if not chunk:
                break
            if total < LIMIT + 1:
                take = chunk[: LIMIT + 1 - total]
                chunks.append(take)
                total += len(take)
            if total > LIMIT:
                box["overflow"] = True
                on_overflow()
                break
    except Exception:
        pass
    box["data"] = b"".join(chunks)
    try:
        pipe.close()
    except Exception:
        pass

def run(req):
    rid = req.get("id")
    cmd = req.get("command") or ""
    cwd = req.get("cwd") or None
    env = dict(os.environ)
    for key, value in (req.get("env") or {}).items():
        env[str(key)] = str(value)
    timeout = max(0.05, float(req.get("timeoutMs", 30000)) / 1000.0)
    try:
        p = subprocess.Popen(
            ["/bin/bash", "--noprofile", "--norc", "-c", cmd],
            cwd=cwd,
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            start_new_session=True,
        )
    except Exception as error:
        send({"id": rid, "error": str(error)})
        return
    with lock:
        procs[rid] = p
    out_box = {}
    err_box = {}
    killer = lambda: kill_proc(p)
    t_out = threading.Thread(target=pump, args=(p.stdout, out_box, killer), daemon=True)
    t_err = threading.Thread(target=pump, args=(p.stderr, err_box, killer), daemon=True)
    t_out.start()
    t_err.start()
    timed_out = False
    try:
        code = p.wait(timeout=timeout)
    except subprocess.TimeoutExpired:
        timed_out = True
        kill_proc(p)
        try:
            code = p.wait(timeout=2)
        except Exception:
            code = -1
    t_out.join(timeout=1)
    t_err.join(timeout=1)
    with lock:
        procs.pop(rid, None)
    out = out_box.get("data") or b""
    err = err_box.get("data") or b""
    overflow = bool(out_box.get("overflow") or err_box.get("overflow"))
    send({
        "id": rid,
        "stdout": out[:LIMIT].decode("utf-8", "replace"),
        "stderr": err[:LIMIT].decode("utf-8", "replace"),
        "code": code,
        "timedOut": timed_out,
        "overflow": overflow,
    })

send({"ready": True})
for raw in sys.stdin:
    line = raw.strip()
    if not line:
        continue
    try:
        req = json.loads(line)
    except Exception:
        continue
    if req.get("action") == "cancel":
        rid = req.get("id")
        with lock:
            proc = procs.get(rid)
        if proc is not None:
            kill_proc(proc)
        continue
    threading.Thread(target=run, args=(req,), daemon=True).start()

with lock:
    remaining = list(procs.values())
for _p in remaining:
    kill_proc(_p)
`;

export interface WslSessionExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  overflow: boolean;
  aborted?: boolean;
  error?: string;
}

interface PendingRequest {
  resolve: (result: WslSessionExecResult) => void;
}

interface WslWorkerSession {
  key: string;
  child: ChildProcessWithoutNullStreams;
  pending: Map<string, PendingRequest>;
  buffer: string;
  nextId: number;
  closed: boolean;
  idleTimer?: NodeJS.Timeout;
}

const sessions = new Map<string, WslWorkerSession>();
const spawning = new Map<string, Promise<WslWorkerSession | null>>();

function writeLine(session: WslWorkerSession, payload: unknown): boolean {
  if (session.closed || session.child.stdin.destroyed) return false;
  try {
    session.child.stdin.write(JSON.stringify(payload) + "\n");
    return true;
  } catch {
    return false;
  }
}

type RefableStream = { ref?: () => void; unref?: () => void };

function refSession(session: WslWorkerSession): void {
  session.child.ref();
  (session.child.stdin as unknown as RefableStream)?.ref?.();
  (session.child.stdout as unknown as RefableStream)?.ref?.();
  (session.child.stderr as unknown as RefableStream)?.ref?.();
}

function unrefSession(session: WslWorkerSession): void {
  session.child.unref();
  (session.child.stdin as unknown as RefableStream)?.unref?.();
  (session.child.stdout as unknown as RefableStream)?.unref?.();
  (session.child.stderr as unknown as RefableStream)?.unref?.();
}

function scheduleIdleClose(session: WslWorkerSession): void {
  if (session.idleTimer) clearTimeout(session.idleTimer);
  if (session.pending.size > 0 || session.closed) return;
  unrefSession(session);
  session.idleTimer = setTimeout(() => closeSession(session), IDLE_CLOSE_MS);
  session.idleTimer.unref?.();
}

function closeSession(session: WslWorkerSession): void {
  if (session.closed) return;
  if (session.pending.size > 0) {
    scheduleIdleClose(session);
    return;
  }
  session.closed = true;
  if (session.idleTimer) clearTimeout(session.idleTimer);
  if (sessions.get(session.key) === session) sessions.delete(session.key);
  try {
    session.child.stdin.end();
  } catch {
    // ignore
  }
  const timer = setTimeout(() => {
    try {
      session.child.kill();
    } catch {
      // ignore
    }
  }, KILL_GRACE_MS);
  timer.unref?.();
  unrefSession(session);
  for (const [, pending] of session.pending) {
    pending.resolve({
      code: null,
      stdout: "",
      stderr: "",
      timedOut: false,
      overflow: false,
      error: "wsl session closed",
    });
  }
  session.pending.clear();
}

function failPendingSession(session: WslWorkerSession, message: string): void {
  if (session.closed) return;
  session.closed = true;
  if (session.idleTimer) clearTimeout(session.idleTimer);
  if (sessions.get(session.key) === session) sessions.delete(session.key);
  for (const [, pending] of session.pending) {
    pending.resolve({
      code: null,
      stdout: "",
      stderr: "",
      timedOut: false,
      overflow: false,
      error: message,
    });
  }
  session.pending.clear();
}

function spawnSession(distro: string, cwd: string): Promise<WslWorkerSession | null> {
  const key = `${distro}\0${cwd}`;
  const env = wslEnv({ ...process.env, HOME: cwd, PWD: cwd }, ["HOME", "PWD"]);
  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawn(
      "wsl.exe",
      ["-d", distro, "--cd", cwd, "--exec", "python3", "-u", "-c", WORKER_SCRIPT],
      {
        env,
        detached: false,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      },
    );
  } catch {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    let settled = false;
    let stderrTail = "";
    const session: WslWorkerSession = {
      key,
      child,
      pending: new Map(),
      buffer: "",
      nextId: 0,
      closed: false,
    };
    const finishSpawn = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      if (ok) {
        sessions.set(key, session);
        session.child.stdout.setEncoding("utf8");
        session.child.stderr.on("data", (chunk: string) => {
          stderrTail = (stderrTail + chunk).slice(-2000);
        });
        session.child.on("exit", (code, signal) => {
          const reason = `wsl worker exited (${code ?? signal ?? "unknown"})${stderrTail ? ": " + stderrTail.trim().slice(-200) : ""}`;
          failPendingSession(session, reason);
        });
        session.child.on("error", (error) => failPendingSession(session, error.message));
        resolve(session);
      } else {
        resolve(null);
      }
    };
    child.on("error", () => finishSpawn(false));
    child.on("exit", () => finishSpawn(false));
    child.stdin.on("error", () => finishSpawn(false));
    child.stderr.setEncoding("utf8");
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      session.buffer += chunk;
      let newline = session.buffer.indexOf("\n");
      while (newline >= 0) {
        const line = session.buffer.slice(0, newline).trim();
        session.buffer = session.buffer.slice(newline + 1);
        newline = session.buffer.indexOf("\n");
        if (!line) continue;
        let message: Record<string, unknown>;
        try {
          message = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (!settled) {
          if (message.ready === true) {
            finishSpawn(true);
          }
          continue;
        }
        const id = typeof message.id === "string" ? message.id : "";
        const pending = id ? session.pending.get(id) : undefined;
        if (!pending || !id) continue;
        session.pending.delete(id);
        if (message.error !== undefined) {
          pending.resolve({
            code: null,
            stdout: "",
            stderr: "",
            timedOut: false,
            overflow: false,
            error: String(message.error),
          });
        } else {
          pending.resolve({
            code: typeof message.code === "number" ? message.code : null,
            stdout: typeof message.stdout === "string" ? message.stdout : "",
            stderr: typeof message.stderr === "string" ? message.stderr : "",
            timedOut: message.timedOut === true,
            overflow: message.overflow === true,
          });
        }
        scheduleIdleClose(session);
      }
    });
  });
}

async function acquireSession(distro: string, cwd: string): Promise<WslWorkerSession | null> {
  const key = `${distro}\0${cwd}`;
  const existing = sessions.get(key);
  if (existing && !existing.closed) return existing;
  const inflight = spawning.get(key);
  if (inflight) return await inflight;
  const task = spawnSession(distro, cwd).finally(() => {
    if (spawning.get(key) === task) spawning.delete(key);
  });
  spawning.set(key, task);
  return await task;
}

export async function runWslSessionCommand(options: {
  distro: string;
  cwd: string;
  command: string;
  timeoutMs: number;
  signal: AbortSignal;
  env?: Record<string, string>;
}): Promise<WslSessionExecResult | null> {
  if (options.signal.aborted) {
    return {
      code: null,
      stdout: "",
      stderr: "",
      timedOut: false,
      overflow: false,
      aborted: true,
    };
  }
  const session = await acquireSession(options.distro, options.cwd);
  if (!session) return null;
  if (session.closed) {
    return await runWslSessionCommand(options);
  }
  if (session.idleTimer) clearTimeout(session.idleTimer);
  refSession(session);
  return await new Promise<WslSessionExecResult>((resolve) => {
    const id = `${process.pid}-${session.nextId++}`;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const settle = (result: WslSessionExecResult): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      options.signal.removeEventListener("abort", onAbort);
      session.pending.delete(id);
      scheduleIdleClose(session);
      resolve(result);
    };
    const sendCancel = (): void => {
      writeLine(session, { action: "cancel", id });
    };
    const onAbort = (): void => {
      sendCancel();
      settle({
        code: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        overflow: false,
        aborted: true,
      });
    };
    // 正常情况下 worker 按 timeoutMs 自己终止并返回；宿主侧多留一点余量兜底 worker 卡死。
    timer = setTimeout(() => {
      sendCancel();
      settle({
        code: null,
        stdout: "",
        stderr: "",
        timedOut: true,
        overflow: false,
      });
    }, options.timeoutMs + 4_000);
    timer.unref?.();
    options.signal.addEventListener("abort", onAbort, { once: true });
    session.pending.set(id, { resolve: settle });
    const written = writeLine(session, {
      id,
      command: options.command,
      cwd: options.cwd,
      env: options.env ?? {},
      timeoutMs: options.timeoutMs,
    });
    if (!written) {
      settle({
        code: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        overflow: false,
        error: "failed to write to wsl worker",
      });
    }
  });
}

/** 关闭所有常驻 WSL 执行器（宿主关闭 / 测试清理用） */
export function disposeWslSessions(): void {
  for (const session of [...sessions.values()]) closeSession(session);
}

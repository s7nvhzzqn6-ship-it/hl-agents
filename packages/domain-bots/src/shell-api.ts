import { randomUUID } from "node:crypto";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import {
  getRemoteConnections,
  resolveWindowsBash,
  runtimeWorkspace,
  wslDistro,
  wslEnv,
  wslUncToLinux,
  type RemoteShellStream,
} from "@hl/harness";
import type { ShellServerMessage, ShellSessionView, WorkspaceEnvironment } from "@hl/contracts";
import type { BotSettings } from "./settings.ts";
import type { RemoteRegistry } from "./remote-registry.ts";
import { HttpError } from "@hl/contracts";

/**
 * 交互式终端会话门面。
 * 每个 Bot 同时至多一个会话（与 code-agent 接管一致），按环境分派到三种后端：
 *   - windows：Git Bash（找不到则 PowerShell），node-pty 真 PTY；不可用时降级 spawn+pipe
 *   - wsl：wsl.exe -d <distro> --cd <linuxCwd> -- bash -i，node-pty 真 PTY
 *   - remote：ssh2 conn.shell()（真 PTY，支持 vim / Ctrl-C / resize）
 *
 * 输出扇出给该会话的 WebSocket 订阅者（ShellServerMessage）；每个会话缓存最近
 * 一段输出，新连接/重连时由 opened 消息补发回放。输入走 WS 的 data 消息。
 *
 * 刻意不复用 code-agent 的 workspace 独占锁：终端与后台任务可以并行（VS Code 行为）。
 */

/** 单个会话回放上限（字符数）；超出后丢弃最早部分 */
const REPLAY_LIMIT = 256 * 1024;
/** 终端默认尺寸（前端连接后通过 resize 覆盖） */
const DEFAULT_COLS = 100;
const DEFAULT_ROWS = 26;
/** 降级到 pipe 时给非 TTY 的 bash 一个可读提示符 */
const PS1 = "\\[\\u@\\h \\W\\]\\$ ";

type Sink = {
  onData: (data: string) => void;
  onExit: (code: number | null, signal: string | null) => void;
};

/** node-pty 的运行时接口（动态 import，避免 web 端无原生模块时启动失败） */
type PtyModule = typeof import("node-pty");
type IPty = import("node-pty").IPty;

interface ShellSession {
  readonly id: string;
  readonly botId: string;
  readonly view: ShellSessionView;
  /** 重连回放缓冲 */
  replay: string;
  alive: boolean;
  /** 输出订阅者（每个 WS 连接一个） */
  subscribers: Set<(message: ShellServerMessage) => void>;
  /** 统一写接口：本地写 PTY/stdin，远端写 ssh stream */
  write(data: string): void;
  /** 同步窗口尺寸 */
  resize(cols: number, rows: number): void;
  /** 结束会话（幂等） */
  kill(): void;
}

interface Ctx {
  ensureState(botId: string): Promise<{ profile: BotSettings }>;
  remoteRegistry(): RemoteRegistry;
}

const sessions = new Map<string, ShellSession>();
/** 每个 bot 的会话创建/重建串行锁，避免并发 attach/restart 造出多个 PTY 进程 */
const sessionLocks = new Map<string, Promise<unknown>>();

/** 同一 bot 的会话变更串行执行；前一个失败也不阻断后一个 */
function withSessionLock<T>(botId: string, task: () => Promise<T>): Promise<T> {
  const prev = sessionLocks.get(botId) ?? Promise.resolve();
  const run = prev.then(task, task);
  const settled = run.then(
    () => undefined,
    () => undefined,
  );
  sessionLocks.set(botId, settled);
  void settled.then(() => {
    if (sessionLocks.get(botId) === settled) sessionLocks.delete(botId);
  });
  return run;
}

/** 动态加载 node-pty；加载失败返回 null，由调用方降级 */
async function loadPty(): Promise<PtyModule | null> {
  try {
    return await import("node-pty");
  } catch {
    return null;
  }
}

/** 清理进程环境变量里的密钥，避免终端 history / 输出里泄露 */
function safeEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, PS1, TERM: "xterm-256color", COLORTERM: "truecolor" };
  for (const key of Object.keys(env)) {
    if (/(API_KEY|TOKEN|SECRET|PASSWORD|SSH_AUTH_SOCK)/i.test(key)) delete env[key];
  }
  Object.assign(env, extra);
  return env;
}

function appendReplay(session: ShellSession, data: string): void {
  session.replay += data;
  if (session.replay.length > REPLAY_LIMIT) {
    session.replay = session.replay.slice(session.replay.length - REPLAY_LIMIT);
  }
}

function emit(session: ShellSession, message: ShellServerMessage): void {
  for (const subscriber of [...session.subscribers]) {
    try {
      subscriber(message);
    } catch {
      session.subscribers.delete(subscriber);
    }
  }
}

function makeSession(botId: string, view: ShellSessionView): ShellSession {
  const session: ShellSession = {
    id: view.id,
    botId,
    view,
    replay: "",
    alive: true,
    subscribers: new Set(),
    write: () => undefined,
    resize: () => undefined,
    kill: () => {
      session.alive = false;
    },
  };
  return session;
}

function installSink(session: ShellSession, botId: string, attach: (sink: Sink) => void): void {
  const sink: Sink = {
    onData: (data) => {
      if (!data) return;
      appendReplay(session, data);
      emit(session, { type: "data", data });
    },
    onExit: (code, signal) => {
      if (!session.alive) return;
      session.alive = false;
      emit(session, { type: "exited", code, signal });
      if (sessions.get(botId)?.id === session.id) sessions.delete(botId);
    },
  };
  try {
    attach(sink);
  } catch (error) {
    session.alive = false;
    if (sessions.get(botId)?.id === session.id) sessions.delete(botId);
    throw error;
  }
}

/** 把 node-pty 实例接到会话；返回是否成功 */
function attachPty(
  session: ShellSession,
  botId: string,
  term: IPty,
  shellLabel: string,
): void {
  session.view.shell = shellLabel;
  installSink(session, botId, (sink) => {
    term.onData((data) => sink.onData(data));
    term.onExit(({ exitCode, signal }) => sink.onExit(exitCode, signal ? String(signal) : null));
  });
  session.write = (data: string) => term.write(data);
  session.resize = (cols: number, rows: number) => term.resize(cols, rows);
  const originalKill = session.kill;
  session.kill = () => {
    if (!session.alive) return;
    originalKill();
    try {
      term.kill();
    } catch {
      // ignore
    }
  };
}

async function spawnWindowsShell(
  session: ShellSession,
  botId: string,
  ctx: Ctx,
  cwd: string,
  cols: number,
  rows: number,
): Promise<void> {
  const gitBash = resolveWindowsBash();
  const useBash = Boolean(gitBash);
  const shell = gitBash ?? "powershell.exe";
  const args = useBash ? [] : ["-NoLogo", "-NoProfile"];
  const pty = await loadPty();
  if (pty) {
    const term = pty.spawn(shell, args, {
      name: "xterm-256color",
      cols,
      rows,
      cwd,
      env: safeEnv(),
      ...(process.platform === "win32" ? { useConpty: true, useConptyDll: true } : {}),
    });
    attachPty(session, botId, term, shell);
    return;
  }
  // 降级：无原生模块时退回 spawn + pipe（无 TTY，vim/htop 不可用）
  const child: ChildProcessWithoutNullStreams = spawn(shell, [...args, "-i"], {
    cwd,
    env: safeEnv(),
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  session.view.shell = shell + " (pipe)";
  installSink(session, botId, (sink) => {
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => sink.onData(chunk));
    child.stderr.on("data", (chunk: string) => sink.onData(chunk));
    child.on("error", (error) => sink.onData("\r\n[终端错误] " + error.message + "\r\n"));
    child.on("close", (code, signal) => sink.onExit(code, signal ? String(signal) : null));
  });
  session.write = (data: string) => child.stdin.write(data);
  const originalKill = session.kill;
  session.kill = () => {
    if (!session.alive) return;
    originalKill();
    try {
      child.kill("SIGTERM");
    } catch {
      // ignore
    }
  };
}

async function spawnWslShell(
  session: ShellSession,
  botId: string,
  ctx: Ctx,
  workspace: string,
  cols: number,
  rows: number,
): Promise<void> {
  const distro = wslDistro();
  const linuxCwd = workspace.startsWith("/") ? workspace : wslUncToLinux(workspace) ?? "";
  if (!linuxCwd.startsWith("/")) {
    throw new HttpError(
      422,
      "INVALID_WORKSPACE",
      "WSL 工作目录必须是 Linux 绝对路径或 \\\\wsl$\\ UNC 路径：" + workspace,
    );
  }
  const env = wslEnv(safeEnv(), ["PS1", "TERM", "COLORTERM"]);
  const pty = await loadPty();
  if (pty) {
    const term = pty.spawn(
      "wsl.exe",
      ["-d", distro, "--cd", linuxCwd, "--", "bash", "-i"],
      {
        name: "xterm-256color",
        cols,
        rows,
        env,
        ...(process.platform === "win32" ? { useConpty: true, useConptyDll: true } : {}),
      },
    );
    attachPty(session, botId, term, "wsl.exe -d " + distro + " bash");
    return;
  }
  const child = spawn(
    "wsl.exe",
    ["-d", distro, "--cd", linuxCwd, "--", "bash", "--noprofile", "--norc", "-i"],
    {
      env,
      detached: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  session.view.shell = "wsl.exe -d " + distro + " bash (pipe)";
  installSink(session, botId, (sink) => {
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => sink.onData(chunk));
    child.stderr.on("data", (chunk: string) => sink.onData(chunk));
    child.on("error", (error) => sink.onData("\r\n[终端错误] " + error.message + "\r\n"));
    child.on("close", (code, signal) => sink.onExit(code, signal ? String(signal) : null));
  });
  session.write = (data: string) => child.stdin.write(data);
  const originalKill = session.kill;
  session.kill = () => {
    if (!session.alive) return;
    originalKill();
    try {
      child.kill("SIGTERM");
    } catch {
      // ignore
    }
  };
}

async function openRemoteShell(
  session: ShellSession,
  botId: string,
  ctx: Ctx,
  profile: BotSettings,
  cols: number,
  rows: number,
  connectionName?: string,
): Promise<void> {
  const remote = await ctx.remoteRegistry().resolve(profile.workspaceConnectionId);
  if (!remote) {
    throw new HttpError(422, "CONNECTION_REQUIRED", "远端终端需要先在设置里选择一个远端连接");
  }
  let stream: RemoteShellStream;
  try {
    stream = await getRemoteConnections().openShell(remote, {
      cols,
      rows,
      term: "xterm-256color",
      cwd: profile.workspace || undefined,
    });
  } catch (error) {
    throw new HttpError(500, "REMOTE_SHELL_FAILED", error instanceof Error ? error.message : String(error));
  }
  session.view.shell = "ssh";
  session.view.connectionName = connectionName;
  installSink(session, botId, (sink) => {
    stream.on("data", (chunk: Buffer) => sink.onData(chunk.toString("utf8")));
    stream.stderr?.on("data", (chunk: Buffer) => sink.onData(chunk.toString("utf8")));
    stream.on("error", (error: Error) => sink.onData("\r\n[终端错误] " + error.message + "\r\n"));
    stream.on("close", () => sink.onExit(0, null));
  });
  session.write = (data: string) => {
    stream.write(data);
  };
  session.resize = (c: number, r: number) => {
    try {
      stream.setWindow(r, c, 0, 0);
    } catch {
      // 部分服务端不支持窗口变更，忽略
    }
  };
  const originalKill = session.kill;
  session.kill = () => {
    if (!session.alive) return;
    originalKill();
    try {
      stream.signal("TERM");
    } catch {
      // ignore
    }
    try {
      stream.close();
    } catch {
      // ignore
    }
  };
}

async function createSession(
  ctx: Ctx,
  botId: string,
  cols: number,
  rows: number,
): Promise<ShellSession> {
  const { profile } = await ctx.ensureState(botId);
  const env = profile.workspaceEnv ?? "windows";
  const view: ShellSessionView = {
    id: randomUUID(),
    botId,
    env,
    cwd: displayCwd(profile.workspace, env),
    shell: "",
    alive: true,
  };
  const session = makeSession(botId, view);
  const connection = thisConnection(ctx, profile);
  if (env === "remote") {
    await openRemoteShell(session, botId, ctx, profile, cols, rows, connection?.name);
  } else if (env === "wsl") {
    await spawnWslShell(session, botId, ctx, profile.workspace, cols, rows);
  } else {
    await spawnWindowsShell(session, botId, ctx, runtimeWorkspace(profile.workspace, "windows"), cols, rows);
  }
  sessions.set(botId, session);
  return session;
}

/** 取连接名仅用于展示，不暴露凭证 */
function thisConnection(ctx: Ctx, profile: BotSettings): { name: string } | undefined {
  return ctx.remoteRegistry().list().find((item) => item.id === profile.workspaceConnectionId);
}

export const shellApi = {
  /**
   * 打开（或复用）会话并注册一个订阅者；返回会话视图与回放。
   * 供 WS upgrade 处理调用：先注册订阅者，再返回回放，避免这之间的输出丢失。
   * 会话创建走串行锁，避免同一 bot 并发 attach 造出多个 PTY。
   */
  attachShell(
    this: Ctx,
    botId: string,
    cols: number,
    rows: number,
    subscriber: (message: ShellServerMessage) => void,
  ): Promise<ShellSessionView> {
    return withSessionLock(botId, async () => {
      let session = sessions.get(botId);
      if (!session?.alive) session = await createSession(this, botId, cols, rows);
      else if (cols && rows) session.resize(cols, rows);
      session.subscribers.add(subscriber);
      return { ...session.view };
    });
  },

  /**
   * 重建会话：把当前所有订阅者迁移到新会话，并给每个订阅者发 opened。
   * 用串行锁与 attach 互斥，避免并发重建泄漏 PTY；旧进程 kill 时 alive=false，
   * 其 onExit 不会广播 exited，因此其他订阅者不会看到误报的"进程退出"。
   */
  restartShell(
    this: Ctx,
    botId: string,
    cols: number,
    rows: number,
  ): Promise<void> {
    return withSessionLock(botId, async () => {
      const old = sessions.get(botId);
      const subscribers = old ? [...old.subscribers] : [];
      if (old) {
        old.kill();
        sessions.delete(botId);
      }
      const fresh = await createSession(this, botId, cols, rows);
      for (const subscriber of subscribers) fresh.subscribers.add(subscriber);
      const view = { ...fresh.view };
      const replay = fresh.replay;
      for (const subscriber of subscribers) {
        try {
          subscriber({ type: "opened", session: view, replay });
        } catch {
          fresh.subscribers.delete(subscriber);
        }
      }
    });
  },

  /** 取消订阅（WS 断开时调用）；不销毁会话 */
  detachShell(this: Ctx, botId: string, subscriber: (message: ShellServerMessage) => void): void {
    sessions.get(botId)?.subscribers.delete(subscriber);
  },

  /** 写入输入（WS data 消息） */
  writeShell(this: Ctx, botId: string, data: string): void {
    const session = sessions.get(botId);
    if (!session?.alive) throw new HttpError(409, "SHELL_CLOSED", "该 Bot 的终端会话已关闭");
    if (data.length > 64 * 1024) throw new HttpError(413, "INPUT_TOO_LARGE", "单次终端输入过大");
    session.write(data);
  },

  /** 窗口尺寸变化 */
  resizeShell(this: Ctx, botId: string, cols: number, rows: number): void {
    const session = sessions.get(botId);
    if (!session?.alive) return;
    const safeCols = Math.min(400, Math.max(20, Math.trunc(cols) || DEFAULT_COLS));
    const safeRows = Math.min(200, Math.max(5, Math.trunc(rows) || DEFAULT_ROWS));
    session.resize(safeCols, safeRows);
  },

  /** 结束会话（清理用） */
  closeShell(this: Ctx, botId: string): void {
    const session = sessions.get(botId);
    if (session) {
      session.kill();
      sessions.delete(botId);
    }
  },

  /** 取回放（重连补发用；一般由 attachShell 的返回值替代） */
  shellReplay(this: Ctx, botId: string): string {
    return sessions.get(botId)?.replay ?? "";
  },
};

export type ShellApi = {
  [K in keyof typeof shellApi]: (...args: Parameters<(typeof shellApi)[K]>) => ReturnType<(typeof shellApi)[K]>;
};

/** 仅用于面板标题：把 wsl UNC 转回 Linux 路径展示，其余原样 */
function displayCwd(workspace: string, env: WorkspaceEnvironment): string {
  if (env === "wsl") return wslUncToLinux(workspace) ?? workspace;
  return workspace;
}

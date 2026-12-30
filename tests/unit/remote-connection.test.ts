import { test } from "vitest";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
  NPM_BIN_PROBE,
  REMOTE_PATH_PREFIX,
  RemoteConnectionManager,
  shellQuote,
  type RemoteClientFactory,
  type ResolvedRemoteConnection,
} from "@hl/harness";

/** 只需断言握手参数，不必依赖 ssh2 的完整 ConnectLike 类型 */
interface ConnectLike {
  host?: string;
  port?: number;
  username?: string;
  password?: string;
  keepaliveInterval?: number;
  keepaliveCountMax?: number;
  [key: string]: unknown;
}

/** 模拟 ssh2 的 ClientChannel：data / stderr / close 事件都 genuine EventEmitter */
class FakeStream extends EventEmitter {
  stderr = new EventEmitter();
  writes: string[] = [];
  exited = false;
  private readonly stdoutText: string;
  private readonly stderrText: string;
  private readonly code: number;
  constructor(stdoutText: string, stderrText: string, code: number) {
    super();
    this.stdoutText = stdoutText;
    this.stderrText = stderrText;
    this.code = code;
  }
  write(data: string): boolean {
    this.writes.push(data);
    return true;
  }
  close(): void {
    if (this.exited) return;
    this.exited = true;
    if (this.stderrText) this.stderr.emit("data", Buffer.from(this.stderrText));
    this.emit("data", Buffer.from(this.stdoutText));
    this.emit("close", this.code);
  }
}

type ExecHandler = (command: string) => { stdout?: string; stderr?: string; code?: number };

/** 模拟 ssh2.Client：真实地发 ready/error/close，记录每次 exec 的脚本 */
class FakeClient extends EventEmitter {
  readonly execs: string[] = [];
  readonly connects: ConnectLike[] = [];
  ended = false;
  private readonly onExec: ExecHandler;
  constructor(onExec: ExecHandler = () => ({})) {
    super();
    this.onExec = onExec;
  }
  connect(config: ConnectLike): void {
    this.connects.push(config);
    queueMicrotask(() => this.emit("ready"));
  }
  exec(command: string, cb: (error: Error | undefined, stream: FakeStream) => void): void {
    this.execs.push(command);
    const outcome = this.onExec(command);
    const stream = new FakeStream(outcome.stdout ?? "", outcome.stderr ?? "", outcome.code ?? 0);
    queueMicrotask(() => cb(undefined, stream));
    queueMicrotask(() => stream.close());
  }
  sftp(cb: (error: Error | undefined, channel: unknown) => void): void {
    queueMicrotask(() => cb(undefined, {}));
  }
  end(): void {
    // 真实 ssh2 的 end() 幂等且只发一次 close；fake 也照此，避免 dropConnection 递归
    if (this.ended) return;
    this.ended = true;
    queueMicrotask(() => this.emit("close"));
  }
  drop(): void {
    this.emit("error", new Error("connection lost"));
  }
}

function config(overrides: Partial<ResolvedRemoteConnection> = {}): ResolvedRemoteConnection {
  return {
    id: "r1",
    host: "example.com",
    port: 22,
    user: "u",
    auth: "agent",
    ...overrides,
  };
}

/** 建一个管理器，返回它和每次新建的 fake client 记录 */
function managerWith(handler: ExecHandler) {
  const clients: FakeClient[] = [];
  const manager = new RemoteConnectionManager({
    clientFactory: (() => {
      const client = new FakeClient(handler);
      clients.push(client);
      return client;
    }) as unknown as RemoteClientFactory,
  });
  return { manager, clients };
}

test("remote manager: 登录 shell 探测 npm bin 一次并缓存，后续命令只做轻量 PATH 导出", async () => {
  const { manager, clients } = managerWith((command) => {
    if (command === NPM_BIN_PROBE) return { stdout: "/home/u/.nvm/versions/node/v20/bin/npm\n" };
    if (command === 'printf "%s" "$HOME"') return { stdout: "/home/u\n" };
    return { stdout: "ok" };
  });
  try {
    const cfg = config();
    await manager.exec(cfg, "echo one");
    await manager.exec(cfg, "echo two");
    await manager.exec(cfg, "echo three");

    // 只连了一次，探测命令只发一次
    assert.equal(clients.length, 1);
    assert.equal(clients[0]!.connects.length, 1);
    assert.equal(clients[0]!.execs.filter((c) => c === NPM_BIN_PROBE).length, 1);
    assert.equal(clients[0]!.execs.filter((c) => c === 'printf "%s" "$HOME"').length, 0);
    assert.equal(clients[0]!.execs.filter((c) => c.includes("find ")).length, 0);

    // 三条业务命令都带缓存 bin 的 PATH 导出，且没有全盘 find
    const business = clients[0]!.execs.filter((c) => c.includes("echo "));
    assert.equal(business.length, 3);
    const expected = `export PATH=${shellQuote("/home/u/.nvm/versions/node/v20/bin")}:$PATH;\n`;
    for (const script of business) {
      assert.ok(script.startsWith(expected), script);
      assert.ok(!script.includes("find "), script);
    }
  } finally {
    manager.close();
  }
});

test("remote manager: npm 探测失败时退回通用 PATH_PREFIX，且不再重试探测", async () => {
  const { manager, clients } = managerWith((command) => {
    if (command === NPM_BIN_PROBE) return { stdout: "", code: 1 };
    return { stdout: "ok" };
  });
  try {
    const cfg = config({ home: "/home/u" }); // 带 home 避免 home 探测干扰计数
    await manager.exec(cfg, "npm install");
    await manager.exec(cfg, "npm view");
    assert.equal(clients[0]!.execs.filter((c) => c === NPM_BIN_PROBE).length, 1);
    const business = clients[0]!.execs.filter((c) => c.includes("npm install") || c.includes("npm view"));
    assert.equal(business.length, 2);
    for (const script of business) {
      assert.ok(script.startsWith(REMOTE_PATH_PREFIX), script);
    }
  } finally {
    manager.close();
  }
});

test("remote manager: 断线后下次 exec 自动重建连接，并重新探测 PATH", async () => {
  const { manager, clients } = managerWith((command) => {
    if (command === NPM_BIN_PROBE) return { stdout: "/usr/local/bin/npm\n" };
    return { stdout: "ok" };
  });
  try {
    const cfg = config();
    await manager.exec(cfg, "echo before");
    assert.equal(clients.length, 1);

    // 模拟 keepalive 超时断线：error 事件触发 dropConnection
    clients[0]!.drop();
    await Promise.resolve();

    const result = await manager.exec(cfg, "echo after");
    assert.equal(result.code, 0);
    assert.equal(clients.length, 2, "断线后应建立新连接");
    assert.equal(clients[0]!.ended, true);
    // 新连接有自己的探测缓存
    assert.equal(clients[1]!.execs.filter((c) => c === NPM_BIN_PROBE).length, 1);
  } finally {
    manager.close();
  }
});

test("remote manager: 凭证指纹变化自动替换旧连接", async () => {
  const { manager, clients } = managerWith((command) => {
    if (command === NPM_BIN_PROBE) return { stdout: "/usr/local/bin/npm\n" };
    return { stdout: "ok" };
  });
  try {
    await manager.exec(config({ auth: "password", password: "old" }), "echo a");
    await manager.exec(config({ auth: "password", password: "new" }), "echo b");
    assert.equal(clients.length, 2, "密码变化应重建连接");
    assert.equal(clients[0]!.ended, true);
    assert.deepEqual(clients[0]!.connects[0]!.password, "old");
    assert.deepEqual(clients[1]!.connects[0]!.password, "new");
  } finally {
    manager.close();
  }
});

test("remote manager: keepalive 参数写进 connect 配置", async () => {
  const { manager, clients } = managerWith(() => ({ stdout: "ok" }));
  try {
    await manager.exec(config(), "echo a");
    const connect = clients[0]!.connects[0]!;
    assert.equal(connect.keepaliveInterval, 15_000);
    assert.equal(connect.keepaliveCountMax, 6);
  } finally {
    manager.close();
  }
});

test("remote manager: 命令超时返回 timedOut 并写出中断信号", async () => {
  const clients: FakeClient[] = [];
  const manager = new RemoteConnectionManager({
    // 探测命令正常 close（带 home 也跳过 home 探测），只有业务命令卡死
    clientFactory: (() => {
      const client = new FakeClient(() => ({ stdout: "/usr/local/bin/npm\n" }));
      const originalExec = client.exec.bind(client);
      client.exec = (command, cb) => {
        if (!command.includes("sleep 999")) {
          originalExec(command, cb);
          return;
        }
        const stream = new EventEmitter() as EventEmitter & {
          stderr: EventEmitter;
          write: (d: string) => boolean;
          close: () => void;
        };
        stream.stderr = new EventEmitter();
        stream.write = () => true;
        stream.close = () => undefined;
        cb(undefined, stream as never);
      };
      clients.push(client);
      return client;
    }) as unknown as RemoteClientFactory,
  });
  // exec 的超时定时器是 unref 的；Node 22 下若事件循环无其它句柄会提前结束并取消本用例。
  // 用一个 ref 定时器保活，等到 exec 的超时逻辑真正跑完。
  const keepAlive = setInterval(() => undefined, 500);
  try {
    const result = await manager.exec(config({ home: "/home/u" }), "sleep 999", {
      timeoutMs: 30,
    });
    assert.equal(result.timedOut, true);
    assert.equal(result.code, null);
  } finally {
    clearInterval(keepAlive);
    manager.close();
  }
});

test("remote manager: 活跃 execStream 期间空闲回收不掐断，关闭后正常回收", async () => {
  const clients: FakeClient[] = [];
  const manager = new RemoteConnectionManager({
    idleMs: 20, // 极短空闲阈值，让回收器在测试窗口内触发
    clientFactory: (() => {
      const client = new FakeClient((cmd) =>
        cmd === NPM_BIN_PROBE ? { stdout: "/usr/local/bin/npm\n" } : { stdout: "" },
      );
      // execStream 用不自动 close 的流模拟 ACP 长会话
      const originalExec = client.exec.bind(client);
      client.exec = (command, cb) => {
        if (command.includes("pi --mode rpc")) {
          const stream = new EventEmitter() as EventEmitter & {
            stderr: EventEmitter;
            write: (d: string) => boolean;
            close: () => void;
          };
          stream.stderr = new EventEmitter();
          stream.write = () => true;
          stream.close = () => stream.emit("close");
          cb(undefined, stream as never);
          return;
        }
        originalExec(command, cb);
      };
      clients.push(client);
      return client;
    }) as unknown as RemoteClientFactory,
  });
  try {
    const cfg = config({ home: "/home/u" });
    const stream = await manager.execStream(cfg, "pi --mode rpc");
    // 等超过空闲阈值，让回收器至少跑一轮
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(clients[0]!.ended, false, "活跃流期间连接不应被回收");

    // 关闭流后再次等待，连接应被回收
    stream.close();
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(clients[0]!.ended, true, "流关闭且空闲后连接应被回收");
  } finally {
    manager.close();
  }
});

test("remote manager: home 探测并发只发一次，多人共享同一结果", async () => {
  const { manager, clients } = managerWith((command) => {
    if (command === 'printf "%s" "$HOME"') return { stdout: "/home/shared\n" };
    return { stdout: "ok" };
  });
  try {
    const cfg = config();
    const results = await Promise.all([manager.home(cfg), manager.home(cfg), manager.home(cfg)]);
    assert.deepEqual(results, ["/home/shared", "/home/shared", "/home/shared"]);
    assert.equal(clients[0]!.execs.filter((c) => c.includes("printf")).length, 1);
  } finally {
    manager.close();
  }
});

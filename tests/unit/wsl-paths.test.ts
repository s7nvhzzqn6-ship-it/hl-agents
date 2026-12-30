import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  expandRemoteHome,
  isWslUncPath,
  resolveWorkspacePath,
  runtimeWorkspace,
  shellQuote,
  wslEnv,
  wslKeepAlive,
  wslLinuxToUnc,
  wslUncToLinux,
} from "@hl/harness";
import {
  agentRuntimeEnv,
  agentSpawnSpec,
  agentsHome,
  binaryPath,
  quoteForShell,
  toLinuxPath,
} from "@hl/code-agents";
import { adapterFor } from "@hl/code-agents";

test("wsl paths: Linux 绝对路径转 UNC 并可还原", () => {
  const unc = wslLinuxToUnc("/home/you/project", "Ubuntu");
  assert.equal(unc, "\\\\wsl$\\Ubuntu\\home\\you\\project");
  assert.equal(wslUncToLinux(unc), "/home/you/project");
});

test("wsl paths: 识别 wsl$ 与 wsl.localhost$ 两种 UNC 前缀", () => {
  assert.equal(isWslUncPath("\\\\wsl$\\Ubuntu\\home\\you"), true);
  assert.equal(isWslUncPath("\\\\wsl.localhost\\Ubuntu\\home\\you"), true);
  assert.equal(isWslUncPath("D:\\code"), false);
  assert.equal(wslUncToLinux("\\\\wsl.localhost\\Ubuntu\\mnt\\d\\code"), "/mnt/d/code");
});

test("wsl paths: 拒绝非 Linux 绝对路径", () => {
  assert.throws(() => wslLinuxToUnc("relative/path", "Ubuntu"), /Linux 绝对路径/);
  assert.throws(() => wslLinuxToUnc("D:\\code", "Ubuntu"), /Linux 绝对路径/);
});

test("wsl paths: runtimeWorkspace 只在 wsl 环境转换且保持幂等", () => {
  assert.equal(runtimeWorkspace("D:\\code", "windows"), "D:\\code");
  assert.equal(
    runtimeWorkspace("/home/you/project", "wsl", "Ubuntu"),
    "\\\\wsl$\\Ubuntu\\home\\you\\project",
  );
  const unc = "\\\\wsl$\\Ubuntu\\home\\you\\project";
  assert.equal(runtimeWorkspace(unc, "wsl", "Ubuntu"), unc);
});

test("code agents: WSL 环境用 Linux 路径且不带 .cmd 后缀", () => {
  const adapter = adapterFor("pi");
  assert.ok(adapter);
  const windows = agentRuntimeEnv("windows");
  const wsl = agentRuntimeEnv("wsl", "Ubuntu");
  const windowsPath = binaryPath(adapter!, windows);
  const wslPath = binaryPath(adapter!, wsl);
  // 只有 Windows 宿主才需要 .cmd 垫片
  if (process.platform === "win32") assert.match(windowsPath, /\.cmd$/);
  else assert.equal(windowsPath.endsWith(".cmd"), false);
  assert.equal(wslPath.endsWith(".cmd"), false);
  assert.equal(wslPath.startsWith("/"), true);
  assert.equal(wslPath.includes("\\"), false);
  const linuxWindowsPath = toLinuxPath(windowsPath);
  if (process.platform === "win32") {
    assert.match(linuxWindowsPath, /^\/mnt\/[a-z]\//);
  }
});

test("code agents: toLinuxPath 把 UNC 和盘符路径转成 Linux 路径", () => {
  assert.equal(
    toLinuxPath("\\\\wsl$\\Ubuntu\\home\\you\\.hl\\code-agents"),
    "/home/you/.hl/code-agents",
  );
  assert.equal(
    toLinuxPath("C:\\Users\\haoqi\\.hl\\web\\code-agents\\launch\\pi-bot.sh"),
    "/mnt/c/Users/haoqi/.hl/web/code-agents/launch/pi-bot.sh",
  );
  assert.equal(toLinuxPath("/home/you/project"), "/home/you/project");
});

test("wsl env: 只声明的键进 WSLENV，且保留已有声明", () => {
  const env = wslEnv({ WSLENV: "EXISTING", FOO: "bar" }, ["FOO", "PI_ACP_PI_COMMAND"]);
  const declared = env.WSLENV?.split(":") ?? [];
  assert.deepEqual(declared, ["EXISTING", "FOO", "PI_ACP_PI_COMMAND"]);
  // 原值不被改写（WSL 只在带 /p 后缀时才做路径转换）
  assert.equal(env.FOO, "bar");
});

test("wsl env: 未声明的键不进 WSLENV，避免把整个 process.env 带进发行版", () => {
  const env = wslEnv({ PATH: "/usr/bin", HOME: "/root" }, []);
  assert.equal(env.WSLENV, "");
});

test("wsl env: 重复声明不会产生重复项", () => {
  const env = wslEnv({ WSLENV: "FOO" }, ["FOO", "FOO"]);
  assert.equal(env.WSLENV, "FOO");
});

test("code agents: WSL 启动参数统一转换路径并包一层 wsl.exe", () => {
  const spec = agentSpawnSpec({
    exe: "C:\\Users\\Some User\\.hl\\code-agents\\pi",
    args: ["--mode", "rpc"],
    cwd: "C:\\Users\\Some User\\project",
    runtime: agentRuntimeEnv("wsl", "Ubuntu"),
  });
  assert.equal(spec.command, "wsl.exe");
  assert.deepEqual(spec.args, [
    "-d",
    "Ubuntu",
    "--cd",
    "/mnt/c/Users/Some User/project",
    "--exec",
    "/mnt/c/Users/Some User/.hl/code-agents/pi",
    "--mode",
    "rpc",
  ]);
  assert.equal(spec.options.windowsHide, true);
});

test("code agents: Windows shell 下含路径的命令自动加引号", () => {
  const spaced = "C:\\Users\\Some User\\.hl\\code-agents\\node_modules\\.bin\\pi-acp.cmd";
  const quoted = quoteForShell(spaced);
  if (process.platform === "win32") {
    assert.equal(quoted, `"${spaced}"`);
    // 已带引号或不含路径的命令原样返回
    assert.equal(quoteForShell(quoted), quoted);
    assert.equal(quoteForShell("npm"), "npm");
  } else {
    assert.equal(quoted, spaced);
  }
});

test("remote home: agentsHome 优先复用探测到的真实 home，避免 $HOME 字面量", () => {
  const remote = {
    id: "r1",
    host: "example.com",
    port: 22,
    user: "u",
    auth: "agent" as const,
    home: "/home/alice",
  };
  const runtime = agentRuntimeEnv("remote", "", remote);
  assert.equal(agentsHome(runtime), "/home/alice/.hl/code-agents");
  const adapter = adapterFor("pi");
  assert.ok(adapter);
  assert.equal(binaryPath(adapter!, runtime), "/home/alice/.hl/code-agents/node_modules/.bin/pi-acp");
  assert.equal(agentsHome(runtime).includes("$HOME"), false);

  // 探测失败时保留 $HOME 占位，交给连接管理器执行前展开
  const withoutHome = agentRuntimeEnv("remote", "", { ...remote, home: undefined });
  assert.equal(agentsHome(withoutHome), "$HOME/.hl/code-agents");
});

test("remote home: expandRemoteHome 覆盖 $HOME 与 ${HOME} 且 home 为空时保持原样", () => {
  assert.equal(expandRemoteHome("$HOME/.hl/code-agents", "/home/alice"), "/home/alice/.hl/code-agents");
  assert.equal(expandRemoteHome("${HOME}/.claude/skills", "/home/bob"), "/home/bob/.claude/skills");
  assert.equal(
    expandRemoteHome("cd '$HOME/a' && echo $HOME/b", "/home/alice"),
    "cd '/home/alice/a' && echo /home/alice/b",
  );
  assert.equal(expandRemoteHome("$HOME/a", ""), "$HOME/a");
  assert.equal(expandRemoteHome("/opt/app", "/home/alice"), "/opt/app");
});

test("remote shell: shellQuote 始终用 POSIX 单引号，不随宿主平台变化", () => {
  assert.equal(shellQuote("$HOME/a b"), "'$HOME/a b'");
  assert.equal(shellQuote("it's"), "'it'\\''s'");
});

test("paths: WSL 风格 /mnt/<盘符> 绝对路径可访问宿主 extraRoots（如 Bot 记忆/知识库目录）", async (t) => {
  if (process.platform !== "win32") {
    t.skip("仅 Windows 宿主验证盘符映射");
    return;
  }
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-path-ws-"));
  const extraRoot = await mkdtemp(path.join(os.tmpdir(), "hl-path-extra-"));
  try {
    const driveLetter = path.parse(extraRoot).root.replace(/[\\/:]/g, "").toLowerCase();
    const linuxInput =
      `/mnt/${driveLetter}/` +
      extraRoot.slice(path.parse(extraRoot).root.length).replace(/\\/g, "/") +
      "/MEMORY.md";
    const resolved = await resolveWorkspacePath(workspace, linuxInput, {
      extraRoots: [extraRoot],
      forWrite: true,
    });
    assert.equal(resolved.absolute, path.join(extraRoot, "MEMORY.md"));
    assert.equal(resolved.relative, "MEMORY.md");
  } finally {
    await rm(workspace, { recursive: true, force: true });
    await rm(extraRoot, { recursive: true, force: true });
  }
});

test("paths: WSL 工作区 UNC 下的 Linux 绝对路径仍落在工作区内", async (t) => {
  if (process.platform !== "win32") {
    t.skip("仅 Windows 宿主验证 WSL UNC 映射");
    return;
  }
  const uncWorkspace = "\\\\wsl$\\Ubuntu\\tmp\\hl-path-ws-test";
  const missingFs = {
    kind: "local" as const,
    path: path.win32,
    lstat: async () => {
      const error = Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" });
      throw error;
    },
    realpath: async (value: string) => value,
    isDirectory: async () => false,
  };
  const resolved = await resolveWorkspacePath(uncWorkspace, "/tmp/hl-path-ws-test/sub/a.txt", {
    fs: missingFs as never,
  });
  assert.equal(resolved.relative, "sub/a.txt");
});

test("wsl keepalive: HL_WSL_KEEPALIVE=0 时不启动保活进程", () => {
  const previous = process.env.HL_WSL_KEEPALIVE;
  process.env.HL_WSL_KEEPALIVE = "0";
  try {
    assert.doesNotThrow(() => wslKeepAlive("Ubuntu"));
  } finally {
    if (previous === undefined) delete process.env.HL_WSL_KEEPALIVE;
    else process.env.HL_WSL_KEEPALIVE = previous;
  }
});

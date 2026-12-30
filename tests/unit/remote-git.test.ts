import { test } from "vitest";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  RemoteConnectionManager,
  setRemoteConnections,
  type ExecResult,
  type ResolvedRemoteConnection,
} from "@hl/harness";
import { agentRuntimeEnv, collectChanges, gitDiff, gitStatus, snapshotRepo } from "@hl/code-agents";

const exec = promisify(execFile);

async function makeRepo(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-remote-git-"));
  await exec("git", ["init", "-q"], { cwd: dir });
  await writeFile(path.join(dir, "README.md"), "# remote\n", "utf8");
  await exec("git", ["add", "-A"], { cwd: dir });
  await exec("git", ["-c", "user.email=a@b", "-c", "user.name=t", "commit", "-qm", "init"], {
    cwd: dir,
  });
  return dir;
}

/**
 * 用本地 git 模拟远端 exec：runAgentCommand 会把命令按 POSIX 单引号拆词，
 * 这里把 'git' 之后的参数交给本地 git、-C 的目录替换为测试仓库；cat/stat 同理。
 * 这样 gitStatus / gitDiff 的远端路径能在无 SSH 服务器的环境下被真实验证。
 */
function fakeManager(repo: string): RemoteConnectionManager {
  const quoted = (command: string): string[] =>
    [...command.matchAll(/'([^']*)'/g)].map((m) => m[1]!);
  const manager = {
    async exec(_config: ResolvedRemoteConnection, command: string): Promise<ExecResult> {
      const parts = quoted(command);
      if (parts.includes("cat")) {
        const target = parts[parts.indexOf("cat") + 1] ?? "";
        try {
          return {
            code: 0,
            stdout: fsSync.readFileSync(path.join(repo, path.basename(target)), "utf8"),
            stderr: "",
            timedOut: false,
          };
        } catch (error) {
          return { code: 1, stdout: "", stderr: String(error), timedOut: false };
        }
      }
      if (command.includes("stat -c") || command.includes("stat -f")) {
        // fingerprint 用 `sh -c "if stat -c ... '<abs path>' ..."`，从命令里取出目标绝对路径
        const match = command.match(new RegExp(repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "/[^'\"\\s]+"));
        const target = match?.[0] ?? "";
        try {
          const info = fsSync.statSync(target);
          return {
            code: 0,
            stdout: `${info.size}:${info.mtimeMs}`,
            stderr: "",
            timedOut: false,
          };
        } catch (error) {
          return { code: 1, stdout: "", stderr: String(error), timedOut: false };
        }
      }
      const gitAt = parts.indexOf("git");
      if (gitAt < 0) return { code: 0, stdout: "", stderr: "", timedOut: false };
      const args = parts.slice(gitAt + 1);
      if (args[0] === "-C" && args.length >= 2) args[1] = repo;
      try {
        return {
          code: 0,
          stdout: execFileSync("git", args, { encoding: "utf8" }),
          stderr: "",
          timedOut: false,
        };
      } catch (error: unknown) {
        const failure = error as { stdout?: string; stderr?: string };
        return {
          code: 1,
          stdout: failure.stdout ?? "",
          stderr: failure.stderr ?? String(error),
          timedOut: false,
        };
      }
    },
    async home() {
      return repo;
    },
  };
  return manager as unknown as RemoteConnectionManager;
}

function remoteRuntime(repo: string) {
  return agentRuntimeEnv("remote", "", {
    id: "r1",
    host: "example.com",
    port: 22,
    user: "u",
    auth: "agent" as const,
    home: repo,
  });
}

test("remote git: gitStatus 经远端 exec 拿到分支与未跟踪改动", async () => {
  const repo = await makeRepo();
  setRemoteConnections(fakeManager(repo));
  try {
    await writeFile(path.join(repo, "new.txt"), "hello\n", "utf8");
    const result = await gitStatus(repo, remoteRuntime(repo));
    assert.ok(result);
    assert.equal(result.branch.length > 0, true);
    assert.equal(result.changes.some((c) => c.path === "new.txt"), true);
  } finally {
    setRemoteConnections(undefined);
    await rm(repo, { recursive: true, force: true });
  }
});

test("remote git: gitDiff 对未跟踪文件经远端读取生成 patch", async () => {
  const repo = await makeRepo();
  setRemoteConnections(fakeManager(repo));
  try {
    await writeFile(path.join(repo, "new.txt"), "line1\nline2\n", "utf8");
    const diff = await gitDiff(repo, "new.txt", remoteRuntime(repo));
    assert.ok(diff);
    assert.match(diff.patch, /new file/);
    assert.match(diff.patch, /\+line1/);
    assert.match(diff.patch, /\+line2/);
    assert.equal(diff.original, "");
    assert.equal(diff.modified, "line1\nline2\n");
  } finally {
    setRemoteConnections(undefined);
    await rm(repo, { recursive: true, force: true });
  }
});

test("remote git: snapshotRepo/collectChanges 用远端指纹识别改动", async () => {
  const repo = await makeRepo();
  setRemoteConnections(fakeManager(repo));
  try {
    const runtime = remoteRuntime(repo);
    const before = await snapshotRepo(repo, runtime);
    assert.ok(before);

    // 改动已跟踪文件（不 sleeps，验证毫秒级指纹能识别同秒内的变化）
    await writeFile(path.join(repo, "README.md"), "# remote changed\n", "utf8");
    const changes = await collectChanges(repo, before, runtime);
    assert.ok(changes);
    assert.equal(changes.files.includes("README.md"), true);
  } finally {
    setRemoteConnections(undefined);
    await rm(repo, { recursive: true, force: true });
  }
});

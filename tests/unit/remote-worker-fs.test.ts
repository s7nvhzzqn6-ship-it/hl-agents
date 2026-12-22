import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { REMOTE_AGENT_WORKER_CODE } from "../../packages/host/src/remote-agent-worker-bundle.ts";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

test("remote worker fs：mkdir/rm 缺少可选字段时不报 options 类型错误", { skip: process.platform === "win32" ? "远端 worker 要求 POSIX 工作区路径，Windows 本地跳过（Linux 远端已实测）" : false }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-worker-fs-"));
  const workspace = path.join(dir, "ws");
  await mkdir(workspace, { recursive: true });
  const port = await freePort();
  const credential = "worker-test-secret";
  await writeFile(
    path.join(dir, "config.json"),
    JSON.stringify({ instanceId: "test:bot", credential, port, bind: "127.0.0.1", workspace }),
  );
  await writeFile(path.join(dir, "agent-worker.mjs"), REMOTE_AGENT_WORKER_CODE);
  const child: ChildProcess = spawn(process.execPath, [path.join(dir, "agent-worker.mjs")], {
    cwd: dir,
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    const base = `http://127.0.0.1:${port}`;
    let healthy = false;
    for (let i = 0; i < 50; i += 1) {
      try {
        const res = await fetch(base + "/health", { signal: AbortSignal.timeout(500) });
        if (res.ok) { healthy = true; break; }
      } catch { /* retry */ }
      await sleep(100);
    }
    assert.equal(healthy, true, "worker 未就绪");
    const fsCall = async (body: Record<string, unknown>) => {
      const res = await fetch(base + "/fs", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer " + credential },
        body: JSON.stringify(body),
      });
      return { status: res.status, body: await res.json() as { ok: boolean; error?: { message?: string } } };
    };

    // 该调用形态来自 write/edit 工具里的 fs.mkdir(dir, { recursive: true }) 与清理临时文件 fs.rm(temp, { force: true })
    const mkdirRes = await fsCall({ op: "mkdir", path: path.join(workspace, "sub") });
    assert.equal(mkdirRes.status, 200, JSON.stringify(mkdirRes.body));
    assert.equal(mkdirRes.body.ok, true, JSON.stringify(mkdirRes.body));

    const writeRes = await fsCall({ op: "writeFile", path: path.join(workspace, "sub", "a.txt"), data: Buffer.from("hello").toString("base64") });
    assert.equal(writeRes.body.ok, true, JSON.stringify(writeRes.body));

    const rmFile = await fsCall({ op: "rm", path: path.join(workspace, "sub", "a.txt"), force: true });
    assert.equal(rmFile.status, 200, JSON.stringify(rmFile.body));
    assert.equal(rmFile.body.ok, true, JSON.stringify(rmFile.body));

    const rmDir = await fsCall({ op: "rm", path: path.join(workspace, "sub"), force: true, recursive: true });
    assert.equal(rmDir.body.ok, true, JSON.stringify(rmDir.body));
  } finally {
    child.kill();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

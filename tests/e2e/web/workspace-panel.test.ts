import { test, describe } from "vitest";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  WorkspaceGitDiffView,
  WorkspaceGitStatusView,
  WorkspaceInfoView,
  WorkspaceSearchResultView,
  WorkspaceTreeView,
} from "@hl/contracts";
import { FakeProvider } from "../../fixtures/fake-provider.ts";
import { createTestHost, type TestHost } from "../../fixtures/test-host.ts";
import { BOT } from "../../fixtures/web-harness.ts";

describe("workspace panel api", () => {
  test("tree lists one directory on demand and skips noisy entries", async (testContext) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "hl-ws-tree-"));
    const workspace = path.join(root, "workspace");
    const dataDir = path.join(root, "data");
    await mkdir(path.join(workspace, "docs"), { recursive: true });
    await mkdir(path.join(workspace, "node_modules"), { recursive: true });
    await mkdir(path.join(workspace, "release"), { recursive: true });
    await writeFile(path.join(workspace, "README.md"), "# readme\n");
    await writeFile(path.join(workspace, "docs", "guide.md"), "# guide\n");
    await writeFile(path.join(workspace, "node_modules", "ignored.js"), "module.exports = {};\n");
    await writeFile(path.join(workspace, "release", "huge.dll"), "binary");
    await writeFile(path.join(workspace, "app.exe"), "binary");

    let host: TestHost | null = null;
    try {
      host = await createTestHost({
        testContext,
        workspace,
        dataDir,
        provider: new FakeProvider([]),
        cleanupWorkspace: true,
      });
      const server = host.server;
      const headers = { Cookie: host.cookie };

      // 工作区概要返回真实目录名
      const infoRes = await fetch(server.url + BOT + "/workspace/info", { headers });
      assert.equal(infoRes.status, 200);
      const info = (await infoRes.json()) as WorkspaceInfoView;
      assert.equal(info.available, true);
      assert.equal(info.root, path.basename(workspace));

      const rootRes = await fetch(server.url + BOT + "/workspace/tree", { headers });
      assert.equal(rootRes.status, 200);
      const rootTree = (await rootRes.json()) as WorkspaceTreeView;
      assert.equal(rootTree.root, path.basename(workspace));
      assert.equal(rootTree.path, "");
      const names = rootTree.entries.map((entry) => entry.name);
      assert.ok(names.includes("README.md"), "应包含 README.md");
      assert.ok(names.includes("docs"), "应包含 docs 目录");
      assert.ok(!names.includes("node_modules"), "应跳过 node_modules");
      assert.ok(!names.includes("release"), "应跳过 release 构建目录");
      assert.ok(!names.includes("app.exe"), "应跳过二进制文件");
      const docs = rootTree.entries.find((entry) => entry.name === "docs");
      assert.equal(docs?.kind, "dir");

      // 点开 docs 才加载下一层
      const docsRes = await fetch(
        server.url + BOT + "/workspace/tree?path=" + encodeURIComponent("docs"),
        { headers },
      );
      assert.equal(docsRes.status, 200);
      const docsTree = (await docsRes.json()) as WorkspaceTreeView;
      assert.equal(docsTree.path, "docs");
      assert.ok(
        docsTree.entries.some((entry) => entry.path === "docs/guide.md"),
        "docs 目录应包含 guide.md",
      );

      // 搜索跨目录
      const searchRes = await fetch(
        server.url + BOT + "/workspace/search?q=" + encodeURIComponent("guide"),
        { headers },
      );
      assert.equal(searchRes.status, 200);
      const search = (await searchRes.json()) as WorkspaceSearchResultView;
      assert.ok(search.results.some((entry) => entry.path === "docs/guide.md"));
      assert.equal(search.truncated, false);

      // 空查询直接返回空结果，不扫描工作区
      const emptyRes = await fetch(server.url + BOT + "/workspace/search?q=", { headers });
      assert.equal(emptyRes.status, 200);
      const empty = (await emptyRes.json()) as WorkspaceSearchResultView;
      assert.deepEqual(empty.results, []);
      assert.equal(empty.truncated, false);

      // 越界路径被拒绝，不泄露工作区外文件
      const escapeRes = await fetch(
        server.url + BOT + "/workspace/tree?path=" + encodeURIComponent("../"),
        { headers },
      );
      assert.equal(escapeRes.status, 403);

      // 指向文件的 path 不是目录
      const fileAsDirRes = await fetch(
        server.url + BOT + "/workspace/tree?path=" + encodeURIComponent("README.md"),
        { headers },
      );
      assert.equal(fileAsDirRes.status, 404);
    } finally {
      await host?.dispose().catch(() => undefined);
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  });

  test("git status and diff reflect real working-tree changes", async (testContext) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "hl-ws-git-"));
    const workspace = path.join(root, "workspace");
    const dataDir = path.join(root, "data");
    await mkdir(workspace, { recursive: true });
    await writeFile(path.join(workspace, "README.md"), "# title\n\noriginal\n");
    execFileSync("git", ["init", "-q"], { cwd: workspace });
    execFileSync("git", ["add", "."], { cwd: workspace });
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"], {
      cwd: workspace,
    });
    await writeFile(path.join(workspace, "README.md"), "# title\n\noriginal\nchanged\n");
    await writeFile(path.join(workspace, "new.txt"), "brand new\n");

    let host: TestHost | null = null;
    try {
      host = await createTestHost({
        testContext,
        workspace,
        dataDir,
        provider: new FakeProvider([]),
        cleanupWorkspace: true,
      });
      const server = host.server;
      const headers = { Cookie: host.cookie };

      const statusResponse = await fetch(server.url + BOT + "/workspace/git-status", { headers });
      assert.equal(statusResponse.status, 200);
      const status = (await statusResponse.json()) as WorkspaceGitStatusView;
      assert.equal(status.available, true);
      assert.ok(status.branch, "应返回分支名");
      const readme = status.changes.find((change) => change.path === "README.md");
      assert.ok(readme, "应包含被修改的 README.md");
      assert.equal(readme.mark, "M");
      assert.equal(readme.added, 1);
      assert.equal(readme.removed, 0);
      assert.ok(status.changes.some((change) => change.path === "new.txt"), "应包含未跟踪文件");

      const diffResponse = await fetch(
        server.url + BOT + "/workspace/git-diff?path=" + encodeURIComponent("README.md"),
        { headers },
      );
      assert.equal(diffResponse.status, 200);
      const diff = (await diffResponse.json()) as WorkspaceGitDiffView;
      assert.equal(diff.path, "README.md");
      assert.ok(diff.patch.includes("+changed"), "diff 应包含新增行");
      assert.equal(diff.truncated, false);
    } finally {
      await host?.dispose().catch(() => undefined);
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  });
});

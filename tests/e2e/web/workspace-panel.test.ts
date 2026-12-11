import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { RunningWebServer } from "@hl/host";
import type { WorkspaceGitDiffView, WorkspaceGitStatusView, WorkspaceTreeView } from "@hl/protocol";
import { FakeProvider } from "../../fixtures/fake-provider.ts";
import { authCookie, BOT, start } from "../../fixtures/web-harness.ts";

describe("workspace panel api", () => {
  test("tree lists real workspace files and skips noisy directories", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "hl-ws-tree-"));
    const workspace = path.join(root, "workspace");
    const dataDir = path.join(root, "data");
    await mkdir(path.join(workspace, "docs"), { recursive: true });
    await mkdir(path.join(workspace, "node_modules"), { recursive: true });
    await writeFile(path.join(workspace, "README.md"), "# readme\n");
    await writeFile(path.join(workspace, "docs", "guide.md"), "# guide\n");
    await writeFile(path.join(workspace, "node_modules", "ignored.js"), "module.exports = {};\n");

    let server: RunningWebServer | null = null;
    try {
      server = await start(workspace, dataDir, new FakeProvider([]));
      const cookie = await authCookie(server);
      const response = await fetch(server.url + BOT + "/workspace/tree", {
        headers: { Cookie: cookie },
      });
      assert.equal(response.status, 200);
      const tree = (await response.json()) as WorkspaceTreeView;
      assert.equal(tree.root, path.basename(workspace));
      const paths = tree.files.map((file) => file.path);
      assert.ok(paths.includes("README.md"), "应包含 README.md");
      assert.ok(paths.includes("docs/guide.md"), "应包含 docs/guide.md");
      assert.ok(!paths.some((entry) => entry.startsWith("node_modules/")), "应跳过 node_modules");
      assert.ok(!tree.truncated);
    } finally {
      await server?.close();
    }
  });

  test("git status and diff reflect real working-tree changes", async () => {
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

    let server: RunningWebServer | null = null;
    try {
      server = await start(workspace, dataDir, new FakeProvider([]));
      const cookie = await authCookie(server);
      const headers = { Cookie: cookie };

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
      await server?.close();
    }
  });
});

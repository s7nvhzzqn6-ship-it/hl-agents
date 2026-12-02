import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startWebServer } from "@hl/host";
import type { RunningWebServer } from "@hl/host";
import { FakeProvider } from "../fixtures/fake-provider.ts";

const KB = "/api/bots/main/knowledge";

async function call(
  server: RunningWebServer,
  cookie: string,
  route: string,
  method = "GET",
  body?: unknown,
): Promise<{ status: number; json: any }> {
  const response = await fetch(server.url + route, {
    method,
    headers: { Cookie: cookie, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, json: text ? JSON.parse(text) : null };
}

test("knowledge api: 文档与目录的增删改移、提交 diff 和密钥拦截", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-kb-api-"));
  const workspace = path.join(dir, "workspace");
  await mkdir(workspace, { recursive: true });
  const dataDir = path.join(dir, "data");
  let server: RunningWebServer | null = null;
  try {
    server = await startWebServer({
      config: {
        apiKey: "fake",
        baseUrl: "http://fake",
        model: "fake",
        workspace,
        maxSteps: 4,
        maxToolCalls: 4,
        maxContextChars: 200_000,
        configPath: null,
      },
      provider: new FakeProvider([]),
      allowBash: false,
      dataDir,
      botsDir: path.join(dir, "bots"),
      skillsDir: path.join(dir, "skills"),
      port: 0,
    });
    const bootstrap = await fetch(server.bootstrapUrl, { redirect: "manual" });
    const cookie = bootstrap.headers.get("set-cookie")?.split(";")[0] ?? "";
    assert.ok(cookie);

    const empty = await call(server, cookie, KB);
    assert.equal(empty.status, 200);
    assert.equal(empty.json.summary.total, 0);

    const created = await call(server, cookie, KB + "/docs", "POST", {
      title: "Deploy checklist",
      type: "project",
      tags: ["deploy"],
      body: "step one",
      status: "active",
    });
    assert.equal(created.status, 201);
    const docId = created.json.id as string;
    assert.equal(docId, "projects/deploy-checklist");

    const folder = await call(server, cookie, KB + "/folders", "POST", { id: "projects/ops" });
    assert.equal(folder.status, 201);
    assert.equal(folder.json.folder.id, "projects/ops");

    const moved = await call(
      server,
      cookie,
      KB + "/docs/" + encodeURIComponent(docId) + "/folder",
      "PATCH",
      { folder: "projects/ops" },
    );
    assert.equal(moved.status, 200);
    assert.equal(moved.json.doc.id, "projects/ops/deploy-checklist");

    const renamed = await call(
      server,
      cookie,
      KB + "/docs/" + encodeURIComponent("projects/ops/deploy-checklist") + "/rename",
      "PATCH",
      { title: "Release checklist" },
    );
    assert.equal(renamed.status, 200);
    const renamedId = renamed.json.doc.id as string;
    assert.equal(renamedId, "projects/ops/release-checklist");
    assert.equal(renamed.json.doc.title, "Release checklist");

    const movedFolder = await call(
      server,
      cookie,
      KB + "/folders/" + encodeURIComponent("projects/ops"),
      "PATCH",
      { parent: "projects", name: "ops2" },
    );
    assert.equal(movedFolder.status, 200);
    assert.equal(movedFolder.json.folder.id, "projects/ops2");
    assert.equal(movedFolder.json.folder.docCount, 1);
    const finalId = "projects/ops2/release-checklist";

    const updated = await call(server, cookie, KB + "/docs/" + encodeURIComponent(finalId), "PATCH", {
      tags: ["release", "ops"],
      body: "step one\nstep two",
      status: "draft",
    });
    assert.equal(updated.status, 200);
    assert.deepEqual(updated.json.tags, ["release", "ops"]);
    assert.equal(updated.json.status, "draft");
    assert.match(updated.json.body, /step two/);

    const view = await call(server, cookie, KB);
    assert.equal(view.status, 200);
    assert.ok(view.json.docs.some((doc: { id: string }) => doc.id === finalId));
    assert.ok(view.json.folders.some((item: { id: string }) => item.id === "projects/ops2"));

    const archived = await call(server, cookie, KB + "/docs/" + encodeURIComponent(finalId), "DELETE");
    assert.equal(archived.status, 200);
    assert.equal(archived.json.archived, true);
    const afterArchive = await call(server, cookie, KB + "/search", "POST", { query: "checklist" });
    assert.equal(afterArchive.status, 200);
    assert.equal(afterArchive.json.results.length, 0);

    // 归档会把文档移到 _archive/<原目录>/；恢复后回到该类型的根目录
    const restored = await call(
      server,
      cookie,
      KB + "/docs/" + encodeURIComponent("_archive/ops2/release-checklist") + "/restore",
      "POST",
    );
    assert.equal(restored.status, 200);
    assert.equal(restored.json.restored, true);
    const afterRestore = await call(server, cookie, KB + "/search", "POST", { query: "checklist" });
    assert.equal(afterRestore.json.results.length, 1);

    const commits = await call(server, cookie, KB + "/commits");
    assert.equal(commits.status, 200);
    assert.ok(commits.json.commits.length >= 1);
    const hash = commits.json.commits[0].hash as string;
    const diff = await call(server, cookie, KB + "/diff/" + hash);
    assert.equal(diff.status, 200);
    assert.equal(diff.json.hash, hash);
    assert.match(diff.json.diff, /knowledge|Release checklist|skills|\.md/);

    const secret = await call(server, cookie, KB + "/docs", "POST", {
      title: "Bad doc",
      type: "concept",
      body: "密码：hunter2",
    });
    assert.equal(secret.status, 422);
    assert.equal(secret.json.error.code, "SECRET_DETECTED");

    const restoredView = await call(server, cookie, KB);
    const restoredDoc = (restoredView.json.docs as Array<{ id: string; title: string; status: string }>).find(
      (doc) => doc.title === "Release checklist" && doc.status !== "archived",
    );
    assert.ok(restoredDoc, "恢复后应能重新读到文档");
    const hard = await call(
      server,
      cookie,
      KB + "/docs/" + encodeURIComponent(restoredDoc.id) + "?hard=1",
      "DELETE",
    );
    assert.equal(hard.status, 200);
    assert.equal(hard.json.deleted, true);
    assert.equal(
      (await call(server, cookie, KB + "/docs/" + encodeURIComponent(restoredDoc.id))).status,
      404,
    );

    const emptyFolder = await call(server, cookie, KB + "/folders", "POST", { id: "projects/tmp" });
    assert.equal(emptyFolder.status, 201);
    const removedFolder = await call(
      server,
      cookie,
      KB + "/folders/" + encodeURIComponent("projects/tmp"),
      "DELETE",
    );
    assert.equal(removedFolder.status, 200);
    assert.equal(removedFolder.json.deleted, true);

    const badFolder = await call(server, cookie, KB + "/folders", "POST", { id: "unknown/root" });
    assert.equal(badFolder.status, 400);
    assert.equal(badFolder.json.error.code, "INVALID_FOLDER");

    const nested = await call(server, cookie, KB + "/folders", "POST", { id: "projects/ops3" });
    assert.equal(nested.status, 201);
    const intoSelf = await call(
      server,
      cookie,
      KB + "/folders/" + encodeURIComponent("projects/ops3"),
      "PATCH",
      { parent: "projects/ops3/sub" },
    );
    assert.equal(intoSelf.status, 400);
    assert.equal(intoSelf.json.error.code, "INVALID_FOLDER");
  } finally {
    await server?.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

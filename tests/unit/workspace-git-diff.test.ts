import { test } from "vitest";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { gitDiff, MAX_DIFF_SIDE_BYTES } from "../../packages/code-agents/src/git.ts";

const exec = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<void> {
  await exec("git", ["-c", "user.email=a@b", "-c", "user.name=t", ...args], { cwd });
}

async function makeRepo(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-workspace-diff-"));
  await git(dir, ["init", "-q"]);
  await writeFile(path.join(dir, "README.md"), "# base\n", "utf8");
  await git(dir, ["add", "-A"]);
  await git(dir, ["commit", "-qm", "init"]);
  return dir;
}

test("gitDiff tracked modified returns HEAD original and working modified", async () => {
  const repo = await makeRepo();
  try {
    await writeFile(path.join(repo, "tracked.txt"), "old line\n", "utf8");
    await git(repo, ["add", "tracked.txt"]);
    await git(repo, ["commit", "-qm", "add tracked"]);
    await writeFile(path.join(repo, "tracked.txt"), "new line\n", "utf8");
    const diff = await gitDiff(repo, "tracked.txt");
    assert.ok(diff);
    assert.equal(diff.original, "old line\n");
    assert.equal(diff.modified, "new line\n");
    assert.equal(diff.truncated, false);
    assert.equal(diff.binary, undefined);
    assert.match(diff.patch, /-old line/);
    assert.match(diff.patch, /\+new line/);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("gitDiff untracked new file returns empty original and file modified", async () => {
  const repo = await makeRepo();
  try {
    await writeFile(path.join(repo, "new.txt"), "line1\nline2\n", "utf8");
    const diff = await gitDiff(repo, "new.txt");
    assert.ok(diff);
    assert.equal(diff.original, "");
    assert.equal(diff.modified, "line1\nline2\n");
    assert.equal(diff.truncated, false);
    assert.match(diff.patch, /new file/);
    assert.match(diff.patch, /\+line1/);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("gitDiff tracked deleted file returns HEAD original and empty modified", async () => {
  const repo = await makeRepo();
  try {
    await writeFile(path.join(repo, "gone.txt"), "bye\n", "utf8");
    await git(repo, ["add", "gone.txt"]);
    await git(repo, ["commit", "-qm", "add gone"]);
    await rm(path.join(repo, "gone.txt"));
    const diff = await gitDiff(repo, "gone.txt");
    assert.ok(diff);
    assert.equal(diff.original, "bye\n");
    assert.equal(diff.modified, "");
    assert.match(diff.patch, /-bye/);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("gitDiff binary file sets binary and omits original/modified but keeps patch", async () => {
  const repo = await makeRepo();
  try {
    const binary = Buffer.from([0, 1, 2, 3, 0, 255, 254]);
    await writeFile(path.join(repo, "data.bin"), binary);
    await git(repo, ["add", "data.bin"]);
    await git(repo, ["commit", "-qm", "add binary"]);
    await writeFile(path.join(repo, "data.bin"), Buffer.from([0, 9, 8, 7, 0, 255]));
    const diff = await gitDiff(repo, "data.bin");
    assert.ok(diff);
    assert.equal(diff.binary, true);
    assert.equal("original" in diff, false);
    assert.equal("modified" in diff, false);
    assert.equal(diff.patch.length > 0, true);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("gitDiff oversized tracked side omits original/modified but keeps patch", async () => {
  const repo = await makeRepo();
  try {
    const filler = "a".repeat(MAX_DIFF_SIDE_BYTES + 1024);
    await writeFile(path.join(repo, "big.txt"), `old\n${filler}`, "utf8");
    await git(repo, ["add", "big.txt"]);
    await git(repo, ["commit", "-qm", "add big"]);
    await writeFile(path.join(repo, "big.txt"), `new\n${filler}`, "utf8");
    const diff = await gitDiff(repo, "big.txt");
    assert.ok(diff);
    assert.equal("original" in diff, false);
    assert.equal("modified" in diff, false);
    assert.equal(diff.binary, undefined);
    assert.equal(diff.truncated, true);
    assert.match(diff.patch, /^diff --git a\/big\.txt b\/big\.txt/);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("gitDiff oversized untracked file omits original/modified but keeps patch", async () => {
  const repo = await makeRepo();
  try {
    const content = "b".repeat(MAX_DIFF_SIDE_BYTES + 1024);
    await writeFile(path.join(repo, "big-new.txt"), content, "utf8");
    const diff = await gitDiff(repo, "big-new.txt");
    assert.ok(diff);
    assert.equal("original" in diff, false);
    assert.equal("modified" in diff, false);
    assert.equal(diff.truncated, true);
    assert.match(diff.patch, /^diff --git a\/big-new\.txt b\/big-new\.txt/);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("gitDiff non-git directory returns null fallback", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-workspace-nogit-"));
  try {
    await writeFile(path.join(dir, "file.txt"), "hello\n", "utf8");
    const diff = await gitDiff(dir, "file.txt");
    assert.equal(diff, null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

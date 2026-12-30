import { test } from "vitest";
import assert from "node:assert/strict";
import { diffWorkspaceChanges, type WorkspaceChangeEntry } from "@hl/host";

function entry(path: string, mark: WorkspaceChangeEntry["mark"], added = 0, removed = 0): WorkspaceChangeEntry {
  return { path, mark, added, removed };
}

test("workspace diff detects added, modified and deleted files", () => {
  const before = [entry("src/a.ts", "M", 2, 1), entry("src/old.ts", "M", 1, 1)];
  const after = [
    entry("src/a.ts", "M", 5, 2),
    entry("src/new.ts", "?", 10, 0),
    entry("src/b.ts", "A", 3, 0),
  ];
  const changes = diffWorkspaceChanges(before, after);
  assert.ok(changes);
  assert.equal(changes.files.length, 4);
  assert.deepEqual(
    changes.files.map((file) => [file.path, file.status]),
    [
      ["src/a.ts", "modified"],
      ["src/b.ts", "added"],
      ["src/new.ts", "added"],
      ["src/old.ts", "deleted"],
    ],
  );
  assert.equal(changes.added, 3 + 10 + 3);
  assert.equal(changes.removed, 1 + 1);
});

test("workspace diff ignores untouched pre-existing changes", () => {
  const before = [entry("src/pre.ts", "M", 4, 2)];
  const after = [entry("src/pre.ts", "M", 4, 2)];
  assert.deepEqual(diffWorkspaceChanges(before, after), { files: [], added: 0, removed: 0 });
});

test("workspace diff returns undefined outside git repositories", () => {
  assert.equal(diffWorkspaceChanges(null, []), undefined);
  assert.equal(diffWorkspaceChanges([], null), undefined);
});

test("workspace diff truncates long file lists but keeps totals", () => {
  const after = Array.from({ length: 70 }, (_, index) => entry(`f${index}.ts`, "?", 1, 0));
  const changes = diffWorkspaceChanges([], after);
  assert.ok(changes);
  assert.equal(changes.files.length, 60);
  assert.equal(changes.truncated, true);
  assert.equal(changes.added, 70);
});

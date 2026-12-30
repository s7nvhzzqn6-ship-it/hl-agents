import { test } from "vitest";
import assert from "node:assert/strict";
import { RetrievalCache, StablePromptCache } from "@hl/host";

test("stable prompt cache: rebuilds only when key changes", () => {
  const cache = new StablePromptCache();
  let builds = 0;
  const build = () => {
    builds += 1;
    return "prompt-" + builds;
  };
  assert.equal(cache.get("a", build), "prompt-1");
  assert.equal(cache.get("a", build), "prompt-1");
  assert.equal(cache.get("b", build), "prompt-2");
  assert.equal(builds, 2);
});

test("retrieval cache: reuses within TTL and invalidates on version bump", async () => {
  const cache = new RetrievalCache();
  let loads = 0;
  const load = async () => {
    loads += 1;
    return ["hit-" + loads];
  };
  assert.deepEqual(await cache.get("history|main|q", 60_000, load), ["hit-1"]);
  assert.deepEqual(await cache.get("history|main|q", 60_000, load), ["hit-1"]);
  assert.equal(loads, 1);

  cache.invalidate();
  assert.deepEqual(await cache.get("history|main|q", 60_000, load), ["hit-2"]);
  assert.equal(loads, 2);
});

test("retrieval cache: expired entries are reloaded", async () => {
  const cache = new RetrievalCache();
  let loads = 0;
  const load = async () => ++loads;
  assert.equal(await cache.get("k", -1, load), 1);
  assert.equal(await cache.get("k", -1, load), 2);
});

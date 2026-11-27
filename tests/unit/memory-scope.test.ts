import test from "node:test";
import assert from "node:assert/strict";
import {
  filterEpisodesByScope,
  filterFactsByScope,
  keyInScope,
  type EpisodeRecord,
  type FactRecord,
} from "@hl/host";

function fact(key: string, body = "x"): FactRecord {
  const now = "2026-11-27T00:00:00.000Z";
  return {
    id: "fact-" + key,
    key,
    body,
    status: "active",
    volatility: "persistent",
    source: "user_explicit",
    evidenceIds: ["seed"],
    observedAt: now,
    createdAt: now,
    updatedAt: now,
  };
}

function episode(id: string, relatedKeys?: string[]): EpisodeRecord {
  return {
    id,
    topic: "topic",
    body: "body",
    occurredAt: "2026-11-27T00:00:00.000Z",
    evidenceIds: ["seed"],
    createdAt: "2026-11-27T00:00:00.000Z",
    ...(relatedKeys ? { relatedKeys } : {}),
  };
}

test("memory scope: key matching is exact or namespace-prefixed", () => {
  assert.equal(keyInScope("user.health", ["user.health"]), true);
  assert.equal(keyInScope("user.health.allergy", ["user.health"]), true);
  assert.equal(keyInScope("user.healthy.habit", ["user.health"]), false);
  assert.equal(keyInScope("user.calendar.meeting", ["user.health"]), false);
  assert.equal(keyInScope("user.health", []), false);
});

test("memory scope: facts are filtered by readKeys", () => {
  const facts = [
    fact("user.health.allergy"),
    fact("user.healthy.habit"),
    fact("user.calendar.meeting"),
  ];
  const scoped = filterFactsByScope(facts, {
    readKeys: ["user.health"],
    writeKeys: [],
    privateNotes: true,
  });
  assert.deepEqual(
    scoped.map((item) => item.key),
    ["user.health.allergy"],
  );
  assert.equal(filterFactsByScope(facts, undefined).length, 3);
});

test("memory scope: episodes without related keys are hidden from scoped reads", () => {
  const episodes = [
    episode("health", ["user.health.allergy"]),
    episode("calendar", ["user.calendar.meeting"]),
    episode("unscoped"),
  ];
  const scoped = filterEpisodesByScope(episodes, {
    readKeys: ["user.health"],
    writeKeys: ["user.health"],
    privateNotes: true,
  });
  assert.deepEqual(
    scoped.map((item) => item.id),
    ["health"],
  );
  assert.equal(filterEpisodesByScope(episodes, undefined).length, 3);
});

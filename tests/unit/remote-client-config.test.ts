import assert from "node:assert/strict";
import { test } from "vitest";
import {
  DEFAULT_REMOTE_ENTRY_URL,
  parseRemoteEntryUrl,
} from "../../apps/desktop/src/connection-mode.ts";

test("remote client: 用户入口地址只允许 HTTPS，或本机 loopback HTTP", () => {
  const https = parseRemoteEntryUrl("https://111.228.50.55:2026/");
  assert.deepEqual(https, { ok: true, url: "https://111.228.50.55:2026" });
  const local = parseRemoteEntryUrl("http://127.0.0.1:2078/");
  assert.deepEqual(local, { ok: true, url: "http://127.0.0.1:2078" });
  const basePath = parseRemoteEntryUrl("https://example.com/hl-gateway/");
  assert.deepEqual(basePath, { ok: true, url: "https://example.com/hl-gateway" });

  assert.equal(parseRemoteEntryUrl("").ok, false);
  assert.equal(parseRemoteEntryUrl("http://111.228.50.55:2026").ok, false);
  assert.equal(parseRemoteEntryUrl("ftp://example.com").ok, false);
  assert.equal(parseRemoteEntryUrl("not a url").ok, false);
  assert.match(DEFAULT_REMOTE_ENTRY_URL, /^https:\/\/.+:2026$/);
});

import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CredentialVault, hostAllowed, normalizeAllowedHosts } from "@hl/host";

test("vault allowlist: host matching is exact or wildcard-suffix", () => {
  assert.equal(hostAllowed("api.example.com", ["api.example.com"]), true);
  assert.equal(hostAllowed("api.example.com", ["*.example.com"]), true);
  assert.equal(hostAllowed("deep.api.example.com", ["*.example.com"]), true);
  assert.equal(hostAllowed("example.com", ["*.example.com"]), false);
  assert.equal(hostAllowed("notexample.com", ["*.example.com"]), false);
  assert.equal(hostAllowed("evil.com", ["api.example.com"]), false);
  // 空 allowlist 表示不限目标
  assert.equal(hostAllowed("anything.dev", []), true);
});

test("vault allowlist: normalization lowercases, dedupes and rejects junk", () => {
  assert.deepEqual(
    normalizeAllowedHosts(["API.Example.com", "api.example.com", "*.Internal.Example"]),
    ["api.example.com", "*.internal.example"],
  );
  assert.equal(normalizeAllowedHosts(undefined).length, 0);
  assert.throws(() => normalizeAllowedHosts(["not a host"]), /hostname/);
  assert.throws(() => normalizeAllowedHosts(["https://x.com"]), /hostname/);
  assert.throws(() => normalizeAllowedHosts("api.example.com"), /array/);
  assert.throws(
    () => normalizeAllowedHosts(new Array(21).fill("a.com")),
    /at most 20/,
  );
});

test("vault allowlist: put persists allowedHosts and views expose them", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-vault-allow-"));
  try {
    const vault = new CredentialVault(path.join(dir, "web"));
    const item = await vault.put({
      label: "医院 API",
      secret: "s3cr3t-token",
      allowedHosts: ["hospital.example", "*.hospital.example"],
    });
    assert.deepEqual(item.allowedHosts, ["hospital.example", "*.hospital.example"]);

    const reloaded = await new CredentialVault(path.join(dir, "web")).get(item.id);
    assert.deepEqual(reloaded?.allowedHosts, ["hospital.example", "*.hospital.example"]);

    const listed = await vault.list();
    assert.equal(listed.length, 1);
    assert.deepEqual(listed[0]!.allowedHosts, ["hospital.example", "*.hospital.example"]);

    await assert.rejects(
      () =>
        vault.put({
          label: "坏条目",
          secret: "x",
          allowedHosts: ["not a host"],
        }),
      /hostname/,
    );

    const plain = await vault.put({ label: "无限制", secret: "y" });
    assert.equal(plain.allowedHosts, undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

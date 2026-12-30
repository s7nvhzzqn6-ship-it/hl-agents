import { test } from "vitest";
import assert from "node:assert/strict";
import { createCipheriv, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CredentialVault } from "@hl/host";

async function tempVault(): Promise<{ dir: string; dataDir: string; vault: CredentialVault }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-vault-items-"));
  const dataDir = path.join(dir, "web");
  return { dir, dataDir, vault: new CredentialVault(dataDir) };
}

test("vault items: login entry masks secrets and reveals on demand", async () => {
  const { dir, vault } = await tempVault();
  try {
    const item = await vault.create({
      kind: "login",
      title: "GitHub 登录",
      fields: [
        { key: "username", label: "用户名", value: "octocat", secret: false },
        { key: "password", label: "密码", value: "s3cr3t-pass" },
      ],
      tags: ["Work", "work"],
    });
    assert.equal(item.kind, "login");
    assert.equal(item.label, "GitHub 登录");
    assert.deepEqual(item.tags, ["work"]);

    const username = item.fields.find((field) => field.key === "username");
    const password = item.fields.find((field) => field.key === "password");
    assert.equal(username?.value, "octocat");
    assert.equal(password?.value, undefined);
    assert.equal(password?.ref, "vault://" + item.id + "/password");

    const listed = await vault.list();
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.fields.find((field) => field.key === "password")?.value, undefined);

    const revealed = await vault.reveal(item.id, ["password"]);
    assert.deepEqual(revealed, { password: "s3cr3t-pass" });
    const all = await vault.reveal(item.id);
    assert.deepEqual(all, { username: "octocat", password: "s3cr3t-pass" });

    const audit = await readFile(path.join(dir, "web", "vault", "audit.jsonl"), "utf8");
    assert.match(audit, /"action":"create"/);
    assert.match(audit, /"action":"reveal"/);
    assert.match(audit, /"fields":\["password"\]/);
    assert.equal(audit.includes("s3cr3t-pass"), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("vault items: field refs resolve individually and fall back to the first secret", async () => {
  const { dir, vault } = await tempVault();
  try {
    const item = await vault.create({
      kind: "login",
      title: "示例站点",
      fields: [
        { key: "username", value: "alice", secret: false },
        { key: "password", value: "p@ss" },
        { key: "otp_seed", value: "JBSWY3DPEHPK3PXP" },
      ],
    });
    assert.equal(await vault.resolve(item.ref), "p@ss");
    assert.equal(await vault.resolve("vault://" + item.id + "/password"), "p@ss");
    assert.equal(await vault.resolve("vault://" + item.id + "/username"), "alice");
    assert.equal(await vault.resolve("vault://" + item.id + "/missing"), null);
    assert.equal(await vault.resolve("vault://cred-unknown/password"), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("vault items: update keeps untouched secrets and supports removing fields", async () => {
  const { dir, vault } = await tempVault();
  try {
    const item = await vault.create({
      kind: "login",
      title: "旧标题",
      fields: [
        { key: "username", value: "alice", secret: false },
        { key: "password", value: "p@ss" },
        { key: "token", value: "tok-1" },
      ],
    });
    const renamed = await vault.update(item.id, { title: "新标题" });
    assert.equal(renamed?.title, "新标题");
    assert.equal(await vault.resolve("vault://" + item.id + "/password"), "p@ss");

    const rotated = await vault.update(item.id, {
      fields: [{ key: "password", value: "n3w-pass" }],
      removeFields: ["token"],
    });
    assert.deepEqual(
      rotated?.fields.map((field) => field.key),
      ["username", "password"],
    );
    assert.equal(await vault.resolve("vault://" + item.id + "/password"), "n3w-pass");
    assert.equal(await vault.resolve("vault://" + item.id + "/token"), null);

    await assert.rejects(() => vault.update(item.id, { removeFields: ["username", "password"] }), /at least one field/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("vault items: v1 single-secret files stay readable", async () => {
  const { dir, dataDir, vault } = await tempVault();
  try {
    await mkdir(path.join(dataDir, "vault", "items"), { recursive: true });
    const seeded = await vault.put({ label: "seed", secret: "seed" });
    await vault.remove(seeded.id); // 生成 key 后清掉种子条目
    const key = await readFile(path.join(dataDir, "vault", "key"));
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    const ciphertext = Buffer.concat([cipher.update("legacy-secret", "utf8"), cipher.final()]);
    const legacy = {
      schemaVersion: 1,
      id: "cred-legacy",
      ref: "vault://cred-legacy",
      label: "旧条目",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      ciphertext: ciphertext.toString("base64"),
    };
    await writeFile(
      path.join(dataDir, "vault", "items", "cred-legacy.json"),
      JSON.stringify(legacy),
      { mode: 0o600 },
    );

    const items = await vault.list();
    assert.equal(items.length, 1);
    assert.equal(items[0]?.kind, "secret");
    assert.equal(items[0]?.title, "旧条目");
    assert.equal(await vault.resolve("vault://cred-legacy"), "legacy-secret");
    assert.equal(await vault.resolve("vault://cred-legacy/secret"), "legacy-secret");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("vault proposals: accept moves a pending entry into the vault", async () => {
  const { dir, vault } = await tempVault();
  try {
    const proposal = await vault.propose({
      botId: "main",
      kind: "login",
      title: "公司 VPN",
      fields: [
        { key: "username", value: "alice", secret: false },
        { key: "password", value: "vpn-pass" },
      ],
      allowedHosts: ["vpn.example.com"],
    });
    assert.equal(proposal.status, "pending");
    assert.equal(proposal.fields.find((field) => field.key === "password")?.value, undefined);
    const proposalDir = path.join(dir, "web", "vault", "proposals");
    for (const file of await readdir(proposalDir)) {
      const raw = await readFile(path.join(proposalDir, file), "utf8");
      assert.equal(raw.includes("vpn-pass"), false);
    }
    assert.equal((await vault.list()).length, 0);
    assert.equal((await vault.listProposals("pending")).length, 1);

    const item = await vault.acceptProposal(proposal.id);
    assert.ok(item);
    assert.equal(item?.kind, "login");
    assert.equal(item?.createdBy, "bot");
    assert.deepEqual(item?.allowedHosts, ["vpn.example.com"]);
    assert.equal(await vault.resolve("vault://" + item!.id + "/password"), "vpn-pass");

    const pending = await vault.listProposals("pending");
    assert.equal(pending.length, 0);
    const accepted = await vault.listProposals("accepted");
    assert.equal(accepted[0]?.createdItemId, item?.id);

    const rejectedProposal = await vault.propose({
      botId: "main",
      kind: "secret",
      title: "临时令牌",
      fields: [{ key: "secret", value: "tmp" }],
    });
    assert.equal(await vault.rejectProposal(rejectedProposal.id), true);
    assert.equal((await vault.list()).length, 1);
    assert.equal(await vault.rejectProposal(rejectedProposal.id), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("vault items: rejects secrets in plaintext fields and titles", async () => {
  const { dir, vault } = await tempVault();
  try {
    await assert.rejects(
      () =>
        vault.create({
          kind: "note",
          title: "测试",
          fields: [{ key: "body", value: "password: hunter2", secret: false }],
        }),
      /secret/i,
    );
    await assert.rejects(
      () =>
        vault.create({
          kind: "login",
          title: "password: hunter2",
          fields: [{ key: "password", value: "x" }],
        }),
      /secret/i,
    );
    await assert.rejects(
      () => vault.create({ kind: "login", title: "没有字段", fields: [] }),
      /at least one field/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

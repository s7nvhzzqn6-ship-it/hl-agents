import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  CredentialVault,
  EpisodeStore,
  FactProposalStore,
  FactStore,
  PrivateNotesStore,
  SecretDetectedError,
  TaskStore,
  assertNoSecret,
  buildTaskBrief,
  detectSecret,
} from "@hl/host";

test("secrets: detects common credential forms without matching vault refs", () => {
  assert.equal(detectSecret("密码：hunter2"), "password");
  assert.equal(detectSecret("验证码是 123456"), "otp");
  assert.equal(detectSecret("卡号 4111 1111 1111 1111"), "card");
  assert.equal(detectSecret("key sk-abcdefghijklmnopqrstuvwx"), "api_key");
  assert.equal(detectSecret("Bearer abcdefghijklmnop"), "api_key");
  assert.equal(detectSecret("身份证 110101199001011234"), "id_number");
  assert.equal(detectSecret("修改密码后再说"), null);
  assert.equal(detectSecret("vault://cred-abc"), null);
  assert.throws(
    () => assertNoSecret("密码：hunter2", "goal"),
    (error: unknown) => error instanceof SecretDetectedError && error.kind === "password",
  );
});

test("secrets: task records reject credential values", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-secret-task-"));
  try {
    assert.throws(
      () =>
        buildTaskBrief({
          assigneeId: "health",
          domain: "health",
          goal: "登录医院账号",
          acceptance: ["登录成功"],
          materials: [{ kind: "text", label: "账号", content: "密码：hunter2" }],
        }),
      /password secret/,
    );
    const store = new TaskStore(path.join(dir, "web"));
    await assert.rejects(
      () =>
        store.create({
          assigneeId: "health",
          domain: "health",
          goal: "登录医院账号",
          acceptance: ["登录成功"],
          constraints: ["验证码：123456"],
        }),
      /otp secret/,
    );
    const tasksDir = path.join(dir, "web", "tasks");
    const files = await readdir(tasksDir).catch(() => []);
    assert.equal(files.length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("secrets: facts, episodes, proposals and notes reject credentials", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-secret-memory-"));
  const botsRoot = path.join(dir, "bots");
  const dataDir = path.join(dir, "web");
  try {
    const facts = new FactStore(botsRoot);
    await assert.rejects(
      () =>
        facts.record("main", {
          key: "user.health.allergy",
          body: "密码：hunter2",
          source: "user_explicit",
          evidenceIds: ["seed"],
        }),
      /password secret/,
    );

    const episodes = new EpisodeStore(botsRoot);
    await assert.rejects(
      () =>
        episodes.append("main", {
          topic: "登录",
          body: "验证码是 123456",
          occurredAt: new Date().toISOString(),
          evidenceIds: ["ep-1"],
        }),
      /otp secret/,
    );

    const proposals = new FactProposalStore(dataDir);
    await assert.rejects(
      () =>
        proposals.enqueue({
          taskId: "task-1",
          proposerId: "health",
          targetBotId: "main",
          key: "user.health.allergy",
          value: "密码：hunter2",
          evidence: "用户提供",
          confidence: "high",
        }),
      /password secret/,
    );

    const notes = new PrivateNotesStore(botsRoot);
    await assert.rejects(
      () => notes.write("health", "login.md", "密码：hunter2"),
      /password secret/,
    );
    assert.equal(await notes.read("health", "login.md"), null);

    const written = await notes.write("health", "playbook.md", "先确认院区");
    assert.equal(written.name, "playbook.md");
    assert.equal(await notes.read("health", "playbook.md"), "先确认院区");
    assert.equal(await notes.read("main", "playbook.md"), null);
    assert.deepEqual((await notes.list("health")).map((note) => note.name), ["playbook.md"]);
    await assert.rejects(() => notes.write("health", "../escape.md", "x"), /invalid note name/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("secrets: vault stores ciphertext and never lists the secret", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-secret-vault-"));
  try {
    const vault = new CredentialVault(path.join(dir, "web"));
    await assert.rejects(
      () => vault.put({ label: "密码：hunter2", secret: "x" }),
      /password secret/,
    );
    const item = await vault.put({ label: "医院账号", secret: "hunter2" });
    assert.match(item.ref, /^vault:\/\//);
    assert.equal(JSON.stringify(await vault.list()).includes("hunter2"), false);
    assert.equal(await vault.resolve(item.ref), "hunter2");
    assert.equal(await vault.resolve(item.id), "hunter2");

    const itemFiles = await readdir(path.join(dir, "web", "vault", "items"));
    for (const file of itemFiles) {
      const raw = await readFile(path.join(dir, "web", "vault", "items", file), "utf8");
      assert.equal(raw.includes("hunter2"), false);
    }
    assert.equal(await vault.remove(item.ref), true);
    assert.equal((await vault.list()).length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

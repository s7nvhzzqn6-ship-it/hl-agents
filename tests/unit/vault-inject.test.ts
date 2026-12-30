import { test } from "vitest";
import assert from "node:assert/strict";
import {
  withVaultSchema,
  parseGenericVaultRefs,
  resolveBindings,
  scrubVaultSecrets,
  takeVaultArgs,
} from "@hl/harness";
import { InputError } from "@hl/harness";

test("withVaultSchema: 追加 vaultRefs 字段且不修改原 schema", () => {
  const original: Record<string, unknown> = {
    type: "object",
    properties: { q: { type: "string" } },
    required: ["q"],
  };
  const extended = withVaultSchema(original);
  assert.equal((original.properties as Record<string, unknown>).vaultRefs, undefined, "原对象不应被修改");
  const props = extended.properties as Record<string, unknown>;
  assert.ok(props.q);
  assert.ok(props.vaultRefs);
  assert.equal((props.vaultRefs as { type: string }).type, "array");
});

test("parseGenericVaultRefs: 解析三种注入目标并校验上限与重复", () => {
  const bindings = parseGenericVaultRefs([
    { ref: "vault://a", env: "HL_TOKEN" },
    { ref: "vault://b", header: "Authorization" },
    { ref: "vault://c", arg: "headers.X-Key" },
  ]);
  assert.equal(bindings.length, 3);
  assert.equal(bindings[0].env, "HL_TOKEN");
  assert.equal(bindings[1].header, "Authorization");
  assert.equal(bindings[2].arg, "headers.X-Key");

  assert.throws(() => parseGenericVaultRefs([{ ref: "not-a-ref" }]), InputError);
  assert.throws(
    () => parseGenericVaultRefs([{ ref: "vault://a" }, { ref: "vault://a" }]),
    /duplicate/,
  );
  assert.throws(
    () => parseGenericVaultRefs(Array.from({ length: 5 }, (_, i) => ({ ref: "vault://" + i }))),
    /at most/,
  );
  assert.deepEqual(parseGenericVaultRefs(undefined), []);
});

test("resolveBindings: 无 resolver 返回 VAULT_UNAVAILABLE，不接触明文", async () => {
  const bindings = parseGenericVaultRefs([{ ref: "vault://a", env: "TOKEN" }]);
  const result = await resolveBindings(bindings, undefined, () => ({ purpose: "http", target: "x" }));
  assert.equal(result.values.length, 0);
  assert.equal(result.failure?.ok, false);
  assert.equal(result.failure?.code, "VAULT_UNAVAILABLE");
});

test("resolveBindings: 逐个解析并经 resolver 传入 purpose/target", async () => {
  const bindings = parseGenericVaultRefs([
    { ref: "vault://a" },
    { ref: "vault://b" },
  ]);
  const seen: string[] = [];
  const result = await resolveBindings(
    bindings,
    async (binding, ctx) => {
      seen.push(binding.ref + ":" + ctx.purpose + ":" + ctx.target);
      return { ok: true, value: "secret-" + binding.ref };
    },
    (binding) => ({ purpose: "mcp", target: binding.ref }),
  );
  assert.deepEqual(result.values, ["secret-vault://a", "secret-vault://b"]);
  assert.deepEqual(seen, ["vault://a:mcp:vault://a", "vault://b:mcp:vault://b"]);
  assert.equal(result.failure, undefined);
});

test("resolveBindings: 单个失败即短路，空值报 VAULT_EMPTY", async () => {
  const bindings = parseGenericVaultRefs([{ ref: "vault://a" }, { ref: "vault://b" }]);
  const failed = await resolveBindings(
    bindings,
    async (binding) => (binding.ref === "vault://b" ? { ok: false, code: "DENIED", message: "no" } : { ok: true, value: "x" }),
    () => ({ purpose: "http", target: "x" }),
  );
  assert.deepEqual(failed.values, ["x"]);
  assert.equal(failed.failure?.code, "DENIED");

  const empty = await resolveBindings(
    [bindings[0]],
    async () => ({ ok: true, value: "" }),
    () => ({ purpose: "http", target: "x" }),
  );
  assert.equal(empty.failure?.code, "VAULT_EMPTY");
});

test("takeVaultArgs + scrubVaultSecrets: 剥离参数并脱敏明文与 base64 变体", async () => {
  const { args, bindings } = takeVaultArgs({ url: "https://x", vaultRefs: [{ ref: "vault://a", header: "Authorization" }] });
  assert.deepEqual(args, { url: "https://x" });
  assert.equal(bindings.length, 1);

  const secret = "s3cr3t-value";
  const resolved = await resolveBindings(
    bindings,
    async () => ({ ok: true, value: secret }),
    () => ({ purpose: "http", target: "https://x" }),
  );
  const text = "auth=" + secret + " encoded=" + Buffer.from(secret).toString("base64");
  const cleaned = scrubVaultSecrets(text, resolved.values);
  assert.doesNotMatch(cleaned, /s3cr3t-value/);
  assert.doesNotMatch(cleaned, new RegExp(Buffer.from(secret).toString("base64")));
  assert.match(cleaned, /\[REDACTED\]/);
});

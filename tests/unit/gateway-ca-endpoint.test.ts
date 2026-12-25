import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { startGateway, type RunningGateway } from "@hl/gateway";

test("Gateway 后台与用户入口均提供自签 CA 根证书下载", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-gw-ca-"));
  const previous = process.env.HL_GATEWAY_CA_CERT;
  const caFile = path.join(dir, "root.crt");
  const pem = "-----BEGIN CERTIFICATE-----\nTESTCA\n-----END CERTIFICATE-----\n";
  await writeFile(caFile, pem);
  process.env.HL_GATEWAY_CA_CERT = caFile;
  let gateway: RunningGateway | undefined;
  try {
    gateway = await startGateway({ dataDir: path.join(dir, "gateway"), port: 0, entryPort: 0 });
    const adminBase = gateway.url.replace(/\/$/, "");
    const entryBase = gateway.entryUrl?.replace(/\/$/, "") ?? "";
    assert.ok(entryBase, "entryUrl should exist");
    for (const base of [adminBase, entryBase]) {
      for (const pathname of ["/ca.crt", "/api/ca.crt"]) {
        const res = await fetch(base + pathname);
        assert.equal(res.status, 200, `${base}${pathname}`);
        assert.equal(res.headers.get("content-type"), "application/x-pem-file");
        assert.equal(await res.text(), pem);
      }
    }
  } finally {
    await gateway?.close().catch(() => undefined);
    if (previous === undefined) delete process.env.HL_GATEWAY_CA_CERT;
    else process.env.HL_GATEWAY_CA_CERT = previous;
    await rm(dir, { recursive: true, force: true });
  }
});

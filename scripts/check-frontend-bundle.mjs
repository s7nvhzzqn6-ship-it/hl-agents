/** 新前端 bundle 预算检查（gzip 后单 chunk 上限，重型渲染器按需放宽）。 */
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { gzipSync } from "node:zlib";

const dir = path.join(process.cwd(), "apps", "web-next", "dist", "assets");
const MAX_SINGLE_GZIP = 500 * 1024;
const MAX_TOTAL_GZIP = 2_500 * 1024;

let total = 0;
const rows = [];
for (const name of await readdir(dir).catch(() => [])) {
  if (!name.endsWith(".js") && !name.endsWith(".css")) continue;
  const file = path.join(dir, name);
  const content = await readFile(file);
  const gzip = gzipSync(content).length;
  total += gzip;
  rows.push({ name, raw: (await stat(file)).size, gzip });
}
rows.sort((a, b) => b.gzip - a.gzip);
console.log("新前端构建体积（gzip）：");
for (const row of rows.slice(0, 20)) {
  console.log(`  ${String(Math.round(row.gzip / 1024)).padStart(4)} KB  ${row.name}`);
}
console.log(`  total: ${Math.round(total / 1024)} KB`);
const violations = rows.filter((row) => row.name.endsWith(".js") && row.gzip > MAX_SINGLE_GZIP);
if (violations.length > 0) {
  console.error(`超出单 chunk 预算 ${MAX_SINGLE_GZIP / 1024} KB: ${violations.map((v) => v.name).join(", ")}`);
  process.exit(1);
}
if (total > MAX_TOTAL_GZIP) {
  console.error(`超出总预算 ${MAX_TOTAL_GZIP / 1024} KB`);
  process.exit(1);
}
console.log("bundle 预算检查通过");

/**
 * 代码体量统计：用于重构前后对比，避免“拆文件但没减量”误判。
 * 用法：node scripts/code-stats.mjs [--json]
 */
import { execSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

const EXT_RE = /\.(ts|tsx|js|mjs|css)$/;
const files = execSync("git ls-files", { encoding: "utf8" })
  .split(/\r?\n/)
  .filter((f) => f && EXT_RE.test(f) && !f.includes("node_modules") && existsSync(f));

const byDir = new Map();
const rows = [];
for (const f of files) {
  const lines = readFileSync(f, "utf8").split(/\r?\n/).length;
  rows.push({ path: f, lines });
  const parts = f.split("/");
  const key = parts[0] === "packages" || parts[0] === "apps" ? parts.slice(0, 2).join("/") : parts[0];
  const prev = byDir.get(key) ?? { files: 0, lines: 0 };
  prev.files += 1;
  prev.lines += lines;
  byDir.set(key, prev);
}

const isProd = (p) => /^(packages|apps)\//.test(p) && !p.startsWith("packages/gateway/public/");
const isTest = (p) => p.startsWith("tests/");
const isScript = (p) => p.startsWith("scripts/");
const isGenerated = (p) =>
  /linux-helper\.ts$|remote-agent-worker-bundle\.ts$|remote-node-agent-bundle\.ts$/.test(p);
const sum = (pred) => rows.filter((r) => pred(r.path)).reduce((a, r) => a + r.lines, 0);

const summary = {
  totalLines: rows.reduce((a, r) => a + r.lines, 0),
  totalFiles: rows.length,
  prodLines: sum(isProd),
  prodFiles: rows.filter((r) => isProd(r.path)).length,
  generatedLines: sum(isGenerated),
  testLines: sum(isTest),
  scriptLines: sum(isScript),
  gatewayAssetsLines: sum((p) => p.startsWith("packages/gateway/public/")),
  byDir: [...byDir.entries()]
    .map(([path, stats]) => ({ path, ...stats }))
    .sort((a, b) => b.lines - a.lines),
  topFiles: rows
    .sort((a, b) => b.lines - a.lines)
    .slice(0, 30),
};

if (process.argv.includes("--json")) {
  console.log(JSON.stringify(summary, null, 2));
  process.exit(0);
}

console.log(`总源码: ${summary.totalFiles} 文件 / ${summary.totalLines} 行`);
console.log(
  `生产源码: ${summary.prodFiles} 文件 / ${summary.prodLines} 行（生成内联 ${summary.generatedLines}，Gateway 静态资源 ${summary.gatewayAssetsLines}）`,
);
console.log(`测试: ${summary.testLines} 行 · 脚本: ${summary.scriptLines} 行`);
console.log("\n包体量:");
for (const dir of summary.byDir) {
  console.log(`  ${dir.path.padEnd(30)} ${String(dir.lines).padStart(8)} 行  ${String(dir.files).padStart(4)} 文件`);
}
console.log("\n最大文件 Top 30:");
for (const row of summary.topFiles) {
  console.log(`  ${String(row.lines).padStart(7)}  ${row.path}`);
}

/**
 * 批量迁移驱动：node scripts/_reloc-run.mjs <pkg> <file1,file2,...>
 * 文件按 basename 从 _reloc-map.json 查源位置（host/src/<name>.ts 或 host/src/manager/<name>.ts 或 tools）。
 */
import { readFile, writeFile, readdir, access } from "node:fs/promises";
import path from "node:path";
import { parseExports, genShim, rewriteImports } from "./_reloc-tool.mjs";

const ROOT = process.cwd();
const [pkg, fileList] = process.argv.slice(2);
if (!pkg || !fileList) { console.error("usage: _reloc-run.mjs <pkg> <file1,file2,...>"); process.exit(2); }
const names = fileList.split(",").filter(Boolean);
const map = JSON.parse(await readFile(path.resolve("scripts/_reloc-map.json"), "utf8"));

async function findSource(name) {
  const candidates = [
    path.join(ROOT, "packages/host/src", name + ".ts"),
    path.join(ROOT, "packages/host/src/manager", name + ".ts"),
    path.join(ROOT, "packages/host/src/manager/tools", name + ".ts"),
    path.join(ROOT, "packages/host/src/triggers", name + ".ts"),
  ];
  for (const c of candidates) { try { await access(c); return c; } catch {} }
  return null;
}

const dstDir = path.join(ROOT, "packages/domain-" + pkg + "/src");
const migrated = [];
for (const name of names) {
  const srcPath = await findSource(name);
  if (!srcPath) { console.log("SKIP (not found):", name); continue; }
  const src = await readFile(srcPath, "utf8");
  // 1) 重写 import 后写入 domain 包
  const rewritten = rewriteImports(src, pkg, map);
  await writeFile(path.join(dstDir, name + ".ts"), rewritten);
  // 2) 生成显式 shim 写回 host 原路径
  const exports = parseExports(src);
  if (exports.length === 0) {
    console.log("WARN no exports (keeping original?):", name);
  }
  const shim = genShim(exports, "domain-" + pkg);
  await writeFile(srcPath, shim);
  migrated.push(name);
  console.log("migrated:", name, "(" + exports.filter(e=>e.kind==="value").length + " val / " + exports.filter(e=>e.kind==="type").length + " type)");
}

// 3) 重建 domain 包 index.ts：确保本包所有文件的 export * 都存在，且无自引用
const ip = path.join(dstDir, "index.ts");
let idx = await readFile(ip, "utf8");
idx = idx.replace(/export \* from "@hl\/domain-[a-z-]+";\n/g, ""); // 移除可能的自引用
const allFiles = (await readdir(dstDir)).filter(f => f.endsWith(".ts") && f !== "index.ts").sort();
let add = "";
for (const f of allFiles) {
  const line = `export * from "./${f}";`;
  if (!idx.includes(line)) add += line + "\n";
}
if (add) {
  const marker = idx.indexOf("export const ");
  if (marker >= 0) idx = idx.slice(0, marker) + add + idx.slice(marker);
  else idx = idx + "\n" + add;
  await writeFile(ip, idx);
}
console.log("DONE pkg=" + pkg + " count=" + migrated.length + " index exports=" + allFiles.length);

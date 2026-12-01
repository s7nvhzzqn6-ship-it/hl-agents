#!/usr/bin/env node
/**
 * 统一设置根包与所有工作区包的版本号。
 * 用法: node scripts/set-version.mjs 0.0.2
 */
import { readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const version = process.argv[2];

if (!version || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
  console.error("用法: node scripts/set-version.mjs <x.y.z>");
  process.exit(1);
}

/** 收集需要改版本的 package.json：根 + apps/* + packages/* */
async function collect() {
  const files = [path.join(ROOT, "package.json")];
  for (const group of ["apps", "packages"]) {
    const dir = path.join(ROOT, group);
    let entries = [];
    try {
      entries = await readdir(dir);
    } catch {
      continue;
    }
    for (const name of entries) {
      files.push(path.join(dir, name, "package.json"));
    }
  }
  return files;
}

const changed = [];
for (const file of await collect()) {
  let raw;
  try {
    raw = await readFile(file, "utf8");
  } catch {
    continue;
  }
  const pkg = JSON.parse(raw);
  if (pkg.version === version) continue;
  pkg.version = version;
  await writeFile(file, JSON.stringify(pkg, null, 2) + "\n");
  changed.push(path.relative(ROOT, file));
}

if (changed.length === 0) console.log("所有包已是 " + version);
else console.log("已更新到 " + version + ":\n" + changed.map((item) => "  " + item).join("\n"));

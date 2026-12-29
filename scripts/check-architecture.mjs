/**
 * 架构门禁：检测重构后容易复发的结构问题。
 * 接入 `pnpm arch:check` 与 CI verify job。
 */
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

const ROOT = process.cwd();
const PKGS = path.join(ROOT, "packages");
const SKIP = new Set(["node_modules", "dist", "release", ".git", ".hl"]);
const problems = [];
const warnings = [];

/** 递归收集 .ts/.tsx 文件 */
async function walk(dir, out = []) {
  for (const ent of await readdir(dir, { withFileTypes: true })) {
    if (SKIP.has(ent.name)) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) await walk(full, out);
    else if (/\.(ts|tsx)$/.test(ent.name)) out.push(full);
  }
  return out;
}

/** 读取 workspace 包名 -> 依赖集合 */
async function readWorkspaceDeps() {
  const map = new Map();
  for (const ent of await readdir(PKGS, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    const pj = path.join(PKGS, ent.name, "package.json");
    try {
      const pkg = JSON.parse(await readFile(pj, "utf8"));
      const deps = new Set([...(pkg.dependencies ? Object.keys(pkg.dependencies) : []), ...(pkg.devDependencies ? Object.keys(pkg.devDependencies) : [])]);
      map.set(pkg.name, { dir: ent.name, deps });
    } catch {}
  }
  return map;
}

const files = await walk(ROOT);
const ws = await readWorkspaceDeps();

// 1) @hl/protocol 残引用
for (const f of files) {
  const text = await readFile(f, "utf8");
  if (text.includes("@hl/protocol")) problems.push("residual @hl/protocol: " + path.relative(ROOT, f));
}

// 2) 超大文件告警（>1500 行）
for (const f of files) {
  const text = await readFile(f, "utf8");
  const lines = text.split("\n").length;
  if (lines > 1500) warnings.push("large file (" + lines + " lines): " + path.relative(ROOT, f));
}

// 3) 未声明的 workspace 依赖（源码 import 了 @hl/* 但 package.json 未声明）
for (const [pkgName, info] of ws) {
  const pkgDir = path.join(PKGS, info.dir);
  const pkgFiles = await walk(pkgDir);
  for (const f of pkgFiles) {
    const text = await readFile(f, "utf8");
    for (const m of text.matchAll(/from "(@hl\/[a-z-]+)"/g)) {
      const dep = m[1];
      if (dep === pkgName) continue;
      if (!info.deps.has(dep)) {
        problems.push("undeclared dep " + dep + " in " + path.relative(ROOT, f) + " (package " + pkgName + ")");
      }
    }
  }
}

// 4) DomainModule.ui.pageKey 必须存在于新前端路由表
const registries = [path.join(ROOT, "packages/client-next/src/app/routes.tsx")];
const registeredKeys = new Set();
for (const registry of registries) {
  try {
    const regText = await readFile(registry, "utf8");
    for (const m of regText.matchAll(/key: "([a-z-]+)"/g)) registeredKeys.add(m[1]);
    const legacyMap = /const LEGACY_PAGE_ROUTES[^=]*=\s*\{([\s\S]*?)\};/.exec(regText);
    if (legacyMap) {
      for (const m of legacyMap[1].matchAll(/^\s*"?([A-Za-z0-9_-]+)"?\s*:/gm)) registeredKeys.add(m[1]);
    }
    for (const m of regText.matchAll(/<Route\s+path="\/([^"/:]+)/g)) registeredKeys.add(m[1]);
  } catch {}
}
for (const f of files) {
  const text = await readFile(f, "utf8");
  if (!text.includes("DomainModule")) continue;
  for (const m of text.matchAll(/pageKey: "([a-z-]+)"/g)) {
    if (!registeredKeys.has(m[1])) problems.push("unregistered pageKey " + m[1] + " in " + path.relative(ROOT, f));
  }
}

if (warnings.length) {
  console.warn("架构提示 (" + warnings.length + " 个大文件，仅告警):");
  for (const w of warnings.slice(0, 10)) console.warn("  - " + w);
}

if (problems.length) {
  console.error("架构门禁失败 (" + problems.length + " 项):");
  for (const p of problems) console.error("  - " + p);
  process.exit(1);
} else {
  console.log("架构门禁通过：无 @hl/protocol 残引用、无未声明依赖、无未登记 pageKey。");
}
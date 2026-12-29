/**
 * 新前端架构门禁：分层依赖、禁止直接引用旧 UI、禁止在 features 中直接引第三方浮层库/自建 SSE 连接。
 * 用法：node scripts/check-frontend-arch.mjs
 */
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

const root = process.cwd();
const nextRoot = path.join(root, "packages", "client-next", "src");
const errors = [];
const warnings = [];

async function walk(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(full)));
    else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\.(ts|tsx)$/.test(entry.name)) out.push(full);
  }
  return out;
}

const files = await walk(nextRoot);
for (const file of files) {
  const rel = path.relative(nextRoot, file).replaceAll("\\", "/");
  const source = await readFile(file, "utf8");
  const lines = source.split(/\r?\n/).length;
  const inFeature = rel.startsWith("features/");
  const inCore = rel.startsWith("core/");
  const inUi = rel.startsWith("ui/");
  const inOverlayOrKit = rel.startsWith("ui/overlays/") || rel.startsWith("ui/kit/");
  const featureName = inFeature ? rel.split("/")[1] : null;

  const importRe = /(?:from\s+|import\s*\(\s*)["']([^"']+)["']/g;
  for (const match of source.matchAll(importRe)) {
    const target = match[1];
    if (target.includes("packages/client/src/ui") || target.startsWith("@hl/client/ui")) {
      errors.push(`${rel}: 禁止引用旧前端 UI (${target})`);
    }
    if (inFeature && featureName) {
      if (/^(?:@radix-ui\/|sonner$|cmdk$)/.test(target)) {
        errors.push(`${rel}: features 禁止直接引入第三方 UI 库 (${target})，请使用 ui/kit 或 ui/overlays`);
      }
      const featureImport = /(?:^|\/)features\/([^/]+)/.exec(target);
      if (featureImport && featureImport[1] !== featureName) {
        errors.push(`${rel}: 跨 feature 深层引用 (${target})，只能通过对方 index.ts 公开入口`);
      }
    }
    if (inUi && !inCore && /^(?:@hl\/client\/core|\.\.\/\.\.\/core)/.test(target)) {
      errors.push(`${rel}: ui 层不能依赖 core (${target})`);
    }
  }

  if (inFeature) {
    if (/\bnew\s+EventSource\s*\(/.test(source)) {
      errors.push(`${rel}: features 禁止自行 new EventSource，请使用 core 的事件 Provider/hook`);
    }
    if (/\bnew\s+WebSocket\s*\(/.test(source)) {
      warnings.push(`${rel}: features 出现直接 WebSocket，请确认无法复用 core 封装`);
    }
    if (/\bfetch\s*\(/.test(source)) {
      warnings.push(`${rel}: features 出现直接 fetch，请尽量通过 core/api 封装`);
    }
    if (/\bfixed\s+inset-0\b/.test(source)) {
      warnings.push(`${rel}: features 出现手写 fixed inset-0 浮层，应使用 ui/overlays`);
    }
    if (/\blocalStorage\b/.test(source)) {
      warnings.push(`${rel}: features 直接访问 localStorage，建议集中到 app/core 存储模块`);
    }
  }

  if (inUi && !inOverlayOrKit && /\bnew\s+EventSource\s*\(/.test(source)) {
    errors.push(`${rel}: UI 层禁止建立 SSE 连接`);
  }

  if (lines > 700) warnings.push(`${rel}: 文件 ${lines} 行，超过 700 行建议拆分`);
  if (lines > 700 && inUi) warnings.push(`${rel}: UI 文件过大，考虑拆分组件/模式`);
}

if (warnings.length > 0) {
  console.log(`架构提示（${warnings.length} 条）：`);
  for (const warning of warnings.slice(0, 80)) console.log(`  - ${warning}`);
}
if (errors.length > 0) {
  console.error(`架构门禁失败（${errors.length} 条）：`);
  for (const error of errors) console.error(`  - ${error}`);
  process.exit(1);
}
console.log("新前端架构门禁通过：无旧 UI 引用、无 feature 越界引用、无违规第三方 UI 直引。");

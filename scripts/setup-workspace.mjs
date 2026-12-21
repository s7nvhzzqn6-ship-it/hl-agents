import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");

/** 复制目录内容，但不复制包内的 node_modules（工作区包自身没有独立依赖） */
function copyTree(src, dst) {
  const stat = fs.lstatSync(src);
  if (stat.isFile()) {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
    return;
  }
  if (!stat.isDirectory()) return;
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (entry.name === "node_modules") continue;
    copyTree(path.join(src, entry.name), path.join(dst, entry.name));
  }
}

/** 把 node_modules/@hl/* 的 junction 换成真实目录，规避 Node 25 无法遍历 junction 的问题 */
function fixWorkspaceLinks() {
  const scopes = [path.join(ROOT, "node_modules", "@hl")];
  for (const base of ["apps", "packages"]) {
    const dir = path.join(ROOT, base);
    if (!fs.existsSync(dir)) continue;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) scopes.push(path.join(dir, entry.name, "node_modules", "@hl"));
    }
  }

  let fixed = 0;
  let skipped = 0;
  for (const scope of scopes) {
    if (!fs.existsSync(scope)) continue;
    for (const name of fs.readdirSync(scope)) {
      const link = path.join(scope, name);
      if (!fs.lstatSync(link).isSymbolicLink()) continue;
      let target = "";
      try {
        const raw = fs.readlinkSync(link);
        target = path.isAbsolute(raw) ? raw : path.resolve(path.dirname(link), raw);
      } catch {
        skipped += 1;
        continue;
      }
      if (!fs.existsSync(path.join(target, "package.json"))) {
        skipped += 1;
        continue;
      }
      try {
        fs.rmSync(link, { recursive: false, force: true });
      } catch {
        fs.rmdirSync(link);
      }
      copyTree(target, link);
      fixed += 1;
    }
  }
  console.log("[setup] 工作区链接已转换为真实目录：" + fixed + "，跳过：" + skipped);
}

const install = spawnSync("pnpm", ["install", "--frozen-lockfile"], {
  cwd: ROOT,
  encoding: "utf8",
  shell: process.platform === "win32",
});
if (install.stdout) process.stdout.write(install.stdout);
if (install.stderr) process.stderr.write(install.stderr);

if (install.status === 0) {
  console.log("[setup] 依赖安装完成");
  process.exit(0);
}

const output = (install.stdout ?? "") + "\n" + (install.stderr ?? "");
if (/unknown error, open .*node_modules[\\/]@hl[\\/]|EUNKNOWN/.test(output)) {
  console.warn("[setup] 检测到 Windows junction 读取失败，正在修复 workspace 链接…");
  fixWorkspaceLinks();
  console.log("[setup] 依赖已就绪（workspace 链接已拍平）");
  process.exit(0);
}

process.exit(install.status ?? 1);

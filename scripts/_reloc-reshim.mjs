import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseExports, genShim } from "./_reloc-tool.mjs";
const ROOT = process.cwd();
// [原始内容临时文件, host shim 目标路径, 目标包]
const jobs = [
  [".orig-settings.ts", "packages/host/src/settings.ts", "domain-bots"],
  [".orig-connector-library.ts", "packages/host/src/connector-library.ts", "domain-bots"],
  [".orig-scheduled-api.ts", "packages/host/src/manager/scheduled-api.ts", "domain-automation"],
  [".orig-workflow-api.ts", "packages/host/src/manager/workflow-api.ts", "domain-automation"],
  [".orig-workflow-glue.ts", "packages/host/src/manager/workflow-glue.ts", "domain-automation"],
  [".orig-automation-tools.ts", "packages/host/src/manager/tools/automation-tools.ts", "domain-automation"],
  [".orig-notifications.ts", "packages/host/src/notifications.ts", "domain-automation"],
  [".orig-workflow-expression.ts", "packages/host/src/workflow-expression.ts", "domain-automation"],
  [".orig-file-watcher.ts", "packages/host/src/triggers/file-watcher.ts", "domain-automation"],
];
for (const [srcTmp, dst, pkg] of jobs) {
  const orig = await readFile(path.resolve(srcTmp), "utf8");
  const shim = genShim(parseExports(orig), pkg);
  await writeFile(path.resolve(dst), shim);
  const ex = parseExports(orig);
  console.log(path.basename(dst), "val=" + ex.filter(e=>e.kind==="value").length, "type=" + ex.filter(e=>e.kind==="type").length);
}

/**
 * 功能脚手架：在指定领域包生成 store/api 骨架，避免新增功能时手工改多处。
 * 用法：node scripts/generate-feature.mjs <domain> <feature-name>
 *   domain: bots|memory|intelligence|automation|security|observability
 * 例：node scripts/generate-feature.mjs memory tag-cloud
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const [domain, feature] = process.argv.slice(2);
const DOMAINS = ["bots", "memory", "intelligence", "automation", "security", "observability"];
if (!DOMAINS.includes(domain) || !feature || !/^[a-z][a-z0-9-]*$/.test(feature)) {
  console.error("用法: node scripts/generate-feature.mjs <" + DOMAINS.join("|") + "> <feature-name>");
  process.exit(2);
}
const pascal = feature.split("-").map(s => s[0].toUpperCase() + s.slice(1)).join("");
const pkgDir = path.resolve("packages/domain-" + domain + "/src");
const storeFile = path.join(pkgDir, feature + ".ts");
const indexFile = path.join(pkgDir, "index.ts");

// 1) 生成 store 骨架
const store = `import { randomUUID } from "node:crypto";

/** ${feature} 领域存储（由 generate-feature 生成，请补充实现）。 */
export interface ${pascal}Record {
  id: string;
  createdAt: number;
}

export class ${pascal}Store {
  private readonly records = new Map<string, ${pascal}Record>();

  create(): ${pascal}Record {
    const record: ${pascal}Record = { id: randomUUID(), createdAt: Date.now() };
    this.records.set(record.id, record);
    return record;
  }

  get(id: string): ${pascal}Record | undefined {
    return this.records.get(id);
  }
}
`;
await mkdir(pkgDir, { recursive: true });
await writeFile(storeFile, store);

// 2) 在 index.ts 登记导出（幂等）
let index = await readFile(indexFile, "utf8");
const line = 'export * from "./' + feature + '.ts";';
if (!index.includes(line)) {
  // 插到第一个 export * 之前，或在 domain 常量之前
  const marker = index.includes("export *") ? "export *" : "export const";
  index = index.replace(marker, line + "\n" + marker);
  await writeFile(indexFile, index);
}

console.log("已生成 " + path.relative(process.cwd(), storeFile) + " 并登记到领域包导出。");
console.log("下一步：补充 store 实现，在 host 组合根登记 DomainModule，按需要添加路由/测试/文档。");

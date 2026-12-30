/**
 * codemod: 把 tests/ 下 node:test 的测试文件迁移到 Vitest API。
 * 保留 node:assert/strict（Vitest 完全支持），只转换测试声明/生命周期 API。
 *
 * 用法：node scripts/codemod-node-test-to-vitest.mjs [--dry]
 */
import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const dry = process.argv.includes("--dry");

const NAME_MAP = {
  test: "test",
  it: "it",
  describe: "describe",
  suite: "describe",
  before: "beforeAll",
  after: "afterAll",
  beforeEach: "beforeEach",
  afterEach: "afterEach",
};

async function collect(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await collect(full)));
    else if (/\.test\.ts$/.test(entry.name)) out.push(full);
  }
  return out;
}

function transform(source) {
  let changed = false;
  let usesTestContext = false;
  let usesTestNamespaceType = false;
  let next = source.replace(
    /^import\s+([^;]+?)\s+from\s+["']node:test["'];?\s*$/gm,
    (match, clause) => {
      changed = true;
      const names = [];
      const trimmed = clause.trim();
      // 默认导入（test / it 等）
      const braceIndex = trimmed.indexOf("{");
      const defaultPart = (braceIndex >= 0 ? trimmed.slice(0, braceIndex) : trimmed)
        .replace(/,\s*$/, "")
        .trim();
      if (defaultPart) names.push(NAME_MAP[defaultPart] ?? defaultPart);
      if (braceIndex >= 0) {
        const inner = trimmed.slice(braceIndex + 1, trimmed.lastIndexOf("}"));
        for (const raw of inner.split(",")) {
          const spec = raw.trim();
          if (!spec) continue;
          if (spec.startsWith("type ")) {
            const name = spec.slice(5).trim();
            if (name === "TestContext") {
              names.push("type TestContext");
              usesTestContext = true;
            } else {
              names.push(`type ${name}`);
            }
            continue;
          }
          const [orig, alias] = spec.split(/\s+as\s+/).map((item) => item.trim());
          const mapped = NAME_MAP[orig] ?? orig;
          names.push(alias ? `${mapped} as ${alias}` : mapped);
        }
      }
      const unique = [...new Set(names)];
      return `import { ${unique.join(", ")} } from "vitest";`;
    },
  );

  if (/\btest\.TestContext\b/.test(next)) {
    usesTestNamespaceType = true;
    next = next.replace(/\btest\.TestContext\b/g, "TestContext");
  }
  // t.after(...) -> t.onTestFinished(...)
  if (/\bt\.after\(/.test(next)) {
    next = next.replace(/\bt\.after\(/g, "t.onTestFinished(");
    changed = true;
  }
  // Node test: describe(..., { concurrency: N }, fn) -> describe.concurrent(..., fn)
  next = next.replace(
    /\bdescribe\(\s*(["'`][^"'`]+["'`])\s*,\s*\{\s*concurrency\s*:\s*\d+\s*\}\s*,\s*/g,
    (_m, title) => {
      changed = true;
      return `describe.concurrent(${title}, `;
    },
  );
  // 若上面引入了 TestContext（原 test.TestContext 用法）但 import 中未包含，补一个
  if ((usesTestContext || usesTestNamespaceType) && !/\btype TestContext\b/.test(next)) {
    next = next.replace(
      /^import\s*\{([^}]+)\}\s*from\s*["']vitest["'];?/m,
      (_m, inner) => `import {${inner}, type TestContext } from "vitest";`,
    );
    changed = true;
  }
  return { next, changed };
}

const files = await collect(path.join(root, "tests"));
let touched = 0;
for (const file of files) {
  const source = await readFile(file, "utf8");
  if (!source.includes("node:test")) continue;
  const { next, changed } = transform(source);
  if (!changed) continue;
  touched += 1;
  if (!dry) await writeFile(file, next, "utf8");
  if (dry) console.log("would migrate:", path.relative(root, file));
}
console.log(`[codemod] ${dry ? "dry-run" : "migrated"} ${touched}/${files.length} test files`);

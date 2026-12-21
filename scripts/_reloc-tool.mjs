/**
 * 门面物理迁移工具（逐语句解析，禁止跨行贪婪正则）。
 * 用法：
 *   node scripts/_reloc-tool.mjs exports <file>                    # 打印文件的导出符号（值/类型）
 *   node scripts/_reloc-tool.mjs shim <file> <pkg>                 # 生成该文件引用的显式 shim（dry-run 打印）
 *   node scripts/_reloc-tool.mjs rewrite <file> <srcPkg> <mapJson> # 打印重写后的源码（dry-run）
 *
 * 设计原则：
 *  - 逐 import/export 语句解析，按括号配对定位语句边界，不改动语句外的任何字符；
 *  - 同包内引用改相对路径，跨包引用改 @hl/domain-*，errors→@hl/contracts，manager 类型→@hl/domain-bots。
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = process.cwd();
export { parseExports, genShim, rewriteImports, scanStatements };

/** 逐条扫描顶层 `import ...;` / `export ...;`，返回 {start,end,text}。用括号配对处理多行。 */
function scanStatements(src, keyword) {
  const out = [];
  const re = new RegExp("(^|\\n)([ \\t]*)" + keyword + "\\b", "g");
  let m;
  while ((m = re.exec(src))) {
    const start = m.index + m[1].length; // 语句起点（含缩进）
    let i = m.index + m[0].length;
    let depth = 0, inStr = null, quote = null;
    for (; i < src.length; i++) {
      const ch = src[i];
      if (inStr) {
        if (ch === "\\") { i++; continue; }
        if (ch === inStr) inStr = null;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") { inStr = ch; continue; }
      if (ch === "{" || ch === "(" || ch === "[") depth++;
      else if (ch === "}" || ch === ")" || ch === "]") { depth--; if (depth < 0) break; }
      else if (ch === ";" && depth === 0) { i++; break; }
    }
    out.push({ start, end: i, text: src.slice(start, i) });
    re.lastIndex = i;
  }
  return out;
}

/** 解析 export 语句，返回 [{name, kind:'value'|'type'}]。只处理声明式与 export { }。 */
function parseExports(src) {
  const result = [];
  // 声明式：export const/function/class/interface/type/enum NAME
  for (const m of src.matchAll(/^export\s+(declare\s+)?(async\s+)?(const|function|class|interface|type|enum)\s+(\w+)/gm)) {
    const kind = (m[3] === "interface" || m[3] === "type") ? "type" : "value";
    result.push({ name: m[4], kind });
  }
  // export { a, b as c, type d } 与 export type { a, b }
  for (const st of scanStatements(src, "export")) {
    const m = st.text.match(/^export\s+(type\s+)?\{([\s\S]*?)\}/);
    if (!m) continue;
    const blockIsType = !!m[1];
    for (const part of m[2].split(",")) {
      const p = part.trim();
      if (!p) continue;
      const isType = blockIsType || /^type\s+/.test(p);
      const name = p.replace(/^type\s+/, "").split(/\s+as\s+/).pop().trim();
      if (/^\w+$/.test(name)) result.push({ name, kind: isType ? "type" : "value" });
    }
  }
  // export * from —— 不纳入显式 shim（避免透传兄弟模块）
  // 去重：type 优先（同一名字若既声明又 re-export，取其一）
  const dedup = new Map();
  for (const e of result) if (!dedup.has(e.name) || e.kind === "type") dedup.set(e.name, e);
  return [...dedup.values()];
}

/** 生成显式 shim 源码。 */
function genShim(exports, pkg, note = "已迁至") {
  const values = exports.filter(e => e.kind === "value").map(e => e.name);
  const types = exports.filter(e => e.kind === "type").map(e => e.name);
  let out = `// ${note} @hl/${pkg}，此处显式重导出保持 host 引用兼容。\n`;
  if (values.length) out += `export {\n  ${values.join(",\n  ")},\n} from "@hl/${pkg}";\n`;
  if (types.length) out += `export type {\n  ${types.join(",\n  ")},\n} from "@hl/${pkg}";\n`;
  return out;
}

/** 解析 import 语句里的说明符与符号；返回 null 表示非具名 import。 */
function parseImport(st) {
  const fromM = st.text.match(/from\s+"([^"]+)"\s*;?\s*$/);
  const spec = fromM ? fromM[1] : null;
  const braceM = st.text.match(/import\s+(type\s+)?\{([\s\S]*?)\}/);
  if (!braceM) return null; // 默认 import / side-effect import 不重写符号
  const wholeType = !!braceM[1];
  const symbols = braceM[2].split(",").map(p => p.trim()).filter(Boolean).map(p => ({
    name: p.replace(/^type\s+/, "").split(/\s+as\s+/)[0].trim(),
    alias: p.includes(" as ") ? p.split(/\s+as\s+/).pop().trim() : null,
    isType: wholeType || /^type\s+/.test(p),
  }));
  return { spec, symbols, wholeType };
}

/** 重写源码里的 import 说明符。map: basename -> pkg；srcPkg: 当前文件所属包。 */
function rewriteImports(src, srcPkg, map) {
  const sts = scanStatements(src, "import");
  // 从后往前替换，避免偏移
  for (const st of [...sts].reverse()) {
    const parsed = parseImport(st);
    if (!parsed || !parsed.spec) continue;
    const spec = parsed.spec;
    if (!spec.startsWith("./") && !spec.startsWith("../")) continue; // 只处理相对路径
    const base = spec.replace(/^(\.\.\/)+/, "").replace(/^\.\//, "").replace(/\.ts$/, "").split("/").pop();
    let target;
    if (base === "errors") target = "@hl/contracts";
    else if (base === "manager") target = "@hl/domain-bots";
    else if (map[base] && map[base] !== "__host__") {
      // 迁移后同包所有文件都在 domain-<pkg>/src/ 同一层，相对引用统一为 ./.ts
      target = map[base] === srcPkg ? `./${base}.ts` : `@hl/domain-${map[base]}`;
    } else continue; // 未映射/留 host 的相对引用保持原样
    // 只替换 from "..." 里的说明符字符串
    const fromIdx = st.text.lastIndexOf(`from "${spec}"`);
    if (fromIdx < 0) continue;
    const absFrom = st.start + fromIdx;
    const absSpec = absFrom + "from \"".length;
    src = src.slice(0, absSpec) + target + src.slice(absSpec + spec.length);
  }
  // 处理内联 import("...") 类型（如 remoteRegistry(): import("../remote-registry.ts").X）
  src = src.replace(/import\("(\.\.?\/[^"]+\.ts)"\)/g, (full, rel) => {
    const base = rel.replace(/^(\.\.\/)+/, "").replace(/^\.\//, "").replace(/\.ts$/, "").split("/").pop();
    if (base === "errors") return 'import("@hl/contracts")';
    if (base === "manager") return 'import("@hl/domain-bots")';
    if (map[base] && map[base] !== "__host__") {
      return map[base] === srcPkg ? `import("./${base}.ts")` : `import("@hl/domain-${map[base]}")`;
    }
    return full;
  });
  return src;
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (!isMain) {
  // 作为模块导入时不执行 CLI
} else {
const [cmd, file, a, b] = process.argv.slice(2);
const abs = path.resolve(file);
const src = await readFile(abs, "utf8");

if (cmd === "exports") {
  console.log(JSON.stringify(parseExports(src), null, 2));
} else if (cmd === "shim") {
  const ex = parseExports(src);
  console.log(genShim(ex, a));
} else if (cmd === "rewrite") {
  const map = JSON.parse(await readFile(path.resolve(b), "utf8"));
  console.log(rewriteImports(src, a, map));
} else {
  console.error("unknown cmd:", cmd);
  process.exit(2);
}
}

#!/usr/bin/env node
/**
 * 把 packages/harness/src/computer/linux-helper.py 生成成 linux-helper.ts。
 *
 * 为什么要有这一步：helper 是一整份 Python 脚本，早期把它塞进 TS 的单行转义字符串里，
 * 改一行就得在几万字符里手抠转义，几乎没法维护。现在：
 *   - Python 源码放在 linux-helper.py，可以直接用 Python 工具链查看、格式化与检查；
 *   - linux-helper.ts 是生成物，多行模板，可读性接近源码；
 *   - tests/unit/computer-remote-input.test.ts 会校验两者一致，防止漏生成。
 *
 * 用法：
 *   node scripts/sync-linux-helper.mjs          # 重新生成
 *   node scripts/sync-linux-helper.mjs --check   # 只校验是否最新（CI 用）
 */
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const SOURCE = path.join(ROOT, "packages/harness/src/computer/linux-helper.py");
const TARGET = path.join(ROOT, "packages/harness/src/computer/linux-helper.ts");

const BACKSLASH = String.fromCharCode(92);
const BACKTICK = String.fromCharCode(96);

const HEADER = [
  "/**",
  " * 远端 Linux 桌面 helper（Python 3）。",
  " *",
  " * 由宿主通过 SSH exec 上传到远端 /tmp/hl-computer/hl-computer.py 后调用；",
  " * 截图走 gnome-screenshot，键鼠注入走 /dev/uinput，控件树走 AT-SPI（pyatspi），",
  " * 无原生模块、不依赖常驻 daemon。",
  " *",
  " * 本文件由 pnpm helper:sync 从同目录的 linux-helper.py 生成，请勿手工编辑。",
  " * 要改 Python 代码请直接改 linux-helper.py，改完重新生成；",
  " * tests/unit/computer-remote-input.test.ts 会校验两者一致。",
  " */",
  "export const LINUX_HELPER_PY = " + BACKTICK,
].join("\n");

/** 转义成 JS 模板字符串字面量：反斜杠、反引号、${ 都按字面量输出 */
function escapeForTemplate(source) {
  let out = "";
  for (let index = 0; index < source.length; index += 1) {
    const ch = source[index];
    if (ch === BACKSLASH) {
      out += BACKSLASH + BACKSLASH;
      continue;
    }
    if (ch === BACKTICK) {
      out += BACKSLASH + BACKTICK;
      continue;
    }
    if (ch === "$" && source[index + 1] === "{") {
      out += BACKSLASH + "${";
      index += 1;
      continue;
    }
    out += ch;
  }
  return out;
}

/** escapeForTemplate 的逆运算，用于校验生成结果 */
function unescapeTemplate(text) {
  let out = "";
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index];
    if (ch === BACKSLASH) {
      const next = text[index + 1];
      if (next === BACKSLASH || next === BACKTICK || next === "$") {
        out += next;
        index += 1;
        continue;
      }
    }
    out += ch;
  }
  return out;
}

const python = await readFile(SOURCE, "utf8");
const generated = HEADER + escapeForTemplate(python) + BACKTICK + ";\n";

// 自校验：把刚生成的字面量解回来，必须与源文件逐字节一致
const literalStart = generated.indexOf("= " + BACKTICK) + 3;
const literalEnd = generated.lastIndexOf(BACKTICK + ";");
const roundTrip = unescapeTemplate(generated.slice(literalStart, literalEnd));
if (roundTrip !== python) {
  console.error("生成结果与源文件不一致：转义与反转义不是互逆的");
  process.exit(1);
}

if (process.argv.includes("--check")) {
  const current = await readFile(TARGET, "utf8").catch(() => "");
  if (current !== generated) {
    console.error("linux-helper.ts 与 linux-helper.py 不同步：请执行 pnpm helper:sync");
    process.exit(1);
  }
  console.log("linux-helper.ts 已与 linux-helper.py 同步");
} else {
  await writeFile(TARGET, generated, "utf8");
  console.log("已生成 " + path.relative(ROOT, TARGET) + "（" + python.length + " 字节 Python）");
}

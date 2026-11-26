import test from "node:test";
import assert from "node:assert/strict";
import {
  foldScreenRow,
  layoutInput,
  MarkdownStream,
  renderBanner,
  stripAnsi,
  tokenizeLine,
  visibleWidth,
} from "@hl/tui";

function collect(width = 40) {
  const lines: string[] = [];
  const stream = new MarkdownStream((line) => lines.push(line), () => width);
  return { lines, stream };
}

test("tui markdown: headings, bullets, tasks and fences", () => {
  const { lines, stream } = collect(40);
  stream.write("# 标题\n\n- 一项 **粗体**\n- [x] 完成\n\n");
  stream.write("\`\`\`ts\nconst a = 1;\n\`\`\`\n");
  stream.end();

  const plain = lines.map(stripAnsi);
  assert.ok(plain.some((line) => line.includes("标题")));
  assert.ok(plain.some((line) => line.includes("• 一项 粗体")));
  assert.ok(plain.some((line) => line.includes("☑ 完成")));
  assert.ok(plain.some((line) => line.includes("┌─ ts")));
  assert.ok(plain.some((line) => line.includes("│ const a = 1;")));
  assert.ok(plain.some((line) => line.includes("└─")));
});

test("tui markdown: streams partial lines", () => {
  const { lines, stream } = collect(40);
  stream.write("hel");
  assert.equal(lines.length, 0);
  stream.write("lo\n");
  assert.deepEqual(lines, ["hello"]);
  stream.end();
});

test("tui markdown: wraps CJK within width", () => {
  const { lines, stream } = collect(24);
  const text = "这是一个用于测试换行的很长的中文句子".repeat(3);
  stream.write(text + "\n");
  stream.end();

  assert.ok(lines.length > 1);
  for (const line of lines) {
    assert.ok(visibleWidth(line) <= 24, `line too wide: ${line}`);
  }
});

test("tui markdown: truncates long code lines", () => {
  const { lines, stream } = collect(20);
  stream.write("\`\`\`text\n" + "x".repeat(100) + "\n\`\`\`\n");
  stream.end();

  for (const line of lines) {
    assert.ok(visibleWidth(line) <= 20, `line too wide: ${line}`);
  }
});

test("tui banner: shows model, workspace and tools", () => {
  const banner = stripAnsi(
    renderBanner({
      model: "deepseek-v4-flash",
      workspace: "/tmp/demo",
      bashEnabled: true,
      tools: [
        { name: "read", risk: "read" },
        { name: "write", risk: "write" },
        { name: "bash", risk: "destructive" },
      ],
      configPath: "/root/.hl/config.yaml",
    }),
  );

  assert.match(banner, /deepseek-v4-flash/);
  assert.match(banner, /\/tmp\/demo/);
  assert.match(banner, /read · write · bash/);
  assert.match(banner, /Tab 补全/);
});

test("tui markdown: folds long code blocks and reports hidden lines", () => {
  const lines: string[] = [];
  const foldedBlocks: { hiddenLines: number; totalLines: number }[] = [];
  const stream = new MarkdownStream(
    (line) => lines.push(line),
    () => 80,
    (block) => {
      foldedBlocks.push(block);
      return 7;
    },
  );

  const code = Array.from({ length: 15 }, (_, index) => `const v${index} = ${index};`).join("\n");
  stream.write("\`\`\`ts\n" + code + "\n\`\`\`\n");
  stream.end();

  const folded = foldedBlocks[0];
  assert.ok(folded);
  assert.equal(folded.hiddenLines, 5);
  assert.equal(folded.totalLines, 15);

  const plain = lines.map(stripAnsi);
  assert.ok(plain.some((line) => line.includes("const v9")));
  assert.ok(!plain.some((line) => line.includes("const v10")));
  assert.ok(plain.some((line) => line.includes("/expand 7")));
});

test("tui highlight: keywords, strings, comments and diff", () => {
  const ts = tokenizeLine('const name = "hl"; // note', "ts");
  assert.equal(ts.find((token) => token.text === "const")?.kind, "kw");
  assert.equal(ts.find((token) => token.text === '"hl"')?.kind, "str");
  assert.equal(ts.find((token) => token.text.startsWith("//"))?.kind, "com");

  const py = tokenizeLine("def hello(x):", "python");
  assert.equal(py.find((token) => token.text === "def")?.kind, "kw");
  assert.equal(py.find((token) => token.text === "hello")?.kind, "fn");

  const sql = tokenizeLine("SELECT * FROM users", "sql");
  assert.equal(sql[0]?.kind, "kw");
  assert.equal(sql.find((token) => token.text === "FROM")?.kind, "kw");

  assert.equal(tokenizeLine("+added", "diff")[0]?.kind, "add");
  assert.equal(tokenizeLine("-gone", "diff")[0]?.kind, "del");
});

test("tui highlight: block comments keep state across lines", () => {
  const state = { blockComment: false };
  assert.equal(tokenizeLine("/* start", "ts", state)[0]?.kind, "com");
  assert.equal(state.blockComment, true);
  assert.equal(tokenizeLine("middle", "ts", state)[0]?.kind, "com");
  assert.equal(tokenizeLine("end */ const x = 1", "ts", state)[0]?.kind, "com");
  assert.equal(state.blockComment, false);
  assert.equal(tokenizeLine("const x = 1", "ts")[0]?.kind, "kw");
});

test("tui highlight: bash variables and rust lifetimes", () => {
  const bash = tokenizeLine('echo "$HOME" $PATH', "bash");
  assert.equal(bash.find((token) => token.text === "$HOME")?.kind, "type");
  assert.equal(bash.find((token) => token.text === "$PATH")?.kind, "type");

  const rust = tokenizeLine("fn foo<'a>(x: &'a str) {}", "rust");
  assert.equal(rust.find((token) => token.text === "'a")?.kind, "type");
  assert.equal(rust.find((token) => token.text === "fn")?.kind, "kw");
});

test("tui input layout: wraps CJK and tracks cursor", () => {
  const chars = ["你", "好", "a"];
  const layout = layoutInput(chars, 3, 4);
  assert.deepEqual(layout.lines.map((line) => line.text), ["你好", "a"]);
  assert.equal(layout.cursorLine, 1);
  assert.equal(layout.cursorOffset, 1);

  const middle = layoutInput(chars, 2, 4);
  assert.equal(middle.cursorLine, 0);
  assert.equal(middle.cursorOffset, 2);
});

test("tui input layout: newlines and fold row", () => {
  const chars = ["a", "\n", "b"];
  const layout = layoutInput(chars, 3, 10);
  assert.deepEqual(layout.lines.map((line) => line.text), ["a", "b"]);
  assert.equal(layout.cursorLine, 1);
  assert.equal(layout.cursorOffset, 1);

  assert.equal(foldScreenRow(31, 15, 10), 27);
});

test("tui markdown: foldAfter can be disabled for preview panels", () => {
  const lines: string[] = [];
  let folded = false;
  const stream = new MarkdownStream(
    (line) => lines.push(line),
    () => 80,
    () => {
      folded = true;
      return 1;
    },
    Number.POSITIVE_INFINITY,
  );

  const code = Array.from({ length: 15 }, (_, index) => `const v${index} = ${index};`).join("\n");
  stream.write("\`\`\`ts\n" + code + "\n\`\`\`\n");
  stream.end();

  assert.equal(folded, false);
  assert.ok(lines.map(stripAnsi).some((line) => line.includes("const v14")));
  assert.ok(!lines.some((line) => line.includes("/expand")));
});

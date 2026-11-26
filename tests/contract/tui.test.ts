import test from "node:test";
import assert from "node:assert/strict";
import { MarkdownStream, renderBanner, stripAnsi, visibleWidth } from "@hl/tui";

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
  assert.match(banner, /\/help/);
});

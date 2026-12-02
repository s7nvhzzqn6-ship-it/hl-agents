import test from "node:test";
import assert from "node:assert/strict";
import type { AttachmentView } from "@hl/protocol";
import { prepareAttachmentContent } from "../../packages/host/src/manager/attachment-content.ts";

function attachment(name: string, path: string, mime: string): AttachmentView {
  return { id: "att-" + name, name, mime, size: 1, path };
}

test("attachment content: 从 PDF 与文本中提取正文，不支持的格式给出提示", async () => {
  const pdf = Buffer.from(
    "%PDF-1.4\n1 0 obj\n<<>>\nendobj\nstream\nBT\n(hello pdf) Tj\nET\nendstream\n%%EOF",
    "latin1",
  );
  const files = new Map<string, Buffer>([
    [".hl/uploads/2026-01-01/att-doc.pdf", pdf],
    [".hl/uploads/2026-01-01/att-notes.txt", Buffer.from("hello text\n", "utf8")],
    [".hl/uploads/2026-01-01/att-bin.bin", Buffer.from([1, 2, 3])],
  ]);
  const prepared = await prepareAttachmentContent(
    [
      attachment("doc.pdf", ".hl/uploads/2026-01-01/att-doc.pdf", "application/pdf"),
      attachment("notes.txt", ".hl/uploads/2026-01-01/att-notes.txt", "text/plain"),
      attachment("bin.bin", ".hl/uploads/2026-01-01/att-bin.bin", "application/octet-stream"),
    ],
    async (relative) => ({
      data: files.get(relative) ?? Buffer.alloc(0),
      mime: relative.endsWith(".pdf")
        ? "application/pdf"
        : relative.endsWith(".txt")
          ? "text/plain"
          : "application/octet-stream",
    }),
  );
  assert.equal(prepared.images.length, 0);
  assert.match(prepared.text, /\[附件内容\] doc\.pdf:\nhello pdf/);
  assert.match(prepared.text, /\[附件内容\] notes\.txt:\nhello text/);
  assert.match(prepared.text, /bin\.bin：暂不支持自动提取/);
});

test("attachment content: 图片转成 data URL", async () => {
  const png = Buffer.from("89504e470d0a1a0a", "hex");
  const prepared = await prepareAttachmentContent(
    [attachment("photo.png", ".hl/uploads/2026-01-01/att-photo.png", "image/png")],
    async () => ({ data: png, mime: "image/png" }),
  );
  assert.equal(prepared.images.length, 1);
  assert.match(prepared.images[0]!.url, /^data:image\/png;base64,/);
  assert.equal(prepared.text, "");
});

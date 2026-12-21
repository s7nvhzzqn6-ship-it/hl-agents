import test from "node:test";
import assert from "node:assert/strict";
import type { AttachmentView } from "@hl/contracts";
import {
  extractWorkspaceText,
  prepareAttachmentContent,
} from "../../packages/host/src/manager/attachment-content.ts";

/** 构造仅含 word/document.xml 的最小 docx（store 模式 ZIP） */
function makeDocx(bodyText: string): Buffer {
  const name = Buffer.from("word/document.xml");
  const xml = Buffer.from(
    `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${bodyText}</w:t></w:r></w:p></w:body></w:document>`,
  );
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt32LE(xml.length, 18);
  local.writeUInt32LE(xml.length, 22);
  local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt32LE(xml.length, 20);
  central.writeUInt32LE(xml.length, 24);
  central.writeUInt16LE(name.length, 28);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(central.length + name.length, 12);
  return Buffer.concat([local, name, xml, central, name, eocd]);
}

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

test("attachment content: extractWorkspaceText 提取 docx/PDF/文本正文", () => {
  assert.match(extractWorkspaceText(makeDocx("合同正文"), "contract.docx"), /合同正文/);
  const pdf = Buffer.from("%PDF-1.4\nstream\nBT\n(hello pdf) Tj\nET\nendstream\n%%EOF", "latin1");
  assert.match(extractWorkspaceText(pdf, "doc.pdf"), /hello pdf/);
  assert.equal(extractWorkspaceText(Buffer.from("plain"), "notes.txt"), "plain");
  assert.equal(extractWorkspaceText(Buffer.from([1, 2, 3]), "bin.bin"), "");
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

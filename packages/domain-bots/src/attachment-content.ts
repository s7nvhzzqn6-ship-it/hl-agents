import path from "node:path";
import { inflateRawSync, inflateSync } from "node:zlib";
import type { ImageInput } from "@hl/ai";
import type { AttachmentView } from "@hl/contracts";
import type { PreparedAttachmentContent } from "./state-types.ts";
export type { PreparedAttachmentContent } from "./state-types.ts";

/** 图片转 data URL 的单个上限；更大只保留路径，避免请求体暴涨 */
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_TEXT_PER_FILE = 32_000;
const MAX_TOTAL_TEXT = 96_000;



type Reader = (relative: string) => Promise<{ data: Buffer; mime: string }>;

const TEXT_EXT = new Set([
  ".txt", ".md", ".markdown", ".log", ".json", ".jsonl", ".yaml", ".yml",
  ".csv", ".tsv", ".xml", ".html", ".htm", ".css", ".js", ".mjs", ".cjs",
  ".ts", ".tsx", ".jsx", ".py", ".sh", ".ini", ".toml", ".env", ".sql",
]);

function truncate(value: string, limit = MAX_TEXT_PER_FILE): string {
  return value.length > limit ? value.slice(0, limit) + "\n…（内容已截断）" : value;
}

/** 从 PDF 的压缩流里取 Tj / TJ 文本；不追求完整排版，够模型和检索使用 */
function extractPdfText(data: Buffer): string {
  const raw = data.toString("latin1");
  const stream = /stream\r?\n/g;
  const output: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = stream.exec(raw))) {
    const start = stream.lastIndex;
    const end = raw.indexOf("endstream", start);
    if (end < 0) break;
    let chunk = data.subarray(start, end);
    if (chunk.at(-1) === 0x0a) chunk = chunk.subarray(0, chunk.length - 1);
    if (chunk.at(-1) === 0x0d) chunk = chunk.subarray(0, chunk.length - 1);
    try {
      if (chunk[0] === 0x78) chunk = inflateSync(chunk);
      else chunk = inflateRawSync(chunk);
    } catch {
      // 未压缩的 PDF 流直接按原文扫描
    }
    const body = chunk.toString("latin1");
    for (const item of body.matchAll(/\((?:\\.|[^\\)])*\)\s*Tj/g)) {
      const text = item[0].match(/\((.*)\)/s)?.[1] ?? "";
      output.push(unescapePdf(text));
    }
    for (const item of body.matchAll(/\[((?:\([^)]*\)\s*)+)\]\s*TJ/g)) {
      for (const part of item[1]!.matchAll(/\(([^)]*)\)/g)) {
        output.push(unescapePdf(part[1]!));
      }
    }
    if (output.join(" ").length >= MAX_TEXT_PER_FILE) break;
  }
  return output.join(" ").replace(/\s+/g, " ").trim();
}

function unescapePdf(text: string): string {
  return text
    .replace(/\\([nrt])/g, (_all, code: string) =>
      code === "n" ? "\n" : code === "r" ? "\r" : "\t",
    )
    .replace(/\\([()\\])/g, "$1")
    .replace(/\\([0-7]{1,3})/g, (_all, octal: string) =>
      String.fromCharCode(Number.parseInt(octal, 8)),
    );
}

/** 只读取 ZIP(Store/Deflate) 中指定条目，足够处理 docx/xlsx 的 XML */
function readZipEntry(zip: Buffer, wanted: string): Buffer | null {
  for (let i = 0; i < zip.length - 30; i += 1) {
    if (zip.readUInt32LE(i) !== 0x04034b50) continue;
    const method = zip.readUInt16LE(i + 8);
    let size = zip.readUInt32LE(i + 18);
    const nameLength = zip.readUInt16LE(i + 26);
    const extraLength = zip.readUInt16LE(i + 28);
    const name = zip.subarray(i + 30, i + 30 + nameLength).toString("utf8");
    if (name !== wanted) continue;
    const start = i + 30 + nameLength + extraLength;
    if (size === 0) {
      const central = zip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]), start);
      if (central < 0) return null;
      size = central - start;
    }
    const entry = zip.subarray(start, start + size);
    if (method === 0) return entry;
    if (method === 8) return inflateRawSync(entry);
    return null;
  }
  return null;
}

function xmlText(xml: string): string {
  return xml
    .replace(/<w:tab[^>]*\/?>/g, "\t")
    .replace(/<w:br[^>]*\/?>/g, "\n")
    .replace(/<\/w:p>/g, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .trim();
}

function docxText(data: Buffer): string {
  const xml = readZipEntry(data, "word/document.xml")?.toString("utf8");
  return xml ? truncate(xmlText(xml)) : "";
}

/** 按扩展名提取可预览的正文，供产物面板复用（docx / xlsx / PDF / 纯文本） */
export function extractWorkspaceText(data: Buffer, file: string): string {
  const ext = path.extname(file).toLowerCase();
  if (ext === ".pdf") return extractPdfText(data);
  if (ext === ".docx") return docxText(data);
  if (ext === ".xlsx") return xlsxText(data);
  if (TEXT_EXT.has(ext)) return truncate(data.toString("utf8"));
  return "";
}

function xlsxText(data: Buffer): string {
  const stringsXml = readZipEntry(data, "xl/sharedStrings.xml")?.toString("utf8") ?? "";
  const shared = [...stringsXml.matchAll(/<si[\s\S]*?<\/si>/g)].map((item) => {
    const texts = [...item[0].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((part) => part[1] ?? "");
    return texts.join("");
  });
  const sheet = readZipEntry(data, "xl/worksheets/sheet1.xml")?.toString("utf8");
  if (!sheet) return "";
  const rows: string[] = [];
  for (const row of sheet.matchAll(/<row[\s\S]*?<\/row>/g)) {
    const cells: string[] = [];
    for (const cell of row[0].matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/g)) {
      const attrs = cell[1] ?? "";
      const value = (cell[2] ?? "").match(/<v>([\s\S]*?)<\/v>/)?.[1] ?? "";
      cells.push(attrs.includes('t="s"') ? (shared[Number(value)] ?? "") : value);
    }
    if (cells.length > 0) rows.push(cells.join("\t"));
    if (rows.join("\n").length >= MAX_TEXT_PER_FILE) break;
  }
  return truncate(rows.join("\n"));
}

/** 读已上传附件：图片转多模态输入，文本/PDF/Office 提取正文注入消息 */
export async function prepareAttachmentContent(
  attachments: AttachmentView[],
  read: Reader,
): Promise<PreparedAttachmentContent> {
  const images: ImageInput[] = [];
  const blocks: string[] = [];
  let total = 0;

  for (const attachment of attachments) {
    const ext = path.extname(attachment.path).toLowerCase();
    const isImage = attachment.mime.startsWith("image/") ||
      [".png", ".jpg", ".jpeg", ".gif", ".webp"].includes(ext);
    let file: { data: Buffer; mime: string };
    try {
      file = await read(attachment.path);
    } catch {
      blocks.push(`\n\n[附件内容] ${attachment.name}：读取失败，请按路径自行读取。`);
      continue;
    }

    if (isImage) {
      if (file.data.length <= MAX_IMAGE_BYTES) {
        const mime = file.mime.startsWith("image/") ? file.mime : "image/png";
        images.push({ url: `data:${mime};base64,${file.data.toString("base64")}`, detail: "auto" });
      } else {
        blocks.push(`\n\n[附件内容] ${attachment.name}：图片超过 8MB，已跳过视觉输入。`);
      }
      continue;
    }

    let extracted = "";
    if (TEXT_EXT.has(ext) || file.mime.startsWith("text/") || file.mime === "application/json") {
      extracted = file.data.toString("utf8");
    } else if (ext === ".pdf") {
      extracted = extractPdfText(file.data);
    } else if (ext === ".docx") {
      extracted = docxText(file.data);
    } else if (ext === ".xlsx") {
      extracted = xlsxText(file.data);
    }

    if (!extracted.trim()) {
      blocks.push(`\n\n[附件内容] ${attachment.name}：暂不支持自动提取，请按路径读取。`);
      continue;
    }
    const room = Math.max(0, MAX_TOTAL_TEXT - total);
    if (room === 0) break;
    const block = `\n\n[附件内容] ${attachment.name}:\n${truncate(extracted, room)}`;
    blocks.push(block);
    total += block.length;
  }

  return { images, text: blocks.join("") };
}

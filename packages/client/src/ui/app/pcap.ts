/** pcap 报文预览的轻量解析：只解析经典的 libpcap 文件头与包记录，不依赖第三方库 */

export interface PcapPacket {
  index: number;
  seconds: number;
  microseconds: number;
  capturedLength: number;
  originalLength: number;
  /** 包数据在文件中的起始偏移 */
  offset: number;
}

export interface PcapInfo {
  format: "pcap" | "pcapng" | "unknown";
  version?: string;
  linkType?: number;
  packets: PcapPacket[];
  truncated?: boolean;
}

const MAX_PACKETS = 500;
const MAGIC_LITTLE = [0xd4, 0xc3, 0xb2, 0xa1];
const MAGIC_BIG = [0xa1, 0xb2, 0xc3, 0xd4];
const MAGIC_NANO_LITTLE = [0x4d, 0x3c, 0xb2, 0xa1];
const MAGIC_NANO_BIG = [0xa1, 0xb2, 0x3c, 0x4d];
const MAGIC_PCAPNG = [0x0a, 0x0d, 0x0d, 0x0a];

export const LINK_TYPE_NAMES: Record<number, string> = {
  0: "NULL",
  1: "Ethernet",
  101: "Raw IP",
  113: "Linux SLL",
  228: "IPv4",
  229: "IPv6",
  276: "Linux SLL2",
};

function matches(bytes: Uint8Array, magic: number[]): boolean {
  return magic.every((value, index) => bytes[index] === value);
}

/** 解析经典 pcap；pcapng 与未知格式只返回 format，供调用方回退到十六进制视图 */
export function parsePcap(bytes: Uint8Array): PcapInfo {
  if (bytes.length < 4) return { format: "unknown", packets: [] };
  if (matches(bytes, MAGIC_PCAPNG)) return { format: "pcapng", packets: [] };
  if (bytes.length < 24) return { format: "unknown", packets: [] };

  const little = matches(bytes, MAGIC_LITTLE) || matches(bytes, MAGIC_NANO_LITTLE);
  const big = matches(bytes, MAGIC_BIG) || matches(bytes, MAGIC_NANO_BIG);
  if (!little && !big) return { format: "unknown", packets: [] };

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (offset: number): number => view.getUint16(offset, little);
  const u32 = (offset: number): number => view.getUint32(offset, little);
  const packets: PcapPacket[] = [];
  let offset = 24;
  while (offset + 16 <= bytes.length && packets.length < MAX_PACKETS) {
    const seconds = u32(offset);
    const microseconds = u32(offset + 4);
    const capturedLength = u32(offset + 8);
    const originalLength = u32(offset + 12);
    const dataOffset = offset + 16;
    if (capturedLength > bytes.length - dataOffset) break;
    packets.push({
      index: packets.length + 1,
      seconds,
      microseconds,
      capturedLength,
      originalLength,
      offset: dataOffset,
    });
    offset = dataOffset + capturedLength;
  }
  return {
    format: "pcap",
    version: `${u16(4)}.${u16(6)}`,
    linkType: u32(20),
    packets,
    truncated: packets.length >= MAX_PACKETS && offset + 16 <= bytes.length,
  };
}

/** 生成十六进制 + ASCII 视图，例如 `00000000  d4 c3 ...  |....|` */
export function formatHexDump(bytes: Uint8Array, offset = 0, length = bytes.length, columns = 16): string {
  const start = Math.max(0, Math.min(offset, bytes.length));
  const end = Math.min(bytes.length, start + Math.max(0, length));
  const lines: string[] = [];
  for (let position = start; position < end; position += columns) {
    const slice = bytes.subarray(position, Math.min(position + columns, end));
    const hex = Array.from(slice)
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join(" ")
      .padEnd(columns * 3 - 1, " ");
    const ascii = Array.from(slice)
      .map((byte) => (byte >= 0x20 && byte <= 0x7e ? String.fromCharCode(byte) : "."))
      .join("");
    lines.push(position.toString(16).padStart(8, "0") + "  " + hex + "  |" + ascii + "|");
  }
  return lines.join("\n");
}

export function packetTimeText(packet: PcapPacket): string {
  const base = new Date(packet.seconds * 1000);
  const stamp = Number.isNaN(base.getTime())
    ? String(packet.seconds)
    : base.toLocaleString("zh-CN", { hour12: false });
  return stamp + "." + String(packet.microseconds).padStart(6, "0");
}

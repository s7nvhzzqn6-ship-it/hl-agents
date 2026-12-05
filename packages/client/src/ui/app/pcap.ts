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

/** 生成十六进制 + ASCII 视图；columns=8 可在半屏预览面板里完整显示 ASCII 列 */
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

/** 协议树节点；offset/length 是文件内绝对字节范围，用于与十六进制视图联动 */
export interface ProtocolField {
  label: string;
  value: string;
  offset: number;
  length: number;
  children?: ProtocolField[];
}

export interface PacketInspection {
  protocol: string;
  source: string;
  destination: string;
  info: string;
  tree: ProtocolField[];
}

export interface HexCell {
  offset: number;
  value: number;
}

export interface HexRow {
  offset: number;
  cells: HexCell[];
}

const PROTOCOL_NAMES: Record<number, string> = {
  1: "ICMP",
  6: "TCP",
  17: "UDP",
  58: "ICMPv6",
};

function hexByte(value: number, width = 2): string {
  return value.toString(16).padStart(width, "0");
}

function readU16(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! << 8) | bytes[offset + 1]!;
}

function readU32(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset]! << 24) |
      (bytes[offset + 1]! << 16) |
      (bytes[offset + 2]! << 8) |
      bytes[offset + 3]!) >>>
    0
  );
}

function macText(bytes: Uint8Array, offset: number): string {
  return Array.from(bytes.subarray(offset, offset + 6))
    .map((value) => hexByte(value))
    .join(":");
}

function ipv4Text(bytes: Uint8Array, offset: number): string {
  return Array.from(bytes.subarray(offset, offset + 4)).join(".");
}

function ipv6Text(bytes: Uint8Array, offset: number): string {
  const groups: string[] = [];
  for (let index = 0; index < 16; index += 2) groups.push(hexByte(readU16(bytes, offset + index), 4));
  return groups.join(":");
}

function field(label: string, value: string, offset: number, length: number, children?: ProtocolField[]): ProtocolField {
  return { label, value, offset, length, children };
}

/** 解析单包的应用层摘要与协议树，供 Wireshark 风格三窗格展示 */
export function inspectPacket(bytes: Uint8Array, packet: PcapPacket, linkType?: number): PacketInspection {
  const start = packet.offset;
  const end = Math.min(bytes.length, start + packet.capturedLength);
  const tree: ProtocolField[] = [
    field(
      `Frame ${packet.index}: ${packet.capturedLength} bytes on wire`,
      "",
      start,
      packet.capturedLength,
      [
        field("捕获长度", `${packet.capturedLength} bytes`, start, 0),
        field("原始长度", `${packet.originalLength} bytes`, start, 0),
      ],
    ),
  ];
  let protocol = "DATA";
  let source = "—";
  let destination = "—";
  let info = `Len=${packet.capturedLength}`;
  let payloadOffset = start;
  let etherType = 0;

  if (linkType === 1 && end - start >= 14) {
    etherType = readU16(bytes, start + 12);
    const destinationMac = macText(bytes, start);
    const sourceMac = macText(bytes, start + 6);
    tree.push(
      field("Ethernet II", `Src: ${sourceMac}, Dst: ${destinationMac}`, start, 14, [
        field("Destination", destinationMac, start, 6),
        field("Source", sourceMac, start + 6, 6),
        field("Type", `0x${hexByte(etherType >> 8)}${hexByte(etherType & 0xff)}`, start + 12, 2),
      ]),
    );
    payloadOffset = start + 14;
    if (etherType === 0x8100 && end - payloadOffset >= 4) {
      const vlan = readU16(bytes, payloadOffset) & 0x0fff;
      etherType = readU16(bytes, payloadOffset + 2);
      tree.push(field("802.1Q Virtual LAN", `ID: ${vlan}`, payloadOffset, 4, [field("ID", String(vlan), payloadOffset, 2)]));
      payloadOffset += 4;
    }
  } else if ((linkType === 101 || linkType === 228) && end - start >= 20) {
    etherType = 0x0800;
  } else if (linkType === 113 && end - start >= 16) {
    etherType = readU16(bytes, start + 14);
    payloadOffset = start + 16;
    tree.push(field("Linux cooked capture", `Protocol: 0x${hexByte(etherType >> 8)}${hexByte(etherType & 0xff)}`, start, 16));
  }

  if (etherType === 0x0800 && end - payloadOffset >= 20) {
    const ipv4Offset = payloadOffset;
    const version = bytes[ipv4Offset]! >> 4;
    const headerLength = (bytes[ipv4Offset]! & 0x0f) * 4;
    const innerProtocol = bytes[ipv4Offset + 9]!;
    const src = ipv4Text(bytes, ipv4Offset + 12);
    const dst = ipv4Text(bytes, ipv4Offset + 16);
    source = src;
    destination = dst;
    protocol = PROTOCOL_NAMES[innerProtocol] ?? `IPv4/${innerProtocol}`;
    info = `${src} → ${dst}`;
    tree.push(
      field("Internet Protocol Version 4", `Src: ${src}, Dst: ${dst}`, ipv4Offset, headerLength, [
        field("Version", String(version), ipv4Offset, 1),
        field("Header Length", `${headerLength} bytes`, ipv4Offset, 1),
        field("Total Length", `${readU16(bytes, ipv4Offset + 2)} bytes`, ipv4Offset + 2, 2),
        field("Identification", `0x${hexByte(readU16(bytes, ipv4Offset + 4), 4)}`, ipv4Offset + 4, 2),
        field("Time to Live", String(bytes[ipv4Offset + 8]), ipv4Offset + 8, 1),
        field("Protocol", `${innerProtocol} (${protocol})`, ipv4Offset + 9, 1),
        field("Header Checksum", `0x${hexByte(readU16(bytes, ipv4Offset + 10), 4)}`, ipv4Offset + 10, 2),
        field("Source Address", src, ipv4Offset + 12, 4),
        field("Destination Address", dst, ipv4Offset + 16, 4),
      ]),
    );
    payloadOffset = ipv4Offset + headerLength;

    if (innerProtocol === 6 && end - payloadOffset >= 20) {
      const tcpOffset = payloadOffset;
      const sport = readU16(bytes, tcpOffset);
      const dport = readU16(bytes, tcpOffset + 2);
      const seq = readU32(bytes, tcpOffset + 4);
      const ack = readU32(bytes, tcpOffset + 8);
      const tcpHeader = (bytes[tcpOffset + 12]! >> 4) * 4;
      const flagsByte = bytes[tcpOffset + 13]!;
      const flags = [
        [0x01, "FIN"],
        [0x02, "SYN"],
        [0x04, "RST"],
        [0x08, "PSH"],
        [0x10, "ACK"],
        [0x20, "URG"],
        [0x40, "ECE"],
        [0x80, "CWR"],
      ]
        .filter(([bit]) => (flagsByte & (bit as number)) !== 0)
        .map(([, name]) => name as string);
      source = `${src}:${sport}`;
      destination = `${dst}:${dport}`;
      info = `${sport} → ${dport} [${flags.join(", ")}] Seq=${seq} Ack=${ack} Win=${readU16(bytes, tcpOffset + 14)} Len=${Math.max(0, end - tcpOffset - tcpHeader)}`;
      tree.push(
        field("Transmission Control Protocol", `${sport} → ${dport}`, tcpOffset, tcpHeader, [
          field("Source Port", String(sport), tcpOffset, 2),
          field("Destination Port", String(dport), tcpOffset + 2, 2),
          field("Sequence Number", String(seq), tcpOffset + 4, 4),
          field("Acknowledgment Number", String(ack), tcpOffset + 8, 4),
          field("Header Length", `${tcpHeader} bytes`, tcpOffset + 12, 1),
          field("Flags", flags.join(", ") || "none", tcpOffset + 13, 1),
          field("Window", String(readU16(bytes, tcpOffset + 14)), tcpOffset + 14, 2),
          field("Checksum", `0x${hexByte(readU16(bytes, tcpOffset + 16), 4)}`, tcpOffset + 16, 2),
        ]),
      );
    } else if (innerProtocol === 17 && end - payloadOffset >= 8) {
      const udpOffset = payloadOffset;
      const sport = readU16(bytes, udpOffset);
      const dport = readU16(bytes, udpOffset + 2);
      const length = readU16(bytes, udpOffset + 4);
      source = `${src}:${sport}`;
      destination = `${dst}:${dport}`;
      info = `${sport} → ${dport} Len=${Math.max(0, length - 8)}`;
      tree.push(
        field("User Datagram Protocol", `${sport} → ${dport}`, udpOffset, 8, [
          field("Source Port", String(sport), udpOffset, 2),
          field("Destination Port", String(dport), udpOffset + 2, 2),
          field("Length", `${length} bytes`, udpOffset + 4, 2),
          field("Checksum", `0x${hexByte(readU16(bytes, udpOffset + 6), 4)}`, udpOffset + 6, 2),
        ]),
      );
    } else if (innerProtocol === 1 && end - payloadOffset >= 8) {
      const icmpOffset = payloadOffset;
      const type = bytes[icmpOffset]!;
      const code = bytes[icmpOffset + 1]!;
      const echo = type === 8 || type === 0;
      info = echo
        ? `Echo (ping) ${type === 8 ? "request" : "reply"} id=0x${hexByte(readU16(bytes, icmpOffset + 4), 4)} seq=${readU16(bytes, icmpOffset + 6)}`
        : `Type=${type} Code=${code}`;
      tree.push(
        field("Internet Control Message Protocol", info, icmpOffset, Math.max(8, end - icmpOffset), [
          field("Type", String(type), icmpOffset, 1),
          field("Code", String(code), icmpOffset + 1, 1),
          field("Checksum", `0x${hexByte(readU16(bytes, icmpOffset + 2), 4)}`, icmpOffset + 2, 2),
          ...(echo
            ? [
                field("Identifier", `0x${hexByte(readU16(bytes, icmpOffset + 4), 4)}`, icmpOffset + 4, 2),
                field("Sequence Number", String(readU16(bytes, icmpOffset + 6)), icmpOffset + 6, 2),
              ]
            : []),
        ]),
      );
    }
  } else if (etherType === 0x86dd && end - payloadOffset >= 40) {
    const ipv6Offset = payloadOffset;
    const src = ipv6Text(bytes, ipv6Offset + 8);
    const dst = ipv6Text(bytes, ipv6Offset + 24);
    const nextHeader = bytes[ipv6Offset + 6]!;
    source = src;
    destination = dst;
    protocol = PROTOCOL_NAMES[nextHeader] ?? `IPv6/${nextHeader}`;
    info = `${src} → ${dst}`;
    tree.push(
      field("Internet Protocol Version 6", `Src: ${src}, Dst: ${dst}`, ipv6Offset, 40, [
        field("Payload Length", `${readU16(bytes, ipv6Offset + 4)} bytes`, ipv6Offset + 4, 2),
        field("Next Header", `${nextHeader} (${protocol})`, ipv6Offset + 6, 1),
        field("Source Address", src, ipv6Offset + 8, 16),
        field("Destination Address", dst, ipv6Offset + 24, 16),
      ]),
    );
  } else if (etherType === 0x0806 && end - payloadOffset >= 28) {
    const arpOffset = payloadOffset;
    const opcode = readU16(bytes, arpOffset + 6);
    const senderMac = macText(bytes, arpOffset + 8);
    const senderIp = ipv4Text(bytes, arpOffset + 14);
    const targetMac = macText(bytes, arpOffset + 18);
    const targetIp = ipv4Text(bytes, arpOffset + 24);
    protocol = "ARP";
    source = senderIp;
    destination = targetIp;
    info = `${opcode === 1 ? "Request" : "Reply"} ${senderIp} → ${targetIp}`;
    tree.push(
      field("Address Resolution Protocol", info, arpOffset, 28, [
        field("Opcode", opcode === 1 ? "request (1)" : "reply (2)", arpOffset + 6, 2),
        field("Sender MAC", senderMac, arpOffset + 8, 6),
        field("Sender IP", senderIp, arpOffset + 14, 4),
        field("Target MAC", targetMac, arpOffset + 18, 6),
        field("Target IP", targetIp, arpOffset + 24, 4),
      ]),
    );
  }

  return { protocol, source, destination, info, tree };
}

/** 按指定列数生成十六进制行，供逐字节高亮渲染 */
export function hexRows(bytes: Uint8Array, offset = 0, length = bytes.length, columns = 8): HexRow[] {
  const start = Math.max(0, Math.min(offset, bytes.length));
  const end = Math.min(bytes.length, start + Math.max(0, length));
  const rows: HexRow[] = [];
  for (let position = start; position < end; position += columns) {
    const cells: HexCell[] = [];
    for (let index = 0; index < columns && position + index < end; index += 1) {
      const at = position + index;
      cells.push({ offset: at, value: bytes[at]! });
    }
    rows.push({ offset: position, cells });
  }
  return rows;
}

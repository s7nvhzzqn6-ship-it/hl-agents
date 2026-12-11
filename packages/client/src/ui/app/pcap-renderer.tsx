import { useEffect, useMemo, useState } from "react";
import { api } from "../../core/index.ts";
import { DownloadIcon } from "../icons.tsx";
import type { ArtifactRef } from "./artifacts.ts";
import type { ArtifactRendererProps } from "./artifact-renderer-types.ts";
import { formatBytes } from "./helpers.ts";
import {
  LINK_TYPE_NAMES,
  formatHexDump,
  hexRows,
  inspectPacket,
  packetTimeText,
  parsePcap,
  type ProtocolField,
} from "./pcap.ts";

interface HighlightRange {
  start: number;
  length: number;
}

function fieldKey(entry: ProtocolField, index: number, depth: number): string {
  return `${depth}:${index}:${entry.offset}:${entry.label}`;
}

/** Wireshark 风格协议树：点击字段高亮对应字节范围 */
function ProtocolTree({
  fields,
  depth,
  zoom,
  expanded,
  onToggle,
  onHighlight,
}: {
  fields: ProtocolField[];
  depth: number;
  zoom: number;
  expanded: Set<string>;
  onToggle: (key: string) => void;
  onHighlight: (range: HighlightRange) => void;
}) {
  return (
    <>
      {fields.map((entry, index) => {
        const key = fieldKey(entry, index, depth);
        const children = entry.children ?? [];
        const open = expanded.has(key);
        return (
          <div key={key}>
            <button
              type="button"
              onClick={() => {
                if (children.length > 0) onToggle(key);
                if (entry.length > 0) onHighlight({ start: entry.offset, length: entry.length });
              }}
              className="flex w-full items-center gap-1 py-0.5 pr-2 text-left hover:bg-black/[0.04]"
              style={{ paddingLeft: 8 + depth * 14, fontSize: `${11 * zoom}px` }}
              title={`${entry.label}${entry.value ? ": " + entry.value : ""}`}
            >
              <span className="w-3 shrink-0 text-zinc-400">{children.length > 0 ? (open ? "▾" : "▸") : "·"}</span>
              <span className="shrink-0 text-zinc-700">{entry.label}</span>
              {entry.value ? <span className="truncate text-zinc-500">: {entry.value}</span> : null}
            </button>
            {children.length > 0 && open ? (
              <ProtocolTree
                fields={children}
                depth={depth + 1}
                zoom={zoom}
                expanded={expanded}
                onToggle={onToggle}
                onHighlight={onHighlight}
              />
            ) : null}
          </div>
        );
      })}
    </>
  );
}

/** 十六进制 / ASCII 视图：每个字节都可点击选中，与协议树联动 */
function HexView({
  bytes,
  offset,
  length,
  zoom,
  highlight,
  onHighlight,
}: {
  bytes: Uint8Array;
  offset: number;
  length: number;
  zoom: number;
  highlight: HighlightRange | null;
  onHighlight: (range: HighlightRange) => void;
}) {
  const rows = useMemo(() => hexRows(bytes, offset, length, 8), [bytes, offset, length]);
  return (
    <div
      className="thin-scroll min-h-0 flex-1 overflow-auto px-3 py-2 font-mono leading-5"
      style={{ fontSize: `${11 * zoom}px` }}
    >
      {rows.map((row) => (
        <div key={row.offset} className="flex gap-3 whitespace-nowrap">
          <span className="shrink-0 text-zinc-400">{row.offset.toString(16).padStart(8, "0")}</span>
          <span className="flex shrink-0 gap-[3px]">
            {row.cells.map((cell) => {
              const active =
                highlight !== null &&
                cell.offset >= highlight.start &&
                cell.offset < highlight.start + highlight.length;
              return (
                <button
                  key={cell.offset}
                  type="button"
                  tabIndex={-1}
                  onClick={() => onHighlight({ start: cell.offset, length: 1 })}
                  className={
                    "w-[1.7em] rounded-sm text-center " +
                    (active ? "bg-amber-200 text-zinc-900" : "text-zinc-700 hover:bg-black/[0.05]")
                  }
                >
                  {cell.value.toString(16).padStart(2, "0")}
                </button>
              );
            })}
          </span>
          <span className="text-zinc-600">
            |{row.cells.map((cell) => (cell.value >= 0x20 && cell.value <= 0x7e ? String.fromCharCode(cell.value) : ".")).join("")}|
          </span>
        </div>
      ))}
    </div>
  );
}

/** pcap 报文：Wireshark 风格包列表 + 协议树 + 十六进制视图 */

function PcapContent({ file, zoom }: { file: ArtifactRef; zoom: number }) {
  const url = api.workspaceContentUrl(file.botId, file.path);
  const [raw, setRaw] = useState<Uint8Array | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState(0);
  const [filter, setFilter] = useState("");
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [highlight, setHighlight] = useState<HighlightRange | null>(null);

  const info = useMemo(() => (raw ? parsePcap(raw) : null), [raw]);
  const inspections = useMemo(
    () =>
      info?.format === "pcap" && raw
        ? info.packets.map((packet) => inspectPacket(raw, packet, info.linkType))
        : [],
    [info, raw],
  );
  const filtered = useMemo(() => {
    const query = filter.trim().toLowerCase();
    if (!query) return inspections.map((_, index) => index);
    return inspections
      .map((entry, index) => ({ entry, index }))
      .filter(({ entry }) =>
        [entry.protocol, entry.source, entry.destination, entry.info].some((value) =>
          value.toLowerCase().includes(query),
        ),
      )
      .map(({ index }) => index);
  }, [inspections, filter]);
  const visibleSelected = filtered.includes(selected) ? selected : (filtered[0] ?? 0);

  useEffect(() => {
    const firstLevel = (inspections[visibleSelected]?.tree ?? []).map((entry, index) => fieldKey(entry, index, 0));
    setExpanded(new Set(firstLevel));
    setHighlight(null);
  }, [inspections, visibleSelected]);

  useEffect(() => {
    let alive = true;
    setRaw(null);
    setError(null);
    setSelected(0);
    fetch(url, { credentials: "same-origin" })
      .then((response) => {
        if (!response.ok) throw new Error("HTTP " + response.status);
        return response.arrayBuffer();
      })
      .then((buffer) => {
        if (alive) setRaw(new Uint8Array(buffer));
      })
      .catch((caught: unknown) => {
        if (alive) setError(caught instanceof Error ? caught.message : String(caught));
      });
    return () => {
      alive = false;
    };
  }, [url]);

  if (error) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center">
        <p className="text-[12px] text-rose-600">读取失败：{error}</p>
        <a href={file.url} download={file.name} className="rounded-lg border border-black/10 px-3 py-1.5 text-[12px] text-zinc-600 hover:bg-black/[0.04]">
          改为下载
        </a>
      </div>
    );
  }
  if (!raw) {
    return <div className="flex h-full items-center justify-center text-[12px] text-zinc-400">正在读取报文…</div>;
  }

  if (!info || info.format !== "pcap") {
    return (
      <div className="flex h-full min-h-0 flex-col">
        <p className="shrink-0 border-b px-3 py-2 text-[12px] text-zinc-500">
          {info?.format === "pcapng"
            ? "pcapng 格式暂只提供十六进制视图"
            : "未识别的报文格式，以下为十六进制视图"}
        </p>
        <pre
          className="thin-scroll min-h-0 flex-1 overflow-auto px-4 py-3 font-mono leading-5"
          style={{ fontSize: `${11 * zoom}px` }}
        >
          {formatHexDump(raw, 0, 8192, 8)}
        </pre>
      </div>
    );
  }

  const link = info.linkType === undefined ? "未知" : LINK_TYPE_NAMES[info.linkType] ?? String(info.linkType);
  const packet = info.packets[visibleSelected] ?? null;
  const inspection = inspections[visibleSelected] ?? null;
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1 border-b bg-[#fbfbfa] px-4 py-2 text-[12px] text-zinc-600">
        <span className="font-medium text-zinc-800">PCAP{info.version ? " " + info.version : ""}</span>
        <span>链路：{link}</span>
        <span>
          共 {info.packets.length} 个包{info.truncated ? "（仅显示前 500 个）" : ""}
        </span>
        <span className="text-zinc-400">{formatBytes(raw.length)}</span>
      </div>
      <div className="flex shrink-0 items-center gap-2 border-b bg-white px-3 py-1.5">
        <input
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
          placeholder="显示过滤器：协议 / 地址 / 端口 / 摘要"
          aria-label="显示过滤器"
          className="min-w-0 flex-1 rounded-lg border border-black/10 px-2 py-1 text-[12px] text-zinc-700 outline-none placeholder:text-zinc-400 focus:border-zinc-400"
        />
        <span className="shrink-0 text-[11.5px] tabular-nums text-zinc-400">
          {filtered.length}/{info.packets.length}
        </span>
      </div>
      {filtered.length > 0 ? (
        <>
          <div className="flex max-h-[32%] min-h-0 flex-[0.85] flex-col border-b">
            <table className="w-full table-fixed border-collapse text-left" style={{ fontSize: `${10 * zoom}px` }}>
              <colgroup>
                <col style={{ width: "8%" }} />
                <col style={{ width: "18%" }} />
                <col style={{ width: "15%" }} />
                <col style={{ width: "15%" }} />
                <col style={{ width: "10%" }} />
                <col style={{ width: "8%" }} />
                <col style={{ width: "26%" }} />
              </colgroup>
              <thead className="sticky top-0 z-10 bg-[#fafafa] text-zinc-500">
                <tr>
                  <th className="px-2 py-1 font-medium">No.</th>
                  <th className="px-2 py-1 font-medium">Time</th>
                  <th className="px-2 py-1 font-medium">Source</th>
                  <th className="px-2 py-1 font-medium">Destination</th>
                  <th className="px-2 py-1 font-medium">Protocol</th>
                  <th className="px-2 py-1 text-right font-medium">Length</th>
                  <th className="px-2 py-1 font-medium">Info</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((index) => {
                  const item = info.packets[index]!;
                  const entry = inspections[index]!;
                  return (
                    // unslop-anything-ignore clickable-div
                    <tr
                      key={index}
                      tabIndex={0}
                      aria-current={index === visibleSelected ? "true" : undefined}
                      onClick={() => setSelected(index)}
                      onKeyDown={(event) => {
                        if (event.key !== "Enter" && event.key !== " ") return;
                        event.preventDefault();
                        setSelected(index);
                      }}
                      className={
                        "cursor-pointer border-t border-black/[0.04] " +
                        (index === visibleSelected
                          ? "bg-zinc-900/[0.07] text-zinc-900"
                          : "text-zinc-600 hover:bg-black/[0.03] focus-visible:bg-black/[0.05]")
                      }
                    >
                      <td className="px-2 py-1 tabular-nums">{item.index}</td>
                      <td className="truncate px-2 py-1 tabular-nums" title={packetTimeText(item)}>{packetTimeText(item)}</td>
                      <td className="truncate px-2 py-1" title={entry.source}>{entry.source}</td>
                      <td className="truncate px-2 py-1" title={entry.destination}>{entry.destination}</td>
                      <td className="px-2 py-1 text-zinc-500">{entry.protocol}</td>
                      <td className="px-2 py-1 text-right tabular-nums">{item.capturedLength}</td>
                      <td className="truncate px-2 py-1 text-zinc-500" title={entry.info}>{entry.info}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="flex min-h-0 flex-[1.3] flex-col border-b">
            <div className="flex shrink-0 items-center gap-2 border-b bg-[#fbfbfa] px-3 py-1 text-[11.5px] text-zinc-500">
              <span>协议详情</span>
              <span className="ml-auto">{highlight ? `已选 ${highlight.length} 字节` : "点击字段高亮字节"}</span>
            </div>
            <div className="thin-scroll min-h-0 flex-1 overflow-auto py-1">
              {inspection ? (
                <ProtocolTree
                  fields={inspection.tree}
                  depth={0}
                  zoom={zoom}
                  expanded={expanded}
                  onToggle={(key) =>
                    setExpanded((current) => {
                      const next = new Set(current);
                      if (next.has(key)) next.delete(key);
                      else next.add(key);
                      return next;
                    })
                  }
                  onHighlight={setHighlight}
                />
              ) : null}
            </div>
          </div>
          <div className="flex min-h-0 flex-1 flex-col">
            <div className="flex shrink-0 items-center gap-2 border-b bg-[#fbfbfa] px-3 py-1 text-[11.5px] text-zinc-500">
              <span>第 {packet?.index} 个包 · 十六进制 / ASCII</span>
              <span className="ml-auto tabular-nums">
                捕获 {packet?.capturedLength} B / 原始 {packet?.originalLength} B
              </span>
            </div>
            {packet ? (
              <HexView
                bytes={raw}
                offset={packet.offset}
                length={packet.capturedLength}
                zoom={zoom}
                highlight={highlight}
                onHighlight={setHighlight}
              />
            ) : null}
          </div>
        </>
      ) : (
        <div className="flex h-full items-center justify-center text-[12px] text-zinc-400">
          没有匹配的报文记录
        </div>
      )}
    </div>
  );
}

export function PcapRenderer(props: ArtifactRendererProps) {
  return <PcapContent file={props.file} zoom={props.zoom} />;
}

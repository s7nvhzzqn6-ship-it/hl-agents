import { useEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import rehypeHighlight from "rehype-highlight";
import remarkGfm from "remark-gfm";
import { api } from "../core/index.ts";
import {
  CheckIcon,
  CopyIcon,
  DownloadIcon,
  FileTextIcon,
  PlusIcon,
  XIcon,
} from "./icons.tsx";
import {
  artifactIsJson,
  artifactIsMarkdown,
  artifactKind,
  artifactKindLabel,
  type ArtifactKind,
} from "./app/artifact-kinds.ts";
import { artifactKey, type ArtifactRef } from "./app/artifacts.ts";
import { formatBytes } from "./app/helpers.ts";
import {
  LINK_TYPE_NAMES,
  formatHexDump,
  hexRows,
  inspectPacket,
  packetTimeText,
  parsePcap,
  type ProtocolField,
} from "./app/pcap.ts";

const WIDTH_KEY = "hl.artifact.panel.width";
const ZOOM_KEY = "hl.artifact.panel.zoom";
const MIN_WIDTH = 360;
const MIN_CHAT_WIDTH = 380;
const ZOOM_MIN = 0.6;
const ZOOM_MAX = 2.5;

function maxPanelWidth(reserved: number): number {
  return Math.max(MIN_WIDTH, window.innerWidth - reserved - MIN_CHAT_WIDTH);
}

function clampWidth(value: number, reserved: number): number {
  return Math.max(MIN_WIDTH, Math.min(value, maxPanelWidth(reserved)));
}

function defaultWidth(reserved: number): number {
  return clampWidth(Math.round((window.innerWidth - reserved) * 0.5), reserved);
}

function readWidth(reserved: number): number {
  try {
    const raw = localStorage.getItem(WIDTH_KEY);
    if (!raw) return defaultWidth(reserved);
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? clampWidth(parsed, reserved) : defaultWidth(reserved);
  } catch {
    return defaultWidth(reserved);
  }
}

function persistWidth(value: number): void {
  try {
    localStorage.setItem(WIDTH_KEY, String(value));
  } catch {
    // 存储不可用时只在本次会话生效
  }
}

function clampZoom(value: number): number {
  return Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, Number(value.toFixed(2))));
}

function readZoom(): number {
  try {
    const raw = localStorage.getItem(ZOOM_KEY);
    if (!raw) return 1;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? clampZoom(parsed) : 1;
  } catch {
    return 1;
  }
}

function persistZoom(value: number): void {
  try {
    localStorage.setItem(ZOOM_KEY, String(value));
  } catch {
    // 存储不可用时只在本次会话生效
  }
}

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
        <a href={file.url} download={file.name} className="rounded-lg border border-black/10 px-3 py-1.5 text-[11px] text-zinc-600 hover:bg-black/[0.04]">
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
        <p className="shrink-0 border-b px-3 py-2 text-[11px] text-zinc-500">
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
      <div className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1 border-b bg-[#fbfbfa] px-4 py-2 text-[11px] text-zinc-600">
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
          className="min-w-0 flex-1 rounded-lg border border-black/10 px-2 py-1 text-[11px] text-zinc-700 outline-none placeholder:text-zinc-400 focus:border-zinc-400"
        />
        <span className="shrink-0 text-[10px] tabular-nums text-zinc-400">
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
                    <tr
                      key={index}
                      onClick={() => setSelected(index)}
                      className={
                        "cursor-pointer border-t border-black/[0.04] " +
                        (index === visibleSelected
                          ? "bg-zinc-900/[0.07] text-zinc-900"
                          : "text-zinc-600 hover:bg-black/[0.03]")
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
            <div className="flex shrink-0 items-center gap-2 border-b bg-[#fbfbfa] px-3 py-1 text-[10px] text-zinc-500">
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
            <div className="flex shrink-0 items-center gap-2 border-b bg-[#fbfbfa] px-3 py-1 text-[10px] text-zinc-500">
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

/** 按类型渲染产物正文，zoom/wrap 由面板底部工具栏统一控制 */
function ArtifactContent({
  file,
  zoom,
  wrap,
}: {
  file: ArtifactRef;
  zoom: number;
  wrap: boolean;
}) {
  const kind = artifactKind(file);
  const url = api.workspaceContentUrl(file.botId, file.path);
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (kind !== "text") {
      setText(null);
      setError(null);
      return;
    }
    let alive = true;
    setText(null);
    setError(null);
    void api
      .workspaceText(file.botId, file.path)
      .then((value) => {
        if (alive) setText(value);
      })
      .catch((caught: unknown) => {
        if (alive) setError(caught instanceof Error ? caught.message : String(caught));
      });
    return () => {
      alive = false;
    };
  }, [file.botId, file.path, kind]);

  if (kind === "pcap") {
    return <PcapContent file={file} zoom={zoom} />;
  }

  if (kind === "image") {
    return (
      <div className="thin-scroll h-full overflow-auto bg-[#f6f6f5] p-6">
        <div className="flex min-h-full items-center justify-center">
          <img src={url} alt={file.name} style={{ transform: `scale(${zoom})` }} className="max-h-full max-w-full object-contain shadow-sm" />
        </div>
      </div>
    );
  }

  if (kind === "html") {
    return <iframe src={url} title={file.name} sandbox="allow-scripts" className="h-full w-full border-0 bg-white" />;
  }

  if (kind === "pdf") {
    return <iframe src={url} title={file.name} className="h-full w-full border-0 bg-white" />;
  }

  if (kind === "text") {
    if (error) {
      return (
        <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center">
          <p className="text-[12px] text-rose-600">读取失败：{error}</p>
          <a href={file.url} download={file.name} className="rounded-lg border border-black/10 px-3 py-1.5 text-[11px] text-zinc-600 hover:bg-black/[0.04]">
            改为下载
          </a>
        </div>
      );
    }
    if (text === null) {
      return <div className="flex h-full items-center justify-center text-[12px] text-zinc-400">正在读取文件…</div>;
    }
    let body = text;
    if (artifactIsJson(file)) {
      try {
        body = JSON.stringify(JSON.parse(text), null, 2);
      } catch {
        // 非法 JSON 保持原样展示
      }
    }
    if (artifactIsMarkdown(file)) {
      return (
        <div
          className="markdown thin-scroll h-full overflow-auto px-6 py-5"
          style={{ fontSize: `${13 * zoom}px` }}
        >
          <ReactMarkdown
            remarkPlugins={[remarkGfm]}
            rehypePlugins={[[rehypeHighlight, { detect: false, ignoreMissing: true }]]}
          >
            {body}
          </ReactMarkdown>
        </div>
      );
    }
    return (
      <pre
        className="thin-scroll h-full overflow-auto px-5 py-4 font-mono leading-7 text-zinc-800"
        style={{
          fontSize: `${12 * zoom}px`,
          whiteSpace: wrap ? "pre-wrap" : "pre",
          overflowWrap: wrap ? "anywhere" : "normal",
        }}
      >
        {body}
      </pre>
    );
  }

  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
      <FileTextIcon size={30} />
      <p className="text-[12px] text-zinc-600">这类文件暂不支持在线预览</p>
      <a
        href={file.url}
        download={file.name}
        className="inline-flex items-center gap-1.5 rounded-lg bg-zinc-900 px-3 py-1.5 text-[11px] text-white hover:bg-zinc-700"
      >
        <DownloadIcon size={12} />
        下载文件
      </a>
    </div>
  );
}

const ZOOMABLE: ArtifactKind[] = ["image", "text", "pcap"];

/** 与聊天区分栏的产物预览面板：可拖拽分隔条、多 Tab、按类型展示、统一缩放 */
export function ArtifactPanel({
  files,
  allFiles,
  activeKey,
  onSelect,
  onCloseTab,
  onAdd,
  onClose,
  reservedWidth = 0,
}: {
  files: ArtifactRef[];
  allFiles: ArtifactRef[];
  activeKey: string | null;
  onSelect: (key: string) => void;
  onCloseTab: (key: string) => void;
  onAdd: (file: ArtifactRef) => void;
  onClose: () => void;
  /** 左侧导航占用的宽度，用于保证聊天区始终可用 */
  reservedWidth?: number;
}) {
  const [width, setWidth] = useState<number>(() => readWidth(reservedWidth));
  const [zoom, setZoom] = useState<number>(readZoom);
  const [wrap, setWrap] = useState(true);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [resizing, setResizing] = useState(false);
  const [narrow, setNarrow] = useState(() => window.innerWidth < 768);
  const [copied, setCopied] = useState(false);
  const widthRef = useRef(width);
  widthRef.current = width;
  const reservedRef = useRef(reservedWidth);
  reservedRef.current = reservedWidth;
  const pickerRef = useRef(pickerOpen);
  pickerRef.current = pickerOpen;
  const contentRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onResize = (): void => {
      setNarrow(window.innerWidth < 768);
      setWidth((current) => clampWidth(current, reservedRef.current));
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  useEffect(() => {
    setWidth((current) => clampWidth(current, reservedWidth));
  }, [reservedWidth]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      if (pickerRef.current) setPickerOpen(false);
      else onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  useEffect(() => {
    const element = contentRef.current;
    if (!element) return;
    const onWheel = (event: WheelEvent): void => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      setZoom((current) => clampZoom(current + (event.deltaY < 0 ? 0.08 : -0.08)));
    };
    element.addEventListener("wheel", onWheel, { passive: false });
    return () => element.removeEventListener("wheel", onWheel);
  }, []);

  useEffect(() => {
    persistZoom(zoom);
  }, [zoom]);

  function startResize(event: React.PointerEvent<HTMLDivElement>): void {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    const startX = event.clientX;
    const startWidth = widthRef.current;
    let next = startWidth;
    setResizing(true);
    const onMove = (moveEvent: PointerEvent): void => {
      next = clampWidth(startWidth - (moveEvent.clientX - startX), reservedRef.current);
      setWidth(next);
    };
    const onUp = (): void => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      document.body.style.userSelect = "";
      setResizing(false);
      persistWidth(next);
    };
    document.body.style.userSelect = "none";
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  }

  function nudgeWidth(delta: number): void {
    const next = clampWidth(widthRef.current + delta, reservedRef.current);
    widthRef.current = next;
    setWidth(next);
    persistWidth(next);
  }

  function changeZoom(value: number): void {
    setZoom(clampZoom(value));
  }

  async function copyText(): Promise<void> {
    if (!activeFile) return;
    try {
      const value = await api.workspaceText(activeFile.botId, activeFile.path);
      await navigator.clipboard.writeText(value);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  }

  const activeFile = files.find((file) => artifactKey(file) === activeKey) ?? files[0] ?? null;
  const activeKind = activeFile ? artifactKind(activeFile) : null;
  const showZoom = activeKind !== null && ZOOMABLE.includes(activeKind);
  const iconButton =
    "flex h-7 w-7 items-center justify-center rounded-lg text-zinc-500 transition hover:bg-black/[0.06] hover:text-zinc-900";

  return (
    <section
      data-testid="artifact-window"
      aria-label="产物预览"
      className="relative flex h-full shrink-0 flex-col border-l border-black/[0.08] bg-white"
      style={{ width: narrow ? "100%" : width }}
    >
      {!narrow ? (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="拖动调整产物预览宽度"
          aria-valuenow={width}
          aria-valuemin={MIN_WIDTH}
          aria-valuemax={maxPanelWidth(reservedWidth)}
          tabIndex={0}
          title="拖动调整宽度，双击恢复默认"
          onPointerDown={startResize}
          onDoubleClick={() => nudgeWidth(defaultWidth(reservedWidth) - widthRef.current)}
          onKeyDown={(event) => {
            if (event.key === "ArrowLeft") {
              event.preventDefault();
              nudgeWidth(16);
            } else if (event.key === "ArrowRight") {
              event.preventDefault();
              nudgeWidth(-16);
            }
          }}
          className="group absolute inset-y-0 -left-1 z-20 w-2 cursor-col-resize touch-none focus:outline-none"
        >
          <span
            className={
              "pointer-events-none absolute inset-y-0 left-1/2 w-px -translate-x-1/2 transition-colors " +
              (resizing ? "bg-black/30" : "bg-transparent group-hover:bg-black/20 group-focus-visible:bg-black/20")
            }
          />
        </div>
      ) : null}

      <header className="shrink-0 border-b border-black/[0.06] bg-[#fbfbfa]">
        <div className="flex items-center gap-1 px-2 pt-1.5">
          <div className="thin-scroll flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
            {files.map((file) => {
              const key = artifactKey(file);
              const active = key === (activeFile ? artifactKey(activeFile) : null);
              return (
                <div
                  key={key}
                  className={
                    "group flex h-7 shrink-0 items-center gap-1 rounded-t-lg border-b-2 px-2 text-[11px] " +
                    (active
                      ? "border-zinc-800 bg-white font-medium text-zinc-900"
                      : "border-transparent text-zinc-500 hover:bg-black/[0.04]")
                  }
                >
                  <button type="button" onClick={() => onSelect(key)} className="flex min-w-0 items-center gap-1.5">
                    <FileTextIcon size={12} />
                    <span className="max-w-[150px] truncate">{file.name}</span>
                  </button>
                  <button
                    type="button"
                    aria-label={"关闭 " + file.name}
                    onClick={() => onCloseTab(key)}
                    className="rounded p-0.5 text-zinc-400 hover:bg-black/[0.06] hover:text-zinc-800"
                  >
                    <XIcon size={10} />
                  </button>
                </div>
              );
            })}
          </div>
          <button
            type="button"
            className={iconButton + " shrink-0"}
            title="添加产物"
            aria-label="添加产物"
            onClick={() => setPickerOpen((value) => !value)}
          >
            <PlusIcon size={13} />
          </button>
          <div className="relative shrink-0">
            <button type="button" className={iconButton} title="关闭产物预览" aria-label="关闭产物预览" onClick={onClose}>
              <XIcon size={14} />
            </button>
            {pickerOpen ? (
              <div className="thin-scroll absolute right-0 top-full z-10 mt-1 max-h-64 w-72 overflow-auto rounded-xl border border-black/[0.08] bg-white p-1.5 shadow-xl">
                {allFiles.length === 0 ? (
                  <p className="px-2 py-3 text-center text-[11px] text-zinc-400">当前会话还没有产物</p>
                ) : (
                  allFiles.map((file) => {
                    const key = artifactKey(file);
                    return (
                      <button
                        type="button"
                        key={key}
                        onClick={() => {
                          onAdd(file);
                          setPickerOpen(false);
                        }}
                        className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-black/[0.04]"
                      >
                        <FileTextIcon size={13} />
                        <span className="min-w-0 flex-1 truncate text-[11px] text-zinc-700">{file.path}</span>
                        <span className="shrink-0 text-[10px] text-zinc-400">
                          {artifactKindLabel[artifactKind(file)]}
                          {file.size !== undefined ? " · " + formatBytes(file.size) : ""}
                        </span>
                      </button>
                    );
                  })
                )}
              </div>
            ) : null}
          </div>
        </div>
        <div className="flex items-center gap-2 px-4 py-2 text-[11px] text-zinc-600">
          <span className="min-w-0 flex-1 truncate" title={activeFile?.path}>
            {activeFile ? activeFile.name : "未选择产物"}
          </span>
          {activeFile && activeKind === "text" ? (
            <button
              type="button"
              onClick={() => void copyText()}
              className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] text-zinc-600 hover:bg-black/[0.05]"
              title="复制文件正文"
            >
              {copied ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
              {copied ? "已复制" : "复制"}
            </button>
          ) : null}
          {activeFile && activeKind === "text" ? (
            <button
              type="button"
              onClick={() => setWrap((value) => !value)}
              className={
                "rounded-lg px-2 py-1 text-[11px] hover:bg-black/[0.05] " +
                (wrap ? "bg-black/[0.06] text-zinc-900" : "text-zinc-600")
              }
              title="切换自动换行"
            >
              自动换行
            </button>
          ) : null}
          {activeFile ? (
            <a
              href={activeFile.url}
              download={activeFile.name}
              className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] text-zinc-600 hover:bg-black/[0.05]"
              title="下载当前文件"
            >
              <DownloadIcon size={12} />
              下载
            </a>
          ) : null}
          <span className="shrink-0 text-[10px] text-zinc-400">
            {activeFile && activeFile.size !== undefined ? formatBytes(activeFile.size) : ""}
          </span>
        </div>
      </header>

      <div ref={contentRef} className="min-h-0 flex-1 overflow-hidden">
        {activeFile ? (
          <ArtifactContent file={activeFile} zoom={zoom} wrap={wrap} />
        ) : (
          <div className="flex h-full items-center justify-center px-6 text-center text-[12px] text-zinc-400">
            点击消息中的产物卡片，或点 “+” 选择文件
          </div>
        )}
      </div>

      {showZoom ? (
        <footer className="flex shrink-0 items-center justify-end gap-2 border-t border-black/[0.06] bg-[#fbfbfa] px-4 py-1.5 text-[10px] text-zinc-500">
          <button
            type="button"
            onClick={() => changeZoom(zoom - 0.1)}
            className="h-6 w-6 rounded-md text-[14px] hover:bg-black/[0.05]"
            aria-label="缩小"
            title="缩小（Ctrl+滚轮）"
          >
            −
          </button>
          <input
            type="range"
            min={ZOOM_MIN * 100}
            max={ZOOM_MAX * 100}
            step={5}
            value={Math.round(zoom * 100)}
            onChange={(event) => changeZoom(Number(event.target.value) / 100)}
            aria-label="拖动调整显示比例"
            className="h-1 w-28 cursor-pointer accent-zinc-800"
          />
          <button
            type="button"
            onClick={() => changeZoom(zoom + 0.1)}
            className="h-6 w-6 rounded-md text-[14px] hover:bg-black/[0.05]"
            aria-label="放大"
            title="放大（Ctrl+滚轮）"
          >
            +
          </button>
          <span className="w-10 text-right tabular-nums">{Math.round(zoom * 100)}%</span>
          <button
            type="button"
            onClick={() => changeZoom(1)}
            className="rounded-md px-2 py-1 hover:bg-black/[0.05]"
            title="恢复 100%"
          >
            适应
          </button>
        </footer>
      ) : null}
    </section>
  );
}

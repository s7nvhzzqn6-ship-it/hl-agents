import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import ReactMarkdown from "react-markdown";
import rehypeHighlight from "rehype-highlight";
import remarkGfm from "remark-gfm";
import { api } from "../core/index.ts";
import { DownloadIcon, FileTextIcon, MinimizeIcon, PanelRightIcon, PlusIcon, XIcon } from "./icons.tsx";
import {
  artifactIsJson,
  artifactIsMarkdown,
  artifactKind,
  artifactKindLabel,
} from "./app/artifact-kinds.ts";
import { artifactKey, type ArtifactRef } from "./app/artifacts.ts";
import { formatBytes } from "./app/helpers.ts";
import { LINK_TYPE_NAMES, formatHexDump, packetTimeText, parsePcap } from "./app/pcap.ts";

interface Geometry {
  x: number;
  y: number;
  w: number;
  h: number;
}

const GEOMETRY_KEY = "hl.artifact.window";
const DEFAULT_GEOMETRY: Geometry = { x: 80, y: 80, w: 680, h: 640 };

function clampGeometry(value: Geometry): Geometry {
  const w = Math.max(360, Math.min(value.w || DEFAULT_GEOMETRY.w, Math.max(360, window.innerWidth - 16)));
  const h = Math.max(240, Math.min(value.h || DEFAULT_GEOMETRY.h, Math.max(240, window.innerHeight - 16)));
  return {
    w,
    h,
    x: Math.max(0, Math.min(value.x || 0, Math.max(0, window.innerWidth - w - 8))),
    y: Math.max(0, Math.min(value.y || 0, Math.max(0, window.innerHeight - h - 8))),
  };
}

function readGeometry(): Geometry {
  try {
    const raw = localStorage.getItem(GEOMETRY_KEY);
    if (!raw) return clampGeometry(DEFAULT_GEOMETRY);
    const parsed = JSON.parse(raw) as Partial<Geometry>;
    return clampGeometry({ ...DEFAULT_GEOMETRY, ...parsed });
  } catch {
    return clampGeometry(DEFAULT_GEOMETRY);
  }
}

function persistGeometry(value: Geometry): void {
  try {
    localStorage.setItem(GEOMETRY_KEY, JSON.stringify(value));
  } catch {
    // 存储不可用时只在本次会话生效
  }
}

/** pcap 报文：解析包列表 + 选中包的十六进制/ASCII 视图 */
function PcapContent({ file }: { file: ArtifactRef }) {
  const url = api.workspaceContentUrl(file.botId, file.path);
  const [raw, setRaw] = useState<Uint8Array | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState(0);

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

  const info = parsePcap(raw);
  if (info.format !== "pcap") {
    return (
      <div className="flex h-full min-h-0 flex-col">
        <p className="shrink-0 border-b px-3 py-2 text-[11px] text-zinc-500">
          {info.format === "pcapng"
            ? "pcapng 格式暂只提供十六进制视图"
            : "未识别的报文格式，以下为十六进制视图"}
        </p>
        <pre className="thin-scroll min-h-0 flex-1 overflow-auto px-4 py-3 font-mono text-[11px] leading-5">
          {formatHexDump(raw, 0, 8192)}
        </pre>
      </div>
    );
  }

  const link = info.linkType === undefined ? "未知" : LINK_TYPE_NAMES[info.linkType] ?? String(info.linkType);
  const packet = info.packets[selected] ?? info.packets[0] ?? null;
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b px-3 py-2 text-[11px] text-zinc-600">
        <span>PCAP{info.version ? " " + info.version : ""}</span>
        <span>链路：{link}</span>
        <span>
          共 {info.packets.length} 个包{info.truncated ? "（仅显示前 500 个）" : ""}
        </span>
      </div>
      {info.packets.length > 0 ? (
        <>
          <div className="thin-scroll max-h-[42%] shrink-0 overflow-auto border-b">
            <table className="w-full border-collapse text-left text-[11px]">
              <thead className="sticky top-0 bg-[#fafafa] text-zinc-500">
                <tr>
                  <th className="px-3 py-1.5 font-medium">#</th>
                  <th className="px-2 py-1.5 font-medium">时间</th>
                  <th className="px-2 py-1.5 font-medium">捕获长度</th>
                  <th className="px-2 py-1.5 font-medium">原始长度</th>
                </tr>
              </thead>
              <tbody>
                {info.packets.map((item, index) => (
                  <tr
                    key={item.index}
                    onClick={() => setSelected(index)}
                    className={
                      "cursor-pointer border-t border-black/[0.04] " +
                      (item === packet ? "bg-zinc-900/[0.06] text-zinc-900" : "text-zinc-600 hover:bg-black/[0.03]")
                    }
                  >
                    <td className="px-3 py-1 tabular-nums">{item.index}</td>
                    <td className="px-2 py-1 tabular-nums">{packetTimeText(item)}</td>
                    <td className="px-2 py-1 tabular-nums">{item.capturedLength}</td>
                    <td className="px-2 py-1 tabular-nums">{item.originalLength}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="flex min-h-0 flex-1 flex-col">
            <p className="shrink-0 border-b px-3 py-1 text-[10px] text-zinc-500">
              第 {packet?.index} 个包 · 十六进制 / ASCII
            </p>
            <pre className="thin-scroll min-h-0 flex-1 overflow-auto px-4 py-2 font-mono text-[11px] leading-5">
              {packet ? formatHexDump(raw, packet.offset, packet.capturedLength) : "无数据"}
            </pre>
          </div>
        </>
      ) : (
        <div className="flex h-full items-center justify-center text-[12px] text-zinc-400">
          没有解析到报文记录
        </div>
      )}
    </div>
  );
}

/** 按类型渲染产物正文：图片 / HTML / PDF / 报文 / 文本 / 不支持预览 */
function ArtifactContent({ file }: { file: ArtifactRef }) {
  const kind = artifactKind(file);
  const url = api.workspaceContentUrl(file.botId, file.path);
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [zoom, setZoom] = useState(1);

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
    return <PcapContent file={file} />;
  }

  if (kind === "image") {
    return (
      <div className="flex h-full min-h-0 flex-col">
        <div className="flex shrink-0 items-center justify-end gap-1 border-b border-black/[0.06] px-3 py-1.5">
          <button
            type="button"
            onClick={() => setZoom((value) => Math.max(0.25, Number((value - 0.25).toFixed(2))))}
            className="h-6 w-6 rounded-md text-[14px] text-zinc-500 hover:bg-black/[0.05]"
            aria-label="缩小"
          >
            −
          </button>
          <span className="w-10 text-center text-[10px] tabular-nums text-zinc-500">{Math.round(zoom * 100)}%</span>
          <button
            type="button"
            onClick={() => setZoom((value) => Math.min(4, Number((value + 0.25).toFixed(2))))}
            className="h-6 w-6 rounded-md text-[14px] text-zinc-500 hover:bg-black/[0.05]"
            aria-label="放大"
          >
            +
          </button>
          <button
            type="button"
            onClick={() => setZoom(1)}
            className="ml-1 rounded-md px-2 py-1 text-[10px] text-zinc-500 hover:bg-black/[0.05]"
          >
            适应
          </button>
        </div>
        <div className="thin-scroll min-h-0 flex-1 overflow-auto bg-[#f6f6f5] p-4">
          <div className="flex min-h-full items-center justify-center">
            <img
              src={url}
              alt={file.name}
              style={{ transform: `scale(${zoom})` }}
              className="max-h-full max-w-full object-contain shadow-sm"
            />
          </div>
        </div>
      </div>
    );
  }

  if (kind === "html") {
    return (
      <iframe
        src={url}
        title={file.name}
        sandbox="allow-scripts"
        className="h-full w-full border-0 bg-white"
      />
    );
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
        <div className="markdown thin-scroll h-full overflow-auto px-5 py-4 text-[13px]">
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
      <pre className="thin-scroll h-full overflow-auto whitespace-pre-wrap break-words px-4 py-3 font-mono text-[12px] leading-6 text-zinc-800">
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

/** 页面内可拖动产物窗口：标题栏拖动、右下角缩放、多 Tab 预览 */
export function ArtifactWindow({
  files,
  allFiles,
  activeKey,
  onSelect,
  onCloseTab,
  onAdd,
  onClose,
}: {
  files: ArtifactRef[];
  allFiles: ArtifactRef[];
  activeKey: string | null;
  onSelect: (key: string) => void;
  onCloseTab: (key: string) => void;
  onAdd: (file: ArtifactRef) => void;
  onClose: () => void;
}) {
  const [geometry, setGeometry] = useState<Geometry>(readGeometry);
  const [minimized, setMinimized] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const geometryRef = useRef(geometry);
  geometryRef.current = geometry;
  const pickerRef = useRef(pickerOpen);
  pickerRef.current = pickerOpen;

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

  function startDrag(event: React.PointerEvent<HTMLDivElement>): void {
    if (event.button !== 0 || (event.target as HTMLElement).closest("button")) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    const startX = event.clientX;
    const startY = event.clientY;
    const start = geometryRef.current;
    const onMove = (move: PointerEvent): void => {
      setGeometry((current) =>
        clampGeometry({
          ...current,
          x: start.x + move.clientX - startX,
          y: start.y + move.clientY - startY,
        }),
      );
    };
    const onUp = (): void => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      document.body.style.userSelect = "";
      persistGeometry(geometryRef.current);
    };
    document.body.style.userSelect = "none";
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  }

  function startResize(event: React.PointerEvent<HTMLDivElement>): void {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    const startX = event.clientX;
    const startY = event.clientY;
    const start = geometryRef.current;
    const onMove = (move: PointerEvent): void => {
      setGeometry((current) =>
        clampGeometry({
          ...current,
          w: start.w + move.clientX - startX,
          h: start.h + move.clientY - startY,
        }),
      );
    };
    const onUp = (): void => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      document.body.style.userSelect = "";
      persistGeometry(geometryRef.current);
    };
    document.body.style.userSelect = "none";
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  }

  function dockRight(): void {
    const next = clampGeometry({
      ...geometryRef.current,
      x: window.innerWidth - geometryRef.current.w - 12,
      y: 12,
      h: Math.max(240, window.innerHeight - 24),
    });
    setGeometry(next);
    persistGeometry(next);
    setMinimized(false);
  }

  const activeFile = files.find((file) => artifactKey(file) === activeKey) ?? files[0] ?? null;
  const iconButton =
    "flex h-7 w-7 items-center justify-center rounded-lg text-zinc-500 transition hover:bg-black/[0.06] hover:text-zinc-900";

  return createPortal(
    <div
      data-testid="artifact-window"
      role="dialog"
      aria-label="产物预览"
      className="fixed z-[70] flex flex-col overflow-hidden rounded-2xl border border-black/[0.08] bg-white shadow-2xl"
      style={{
        left: geometry.x,
        top: geometry.y,
        width: geometry.w,
        height: minimized ? 46 : geometry.h,
      }}
    >
      <div
        onPointerDown={startDrag}
        className="shrink-0 cursor-move select-none border-b border-black/[0.06] bg-[#fbfbfa] px-2 pt-1.5"
      >
        <div className="flex items-center gap-2 px-1 pb-1.5">
          <span className="min-w-0 flex-1 truncate text-[11px] font-medium text-zinc-600">
            产物预览{files.length > 0 ? " · " + files.length : ""}
          </span>
          <button type="button" className={iconButton} title="停靠右侧" aria-label="停靠右侧" onClick={dockRight}>
            <PanelRightIcon size={14} />
          </button>
          <button
            type="button"
            className={iconButton}
            title={minimized ? "展开" : "最小化"}
            aria-label={minimized ? "展开" : "最小化"}
            onClick={() => setMinimized((value) => !value)}
          >
            <MinimizeIcon size={14} />
          </button>
          <button type="button" className={iconButton} title="关闭" aria-label="关闭产物预览" onClick={onClose}>
            <XIcon size={14} />
          </button>
        </div>
        <div className="relative flex items-center gap-1">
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
                    <span className="max-w-[140px] truncate">{file.name}</span>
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

      {!minimized ? (
        <>
          <div className="flex shrink-0 items-center gap-2 border-b border-black/[0.06] px-3 py-1.5 text-[11px] text-zinc-600">
            <span className="min-w-0 flex-1 truncate" title={activeFile?.path}>
              {activeFile ? activeFile.name : "未选择产物"}
            </span>
            {activeFile ? (
              <a
                href={activeFile.url}
                download={activeFile.name}
                className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] text-zinc-600 hover:bg-black/[0.05]"
              >
                <DownloadIcon size={12} />
                下载
              </a>
            ) : null}
          </div>
          <div className="min-h-0 flex-1 overflow-hidden">
            {activeFile ? (
              <ArtifactContent file={activeFile} />
            ) : (
              <div className="flex h-full items-center justify-center text-[12px] text-zinc-400">
                点击消息中的产物卡片，或点 “+” 选择文件
              </div>
            )}
          </div>
        </>
      ) : null}

      {!minimized ? (
        <div
          onPointerDown={startResize}
          className="absolute bottom-0 right-0 h-4 w-4 cursor-nwse-resize"
          aria-label="调整窗口大小"
          title="拖动调整大小"
        >
          <span className="absolute bottom-1 right-1 h-2 w-2 border-b border-r border-zinc-400" />
        </div>
      ) : null}
    </div>,
    document.body,
  );
}

import { useCallback, useEffect, useState } from "react";
import { api } from "../core/index.ts";
import { nativeEnvLabel, workspacePathPlaceholder } from "./app/helpers.ts";
import { DialogShell } from "./dialog-shell.tsx";
import { FolderIcon } from "./icons.tsx";

/** Web 端目录选择器：通过后端列目录，桌面端优先用原生对话框 */
export function DirectoryPickerDialog({
  env,
  platform,
  initialPath,
  connectionId,
  onClose,
  onPick,
}: {
  env: "windows" | "wsl" | "remote";
  platform?: string;
  initialPath?: string;
  /** remote 环境使用的连接 id */
  connectionId?: string;
  onClose: () => void;
  onPick: (path: string) => void;
}) {
  const [current, setCurrent] = useState(initialPath ?? "");
  const [listing, setListing] = useState<{ path: string; parent: string | null; entries: Array<{ name: string; path: string }> } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);

  const load = useCallback(
    async (target: string) => {
      setBusy(true);
      setError(null);
      try {
        const view = await api.directories(target, env, connectionId);
        setListing(view);
        setCurrent(view.path);
        if (!view.supported) setError(view.error ?? "当前环境不支持目录浏览");
      } catch (caught) {
        setError(caught instanceof Error ? caught.message : String(caught));
      } finally {
        setBusy(false);
      }
    },
    [env, connectionId],
  );

  useEffect(() => {
    void load(initialPath ?? "");
  }, [load, initialPath]);

  return (
    <DialogShell
      title="选择工作目录"
      subtitle={env === "remote" ? "远端服务器目录（SSH）" : env === "wsl" ? "WSL Linux 目录" : `${nativeEnvLabel(platform)} 目录`}
      onClose={onClose}
      footer={
        <div className="flex items-center justify-between gap-3">
          <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-zinc-500" title={current}>
            {current || "—"}
          </span>
          <div className="flex shrink-0 gap-2">
            <button
              type="button"
              onClick={onClose}
              className="h-9 rounded-lg border border-black/10 px-4 text-[12px] text-zinc-700 hover:bg-black/[0.05]"
            >
              取消
            </button>
            <button
              type="button"
              onClick={() => {
                if (current) onPick(current);
              }}
              disabled={!current || busy || Boolean(error)}
              className="h-9 rounded-lg bg-zinc-900 px-4 text-[12px] text-white hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-40"
            >
              选择当前目录
            </button>
          </div>
        </div>
      }
    >
      <div className="space-y-3">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => listing?.parent !== null && listing && void load(listing.parent ?? "")}
            disabled={!listing?.parent || busy}
            className="h-8 rounded-lg border border-black/10 px-3 text-[12px] text-zinc-700 hover:bg-black/[0.05] disabled:cursor-not-allowed disabled:opacity-40"
          >
            上级
          </button>
          <input
            value={current}
            aria-label="目录路径"
            onChange={(event) => setCurrent(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                void load(current);
              }
            }}
            spellCheck={false}
            placeholder={workspacePathPlaceholder(env, platform, "directory")}
            className="h-8 min-w-0 flex-1 rounded-lg border border-black/[0.08] bg-white px-2.5 font-mono text-[12px] text-zinc-900 focus:border-black/[0.18] focus:outline-none"
          />
          <button
            type="button"
            onClick={() => void load(current)}
            disabled={busy}
            className="h-8 rounded-lg border border-black/10 px-3 text-[12px] text-zinc-700 hover:bg-black/[0.05] disabled:opacity-40"
          >
            前往
          </button>
        </div>
        {error ? <p className="text-[12px] text-red-600">{error}</p> : null}
        <div className="max-h-[46dvh] overflow-y-auto rounded-xl border border-black/[0.06]">
          {busy && !listing ? (
            <p className="p-4 text-[12px] text-zinc-500">读取中…</p>
          ) : listing?.entries.length ? (
            <ul>
              {listing.entries.map((entry) => (
                <li key={entry.path}>
                  <button
                    type="button"
                    onClick={() => {
                      setSelected(entry.path);
                      setCurrent(entry.path);
                    }}
                    onDoubleClick={() => void load(entry.path)}
                    className={
                      "flex w-full items-center gap-2 border-b border-black/[0.04] px-3 py-2 text-left text-[12px] text-zinc-800 last:border-0 hover:bg-black/[0.04]" +
                      (selected === entry.path ? " bg-black/[0.06]" : "")
                    }
                  >
                    <FolderIcon size={13} className="shrink-0 text-zinc-500" />
                    <span className="truncate">{entry.name}</span>
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="p-4 text-[12px] text-zinc-500">没有子目录</p>
          )}
        </div>
      </div>
    </DialogShell>
  );
}

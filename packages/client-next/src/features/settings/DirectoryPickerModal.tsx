import { useCallback, useEffect, useState } from "react";
import { Folder } from "lucide-react";
import type { DirectoryListingView } from "@hl/contracts";
import { api } from "../../core/index.ts";
import { Button, Input } from "../../ui/kit/index.ts";
import { Modal } from "../../ui/overlays/index.ts";
import { errorMessage, nativeEnvLabel, workspacePathPlaceholder } from "./schema.ts";

export type PickerEnv = "windows" | "wsl" | "remote";

export function DirectoryPickerModal({
  env,
  platform,
  initialPath,
  connectionId,
  onClose,
  onPick,
}: {
  env: PickerEnv;
  platform?: string;
  initialPath?: string;
  connectionId?: string;
  onClose: () => void;
  onPick: (path: string) => void;
}) {
  const [current, setCurrent] = useState(initialPath ?? "");
  const [listing, setListing] = useState<DirectoryListingView | null>(null);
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
        setSelected(null);
        if (!view.supported) setError(view.error ?? "当前环境不支持目录浏览");
      } catch (caught) {
        setError(errorMessage(caught));
      } finally {
        setBusy(false);
      }
    },
    [env, connectionId],
  );

  useEffect(() => {
    void load(initialPath ?? "");
  }, [load, initialPath]);

  const subtitle =
    env === "remote"
      ? "远端服务器目录（SSH）"
      : env === "wsl"
        ? "WSL Linux 目录"
        : `${nativeEnvLabel(platform)} 目录`;

  return (
    <Modal
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title="选择目录"
      description={subtitle}
      size="lg"
      footer={
        <div className="flex w-full flex-wrap items-center justify-between gap-3">
          <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-[var(--text-3)]" title={current}>
            {current || "—"}
          </span>
          <div className="flex max-w-full flex-wrap justify-end gap-2">
            <Button type="button" variant="ghost" className="min-h-10 sm:min-h-8" onClick={onClose}>
              取消
            </Button>
            <Button
              type="button"
              variant="primary"
              className="min-h-10 sm:min-h-8"
              disabled={!current || busy || Boolean(error)}
              onClick={() => {
                if (current) onPick(current);
              }}
            >
              选择当前目录
            </Button>
          </div>
        </div>
      }
    >
      <div className="space-y-3">
        <div className="flex items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={!listing?.parent || busy}
            onClick={() => {
              if (listing?.parent) void load(listing.parent);
            }}
          >
            上级
          </Button>
          <Input
            value={current}
            aria-label="目录路径"
            className="h-8 min-w-0 flex-1 font-mono text-[12px]"
            onChange={(event) => setCurrent(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                void load(current);
              }
            }}
            spellCheck={false}
            placeholder={workspacePathPlaceholder(env, platform)}
          />
          <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={() => void load(current)}>
            前往
          </Button>
        </div>
        {error ? (
          <p className="text-[12px] text-[var(--danger)]">{error}</p>
        ) : null}
        <div className="thin-scroll max-h-[44dvh] overflow-y-auto rounded-xl border border-[var(--hairline)]">
          {busy && !listing ? (
            <p className="p-4 text-[12px] text-[var(--text-3)]">读取中…</p>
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
                      "flex w-full items-center gap-2 border-b border-[var(--hairline)] px-3 py-2 text-left text-[12px] text-[var(--text-1)] last:border-0 hover:bg-[var(--surface-2)]" +
                      (selected === entry.path ? " bg-[var(--surface-2)]" : "")
                    }
                  >
                    <Folder size={13} className="shrink-0 text-[var(--text-3)]" />
                    <span className="truncate">{entry.name}</span>
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="p-4 text-[12px] text-[var(--text-3)]">没有子目录</p>
          )}
        </div>
      </div>
    </Modal>
  );
}

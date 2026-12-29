import { useEffect, useMemo, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { FolderPlus, Trash2 } from "lucide-react";
import type { KnowledgeFolderView } from "@hl/contracts";
import { api } from "../../../core/index.ts";
import {
  Button,
  FieldLabel,
  Input,
  Modal,
  Select,
  toast,
} from "../../../ui/index.ts";
import { errorMessage, slugify } from "../shared.tsx";
import { TYPES, TYPE_DIR, folderBasename, folderParent } from "./helpers.ts";

export function KnowledgeFoldersModal({
  botId,
  open,
  folders,
  initialFolderId,
  onClose,
  onChanged,
}: {
  botId: string;
  open: boolean;
  folders: KnowledgeFolderView[];
  initialFolderId?: string | null;
  onClose: () => void;
  onChanged: () => void;
}) {
  const queryClient = useQueryClient();
  const [selectedId, setSelectedId] = useState<string>("");
  const [renameValue, setRenameValue] = useState("");
  const [moveParent, setMoveParent] = useState("");
  const [newParent, setNewParent] = useState<string>(TYPE_DIR.pitfall);
  const [newName, setNewName] = useState("");
  const [error, setError] = useState<string | null>(null);

  const editableFolders = useMemo(
    () => folders.filter((folder) => folder.type !== "_archive" && folder.id.includes("/")),
    [folders],
  );
  const rootIds = useMemo(() => TYPES.map((type) => TYPE_DIR[type]), []);

  const parentOptions = useMemo(() => {
    const ids = new Set<string>([...rootIds, ...folders.map((folder) => folder.id)]);
    ids.delete("_archive");
    return [...ids].sort();
  }, [folders, rootIds]);

  useEffect(() => {
    if (!open) return;
    const initial =
      initialFolderId && editableFolders.some((folder) => folder.id === initialFolderId)
        ? initialFolderId
        : editableFolders[0]?.id ?? "";
    setSelectedId(initial);
    const folder = folders.find((entry) => entry.id === initial);
    setRenameValue(folder ? folderBasename(folder.id) : "");
    setMoveParent(folder ? folderParent(folder.id) : "");
    setNewParent(TYPE_DIR.pitfall);
    setNewName("");
    setError(null);
  }, [open, initialFolderId, editableFolders, folders]);

  const selectFolder = (id: string) => {
    setSelectedId(id);
    setRenameValue(folderBasename(id));
    setMoveParent(folderParent(id));
    setError(null);
  };

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ["knowledge", botId] });
    void queryClient.invalidateQueries({ queryKey: ["knowledge-doc", botId] });
    void queryClient.invalidateQueries({ queryKey: ["library-count", "knowledge", botId] });
    onChanged();
  };

  const createMutation = useMutation({
    mutationFn: (id: string) => api.knowledgeFolders.create(botId, id),
    onSuccess: (result) => {
      toast.success("目录已创建");
      setNewName("");
      setError(null);
      invalidate();
      selectFolder(result.folder.id);
    },
    onError: (err) => {
      const message = errorMessage(err);
      setError(message);
      toast.error(message);
    },
  });

  const updateMutation = useMutation({
    mutationFn: (input: { id: string; parent: string; name?: string }) =>
      api.knowledgeFolders.move(botId, input.id, input.parent, input.name),
    onSuccess: () => {
      toast.success("目录已更新");
      setError(null);
      invalidate();
    },
    onError: (err) => {
      const message = errorMessage(err);
      setError(message);
      toast.error(message);
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => api.knowledgeFolders.delete(botId, id),
    onSuccess: () => {
      toast.success("目录已删除");
      setSelectedId("");
      setError(null);
      invalidate();
    },
    onError: (err) => {
      const message = errorMessage(err);
      setError(message);
      toast.error(message);
    },
  });

  const selected = editableFolders.find((folder) => folder.id === selectedId) ?? null;
  const busy = createMutation.isPending || updateMutation.isPending || deleteMutation.isPending;

  const submitCreate = () => {
    const name = newName.trim();
    if (!name || busy) return;
    const id = `${newParent}/${slugify(name)}`;
    setError(null);
    createMutation.mutate(id);
  };

  const submitUpdate = () => {
    if (!selected || busy) return;
    const name = renameValue.trim();
    if (!name) {
      setError("目录名不能为空");
      return;
    }
    if (!moveParent) {
      setError("请选择上级目录");
      return;
    }
    if (moveParent === selected.id || moveParent.startsWith(selected.id + "/")) {
      setError("不能把目录移动到自身或其子目录");
      return;
    }
    if (folderParent(selected.id) === moveParent && folderBasename(selected.id) === name) {
      return;
    }
    setError(null);
    updateMutation.mutate({ id: selected.id, parent: moveParent, name });
  };

  const submitDelete = () => {
    if (!selected || busy) return;
    if (!selected.id.includes("/")) {
      setError("不能删除类型根目录");
      return;
    }
    if (!window.confirm(`删除空目录「${selected.path || selected.id}」？非空目录需要先移走文档。`)) {
      return;
    }
    setError(null);
    deleteMutation.mutate(selected.id);
  };

  return (
    <Modal
      open={open}
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
      title="管理目录"
      description="可新建、重命名、移动或删除空目录；目录结构与类型根目录（pitfalls / runbooks …）对应。"
      size="lg"
      footer={
        <Button variant="secondary" onClick={onClose} disabled={busy}>
          完成
        </Button>
      }
    >
      <div className="space-y-4">
        {error ? (
          <div
            role="alert"
            className="rounded-lg border border-[var(--danger)] bg-[color-mix(in_srgb,var(--danger)_10%,transparent)] px-3 py-2 text-[12px] text-[var(--danger)]"
          >
            {error}
          </div>
        ) : null}

        <div>
          <div className="mb-2 text-[12px] font-semibold text-[var(--text-1)]">现有目录</div>
          {editableFolders.length === 0 ? (
            <p className="text-[12px] text-[var(--text-3)]">还没有子目录，可在下方新建。</p>
          ) : (
            <div className="thin-scroll max-h-[220px] space-y-1 overflow-y-auto pr-1">
              {editableFolders.map((folder) => {
                const active = folder.id === selectedId;
                return (
                  <button
                    key={folder.id}
                    type="button"
                    onClick={() => selectFolder(folder.id)}
                    className={
                      "flex w-full items-center gap-2 rounded-lg border px-2.5 py-1.5 text-left transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)] " +
                      (active
                        ? "border-[color-mix(in_srgb,var(--accent)_45%,var(--hairline))] bg-[color-mix(in_srgb,var(--accent)_7%,var(--surface-1))]"
                        : "border-transparent hover:bg-[var(--surface-2)]")
                    }
                  >
                    <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-[var(--text-1)]">
                      {folder.id}
                    </span>
                    <span className="shrink-0 text-[11px] text-[var(--text-3)]">
                      {folder.docCount} 篇
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {selected ? (
          <div className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] p-3">
            <div className="mb-2 text-[12px] font-semibold text-[var(--text-1)]">
              编辑所选目录
            </div>
            <div className="grid gap-2 sm:grid-cols-2">
              <div>
                <FieldLabel htmlFor="folder-rename">目录名</FieldLabel>
                <Input
                  id="folder-rename"
                  value={renameValue}
                  onChange={(event) => setRenameValue(event.target.value)}
                  disabled={busy}
                />
              </div>
              <div>
                <FieldLabel htmlFor="folder-parent">上级目录</FieldLabel>
                <Select
                  id="folder-parent"
                  value={moveParent}
                  onChange={(event) => setMoveParent(event.target.value)}
                  disabled={busy}
                >
                  {parentOptions
                    .filter(
                      (id) =>
                        id !== selected.id &&
                        !id.startsWith(selected.id + "/") &&
                        id !== "_archive",
                    )
                    .map((id) => (
                      <option key={id} value={id}>
                        {id}
                      </option>
                    ))}
                </Select>
              </div>
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-1.5">
              <Button
                variant="primary"
                size="sm"
                onClick={submitUpdate}
                loading={updateMutation.isPending}
                disabled={busy}
              >
                保存目录修改
              </Button>
              <Button
                variant="danger-ghost"
                size="sm"
                onClick={submitDelete}
                loading={deleteMutation.isPending}
                disabled={busy || !selected.id.includes("/")}
                icon={<Trash2 size={12} />}
              >
                删除空目录
              </Button>
            </div>
          </div>
        ) : null}

        <div className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] p-3">
          <div className="mb-2 flex items-center gap-1.5 text-[12px] font-semibold text-[var(--text-1)]">
            <FolderPlus size={13} />
            新建子目录
          </div>
          <div className="grid gap-2 sm:grid-cols-[minmax(0,180px)_minmax(0,1fr)_auto] sm:items-end">
            <div>
              <FieldLabel htmlFor="folder-new-parent">上级目录</FieldLabel>
              <Select
                id="folder-new-parent"
                value={newParent}
                onChange={(event) => setNewParent(event.target.value)}
                disabled={busy}
              >
                {parentOptions.map((id) => (
                  <option key={id} value={id}>
                    {id}
                  </option>
                ))}
              </Select>
            </div>
            <div>
              <FieldLabel htmlFor="folder-new-name">目录名</FieldLabel>
              <Input
                id="folder-new-name"
                value={newName}
                onChange={(event) => setNewName(event.target.value)}
                placeholder="例如 deepseek-sse"
                disabled={busy}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    submitCreate();
                  }
                }}
              />
            </div>
            <Button
              variant="primary"
              size="sm"
              onClick={submitCreate}
              loading={createMutation.isPending}
              disabled={busy || !newName.trim()}
            >
              新建目录
            </Button>
          </div>
          <p className="mt-1.5 text-[11px] text-[var(--text-3)]">
            目录 id 会由上级路径 + 名称自动生成（例如 pitfalls/deepseek-sse）。
          </p>
        </div>
      </div>
    </Modal>
  );
}

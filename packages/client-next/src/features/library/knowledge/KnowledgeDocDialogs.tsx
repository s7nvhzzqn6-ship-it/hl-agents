import type {
  KnowledgeDocView,
  KnowledgeFolderView,
  KnowledgeSuggestionView,
} from "@hl/contracts";
import {
  Button,
  ConfirmDialog,
  FieldLabel,
  Input,
  Modal,
  Select,
} from "../../../ui/index.ts";
import { TYPE_DIR } from "./helpers.ts";

export type DocConfirmState = { kind: "archive" | "restore" | "delete"; doc: KnowledgeDocView };
export type SuggestionAction = "merge" | "archive" | "delete";
export type SuggestionConfirmState = {
  suggestion: KnowledgeSuggestionView;
  action: SuggestionAction;
};

export function KnowledgeDocDialogs({
  renameDoc,
  renameBusy,
  onRenameChange,
  onRenameCancel,
  onRenameConfirm,
  moveDoc,
  folders,
  moveBusy,
  onMoveTargetChange,
  onMoveCancel,
  onMoveConfirm,
  confirm,
  actionBusy,
  onConfirmCancel,
  onConfirmAction,
  suggestionConfirm,
  applyBusy,
  onSuggestionCancel,
  onSuggestionConfirm,
}: {
  renameDoc: { id: string; title: string } | null;
  renameBusy: boolean;
  onRenameChange: (title: string) => void;
  onRenameCancel: () => void;
  onRenameConfirm: () => void;
  moveDoc: { doc: KnowledgeDocView; target: string } | null;
  folders: KnowledgeFolderView[];
  moveBusy: boolean;
  onMoveTargetChange: (target: string) => void;
  onMoveCancel: () => void;
  onMoveConfirm: () => void;
  confirm: DocConfirmState | null;
  actionBusy: boolean;
  onConfirmCancel: () => void;
  onConfirmAction: () => void;
  suggestionConfirm: SuggestionConfirmState | null;
  applyBusy: boolean;
  onSuggestionCancel: () => void;
  onSuggestionConfirm: () => void;
}) {
  return (
    <>
      <Modal
        open={renameDoc !== null}
        onOpenChange={(open) => {
          if (!open && !renameBusy) onRenameCancel();
        }}
        title="重命名知识文档"
        description="重命名会更新标题与文件 slug，搜索索引会同步刷新。"
        footer={
          <>
            <Button variant="ghost" onClick={onRenameCancel} disabled={renameBusy}>
              取消
            </Button>
            <Button
              variant="primary"
              onClick={onRenameConfirm}
              loading={renameBusy}
              disabled={!renameDoc?.title.trim()}
            >
              保存
            </Button>
          </>
        }
      >
        {renameDoc ? (
          <div>
            <FieldLabel htmlFor="knowledge-rename">新标题</FieldLabel>
            <Input
              id="knowledge-rename"
              value={renameDoc.title}
              onChange={(event) => onRenameChange(event.target.value)}
              autoFocus
            />
          </div>
        ) : null}
      </Modal>

      <Modal
        open={moveDoc !== null}
        onOpenChange={(open) => {
          if (!open && !moveBusy) onMoveCancel();
        }}
        title="移动知识文档"
        description={moveDoc ? `把「${moveDoc.doc.title}」移动到其他目录` : undefined}
        footer={
          <>
            <Button variant="ghost" onClick={onMoveCancel} disabled={moveBusy}>
              取消
            </Button>
            <Button variant="primary" onClick={onMoveConfirm} loading={moveBusy}>
              移动
            </Button>
          </>
        }
      >
        {moveDoc ? (
          <div>
            <FieldLabel htmlFor="knowledge-move-target">目标目录</FieldLabel>
            <Select
              id="knowledge-move-target"
              value={moveDoc.target}
              onChange={(event) => onMoveTargetChange(event.target.value)}
            >
              {[TYPE_DIR[moveDoc.doc.type]]
                .concat(
                  folders
                    .filter((folder) => folder.type === moveDoc.doc.type)
                    .map((folder) => folder.id),
                )
                .filter((value, index, list) => list.indexOf(value) === index)
                .map((id) => (
                  <option key={id} value={id}>
                    {id}
                  </option>
                ))}
            </Select>
          </div>
        ) : null}
      </Modal>

      <ConfirmDialog
        open={confirm !== null}
        onOpenChange={(open) => {
          if (!open && !actionBusy) onConfirmCancel();
        }}
        title={
          confirm?.kind === "delete"
            ? "永久删除这篇知识？"
            : confirm?.kind === "archive"
              ? "归档这篇知识？"
              : "恢复这篇知识？"
        }
        description={
          confirm?.kind === "delete"
            ? `「${confirm.doc.title}」的物理文件会被移除，知识库 Git 历史仍可恢复。`
            : confirm?.kind === "archive"
              ? `「${confirm.doc.title}」归档后不再参与检索与索引。`
              : `「${confirm?.doc.title ?? ""}」将重新参与检索与索引。`
        }
        confirmLabel={
          confirm?.kind === "delete" ? "删除" : confirm?.kind === "archive" ? "归档" : "恢复"
        }
        destructive={confirm?.kind === "delete"}
        busy={actionBusy}
        onConfirm={onConfirmAction}
      />

      <ConfirmDialog
        open={suggestionConfirm !== null}
        onOpenChange={(open) => {
          if (!open && !applyBusy) onSuggestionCancel();
        }}
        title={
          suggestionConfirm?.action === "delete" ? "删除建议涉及的文档？" : "归档建议涉及的文档？"
        }
        description={
          suggestionConfirm
            ? `${suggestionConfirm.suggestion.title}：${suggestionConfirm.suggestion.reason}`
            : undefined
        }
        confirmLabel={suggestionConfirm?.action === "delete" ? "删除" : "归档"}
        destructive={suggestionConfirm?.action === "delete"}
        busy={applyBusy}
        onConfirm={onSuggestionConfirm}
      />
    </>
  );
}

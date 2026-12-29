import type {
  KnowledgeConfidence,
  KnowledgeFolderView,
  KnowledgeStatus,
  KnowledgeType,
} from "@hl/contracts";
import { Button, Checkbox, FieldLabel, Input, Modal, Select, Textarea } from "../../../ui/index.ts";
import { CONFIDENCE_LABEL, STATUS_LABEL, TYPES, TYPE_LABEL, folderLabel } from "./helpers.ts";

export interface EditorState {
  mode: "new" | "edit";
  id?: string;
  title: string;
  type: KnowledgeType;
  status: KnowledgeStatus;
  confidence: KnowledgeConfidence;
  tags: string;
  body: string;
  lockedByUser: boolean;
  folder: string;
}

export function KnowledgeDocEditorModal({
  editor,
  folders,
  error,
  saving,
  onClose,
  onChange,
  onSubmit,
}: {
  editor: EditorState | null;
  folders: KnowledgeFolderView[];
  error: string | null;
  saving: boolean;
  onClose: () => void;
  onChange: (updater: (current: EditorState) => EditorState) => void;
  onSubmit: () => void;
}) {
  return (
    <Modal
      open={editor !== null}
      onOpenChange={(open) => {
        if (!open && !saving) onClose();
      }}
      title={editor?.mode === "new" ? "新建知识" : "编辑知识"}
      description="标题和正文必填；标签用逗号分隔。"
      size="lg"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={saving}>
            取消
          </Button>
          <Button
            variant="primary"
            onClick={onSubmit}
            loading={saving}
            disabled={!editor?.title.trim() || !editor?.body.trim()}
          >
            保存
          </Button>
        </>
      }
    >
      {editor ? (
        <div className="space-y-3">
          {error ? (
            <div
              role="alert"
              className="rounded-lg border border-[var(--danger)] bg-[color-mix(in_srgb,var(--danger)_10%,transparent)] px-3 py-2 text-[12px] text-[var(--danger)]"
            >
              {error}
            </div>
          ) : null}
          <div>
            <FieldLabel htmlFor="knowledge-title">标题</FieldLabel>
            <Input
              id="knowledge-title"
              value={editor.title}
              onChange={(event) =>
                onChange((current) => ({ ...current, title: event.target.value }))
              }
              placeholder="例如：DeepSeek SSE 流式响应解析踩坑"
              autoFocus
            />
          </div>
          <div className="grid gap-3 sm:grid-cols-3">
            <div>
              <FieldLabel htmlFor="knowledge-type">类型</FieldLabel>
              <Select
                id="knowledge-type"
                value={editor.type}
                onChange={(event) =>
                  onChange((current) => ({
                    ...current,
                    type: event.target.value as KnowledgeType,
                  }))
                }
              >
                {TYPES.map((type) => (
                  <option key={type} value={type}>
                    {TYPE_LABEL[type]}
                  </option>
                ))}
              </Select>
            </div>
            <div>
              <FieldLabel htmlFor="knowledge-status">状态</FieldLabel>
              <Select
                id="knowledge-status"
                value={editor.status}
                onChange={(event) =>
                  onChange((current) => ({
                    ...current,
                    status: event.target.value as KnowledgeStatus,
                  }))
                }
              >
                <option value="draft">{STATUS_LABEL.draft}</option>
                <option value="active">{STATUS_LABEL.active}</option>
                <option value="archived">{STATUS_LABEL.archived}</option>
              </Select>
            </div>
            <div>
              <FieldLabel htmlFor="knowledge-confidence">置信度</FieldLabel>
              <Select
                id="knowledge-confidence"
                value={editor.confidence}
                onChange={(event) =>
                  onChange((current) => ({
                    ...current,
                    confidence: event.target.value as KnowledgeConfidence,
                  }))
                }
              >
                <option value="high">{CONFIDENCE_LABEL.high}</option>
                <option value="medium">{CONFIDENCE_LABEL.medium}</option>
                <option value="low">{CONFIDENCE_LABEL.low}</option>
              </Select>
            </div>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <FieldLabel htmlFor="knowledge-tags">标签（逗号分隔）</FieldLabel>
              <Input
                id="knowledge-tags"
                value={editor.tags}
                onChange={(event) =>
                  onChange((current) => ({ ...current, tags: event.target.value }))
                }
                placeholder="例如：sse, 网络, 排障"
              />
            </div>
            {editor.mode === "new" ? (
              <div>
                <FieldLabel htmlFor="knowledge-folder">目录（可选）</FieldLabel>
                <Select
                  id="knowledge-folder"
                  value={editor.folder}
                  onChange={(event) =>
                    onChange((current) => ({ ...current, folder: event.target.value }))
                  }
                >
                  <option value="">默认根目录</option>
                  {folders
                    .filter((folder) => folder.type !== "_archive")
                    .map((folder) => (
                      <option key={folder.id} value={folder.id}>
                        {folderLabel(folder)}
                      </option>
                    ))}
                </Select>
              </div>
            ) : (
              <div className="flex items-end pb-1">
                <label className="flex items-center gap-2 text-[12px] text-[var(--text-2)]">
                  <Checkbox
                    checked={editor.lockedByUser}
                    onCheckedChange={(checked) =>
                      onChange((current) => ({ ...current, lockedByUser: checked === true }))
                    }
                  />
                  锁定，不允许自动改写
                </label>
              </div>
            )}
          </div>
          {editor.mode === "new" ? (
            <label className="flex items-center gap-2 text-[12px] text-[var(--text-2)]">
              <Checkbox
                checked={editor.lockedByUser}
                onCheckedChange={(checked) =>
                  onChange((current) => ({ ...current, lockedByUser: checked === true }))
                }
              />
              锁定，不允许自动改写
            </label>
          ) : null}
          <div>
            <FieldLabel htmlFor="knowledge-body">正文（Markdown）</FieldLabel>
            <Textarea
              id="knowledge-body"
              value={editor.body}
              onChange={(event) =>
                onChange((current) => ({ ...current, body: event.target.value }))
              }
              placeholder="记录现象、原因、正确做法与验证方式…"
              className="thin-scroll min-h-[280px] font-mono text-[12px] leading-5"
            />
          </div>
        </div>
      ) : null}
    </Modal>
  );
}

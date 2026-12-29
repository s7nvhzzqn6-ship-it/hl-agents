import { useEffect, useState } from "react";
import {
  Button,
  FieldLabel,
  Input,
  Modal,
  Select,
  Textarea,
} from "../../../ui/index.ts";
import { splitTags } from "../shared.tsx";

export type CreateFormat = "md" | "txt" | "csv" | "json" | "docx" | "xlsx";

const FORMAT_OPTIONS: Array<{ value: CreateFormat; label: string }> = [
  { value: "md", label: "Markdown (.md)" },
  { value: "txt", label: "纯文本 (.txt)" },
  { value: "csv", label: "表格 (.csv)" },
  { value: "json", label: "JSON (.json)" },
  { value: "docx", label: "Word 文档 (.docx)" },
  { value: "xlsx", label: "Excel 表格 (.xlsx)" },
];

export interface CreateDocumentInput {
  name: string;
  title?: string;
  tags: string[];
  format: CreateFormat;
  text: string;
}

export function DocumentCreateModal({
  open,
  busy,
  error,
  onClose,
  onSubmit,
}: {
  open: boolean;
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onSubmit: (input: CreateDocumentInput) => void;
}) {
  const [newName, setNewName] = useState("report.md");
  const [newTitle, setNewTitle] = useState("");
  const [newFormat, setNewFormat] = useState<CreateFormat>("md");
  const [newTags, setNewTags] = useState("");
  const [newText, setNewText] = useState("");
  const [localError, setLocalError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setNewName("report.md");
    setNewTitle("");
    setNewFormat("md");
    setNewTags("");
    setNewText("");
    setLocalError(null);
  }, [open]);

  const submit = () => {
    const name = newName.trim();
    if (!name) {
      setLocalError("文件名不能为空");
      return;
    }
    setLocalError(null);
    onSubmit({
      name,
      ...(newTitle.trim() ? { title: newTitle.trim() } : {}),
      tags: splitTags(newTags),
      format: newFormat,
      text: newText,
    });
  };

  const message = localError ?? error;

  return (
    <Modal
      open={open}
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
      title="新建文档"
      description="支持直接生成 Markdown / 文本 / CSV / JSON / Word / Excel；也可以从本地选择文件上传。"
      size="lg"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            取消
          </Button>
          <Button variant="primary" onClick={submit} loading={busy} disabled={!newName.trim()}>
            创建文档
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        {message ? (
          <div
            role="alert"
            className="rounded-lg border border-[var(--danger)] bg-[color-mix(in_srgb,var(--danger)_10%,transparent)] px-3 py-2 text-[12px] text-[var(--danger)]"
          >
            {message}
          </div>
        ) : null}
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <FieldLabel htmlFor="doc-new-name">文件名</FieldLabel>
            <Input
              id="doc-new-name"
              value={newName}
              onChange={(event) => setNewName(event.target.value)}
              placeholder="例如 report.docx"
              autoFocus
            />
          </div>
          <div>
            <FieldLabel htmlFor="doc-new-title">标题（可选）</FieldLabel>
            <Input
              id="doc-new-title"
              value={newTitle}
              onChange={(event) => setNewTitle(event.target.value)}
              placeholder="例如 月度开销表"
            />
          </div>
          <div>
            <FieldLabel htmlFor="doc-new-format">格式</FieldLabel>
            <Select
              id="doc-new-format"
              value={newFormat}
              onChange={(event) => {
                const format = event.target.value as CreateFormat;
                setNewFormat(format);
                const base = newName.trim().replace(/\.[^./]+$/, "") || "report";
                setNewName(base + "." + format);
              }}
            >
              {FORMAT_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </Select>
          </div>
          <div>
            <FieldLabel htmlFor="doc-new-tags">标签（逗号分隔，可选）</FieldLabel>
            <Input
              id="doc-new-tags"
              value={newTags}
              onChange={(event) => setNewTags(event.target.value)}
              placeholder="例如 工作, 预算"
            />
          </div>
        </div>
        <div>
          <FieldLabel htmlFor="doc-new-text">
            正文{newFormat === "xlsx" ? "（按行与逗号分列生成表格）" : ""}
          </FieldLabel>
          <Textarea
            id="doc-new-text"
            value={newText}
            onChange={(event) => setNewText(event.target.value)}
            placeholder={
              newFormat === "xlsx" ? "日期,事项,金额\n2026-12-01,房租,3000" : "文档正文…"
            }
            className="thin-scroll min-h-[180px] font-mono text-[12px] leading-5"
          />
        </div>
      </div>
    </Modal>
  );
}

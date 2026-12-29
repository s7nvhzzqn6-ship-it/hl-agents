import { useRef, useState } from "react";
import { Download, Upload } from "lucide-react";
import { api } from "../../../core/index.ts";
import { Button, Card, CardContent, CardHeader, CardTitle } from "../../../ui/kit/index.ts";
import { ConfirmDialog, toast } from "../../../ui/overlays/index.ts";
import { errorMessage } from "../schema.ts";

export function DataSection() {
  const [exportBusy, setExportBusy] = useState(false);
  const [pendingRestoreFile, setPendingRestoreFile] = useState<File | null>(null);
  const [restoreBusy, setRestoreBusy] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  async function exportBackup(): Promise<void> {
    if (exportBusy) return;
    setExportBusy(true);
    try {
      const blob = await api.downloadBackup();
      const href = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = href;
      anchor.download = `hl-backup-${new Date().toISOString().slice(0, 10)}.json`;
      anchor.click();
      URL.revokeObjectURL(href);
      toast.success("备份已开始下载");
    } catch (caught) {
      toast.error(`导出备份失败：${errorMessage(caught)}`);
    } finally {
      setExportBusy(false);
    }
  }

  async function restoreBackup(): Promise<void> {
    const file = pendingRestoreFile;
    if (!file || restoreBusy) return;
    setRestoreBusy(true);
    try {
      const text = await file.text();
      let bundle: unknown;
      try {
        bundle = JSON.parse(text);
      } catch {
        throw new Error("备份文件不是有效的 JSON");
      }
      await api.restoreBackup(bundle);
      toast.success("备份已导入，重启 host 或桌面端后生效");
      setPendingRestoreFile(null);
    } catch (caught) {
      toast.error(`导入备份失败：${errorMessage(caught)}`);
    } finally {
      setRestoreBusy(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  }

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <div>
            <CardTitle>数据备份</CardTitle>
            <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
              导出或导入 host 数据、Bot 记忆/知识库与技能库；配置文件与日志不包含在内。
            </p>
          </div>
        </CardHeader>
        <CardContent className="grid gap-4 sm:grid-cols-2">
          <div className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] p-3">
            <div className="text-[12.5px] font-medium text-[var(--text-1)]">导出备份</div>
            <p className="mt-1 text-[11.5px] leading-5 text-[var(--text-3)]">
              将当前数据导出为 JSON 文件，可用于迁移或恢复。
            </p>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className="mt-3"
              loading={exportBusy}
              disabled={exportBusy}
              icon={<Download size={13} />}
              onClick={() => void exportBackup()}
            >
              下载备份
            </Button>
          </div>
          <div className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] p-3">
            <div className="text-[12.5px] font-medium text-[var(--text-1)]">导入备份</div>
            <p className="mt-1 text-[11.5px] leading-5 text-[var(--text-3)]">
              导入会覆盖当前数据，并在重启 host 或桌面端后生效；导入前会再次确认。
            </p>
            <input
              ref={fileInputRef}
              type="file"
              accept="application/json,.json"
              className="hidden"
              onChange={(event) => {
                const file = event.target.files?.[0] ?? null;
                if (file) setPendingRestoreFile(file);
                event.target.value = "";
              }}
            />
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className="mt-3"
              loading={restoreBusy}
              disabled={restoreBusy}
              icon={<Upload size={13} />}
              onClick={() => fileInputRef.current?.click()}
            >
              选择备份文件
            </Button>
          </div>
        </CardContent>
      </Card>

      <ConfirmDialog
        open={Boolean(pendingRestoreFile)}
        onOpenChange={(open) => {
          if (!open && !restoreBusy) setPendingRestoreFile(null);
        }}
        title="导入备份？"
        description={
          pendingRestoreFile ? (
            <>
              {"将使用「"}
              <span className="break-all">{pendingRestoreFile.name}</span>
              {"」覆盖当前 host 数据，并在下一次启动时生效。此操作不可撤销，确定继续吗？"}
            </>
          ) : undefined
        }
        confirmLabel="覆盖并导入"
        destructive
        busy={restoreBusy}
        onConfirm={restoreBackup}
      />
    </div>
  );
}

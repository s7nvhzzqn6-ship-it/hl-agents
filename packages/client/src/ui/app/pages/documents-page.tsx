import { FileTextIcon } from "../../icons.tsx";
import { PageHeader } from "../primitives.tsx";
import { DocumentsPanel } from "./assistant/documents-panel.tsx";

export function DocumentsPage({ onClose }: { onClose: () => void }) {
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="documents-page">
      <PageHeader
        icon={<FileTextIcon size={16} />}
        title="文档"
        subtitle="个人文档工作区：新建或上传 Word、Excel、PDF、Markdown 等文档，查看正文与历史版本。"
        onClose={onClose}
      />
      <DocumentsPanel />
    </div>
  );
}

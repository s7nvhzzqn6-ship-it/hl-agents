import { PageHeader, PageLayout } from "../../ui/layout/index.ts";
import { EmptyState } from "../../ui/kit/index.ts";

function Placeholder({ title }: { title: string }) {
  return (
    <PageLayout header={<PageHeader title={title} />}>
      <EmptyState title="建设中" description="该页面正在迁移到新架构。" />
    </PageLayout>
  );
}

export function LibraryPage() {
  return <Placeholder title="资源库" />;
}
export function KnowledgePage() {
  return <Placeholder title="知识库" />;
}
export function MemoryPage() {
  return <Placeholder title="记忆" />;
}
export function DocumentsPage() {
  return <Placeholder title="文档" />;
}
export function VaultPage() {
  return <Placeholder title="保管库" />;
}
export function SitesPage() {
  return <Placeholder title="站点与手册" />;
}

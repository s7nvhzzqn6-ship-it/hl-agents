import { PageHeader, PageLayout } from "../../ui/layout/index.ts";
import { EmptyState } from "../../ui/kit/index.ts";

function Placeholder({ title }: { title: string }) {
  return (
    <PageLayout header={<PageHeader title={title} />}>
      <EmptyState title="建设中" description="该页面正在迁移到新架构。" />
    </PageLayout>
  );
}

export function AgentsPage() {
  return <Placeholder title="助理团队" />;
}

export function AgentDetailPage() {
  return <Placeholder title="助理配置" />;
}

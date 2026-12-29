import { PageHeader, PageLayout } from "../../ui/layout/index.ts";
import { EmptyState } from "../../ui/kit/index.ts";

function Placeholder({ title }: { title: string }) {
  return (
    <PageLayout header={<PageHeader title={title} />}>
      <EmptyState title="建设中" description="该页面正在迁移到新架构。" />
    </PageLayout>
  );
}

export function RoutinesPage() {
  return <Placeholder title="例行任务" />;
}
export function ScheduledPage() {
  return <Placeholder title="定时任务" />;
}
export function WorkflowsPage() {
  return <Placeholder title="工作流" />;
}
export function WebJobsPage() {
  return <Placeholder title="网页任务" />;
}
export function InboxPage() {
  return <Placeholder title="收件箱" />;
}

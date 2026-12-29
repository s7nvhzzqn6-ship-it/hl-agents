import { PageHeader, PageLayout } from "../../ui/layout/index.ts";
import { EmptyState } from "../../ui/kit/index.ts";

function Placeholder({ title }: { title: string }) {
  return (
    <PageLayout header={<PageHeader title={title} />}>
      <EmptyState title="建设中" description="该页面正在迁移到新架构。" />
    </PageLayout>
  );
}

export function ConnectionsPage() {
  return <Placeholder title="好友与私聊" />;
}
export function GatewayPage() {
  return <Placeholder title="Gateway 账号" />;
}
export function PwaPage() {
  return <Placeholder title="手机端与通知" />;
}
export function RemoteHostsPage() {
  return <Placeholder title="远端主机" />;
}
export function RemoteBotsPage() {
  return <Placeholder title="远端 Bot 实例" />;
}

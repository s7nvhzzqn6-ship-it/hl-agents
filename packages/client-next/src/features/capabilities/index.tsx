import { PageHeader, PageLayout } from "../../ui/layout/index.ts";
import { EmptyState } from "../../ui/kit/index.ts";

function Placeholder({ title }: { title: string }) {
  return (
    <PageLayout header={<PageHeader title={title} />}>
      <EmptyState title="建设中" description="该页面正在迁移到新架构。" />
    </PageLayout>
  );
}

export function CapabilitiesPage() {
  return <Placeholder title="能力" />;
}
export function TemplatesPage() {
  return <Placeholder title="模板" />;
}
export function SkillsPage() {
  return <Placeholder title="Skills" />;
}
export function McpPage() {
  return <Placeholder title="MCP" />;
}
export function ConnectorsPage() {
  return <Placeholder title="连接器" />;
}
export function PluginsPage() {
  return <Placeholder title="插件" />;
}

import { TemplatesSection } from "../../global-settings/templates-section.tsx";
import { FileTextIcon } from "../../icons.tsx";
import { PageHeader } from "../primitives.tsx";
import { PageContent } from "../ui/controls.tsx";

/** 能力 → 模板独立页：Bot 模板与部署模板统一管理。 */
export function TemplatesPage() {
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="templates-page">
      <PageHeader
        icon={<FileTextIcon size={16} />}
        title="模板"
        subtitle="管理 Bot 模板与部署模板，快速复用已有配置与远端能力组合。"
      />
      <PageContent>
        <TemplatesSection />
      </PageContent>
    </div>
  );
}

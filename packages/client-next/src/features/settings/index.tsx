import { useState } from "react";
import { ErrorState, LoadingState, Tabs, TabsContent, TabsList, TabsTrigger } from "../../ui/kit/index.ts";
import { PageHeader, PageLayout } from "../../ui/layout/index.ts";
import { useSettingsData } from "./hooks/use-settings.ts";
import { errorMessage } from "./schema.ts";
import { AccountSection } from "./sections/AccountSection.tsx";
import { AppearanceSection } from "./sections/AppearanceSection.tsx";
import { AssistantSection } from "./sections/AssistantSection.tsx";
import { CodeAgentsSection } from "./sections/CodeAgentsSection.tsx";
import { DataSection } from "./sections/DataSection.tsx";
import { GeneralSection } from "./sections/GeneralSection.tsx";
import { ModelsSection } from "./sections/ModelsSection.tsx";
import { RuntimeSection } from "./sections/RuntimeSection.tsx";
import { VoiceSection } from "./sections/VoiceSection.tsx";

const TABS = [
  { value: "overview", label: "概览" },
  { value: "appearance", label: "外观" },
  { value: "models", label: "模型与系统" },
  { value: "code-agents", label: "执行手" },
  { value: "voice", label: "语音" },
  { value: "assistant", label: "助手" },
  { value: "data", label: "数据" },
  { value: "account", label: "关于与账号" },
] as const;

export function SettingsPage() {
  const [tab, setTab] = useState("overview");
  const { settingsQuery, saving, savePatch } = useSettingsData();

  const header = <PageHeader title="设置" subtitle="外观、模型、执行手、语音、助手与数据" />;

  if (!settingsQuery.data) {
    return (
      <PageLayout variant="settings" header={header}>
        {settingsQuery.isError ? (
          <ErrorState
            title="无法加载设置"
            message={errorMessage(settingsQuery.error)}
            onRetry={() => void settingsQuery.refetch()}
          />
        ) : (
          <LoadingState label="正在加载设置…" />
        )}
      </PageLayout>
    );
  }

  const view = settingsQuery.data;

  return (
    <PageLayout variant="settings" header={header}>
      {settingsQuery.isError ? (
        <div className="mb-4 rounded-xl border border-[color-mix(in_srgb,var(--warning)_30%,transparent)] bg-[color-mix(in_srgb,var(--warning)_10%,transparent)] px-3 py-2 text-[12px] leading-5 text-[var(--warning)]">
          刷新设置失败：{errorMessage(settingsQuery.error)}。当前显示的是上一次加载的数据。
        </div>
      ) : null}
      <Tabs value={tab} onValueChange={setTab} className="space-y-4">
        <div className="thin-scroll max-w-full min-w-0 overflow-x-auto overscroll-x-contain pb-1 mobile:overflow-visible mobile:pb-0">
          <TabsList className="h-auto w-max mobile:flex mobile:w-full mobile:flex-wrap mobile:gap-1" aria-label="设置分类">
            {TABS.map((item) => (
              <TabsTrigger
                key={item.value}
                value={item.value}
                className="min-h-9 shrink-0 whitespace-nowrap px-3 sm:min-h-7 sm:px-2.5 mobile:basis-[calc(25%-4px)] mobile:flex-1 mobile:justify-center mobile:px-2"
              >
                {item.label}
              </TabsTrigger>
            ))}
          </TabsList>
        </div>

        <TabsContent value="overview" forceMount className={tab === "overview" ? undefined : "hidden"}>
          <GeneralSection view={view} saving={saving} onSave={savePatch} />
        </TabsContent>

        <TabsContent
          value="appearance"
          forceMount
          className={tab === "appearance" ? undefined : "hidden"}
        >
          <AppearanceSection view={view} saving={saving} onSave={savePatch} />
        </TabsContent>

        <TabsContent value="models" forceMount className={tab === "models" ? undefined : "hidden"}>
          <div className="space-y-6">
            <ModelsSection view={view} saving={saving} onSave={savePatch} />
            <RuntimeSection view={view} saving={saving} onSave={savePatch} />
          </div>
        </TabsContent>

        <TabsContent
          value="code-agents"
          forceMount
          className={tab === "code-agents" ? undefined : "hidden"}
        >
          <CodeAgentsSection />
        </TabsContent>

        <TabsContent value="voice" forceMount className={tab === "voice" ? undefined : "hidden"}>
          <VoiceSection view={view} saving={saving} onSave={savePatch} />
        </TabsContent>

        <TabsContent
          value="assistant"
          forceMount
          className={tab === "assistant" ? undefined : "hidden"}
        >
          <AssistantSection />
        </TabsContent>

        <TabsContent value="data" forceMount className={tab === "data" ? undefined : "hidden"}>
          <DataSection />
        </TabsContent>

        <TabsContent
          value="account"
          forceMount
          className={tab === "account" ? undefined : "hidden"}
        >
          <AccountSection view={view} />
        </TabsContent>
      </Tabs>
    </PageLayout>
  );
}

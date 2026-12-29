import type {
  CodeAgentConfigView,
  CodeAgentProviderConfig,
  CodeAgentProviderView,
} from "@hl/contracts";
import { Badge, Button, Switch } from "../../ui/kit/index.ts";

type CapabilityField = "tools" | "mcpServers" | "skills";

export function CodeAgentCapabilitiesSection({
  provider,
  config,
  mcpNames,
  skillNames,
  onPatch,
}: {
  provider: CodeAgentProviderView;
  config: CodeAgentConfigView;
  mcpNames: string[];
  skillNames: string[];
  onPatch: (next: Partial<CodeAgentProviderConfig>) => void;
}) {
  const capabilityGroups: Array<{
    field: CapabilityField;
    title: string;
    hint: string;
    supported: boolean;
    reason?: string;
    options: string[];
  }> = [
    {
      field: "tools",
      title: "工具",
      hint: "只允许使用勾选的工具",
      supported: (provider.tools ?? []).length > 0,
      reason: "该执行手没有工具白名单开关",
      options: provider.tools ?? [],
    },
    {
      field: "mcpServers",
      title: "MCP",
      hint: "只把勾选的 MCP server 交给执行手",
      supported: provider.supportsMcp,
      reason: provider.mcpUnsupportedReason ?? "该执行手不支持由宿主下发 MCP",
      options: mcpNames,
    },
    {
      field: "skills",
      title: "Skills",
      hint: "只加载勾选的技能",
      supported: provider.supportsSkills,
      reason: provider.skillsUnsupportedReason ?? "该执行手没有技能白名单开关",
      options: skillNames,
    },
  ];

  return (
    <section className="space-y-2 rounded-xl border border-[var(--hairline)] p-3">
      <div className="text-[12.5px] font-semibold text-[var(--text-1)]">
        能力范围（全局默认）
      </div>
      {capabilityGroups.map((group) => {
        const selected = config[group.field];
        const strict = selected !== undefined;
        return (
          <div key={group.field} className="rounded-lg bg-[var(--surface-2)] px-3 py-2.5">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="text-[12px] font-medium text-[var(--text-1)]">
                  {group.title}
                </div>
                <div className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
                  {group.supported ? group.hint : group.reason}
                </div>
              </div>
              {group.supported ? (
                <Switch
                  checked={strict}
                  onCheckedChange={(next) =>
                    onPatch({
                      [group.field]: next ? group.options : undefined,
                    } as Partial<CodeAgentProviderConfig>)
                  }
                  aria-label={`仅用所选${group.title}`}
                />
              ) : (
                <Badge tone="neutral">不支持</Badge>
              )}
            </div>
            {group.supported && strict ? (
              <div className="mt-2 flex flex-wrap gap-1.5 border-t border-[var(--hairline)] pt-2">
                {group.options.length === 0 ? (
                  <span className="text-[11.5px] text-[var(--text-3)]">
                    暂无可选项：打开后执行手将完全不使用{group.title}
                  </span>
                ) : null}
                {group.options.map((name) => {
                  const checked = (selected ?? []).includes(name);
                  return (
                    <Button
                      key={name}
                      size="xs"
                      variant={checked ? "primary" : "secondary"}
                      onClick={() => {
                        const current: string[] = selected ?? [];
                        onPatch({
                          [group.field]: checked
                            ? current.filter((entry) => entry !== name)
                            : [...current, name],
                        } as Partial<CodeAgentProviderConfig>);
                      }}
                    >
                      {name}
                    </Button>
                  );
                })}
              </div>
            ) : null}
          </div>
        );
      })}
    </section>
  );
}

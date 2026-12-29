import { useState } from "react";
import { Plus, X } from "lucide-react";
import type { BotCapabilityPack, BotSettingsView } from "@hl/contracts";
import {
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Input,
  Switch,
} from "../../../ui/kit/index.ts";
import { toast } from "../../../ui/overlays/index.ts";
import type { UpdateBotSettingsInput } from "../hooks/useBotData.ts";

function ChipEditor({
  title,
  hint,
  items,
  draft,
  onDraft,
  onAdd,
  onRemove,
  max,
  limitLabel,
  placeholder,
  saving,
}: {
  title: string;
  hint: string;
  items: string[];
  draft: string;
  onDraft: (value: string) => void;
  onAdd: () => void;
  onRemove: (item: string) => void;
  max: number;
  limitLabel: string;
  placeholder: string;
  saving: boolean;
}) {
  return (
    <div>
      <div className="flex items-center justify-between gap-2">
        <span className="text-[12px] font-medium text-[var(--text-2)]">{title}</span>
        <span className="text-[11px] text-[var(--text-3)]">
          {items.length}/{max} 个{limitLabel}
        </span>
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        {items.length === 0 ? (
          <span className="text-[12px] text-[var(--text-3)]">{hint}</span>
        ) : (
          items.map((item) => (
            <span
              key={item}
              className="inline-flex max-w-full min-w-0 items-center gap-1 rounded-full border border-[var(--hairline)] bg-[var(--surface-2)] px-2 py-0.5 text-[11.5px] font-medium text-[var(--text-2)]"
            >
              <span className="min-w-0 break-all">{item}</span>
              <button
                type="button"
                aria-label={`移除 ${title} ${item}`}
                disabled={saving}
                onClick={() => onRemove(item)}
                className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-[var(--text-3)] transition hover:bg-[var(--surface-3)] hover:text-[var(--danger)] disabled:opacity-40"
              >
                <X size={9} />
              </button>
            </span>
          ))
        )}
      </div>
      <div className="mt-2 flex gap-2">
        <Input
          className="min-w-0 flex-1"
          value={draft}
          onChange={(event) => onDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              onAdd();
            }
          }}
          disabled={saving || items.length >= max}
          maxLength={80}
          placeholder={placeholder}
          aria-label={`添加${title}`}
        />
        <Button
          size="sm"
          variant="secondary"
          icon={<Plus size={13} />}
          onClick={onAdd}
          disabled={saving || !draft.trim() || items.length >= max}
          className="min-h-9 sm:min-h-8"
        >
          添加
        </Button>
      </div>
    </div>
  );
}

export function IdentityTeamCards({
  settings,
  patch,
  saving,
}: {
  settings: BotSettingsView;
  patch: (input: UpdateBotSettingsInput, successMessage?: string) => Promise<BotSettingsView | null>;
  saving: boolean;
}) {
  const [specialtyDraft, setSpecialtyDraft] = useState("");
  const [exampleDraft, setExampleDraft] = useState("");
  const [notForDraft, setNotForDraft] = useState("");
  const capability: BotCapabilityPack = settings.capability;
  const specialties = settings.specialties ?? [];

  const patchCapability = (partial: Partial<BotCapabilityPack>) =>
    patch({ capability: { ...capability, ...partial } }, "能力配置已更新");

  const addSpecialty = async () => {
    const value = specialtyDraft.trim().replace(/\s+/g, " ").slice(0, 24);
    if (!value) return;
    if (specialties.some((entry) => entry.toLowerCase() === value.toLowerCase())) {
      setSpecialtyDraft("");
      return;
    }
    if (specialties.length >= 8) {
      toast.error("专长标签最多 8 个");
      return;
    }
    const updated = await patch({ specialties: [...specialties, value] }, "专长标签已更新");
    if (updated) setSpecialtyDraft("");
  };

  const addExample = async () => {
    const value = exampleDraft.trim().slice(0, 80);
    if (!value || capability.examples.length >= 5) return;
    const updated = await patchCapability({ examples: [...capability.examples, value] });
    if (updated) setExampleDraft("");
  };

  const addNotFor = async () => {
    const value = notForDraft.trim().slice(0, 80);
    if (!value || capability.notFor.length >= 5) return;
    const updated = await patchCapability({ notFor: [...capability.notFor, value] });
    if (updated) setNotForDraft("");
  };

  return (
    <>
      <Card>
        <CardHeader className="flex-wrap gap-y-1">
          <CardTitle className="min-w-0">团队定位</CardTitle>
          <span className="shrink-0 text-[11px] text-[var(--text-3)]">{specialties.length}/8 个专长</span>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="text-[11.5px] leading-4 text-[var(--text-3)]">
            主助理的团队名册会带上职责与专长标签，用 @提及 或委派挑最合适的助理。
          </div>
          <ChipEditor
            title="专长标签"
            hint="还没有专长标签"
            items={specialties}
            draft={specialtyDraft}
            onDraft={setSpecialtyDraft}
            onAdd={() => void addSpecialty()}
            onRemove={(tag) =>
              void patch({ specialties: specialties.filter((entry) => entry !== tag) }, "专长标签已更新")
            }
            max={8}
            limitLabel="专长"
            placeholder="添加专长标签，如 代码调试、日程安排（回车保存）"
            saving={saving}
          />
          <div className="flex items-start justify-between gap-3 rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-2.5">
            <div className="min-w-0">
              <div className="text-[12px] font-medium text-[var(--text-1)]">允许从委派任务中学习</div>
              <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
                主助理/其他 Bot 委派来的任务完成后，允许沉淀专业知识、做事手册与技能；不会写个人事实，也不会自动改写人格。
              </p>
            </div>
            <Switch
              checked={settings.learnFromDelegation ?? true}
              disabled={saving}
              aria-label="允许从委派任务中学习"
              onCheckedChange={(checked) => void patch({ learnFromDelegation: checked }, "已更新委派学习设置")}
            />
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="flex-wrap gap-y-1">
          <CardTitle className="min-w-0">能力与边界</CardTitle>
          <span className="shrink-0 text-[11px] text-[var(--text-3)]">写入自动选人目录</span>
        </CardHeader>
        <CardContent className="space-y-5">
          <ChipEditor
            title="典型求助"
            hint="还没有示例，例如“帮我整理体检指标”"
            items={capability.examples}
            draft={exampleDraft}
            onDraft={setExampleDraft}
            onAdd={() => void addExample()}
            onRemove={(item) =>
              void patchCapability({ examples: capability.examples.filter((entry) => entry !== item) })
            }
            max={5}
            limitLabel="典型求助"
            placeholder="例如：帮我规划一次旅行"
            saving={saving}
          />
          <ChipEditor
            title="能力边界"
            hint="可选：写清楚不接的事，减少误派"
            items={capability.notFor}
            draft={notForDraft}
            onDraft={setNotForDraft}
            onAdd={() => void addNotFor()}
            onRemove={(item) =>
              void patchCapability({ notFor: capability.notFor.filter((entry) => entry !== item) })
            }
            max={5}
            limitLabel="边界"
            placeholder="例如：不负责支付或转账"
            saving={saving}
          />

          <div>
            <div className="text-[12px] font-medium text-[var(--text-2)]">自主级别</div>
            <div className="mt-2 grid gap-2 sm:grid-cols-2">
              {(
                [
                  {
                    key: "standard" as const,
                    title: "标准（推荐）",
                    desc: "只读、记笔记、建提醒等低风险事直接做；对外发送、花钱、删除等先问你。",
                  },
                  {
                    key: "cautious" as const,
                    title: "更谨慎",
                    desc: "所有会产生副作用的动作都先问你，只自动做查询与总结。",
                  },
                ] as const
              ).map((option) => {
                const active = capability.autonomy === option.key;
                return (
                  <button
                    key={option.key}
                    type="button"
                    disabled={saving}
                    onClick={() => {
                      if (!active) void patchCapability({ autonomy: option.key });
                    }}
                    className={
                      "rounded-xl border px-3 py-2.5 text-left transition disabled:opacity-50 " +
                      (active
                        ? "border-[var(--accent)] bg-[var(--surface-1)] ring-1 ring-[var(--accent)]"
                        : "border-[var(--hairline)] bg-[var(--surface-2)] hover:bg-[var(--surface-1)]")
                    }
                  >
                    <div className="text-[12px] font-medium text-[var(--text-1)]">{option.title}</div>
                    <div className="mt-1 text-[11.5px] leading-4 text-[var(--text-3)]">{option.desc}</div>
                  </button>
                );
              })}
            </div>
            <p className="mt-1.5 text-[11.5px] leading-4 text-[var(--text-3)]">
              高风险动作始终需要你确认，不能通过这里放宽。
            </p>
          </div>

          <div className="space-y-2 border-t border-[var(--hairline)] pt-4">
            {(
              [
                {
                  key: "lookAround" as const,
                  title: "只读巡视",
                  desc: "定时查看你的事，只生成建议，结果进入“今天”的简报，不直接弹通知。",
                },
                {
                  key: "followUps" as const,
                  title: "到期跟进",
                  desc: "到了约定跟进时间时，把这件事放进“今天”和简报。",
                },
              ] as const
            ).map((item) => (
              <div
                key={item.key}
                className="flex items-start justify-between gap-3 rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-2.5"
              >
                <div className="min-w-0">
                  <div className="text-[12px] font-medium text-[var(--text-1)]">{item.title}</div>
                  <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">{item.desc}</p>
                </div>
                <Switch
                  checked={capability.proactive[item.key]}
                  disabled={saving}
                  aria-label={item.title}
                  onCheckedChange={(checked) =>
                    void patchCapability({ proactive: { ...capability.proactive, [item.key]: checked } })
                  }
                />
              </div>
            ))}
            <div className="flex items-start justify-between gap-3 rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-2.5">
              <div className="min-w-0">
                <div className="text-[12px] font-medium text-[var(--text-1)]">读取敏感个人档案</div>
                <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
                  关闭时只能读取称呼、语言、通用偏好等基础分区；开启后可读取健康、财务等敏感分区。
                </p>
              </div>
              <Switch
                checked={capability.profileAccess === "full"}
                disabled={saving}
                aria-label="读取敏感个人档案"
                onCheckedChange={(checked) =>
                  void patchCapability({ profileAccess: checked ? "full" : "basic" })
                }
              />
            </div>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <div className="min-w-0">
            <CardTitle>电脑操作</CardTitle>
            <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
              该 Bot 使用电脑操作（截图、点击等）时，自动在工作区弹出远程桌面画面供实时观看。只读观看，不会代替你接管键鼠。
            </p>
          </div>
        </CardHeader>
        <CardContent>
          <div className="flex items-start justify-between gap-3 rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-2.5">
            <div className="min-w-0">
              <div className="text-[12px] font-medium text-[var(--text-1)]">自动弹出远程桌面</div>
              <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
                开启后可在工作区实时观看 Bot 的电脑操作画面。
              </p>
            </div>
            <Switch
              checked={settings.autoOpenRemoteDesktop ?? false}
              disabled={saving}
              aria-label="自动弹出远程桌面"
              onCheckedChange={(checked) =>
                void patch({ autoOpenRemoteDesktop: checked }, "电脑操作设置已更新")
              }
            />
          </div>
        </CardContent>
      </Card>
    </>
  );
}

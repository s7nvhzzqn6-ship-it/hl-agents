import { useEffect, useState } from "react";
import { Save } from "lucide-react";
import type { BotSettingsView } from "@hl/contracts";
import { Badge, Button, Card, CardContent, CardHeader, CardTitle, Textarea } from "../../../ui/kit/index.ts";
import type { UpdateBotSettingsInput } from "../hooks/useBotData.ts";

const SOUL_BLOCKS = {
  role: "## 角色\n- 你负责…",
  voice: "## 表达\n- 先说结论，再给细节\n- 不确定就直说不确定",
  principle: "## 工作原则\n- 动手前先确认目标\n- 完成后报告结果与依据",
  boundary: "## 边界\n- 不执行未经确认的破坏性操作\n- 不编造事实",
} as const;

type SoulBlockKey = keyof typeof SOUL_BLOCKS;

export function SoulEditor({
  settings,
  patch,
  saving,
}: {
  settings: BotSettingsView;
  patch: (input: UpdateBotSettingsInput, successMessage?: string) => Promise<BotSettingsView | null>;
  saving: boolean;
}) {
  const [soul, setSoul] = useState(settings.soul ?? "");

  useEffect(() => {
    setSoul(settings.soul ?? "");
  }, [settings.soul]);

  const dirty = soul !== (settings.soul ?? "");

  const insertBlock = (key: SoulBlockKey) => {
    setSoul((previous) => (previous.trimEnd() ? `${previous.trimEnd()}\n\n${SOUL_BLOCKS[key]}\n` : `${SOUL_BLOCKS[key]}\n`));
  };

  return (
    <Card>
      <CardHeader className="flex-wrap gap-y-2">
        <div className="min-w-0 flex-1">
          <CardTitle>人格（SOUL.md）</CardTitle>
          <p className="mt-0.5 text-[11.5px] text-[var(--text-3)]">保存后注入 system prompt，对新 Turn 生效。</p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2 [&_button]:min-h-9 sm:[&_button]:min-h-8">
          <span className="text-[11.5px] text-[var(--text-3)]">{soul.length} 字符</span>
          {dirty ? <Badge tone="warning">未保存</Badge> : null}
          <Button
            size="sm"
            variant="primary"
            icon={<Save size={13} />}
            loading={saving}
            disabled={saving || !soul.trim() || !dirty}
            onClick={() => void patch({ soul }, "人格已保存")}
          >
            保存人格
          </Button>
        </div>
      </CardHeader>
      <CardContent className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_220px]">
        <Textarea
          id="bot-soul-input"
          aria-label="SOUL 内容"
          value={soul}
          onChange={(event) => setSoul(event.target.value)}
          rows={18}
          spellCheck={false}
          placeholder={"# 名字\n一句话说明你是谁…\n\n## 表达\n- 先说结论，再给细节\n\n## 工作原则\n- 动手前先确认目标"}
          className="thin-scroll min-h-[320px] resize-y py-3 font-mono text-[12.5px] leading-6"
        />

        <aside className="space-y-3">
          <div className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] p-3">
            <div className="text-[11.5px] font-medium text-[var(--text-3)]">快速插入</div>
            <div className="mt-2 flex flex-col gap-1.5">
              {(
                [
                  ["role", "角色定位"],
                  ["voice", "表达风格"],
                  ["principle", "工作原则"],
                  ["boundary", "边界与禁止"],
                ] as const
              ).map(([key, label]) => (
                <Button
                  key={key}
                  size="xs"
                  variant="secondary"
                  className="min-h-9 justify-start sm:min-h-0"
                  onClick={() => insertBlock(key)}
                  disabled={saving}
                >
                  + {label}
                </Button>
              ))}
            </div>
          </div>
          <div className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] p-3">
            <div className="text-[11.5px] font-medium text-[var(--text-3)]">结构建议</div>
            <div className="mt-2 space-y-0.5 font-mono text-[11.5px] leading-5 text-[var(--text-3)]">
              <div># 名字</div>
              <div>一句话角色…</div>
              <div className="h-1" />
              <div>## 表达</div>
              <div>- 先说结论</div>
              <div className="h-1" />
              <div>## 工作原则</div>
              <div>- 确认目标再动手</div>
            </div>
          </div>
        </aside>
      </CardContent>
    </Card>
  );
}

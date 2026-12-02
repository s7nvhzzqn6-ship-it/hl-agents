/** 人格编辑：SOUL.md 原文 + 常用片段快捷插入 */
export function SoulTab({
  soul,
  saved,
  saving,
  onSoul,
  onSave,
  onInsertBlock,
}: {
  soul: string;
  saved: string;
  saving: boolean;
  onSoul: (value: string) => void;
  onSave: () => void;
  onInsertBlock: (kind: "role" | "voice" | "principle" | "boundary") => void;
}) {
  return (
  <div className="space-y-3">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="min-w-0">
        <div className="text-[13px] font-medium text-zinc-900">人格（SOUL.md）</div>
        <div className="mt-0.5 text-[11px] text-zinc-500">
          保存后注入 system prompt，对新 Turn 生效
        </div>
      </div>
      <div className="flex items-center gap-2">
        <span className="text-[11px] text-zinc-500">{soul.length} 字符</span>
        {soul !== saved ? (
          <span className="rounded-full bg-amber-400/20 px-2 py-0.5 text-[10px] text-amber-800">
            未保存
          </span>
        ) : null}
        <button
          type="button"
          onClick={onSave}
          disabled={saving || !soul.trim() || soul === saved}
          className="h-8 rounded-lg bg-zinc-900 px-3.5 text-[12px] font-medium text-white transition hover:bg-zinc-700 disabled:cursor-not-allowed disabled:opacity-40"
        >
          {saving ? "保存中" : "保存"}
        </button>
      </div>
    </div>

    <div className="grid gap-3 lg:grid-cols-[minmax(0,1fr)_208px]">
      <div className="rounded-xl bg-black/[0.03] ring-1 ring-black/[0.06] transition focus-within:ring-black/[0.16]">
        <textarea
          id="bot-soul-input"
          value={soul}
          onChange={(event) => onSoul(event.target.value)}
          rows={18}
          spellCheck={false}
          placeholder={"# 名字\n一句话说明你是谁…\n\n## 表达\n- 先说结论，再给细节\n\n## 工作原则\n- 动手前先确认目标"}
          className="thin-scroll block min-h-[320px] w-full resize-y rounded-xl bg-transparent px-4 py-3 font-mono text-[12.5px] leading-6 text-zinc-900 placeholder:text-zinc-400 focus:outline-none"
        />
      </div>

      <aside className="space-y-3">
        <div className="rounded-xl bg-black/[0.03] p-3">
          <div className="text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-500">
            快速插入
          </div>
          <div className="mt-2 flex flex-col gap-1.5">
            {(
              [
                ["role", "角色定位"],
                ["voice", "表达风格"],
                ["principle", "工作原则"],
                ["boundary", "边界与禁止"],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => onInsertBlock(key)}
                className="rounded-lg bg-white/70 px-2.5 py-1.5 text-left text-[12px] text-zinc-700 ring-1 ring-black/[0.06] transition hover:bg-white hover:text-zinc-900"
              >
                + {label}
              </button>
            ))}
          </div>
        </div>

        <div className="rounded-xl bg-black/[0.03] p-3">
          <div className="text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-500">
            结构建议
          </div>
          <div className="mt-2 space-y-0.5 font-mono text-[10.5px] leading-5 text-zinc-500">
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
    </div>
  </div>
  );
}

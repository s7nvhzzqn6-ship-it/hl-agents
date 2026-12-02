import { useState } from "react";
import type { QuickCommand } from "./app/helpers.ts";
import { DialogShell } from "./dialog-shell.tsx";

const SHORTCUTS: Array<{ keys: string; description: string }> = [
  { keys: "Ctrl / ⌘ + K", description: "打开全局搜索" },
  { keys: "Ctrl / ⌘ + /", description: "打开本帮助" },
  { keys: "Ctrl / ⌘ + Enter", description: "立即发送（忽略换行）" },
  { keys: "Enter", description: "发送消息" },
  { keys: "Shift + Enter", description: "换行" },
  { keys: "↑ / ↓", description: "翻阅输入历史" },
  { keys: "@", description: "提及并委托给其他 Bot" },
  { keys: "/", description: "插入快捷指令模板" },
  { keys: "Esc", description: "关闭候选/面板" },
];

/** 快捷键说明与用户自定义快捷指令管理 */
export function ShortcutHelpDialog({
  open,
  onClose,
  commands,
  onChange,
}: {
  open: boolean;
  onClose: () => void;
  commands: QuickCommand[];
  onChange: (commands: QuickCommand[]) => void;
}) {
  const [name, setName] = useState("");
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  if (!open) return null;

  function add(): void {
    const trimmedName = name.trim();
    const trimmedText = text.trim();
    if (!trimmedName || !trimmedText) {
      setError("请填写名称和模板内容");
      return;
    }
    if (commands.some((command) => command.name === trimmedName)) {
      setError("同名指令已存在");
      return;
    }
    onChange([
      ...commands,
      { id: "cmd-" + Date.now().toString(36), name: trimmedName, text: trimmedText },
    ]);
    setName("");
    setText("");
    setError(null);
  }

  return (
    <DialogShell
      title="快捷键与快捷指令"
      subtitle="在输入框敲 / 选择模板；自定义指令只保存在本机浏览器"
      onClose={onClose}
    >
      <section className="rounded-xl bg-black/[0.03] p-4">
        <div className="text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-500">
          键盘快捷键
        </div>
        <div className="mt-3 divide-y divide-black/[0.06]">
          {SHORTCUTS.map((item) => (
            <div key={item.keys} className="flex items-center justify-between gap-3 py-2">
              <span className="text-[12.5px] text-zinc-700">{item.description}</span>
              <kbd className="shrink-0 rounded-md border border-black/[0.08] bg-white px-2 py-0.5 font-sans text-[11px] text-zinc-600">
                {item.keys}
              </kbd>
            </div>
          ))}
        </div>
      </section>

      <section className="mt-4 rounded-xl bg-black/[0.03] p-4">
        <div className="text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-500">
          快捷指令
        </div>
        <div className="mt-3 flex flex-wrap gap-2">
          {commands.map((command) => (
            <span
              key={command.id}
              className="inline-flex items-center gap-1 rounded-lg bg-white px-2 py-1 text-[11.5px] text-zinc-700 ring-1 ring-black/[0.06]"
            >
              <span className="font-mono text-zinc-500">/</span>
              {command.name}
              {command.builtin ? (
                <span className="text-[10px] text-zinc-400">内置</span>
              ) : (
                <button
                  type="button"
                  onClick={() => onChange(commands.filter((entry) => entry.id !== command.id))}
                  className="ml-0.5 text-zinc-400 transition hover:text-rose-600"
                  aria-label={'删除快捷指令 ' + command.name}
                >
                  ×
                </button>
              )}
            </span>
          ))}
        </div>

        <div className="mt-4 grid gap-2 sm:grid-cols-[140px_1fr_auto]">
          <input
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="名称，如 周报"
            aria-label="快捷指令名称"
            className="h-9 rounded-lg border border-black/[0.08] bg-white px-2.5 text-[12px] text-zinc-900 focus:border-black/[0.18] focus:outline-none"
          />
          <input
            value={text}
            onChange={(event) => setText(event.target.value)}
            placeholder="模板内容，如：请按以下格式整理周报：\n"
            aria-label="快捷指令模板"
            className="h-9 rounded-lg border border-black/[0.08] bg-white px-2.5 text-[12px] text-zinc-900 focus:border-black/[0.18] focus:outline-none"
          />
          <button
            type="button"
            onClick={add}
            className="h-9 rounded-lg bg-zinc-900 px-3 text-[12px] font-medium text-white transition hover:bg-zinc-800"
          >
            添加
          </button>
        </div>
        {error ? <p className="mt-2 text-[11px] text-rose-600">{error}</p> : null}
        <p className="mt-2 text-[11px] leading-4 text-zinc-500">
          模板会插入到输入框，你可以在发送前继续编辑。
        </p>
      </section>
    </DialogShell>
  );
}

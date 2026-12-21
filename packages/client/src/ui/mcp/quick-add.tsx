import type { McpTestResultView } from "@hl/contracts";
import { PlusIcon } from "../icons.tsx";

/** 快速添加：只暴露名称 + 命令/URL，复杂配置走完整抽屉 */
export function QuickAddSection({
  open,
  onToggle,
  transport,
  onTransport,
  name,
  onName,
  command,
  onCommand,
  url,
  onUrl,
  confirm,
  onConfirm,
  result,
  busy,
  onCatalog,
  onImport,
  onDemo,
  onQuickTest,
  onQuickAdd,
  onFullForm,
}: {
  open: boolean;
  onToggle: () => void;
  transport: "stdio" | "http";
  onTransport: (transport: "stdio" | "http") => void;
  name: string;
  onName: (value: string) => void;
  command: string;
  onCommand: (value: string) => void;
  url: string;
  onUrl: (value: string) => void;
  confirm: boolean;
  onConfirm: (value: boolean) => void;
  result: McpTestResultView | null;
  busy: string | null;
  onCatalog: () => void;
  onImport: () => void;
  onDemo: () => void;
  onQuickTest: () => void;
  onQuickAdd: () => void;
  onFullForm: () => void;
}) {
  return (
<section className="rounded-2xl bg-black/[0.03] p-3.5 ring-1 ring-black/[0.06]">
  <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:gap-3">
    <div className="min-w-0 flex-1">
      <div className="text-[13px] font-medium text-zinc-900">添加 MCP server</div>
      <div className="mt-0.5 text-[12px] leading-4 text-zinc-500">
        stdio 命令或 HTTP endpoint；添加后默认停用，确认无误再启用
      </div>
    </div>
    <div className="flex flex-wrap gap-2">
    <button
      type="button"
      onClick={() => onCatalog()}
      disabled={busy !== null}
      className="h-8 shrink-0 rounded-lg bg-white px-3 text-[12px] text-zinc-700 ring-1 ring-black/[0.08] transition hover:bg-black/[0.03] disabled:opacity-40"
    >
      预设
    </button>
    <button
      type="button"
      onClick={() => onImport()}
      disabled={busy !== null}
      className="h-8 shrink-0 rounded-lg bg-white px-3 text-[12px] text-zinc-700 ring-1 ring-black/[0.08] transition hover:bg-black/[0.03] disabled:opacity-40"
    >
      导入
    </button>
    <button
      type="button"
      onClick={() => onDemo()}
      disabled={busy !== null}
      className="h-8 shrink-0 rounded-lg bg-white px-3 text-[12px] text-zinc-700 ring-1 ring-black/[0.08] transition hover:bg-black/[0.03] disabled:opacity-40"
    >
      {busy === "demo" ? "添加中…" : "添加示例"}
    </button>
    <button
      type="button"
      onClick={() => onToggle()}
      className="h-8 shrink-0 rounded-lg bg-white px-3 text-[12px] text-zinc-700 ring-1 ring-black/[0.08] transition hover:bg-black/[0.03]"
    >
      {open ? "收起" : "展开"}
    </button>
    </div>
  </div>
  {open ? (
    <div className="mt-3 space-y-2">
      <div className="flex gap-2">
        {(["stdio", "http"] as const).map((option) => (
          <button
            key={option}
            type="button"
            onClick={() => onTransport(option)}
            className={
              "h-8 flex-1 rounded-lg text-[12px] transition " +
              (transport === option
                ? "bg-zinc-900 font-medium text-white"
                : "bg-white text-zinc-600 ring-1 ring-black/[0.08] hover:bg-black/[0.03]")
            }
          >
            {option === "stdio" ? "stdio（本地进程）" : "http（远程）"}
          </button>
        ))}
      </div>
      <div className="grid gap-2 sm:grid-cols-2">
        <input
          value={name}
          aria-label="MCP server 名称"
          onChange={(event) => onName(event.target.value)}
          placeholder="名称，例如 filesystem"
          spellCheck={false}
          className="h-9 w-full rounded-lg border border-black/[0.08] bg-white px-3 font-mono text-[13px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none"
        />
        {transport === "stdio" ? (
          <input
            value={command}
            aria-label="启动命令"
            onChange={(event) => onCommand(event.target.value)}
            placeholder="命令，例如 npx"
            spellCheck={false}
            className="h-9 w-full rounded-lg border border-black/[0.08] bg-white px-3 font-mono text-[13px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none"
          />
        ) : (
          <input
            value={url}
            aria-label="MCP endpoint URL"
            onChange={(event) => onUrl(event.target.value)}
            placeholder="https://example.com/mcp"
            spellCheck={false}
            className="h-9 w-full rounded-lg border border-black/[0.08] bg-white px-3 font-mono text-[13px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none"
          />
        )}
      </div>
      {transport === "stdio" ? (
        <label className="flex items-start gap-2 rounded-xl bg-amber-400/10 p-2.5 text-[12px] leading-5 text-amber-800">
          <input
            type="checkbox"
            checked={confirm}
            onChange={(event) => onConfirm(event.target.checked)}
            className="mt-0.5"
          />
          <span>我理解该命令会在本机执行，并确认来源可信。</span>
        </label>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => onQuickTest()}
          disabled={!name.trim() || busy !== null}
          className="h-8 rounded-lg bg-white px-3 text-[12px] text-zinc-700 ring-1 ring-black/[0.08] transition hover:bg-black/[0.03] disabled:opacity-40"
        >
          {busy === "quick-test" ? "测试中…" : "测试连接"}
        </button>
        <button
          type="button"
          onClick={() => onQuickAdd()}
          disabled={!name.trim() || busy !== null}
          className="flex h-8 items-center gap-1 rounded-lg bg-zinc-900 px-3 text-[12px] font-medium text-white transition hover:bg-zinc-700 disabled:opacity-40"
        >
          <PlusIcon size={12} />
          添加
        </button>
        <button
          type="button"
          onClick={onFullForm}
          className="h-8 rounded-lg px-2 text-[12px] text-zinc-500 hover:bg-black/[0.05] hover:text-zinc-800"
        >
          完整配置（args / env / 工具过滤）
        </button>
      </div>
      {result ? (
        <div
          className={
            "rounded-xl px-3 py-2 text-[12px] " +
            (result.ok
              ? "bg-emerald-500/10 text-emerald-800"
              : "bg-rose-500/10 text-rose-700")
          }
        >
          {result.ok
            ? `连接成功，发现 ${result.tools.length} 个工具`
            : `连接失败：${result.error ?? "未知错误"}`}
        </div>
      ) : null}
    </div>
  ) : null}
</section>
  );
}

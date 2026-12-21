import type { Dispatch, SetStateAction } from "react";
import type { VaultKind } from "@hl/contracts";
import { ChevronDownIcon, PlusIcon, TrashIcon } from "../icons.tsx";
import { KINDS, KIND_META, type FieldDraft } from "./meta.ts";

/** 新增/编辑条目表单：字段值、加密标记与目标域都在这里维护 */
export function VaultEntryForm({
  mode,
  busy,
  title,
  onTitle,
  kind,
  onKind,
  tags,
  onTags,
  fields,
  onFields,
  hosts,
  onHosts,
  formError,
  currentId,
  onCancel,
  onSave,
  onAddField,
  onRemoveField,
}: {
  mode: "new" | "edit";
  busy: boolean;
  title: string;
  onTitle: (value: string) => void;
  kind: VaultKind;
  onKind: (kind: VaultKind) => void;
  tags: string;
  onTags: (value: string) => void;
  fields: FieldDraft[];
  onFields: Dispatch<SetStateAction<FieldDraft[]>>;
  hosts: string;
  onHosts: (value: string) => void;
  formError: string | null;
  currentId?: string;
  onCancel: () => void;
  onSave: () => void;
  onAddField: () => void;
  onRemoveField: (index: number) => void;
}) {
  const visibleDrafts = fields.filter((field) => !field.removed);

  return (
    <>
<div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-black/[0.06] px-3 py-2">
  <button
    type="button"
    onClick={onCancel}
    aria-label="返回条目"
    className="flex h-8 w-8 items-center justify-center rounded-lg text-zinc-500 hover:bg-black/[0.04] lg:hidden"
  >
    <ChevronDownIcon size={13} className="rotate-90" />
  </button>
  <span className="text-[12.5px] font-medium text-zinc-900">
    {mode === "new" ? "新增条目" : "编辑条目"}
  </span>
  {currentId ? (
    <span className="rounded-full bg-black/[0.04] px-2 py-0.5 font-mono text-[11.5px] text-zinc-500">
      {currentId}
    </span>
  ) : null}
  <div className="ml-auto flex items-center gap-1">
    <button
      type="button"
      onClick={onCancel}
      className="h-7 rounded-lg px-2 text-[12px] text-zinc-500 transition hover:bg-black/[0.04] hover:text-zinc-800"
    >
      取消
    </button>
    <button
      type="button"
      onClick={() => void onSave()}
      disabled={busy || !title.trim()}
      className="h-7 rounded-lg bg-zinc-900 px-2.5 text-[12px] font-medium text-white transition hover:bg-zinc-700 disabled:opacity-40"
    >
      {busy ? "保存中…" : mode === "new" ? "创建" : "保存"}
    </button>
  </div>
</div>

<div className="thin-scroll min-h-0 flex-1 overflow-y-auto">
  <div className="mx-auto w-full max-w-[680px] space-y-4 px-4 py-4 sm:px-6">
    {formError ? (
      <div className="rounded-lg border border-rose-500/25 bg-rose-500/10 px-2.5 py-2 text-[11.5px] leading-5 text-rose-700">
        {formError}
      </div>
    ) : null}
    <div className="grid gap-2.5 sm:grid-cols-2">
      <label className="block sm:col-span-2">
        <span className="text-[12px] text-zinc-500">标题</span>
        <input
          value={title}
          maxLength={200}
          onChange={(event) => onTitle(event.target.value)}
          placeholder={
            kind === "login"
              ? "例如 GitHub 登录"
              : kind === "contact"
                ? "例如 张三 联系方式"
                : "一句话说明这条内容"
          }
          className="mt-1 h-9 w-full rounded-lg border border-black/[0.08] px-2.5 text-[12.5px] focus:outline-none"
        />
      </label>
      <label className="block">
        <span className="text-[12px] text-zinc-500">类型</span>
        <select
          value={kind}
          onChange={(event) => onKind(event.target.value as VaultKind)}
          disabled={mode === "edit"}
          className="mt-1 h-9 w-full rounded-lg border border-black/[0.08] bg-white px-2 text-[12.5px] focus:outline-none disabled:bg-black/[0.02]"
        >
          {KINDS.map((kind) => (
            <option key={kind} value={kind}>
              {KIND_META[kind].label} — {KIND_META[kind].hint}
            </option>
          ))}
        </select>
      </label>
      <label className="block">
        <span className="text-[12px] text-zinc-500">标签（逗号分隔）</span>
        <input
          value={tags}
          onChange={(event) => onTags(event.target.value)}
          placeholder="work, personal"
          className="mt-1 h-9 w-full rounded-lg border border-black/[0.08] px-2.5 text-[12.5px] focus:outline-none"
        />
      </label>
    </div>

    <div>
      <div className="mb-1.5 flex items-center justify-between">
        <span className="text-[12px] text-zinc-500">字段</span>
        <button
          type="button"
          onClick={onAddField}
          className="flex items-center gap-1 text-[12px] text-zinc-500 transition hover:text-zinc-800"
        >
          <PlusIcon size={11} />
          添加字段
        </button>
      </div>
      <div className="space-y-2">
        {visibleDrafts.map((draft) => {
          const index = fields.indexOf(draft);
          return (
            <div
              key={index}
              className="rounded-xl border border-black/[0.07] bg-[#fcfcfc] p-2.5"
            >
              <div className="flex items-center gap-1.5">
                <input
                  value={draft.label}
                  maxLength={40}
                  onChange={(event) =>
                    onFields((prev) =>
                      prev.map((field, position) =>
                        position === index
                          ? { ...field, label: event.target.value }
                          : field,
                      ),
                    )
                  }
                  placeholder="字段名，如 用户名"
                  className="h-8 min-w-0 flex-1 rounded-lg border border-black/[0.08] bg-white px-2 text-[12px] focus:outline-none"
                />
                <label className="flex shrink-0 items-center gap-1 text-[11.5px] text-zinc-500">
                  <input
                    type="checkbox"
                    checked={draft.secret}
                    onChange={(event) =>
                      onFields((prev) =>
                        prev.map((field, position) =>
                          position === index
                            ? { ...field, secret: event.target.checked }
                            : field,
                        ),
                      )
                    }
                  />
                  加密
                </label>
                <button
                  type="button"
                  onClick={() => onRemoveField(index)}
                  aria-label="删除字段"
                  className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-zinc-400 transition hover:bg-rose-500/10 hover:text-rose-600"
                >
                  <TrashIcon size={11} />
                </button>
              </div>
              <input
                value={draft.value}
                onChange={(event) =>
                  onFields((prev) =>
                    prev.map((field, position) =>
                      position === index
                        ? { ...field, value: event.target.value }
                        : field,
                    ),
                  )
                }
                type={draft.secret ? "password" : "text"}
                autoComplete={draft.secret ? "new-password" : "off"}
                placeholder={
                  draft.existing && draft.secret
                    ? "已保存 · 留空表示不修改"
                    : "填写内容"
                }
                className="mt-1.5 h-8 w-full rounded-lg border border-black/[0.08] bg-white px-2 font-mono text-[12px] focus:outline-none"
              />
            </div>
          );
        })}
        {visibleDrafts.length === 0 ? (
          <p className="rounded-lg bg-black/[0.03] px-3 py-4 text-center text-[12px] text-zinc-500">
            至少添加一个字段
          </p>
        ) : null}
      </div>
    </div>

    <label className="block">
      <span className="text-[12px] text-zinc-500">
        可用目标域（可选，逗号分隔）
      </span>
      <input
        value={hosts}
        onChange={(event) => onHosts(event.target.value)}
        placeholder="github.com, *.example.com"
        className="mt-1 h-9 w-full rounded-lg border border-black/[0.08] px-2.5 font-mono text-[12px] focus:outline-none"
      />
      <span className="mt-1 block text-[11.5px] leading-4 text-zinc-400">
        设置后只有命中这些域名的 http/browser 请求能用它；bash 与 MCP 将无法取用。
      </span>
    </label>
    <p className="text-[11.5px] leading-4 text-zinc-400">
      「加密」字段以 AES-256-GCM 落盘，Bot 只能拿到 vault:// 引用；保存与取用都会写审计。
    </p>
  </div>
</div>
    </>
  );
}

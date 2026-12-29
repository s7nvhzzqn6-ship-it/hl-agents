import { Command } from "cmdk";
import { Search } from "lucide-react";
import type { ReactNode } from "react";
import { Modal } from "./Modal.tsx";
import { cn } from "../kit/utils.ts";

export interface CommandItem {
  id: string;
  label: string;
  hint?: string;
  icon?: ReactNode;
  keywords?: string;
  onSelect: () => void;
}

export function CommandMenu({
  open,
  onOpenChange,
  title = "搜索",
  placeholder = "搜索…",
  items,
  emptyText = "没有匹配结果",
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title?: string;
  placeholder?: string;
  items: CommandItem[];
  emptyText?: string;
}) {
  return (
    <Modal open={open} onOpenChange={onOpenChange} title={title} size="md" hideClose className="sm:max-w-[560px]">
      <Command className="flex flex-col gap-2">
        <div className="flex items-center gap-2 rounded-lg border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5">
          <Search size={14} className="text-[var(--text-3)]" />
          <Command.Input
            autoFocus
            placeholder={placeholder}
            className="h-9 min-w-0 flex-1 bg-transparent text-[13px] text-[var(--text-1)] outline-none placeholder:text-[var(--text-3)]"
          />
        </div>
        <Command.List className="thin-scroll max-h-[60dvh] overflow-y-auto">
          <Command.Empty className="py-6 text-center text-[12px] text-[var(--text-3)]">{emptyText}</Command.Empty>
          {items.map((item) => (
            <Command.Item
              key={item.id}
              value={`${item.label} ${item.keywords ?? ""}`}
              onSelect={() => {
                item.onSelect();
                onOpenChange(false);
              }}
              className={cn(
                "flex cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-[12.5px] text-[var(--text-1)] outline-none data-[selected=true]:bg-[var(--surface-2)]",
              )}
            >
              {item.icon}
              <span className="min-w-0 flex-1 truncate">{item.label}</span>
              {item.hint ? <span className="shrink-0 text-[11px] text-[var(--text-3)]">{item.hint}</span> : null}
            </Command.Item>
          ))}
        </Command.List>
      </Command>
    </Modal>
  );
}

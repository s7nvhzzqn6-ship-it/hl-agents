import { useState } from "react";
import type { BotSummary } from "@hl/contracts";
import { api } from "../core/index.ts";
import { Avatar, Button, Checkbox, FieldLabel, Input } from "../ui/kit/index.ts";
import { Modal, toast } from "../ui/overlays/index.ts";

export function CreateLocalRoomModal({
  open,
  bots,
  onOpenChange,
  onCreated,
}: {
  open: boolean;
  bots: BotSummary[];
  onOpenChange: (open: boolean) => void;
  onCreated: (roomId: string) => void;
}) {
  const [name, setName] = useState("");
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const activeBots = bots.filter((bot) => bot.status === "active");
  const reset = (): void => {
    setName("");
    setSelected(new Set());
    setError(null);
  };
  const toggle = (id: string): void => {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };
  const submit = async (): Promise<void> => {
    const trimmed = name.trim();
    if (!trimmed) {
      setError("请输入群聊名称");
      return;
    }
    if (selected.size === 0) {
      setError("请至少选择一个 Bot");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result = await api.createRoom({
        name: trimmed,
        members: [...selected].map((id) => ({ botId: id })),
      });
      toast.success("群聊已创建");
      onOpenChange(false);
      reset();
      onCreated(result.room.id);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onOpenChange={(value) => {
        if (!value) reset();
        onOpenChange(value);
      }}
      title="新建本地群聊"
      description="本地群聊中的 Bot 都在当前主电脑上运行"
      footer={
        <>
          <Button
            variant="ghost"
            onClick={() => {
              reset();
              onOpenChange(false);
            }}
          >
            取消
          </Button>
          <Button variant="primary" loading={busy} disabled={!name.trim() || selected.size === 0} onClick={() => void submit()}>
            创建群聊
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <label className="block">
          <FieldLabel htmlFor="local-room-name">群聊名称</FieldLabel>
          <Input
            id="local-room-name"
            autoFocus
            maxLength={48}
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="例如：发布小组"
          />
        </label>
        <div>
          <FieldLabel>选择群成员 Bot</FieldLabel>
          {activeBots.length === 0 ? (
            <div className="rounded-xl border border-dashed border-[var(--hairline-strong)] px-3 py-3 text-[12px] text-[var(--text-3)]">
              没有活跃的 Bot，请先到「助理团队」创建或启用 Bot。
            </div>
          ) : (
            <div className="thin-scroll mt-1 max-h-56 space-y-1 overflow-y-auto pr-1">
              {activeBots.map((bot) => (
                <label
                  key={bot.id}
                  className="flex cursor-pointer items-center gap-2.5 rounded-xl border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5 py-2 transition hover:bg-[var(--surface-2)]"
                >
                  <Checkbox checked={selected.has(bot.id)} onCheckedChange={() => toggle(bot.id)} aria-label={`选择 ${bot.name}`} />
                  <Avatar name={bot.name} seed={bot.id} size={24} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[12.5px] font-medium text-[var(--text-1)]">{bot.name}</span>
                    <span className="block truncate text-[11px] text-[var(--text-3)]">{bot.purpose || "Bot"}</span>
                  </span>
                </label>
              ))}
            </div>
          )}
        </div>
        {error ? (
          <div role="alert" className="rounded-lg bg-rose-50 px-3 py-2 text-[12px] text-rose-700">
            {error}
          </div>
        ) : null}
      </div>
    </Modal>
  );
}

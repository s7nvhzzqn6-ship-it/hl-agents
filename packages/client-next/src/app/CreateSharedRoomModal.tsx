import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { gatewayApi } from "../core/index.ts";
import { Avatar, Button, Checkbox, EmptyState, FieldLabel, Input, LoadingState, Select } from "../ui/kit/index.ts";
import { Modal, toast } from "../ui/overlays/index.ts";

export function CreateSharedRoomModal({
  open,
  onOpenChange,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: (roomId: string) => void;
}) {
  const [name, setName] = useState("");
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [replyMode, setReplyMode] = useState<"mentions" | "all">("mentions");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const botsQuery = useQuery({
    queryKey: ["shared-room-my-bots"],
    queryFn: () => gatewayApi.sharedRoomMyBots(),
    enabled: open,
    staleTime: 5_000,
  });
  const bots = botsQuery.data?.bots ?? [];
  const reset = (): void => {
    setName("");
    setSelected(new Set());
    setReplyMode("mentions");
    setError(null);
  };
  const toggle = (botId: string): void => {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(botId)) next.delete(botId);
      else next.add(botId);
      return next;
    });
  };
  const submit = async (): Promise<void> => {
    const trimmed = name.trim();
    if (!trimmed) {
      setError("请输入群聊名称");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result = await gatewayApi.createSharedRoom({
        name: trimmed,
        ...(selected.size > 0 ? { botIds: [...selected] } : {}),
        replyMode,
      });
      toast.success("共享群聊已创建");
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
      title="新建共享群聊"
      description="邀请其他 Gateway 用户和各自的 Bot；其他成员的 Bot 默认仅被 @ 时回答、安全模式"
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
          <Button variant="primary" loading={busy} disabled={!name.trim()} onClick={() => void submit()}>
            创建群聊
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <label className="block">
          <FieldLabel htmlFor="shared-room-name">群聊名称</FieldLabel>
          <Input
            id="shared-room-name"
            autoFocus
            maxLength={48}
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="例如：产品讨论群"
          />
        </label>
        <label className="block">
          <FieldLabel htmlFor="shared-room-mode">没人被 @ 时谁回答</FieldLabel>
          <Select id="shared-room-mode" value={replyMode} onChange={(event) => setReplyMode(event.target.value as "mentions" | "all")}>
            <option value="mentions">仅 @ Bot 时回答（推荐）</option>
            <option value="all">所有按群规则回答的 Bot</option>
          </Select>
        </label>
        <div>
          <FieldLabel>带入我的 Bot（可选，仅在线）</FieldLabel>
          {botsQuery.isLoading ? (
            <LoadingState label="正在读取主电脑上的 Bot…" className="py-4" />
          ) : bots.length === 0 ? (
            <EmptyState
              className="py-4"
              title="没有可邀请的 Bot"
              description="请确认主电脑在线并已登录 Gateway；也可以先创建群聊，稍后在群聊里邀请自己的 Bot。"
            />
          ) : (
            <div className="thin-scroll mt-1 max-h-52 space-y-1 overflow-y-auto pr-1">
              {bots.map((bot) => (
                <label
                  key={bot.botId}
                  className="flex cursor-pointer items-center gap-2.5 rounded-xl border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5 py-2 transition hover:bg-[var(--surface-2)]"
                >
                  <Checkbox
                    checked={selected.has(bot.botId)}
                    disabled={!bot.online}
                    onCheckedChange={() => toggle(bot.botId)}
                    aria-label={`选择 ${bot.name}`}
                  />
                  <Avatar name={bot.name} seed={bot.botId} size={24} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[12.5px] font-medium text-[var(--text-1)]">{bot.name}</span>
                    <span className="block truncate text-[11px] text-[var(--text-3)]">
                      {bot.purpose || "Bot"} · {bot.online ? "在线" : "离线"}
                    </span>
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

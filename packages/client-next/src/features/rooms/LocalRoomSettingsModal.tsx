import { useEffect, useState } from "react";
import type { RoomReplyMode, RoomView } from "@hl/contracts";
import { api } from "../../core/index.ts";
import { Button, FieldLabel, Input, Select, Switch } from "../../ui/kit/index.ts";
import { ConfirmDialog, Modal, toast } from "../../ui/overlays/index.ts";
import { errorMessage } from "./util.ts";

export function LocalRoomSettingsModal({
  room,
  open,
  onClose,
  onSaved,
  onDeleted,
  onUpgrade,
}: {
  room: RoomView;
  open: boolean;
  onClose: () => void;
  onSaved: (room: RoomView) => void;
  onDeleted: (roomId: string) => void;
  onUpgrade?: () => Promise<void>;
}) {
  const [name, setName] = useState(room.name);
  const [replyKind, setReplyKind] = useState<RoomReplyMode["kind"]>(room.replyMode.kind);
  const [defaultBotId, setDefaultBotId] = useState(room.replyMode.kind === "bot" ? room.replyMode.botId : "");
  const [handoffEnabled, setHandoffEnabled] = useState(room.autoHandoff.enabled);
  const [maxAuto, setMaxAuto] = useState(room.autoHandoff.maxAutoTurns === null ? "null" : String(room.autoHandoff.maxAutoTurns));
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [upgradeOpen, setUpgradeOpen] = useState(false);
  const [upgrading, setUpgrading] = useState(false);

  useEffect(() => {
    if (!open) return;
    setName(room.name);
    setReplyKind(room.replyMode.kind);
    setDefaultBotId(room.replyMode.kind === "bot" ? room.replyMode.botId : "");
    setHandoffEnabled(room.autoHandoff.enabled);
    setMaxAuto(room.autoHandoff.maxAutoTurns === null ? "null" : String(room.autoHandoff.maxAutoTurns));
  }, [open, room]);

  const members = room.members.filter((member) => member.state === "active");
  const selectedDefault = members.some((member) => member.botId === defaultBotId)
    ? defaultBotId
    : (members[0]?.botId ?? "");

  const save = async (): Promise<void> => {
    const trimmed = name.trim();
    if (!trimmed) {
      toast.error("群聊名称不能为空");
      return;
    }
    if (replyKind === "bot" && !selectedDefault) {
      toast.error("请选择默认回答的成员");
      return;
    }
    setSaving(true);
    try {
      const replyMode: RoomReplyMode =
        replyKind === "bot"
          ? { kind: "bot", botId: selectedDefault }
          : replyKind === "mentions"
            ? { kind: "mentions" }
            : { kind: "all" };
      const result = await api.updateRoom(room.id, {
        revision: room.revision,
        name: trimmed,
        replyMode,
        autoHandoff: { enabled: handoffEnabled, maxAutoTurns: maxAuto === "null" ? null : Number(maxAuto) },
      });
      toast.success("群设置已保存");
      onSaved(result.room);
      onClose();
    } catch (caught) {
      toast.error(errorMessage(caught));
    } finally {
      setSaving(false);
    }
  };

  const upgradeRoom = async (): Promise<void> => {
    if (!onUpgrade) return;
    setUpgrading(true);
    try {
      await onUpgrade();
      setUpgradeOpen(false);
    } catch (caught) {
      toast.error(errorMessage(caught));
    } finally {
      setUpgrading(false);
    }
  };

  const removeRoom = async (): Promise<void> => {
    setDeleting(true);
    try {
      await api.deleteRoom(room.id);
      toast.success("群聊已删除");
      setConfirmDelete(false);
      onClose();
      onDeleted(room.id);
    } catch (caught) {
      toast.error(errorMessage(caught));
      setDeleting(false);
    }
  };

  return (
    <>
      <Modal
        open={open}
        onOpenChange={(next) => {
          if (!next) onClose();
        }}
        title="群设置"
        description="修改群聊名称、默认回答方式与自动接龙规则。"
        footer={
          <>
            <Button variant="ghost" onClick={onClose} disabled={saving}>
              取消
            </Button>
            <Button variant="primary" loading={saving} onClick={() => void save()}>
              保存设置
            </Button>
          </>
        }
      >
        <div className="min-w-0 space-y-4">
          <div>
            <FieldLabel htmlFor="local-room-name">群聊名称</FieldLabel>
            <Input
              id="local-room-name"
              value={name}
              maxLength={48}
              onChange={(event) => setName(event.target.value)}
            />
          </div>

          <div className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)]/60 p-3">
            <FieldLabel htmlFor="local-room-reply-mode">没人被 @ 时谁回答</FieldLabel>
            <Select
              id="local-room-reply-mode"
              value={replyKind}
              onChange={(event) => setReplyKind(event.target.value as RoomReplyMode["kind"])}
            >
              <option value="bot">指定成员回答</option>
              <option value="mentions">仅被 @ 时回答</option>
              <option value="all">全部成员回答</option>
            </Select>
            {replyKind === "bot" ? (
              <div className="mt-2">
                <FieldLabel htmlFor="local-room-default-bot">默认回答者</FieldLabel>
                <Select
                  id="local-room-default-bot"
                  value={selectedDefault}
                  onChange={(event) => setDefaultBotId(event.target.value)}
                >
                  {members.map((member) => (
                    <option key={member.botId} value={member.botId}>
                      {member.nickname}
                      {member.bot?.available === false ? "（不可用）" : ""}
                    </option>
                  ))}
                </Select>
              </div>
            ) : null}
            <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-[var(--hairline)] pt-3">
              <Switch
                id="local-room-handoff"
                checked={handoffEnabled}
                onCheckedChange={setHandoffEnabled}
              />
              <label htmlFor="local-room-handoff" className="text-[12.5px] text-[var(--text-2)]">
                允许成员互相 @（自动接龙）
              </label>
              <Select
                aria-label="自动接龙次数上限"
                className="ml-auto h-8 w-auto max-w-full"
                value={maxAuto}
                disabled={!handoffEnabled}
                onChange={(event) => setMaxAuto(event.target.value)}
              >
                <option value="2">每条最多 2 次</option>
                <option value="3">每条最多 3 次</option>
                <option value="5">每条最多 5 次</option>
                <option value="null">不限次数（每人一次）</option>
              </Select>
            </div>
          </div>

          {onUpgrade ? (
            <div className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)]/60 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-[12.5px] font-medium text-[var(--text-1)]">升级为共享群聊</div>
                  <div className="mt-0.5 break-words text-[11.5px] leading-5 text-[var(--text-3)]">
                    创建 Gateway 共享群聊，邀请好友并带入当前群里的在线 Bot；仅导入文字时间线与已完成的 Bot 回复，原附件保留在本地存档。
                  </div>
                </div>
                <Button size="sm" variant="secondary" onClick={() => setUpgradeOpen(true)}>
                  升级为共享群聊…
                </Button>
              </div>
            </div>
          ) : null}

          <div className="rounded-xl border border-rose-200 bg-rose-50/50 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="text-[12.5px] font-medium text-rose-700">删除群聊</div>
                <div className="mt-0.5 break-words text-[11.5px] text-rose-600/80">
                  删除群聊与聊天记录，不会删除 Bot、私聊或它们的记忆。
                </div>
              </div>
              <Button
                size="sm"
                variant="danger-ghost"
                className="border border-rose-300"
                onClick={() => setConfirmDelete(true)}
              >
                删除…
              </Button>
            </div>
          </div>
        </div>
      </Modal>

      <ConfirmDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title="删除群聊"
        description="删除群聊与聊天记录，不会删除 Bot、私聊或它们的记忆。此操作不可撤销。"
        confirmLabel="确认删除"
        destructive
        busy={deleting}
        onConfirm={removeRoom}
      />
      <ConfirmDialog
        open={upgradeOpen}
        onOpenChange={setUpgradeOpen}
        title="升级为共享群聊"
        description="会创建一个新的 Gateway 共享群聊并导入当前文字记录与已完成的 Bot 回复；本地群聊仍保留，原附件不会迁移。需要先登录 Gateway 且主电脑在线。"
        confirmLabel="确认升级"
        busy={upgrading}
        onConfirm={upgradeRoom}
      />
    </>
  );
}

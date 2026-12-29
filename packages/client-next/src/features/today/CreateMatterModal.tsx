import { useEffect, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { BotSummary, MatterAssignee } from "@hl/contracts";
import { api } from "../../core/index.ts";
import { Button, FieldLabel, Input, Select, Textarea } from "../../ui/kit/index.ts";
import { Modal, toast } from "../../ui/overlays/index.ts";
import { errorMessage, fromLocalDateTimeInput } from "./helpers.ts";
import { invalidateToday } from "./hooks.ts";

export function CreateMatterModal({
  open,
  onOpenChange,
  bots,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  bots: BotSummary[];
}) {
  const queryClient = useQueryClient();
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [doneMeans, setDoneMeans] = useState("");
  const [assigneeKind, setAssigneeKind] = useState<"bot" | "owner">("bot");
  const [botId, setBotId] = useState("");
  const [followUpValue, setFollowUpValue] = useState("");

  const defaultBot = bots.find((bot) => bot.primary || bot.id === "main") ?? bots[0];

  useEffect(() => {
    if (!open) return;
    setTitle("");
    setDescription("");
    setDoneMeans("");
    setAssigneeKind(bots.length > 0 ? "bot" : "owner");
    setBotId(defaultBot?.id ?? "");
    setFollowUpValue("");
  }, [open, bots.length, defaultBot?.id]);

  const create = useMutation({
    mutationFn: () => {
      const ownerBotId = botId || defaultBot?.id;
      const assignee: MatterAssignee =
        assigneeKind === "bot" && botId ? { kind: "bot", botId } : { kind: "owner" };
      const followUpAt = fromLocalDateTimeInput(followUpValue);
      return api.createMatter({
        title: title.trim(),
        ...(description.trim() ? { description: description.trim() } : {}),
        ...(doneMeans.trim() ? { doneMeans: doneMeans.trim() } : {}),
        ...(ownerBotId ? { ownerBotId } : {}),
        assignee,
        ...(followUpAt ? { followUpAt } : {}),
      });
    },
    onSuccess: (result) => {
      toast.success(`已创建事项 #${result.matter.number}`);
      void invalidateToday(queryClient);
      onOpenChange(false);
    },
    onError: (error) => toast.error(`创建失败：${errorMessage(error)}`),
  });

  const canSubmit = title.trim().length > 0 && !create.isPending;

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title="新建事项"
      description="记下一件需要持续跟进的事，交给助理或自己跟进。"
      size="md"
      footer={
        <>
          <Button variant="ghost" disabled={create.isPending} onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button
            variant="primary"
            loading={create.isPending}
            disabled={!canSubmit}
            onClick={() => create.mutate()}
          >
            创建事项
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <div>
          <FieldLabel htmlFor="matter-title">标题</FieldLabel>
          <Input
            id="matter-title"
            value={title}
            autoFocus
            onChange={(event) => setTitle(event.target.value)}
            placeholder="例如：确认下周出差的行程"
            onKeyDown={(event) => {
              if (event.key === "Enter" && canSubmit && !event.nativeEvent.isComposing) {
                create.mutate();
              }
            }}
          />
        </div>
        <div>
          <FieldLabel htmlFor="matter-done-means">要办成什么样</FieldLabel>
          <Textarea
            id="matter-done-means"
            value={doneMeans}
            onChange={(event) => setDoneMeans(event.target.value)}
            rows={2}
            placeholder="可选：怎样算办成"
          />
        </div>
        <div>
          <FieldLabel htmlFor="matter-description">说明</FieldLabel>
          <Textarea
            id="matter-description"
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            rows={3}
            placeholder="可选：补充背景或要求"
          />
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <FieldLabel htmlFor="matter-assignee">谁来跟进</FieldLabel>
            <Select
              id="matter-assignee"
              value={assigneeKind}
              onChange={(event) =>
                setAssigneeKind(event.target.value === "owner" ? "owner" : "bot")
              }
            >
              <option value="bot" disabled={bots.length === 0}>
                交给助理
              </option>
              <option value="owner">我自己跟进</option>
            </Select>
          </div>
          <div>
            <FieldLabel htmlFor="matter-bot">负责助理</FieldLabel>
            <Select
              id="matter-bot"
              value={botId}
              disabled={assigneeKind !== "bot" || bots.length === 0}
              onChange={(event) => setBotId(event.target.value)}
            >
              {bots.length === 0 ? <option value="">暂无可用助理</option> : null}
              {bots.map((bot) => (
                <option key={bot.id} value={bot.id}>
                  {bot.name}
                </option>
              ))}
            </Select>
          </div>
        </div>
        <div>
          <FieldLabel htmlFor="matter-followup">下次跟进时间</FieldLabel>
          <Input
            id="matter-followup"
            type="datetime-local"
            value={followUpValue}
            onChange={(event) => setFollowUpValue(event.target.value)}
            className="w-[220px] max-w-full"
          />
          <p className="mt-1 text-[11px] leading-4 text-[var(--text-3)]">
            可选；到时间后这件事会在“今天”里标记为「该跟进了」。
          </p>
        </div>
      </div>
    </Modal>
  );
}

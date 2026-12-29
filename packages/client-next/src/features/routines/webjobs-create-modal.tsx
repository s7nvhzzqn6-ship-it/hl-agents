import { useState } from "react";
import { Button, ErrorState, FieldLabel, Input, Select, Textarea } from "../../ui/kit/index.ts";
import { Modal } from "../../ui/overlays/index.ts";
import { errorMessage } from "./helpers.ts";

export interface WebJobCreateDraft {
  title: string;
  goal: string;
  botId: string;
  domain?: string;
  url?: string;
  steps?: Array<{ title: string }>;
}

export interface WebJobBotChoice {
  id: string;
  name: string;
  status: string;
}

export function WebJobCreateModal({
  bots,
  defaultBotId,
  saving,
  onClose,
  onSave,
}: {
  bots: WebJobBotChoice[];
  defaultBotId: string | null;
  saving: boolean;
  onClose: () => void;
  onSave: (input: WebJobCreateDraft) => Promise<void>;
}) {
  const [title, setTitle] = useState("");
  const [goal, setGoal] = useState("");
  const [botId, setBotId] = useState(
    defaultBotId && bots.some((bot) => bot.id === defaultBotId)
      ? defaultBotId
      : bots.find((bot) => bot.status === "active")?.id ?? bots[0]?.id ?? "",
  );
  const [domain, setDomain] = useState("");
  const [url, setUrl] = useState("");
  const [stepsText, setStepsText] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const valid = title.trim().length > 0 && goal.trim().length > 0 && Boolean(botId);

  async function submit(): Promise<void> {
    if (!valid || saving) return;
    setFormError(null);
    const steps = stepsText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(0, 40)
      .map((line) => ({ title: line }));
    try {
      await onSave({
        title: title.trim(),
        goal: goal.trim(),
        botId,
        ...(domain.trim() ? { domain: domain.trim() } : {}),
        ...(url.trim() ? { url: url.trim() } : {}),
        ...(steps.length > 0 ? { steps } : {}),
      });
    } catch (error) {
      setFormError(errorMessage(error));
    }
  }

  return (
    <Modal
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title="新建网页任务"
      description="记录目标、步骤与检查点；需要人工接管时会显示在任务卡片上。"
      size="lg"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={saving}>
            取消
          </Button>
          <Button
            variant="primary"
            loading={saving}
            disabled={!valid}
            onClick={() => void submit()}
            data-testid="webjob-save"
          >
            {saving ? "创建中…" : "创建任务"}
          </Button>
        </>
      }
    >
      <div className="space-y-3.5">
        {formError ? <ErrorState title="创建失败" message={formError} /> : null}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <FieldLabel htmlFor="webjob-title">任务名称</FieldLabel>
            <Input
              id="webjob-title"
              data-testid="webjob-title"
              value={title}
              maxLength={120}
              onChange={(event) => setTitle(event.target.value)}
              placeholder="例如：预约体检"
            />
          </div>
          <div>
            <FieldLabel htmlFor="webjob-bot">执行 Bot</FieldLabel>
            <Select
              id="webjob-bot"
              data-testid="webjob-bot"
              value={botId}
              onChange={(event) => setBotId(event.target.value)}
              disabled={bots.length === 0}
            >
              {bots.length === 0 ? <option value="">暂无可用 Bot</option> : null}
              {bots.map((bot) => (
                <option key={bot.id} value={bot.id}>
                  {bot.name}（{bot.id}）
                </option>
              ))}
            </Select>
          </div>
        </div>
        <div>
          <FieldLabel htmlFor="webjob-goal">目标</FieldLabel>
          <Textarea
            id="webjob-goal"
            data-testid="webjob-goal"
            rows={3}
            value={goal}
            maxLength={4000}
            onChange={(event) => setGoal(event.target.value)}
            placeholder="要完成什么、约束是什么…"
          />
        </div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <FieldLabel htmlFor="webjob-domain">站点域名（可选）</FieldLabel>
            <Input
              id="webjob-domain"
              value={domain}
              onChange={(event) => setDomain(event.target.value)}
              placeholder="example.com"
              className="font-mono"
            />
          </div>
          <div>
            <FieldLabel htmlFor="webjob-url">起始 URL（可选）</FieldLabel>
            <Input
              id="webjob-url"
              value={url}
              onChange={(event) => setUrl(event.target.value)}
              placeholder="https://example.com/login"
              className="font-mono"
            />
          </div>
        </div>
        <div>
          <FieldLabel htmlFor="webjob-steps">步骤清单（可选，每行一步）</FieldLabel>
          <Textarea
            id="webjob-steps"
            rows={3}
            value={stepsText}
            onChange={(event) => setStepsText(event.target.value)}
            placeholder={"登录账号\n填写预约信息\n提交并确认结果"}
          />
        </div>
      </div>
    </Modal>
  );
}

import { useEffect, useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import type { VaultItemView, VaultKind } from "@hl/contracts";
import {
  Button,
  Checkbox,
  FieldLabel,
  IconButton,
  Input,
  Modal,
  Select,
} from "../../../ui/index.ts";
import { splitTags } from "../shared.tsx";
import {
  KINDS,
  KIND_LABEL,
  defaultFields,
  normalizeHost,
  type FieldDraft,
  type VaultFormPayload,
} from "./helpers.ts";

const HOST_PATTERN =
  /^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

export function VaultFormModal({
  open,
  mode,
  item,
  initialKind = "login",
  busy,
  error,
  onClose,
  onSubmit,
}: {
  open: boolean;
  mode: "new" | "edit";
  item?: VaultItemView | null;
  initialKind?: VaultKind;
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onSubmit: (payload: VaultFormPayload) => void;
}) {
  const [kind, setKind] = useState<VaultKind>(initialKind);
  const [title, setTitle] = useState("");
  const [tags, setTags] = useState("");
  const [hosts, setHosts] = useState("");
  const [fields, setFields] = useState<FieldDraft[]>(() => defaultFields(initialKind));
  const [localError, setLocalError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setLocalError(null);
    if (mode === "edit" && item) {
      setKind(item.kind);
      setTitle(item.title);
      setTags((item.tags ?? []).join(", "));
      setHosts((item.allowedHosts ?? []).join(", "));
      setFields(
        item.fields.map((field) => ({
          key: field.key,
          label: field.label,
          value: field.secret ? "" : field.value ?? "",
          secret: field.secret,
          existing: true,
          removed: false,
        })),
      );
    } else {
      setKind(initialKind);
      setTitle("");
      setTags("");
      setHosts("");
      setFields(defaultFields(initialKind));
    }
  }, [open, mode, item, initialKind]);

  const changeKind = (nextKind: VaultKind) => {
    setKind(nextKind);
    if (mode === "new") setFields(defaultFields(nextKind));
  };

  const addField = () => {
    const used = new Set(fields.map((field) => field.key));
    let index = fields.length + 1;
    let key = `field_${index}`;
    while (used.has(key)) {
      index += 1;
      key = `field_${index}`;
    }
    setFields((current) => [...current, { key, label: "", value: "", secret: true }]);
  };

  const removeField = (key: string) => {
    setFields((current) =>
      mode === "new"
        ? current.filter((field) => field.key !== key)
        : current.map((field) => (field.key === key ? { ...field, removed: true } : field)),
    );
  };

  const updateField = (key: string, patch: Partial<FieldDraft>) => {
    setFields((current) =>
      current.map((field) => (field.key === key ? { ...field, ...patch } : field)),
    );
  };

  const submit = () => {
    if (busy) return;
    const trimmedTitle = title.trim();
    if (!trimmedTitle) {
      setLocalError("标题不能为空");
      return;
    }
    if (trimmedTitle.length > 200) {
      setLocalError("标题最多 200 字");
      return;
    }
    const tagList = splitTags(tags).map((tag) => tag.toLowerCase());
    if (tagList.length > 10) {
      setLocalError("最多 10 个标签");
      return;
    }
    const longTag = tagList.find((tag) => tag.length > 32);
    if (longTag) {
      setLocalError("单个标签最多 32 字：" + longTag);
      return;
    }
    const allowedHosts: string[] = [];
    for (const raw of splitTags(hosts)) {
      const host = normalizeHost(raw);
      if (!host || host.length > 253 || !HOST_PATTERN.test(host)) {
        setLocalError("可用目标域只填域名，例如 github.com 或 *.example.com：" + raw);
        return;
      }
      if (!allowedHosts.includes(host)) allowedHosts.push(host);
    }

    const payloadFields: VaultFormPayload["fields"] = [];
    const removeFields: string[] = [];
    const used = new Set<string>();
    fields
      .filter((field) => !field.removed)
      .forEach((field, index) => {
        if (!field.value) {
          if (field.existing && !field.secret) removeFields.push(field.key);
          return;
        }
        let key = field.key || `field_${index + 1}`;
        while (used.has(key)) key += "_2";
        used.add(key);
        payloadFields.push({
          key,
          label: field.label.trim() || key,
          value: field.value,
          secret: field.secret,
        });
      });

    if (payloadFields.length === 0 && mode === "new") {
      setLocalError("至少填写一个字段");
      return;
    }
    setLocalError(null);
    onSubmit({
      mode,
      id: item?.id,
      kind,
      title: trimmedTitle,
      tags: tagList,
      allowedHosts,
      fields: payloadFields,
      removeFields,
    });
  };

  const message = localError ?? error;
  const visibleFields = fields.filter((field) => !field.removed);

  return (
    <Modal
      open={open}
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
      title={mode === "edit" ? "编辑保管库条目" : "新增保管库条目"}
      description={
        mode === "edit"
          ? "敏感字段留空表示保持原值；清空普通字段会删除该字段。"
          : "敏感字段会加密存储；标题和普通字段不要填写密码。"
      }
      size="lg"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            取消
          </Button>
          <Button variant="primary" onClick={submit} loading={busy}>
            保存
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        {message ? (
          <div
            role="alert"
            className="rounded-lg border border-[var(--danger)] bg-[color-mix(in_srgb,var(--danger)_10%,transparent)] px-3 py-2 text-[12px] text-[var(--danger)]"
          >
            {message}
          </div>
        ) : null}
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <FieldLabel htmlFor="vault-title">标题</FieldLabel>
            <Input
              id="vault-title"
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              placeholder="例如 GitHub 账号"
              autoFocus
            />
          </div>
          <div>
            <FieldLabel htmlFor="vault-kind">类型</FieldLabel>
            <Select
              id="vault-kind"
              value={kind}
              onChange={(event) => changeKind(event.target.value as VaultKind)}
              disabled={mode === "edit"}
            >
              {KINDS.map((entry) => (
                <option key={entry} value={entry}>
                  {KIND_LABEL[entry]}
                </option>
              ))}
            </Select>
          </div>
          <div>
            <FieldLabel htmlFor="vault-tags">标签（逗号分隔，可选）</FieldLabel>
            <Input
              id="vault-tags"
              value={tags}
              onChange={(event) => setTags(event.target.value)}
              placeholder="例如 work, github"
            />
          </div>
          <div>
            <FieldLabel htmlFor="vault-hosts">可用目标域（可选）</FieldLabel>
            <Input
              id="vault-hosts"
              value={hosts}
              onChange={(event) => setHosts(event.target.value)}
              placeholder="github.com, *.example.com"
              className="font-mono text-[12px]"
            />
          </div>
        </div>

        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-[12px] font-medium text-[var(--text-2)]">字段</span>
            <Button variant="secondary" size="xs" onClick={addField} icon={<Plus size={11} />}>
              添加字段
            </Button>
          </div>
          {visibleFields.map((field) => (
            <div
              key={field.key}
              className="grid gap-2 rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] p-2.5 sm:grid-cols-[minmax(0,150px)_minmax(0,1fr)_auto_auto] sm:items-end"
            >
              <div>
                <FieldLabel htmlFor={`vault-field-label-${field.key}`}>字段名</FieldLabel>
                <Input
                  id={`vault-field-label-${field.key}`}
                  value={field.label}
                  onChange={(event) => updateField(field.key, { label: event.target.value })}
                  placeholder="字段名"
                  className="h-8 text-[12px]"
                />
              </div>
              <div>
                <FieldLabel htmlFor={`vault-field-value-${field.key}`}>内容</FieldLabel>
                <Input
                  id={`vault-field-value-${field.key}`}
                  type={field.secret ? "password" : "text"}
                  value={field.value}
                  onChange={(event) => updateField(field.key, { value: event.target.value })}
                  placeholder={field.existing && field.secret ? "留空保持不变" : "字段内容"}
                  autoComplete="off"
                  className="h-8 text-[12px]"
                />
              </div>
              <label className="flex h-8 items-center gap-1.5 text-[11.5px] text-[var(--text-2)]">
                <Checkbox
                  checked={field.secret}
                  onCheckedChange={(checked) =>
                    updateField(field.key, { secret: checked === true })
                  }
                  aria-label="加密字段"
                />
                加密
              </label>
              <IconButton
                label="移除字段"
                variant="danger"
                size="sm"
                onClick={() => removeField(field.key)}
                disabled={fields.length <= 1}
              >
                <Trash2 size={12} />
              </IconButton>
            </div>
          ))}
        </div>
      </div>
    </Modal>
  );
}

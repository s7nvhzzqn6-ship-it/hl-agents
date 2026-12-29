import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ProfileSectionView, ProfileSensitivity } from "@hl/contracts";
import { api } from "../../core/index.ts";
import {
  Badge,
  Button,
  EmptyState,
  ErrorState,
  FieldLabel,
  Input,
  LoadingState,
  Select,
  Textarea,
} from "../../ui/kit/index.ts";
import { Modal, toast } from "../../ui/overlays/index.ts";
import { errorMessage } from "./helpers.ts";
import { invalidateToday } from "./hooks.ts";

export function ProfileModal({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const profile = useQuery({
    queryKey: ["profile"],
    queryFn: () => api.profile(),
    enabled: open,
  });

  const [editingId, setEditingId] = useState<string | null>(null);
  const [title, setTitle] = useState("");
  const [category, setCategory] = useState("偏好");
  const [sensitivity, setSensitivity] = useState<ProfileSensitivity>("basic");
  const [content, setContent] = useState("");

  useEffect(() => {
    if (!open) resetForm();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  function resetForm() {
    setEditingId(null);
    setTitle("");
    setCategory("偏好");
    setSensitivity("basic");
    setContent("");
  }

  const refreshProfile = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["profile"] }),
      invalidateToday(queryClient),
    ]);
  };

  const saveSection = useMutation({
    mutationFn: () =>
      api.saveProfileSection({
        ...(editingId ? { id: editingId } : {}),
        title: title.trim(),
        category: category.trim() || "偏好",
        sensitivity,
        content: content.trim(),
      }),
    onSuccess: async () => {
      toast.success(editingId ? "已保存修改" : "已添加档案分区");
      resetForm();
      await refreshProfile();
    },
    onError: (error) => toast.error(`保存失败：${errorMessage(error)}`),
  });

  const deleteSection = useMutation({
    mutationFn: (id: string) => api.deleteProfileSection(id),
    onSuccess: async (_result, id) => {
      toast.success("已删除档案分区");
      if (editingId === id) resetForm();
      await refreshProfile();
    },
    onError: (error) => toast.error(`删除失败：${errorMessage(error)}`),
  });

  const decideProposal = useMutation({
    mutationFn: (input: { id: string; accept: boolean }) =>
      api.decideProfileProposal(input.id, input.accept),
    onSuccess: async (_result, input) => {
      toast.success(input.accept ? "已写入个人档案" : "已忽略这条档案建议");
      await refreshProfile();
    },
    onError: (error) => toast.error(`操作失败：${errorMessage(error)}`),
  });

  const startEdit = (section: ProfileSectionView) => {
    setEditingId(section.id);
    setTitle(section.title);
    setCategory(section.category);
    setSensitivity(section.sensitivity);
    setContent(section.content);
  };

  const sections = profile.data?.sections ?? [];
  const pendingProposals = (profile.data?.proposals ?? []).filter(
    (proposal) => proposal.status === "pending",
  );

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title="个人档案"
      description="主助理始终可读；其他助理默认只读“基础”，标注为“敏感”的分区需在助理设置里授权完整访问。"
      size="lg"
    >
      {profile.isLoading ? (
        <LoadingState label="正在读取个人档案…" />
      ) : profile.error ? (
        <ErrorState
          title="加载个人档案失败"
          message={errorMessage(profile.error)}
          onRetry={() => void profile.refetch()}
        />
      ) : (
        <div className="space-y-4">
          {pendingProposals.length > 0 ? (
            <div className="space-y-2">
              <h3 className="text-[12px] font-semibold text-[var(--text-2)]">待确认的档案建议</h3>
              {pendingProposals.map((proposal) => (
                <div
                  key={proposal.id}
                  className="rounded-lg border border-[color-mix(in_srgb,var(--accent)_35%,var(--hairline))] bg-[color-mix(in_srgb,var(--accent)_5%,var(--surface-1))] p-3"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="min-w-0 break-words text-[12.5px] font-semibold text-[var(--text-1)]">
                      {proposal.title}
                    </span>
                    <Badge tone={proposal.sensitivity === "sensitive" ? "warning" : "neutral"}>
                      {proposal.sensitivity === "sensitive" ? "敏感" : "基础"} · {proposal.category}
                    </Badge>
                  </div>
                  <p className="mt-1 whitespace-pre-wrap break-words text-[12px] leading-5 text-[var(--text-2)]">
                    {proposal.content}
                  </p>
                  {proposal.reason ? (
                    <p className="mt-1 text-[11.5px] text-[var(--text-3)]">理由：{proposal.reason}</p>
                  ) : null}
                  <div className="mt-2 flex flex-wrap gap-2">
                    <Button
                      size="xs"
                      variant="primary"
                      loading={
                        decideProposal.isPending &&
                        decideProposal.variables?.id === proposal.id &&
                        decideProposal.variables.accept
                      }
                      disabled={decideProposal.isPending}
                      onClick={() => decideProposal.mutate({ id: proposal.id, accept: true })}
                    >
                      记住
                    </Button>
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={decideProposal.isPending}
                      onClick={() => decideProposal.mutate({ id: proposal.id, accept: false })}
                    >
                      忽略
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          ) : null}

          {sections.length === 0 ? (
            <EmptyState
              title="还没有档案分区"
              description="主助理会在你明确表达长期偏好或目标时逐步记下来，也可以手动添加。"
            />
          ) : (
            <div className="space-y-2">
              {sections.map((section) => (
                <div
                  key={section.id}
                  className="rounded-lg border border-[var(--hairline)] p-3"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="min-w-0 break-words text-[12.5px] font-semibold text-[var(--text-1)]">
                      {section.title}
                    </span>
                    <Badge tone={section.sensitivity === "sensitive" ? "warning" : "neutral"}>
                      {section.sensitivity === "sensitive" ? "敏感" : "基础"} · {section.category}
                    </Badge>
                    <div className="ml-auto flex items-center gap-1">
                      <Button size="xs" variant="ghost" onClick={() => startEdit(section)}>
                        编辑
                      </Button>
                      <Button
                        size="xs"
                        variant="danger-ghost"
                        loading={
                          deleteSection.isPending && deleteSection.variables === section.id
                        }
                        disabled={deleteSection.isPending}
                        onClick={() => deleteSection.mutate(section.id)}
                      >
                        删除
                      </Button>
                    </div>
                  </div>
                  <p className="mt-1.5 whitespace-pre-wrap break-words text-[12px] leading-5 text-[var(--text-2)]">
                    {section.content}
                  </p>
                </div>
              ))}
            </div>
          )}

          <div className="rounded-lg border border-[var(--hairline)] bg-[var(--surface-2)]/50 p-3">
            <div className="text-[12px] font-semibold text-[var(--text-2)]">
              {editingId ? "编辑分区" : "新增分区"}
            </div>
            <div className="mt-2 grid gap-2 sm:grid-cols-2">
              <div>
                <FieldLabel htmlFor="profile-title">标题</FieldLabel>
                <Input
                  id="profile-title"
                  value={title}
                  onChange={(event) => setTitle(event.target.value)}
                  placeholder="如：沟通偏好"
                />
              </div>
              <div>
                <FieldLabel htmlFor="profile-category">分类</FieldLabel>
                <Input
                  id="profile-category"
                  value={category}
                  onChange={(event) => setCategory(event.target.value)}
                  placeholder="分类"
                />
              </div>
            </div>
            <div className="mt-2">
              <FieldLabel htmlFor="profile-sensitivity">敏感级别</FieldLabel>
              <Select
                id="profile-sensitivity"
                value={sensitivity}
                onChange={(event) =>
                  setSensitivity(event.target.value === "sensitive" ? "sensitive" : "basic")
                }
                className="sm:w-64"
              >
                <option value="basic">基础（所有助理可读）</option>
                <option value="sensitive">敏感（默认仅主助理）</option>
              </Select>
            </div>
            <div className="mt-2">
              <FieldLabel htmlFor="profile-content">内容</FieldLabel>
              <Textarea
                id="profile-content"
                value={content}
                onChange={(event) => setContent(event.target.value)}
                rows={3}
                placeholder="内容…"
              />
            </div>
            <div className="mt-2 flex flex-wrap gap-2">
              <Button
                size="sm"
                variant="primary"
                loading={saveSection.isPending}
                disabled={
                  saveSection.isPending ||
                  deleteSection.isPending ||
                  !title.trim() ||
                  !content.trim()
                }
                onClick={() => saveSection.mutate()}
              >
                {editingId ? "保存修改" : "添加分区"}
              </Button>
              {editingId ? (
                <Button size="sm" variant="ghost" onClick={resetForm}>
                  取消编辑
                </Button>
              ) : null}
            </div>
          </div>
        </div>
      )}
    </Modal>
  );
}

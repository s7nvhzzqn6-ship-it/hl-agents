import { useCallback, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  GatewayHostView,
  HostInviteSummary,
  HostMemberSummary,
} from "@hl/contracts";
import {
  Check,
  Copy,
  Home,
  RefreshCw,
} from "lucide-react";
import { gatewayApi, useGatewayEvent } from "../../core/index.ts";
import {
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  EmptyState,
  ErrorState,
  FieldLabel,
  Input,
  LoadingState,
  Select,
} from "../../ui/kit/index.ts";
import { ConfirmDialog, Modal, toast } from "../../ui/overlays/index.ts";
import { GatewayHostCard } from "./GatewayHostCard.tsx";
import { setHomeHost } from "./gateway-host-api.ts";
import { errorMessage } from "./utils.ts";

export function GatewayHostsSection() {
  const queryClient = useQueryClient();
  const hostsQuery = useQuery({
    queryKey: ["gateway", "hosts"],
    queryFn: () => gatewayApi.hosts(),
  });
  const refresh = useCallback(
    () => queryClient.invalidateQueries({ queryKey: ["gateway", "hosts"] }),
    [queryClient],
  );
  useGatewayEvent("host.member.changed", () => void refresh());
  useGatewayEvent("host.invited", () => void refresh());

  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [inviteToken, setInviteToken] = useState<string | null>(null);
  const [secretResult, setSecretResult] = useState<{ hostId: string; secret: string } | null>(null);
  const [invites, setInvites] = useState<Record<string, HostInviteSummary[]>>({});
  const [expandedInvites, setExpandedInvites] = useState<Record<string, boolean>>({});
  const [inviteInput, setInviteInput] = useState("");
  const [inviteHost, setInviteHost] = useState<GatewayHostView | null>(null);
  const [inviteRole, setInviteRole] = useState<"admin" | "member" | "viewer">("member");
  const [inviteDays, setInviteDays] = useState("7");
  const [editHost, setEditHost] = useState<GatewayHostView | null>(null);
  const [editName, setEditName] = useState("");
  const [editEndpoint, setEditEndpoint] = useState("");
  const [rotateHost, setRotateHost] = useState<GatewayHostView | null>(null);
  const [removeHost, setRemoveHost] = useState<GatewayHostView | null>(null);
  const [removeMember, setRemoveMember] = useState<{
    host: GatewayHostView;
    member: HostMemberSummary;
  } | null>(null);

  const hosts = Array.isArray(hostsQuery.data?.hosts) ? hostsQuery.data.hosts : [];

  const run = async (key: string, action: () => Promise<void>, success?: string): Promise<boolean> => {
    if (busy) return false;
    setBusy(key);
    setError(null);
    setNotice(null);
    try {
      await action();
      await refresh();
      if (success) {
        setNotice(success);
        toast.success(success);
      }
      return true;
    } catch (caught) {
      const message = errorMessage(caught, "Gateway 操作失败");
      setError(message);
      toast.error(message);
      return false;
    } finally {
      setBusy(null);
    }
  };

  const copy = async (value: string, label: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(value);
      toast.success(`${label}已复制`);
    } catch {
      toast.error("复制失败，请手动选择文本复制");
    }
  };

  const loadInvites = async (hostId: string): Promise<void> => {
    try {
      const res = await gatewayApi.hostInvites(hostId);
      setInvites((current) => ({
        ...current,
        [hostId]: Array.isArray(res.invites) ? res.invites : [],
      }));
      setExpandedInvites((current) => ({ ...current, [hostId]: true }));
    } catch (caught) {
      const message = errorMessage(caught, "无法读取邀请记录");
      setError(message);
      toast.error(message);
    }
  };

  const toggleInvites = (hostId: string): void => {
    if (expandedInvites[hostId]) {
      setExpandedInvites((current) => ({ ...current, [hostId]: false }));
    } else {
      void loadInvites(hostId);
    }
  };

  const acceptInvite = async (): Promise<void> => {
    const token = inviteInput.trim();
    if (!token) return;
    await run("accept", async () => {
      const res = await gatewayApi.acceptHostInvite(token);
      setInviteInput("");
      setNotice(`已加入主机「${res.host.name}」`);
    }, "已加入共享电脑");
  };

  const openInvite = (host: GatewayHostView): void => {
    setInviteHost(host);
    setInviteRole("member");
    setInviteDays("7");
  };

  const createInvite = async (): Promise<void> => {
    if (!inviteHost) return;
    const days = Math.max(1, Math.min(30, Number(inviteDays) || 7));
    await run(`invite:${inviteHost.id}`, async () => {
      const res = await gatewayApi.createHostInvite(inviteHost.id, {
        role: inviteRole,
        expiresInMs: days * 24 * 3600_000,
      });
      setInviteToken(res.invite.token);
      await loadInvites(inviteHost.id);
      setInviteHost(null);
    }, `已为「${inviteHost.name}」生成一次性邀请 token`);
  };

  const openEdit = (host: GatewayHostView): void => {
    setEditHost(host);
    setEditName(host.name);
    setEditEndpoint(host.endpoint ?? "");
  };

  const saveEdit = async (): Promise<void> => {
    if (!editHost || !editName.trim()) return;
    await run(`edit:${editHost.id}`, async () => {
      await gatewayApi.updateHost(editHost.id, {
        name: editName.trim(),
        endpoint: editEndpoint.trim(),
      });
      setEditHost(null);
    }, "主机信息已更新");
  };

  const confirmRotate = async (): Promise<void> => {
    if (!rotateHost) return;
    const host = rotateHost;
    await run(`rotate:${host.id}`, async () => {
      const res = await gatewayApi.rotateHostSecret(host.id);
      setSecretResult({ hostId: host.id, secret: res.hostSecret });
      setRotateHost(null);
    }, "Host 凭证已轮换，请更新本地 Host");
  };

  const confirmRemoveHost = async (): Promise<void> => {
    if (!removeHost) return;
    const host = removeHost;
    await run(`remove:${host.id}`, async () => {
      await gatewayApi.removeHost(host.id);
      setRemoveHost(null);
    }, `已移除主机「${host.name}」`);
  };

  const confirmRemoveMember = async (): Promise<void> => {
    if (!removeMember) return;
    const { host, member } = removeMember;
    await run(`rm-member:${host.id}:${member.userId}`, async () => {
      await gatewayApi.removeHostMember(host.id, member.userId);
      setRemoveMember(null);
    }, `已移除成员 ${member.name}`);
  };

  const setDesktopControl = async (hostId: string, userId: string): Promise<void> => {
    await run(`desktop:${hostId}`, async () => {
      await gatewayApi.setHostDesktopControl(hostId, userId);
    }, "桌面控制用户已更新");
  };

  const updateRole = async (
    hostId: string,
    userId: string,
    role: "admin" | "member" | "viewer",
    name: string,
  ): Promise<void> => {
    await run(`member:${hostId}:${userId}`, async () => {
      await gatewayApi.updateHostMember(hostId, userId, role);
    }, `已更新 ${name} 的成员角色`);
  };

  const revokeInvite = async (hostId: string, inviteId: string): Promise<void> => {
    await run(`revoke:${inviteId}`, async () => {
      await gatewayApi.revokeHostInvite(inviteId);
      await loadInvites(hostId);
    }, "邀请已撤销");
  };

  return (
    <Card data-testid="gateway-hosts-section">
      <CardHeader className="flex-wrap">
        <div className="flex min-w-0 items-center gap-2">
          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--surface-2)] text-[var(--text-2)]">
            <Home size={15} />
          </span>
          <div className="min-w-0">
            <CardTitle className="text-[13px]">我的电脑与共享主机</CardTitle>
            <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
              管理已绑定的 Host、共享成员、一次性邀请与桌面控制权限。
            </p>
          </div>
        </div>
        <Button
          variant="ghost"
          size="xs"
          icon={<RefreshCw size={12} />}
          loading={hostsQuery.isFetching && !hostsQuery.isLoading}
          onClick={() => void hostsQuery.refetch()}
        >
          刷新
        </Button>
      </CardHeader>
      <CardContent className="space-y-3">
        {error ? <ErrorState title="Gateway 操作失败" message={error} /> : null}
        {notice ? (
          <div className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-2 text-[12px] text-[var(--text-2)]">
            {notice}
          </div>
        ) : null}
        {inviteToken ? (
          <div className="rounded-xl border border-[color-mix(in_srgb,var(--warning)_30%,transparent)] bg-[color-mix(in_srgb,var(--warning)_10%,transparent)] p-3 text-[12px] text-[var(--warning)]">
            <div className="font-medium">一次性邀请 token（只显示这一次）</div>
            <code className="mt-2 block select-all break-all rounded-lg bg-[var(--surface-1)] px-2.5 py-2 font-mono text-[11.5px] text-[var(--text-1)]">
              {inviteToken}
            </code>
            <div className="mt-2 flex flex-wrap gap-2">
              <Button
                size="xs"
                variant="secondary"
                icon={<Copy size={11} />}
                onClick={() => void copy(inviteToken, "邀请 token ")}
              >
                复制 token
              </Button>
              <Button size="xs" variant="ghost" onClick={() => setInviteToken(null)}>
                关闭
              </Button>
            </div>
          </div>
        ) : null}
        {secretResult ? (
          <div className="rounded-xl border border-[color-mix(in_srgb,var(--warning)_30%,transparent)] bg-[color-mix(in_srgb,var(--warning)_10%,transparent)] p-3 text-[12px] text-[var(--warning)]">
            <div className="font-medium">新的 Host 凭证（只显示这一次）</div>
            <div className="mt-1 text-[11.5px]">Host ID：{secretResult.hostId}</div>
            <code className="mt-2 block select-all break-all rounded-lg bg-[var(--surface-1)] px-2.5 py-2 font-mono text-[11.5px] text-[var(--text-1)]">
              {secretResult.secret}
            </code>
            <div className="mt-2 flex flex-wrap gap-2">
              <Button
                size="xs"
                variant="secondary"
                icon={<Copy size={11} />}
                onClick={() => void copy(secretResult.secret, "hostSecret ")}
              >
                复制 hostSecret
              </Button>
              <Button size="xs" variant="ghost" onClick={() => setSecretResult(null)}>
                关闭
              </Button>
            </div>
          </div>
        ) : null}

        <form
          className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] p-3"
          onSubmit={(event) => {
            event.preventDefault();
            void acceptInvite();
          }}
        >
          <div className="text-[12.5px] font-medium text-[var(--text-1)]">接受主机邀请</div>
          <p className="mt-0.5 text-[11.5px] leading-5 text-[var(--text-3)]">
            粘贴主机所有者或管理员生成的一次性邀请 token，加入共享电脑。
          </p>
          <div className="mt-2 flex flex-wrap gap-2">
            <Input
              value={inviteInput}
              onChange={(event) => setInviteInput(event.target.value)}
              placeholder="粘贴邀请 token"
              className="min-w-[200px] flex-1 font-mono"
              spellCheck={false}
              aria-label="主机邀请 token"
            />
            <Button
              type="submit"
              variant="primary"
              loading={busy === "accept"}
              disabled={busy !== null || !inviteInput.trim()}
            >
              加入主机
            </Button>
          </div>
        </form>

        {hostsQuery.isLoading && hosts.length === 0 ? (
          <LoadingState label="正在读取电脑列表…" />
        ) : hostsQuery.error && hosts.length === 0 ? (
          <ErrorState
            title="无法读取主机列表"
            message={errorMessage(hostsQuery.error, "无法读取主机列表")}
            onRetry={() => void hostsQuery.refetch()}
          />
        ) : hosts.length === 0 ? (
          <EmptyState
            icon={<Home size={20} />}
            title="还没有可访问的电脑"
            description="桌面端登录 Gateway 后会自动绑定当前主机。"
          />
        ) : (
          hosts.map((host) => (
            <GatewayHostCard
              key={host.id}
              host={host}
              busy={busy}
              hostInvites={invites[host.id] ?? []}
              showInvites={Boolean(expandedInvites[host.id])}
              onSetHome={(target) => {
                void run(`home:${target.id}`, async () => {
                  await setHomeHost(target.id);
                }, `已将「${target.name}」设为主电脑`);
              }}
              onOpenInvite={openInvite}
              onToggleInvites={toggleInvites}
              onOpenEdit={openEdit}
              onRotate={setRotateHost}
              onRemove={setRemoveHost}
              onLoadInvites={(hostId) => void loadInvites(hostId)}
              onUpdateRole={(hostId, userId, role, name) => void updateRole(hostId, userId, role, name)}
              onDesktopControl={(hostId, userId) => void setDesktopControl(hostId, userId)}
              onRemoveMember={(target, member) => setRemoveMember({ host: target, member })}
              onRevokeInvite={(hostId, inviteId) => void revokeInvite(hostId, inviteId)}
            />
          ))
        )}

        <div className="flex items-center gap-1.5 text-[11px] leading-4 text-[var(--text-3)]">
          <Check size={12} />
          邀请 token 与新的 hostSecret 只显示一次；轮换密钥后旧 Host 凭证立即失效。
        </div>
      </CardContent>

      <Modal
        open={inviteHost !== null}
        onOpenChange={(open) => {
          if (!open && busy === null) setInviteHost(null);
        }}
        title={inviteHost ? `邀请加入「${inviteHost.name}」` : "生成主机邀请"}
        description="生成一次性邀请 token，对方在「接受主机邀请」中粘贴即可加入。"
        footer={
          <>
            <Button variant="ghost" onClick={() => setInviteHost(null)} disabled={busy !== null}>
              取消
            </Button>
            <Button
              variant="primary"
              loading={busy !== null && busy.startsWith("invite:")}
              disabled={busy !== null}
              onClick={() => void createInvite()}
            >
              生成邀请
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <div>
            <FieldLabel htmlFor="gateway-invite-role">邀请角色</FieldLabel>
            <Select
              id="gateway-invite-role"
              value={inviteRole}
              onChange={(event) =>
                setInviteRole(event.target.value as "admin" | "member" | "viewer")
              }
              disabled={busy !== null}
            >
              <option value="admin">管理员</option>
              <option value="member">成员</option>
              <option value="viewer">只读</option>
            </Select>
          </div>
          <div>
            <FieldLabel htmlFor="gateway-invite-days">有效期（天）</FieldLabel>
            <Input
              id="gateway-invite-days"
              type="number"
              min={1}
              max={30}
              value={inviteDays}
              onChange={(event) => setInviteDays(event.target.value)}
              disabled={busy !== null}
            />
          </div>
        </div>
      </Modal>

      <Modal
        open={editHost !== null}
        onOpenChange={(open) => {
          if (!open && busy === null) setEditHost(null);
        }}
        title="编辑主机信息"
        description="修改主机名称与访问地址；不影响已有成员与邀请。"
        footer={
          <>
            <Button variant="ghost" onClick={() => setEditHost(null)} disabled={busy !== null}>
              取消
            </Button>
            <Button
              variant="primary"
              loading={busy !== null && busy.startsWith("edit:")}
              disabled={busy !== null || !editName.trim()}
              onClick={() => void saveEdit()}
            >
              保存
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <div>
            <FieldLabel htmlFor="gateway-host-name">主机名称</FieldLabel>
            <Input
              id="gateway-host-name"
              value={editName}
              maxLength={60}
              onChange={(event) => setEditName(event.target.value)}
              disabled={busy !== null}
            />
          </div>
          <div>
            <FieldLabel htmlFor="gateway-host-endpoint">访问地址（可选）</FieldLabel>
            <Input
              id="gateway-host-endpoint"
              value={editEndpoint}
              onChange={(event) => setEditEndpoint(event.target.value)}
              placeholder="https://..."
              spellCheck={false}
              disabled={busy !== null}
            />
          </div>
        </div>
      </Modal>

      <ConfirmDialog
        open={rotateHost !== null}
        onOpenChange={(open) => {
          if (!open && busy === null) setRotateHost(null);
        }}
        title={`轮换「${rotateHost?.name ?? ""}」的 hostSecret？`}
        description="旧凭证会立即失效，使用该凭证的本地 Host 需要更新为新的 hostSecret。"
        confirmLabel="轮换密钥"
        destructive
        busy={busy === `rotate:${rotateHost?.id ?? ""}`}
        onConfirm={confirmRotate}
      />
      <ConfirmDialog
        open={removeHost !== null}
        onOpenChange={(open) => {
          if (!open && busy === null) setRemoveHost(null);
        }}
        title={`移除主机「${removeHost?.name ?? ""}」？`}
        description="成员、邀请与主电脑映射会一起清理，此操作无法撤销。"
        confirmLabel="移除主机"
        destructive
        busy={busy === `remove:${removeHost?.id ?? ""}`}
        onConfirm={confirmRemoveHost}
      />
      <ConfirmDialog
        open={removeMember !== null}
        onOpenChange={(open) => {
          if (!open && busy === null) setRemoveMember(null);
        }}
        title={`移除成员 ${removeMember?.member.name ?? ""}？`}
        description={
          removeMember
            ? `该成员将立即失去对主机「${removeMember.host.name}」的访问权限。`
            : undefined
        }
        confirmLabel="移除成员"
        destructive
        busy={
          removeMember
            ? busy === `rm-member:${removeMember.host.id}:${removeMember.member.userId}`
            : false
        }
        onConfirm={confirmRemoveMember}
      />
    </Card>
  );
}




import type {
  GatewayHostView,
  HostInviteSummary,
  HostMemberSummary,
} from "@hl/contracts";
import { Home, KeyRound, Plus, Trash2, UserMinus } from "lucide-react";
import { Badge, Button, Select } from "../../ui/kit/index.ts";
import { formatDateTime, roleLabel } from "./utils.ts";

const HOST_ROLE_LABEL: Record<string, string> = {
  owner: "我的电脑",
  admin: "共享管理员",
  member: "共享成员",
  viewer: "只读共享",
};
const HOST_ROLE_RANK: Record<string, number> = { owner: 0, admin: 1, member: 2, viewer: 3 };
const INVITE_STATUS_LABEL: Record<HostInviteSummary["status"], string> = {
  pending: "待使用",
  used: "已使用",
  revoked: "已撤销",
  expired: "已过期",
};

export function GatewayHostCard({
  host,
  busy,
  hostInvites,
  showInvites,
  onSetHome,
  onOpenInvite,
  onToggleInvites,
  onOpenEdit,
  onRotate,
  onRemove,
  onLoadInvites,
  onUpdateRole,
  onDesktopControl,
  onRemoveMember,
  onRevokeInvite,
}: {
  host: GatewayHostView;
  busy: string | null;
  hostInvites: HostInviteSummary[];
  showInvites: boolean;
  onSetHome: (host: GatewayHostView) => void;
  onOpenInvite: (host: GatewayHostView) => void;
  onToggleInvites: (hostId: string) => void;
  onOpenEdit: (host: GatewayHostView) => void;
  onRotate: (host: GatewayHostView) => void;
  onRemove: (host: GatewayHostView) => void;
  onLoadInvites: (hostId: string) => void;
  onUpdateRole: (
    hostId: string,
    userId: string,
    role: "admin" | "member" | "viewer",
    name: string,
  ) => void;
  onDesktopControl: (hostId: string, userId: string) => void;
  onRemoveMember: (host: GatewayHostView, member: HostMemberSummary) => void;
  onRevokeInvite: (hostId: string, inviteId: string) => void;
}) {
  const role = host.role;
  const canAdmin = role === "owner" || role === "admin";
  const isOwner = role === "owner";
  const members = host.members ?? [];
  const bots = host.bots ?? [];
  return (              <section
                key={host.id}
                className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-1)] p-3.5"
                data-testid="gateway-host-card"
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="min-w-0 break-words text-[13.5px] font-semibold text-[var(--text-1)]">
                        {host.name}
                      </span>
                      <Badge tone={host.status === "online" ? "success" : "neutral"}>
                        {host.status === "online" ? "在线" : "离线"}
                      </Badge>
                      {host.isHome ? <Badge tone="brand">主电脑</Badge> : null}
                      <Badge tone="outline">{HOST_ROLE_LABEL[role] ?? role}</Badge>
                    </div>
                    <div className="mt-1 break-all text-[11.5px] text-[var(--text-3)]">
                      {host.platform} {host.version ? `· v${host.version}` : ""} · Host ID：{host.id}
                      {host.endpoint ? ` · ${host.endpoint}` : ""}
                    </div>
                    {host.lastSeenAt ? (
                      <div className="mt-0.5 text-[11px] text-[var(--text-3)]">
                        最近心跳：{formatDateTime(host.lastSeenAt)}
                      </div>
                    ) : null}
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {!host.isHome ? (
                      <Button
                        size="xs"
                        variant="secondary"
                        icon={<Home size={11} />}
                        disabled={busy !== null}
                        onClick={() => onSetHome(host)}
                      >
                        设为主电脑
                      </Button>
                    ) : null}
                    {canAdmin ? (
                      <>
                        <Button
                          size="xs"
                          variant="secondary"
                          icon={<Plus size={11} />}
                          disabled={busy !== null}
                          onClick={() => onOpenInvite(host)}
                        >
                          生成邀请
                        </Button>
                        <Button
                          size="xs"
                          variant="secondary"
                          disabled={busy !== null}
                          onClick={() => onToggleInvites(host.id)}
                        >
                          {showInvites ? "收起记录" : "邀请记录"}
                        </Button>
                        <Button
                          size="xs"
                          variant="secondary"
                          disabled={busy !== null}
                          onClick={() => onOpenEdit(host)}
                        >
                          编辑
                        </Button>
                      </>
                    ) : null}
                    {isOwner ? (
                      <>
                        <Button
                          size="xs"
                          variant="secondary"
                          icon={<KeyRound size={11} />}
                          disabled={busy !== null}
                          onClick={() => onRotate(host)}
                        >
                          轮换密钥
                        </Button>
                        <Button
                          size="xs"
                          variant="danger-ghost"
                          icon={<Trash2 size={11} />}
                          disabled={busy !== null}
                          onClick={() => onRemove(host)}
                        >
                          移除主机
                        </Button>
                      </>
                    ) : null}
                  </div>
                </div>

                {bots.length > 0 ? (
                  <div className="mt-3 flex flex-wrap gap-1.5">
                    {bots.map((bot) => (
                      <span
                        key={bot.id}
                        className="inline-flex items-center gap-1 rounded-lg border border-[var(--hairline)] bg-[var(--surface-2)] px-2 py-1 text-[11px] text-[var(--text-2)]"
                        title={bot.id}
                      >
                        <span className="font-medium text-[var(--text-1)]">{bot.name}</span>
                        {bot.primary ? (
                          <span className="text-[10px] text-[var(--accent)]">主</span>
                        ) : bot.phase ? (
                          <span className="text-[10px] text-[var(--text-3)]">{bot.phase}</span>
                        ) : null}
                      </span>
                    ))}
                  </div>
                ) : null}

                {canAdmin ? (
                  <div className="mt-3 border-t border-[var(--hairline)] pt-3">
                    <div className="text-[11.5px] font-medium text-[var(--text-2)]">
                      成员（{members.length}）
                    </div>
                    <div className="mt-2 space-y-1.5">
                      {members.length === 0 ? (
                        <div className="text-[11.5px] text-[var(--text-3)]">暂无成员信息</div>
                      ) : null}
                      {members.map((member) => {
                        const editable =
                          member.role !== "owner" &&
                          (isOwner ||
                            (HOST_ROLE_RANK[member.role] ?? 9) > (HOST_ROLE_RANK[role] ?? 9));
                        return (
                          <div
                            key={member.userId}
                            className="flex flex-wrap items-center gap-2 text-[12px]"
                          >
                            <span className="min-w-0 flex-1 truncate text-[var(--text-1)]">
                              {member.name}
                            </span>
                            {editable ? (
                              <>
                                <Select
                                  value={member.role}
                                  aria-label={`${member.name} 的主机角色`}
                                  className="h-7 w-[108px] text-[11.5px]"
                                  disabled={busy !== null}
                                  onChange={(event) =>
                                    onUpdateRole(
                                      host.id,
                                      member.userId,
                                      event.target.value as "admin" | "member" | "viewer",
                                      member.name,
                                    )
                                  }
                                >
                                  <option value="admin">管理员</option>
                                  <option value="member">成员</option>
                                  <option value="viewer">只读</option>
                                </Select>
                                <Button
                                  size="xs"
                                  variant="danger-ghost"
                                  icon={<UserMinus size={11} />}
                                  disabled={busy !== null}
                                  onClick={() => onRemoveMember(host, member)}
                                >
                                  移除
                                </Button>
                              </>
                            ) : (
                              <span className="text-[11.5px] text-[var(--text-3)]">
                                {roleLabel(member.role)}
                              </span>
                            )}
                          </div>
                        );
                      })}
                    </div>
                    {isOwner && members.length > 0 ? (
                      <label className="mt-2 flex flex-wrap items-center gap-2 text-[11.5px] text-[var(--text-2)]">
                        桌面控制用户
                        <Select
                          value={host.desktopControlUserId}
                          aria-label="桌面控制用户"
                          className="h-7 min-w-[140px] flex-1 text-[11.5px]"
                          disabled={busy !== null}
                          onChange={(event) =>
                            onDesktopControl(host.id, event.target.value)
                          }
                        >
                          {members.map((member) => (
                            <option key={member.userId} value={member.userId}>
                              {member.name}
                            </option>
                          ))}
                        </Select>
                      </label>
                    ) : null}
                  </div>
                ) : null}

                {showInvites ? (
                  <div className="mt-3 border-t border-[var(--hairline)] pt-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-[11.5px] font-medium text-[var(--text-2)]">
                        邀请记录（{hostInvites.length}）
                      </span>
                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={busy !== null}
                        onClick={() => onLoadInvites(host.id)}
                      >
                        刷新
                      </Button>
                    </div>
                    <div className="mt-2 space-y-1.5">
                      {hostInvites.length === 0 ? (
                        <div className="text-[11.5px] text-[var(--text-3)]">暂无邀请记录</div>
                      ) : (
                        hostInvites.map((invite) => (
                          <div
                            key={invite.id}
                            className="flex flex-wrap items-center gap-2 text-[11.5px]"
                          >
                            <Badge
                              tone={
                                invite.status === "pending"
                                  ? "warning"
                                  : invite.status === "used"
                                    ? "success"
                                    : "neutral"
                              }
                            >
                              {INVITE_STATUS_LABEL[invite.status]}
                            </Badge>
                            <span className="text-[var(--text-3)]">
                              {HOST_ROLE_LABEL[invite.role] ?? invite.role} · 过期{" "}
                              {formatDateTime(invite.expiresAt)}
                              {invite.createdByName ? ` · 由 ${invite.createdByName}` : ""}
                            </span>
                            {invite.status === "pending" ? (
                              <Button
                                size="xs"
                                variant="secondary"
                                disabled={busy !== null}
                                onClick={() => onRevokeInvite(host.id, invite.id)}
                              >
                                撤销
                              </Button>
                            ) : null}
                          </div>
                        ))
                      )}
                    </div>
                  </div>
                ) : null}
              </section>
  );
}


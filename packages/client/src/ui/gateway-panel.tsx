import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import type {
  BotDmMode,
  DmConversationView,
  DmMessageView,
  FriendContactView,
  FriendPrivacyView,
  GatewayHostView,
  HostInviteSummary,
} from "@hl/contracts";
import { gatewayApi } from "../core/gateway-api.ts";
import { FriendsQrPanel } from "./friend-qr.tsx";
import { PageHeader } from "./app/primitives.tsx";
import type { GatewaySocialController } from "./app/use-gateway-social.ts";
import {
  CheckIcon,
  MessageSquareIcon,
  PencilIcon,
  PlusIcon,
  SearchIcon,
  SparkleIcon,
  TrashIcon,
  XIcon,
} from "./icons.tsx";

export type GatewayPanelView =
  | { kind: "friends" }
  | { kind: "dm"; friend: FriendContactView };

const MODE_LABEL: Record<BotDmMode, string> = {
  off: "关闭",
  listen: "仅监听",
  draft: "生成草稿",
  reply: "自动回复",
};

function initials(name: string): string {
  return (name.trim().slice(0, 1) || "?").toUpperCase();
}

const inputCls =
  "h-8 min-w-0 rounded-lg border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5 text-[12px] text-[var(--text-1)] outline-none focus:border-[var(--focus)]";
const btnCls =
  "inline-flex h-8 shrink-0 items-center gap-1 rounded-lg border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5 text-[12px] text-[var(--text-2)] transition hover:bg-[var(--surface-2)] hover:text-[var(--text-1)] disabled:opacity-40";
const primaryBtn =
  "inline-flex h-8 shrink-0 items-center gap-1 rounded-lg bg-zinc-900 px-2.5 text-[12px] font-medium text-white transition hover:bg-zinc-700 disabled:opacity-40";
const cardCls = "rounded-2xl border border-[var(--hairline)] bg-[var(--surface-1)]";
const checkboxCls = "h-4 w-4 shrink-0 accent-[var(--accent)]";

type FriendsTab = "friends" | "requests" | "add" | "qr" | "privacy" | "blocks" | "hosts";

function formatClock(ts: number): string {
  return new Date(ts).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
}

function dayLabel(ts: number): string {
  const date = new Date(ts);
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (sameDay) return "今天";
  return `${date.getMonth() + 1} 月 ${date.getDate()} 日`;
}

function sameCalendarDay(a: number, b: number): boolean {
  const da = new Date(a);
  const db = new Date(b);
  return (
    da.getFullYear() === db.getFullYear() &&
    da.getMonth() === db.getMonth() &&
    da.getDate() === db.getDate()
  );
}

function EmptyState({
  icon,
  title,
  hint,
}: {
  icon: React.ReactNode;
  title: string;
  hint?: string;
}) {
  return (
    <div className="flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-[var(--hairline)] px-4 py-9 text-center">
      <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-[var(--surface-2)] text-[var(--text-3)]">
        {icon}
      </span>
      <div className="text-[12.5px] font-medium text-[var(--text-2)]">{title}</div>
      {hint ? <div className="max-w-sm text-[11.5px] leading-4 text-[var(--text-3)]">{hint}</div> : null}
    </div>
  );
}

function GatewayLogin({ social }: { social: GatewaySocialController }) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function submit(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    if (busy || !username.trim() || !password) return;
    setBusy(true);
    setError(null);
    try {
      await social.login(username.trim(), password);
      setPassword("");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="mx-auto w-full max-w-sm px-4 py-10">
      <div className="rounded-2xl border border-[var(--hairline)] bg-[var(--surface-1)] p-5">
        <div className="flex items-center gap-2">
          <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-[var(--surface-2)] text-[var(--text-2)]">
            <MessageSquareIcon size={16} />
          </span>
          <div>
            <h2 className="text-[15px] font-semibold text-[var(--text-1)]">登录 Gateway</h2>
            <p className="text-[11.5px] text-[var(--text-3)]">好友、私聊和跨设备同步需要 Gateway 账号</p>
          </div>
        </div>
        <form onSubmit={(event) => void submit(event)} className="mt-4 space-y-3">
          <label className="block">
            <span className="text-[11.5px] text-[var(--text-3)]">用户名 / handle</span>
            <input
              value={username}
              onChange={(event) => setUsername(event.target.value)}
              autoComplete="username"
              className="mt-1 h-9 w-full rounded-lg border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5 text-[13px] text-[var(--text-1)] outline-none focus:border-[var(--focus)]"
            />
          </label>
          <label className="block">
            <span className="text-[11.5px] text-[var(--text-3)]">密码</span>
            <input
              type="password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              autoComplete="current-password"
              className="mt-1 h-9 w-full rounded-lg border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5 text-[13px] text-[var(--text-1)] outline-none focus:border-[var(--focus)]"
            />
          </label>
          {error ? <div className="rounded-lg bg-rose-500/10 px-2.5 py-1.5 text-[12px] text-rose-600">{error}</div> : null}
          <button type="submit" disabled={busy || !username.trim() || !password} className={primaryBtn + " h-9 w-full justify-center"}>
            {busy ? "登录中…" : "登录 Gateway"}
          </button>
        </form>
        <p className="mt-3 text-[11.5px] leading-4 text-[var(--text-3)]">
          还没有账号？请在 Gateway 网页控制台由管理员创建（当前 Gateway 不开放公开注册）。
        </p>
      </div>
    </div>
  );
}

const ROLE_LABEL_FALLBACK: Record<string, string> = {
  owner: "所有者",
  admin: "管理员",
  member: "成员",
  viewer: "只读",
};

function FriendRow({
  friend,
  groups,
  social,
  onOpenDm,
}: {
  friend: FriendContactView;
  groups: GatewaySocialController["groups"];
  social: GatewaySocialController;
  onOpenDm: (friend: FriendContactView) => void;
}) {
  const [busy, setBusy] = useState(false);
  const name = friend.remark || friend.user.name;
  async function act(fn: () => Promise<void>): Promise<void> {
    if (busy) return;
    setBusy(true);
    try {
      await fn();
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="group flex flex-wrap items-center gap-3 rounded-2xl border border-[var(--hairline)] bg-[var(--surface-1)] px-3.5 py-3 transition hover:border-[var(--hairline-strong)]">
      <span className="relative flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-[var(--surface-2)] text-[13px] font-semibold text-[var(--text-2)]">
        {initials(name)}
        {friend.online ? (
          <span
            aria-label="在线"
            title="在线"
            className="absolute -bottom-0.5 -right-0.5 h-3 w-3 rounded-full border-2 border-[var(--surface-1)] bg-[var(--success)]"
          />
        ) : null}
      </span>
      <div className="min-w-[160px] flex-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="truncate text-[13.5px] font-semibold text-[var(--text-1)]">{name}</span>
          {friend.remark ? (
            <span className="truncate text-[11.5px] text-[var(--text-3)]">@{friend.user.name}</span>
          ) : null}
          {friend.online ? (
            <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-[color-mix(in_srgb,var(--success)_28%,transparent)] bg-[color-mix(in_srgb,var(--success)_10%,transparent)] px-1.5 py-0.5 text-[10.5px] text-[var(--success)]">
              <span className="h-1.5 w-1.5 rounded-full bg-[var(--success)]" />
              在线
            </span>
          ) : (
            <span className="shrink-0 rounded-full bg-[var(--surface-2)] px-1.5 py-0.5 text-[10.5px] text-[var(--text-3)]">离线</span>
          )}
          {friend.pinned ? (
            <span className="rounded-full bg-[var(--surface-2)] px-1.5 py-0.5 text-[10.5px] text-[var(--text-3)]">置顶</span>
          ) : null}
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 truncate text-[11.5px] text-[var(--text-3)]">
          <span>{ROLE_LABEL_FALLBACK[friend.user.role] ?? friend.user.role}</span>
          <span className="text-[var(--text-3)]/60">·</span>
          <span>好友</span>
          {friend.remark ? (
            <>
              <span className="text-[var(--text-3)]/60">·</span>
              <span className="truncate">@{friend.user.name}</span>
            </>
          ) : null}
        </div>
      </div>
      <div className="flex flex-wrap items-center justify-end gap-1.5">
        <button type="button" className={primaryBtn + " px-3"} onClick={() => onOpenDm(friend)} disabled={busy}>
          <MessageSquareIcon size={13} />
          发消息
        </button>
        <select
          aria-label={`${name} 的分组`}
          title="移动到分组"
          value={friend.groupId ?? ""}
          disabled={busy}
          className={inputCls + " w-[104px]"}
          onChange={(event) =>
            void act(() => social.updateFriend(friend.user.id, { groupId: event.target.value || null }))
          }
        >
          <option value="">未分组</option>
          {groups.map((group) => (
            <option key={group.id} value={group.id}>{group.name}</option>
          ))}
        </select>
        <button
          type="button"
          className={btnCls}
          disabled={busy}
          onClick={() => {
            const next = window.prompt("好友备注（留空清除）", friend.remark ?? "");
            if (next === null) return;
            void act(() => social.updateFriend(friend.user.id, { remark: next.trim() || null }));
          }}
        >
          备注
        </button>
        <button
          type="button"
          className={btnCls + " text-[var(--text-3)] hover:border-rose-400/30 hover:text-rose-600"}
          disabled={busy}
          onClick={() => {
            if (!window.confirm(`拉黑 ${name}？会同时解除好友关系。`)) return;
            void act(() => social.blockUser(friend.user.id));
          }}
        >
          拉黑
        </button>
        <button
          type="button"
          className={btnCls + " w-8 px-0 text-[var(--text-3)] hover:border-rose-400/30 hover:text-rose-600"}
          disabled={busy}
          aria-label={`删除好友 ${name}`}
          title="删除好友"
          onClick={() => {
            if (!window.confirm(`删除好友 ${name}？`)) return;
            void act(() => social.removeFriend(friend.user.id));
          }}
        >
          <TrashIcon size={13} />
        </button>
      </div>
    </div>
  );
}

const HOST_ROLE_LABEL: Record<string, string> = {
  owner: "我的电脑",
  admin: "共享管理员",
  member: "共享成员",
  viewer: "只读共享",
};

const HOST_ROLE_RANK: Record<string, number> = { owner: 0, admin: 1, member: 2, viewer: 3 };

function HostsView({ social }: { social: GatewaySocialController }) {
  const [hosts, setHosts] = useState<GatewayHostView[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [inviteToken, setInviteToken] = useState<string | null>(null);
  const [secretResult, setSecretResult] = useState<{ hostId: string; secret: string } | null>(null);
  const [invites, setInvites] = useState<Record<string, HostInviteSummary[]>>({});
  const [inviteInput, setInviteInput] = useState("");

  const load = useCallback(async () => {
    try {
      const res = await gatewayApi.hosts();
      setHosts(Array.isArray(res.hosts) ? res.hosts : []);
      setError(null);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, social.eventVersion]);

  async function run(key: string, fn: () => Promise<void>): Promise<void> {
    if (busy) return;
    setBusy(key);
    setError(null);
    setNotice(null);
    try {
      await fn();
      await load();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(null);
    }
  }

  async function copy(value: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(value);
      setNotice("已复制到剪贴板");
    } catch {
      setNotice("复制失败，请手动选择文本复制");
    }
  }

  async function loadInvites(hostId: string): Promise<void> {
    try {
      const res = await gatewayApi.hostInvites(hostId);
      setInvites((current) => ({ ...current, [hostId]: res.invites }));
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  }

  return (
    <div className="flex flex-col gap-3">
      {error ? <div className="rounded-xl bg-rose-500/10 px-3 py-2 text-[12px] text-rose-600">{error}</div> : null}
      {notice ? <div className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-2 text-[12px] text-[var(--text-2)]">{notice}</div> : null}
      {inviteToken ? (
        <div className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-1)] p-3 text-[12px]">
          <div className="font-medium text-[var(--text-1)]">一次性邀请 token（只显示这一次）</div>
          <code className="mt-2 block break-all rounded-lg bg-[var(--surface-2)] px-2.5 py-2 font-mono text-[11.5px] text-[var(--text-1)] select-all">{inviteToken}</code>
          <div className="mt-2 flex gap-2">
            <button type="button" className={btnCls} onClick={() => void copy(inviteToken)}>复制 token</button>
            <button type="button" className={btnCls} onClick={() => setInviteToken(null)}>关闭</button>
          </div>
        </div>
      ) : null}
      {secretResult ? (
        <div className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-1)] p-3 text-[12px]">
          <div className="font-medium text-[var(--text-1)]">新的 Host 凭证（只显示这一次）</div>
          <div className="mt-1 text-[11.5px] text-[var(--text-3)]">Host ID：{secretResult.hostId}</div>
          <code className="mt-2 block break-all rounded-lg bg-[var(--surface-2)] px-2.5 py-2 font-mono text-[11.5px] text-[var(--text-1)] select-all">{secretResult.secret}</code>
          <div className="mt-2 flex gap-2">
            <button type="button" className={btnCls} onClick={() => void copy(secretResult.secret)}>复制 hostSecret</button>
            <button type="button" className={btnCls} onClick={() => setSecretResult(null)}>关闭</button>
          </div>
        </div>
      ) : null}

      <form
        className="rounded-2xl border border-[var(--hairline)] bg-[var(--surface-1)] p-4"
        onSubmit={(event) => {
          event.preventDefault();
          const token = inviteInput.trim();
          if (!token) return;
          void run("accept", async () => {
            const res = await gatewayApi.acceptHostInvite(token);
            setInviteInput("");
            setNotice(`已加入主机「${res.host.name}」`);
          });
        }}
      >
        <div className="text-[13px] font-medium text-[var(--text-1)]">接受主机邀请</div>
        <p className="mt-1 text-[12px] leading-5 text-[var(--text-3)]">输入主机所有者或管理员生成的一次性邀请 token，加入共享电脑。</p>
        <div className="mt-2 flex flex-wrap gap-2">
          <input
            value={inviteInput}
            onChange={(event) => setInviteInput(event.target.value)}
            placeholder="粘贴邀请 token"
            className={inputCls + " min-w-[200px] flex-1 font-mono"}
            spellCheck={false}
            aria-label="主机邀请 token"
          />
          <button type="submit" className={primaryBtn} disabled={busy !== null || !inviteInput.trim()}>
            {busy === "accept" ? "加入中…" : "加入主机"}
          </button>
        </div>
      </form>

      {loading ? (
        <div className="py-8 text-center text-[12px] text-[var(--text-3)]">正在读取电脑列表…</div>
      ) : hosts.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-[var(--hairline)] px-4 py-10 text-center text-[12px] text-[var(--text-3)]">
          还没有可访问的电脑。桌面端登录 Gateway 后会自动绑定当前主机。
        </div>
      ) : (
        hosts.map((host) => {
          const role = host.role;
          const canAdmin = role === "owner" || role === "admin";
          const isOwner = role === "owner";
          const members = host.members ?? [];
          const bots = host.bots ?? [];
          const hostInvites = invites[host.id];
          return (
            <section key={host.id} className="rounded-2xl border border-[var(--hairline)] bg-[var(--surface-1)] p-4">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[13.5px] font-semibold text-[var(--text-1)]">{host.name}</span>
                    {host.status === "online" ? (
                      <span className="inline-flex items-center gap-1 rounded-full border border-[color-mix(in_srgb,var(--success)_28%,transparent)] bg-[color-mix(in_srgb,var(--success)_10%,transparent)] px-2 py-0.5 text-[10.5px] text-[var(--success)]">在线</span>
                    ) : (
                      <span className="rounded-full bg-[var(--surface-2)] px-2 py-0.5 text-[10.5px] text-[var(--text-3)]">离线</span>
                    )}
                    {host.isHome ? <span className="rounded-full bg-[var(--surface-2)] px-2 py-0.5 text-[10.5px] text-[var(--text-2)]">主电脑</span> : null}
                    <span className="rounded-full bg-[var(--surface-2)] px-2 py-0.5 text-[10.5px] text-[var(--text-2)]">{HOST_ROLE_LABEL[role] ?? role}</span>
                  </div>
                  <div className="mt-1 truncate text-[11.5px] text-[var(--text-3)]">
                    {host.platform} {host.version ? `· v${host.version}` : ""} · Host ID：{host.id}
                    {host.endpoint ? ` · ${host.endpoint}` : ""}
                  </div>
                </div>
                {canAdmin ? (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      className={btnCls}
                      disabled={busy !== null}
                      onClick={() => {
                        const value = window.prompt("邀请角色：admin / member / viewer", "member");
                        if (!value) return;
                        const invitedRole = value.trim();
                        if (!["admin", "member", "viewer"].includes(invitedRole)) {
                          setError("邀请角色只能是 admin / member / viewer");
                          return;
                        }
                        void run("invite:" + host.id, async () => {
                          const res = await gatewayApi.createHostInvite(host.id, { role: invitedRole });
                          setInviteToken(res.invite.token);
                          setNotice(`已为「${host.name}」生成一次性邀请 token`);
                          await loadInvites(host.id);
                        });
                      }}
                    >
                      生成邀请
                    </button>
                    <button type="button" className={btnCls} disabled={busy !== null} onClick={() => void loadInvites(host.id)}>
                      查看邀请
                    </button>
                    <button
                      type="button"
                      className={btnCls}
                      disabled={busy !== null}
                      onClick={() => {
                        const nextName = window.prompt("主机名称", host.name);
                        if (nextName === null || !nextName.trim()) return;
                        const nextEndpoint = window.prompt("访问地址（可留空）", host.endpoint ?? "");
                        if (nextEndpoint === null) return;
                        void run("edit:" + host.id, async () => {
                          await gatewayApi.updateHost(host.id, { name: nextName.trim(), endpoint: nextEndpoint.trim() });
                          setNotice("主机信息已更新");
                        });
                      }}
                    >
                      编辑
                    </button>
                    {isOwner ? (
                      <>
                        <button
                          type="button"
                          className={btnCls}
                          disabled={busy !== null}
                          onClick={() => {
                            if (!window.confirm(`重新生成「${host.name}」的 hostSecret？旧凭证会立即失效。`)) return;
                            void run("rotate:" + host.id, async () => {
                              const res = await gatewayApi.rotateHostSecret(host.id);
                              setSecretResult({ hostId: host.id, secret: res.hostSecret });
                              setNotice("Host 凭证已轮换，请更新本地 Host");
                            });
                          }}
                        >
                          轮换密钥
                        </button>
                        <button
                          type="button"
                          className={btnCls + " text-rose-600"}
                          disabled={busy !== null}
                          onClick={() => {
                            if (!window.confirm(`移除主机「${host.name}」？成员、邀请与主电脑映射会一起清理。`)) return;
                            void run("remove:" + host.id, async () => {
                              await gatewayApi.removeHost(host.id);
                              setNotice(`已移除主机「${host.name}」`);
                            });
                          }}
                        >
                          移除主机
                        </button>
                      </>
                    ) : null}
                  </div>
                ) : null}
              </div>

              {bots.length > 0 ? (
                <div className="mt-3 flex flex-wrap gap-1.5">
                  {bots.map((bot) => (
                    <span key={bot.id} className="inline-flex items-center gap-1 rounded-lg border border-[var(--hairline)] bg-[var(--surface-2)] px-2 py-1 text-[11px] text-[var(--text-2)]" title={bot.id}>
                      <span className="font-medium text-[var(--text-1)]">{bot.name}</span>
                      {bot.primary ? <span className="text-[10px] text-[var(--accent)]">主</span> : bot.phase ? <span className="text-[10px] text-[var(--text-3)]">{bot.phase}</span> : null}
                    </span>
                  ))}
                </div>
              ) : null}

              {canAdmin ? (
                <div className="mt-3 border-t border-[var(--hairline)] pt-3">
                  <div className="text-[11.5px] font-medium text-[var(--text-2)]">成员（{members.length}）</div>
                  <div className="mt-2 space-y-1.5">
                    {members.map((member) => {
                      const editable =
                        member.role !== "owner" &&
                        (isOwner || (HOST_ROLE_RANK[member.role] ?? 9) > (HOST_ROLE_RANK[role] ?? 9));
                      return (
                        <div key={member.userId} className="flex flex-wrap items-center gap-2 text-[12px]">
                          <span className="min-w-0 flex-1 truncate text-[var(--text-1)]">{member.name}</span>
                          {editable ? (
                            <>
                              <select
                                value={member.role}
                                aria-label={`${member.name} 的主机角色`}
                                className={inputCls + " h-7 w-[108px] text-[11.5px]"}
                                disabled={busy !== null}
                                onChange={(event) => {
                                  const nextRole = event.target.value as "admin" | "member" | "viewer";
                                  void run("member:" + member.userId, async () => {
                                    await gatewayApi.updateHostMember(host.id, member.userId, nextRole);
                                    setNotice(`已更新 ${member.name} 的角色`);
                                  });
                                }}
                              >
                                <option value="admin">管理员</option>
                                <option value="member">成员</option>
                                <option value="viewer">只读</option>
                              </select>
                              <button
                                type="button"
                                className={btnCls + " h-7 text-[11.5px] text-rose-600"}
                                disabled={busy !== null}
                                onClick={() => {
                                  if (!window.confirm(`移除成员 ${member.name}？`)) return;
                                  void run("rm-member:" + member.userId, async () => {
                                    await gatewayApi.removeHostMember(host.id, member.userId);
                                    setNotice(`已移除成员 ${member.name}`);
                                  });
                                }}
                              >
                                移除
                              </button>
                            </>
                          ) : (
                            <span className="text-[11.5px] text-[var(--text-3)]">{member.role === "owner" ? "所有者" : ROLE_LABEL_FALLBACK[member.role] ?? member.role}</span>
                          )}
                        </div>
                      );
                    })}
                  </div>
                  {isOwner && members.length > 0 ? (
                    <label className="mt-2 flex flex-wrap items-center gap-2 text-[11.5px] text-[var(--text-2)]">
                      桌面控制用户
                      <select
                        value={host.desktopControlUserId}
                        aria-label="桌面控制用户"
                        className={inputCls + " h-7 min-w-[140px] flex-1 text-[11.5px]"}
                        disabled={busy !== null}
                        onChange={(event) => {
                          const userId = event.target.value;
                          void run("desktop:" + host.id, async () => {
                            await gatewayApi.setHostDesktopControl(host.id, userId);
                            setNotice("桌面控制用户已更新");
                          });
                        }}
                      >
                        {members.map((member) => (
                          <option key={member.userId} value={member.userId}>{member.name}</option>
                        ))}
                      </select>
                    </label>
                  ) : null}
                </div>
              ) : null}

              {hostInvites ? (
                <div className="mt-3 border-t border-[var(--hairline)] pt-3">
                  <div className="flex items-center justify-between">
                    <span className="text-[11.5px] font-medium text-[var(--text-2)]">邀请记录（{hostInvites.length}）</span>
                    <button type="button" className={btnCls + " h-7 text-[11.5px]"} onClick={() => void loadInvites(host.id)} disabled={busy !== null}>刷新</button>
                  </div>
                  <div className="mt-2 space-y-1.5">
                    {hostInvites.length === 0 ? <div className="text-[11.5px] text-[var(--text-3)]">暂无邀请记录</div> : hostInvites.map((invite) => (
                      <div key={invite.id} className="flex flex-wrap items-center gap-2 text-[11.5px]">
                        <span className="text-[var(--text-2)]">{invite.status === "pending" ? "待使用" : invite.status === "used" ? "已使用" : invite.status === "revoked" ? "已撤销" : "已过期"}</span>
                        <span className="text-[var(--text-3)]">{invite.role} · 过期 {new Date(invite.expiresAt).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })}</span>
                        {invite.status === "pending" ? (
                          <button
                            type="button"
                            className={btnCls + " h-7 text-[11.5px]"}
                            disabled={busy !== null}
                            onClick={() => void run("revoke:" + invite.id, async () => {
                              await gatewayApi.revokeHostInvite(invite.id);
                              await loadInvites(host.id);
                              setNotice("邀请已撤销");
                            })}
                          >
                            撤销
                          </button>
                        ) : null}
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}
            </section>
          );
        })
      )}
    </div>
  );
}

function FriendsView({
  social,
  onOpenDm,
  tab,
  onTabChange,
}: {
  social: GatewaySocialController;
  onOpenDm: (friend: FriendContactView) => void;
  tab: FriendsTab;
  onTabChange: (tab: FriendsTab) => void;
}) {
  const [query, setQuery] = useState("");
  const [onlineOnly, setOnlineOnly] = useState(false);
  const [newGroup, setNewGroup] = useState("");
  const [addHandle, setAddHandle] = useState("");
  const [addMessage, setAddMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [privacy, setPrivacy] = useState<FriendPrivacyView | null>(social.privacy);
  useEffect(() => { setPrivacy(social.privacy); }, [social.privacy]);
  async function run(fn: () => Promise<void>): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await fn();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }
  const q = query.trim().toLowerCase();
  const filtered = social.friends.filter((friend) => {
    if (onlineOnly && !friend.online) return false;
    if (!q) return true;
    return [friend.remark ?? "", friend.user.name].some((value) => value.toLowerCase().includes(q));
  });
  const grouped = new Map<string, FriendContactView[]>();
  for (const friend of filtered) {
    const key = friend.groupId
      ? social.groups.find((group) => group.id === friend.groupId)?.name ?? "未分组"
      : "未分组";
    grouped.set(key, [...(grouped.get(key) ?? []), friend]);
  }
  const onlineCount = social.friends.filter((friend) => friend.online).length;
  return (
    <div className="flex w-full flex-col gap-3 px-4 py-4 pb-[max(20px,env(safe-area-inset-bottom))] sm:px-6">
      {error ? (
        <div className="rounded-xl border border-rose-500/20 bg-rose-500/[0.06] px-3 py-2 text-[12px] text-rose-600">
          {error}
        </div>
      ) : null}
      {notice ? (
        <div className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-2 text-[12px] text-[var(--text-2)]">
          {notice}
        </div>
      ) : null}

      {tab === "friends" ? (
        <>
          <div className={cardCls + " p-2.5"}>
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative min-w-[200px] flex-1">
                <SearchIcon
                  size={14}
                  className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[var(--text-3)]"
                />
                <input
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="搜索好友备注或用户名…"
                  aria-label="搜索好友"
                  className={inputCls + " h-9 w-full pl-8 pr-7"}
                />
                {query ? (
                  <button
                    type="button"
                    aria-label="清空搜索"
                    onClick={() => setQuery("")}
                    className="absolute right-2 top-1/2 flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded-md text-[var(--text-3)] transition hover:bg-[var(--surface-2)] hover:text-[var(--text-1)]"
                  >
                    <XIcon size={12} />
                  </button>
                ) : null}
              </div>
              <button
                type="button"
                aria-pressed={onlineOnly}
                onClick={() => setOnlineOnly((value) => !value)}
                className={
                  "inline-flex h-9 shrink-0 items-center gap-1.5 rounded-lg border px-2.5 text-[12px] transition " +
                  (onlineOnly
                    ? "border-[color-mix(in_srgb,var(--success)_28%,transparent)] bg-[color-mix(in_srgb,var(--success)_10%,transparent)] text-[var(--success)]"
                    : "border-[var(--hairline)] bg-[var(--surface-1)] text-[var(--text-2)] hover:bg-[var(--surface-2)] hover:text-[var(--text-1)]")
                }
              >
                <span className={"h-1.5 w-1.5 rounded-full " + (onlineOnly ? "bg-[var(--success)]" : "bg-zinc-400/60")} />
                仅看在线{onlineCount > 0 ? ` · ${onlineCount}` : ""}
              </button>
              <span className="mx-0.5 hidden h-5 w-px bg-[var(--hairline)] sm:block" />
              <div className="flex items-center gap-1.5">
                <input
                  value={newGroup}
                  onChange={(event) => setNewGroup(event.target.value)}
                  placeholder="新分组名"
                  aria-label="新分组名"
                  className={inputCls + " h-9 w-32"}
                />
                <button
                  type="button"
                  className={btnCls + " h-9"}
                  disabled={busy || !newGroup.trim()}
                  onClick={() =>
                    void run(async () => {
                      await social.createGroup(newGroup.trim());
                      setNewGroup("");
                    })
                  }
                >
                  <PlusIcon size={12} />
                  新建分组
                </button>
              </div>
            </div>
            {social.groups.length > 0 ? (
              <div className="mt-2 flex flex-wrap items-center gap-1.5 border-t border-[var(--hairline)] pt-2.5">
                {social.groups.map((group) => {
                  const count = social.friends.filter((friend) => friend.groupId === group.id).length;
                  return (
                    <span
                      key={group.id}
                      className="inline-flex items-center gap-1 rounded-full border border-[var(--hairline)] bg-[var(--surface-2)] px-2 py-1 text-[11.5px] text-[var(--text-2)]"
                    >
                      {group.name}
                      <span className="text-[10.5px] text-[var(--text-3)]">{count}</span>
                      <button
                        type="button"
                        className="ml-0.5 text-[var(--text-3)] transition hover:text-[var(--text-1)]"
                        title="重命名分组"
                        aria-label={`重命名分组 ${group.name}`}
                        onClick={() => {
                          const next = window.prompt("分组名称", group.name);
                          if (!next || !next.trim()) return;
                          void run(() => social.renameGroup(group.id, next.trim()));
                        }}
                      >
                        <PencilIcon size={11} />
                      </button>
                      <button
                        type="button"
                        className="text-[var(--text-3)] transition hover:text-rose-600"
                        title="删除分组（好友回未分组）"
                        aria-label={`删除分组 ${group.name}`}
                        onClick={() => {
                          if (!window.confirm(`删除分组「${group.name}」？`)) return;
                          void run(() => social.deleteGroup(group.id));
                        }}
                      >
                        <XIcon size={11} />
                      </button>
                    </span>
                  );
                })}
              </div>
            ) : null}
          </div>

          {filtered.length === 0 ? (
            <EmptyState
              icon={<MessageSquareIcon size={17} />}
              title={
                social.friends.length === 0
                  ? "还没有好友"
                  : onlineOnly
                    ? "当前没有在线好友"
                    : "没有匹配的好友"
              }
              hint={
                social.friends.length === 0
                  ? "点上方「添加好友」页签，通过精确用户名添加好友。"
                  : onlineOnly
                    ? "关闭「仅看在线」或稍后再看看。"
                    : "换个备注、用户名关键词，或清空搜索条件。"
              }
            />
          ) : (
            [...grouped.entries()].map(([groupName, items]) => (
              <section key={groupName} className="space-y-2">
                <div className="flex items-center gap-1.5 px-1">
                  <span className="text-[11.5px] font-semibold text-[var(--text-3)]">{groupName}</span>
                  <span className="rounded-full bg-[var(--surface-2)] px-1.5 py-px text-[10.5px] text-[var(--text-3)]">
                    {items.length}
                  </span>
                </div>
                {items.map((friend) => (
                  <FriendRow key={friend.user.id} friend={friend} groups={social.groups} social={social} onOpenDm={onOpenDm} />
                ))}
              </section>
            ))
          )}
        </>
      ) : null}

      {tab === "qr" ? (
        <FriendsQrPanel
          social={social}
          onAccepted={(friend) => {
            setNotice(`已通过二维码添加 ${friend.remark || friend.user.name} 为好友`);
            setQuery("");
            onTabChange("friends");
          }}
        />
      ) : null}

      {tab === "requests" ? (
        <div className="space-y-4">
          <section className={cardCls + " overflow-hidden"}>
            <header className="flex items-center justify-between gap-2 border-b border-[var(--hairline)] px-4 py-3">
              <div>
                <h3 className="text-[13px] font-semibold text-[var(--text-1)]">收到的请求</h3>
                <p className="mt-0.5 text-[11.5px] text-[var(--text-3)]">接受后双方成为好友，可开始私聊</p>
              </div>
              <span className="rounded-full bg-[var(--surface-2)] px-2 py-0.5 text-[11px] text-[var(--text-3)]">
                {social.incoming.length}
              </span>
            </header>
            {social.incoming.length === 0 ? (
              <div className="p-4">
                <EmptyState icon={<CheckIcon size={16} />} title="暂无好友请求" hint="有新请求时会显示在这里。" />
              </div>
            ) : (
              <div className="divide-y divide-[var(--hairline)]">
                {social.incoming.map((request) => (
                  <div key={request.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
                    <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[var(--surface-2)] text-[12.5px] font-semibold text-[var(--text-2)]">
                      {initials(request.from.name)}
                    </span>
                    <div className="min-w-[140px] flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-[13px] font-medium text-[var(--text-1)]">{request.from.name}</span>
                        <span className="text-[11.5px] text-[var(--text-3)]">
                          {ROLE_LABEL_FALLBACK[request.from.role] ?? request.from.role}
                        </span>
                      </div>
                      {request.message ? (
                        <div className="mt-1 rounded-lg bg-[var(--surface-2)] px-2.5 py-1.5 text-[11.5px] leading-4 text-[var(--text-2)]">
                          {request.message}
                        </div>
                      ) : null}
                    </div>
                    <button type="button" className={primaryBtn} disabled={busy} onClick={() => void run(() => social.acceptRequest(request.id))}>
                      <CheckIcon size={12} />
                      接受
                    </button>
                    <button type="button" className={btnCls} disabled={busy} onClick={() => void run(() => social.rejectRequest(request.id))}>
                      拒绝
                    </button>
                  </div>
                ))}
              </div>
            )}
          </section>
          <section className={cardCls + " overflow-hidden"}>
            <header className="flex items-center justify-between gap-2 border-b border-[var(--hairline)] px-4 py-3">
              <div>
                <h3 className="text-[13px] font-semibold text-[var(--text-1)]">已发送</h3>
                <p className="mt-0.5 text-[11.5px] text-[var(--text-3)]">等待对方处理的请求</p>
              </div>
              <span className="rounded-full bg-[var(--surface-2)] px-2 py-0.5 text-[11px] text-[var(--text-3)]">
                {social.outgoing.length}
              </span>
            </header>
            {social.outgoing.length === 0 ? (
              <div className="p-4">
                <EmptyState icon={<MessageSquareIcon size={16} />} title="暂无待处理请求" hint="在「添加好友」里发送的请求会显示在这里。" />
              </div>
            ) : (
              <div className="divide-y divide-[var(--hairline)]">
                {social.outgoing.map((request) => (
                  <div key={request.id} className="flex items-center gap-3 px-4 py-3">
                    <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[var(--surface-2)] text-[12.5px] font-semibold text-[var(--text-2)]">
                      {initials(request.to.name)}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[13px] font-medium text-[var(--text-1)]">{request.to.name}</div>
                      <div className="truncate text-[11.5px] text-[var(--text-3)]">
                        {ROLE_LABEL_FALLBACK[request.to.role] ?? request.to.role} · 等待对方验证
                      </div>
                    </div>
                    <button type="button" className={btnCls} disabled={busy} onClick={() => void run(() => social.cancelRequest(request.id))}>
                      撤回
                    </button>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      ) : null}

      {tab === "add" ? (
        <form
          className={cardCls + " overflow-hidden"}
          onSubmit={(event) => {
            event.preventDefault();
            if (!addHandle.trim()) return;
            void run(async () => {
              await social.sendFriendRequest({
                handle: addHandle.trim(),
                ...(addMessage.trim() ? { message: addMessage.trim() } : {}),
              });
              setAddHandle("");
              setAddMessage("");
              onTabChange("requests");
            });
          }}
        >
          <header className="border-b border-[var(--hairline)] px-4 py-3">
            <h3 className="text-[13px] font-semibold text-[var(--text-1)]">添加好友</h3>
            <p className="mt-0.5 text-[11.5px] text-[var(--text-3)]">通过对方的精确 Gateway 用户名查找并发送好友请求</p>
          </header>
          <div className="grid gap-3 p-4 sm:grid-cols-2">
            <label className="block">
              <span className="text-[11.5px] text-[var(--text-3)]">对方的 Gateway 用户名 / handle</span>
              <input
                value={addHandle}
                onChange={(event) => setAddHandle(event.target.value)}
                placeholder="例如 bob"
                autoComplete="off"
                className={inputCls + " mt-1 h-9 w-full"}
              />
            </label>
            <label className="block">
              <span className="text-[11.5px] text-[var(--text-3)]">验证消息（可选）</span>
              <input
                value={addMessage}
                onChange={(event) => setAddMessage(event.target.value)}
                placeholder="我是…"
                autoComplete="off"
                className={inputCls + " mt-1 h-9 w-full"}
              />
            </label>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 bg-[var(--surface-2)]/40 px-4 py-3">
            <p className="text-[11.5px] leading-4 text-[var(--text-3)]">
              只能按精确用户名查找；对方隐私设置可能禁止被搜索。
            </p>
            <button type="submit" className={primaryBtn + " h-9 px-3.5"} disabled={busy || !addHandle.trim()}>
              发送好友请求
            </button>
          </div>
        </form>
      ) : null}

      {tab === "privacy" && privacy ? (
        <section className={cardCls + " overflow-hidden"}>
          <header className="border-b border-[var(--hairline)] px-4 py-3">
            <h3 className="text-[13px] font-semibold text-[var(--text-1)]">隐私设置</h3>
            <p className="mt-0.5 text-[11.5px] text-[var(--text-3)]">控制别人如何找到你，以及好友能否看到你的在线状态</p>
          </header>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void run(async () => {
                await social.updatePrivacy(privacy);
                setNotice("隐私设置已保存");
              });
            }}
          >
            <div className="divide-y divide-[var(--hairline)]">
              <label className="flex items-start gap-4 px-4 py-3">
                <div className="min-w-0 flex-1">
                  <div className="text-[13px] font-medium text-[var(--text-1)]">允许别人通过精确用户名搜索到我</div>
                  <div className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
                    关闭后，其他人无法通过 @handle 找到你，已有好友不受影响。
                  </div>
                </div>
                <input
                  type="checkbox"
                  className={checkboxCls + " mt-0.5"}
                  checked={privacy.searchableByHandle}
                  onChange={(event) => setPrivacy({ ...privacy, searchableByHandle: event.target.checked })}
                />
              </label>
              <div className="flex flex-wrap items-center gap-3 px-4 py-3">
                <div className="min-w-[200px] flex-1">
                  <div className="text-[13px] font-medium text-[var(--text-1)]">谁可以加我好友</div>
                  <div className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
                    选择「不允许」时，其他人无法直接向你发送好友请求。
                  </div>
                </div>
                <select
                  value={privacy.requestPolicy}
                  aria-label="谁可以加我好友"
                  onChange={(event) =>
                    setPrivacy({ ...privacy, requestPolicy: event.target.value as FriendPrivacyView["requestPolicy"] })
                  }
                  className={inputCls + " h-9 w-[150px]"}
                >
                  <option value="everyone">所有人</option>
                  <option value="link-only">仅邀请链接</option>
                  <option value="nobody">不允许</option>
                </select>
              </div>
              <label className="flex items-start gap-4 px-4 py-3">
                <div className="min-w-0 flex-1">
                  <div className="text-[13px] font-medium text-[var(--text-1)]">向好友展示在线状态</div>
                  <div className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
                    关闭后，好友会一直看到你处于离线状态，且不会收到你的在线状态变化。
                  </div>
                </div>
                <input
                  type="checkbox"
                  className={checkboxCls + " mt-0.5"}
                  checked={privacy.showOnline}
                  onChange={(event) => setPrivacy({ ...privacy, showOnline: event.target.checked })}
                />
              </label>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 bg-[var(--surface-2)]/40 px-4 py-3">
              <span className="text-[11.5px] text-[var(--text-3)]">设置会立即同步到所有设备</span>
              <button type="submit" className={primaryBtn + " h-9 px-3.5"} disabled={busy}>
                {busy ? "保存中…" : "保存隐私设置"}
              </button>
            </div>
          </form>
        </section>
      ) : null}

      {tab === "hosts" ? <HostsView social={social} /> : null}

      {tab === "blocks" ? (
        <section className={cardCls + " overflow-hidden"}>
          <header className="flex items-center justify-between gap-2 border-b border-[var(--hairline)] px-4 py-3">
            <div>
              <h3 className="text-[13px] font-semibold text-[var(--text-1)]">黑名单</h3>
              <p className="mt-0.5 text-[11.5px] text-[var(--text-3)]">被拉黑的用户无法向你发送好友请求或私聊</p>
            </div>
            <span className="rounded-full bg-[var(--surface-2)] px-2 py-0.5 text-[11px] text-[var(--text-3)]">
              {social.blocks?.length ?? 0}
            </span>
          </header>
          {(social.blocks ?? []).length === 0 ? (
            <div className="p-4">
              <EmptyState icon={<CheckIcon size={16} />} title="黑名单为空" hint="拉黑的好友会显示在这里，并可随时解除。" />
            </div>
          ) : (
            <div className="divide-y divide-[var(--hairline)]">
              {(social.blocks ?? []).map((user) => (
                <div key={user.id} className="flex items-center gap-3 px-4 py-3">
                  <span className="flex h-9 w-9 items-center justify-center rounded-full bg-[var(--surface-2)] text-[12.5px] font-semibold text-[var(--text-2)]">
                    {initials(user.name)}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[13px] font-medium text-[var(--text-1)]">{user.name}</div>
                    <div className="truncate text-[11.5px] text-[var(--text-3)]">
                      {ROLE_LABEL_FALLBACK[user.role] ?? user.role}
                    </div>
                  </div>
                  <button type="button" className={btnCls} disabled={busy} onClick={() => void run(() => social.unblockUser(user.id))}>
                    解除拉黑
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>
      ) : null}
    </div>
  );
}

function DmView({
  social,
  friend,
  onCloseDm,
}: {
  social: GatewaySocialController;
  friend: FriendContactView;
  onCloseDm: () => void;
}) {
  const [conversation, setConversation] = useState<DmConversationView | null>(null);
  const [messages, setMessages] = useState<DmMessageView[]>([]);
  const [draft, setDraft] = useState("");
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [openError, setOpenError] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const friendId = friend.user.id;
  // 在线状态/备注会随 friend.presence 刷新 friends 列表变化，始终取最新好友视图
  const liveFriend = social.friends.find((entry) => entry.user.id === friendId) ?? friend;
  const displayName = liveFriend.remark || friend.user.name;
  const online = liveFriend.online;

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setOpenError(null);
    async function open(): Promise<void> {
      try {
        const existing = social.conversations.find((entry) => entry.participants.some((p) => p.id === friendId));
        const conv = existing ?? (await social.openConversation(friendId));
        if (cancelled) return;
        setConversation(conv);
        const data = await social.refreshConversation(conv.id);
        if (cancelled) return;
        setMessages(data.messages);
        setConversation(data.conversation ?? conv);
        if (data.conversation?.unread) {
          await social.markRead(conv.id).catch(() => undefined);
        }
      } catch (caught) {
        if (!cancelled) setOpenError(caught instanceof Error ? caught.message : String(caught));
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    void open();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [friendId]);

  useEffect(() => {
    if (!conversation) return;
    let cancelled = false;
    void social.refreshConversation(conversation.id).then(async (data) => {
      if (cancelled) return;
      setMessages(data.messages);
      if (data.conversation) setConversation(data.conversation);
      if (data.conversation?.unread) await social.markRead(conversation.id).catch(() => undefined);
    });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [social.eventVersion, conversation?.id]);

  useEffect(() => {
    const node = scrollRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [messages.length]);

  async function send(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    const content = draft.trim();
    if (!content || !conversation || sending) return;
    setSending(true);
    setError(null);
    try {
      const clientMessageId = typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : Date.now() + "-" + Math.random().toString(36).slice(2);
      await social.sendMessage(conversation.id, content, clientMessageId);
      setDraft("");
      const data = await social.refreshConversation(conversation.id);
      setMessages(data.messages);
      if (data.conversation) setConversation(data.conversation);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setSending(false);
    }
  }

  async function setPolicy(input: { mode?: BotDmMode; allowBotReplies?: boolean }): Promise<void> {
    if (!conversation) return;
    setError(null);
    try {
      await social.updateBotPolicy(conversation.id, input);
      const data = await social.refreshConversation(conversation.id);
      if (data.conversation) setConversation(data.conversation);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  }

  const policy = conversation?.botPolicy ?? { mode: "off" as BotDmMode, allowBotReplies: true, peerAllowsBotReplies: true };
  const modeTone =
    policy.mode === "reply"
      ? "border-[color-mix(in_srgb,var(--success)_28%,transparent)] bg-[color-mix(in_srgb,var(--success)_10%,transparent)] text-[var(--success)]"
      : policy.mode === "off"
        ? "border-[var(--hairline)] bg-[var(--surface-1)] text-[var(--text-3)]"
        : "border-[color-mix(in_srgb,var(--accent)_28%,transparent)] bg-[color-mix(in_srgb,var(--accent)_10%,transparent)] text-[var(--accent)]";

  return (
    <div className="flex min-h-0 w-full flex-1 flex-col p-3 pb-[max(12px,env(safe-area-inset-bottom))] sm:p-4">
      <section className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-2xl border border-[var(--hairline)] bg-[var(--surface-1)]">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-[var(--hairline)] px-3 py-2.5 sm:px-4">
          <button type="button" onClick={onCloseDm} className={btnCls + " h-8"}>
            ← 好友
          </button>
          <span className="min-w-0 flex-1 truncate text-[11.5px] text-[var(--text-3)]">
            {loading ? "正在打开私聊…" : conversation ? "纯文字私聊 · 消息实时同步" : "尚未建立会话"}
          </span>
          <div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-2">
            <label className="flex items-center gap-1.5 text-[11.5px] text-[var(--text-3)]">
              主 Bot
              <select
                value={policy.mode}
                aria-label="主 Bot 私聊权限"
                className={inputCls + " h-8 w-[104px]"}
                onChange={(event) => void setPolicy({ mode: event.target.value as BotDmMode })}
              >
                {(Object.keys(MODE_LABEL) as BotDmMode[]).map((mode) => (
                  <option key={mode} value={mode}>{MODE_LABEL[mode]}</option>
                ))}
              </select>
            </label>
            <label
              className="inline-flex items-center gap-1.5 text-[11.5px] text-[var(--text-2)]"
              title="对方是否允许我方主 Bot 自动回复"
            >
              <input
                type="checkbox"
                className={checkboxCls}
                checked={policy.allowBotReplies}
                onChange={(event) => void setPolicy({ allowBotReplies: event.target.checked })}
              />
              允许对方 Bot 回复
            </label>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2 border-b border-[var(--hairline)] bg-[var(--surface-2)]/50 px-3 py-2 text-[11.5px] text-[var(--text-3)] sm:px-4">
          <span className={"rounded-full border px-2 py-0.5 " + modeTone}>
            当前模式：{MODE_LABEL[policy.mode]}
          </span>
          <span
            className={
              "rounded-full border px-2 py-0.5 " +
              (policy.peerAllowsBotReplies
                ? "border-[var(--hairline)] bg-[var(--surface-1)] text-[var(--text-2)]"
                : "border-amber-500/25 bg-amber-500/10 text-amber-700")
            }
          >
            {policy.peerAllowsBotReplies ? "对方允许我方 Bot 回复" : "对方关闭了 Bot 回复"}
          </span>
          <span className="min-w-0 flex-1 truncate">
            主 Bot 私聊内容默认只在新消息上处理；自动回复由对方主电脑执行。
          </span>
        </div>
        {openError ? (
          <div className="mx-3 mt-2 rounded-xl border border-rose-500/20 bg-rose-500/[0.06] px-3 py-2 text-[12px] text-rose-600 sm:mx-4">
            {openError}
          </div>
        ) : null}
        {error ? (
          <div className="mx-3 mt-2 rounded-xl border border-rose-500/20 bg-rose-500/[0.06] px-3 py-2 text-[12px] text-rose-600 sm:mx-4">
            {error}
          </div>
        ) : null}
        <div ref={scrollRef} className="thin-scroll min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-6">
          {loading ? (
            <div className="flex h-full flex-col justify-center gap-3 py-12">
              <div className="mx-auto flex w-full max-w-sm flex-col gap-2.5">
                <div className="ml-auto h-9 w-28 animate-pulse rounded-2xl rounded-br-md bg-[var(--surface-2)]" />
                <div className="h-9 w-44 animate-pulse rounded-2xl rounded-bl-md bg-[var(--surface-2)]" />
                <div className="ml-auto h-9 w-36 animate-pulse rounded-2xl rounded-br-md bg-[var(--surface-2)]" />
              </div>
              <div className="text-center text-[11.5px] text-[var(--text-3)]">正在打开私聊…</div>
            </div>
          ) : messages.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center gap-3 py-14 text-center">
              <span className="flex h-12 w-12 items-center justify-center rounded-2xl bg-[var(--surface-2)] text-[var(--text-3)]">
                <MessageSquareIcon size={20} />
              </span>
              <div>
                <div className="text-[13.5px] font-medium text-[var(--text-1)]">
                  还没有和 {displayName} 的消息
                </div>
                <p className="mx-auto mt-1 max-w-sm text-[12px] leading-5 text-[var(--text-3)]">
                  发一条消息打个招呼；把「主 Bot」设为「自动回复」后，也可以让 AI 助手帮你回复。
                </p>
              </div>
            </div>
          ) : (
            <div className="flex flex-col">
              {messages.map((message, index) => {
                const mine =
                  message.senderType === "user"
                    ? message.senderUserId === social.user?.id
                    : message.onBehalfOfUserId === social.user?.id;
                const sameSender = (a: DmMessageView, b: DmMessageView): boolean =>
                  a.senderType === b.senderType &&
                  (a.senderType === "user"
                    ? a.senderUserId === b.senderUserId
                    : a.senderBotId === b.senderBotId && a.onBehalfOfUserId === b.onBehalfOfUserId);
                const prev = messages[index - 1];
                const next = messages[index + 1];
                const newCluster = !prev || !sameSender(prev, message) || message.createdAt - prev.createdAt > 5 * 60_000;
                const endCluster = !next || !sameSender(message, next) || next.createdAt - message.createdAt > 5 * 60_000;
                const showDay = !prev || !sameCalendarDay(prev.createdAt, message.createdAt);
                return (
                  <Fragment key={message.id}>
                    {showDay ? (
                      <div className="my-4 flex items-center gap-3 first:mt-0">
                        <span className="h-px flex-1 bg-[var(--hairline)]" />
                        <span className="rounded-full bg-[var(--surface-2)] px-2 py-0.5 text-[10.5px] text-[var(--text-3)]">
                          {dayLabel(message.createdAt)}
                        </span>
                        <span className="h-px flex-1 bg-[var(--hairline)]" />
                      </div>
                    ) : null}
                    <div
                      className={
                        "flex items-start gap-2 " +
                        (mine ? "justify-end" : "justify-start") +
                        (newCluster ? " mt-3" : " mt-1")
                      }
                    >
                      {!mine ? (
                        newCluster ? (
                          <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[var(--surface-2)] text-[10.5px] font-semibold text-[var(--text-2)]">
                            {initials(displayName)}
                          </span>
                        ) : (
                          <span className="mt-0.5 h-7 w-7 shrink-0" />
                        )
                      ) : null}
                      <div className={"flex max-w-[78%] flex-col sm:max-w-[64%] " + (mine ? "items-end" : "items-start")}>
                        <div
                          className={
                            "px-3 py-2 text-[13px] leading-5 " +
                            (mine
                              ? "rounded-2xl rounded-br-md bg-zinc-900 text-white"
                              : "rounded-2xl rounded-bl-md border border-[var(--hairline)] bg-[var(--surface-2)] text-[var(--text-1)]")
                          }
                        >
                          {message.senderType === "bot" ? (
                            <div
                              className={
                                "mb-1 flex items-center gap-1 text-[10.5px] font-semibold " +
                                (mine ? "text-white/70" : "text-[var(--text-3)]")
                              }
                            >
                              <SparkleIcon size={10} />
                              {mine ? "我的 AI 助手" : `${displayName} 的 AI 助手`}
                            </div>
                          ) : null}
                          <div className="whitespace-pre-wrap break-words">{message.content}</div>
                        </div>
                        {endCluster ? (
                          <div className="mt-1 px-1 text-[10.5px] text-[var(--text-3)]">
                            {formatClock(message.createdAt)}
                          </div>
                        ) : null}
                      </div>
                    </div>
                  </Fragment>
                );
              })}
            </div>
          )}
        </div>
        <form onSubmit={(event) => void send(event)} className="shrink-0 border-t border-[var(--hairline)] bg-[var(--surface-1)] p-3">
          <div className="flex items-center gap-2">
            <input
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              placeholder={`给 ${displayName} 发消息…`}
              aria-label="私聊消息内容"
              className={inputCls + " h-10 flex-1 rounded-xl px-3 text-[13px]"}
              disabled={!conversation || loading}
              autoComplete="off"
            />
            <button
              type="submit"
              className={primaryBtn + " h-10 px-4"}
              disabled={!conversation || !draft.trim() || sending}
            >
              {sending ? "发送中…" : "发送"}
            </button>
          </div>
          <div className="mt-1.5 flex flex-wrap items-center justify-between gap-1 px-0.5 text-[10.5px] text-[var(--text-3)]">
            <span>纯文字私聊 · 单条最多 4000 字</span>
            {online ? (
              <span className="inline-flex items-center gap-1">
                <span className="h-1.5 w-1.5 rounded-full bg-[var(--success)]" />
                对方当前在线
              </span>
            ) : (
              <span>对方当前离线，消息会在其上线后送达</span>
            )}
          </div>
        </form>
      </section>
    </div>
  );
}

export function GatewayPanel({
  social,
  view,
  onClose,
  onOpenFriends,
  onOpenDm,
  embedded = false,
}: {
  social: GatewaySocialController;
  view: GatewayPanelView;
  onClose: () => void;
  onOpenFriends: () => void;
  onOpenDm: (friend: FriendContactView) => void;
  /** 嵌入「连接」页面时铺满内容区，不再作为整屏覆盖层。 */
  embedded?: boolean;
}) {
  const [friendsTab, setFriendsTab] = useState<FriendsTab>("friends");
  const liveFriend =
    view.kind === "dm"
      ? social.friends.find((entry) => entry.user.id === view.friend.user.id) ?? view.friend
      : null;
  const onlineCount = social.friends.filter((friend) => friend.online).length;
  const isReady = social.status === "ready" && Boolean(social.user);
  const displayName = liveFriend ? liveFriend.remark || liveFriend.user.name : "";
  const tabs =
    view.kind === "friends" && isReady
      ? ([
          { key: "friends", label: `好友 (${social.friends.length})` },
          { key: "requests", label: `请求 (${social.incoming.length})` },
          { key: "add", label: "添加好友" },
          { key: "qr", label: "二维码" },
          { key: "privacy", label: "隐私设置" },
          { key: "hosts", label: "电脑" },
          { key: "blocks", label: `黑名单 (${social.blocks?.length ?? 0})` },
        ] satisfies Array<{ key: FriendsTab; label: string }>).map((tab) => ({
          key: tab.key,
          label: tab.label,
          active: friendsTab === tab.key,
          onClick: () => setFriendsTab(tab.key),
          role: "tab" as const,
          testId: `friends-tab-${tab.key}`,
        }))
      : undefined;
  const title = view.kind === "dm" && liveFriend ? displayName : "好友与私聊";
  const subtitle =
    view.kind === "dm" && liveFriend
      ? `@${liveFriend.user.name} · ${ROLE_LABEL_FALLBACK[liveFriend.user.role] ?? liveFriend.user.role} · 纯文字私聊，可按会话授权主 Bot`
      : isReady
        ? `好友、分组与私聊 · ${onlineCount} / ${social.friends.length} 位好友在线`
        : "Gateway 账号、好友、分组与私聊";
  return (
    <div
      className={
        embedded
          ? "flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-[var(--canvas)]"
          : "absolute inset-0 z-[85] flex flex-col overflow-hidden bg-[var(--surface-1)]"
      }
      data-testid={embedded ? "connections-hub" : undefined}
    >
      <PageHeader
        icon={
          view.kind === "dm" && liveFriend ? (
            <span className="text-[13px] font-semibold">{initials(displayName)}</span>
          ) : (
            <SparkleIcon size={16} />
          )
        }
        title={title}
        subtitle={subtitle}
        badges={
          view.kind === "dm" && liveFriend ? (
            <span
              className={
                "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] " +
                (liveFriend.online
                  ? "border-[color-mix(in_srgb,var(--success)_28%,transparent)] bg-[color-mix(in_srgb,var(--success)_10%,transparent)] text-[var(--success)]"
                  : "border-[var(--hairline)] bg-[var(--surface-2)] text-[var(--text-3)]")
              }
            >
              <span
                className={
                  "h-1.5 w-1.5 rounded-full " +
                  (liveFriend.online ? "bg-[var(--success)]" : "bg-zinc-400/70")
                }
              />
              {liveFriend.online ? "在线" : "离线"}
            </span>
          ) : social.user ? (
            <span className="rounded-full bg-[var(--surface-2)] px-2 py-0.5 text-[11.5px] text-[var(--text-2)]">
              @{social.user.name}
            </span>
          ) : null
        }
        tabs={tabs}
        actions={
          view.kind === "dm" && isReady ? (
            <button type="button" className={btnCls} onClick={onOpenFriends}>
              好友管理
            </button>
          ) : null
        }
        onClose={embedded ? undefined : onClose}
        maxWidth="max-w-none"
      />
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {social.status === "loading" ? (
          <div className="flex flex-1 items-center justify-center text-[13px] text-[var(--text-3)]">正在读取 Gateway 账号…</div>
        ) : social.status === "unconfigured" ? (
          <div className="mx-auto max-w-md px-4 py-12 text-center">
            <div className="rounded-2xl border border-[var(--hairline)] bg-[var(--surface-2)]/40 p-5 text-[12px] leading-5 text-[var(--text-2)]">
              还没有连接 Gateway；本地聊天和桌面功能仍可正常使用，只是无法加好友、私聊和通过手机端连接。可在桌面端「连接 → Gateway 账号」里填写地址并登录，首次登录会自动绑定当前电脑。
              {social.error ? <div className="mt-2 text-[var(--text-3)]">{social.error}</div> : null}
            </div>
          </div>
        ) : social.status === "signed-out" || !social.user ? (
          <div className="thin-scroll flex-1 overflow-y-auto">
            <GatewayLogin social={social} />
          </div>
        ) : view.kind === "dm" ? (
          <DmView social={social} friend={view.friend} onCloseDm={onOpenFriends} />
        ) : (
          <div className="thin-scroll min-h-0 flex-1 overflow-y-auto">
            <FriendsView
              social={social}
              onOpenDm={onOpenDm}
              tab={friendsTab}
              onTabChange={setFriendsTab}
            />
          </div>
        )}
      </div>
    </div>
  );
}

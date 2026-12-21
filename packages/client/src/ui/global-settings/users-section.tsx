/**
 * 全局设置 → 用户管理：创建用户、改角色、重置密码、删除，以及修改自己的密码。
 * 管理操作需 owner/admin；后端会再次校验权限。
 */
import { useCallback, useEffect, useState } from "react";
import type { User, UserRole } from "@hl/contracts";
import { api, ApiError } from "../../core/index.ts";

const ROLES: Array<{ value: UserRole; label: string }> = [
  { value: "owner", label: "所有者" },
  { value: "admin", label: "管理员" },
  { value: "member", label: "成员" },
  { value: "viewer", label: "只读" },
];

function errMessage(e: unknown): string {
  if (e instanceof ApiError) {
    const map: Record<string, string> = {
      LAST_OWNER: "不能降级最后一个所有者",
      USER_EXISTS: "用户名已存在",
      CANNOT_DELETE: "不能删除所有者账号",
      FORBIDDEN: "需要管理员权限",
      INVALID_CREDENTIALS: "原密码错误",
      INVALID_ARGS: "参数不合法",
    };
    return map[e.code] ?? e.message;
  }
  return e instanceof Error ? e.message : "操作失败";
}

const inputCls = "h-9 w-full rounded-lg border border-black/[0.08] bg-white px-2 text-[12px] text-zinc-900 outline-none focus:border-black/30";
const btnCls = "h-9 shrink-0 whitespace-nowrap rounded-lg bg-zinc-900 px-3 text-[12px] font-medium text-white transition hover:bg-zinc-700 disabled:opacity-40";
const ghostBtnCls = "h-9 shrink-0 whitespace-nowrap rounded-lg border border-black/[0.08] bg-white px-3 text-[12px] text-zinc-700 transition hover:bg-black/[0.04] disabled:opacity-40";

export function UsersSection() {
  const [users, setUsers] = useState<User[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [showCreate, setShowCreate] = useState(false);
  const [newName, setNewName] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [newRole, setNewRole] = useState<UserRole>("viewer");
  const [resetFor, setResetFor] = useState<string | null>(null);
  const [resetPassword, setResetPassword] = useState("");
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [oldPw, setOldPw] = useState("");
  const [pw, setPw] = useState("");
  const [pw2, setPw2] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.listUsers();
      setUsers(res.users);
      setError(null);
    } catch (e) {
      setError(errMessage(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const run = async (key: string, fn: () => Promise<unknown>, done: string) => {
    setBusy(key); setError(null); setNotice(null);
    try {
      await fn();
      setNotice(done);
      await load();
    } catch (e) {
      setError(errMessage(e));
    } finally {
      setBusy(null);
    }
  };

  const create = async () => {
    if (!newName.trim() || !newPassword) { setError("请填写用户名和密码"); return; }
    await run("create", async () => {
      await api.createUser({ name: newName.trim(), password: newPassword, role: newRole });
      setNewName(""); setNewPassword(""); setNewRole("viewer"); setShowCreate(false);
    }, "用户已创建");
  };

  const changeOwnPassword = async () => {
    if (!oldPw || !pw) { setError("请填写原密码和新密码"); return; }
    if (pw !== pw2) { setError("两次输入的新密码不一致"); return; }
    setBusy("self"); setError(null); setNotice(null);
    try {
      await api.changePassword(oldPw, pw);
      setOldPw(""); setPw(""); setPw2("");
      setNotice("密码已修改，所有会话已失效，请用新密码重新登录");
    } catch (e) {
      setError(errMessage(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="space-y-4">
      <section className="rounded-2xl bg-black/[0.04] p-4">
        <div className="flex items-center justify-between">
          <div>
            <div className="text-[13px] font-medium text-zinc-900">用户管理</div>
            <p className="mt-1 text-[12px] leading-5 text-zinc-500">
              仅所有者和管理员可创建、修改用户。角色由高到低：所有者 / 管理员 / 成员 / 只读。
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button type="button" onClick={() => void load()} disabled={busy !== null} className={ghostBtnCls}>刷新</button>
            <button type="button" onClick={() => setShowCreate((v) => !v)} disabled={busy !== null} className={btnCls}>
              {showCreate ? "取消" : "新建用户"}
            </button>
          </div>
        </div>

        {showCreate ? (
          <div className="mt-3 grid grid-cols-1 gap-2 rounded-xl border border-black/[0.06] bg-white p-3 sm:grid-cols-3">
            <input aria-label="用户名" placeholder="用户名" value={newName} onChange={(e) => setNewName(e.target.value)} className={inputCls} />
            <input aria-label="密码" type="password" placeholder="密码" value={newPassword} onChange={(e) => setNewPassword(e.target.value)} className={inputCls} />
            <div className="flex gap-2">
              <select aria-label="角色" value={newRole} onChange={(e) => setNewRole(e.target.value as UserRole)} className={inputCls}>
                {ROLES.map((r) => <option key={r.value} value={r.value}>{r.label}</option>)}
              </select>
              <button type="button" onClick={() => void create()} disabled={busy !== null} className={btnCls}>创建</button>
            </div>
          </div>
        ) : null}

        <div className="mt-3 space-y-2">
          {loading ? <p className="text-[12px] text-zinc-500">加载中…</p> : null}
          {!loading && users.length === 0 ? <p className="text-[12px] text-zinc-500">暂无用户</p> : null}
          {users.map((u) => (
            <div key={u.id} className="rounded-xl border border-black/[0.06] bg-white p-3">
              <div className="flex flex-wrap items-center gap-2">
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[13px] font-medium text-zinc-900">{u.name}</div>
                  <div className="truncate font-mono text-[11px] text-zinc-400" title={u.id}>{u.id}</div>
                </div>
                <select
                  aria-label={"角色：" + u.name}
                  value={u.role}
                  onChange={(e) => void run("role-" + u.id, () => api.updateUser(u.id, { role: e.target.value as UserRole }), "角色已更新")}
                  disabled={busy !== null}
                  className="h-9 rounded-lg border border-black/[0.08] bg-white px-2 text-[12px] text-zinc-900"
                >
                  {ROLES.map((r) => <option key={r.value} value={r.value}>{r.label}</option>)}
                </select>
                <button type="button" onClick={() => { setResetFor(resetFor === u.id ? null : u.id); setResetPassword(""); }} className={ghostBtnCls}>重置密码</button>
                <button
                  type="button"
                  onClick={() => {
                    if (confirmDelete === u.id) {
                      setConfirmDelete(null);
                      void run("del-" + u.id, () => api.deleteUser(u.id), "用户已删除");
                    } else setConfirmDelete(u.id);
                  }}
                  disabled={busy !== null}
                  className={confirmDelete === u.id ? "h-9 rounded-lg bg-red-600 px-3 text-[12px] font-medium text-white" : ghostBtnCls}
                >
                  {confirmDelete === u.id ? "确认删除" : "删除"}
                </button>
              </div>
              {resetFor === u.id ? (
                <div className="mt-2 flex gap-2">
                  <input aria-label="新密码" type="password" placeholder="新密码" value={resetPassword} onChange={(e) => setResetPassword(e.target.value)} className={inputCls} />
                  <button
                    type="button"
                    disabled={busy !== null || !resetPassword}
                    onClick={() => void run("reset-" + u.id, async () => {
                      await api.updateUser(u.id, { password: resetPassword });
                      setResetFor(null); setResetPassword("");
                    }, "密码已重置，该用户需重新登录")}
                    className={btnCls}
                  >保存</button>
                </div>
              ) : null}
            </div>
          ))}
        </div>
      </section>

      <section className="rounded-2xl bg-black/[0.04] p-4">
        <div className="text-[13px] font-medium text-zinc-900">修改我的密码</div>
        <p className="mt-1 text-[12px] leading-5 text-zinc-500">修改后所有会话（包括当前登录）都会失效，需要用新密码重新登录。</p>
        <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-3">
          <input aria-label="原密码" type="password" placeholder="原密码" value={oldPw} onChange={(e) => setOldPw(e.target.value)} className={inputCls} />
          <input aria-label="新密码" type="password" placeholder="新密码" value={pw} onChange={(e) => setPw(e.target.value)} className={inputCls} />
          <div className="flex gap-2">
            <input aria-label="确认新密码" type="password" placeholder="确认新密码" value={pw2} onChange={(e) => setPw2(e.target.value)} className={inputCls} />
            <button type="button" onClick={() => void changeOwnPassword()} disabled={busy !== null} className={btnCls}>保存</button>
          </div>
        </div>
      </section>

      {error ? <p className="text-[12px] text-red-600">{error}</p> : null}
      {notice ? <p className="text-[12px] text-emerald-600">{notice}</p> : null}
    </div>
  );
}

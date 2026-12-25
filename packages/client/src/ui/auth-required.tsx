import { useState, type FormEvent } from "react";
import { api, ApiError } from "../core/index.ts";

type GatewayPortalLoginResult =
  | { supported: false }
  | { supported: true; ok: true }
  | { supported: true; ok: false; code: string; message: string };

/**
 * Gateway 用户入口（2026）的登录接口是 `/portal-api/login`，且入口在未登录时不会把
 * `/api/auth/login` 转发给 Host（会直接返回 401「请先登录」）。
 * 这里先尝试入口登录；非入口环境（本地直连/桌面）返回 404/非 JSON 时回退到 Host 登录。
 */
async function tryGatewayPortalLogin(username: string, password: string): Promise<GatewayPortalLoginResult> {
  try {
    const res = await fetch("/portal-api/login", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username, password }),
    });
    const contentType = res.headers.get("content-type") ?? "";
    if (!contentType.includes("application/json")) return { supported: false };
    const payload = (await res.json().catch(() => null)) as
      | { error?: { code?: string; message?: string } }
      | null;
    if (res.ok) return { supported: true, ok: true };
    if (res.status === 404 || res.status === 405) return { supported: false };
    const code = payload?.error?.code ?? "";
    const message = payload?.error?.message ?? "";
    if (
      res.status === 401 ||
      res.status === 403 ||
      res.status === 422 ||
      res.status === 429 ||
      code === "INVALID_CREDENTIALS" ||
      code === "ACCOUNT_LOCKED"
    ) {
      return { supported: true, ok: false, code, message };
    }
    return { supported: false };
  } catch {
    return { supported: false };
  }
}

export function AuthRequired({ onRetry }: { onRetry: () => void }) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!username.trim() || !password) return;
    setBusy(true);
    setError("");
    try {
      const portal = await tryGatewayPortalLogin(username.trim(), password);
      if (portal.supported) {
        if (portal.ok) {
          // 入口登录成功后整页回到 `/`，由 Gateway 入口按当前账号重新选择/进入 Host
          window.location.assign("/");
          return;
        }
        if (portal.code === "ACCOUNT_LOCKED") setError("账户已临时锁定，请稍后重试");
        else if (portal.code === "INVALID_CREDENTIALS") setError("用户名或密码错误");
        else setError(portal.message || "登录失败");
        return;
      }
      await api.login(username.trim(), password);
      onRetry();
    } catch (e) {
      const code = e instanceof ApiError ? e.code : "";
      if (code === "ACCOUNT_LOCKED") setError("账户已临时锁定，请稍后重试");
      else if (code === "INVALID_CREDENTIALS" || code === "INVALID_ARGS") setError("用户名或密码错误");
      else setError(e instanceof Error && e.message ? e.message : "登录失败");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="app-shell relative flex min-h-[100dvh] items-center justify-center px-4 py-10 text-zinc-800">
      <div className="w-full max-w-md">
        <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-2xl bg-black/[0.05] text-base font-semibold text-zinc-800">hl</div>
        <div className="sheet mt-7 p-6">
          <div className="text-[12px] font-medium text-zinc-500">hl web</div>
          <h1 className="mt-2 text-xl font-semibold tracking-tight text-zinc-900">登录后继续</h1>
          <p className="mt-2.5 text-[13px] leading-6 text-zinc-500">请使用 Gateway 账号登录；所有账号统一在 Gateway 管理。hl-web 可以执行本机命令，访问受限。</p>
          <form onSubmit={submit} className="mt-5 space-y-3">
            <label className="block">
              <span className="text-[12px] text-zinc-500">用户名</span>
              <input type="text" value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username" className="mt-1 w-full rounded-xl border border-black/10 bg-white px-3 py-2 text-[13px] outline-none focus:border-black/30" />
            </label>
            <label className="block">
              <span className="text-[12px] text-zinc-500">密码</span>
              <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" className="mt-1 w-full rounded-xl border border-black/10 bg-white px-3 py-2 text-[13px] outline-none focus:border-black/30" />
            </label>
            {error && <p className="text-[12px] text-red-600">{error}</p>}
            <button type="submit" disabled={busy || !username.trim() || !password} className="w-full rounded-xl bg-zinc-900 py-2.5 text-[13px] font-medium text-white transition hover:bg-zinc-700 disabled:opacity-50">
              {busy ? "登录中…" : "登录"}
            </button>
          </form>
        </div>
      </div>
    </div>
  );
}

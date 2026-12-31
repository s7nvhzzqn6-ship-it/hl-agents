import { useState, type FormEvent } from "react";
import { api, ApiError } from "../core/index.ts";
import { Button, Input, FieldLabel } from "../ui/kit/index.ts";
import { DesktopWindowChrome } from "../features/platform/index.ts";

async function tryPortalLogin(username: string, password: string): Promise<"ok" | "unsupported" | string> {
  try {
    const res = await fetch("/portal-api/login", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username, password }),
    });
    const contentType = res.headers.get("content-type") ?? "";
    if (!contentType.includes("application/json")) return "unsupported";
    if (res.ok) return "ok";
    if (res.status === 404 || res.status === 405) return "unsupported";
    const payload = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
    return payload?.error?.message ?? "登录失败";
  } catch {
    return "unsupported";
  }
}

export function AuthScreen({ onSuccess }: { onSuccess: () => void }) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (busy) return;
    const name = username.trim();
    if (!name || !password) {
      setError("请输入账号和密码");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const portal = await tryPortalLogin(name, password);
      if (portal === "unsupported") {
        await api.login(name, password);
      } else if (portal !== "ok") {
        throw new Error(portal);
      }
      onSuccess();
    } catch (caught) {
      if (caught instanceof ApiError) setError(caught.message);
      else setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <DesktopWindowChrome />
      <div className="flex min-h-dvh items-center justify-center bg-[var(--canvas)] px-4 pb-10 pt-[max(40px,env(safe-area-inset-top))]">
        <form
        onSubmit={(event) => void submit(event)}
        className="w-full max-w-sm rounded-2xl border border-[var(--hairline)] bg-[var(--surface-1)] p-6 shadow-[var(--shadow-2)]"
      >
        <div className="mb-4 flex items-center gap-2.5">
          <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-[var(--accent)] text-[14px] font-bold text-[var(--accent-text)]">
            HL
          </span>
          <div>
            <h1 className="text-[15px] font-semibold text-[var(--text-1)]">登录 hl-agents</h1>
            <p className="text-[11.5px] text-[var(--text-3)]">使用 Gateway 账号登录你的个人助手</p>
          </div>
        </div>
        <div className="space-y-3">
          <label className="block">
            <FieldLabel htmlFor="login-username">账号</FieldLabel>
            <Input
              id="login-username"
              autoFocus
              autoComplete="username"
              value={username}
              onChange={(event) => setUsername(event.target.value)}
              placeholder="用户名"
            />
          </label>
          <label className="block">
            <FieldLabel htmlFor="login-password">密码</FieldLabel>
            <Input
              id="login-password"
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              placeholder="密码"
            />
          </label>
          {error ? (
            <div role="alert" className="rounded-lg bg-rose-50 px-3 py-2 text-[12px] text-rose-700">
              {error}
            </div>
          ) : null}
          <Button type="submit" variant="primary" size="md" loading={busy} className="w-full">
            登录
          </Button>
        </div>
      </form>
      </div>
    </>
  );
}

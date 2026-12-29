/** 测试用：启动真实 Gateway 作为 Host 统一账号身份源。 */
import { startGateway, type RunningGateway } from "@hl/gateway";

export interface TestGateway {
  gateway: RunningGateway;
  gwBase: string;
}

export async function startTestGateway(
  dir: string,
  admin: { username: string; password: string } = { username: "root", password: "rootpass" },
): Promise<TestGateway> {
  const gateway = await startGateway({
    dataDir: dir + "/gateway",
    port: 0,
    admin,
  });
  return { gateway, gwBase: gateway.url.replace(/\/$/, "") };
}

export async function gatewayLogin(base: string, username: string, password: string): Promise<string> {
  const res = await fetch(base + "/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username, password }),
  });
  if (!res.ok) throw new Error("gateway login failed: " + res.status + " " + (await res.text()));
  return res.headers.get("set-cookie")?.split(";")[0] ?? "";
}

/** 账号模式下非 owner 需要先被邀请为这台 Host 的成员才能登录本机 Host */
export async function inviteGatewayUserToHost(
  gwBase: string,
  adminCookie: string,
  memberCookie: string,
  options: { hostId?: string; role?: "admin" | "member" | "viewer" } = {},
): Promise<string> {
  let hostId = options.hostId;
  if (!hostId) {
    const hostsRes = await fetch(gwBase + "/api/hosts", { headers: { cookie: adminCookie } });
    if (!hostsRes.ok) throw new Error("list hosts failed: " + hostsRes.status + " " + (await hostsRes.text()));
    const data = (await hostsRes.json()) as { hosts: Array<{ id: string }> };
    hostId = data.hosts[0]?.id;
    if (!hostId) throw new Error("inviteGatewayUserToHost: no host bound");
  }
  const inviteRes = await fetch(gwBase + `/api/hosts/${encodeURIComponent(hostId)}/invites`, {
    method: "POST",
    headers: { cookie: adminCookie, "content-type": "application/json" },
    body: JSON.stringify({ role: options.role ?? "member" }),
  });
  if (!inviteRes.ok) throw new Error("host invite failed: " + inviteRes.status + " " + (await inviteRes.text()));
  const invite = (await inviteRes.json()) as { invite: { token: string } };
  const acceptRes = await fetch(gwBase + `/api/host-invites/${encodeURIComponent(invite.invite.token)}/accept`, {
    method: "POST",
    headers: { cookie: memberCookie },
  });
  if (!acceptRes.ok) throw new Error("host invite accept failed: " + acceptRes.status + " " + (await acceptRes.text()));
  return hostId;
}

export async function createGatewayUser(
  base: string,
  adminCookie: string,
  username: string,
  password: string,
  role: "owner" | "admin" | "member" | "viewer" = "member",
): Promise<{ id: string }> {
  const res = await fetch(base + "/api/auth/users", {
    method: "POST",
    headers: { "content-type": "application/json", cookie: adminCookie },
    body: JSON.stringify({ username, password, role }),
  });
  if (!res.ok) throw new Error("gateway create user failed: " + res.status + " " + (await res.text()));
  const data = (await res.json()) as { user: { id: string } };
  return data.user;
}

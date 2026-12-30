import { brandMark, icon } from "./icons.js";
import { buildFriendInvitePayload, parseFriendInviteCode, renderQrSvg } from "./qr.js";
import jsQR from "./qr-scan.js";
import {
  closeModal,
  confirmDialog,
  copyText,
  cycleThemeMode,
  esc,
  formatBytes,
  formatDateTime,
  formatNumber,
  formatShortTime,
  initials,
  openModal,
  promptDialog,
  relativeTime,
  roleLabel,
  roleTone,
  syncThemeUi,
  toast,
} from "./ui.js";

const root = document.getElementById("console-root");
const PAGES = ["overview", "users", "hosts", "friends", "dm", "privacy", "ops"];
const PAGE_META = {
  overview: { label: "概览", icon: "overview" },
  users: { label: "用户管理", icon: "users" },
  hosts: { label: "电脑与 Bot", icon: "monitor" },
  friends: { label: "好友", icon: "message" },
  dm: { label: "私聊", icon: "messages" },
  privacy: { label: "隐私与账号", icon: "shield" },
  ops: { label: "运维", icon: "activity" },
};
const FRIEND_TABS = [
  ["list", "好友"],
  ["add", "添加好友"],
  ["qr", "二维码"],
  ["requests", "请求"],
  ["blocks", "黑名单"],
  ["groups", "分组"],
];
const HOST_ROLE_RANK = { owner: 0, admin: 1, member: 2, viewer: 3 };
const DM_MODE_DESC = {
  off: "关闭：主 Bot 不读取这段私聊。",
  listen: "仅监听：主电脑会收到新消息，但不会自动回复。",
  draft: "生成草稿：只生成草稿，是否发送由你决定。",
  reply: "自动回复：获授权后自动回复，仍受对方开关限制。",
};

function freshState() {
  return {
    health: null,
    me: null,
    privacy: null,
    users: [],
    friends: [],
    groups: [],
    incoming: [],
    outgoing: [],
    blocks: [],
    conversations: [],
    adminHosts: [],
    myHosts: [],
    traffic: null,
    backups: [],
    metrics: null,
    pushStatus: null,
    loaded: { users: false, social: false, hosts: false, ops: false, metrics: false, push: false },
    errors: { users: "", social: "", hosts: "", ops: "", metrics: "", push: "" },
    page: "overview",
    dmConvId: "",
    friendsTab: "list",
    userFilter: "",
    hostFilter: "",
    friendFilter: "",
    convFilter: "",
    friendSearch: { handle: "", loading: false, result: null, error: "" },
    pendingFriendHandle: "",
    friendInvite: null,
    friendQrLoading: false,
    qrError: "",
    dmDraft: "",
    dmSending: false,
    messages: [],
    messagesConvId: "",
    messagesHasMore: false,
    messagesLoading: false,
    dmConvError: "",
    drafts: [],
    activeHostModalId: "",
    transportSaving: false,
    mobileNavOpen: false,
    scrollToBottom: false,
    scrollAdjust: null,
  };
}

let S = freshState();
let sse = null;
let sseTimer = null;
let pollTimer = null;
let sessionRedirecting = false;
let composing = false;
let lastRouteKey = "";
let focusAfterRender = "";
let qrScanner = null;
let qrAccepting = false;

/* ---------------- API / helpers ---------------- */

async function api(path, options = {}) {
  const res = await fetch(path, {
    credentials: "same-origin",
    ...options,
    headers: {
      ...(options.body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(options.headers || {}),
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) {
    const error = new Error(data?.error?.message || `请求失败（${res.status}）`);
    error.status = res.status;
    error.code = data?.error?.code;
    throw error;
  }
  return data;
}

function isPortalAdmin(user) {
  return Boolean(user && user.name.toLowerCase() === "admin" && (user.role === "owner" || user.role === "admin"));
}

function handleActionError(error, title = "操作失败") {
  if (error?.status === 401) {
    showLoginScreen("登录已过期，请重新登录");
    return;
  }
  toast(error instanceof Error ? error.message : String(error), "danger", title);
}

function resetState() {
  S = freshState();
}

function stopTimers() {
  stopFriendScan();
  if (sse) {
    sse.close();
    sse = null;
  }
  if (sseTimer) {
    clearTimeout(sseTimer);
    sseTimer = null;
  }
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

function currentRoute() {
  const raw = location.hash.replace(/^#\/?/, "");
  const [pagePart = "", ...rest] = raw.split("/");
  return { page: PAGES.includes(pagePart) ? pagePart : "overview", param: rest.length ? rest.join("/") : "" };
}

function parseRoute() {
  const route = currentRoute();
  let param = route.param;
  try {
    param = decodeURIComponent(param);
  } catch {
    param = route.param;
  }
  return { page: route.page, param };
}

function navigate(page, param = "") {
  const next = `#/${page}${param ? "/" + encodeURIComponent(param) : ""}`;
  if (location.hash === next) {
    void onRouteChange();
  } else {
    location.hash = next;
  }
}

/* ---------------- Data loading ---------------- */

async function refreshUsers() {
  try {
    const res = await api("/api/auth/users");
    S.users = Array.isArray(res?.users) ? res.users : [];
    S.loaded.users = true;
    S.errors.users = "";
    return true;
  } catch (error) {
    if (error?.status === 401) return false;
    S.errors.users = error instanceof Error ? error.message : String(error);
    return false;
  }
}

async function refreshSocial() {
  try {
    const [friendsRes, requestRes, convRes, blockRes] = await Promise.all([
      api("/api/friends"),
      api("/api/friends/requests"),
      api("/api/dm/conversations"),
      api("/api/friends/blocks").catch(() => ({ blocks: [] })),
    ]);
    S.friends = Array.isArray(friendsRes?.friends) ? friendsRes.friends : [];
    S.groups = Array.isArray(friendsRes?.groups) ? friendsRes.groups : [];
    S.incoming = Array.isArray(requestRes?.incoming) ? requestRes.incoming : [];
    S.outgoing = Array.isArray(requestRes?.outgoing) ? requestRes.outgoing : [];
    S.conversations = Array.isArray(convRes?.conversations) ? convRes.conversations : [];
    S.blocks = Array.isArray(blockRes?.blocks) ? blockRes.blocks : [];
    S.loaded.social = true;
    S.errors.social = "";
    return true;
  } catch (error) {
    if (error?.status === 401) return false;
    S.errors.social = error instanceof Error ? error.message : String(error);
    return false;
  }
}

function mergeHosts(adminList, myList) {
  const membership = new Map((myList || []).map((host) => [host.id, host]));
  const merged = (adminList || []).map((host) => {
    const mine = membership.get(host.id);
    return {
      ...host,
      role: mine?.role,
      isHome: mine?.isHome ?? false,
    };
  });
  const known = new Set(merged.map((host) => host.id));
  for (const host of myList || []) {
    if (known.has(host.id)) continue;
    merged.push({ ...host, members: [], bots: [] });
  }
  return merged;
}

async function refreshHosts() {
  try {
    const [adminRes, myRes] = await Promise.all([
      api("/api/admin/hosts").catch((error) => {
        if (error?.status === 403 || error?.status === 404) return { hosts: [] };
        throw error;
      }),
      api("/api/hosts"),
    ]);
    S.adminHosts = Array.isArray(adminRes?.hosts) ? adminRes.hosts : [];
    S.myHosts = Array.isArray(myRes?.hosts) ? myRes.hosts : [];
    if (S.loaded.users || S.users.length) {
      // 用已知用户名补全成员显示（adminList 已带 name，这里只是保险）
    }
    S.loaded.hosts = true;
    S.errors.hosts = "";
    return true;
  } catch (error) {
    if (error?.status === 401) return false;
    S.errors.hosts = error instanceof Error ? error.message : String(error);
    return false;
  }
}

async function refreshOps() {
  try {
    const [trafficRes, backupsRes] = await Promise.all([
      api("/api/admin/traffic"),
      api("/api/admin/backups"),
    ]);
    S.traffic = trafficRes?.traffic || null;
    S.backups = Array.isArray(backupsRes?.backups) ? backupsRes.backups : [];
    S.loaded.ops = true;
    S.errors.ops = "";
    return true;
  } catch (error) {
    if (error?.status === 401) return false;
    S.errors.ops = error instanceof Error ? error.message : String(error);
    return false;
  }
}

async function refreshPushStatus() {
  try {
    const res = await api("/api/push/status");
    S.pushStatus = { publicKey: res?.publicKey || "", subscriptionCount: Number(res?.subscriptionCount || 0) };
    S.loaded.push = true;
    S.errors.push = "";
    return true;
  } catch (error) {
    if (error?.status === 401) return false;
    S.pushStatus = null;
    S.errors.push = error instanceof Error ? error.message : String(error);
    return false;
  }
}

async function refreshMetrics() {
  try {
    const res = await api("/api/admin/metrics");
    S.metrics = res && typeof res === "object" ? res : null;
    S.loaded.metrics = true;
    S.errors.metrics = "";
    return true;
  } catch (error) {
    if (error?.status === 401) return false;
    S.errors.metrics = error instanceof Error ? error.message : String(error);
    return false;
  }
}

async function refreshMe() {
  const res = await api("/api/auth/me");
  if (res?.user) S.me = res.user;
  if (res?.privacy) S.privacy = res.privacy;
}

async function refreshAll() {
  await Promise.allSettled([refreshUsers(), refreshSocial(), refreshHosts(), refreshOps(), refreshMetrics(), refreshPushStatus()]);
}

function pageErrorBanner() {
  const errors = [];
  const relevant = {
    overview: ["users", "social", "hosts", "ops", "metrics"],
    users: ["users"],
    hosts: ["hosts", "users", "metrics"],
    friends: ["social"],
    dm: ["social"],
    privacy: ["push"],
    ops: ["ops", "metrics"],
  }[S.page] || [];
  for (const key of relevant) {
    if (S.errors[key]) errors.push(S.errors[key]);
  }
  if (errors.length === 0) return "";
  return `<div class="page-error">${icon("alert", 15)}<span class="grow">部分数据加载失败：${esc([...new Set(errors)].join("；"))}</span><button type="button" class="btn btn-secondary btn-sm" data-action="refresh">重试</button></div>`;
}

/* ---------------- Host helpers ---------------- */

function hostById(id) {
  return mergeHosts(S.adminHosts, S.myHosts).find((host) => host.id === id);
}

function userName(userId) {
  if (!userId) return "—";
  const user = S.users.find((entry) => entry.id === userId);
  return user ? user.name : userId;
}

function platformLabel(platform) {
  if (platform === "win32") return "Windows";
  if (platform === "darwin") return "macOS";
  if (platform === "linux") return "Linux";
  return platform || "未知系统";
}

function hostRoleBadge(role) {
  if (role === "owner") return `<span class="badge badge-accent">我的主机</span>`;
  if (role === "admin") return `<span class="badge badge-warning">共享管理员</span>`;
  if (role === "member") return `<span class="badge">共享成员</span>`;
  if (role === "viewer") return `<span class="badge">只读共享</span>`;
  return "";
}

/* ---------------- Transport helpers ---------------- */

function recordOrNull(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

function numericMetric(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function transportMetrics() {
  return recordOrNull(recordOrNull(S.metrics)?.transport);
}

function p2pMetrics() {
  return recordOrNull(transportMetrics()?.p2p);
}

function p2pConfig() {
  return recordOrNull(p2pMetrics()?.config);
}

function p2pSignaling() {
  return recordOrNull(p2pMetrics()?.signaling);
}

function relayMetrics() {
  return recordOrNull(transportMetrics()?.relay);
}

function relayHostStats(hostId) {
  const hosts = recordOrNull(relayMetrics()?.hosts);
  return hosts ? recordOrNull(hosts[hostId]) : null;
}

function transportModeBadge() {
  const transport = transportMetrics();
  if (!transport) return `<span class="badge">未获取</span>`;
  const v2 = transport.v2 === true;
  const p2p = p2pMetrics()?.enabled === true;
  if (v2 && p2p) {
    return `<span class="badge badge-success"><span class="status-dot is-online"></span>v2 + P2P</span>`;
  }
  if (v2) return `<span class="badge badge-accent">v2 中继</span>`;
  if (p2p) return `<span class="badge badge-warning">P2P · v2 未开</span>`;
  return `<span class="badge">Legacy v1</span>`;
}

function p2pStateBadge() {
  if (!S.loaded.metrics) return `<span class="badge">加载中</span>`;
  const p2p = p2pMetrics();
  if (!transportMetrics() || !p2p) return `<span class="badge">未获取</span>`;
  return p2p.enabled === true
    ? `<span class="badge badge-success"><span class="status-dot is-online"></span>P2P 已启用</span>`
    : `<span class="badge">P2P 未启用</span>`;
}

function transportMasterEnabled() {
  return transportMetrics()?.v2 === true && p2pMetrics()?.enabled === true;
}

function transportSwitchLabel() {
  if (S.transportSaving) return "保存中…";
  const v2 = transportMetrics()?.v2 === true;
  const p2p = p2pMetrics()?.enabled === true;
  if (v2 && p2p) return "已开启";
  if (v2 || p2p) return "混合状态";
  return "已关闭";
}

function renderTransportSwitch() {
  const enabled = transportMasterEnabled();
  const disabled = S.transportSaving || !S.loaded.metrics || !transportMetrics();
  const checked = enabled && !S.transportSaving;
  return `<span class="transport-switch">
    <span class="transport-switch-label">${esc(transportSwitchLabel())}</span>
    <button type="button" class="switch" role="switch" aria-checked="${checked ? "true" : "false"}" data-action="toggle-transport" aria-label="启用 Transport v2 与 P2P" title="一个开关同时控制 Transport v2 与 P2P 信令，保存后立即生效" ${disabled ? "disabled" : ""}></button>
  </span>`;
}

async function setTransportEnabled(enabled) {
  if (S.transportSaving) return;
  S.transportSaving = true;
  render();
  try {
    await api("/api/admin/transport", { method: "PUT", body: { enabled } });
    await refreshMetrics();
    S.transportSaving = false;
    render();
    toast(
      enabled
        ? "Transport v2 与 P2P 已同时开启；Host 会在重连后自动协商 P2P/Relay v2"
        : "Transport v2 与 P2P 已关闭，回退 Legacy v1",
      "success",
      "传输开关已保存",
    );
  } catch (error) {
    S.transportSaving = false;
    render();
    handleActionError(error, "保存传输开关失败");
  }
}

function hostP2PBadge(host) {
  const capability = recordOrNull(host?.transport);
  if (!capability) return "";
  const gatewayP2p = p2pMetrics()?.enabled === true;
  if (capability.p2p === true) {
    return gatewayP2p
      ? `<span class="badge badge-success">P2P 可用</span>`
      : `<span class="badge badge-warning">P2P 已开 · 网关未开</span>`;
  }
  return `<span class="badge">P2P 未开启</span>`;
}

function hostTransportLabel(host) {
  const capability = recordOrNull(host?.transport);
  if (!capability) return "未上报";
  const versions = Array.isArray(capability.versions)
    ? capability.versions.map((item) => Number(item)).filter((item) => Number.isFinite(item))
    : [];
  const versionText = versions.length ? `v${versions.join("/v")}` : "未知版本";
  const p2pText = capability.p2p === true ? "P2P 就绪" : "P2P 未开";
  const channelCount = Array.isArray(capability.channels) ? capability.channels.length : 0;
  return `${versionText} · ${p2pText}${channelCount ? ` · ${channelCount} 通道` : ""}`;
}

function transportSummaryNote() {
  if (!S.loaded.metrics) return "正在读取传输指标…";
  if (S.errors.metrics) return `传输指标读取失败：${S.errors.metrics}`;
  const transport = transportMetrics();
  if (!transport) return "暂未获取到传输指标，请点击右上角刷新重试。";
  const v2 = transport.v2 === true;
  const p2p = p2pMetrics()?.enabled === true;
  if (p2p) {
    const config = p2pConfig();
    const parts = [];
    if (config) {
      parts.push(`STUN ${numericMetric(config.stunServerCount)} 个`);
      parts.push(`TURN ${numericMetric(config.turnServerCount)} 个${config.turnConfigured === true ? "（凭据已配置）" : "（未配置凭据）"}`);
    }
    return `Transport v2 与 P2P 已启用${parts.length ? ` · ${parts.join(" · ")}` : ""}${v2 ? "" : "；当前为混合状态，打开开关会同时开启 v2 与 P2P"}。`;
  }
  return v2
    ? "Transport v2 已开启，P2P 未启用；打开开关可同时启用两者。"
    : "当前未开启：打开右上角开关即可同时启用 Transport v2 与 P2P 信令，保存后立即生效（无需重启 Gateway）。Host 端默认自动协商 P2P，失败回退 Relay。";
}

/* ---------------- Render shell ---------------- */

function render() {
  if (!S.me) return;
  const active = document.activeElement;
  const focusKey = active && typeof active.getAttribute === "function" ? active.getAttribute("data-focus-key") || "" : "";
  const selectionStart =
    active && typeof active.selectionStart === "number" ? active.selectionStart : null;
  const selectionEnd = active && typeof active.selectionEnd === "number" ? active.selectionEnd : null;
  const oldScroll = root.querySelector(".console-scroll");
  const oldScrollTop = oldScroll ? oldScroll.scrollTop : 0;
  const oldMessages = root.querySelector(".message-scroll");
  const oldMsgTop = oldMessages ? oldMessages.scrollTop : 0;
  const oldMsgHeight = oldMessages ? oldMessages.scrollHeight : 0;
  const routeKey = `${S.page}:${S.dmConvId}`;
  const pageChanged = routeKey !== lastRouteKey;
  const shouldBottom = S.scrollToBottom;
  S.scrollToBottom = false;
  const adjust = S.scrollAdjust;
  S.scrollAdjust = null;
  const restoreFocusKey = focusAfterRender || focusKey;
  focusAfterRender = "";

  const pageLabel = PAGE_META[S.page]?.label || "概览";
  const unreadTotal = S.conversations.reduce((sum, conv) => sum + (conv.unread || 0), 0);

  root.innerHTML = `<div class="console-shell ${S.mobileNavOpen ? "is-nav-open" : ""}">
    <aside class="console-sidebar" aria-label="主导航">
      <div class="sidebar-brand">
        ${brandMark(30)}
        <div class="brand-word">
          <span class="brand-name">HL Gateway</span>
          <span class="brand-kicker">Control Console</span>
        </div>
      </div>
      <nav class="sidebar-nav">
        <div class="nav-section">
          <div class="nav-label">工作台</div>
          ${navItem("overview", "overview", "概览")}
          ${navItem("users", "users", "用户管理")}
          ${navItem("hosts", "monitor", "电脑与 Bot", hostBadge())}
          ${navItem("friends", "message", "好友", S.incoming.length ? `<span class="nav-badge is-alert">${S.incoming.length}</span>` : "")}
          ${navItem("dm", "messages", "私聊", unreadTotal > 0 ? `<span class="nav-badge">${unreadTotal > 99 ? "99+" : unreadTotal}</span>` : "")}
        </div>
        <div class="nav-section">
          <div class="nav-label">账号与系统</div>
          ${navItem("privacy", "shield", "隐私与账号")}
          ${navItem("ops", "activity", "运维")}
        </div>
      </nav>
      <div class="sidebar-footer">
        <button type="button" class="sidebar-theme" data-action="theme" data-theme-toggle title="切换外观">
          <span data-theme-icon></span>
          <span data-theme-label>跟随系统</span>
          <span class="theme-hint">切换</span>
        </button>
        <div class="sidebar-account">
          <span class="avatar">${esc(initials(S.me.name))}</span>
          <div class="account-copy">
            <span class="account-name">${esc(S.me.name)}</span>
            <span class="account-role">${esc(roleLabel(S.me.role))} · 管理后台</span>
          </div>
          <button type="button" class="btn btn-ghost btn-icon btn-sm" data-action="logout" title="退出登录" aria-label="退出登录">${icon("logout", 15)}</button>
        </div>
      </div>
    </aside>
    <div class="nav-scrim" data-action="nav-close"></div>
    <div class="console-main">
      <header class="console-topbar">
        <button type="button" class="btn btn-ghost btn-icon topbar-menu" data-action="nav-toggle" aria-label="打开导航">${icon("menu", 18)}</button>
        <div class="topbar-crumb">
          <span>Gateway</span>${icon("chevronRight", 12)}<b>${esc(pageLabel)}</b>
        </div>
        <div class="topbar-right">
          <span class="topbar-status"><span class="status-dot is-online"></span>Gateway 在线${S.health?.version ? ` · v${esc(S.health.version)}` : ""}</span>
          <button type="button" class="btn btn-ghost btn-icon btn-sm" data-action="refresh" title="刷新当前页面" aria-label="刷新">${icon("refresh", 15)}</button>
        </div>
      </header>
      <div class="console-scroll">
        <div class="page">${pageHtml()}</div>
      </div>
    </div>
  </div>`;
  syncThemeUi();

  const newScroll = root.querySelector(".console-scroll");
  if (newScroll) newScroll.scrollTop = pageChanged ? 0 : oldScrollTop;
  const newMessages = root.querySelector(".message-scroll");
  if (newMessages) {
    if (shouldBottom) newMessages.scrollTop = newMessages.scrollHeight;
    else if (adjust) newMessages.scrollTop = newMessages.scrollHeight - adjust.height + adjust.top;
    else if (!pageChanged) newMessages.scrollTop = oldMsgTop;
    else newMessages.scrollTop = newMessages.scrollHeight;
  }
  if (restoreFocusKey) {
    const safe = restoreFocusKey.replace(/["\\]/g, "\\$&");
    const next = root.querySelector(`[data-focus-key="${safe}"]`);
    if (next) {
      try {
        next.focus({ preventScroll: true });
        if (selectionStart !== null && typeof next.setSelectionRange === "function") {
          next.setSelectionRange(selectionStart, selectionEnd ?? selectionStart);
        }
      } catch {
        // ignore
      }
    }
  }
  lastRouteKey = routeKey;
}

function navItem(page, iconName, label, badge = "") {
  const active = S.page === page;
  return `<button type="button" class="nav-item ${active ? "is-active" : ""}" data-action="navigate" data-page="${page}" ${active ? 'aria-current="page"' : ""}>
    <span class="nav-icon">${icon(iconName, 16)}</span>
    <span>${esc(label)}</span>
    ${badge || ""}
  </button>`;
}

function hostBadge() {
  const hosts = mergeHosts(S.adminHosts, S.myHosts);
  if (hosts.length === 0) return "";
  const online = hosts.filter((host) => host.status === "online").length;
  return `<span class="nav-badge">${online}/${hosts.length}</span>`;
}

function pageHeader(iconName, title, subtitle, actions = "") {
  return `<div class="page-header">
    <div class="page-heading">
      <span class="page-icon">${icon(iconName, 19)}</span>
      <div>
        <h1>${esc(title)}</h1>
        <p class="page-sub">${esc(subtitle)}</p>
      </div>
    </div>
    ${actions ? `<div class="page-actions">${actions}</div>` : ""}
  </div>`;
}

function pageHtml() {
  const body = (() => {
    if (S.page === "users") return renderUsersPage();
    if (S.page === "hosts") return renderHostsPage();
    if (S.page === "friends") return renderFriendsPage();
    if (S.page === "dm") return renderDmPage();
    if (S.page === "privacy") return renderPrivacyPage();
    if (S.page === "ops") return renderOpsPage();
    return renderOverviewPage();
  })();
  return pageErrorBanner() + body;
}

/* ---------------- Overview ---------------- */

function renderTransportOverviewCard() {
  const transport = transportMetrics();
  const p2p = p2pMetrics();
  const signaling = p2pSignaling();
  const relay = relayMetrics();
  const v2 = transport?.v2 === true;
  const p2pEnabled = p2p?.enabled === true;
  const activeSessions = signaling ? numericMetric(signaling.active) : null;
  const relayClients = relay ? numericMetric(relay.clientConnections) : null;
  const relayHosts = relay ? numericMetric(relay.connectedHosts) : null;
  const badge =
    S.loaded.metrics && transport
      ? transportModeBadge()
      : `<span class="badge">${S.errors.metrics ? "读取失败" : "加载中"}</span>`;
  return `<section class="card transport-card" data-transport-card="overview">
    <div class="card-header has-border">
      <div>
        <h2 class="card-title">${icon("wifi", 15)}传输与连接</h2>
        <p class="card-subtitle">Transport v2、P2P 直连与 Relay 中继的实时状态 · 数据来自 /api/admin/metrics</p>
      </div>
      <div class="card-actions">
        ${renderTransportSwitch()}
        ${badge}
        <button type="button" class="btn btn-secondary btn-sm" data-action="navigate" data-page="ops">查看运维${icon("chevronRight", 13)}</button>
      </div>
    </div>
    <div class="card-body">
      <div class="ops-mini-grid transport-mini-grid">
        <div class="ops-mini"><span>Transport v2</span><b class="${v2 ? "is-success" : ""}">${v2 ? "已开启" : "未开启"}</b></div>
        <div class="ops-mini"><span>P2P 直连</span><b class="${p2pEnabled ? "is-success" : ""}">${p2pEnabled ? "已启用" : "未启用"}</b></div>
        <div class="ops-mini"><span>活跃 P2P 会话</span><b>${activeSessions === null ? "—" : formatNumber(activeSessions)}</b></div>
        <div class="ops-mini"><span>Relay v2 中继</span><b>${relay ? `${formatNumber(relayClients)} 客户端 · ${formatNumber(relayHosts)} Host` : "—"}</b></div>
      </div>
      <div class="inline-note transport-note">
        ${icon("info", 14)}
        <span>${esc(transportSummaryNote())}</span>
      </div>
    </div>
  </section>`;
}

function renderOverviewPage() {
  const hosts = mergeHosts(S.adminHosts, S.myHosts);
  const totalHosts = hosts.length;
  const onlineHosts = hosts.filter((host) => host.status === "online").length;
  const unreadTotal = S.conversations.reduce((sum, conv) => sum + (conv.unread || 0), 0);
  const owners = S.users.filter((user) => user.role === "owner").length;
  const admins = S.users.filter((user) => user.role === "admin").length;
  const traffic = S.traffic;
  const totalBytes = traffic?.totalBytes ?? 0;
  const limit = traffic?.dailyLimitBytes ?? 0;
  const percent = limit > 0 ? Math.min(100, (totalBytes / limit) * 100) : 0;
  const trafficHint = limit > 0 ? `每日上限 ${formatBytes(limit)} · ${percent.toFixed(1)}%` : "未设置每日上限";
  const recentHosts = [...hosts].sort((a, b) => {
    if ((a.status === "online") !== (b.status === "online")) return a.status === "online" ? -1 : 1;
    return (b.lastSeenAt || 0) - (a.lastSeenAt || 0);
  }).slice(0, 5);
  const recentConversations = [...S.conversations].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).slice(0, 4);
  const recentBackups = S.backups.slice(0, 3);

  return `${pageHeader(
    "overview",
    "概览",
    `Gateway 控制台 · 账号、好友、私聊、电脑与中转流量总览${S.health?.version ? ` · HL Gateway v${S.health.version}` : ""}`,
    "",
  )}
  <div class="stat-grid">
    ${statCard("注册用户", formatNumber(S.users.length), `${owners} 位所有者 · ${admins} 位管理员`, "users")}
    ${statCard("在线电脑", `${onlineHosts}/${totalHosts}`, totalHosts ? `已注册 ${totalHosts} 台 Host` : "还没有注册电脑", "monitor")}
    ${statCard("今日中转流量", formatBytes(totalBytes), trafficHint, "activity", Boolean(traffic?.exceeded))}
    ${statCard("私聊未读", formatNumber(unreadTotal), `好友 ${S.friends.length} 人 · 待处理请求 ${S.incoming.length} 个`, "messages")}
  </div>

  ${renderTransportOverviewCard()}

  <div class="grid-2">
    <div class="stack-4">
      <section class="card list-card">
        <div class="card-header">
          <div>
            <h2 class="card-title">${icon("monitor", 15)}电脑在线状态</h2>
            <p class="card-subtitle">${onlineHosts} 台在线 / 共 ${totalHosts} 台 · 隧道在线与最近心跳</p>
          </div>
          <button type="button" class="btn btn-secondary btn-sm" data-action="navigate" data-page="hosts">全部电脑${icon("chevronRight", 13)}</button>
        </div>
        ${
          recentHosts.length
            ? recentHosts.map((host) => `<div class="list-row">
                <span class="avatar avatar-sm">${icon("monitor", 14)}</span>
                <div class="list-row-main">
                  <div class="list-row-title">
                    <span class="list-row-name">${esc(host.name)}</span>
                    ${host.status === "online" ? `<span class="badge badge-success"><span class="status-dot is-online"></span>在线</span>` : `<span class="badge">离线</span>`}
                    ${host.isHome ? `<span class="badge badge-accent">主电脑</span>` : ""}
                    ${hostRoleBadge(host.role)}
                  </div>
                  <div class="list-row-meta">
                    <span>${esc(platformLabel(host.platform))}</span><span class="sep">·</span>
                    <span>${esc(userName(host.ownerUserId))}</span><span class="sep">·</span>
                    <span>${(host.bots || []).length} 个 Bot</span><span class="sep">·</span>
                    <span>${host.status === "online" ? "隧道在线" : `最后在线 ${relativeTime(host.lastSeenAt)}`}</span>
                  </div>
                </div>
                ${host.role === "owner" || host.role === "admin" ? `<div class="list-row-actions"><button type="button" class="btn btn-secondary btn-sm" data-action="manage-host" data-id="${esc(host.id)}">管理</button></div>` : ""}
              </div>`).join("")
            : emptyBlock("monitor", "还没有注册电脑", "在桌面端或「电脑与 Bot」中注册一台 Host 后，它会出现在这里。", `<button type="button" class="btn btn-secondary btn-sm" data-action="register-host">注册主机</button>`)
        }
      </section>

      <section class="card list-card">
        <div class="card-header">
          <div>
            <h2 class="card-title">${icon("messages", 15)}最近私聊</h2>
            <p class="card-subtitle">最近有消息的会话与未读状态</p>
          </div>
          <button type="button" class="btn btn-secondary btn-sm" data-action="navigate" data-page="dm">打开私聊${icon("chevronRight", 13)}</button>
        </div>
        ${
          recentConversations.length
            ? recentConversations.map((conv) => {
                const title = convTitle(conv);
                return `<div class="list-row is-clickable" data-action="open-conv" data-id="${esc(conv.id)}">
                  <span class="avatar avatar-sm">${esc(initials(title))}</span>
                  <div class="list-row-main">
                    <div class="list-row-title"><span class="list-row-name">${esc(title)}</span>${conv.unread ? `<span class="badge badge-accent">${conv.unread} 未读</span>` : ""}</div>
                    <div class="list-row-meta"><span class="truncate">${esc(convPreview(conv))}</span></div>
                  </div>
                  <span class="dim small">${formatShortTime(conv.lastMessage?.createdAt || conv.updatedAt)}</span>
                </div>`;
              }).join("")
            : emptyBlock("messages", "还没有私聊", "添加好友后，从好友列表点「发消息」创建会话。")
        }
      </section>
    </div>

    <div class="stack-4">
      <section class="card">
        <div class="card-header"><div><h2 class="card-title">${icon("user", 15)}当前账号</h2></div></div>
        <div class="card-body">
          <div class="row">
            <span class="avatar avatar-lg">${esc(initials(S.me.name))}</span>
            <div class="grow">
              <div class="list-row-title"><span class="list-row-name">${esc(S.me.name)}</span><span class="badge badge-${roleTone(S.me.role)}">${esc(roleLabel(S.me.role))}</span></div>
              <div class="list-row-meta"><button type="button" class="copy-chip" data-action="copy" data-copy="${esc(S.me.id)}" title="复制账号 ID">${esc(S.me.id)} ${icon("copy", 11)}</button></div>
            </div>
          </div>
          <div class="inline-note" style="margin-top:12px">${icon("info", 14)}<span>Gateway 只保存账号、社交关系与路由；Bot 与工作区始终留在你的电脑上。</span></div>
          <div class="row" style="margin-top:12px">
            <button type="button" class="btn btn-secondary btn-sm" data-action="navigate" data-page="privacy">${icon("shield", 14)}隐私与账号</button>
            <button type="button" class="btn btn-ghost btn-sm" data-action="change-password">${icon("key", 14)}修改密码</button>
          </div>
        </div>
      </section>

      <section class="card list-card">
        <div class="card-header">
          <div>
            <h2 class="card-title">${icon("database", 15)}最近备份</h2>
            <p class="card-subtitle">Gateway 数据目录快照</p>
          </div>
          <button type="button" class="btn btn-secondary btn-sm" data-action="navigate" data-page="ops">运维${icon("chevronRight", 13)}</button>
        </div>
        ${
          recentBackups.length
            ? recentBackups.map((backup) => `<div class="list-row">
                <span class="backup-icon">${icon("database", 15)}</span>
                <div class="list-row-main">
                  <div class="list-row-title"><span class="list-row-name">${esc(backupReasonLabel(backup.reason))}备份</span><span class="badge">${(backup.files || []).length} 个文件</span></div>
                  <div class="list-row-meta">${esc(formatDateTime(backup.createdAt))}</div>
                </div>
              </div>`).join("")
            : `<div class="card-body"><div class="empty"><span class="empty-icon">${icon("database", 18)}</span><div class="empty-title">还没有备份记录</div><p class="empty-desc">自动备份按计划生成，也可以手动立即创建。</p></div></div>`
        }
      </section>

      <section class="card">
        <div class="card-header"><div><h2 class="card-title">${icon("sparkles", 15)}快捷操作</h2></div></div>
        <div class="card-body">
          <div class="quick-grid">
            <button type="button" class="quick-btn" data-action="create-user"><span>${icon("userPlus", 16)}</span><div><b>创建用户</b><small>新建 Gateway 账号</small></div></button>
            <button type="button" class="quick-btn" data-action="register-host"><span>${icon("monitor", 16)}</span><div><b>注册主机</b><small>生成 Host 凭证</small></div></button>
            <button type="button" class="quick-btn" data-action="create-backup"><span>${icon("database", 16)}</span><div><b>立即备份</b><small>创建数据快照</small></div></button>
            <button type="button" class="quick-btn" data-action="accept-invite"><span>${icon("link", 16)}</span><div><b>接受邀请</b><small>加入共享电脑</small></div></button>
          </div>
        </div>
      </section>
    </div>
  </div>`;
}

function statCard(label, value, hint, iconName, alert = false, small = false) {
  return `<div class="stat-card ${alert ? "is-alert" : ""}">
    <div class="stat-label"><span>${esc(label)}</span></div>
    <div class="stat-icon">${icon(iconName, 17)}</div>
    <div class="stat-value ${small ? "is-small" : ""}" title="${esc(value)}">${esc(value)}</div>
    <div class="stat-hint" title="${esc(hint)}">${esc(hint)}</div>
  </div>`;
}

function emptyBlock(iconName, title, desc, action = "") {
  return `<div class="empty">
    <span class="empty-icon">${icon(iconName, 18)}</span>
    <div class="empty-title">${esc(title)}</div>
    ${desc ? `<p class="empty-desc">${esc(desc)}</p>` : ""}
    ${action ? `<div class="empty-action">${action}</div>` : ""}
  </div>`;
}

function backupReasonLabel(reason) {
  return ({ manual: "手动", scheduled: "定时", startup: "启动" })[reason] || "未知";
}

/* ---------------- Users ---------------- */

function renderUsersPage() {
  const q = S.userFilter.trim().toLowerCase();
  const filtered = S.users.filter((user) => {
    if (!q) return true;
    return (
      user.name.toLowerCase().includes(q) ||
      user.id.toLowerCase().includes(q) ||
      roleLabel(user.role).toLowerCase().includes(q) ||
      String(user.role).toLowerCase().includes(q)
    );
  });
  const rows = filtered
    .map((user) => {
      const isSelf = user.id === S.me.id;
      const isOwner = user.role === "owner";
      return `<div class="list-row">
        <span class="avatar">${esc(initials(user.name))}</span>
        <div class="list-row-main">
          <div class="list-row-title">
            <span class="list-row-name">${esc(user.name)}</span>
            <span class="badge badge-${roleTone(user.role)}">${esc(roleLabel(user.role))}</span>
            ${isSelf ? `<span class="badge badge-accent">当前账号</span>` : ""}
          </div>
          <div class="list-row-meta">
            <button type="button" class="copy-chip" data-action="copy" data-copy="${esc(user.id)}" title="复制用户 ID">${esc(user.id)} ${icon("copy", 11)}</button>
          </div>
        </div>
        <div class="list-row-actions">
          <select class="select select-sm role-select" data-change="user-role" data-user-id="${esc(user.id)}" ${isSelf ? "disabled" : ""} title="${isSelf ? "不能在这里修改自己的角色" : "修改全局角色"}" aria-label="修改 ${esc(user.name)} 的角色">
            ${["owner", "admin", "member", "viewer"].map((role) => `<option value="${role}" ${user.role === role ? "selected" : ""}>${roleLabel(role)}</option>`).join("")}
          </select>
          <button type="button" class="btn btn-secondary btn-sm" data-action="reset-password" data-id="${esc(user.id)}" data-name="${esc(user.name)}">${icon("key", 13)}重置密码</button>
          <button type="button" class="btn btn-danger-soft btn-sm" data-action="delete-user" data-id="${esc(user.id)}" data-name="${esc(user.name)}" ${isSelf || isOwner ? "disabled" : ""} title="${isOwner ? "owner 账号不可删除" : isSelf ? "不能删除当前登录账号" : "删除用户"}">${icon("trash", 13)}删除</button>
        </div>
      </div>`;
    })
    .join("");
  return `${pageHeader(
    "users",
    "用户管理",
    "创建 Gateway 账号、调整全局角色、重置密码并吊销旧会话与 Host 凭证。",
    `<button type="button" class="btn btn-primary" data-action="create-user">${icon("userPlus", 14)}创建用户</button>`,
  )}
  <div class="card list-card">
    <div class="card-body">
      <div class="toolbar">
        <label class="search-box">
          ${icon("search", 14)}
          <input class="input" data-filter="users" data-focus-key="user-filter" value="${esc(S.userFilter)}" placeholder="搜索用户名、角色或 ID…" autocomplete="off" />
        </label>
        <span class="result-count">${q ? `找到 ${filtered.length} / ${S.users.length} 个用户` : `共 ${S.users.length} 个用户`}</span>
      </div>
    </div>
    ${
      !S.loaded.users
        ? `<div class="list-row"><div class="list-row-main skeleton"></div></div>`
        : filtered.length
          ? rows
          : `<div class="card-body">${emptyBlock("users", q ? "没有匹配的用户" : "还没有用户", q ? "换一个关键词再搜索。" : "点击「创建用户」添加一个 Gateway 账号。", `<button type="button" class="btn btn-primary btn-sm" data-action="create-user">创建用户</button>`)}</div>`
    }
  </div>`;
}

/* ---------------- Hosts ---------------- */

function renderHostsPage() {
  const hosts = mergeHosts(S.adminHosts, S.myHosts);
  const q = S.hostFilter.trim().toLowerCase();
  const filtered = hosts.filter((host) => {
    if (!q) return true;
    const haystack = [
      host.id,
      host.name,
      host.ownerUserId,
      userName(host.ownerUserId),
      host.platform,
      ...(host.bots || []).map((bot) => `${bot.name} ${bot.id}`),
      ...(host.members || []).map((member) => member.name),
    ]
      .join(" ")
      .toLowerCase();
    return haystack.includes(q);
  });
  const sorted = [...filtered].sort((a, b) => {
    if ((a.status === "online") !== (b.status === "online")) return a.status === "online" ? -1 : 1;
    if (a.isHome !== b.isHome) return a.isHome ? -1 : 1;
    return (b.createdAt || 0) - (a.createdAt || 0);
  });
  const online = hosts.filter((host) => host.status === "online").length;
  return `${pageHeader(
    "monitor",
    "电脑与 Bot",
    `查看所有已注册电脑、主电脑归属与 Bot 上报；自己拥有或担任管理员的电脑可在这里管理成员、邀请与凭证。共 ${hosts.length} 台，${online} 台在线。`,
    `<button type="button" class="btn btn-secondary" data-action="accept-invite">${icon("link", 14)}接受邀请</button>
     <button type="button" class="btn btn-primary" data-action="register-host">${icon("plus", 14)}注册主机</button>`,
  )}
  <div class="toolbar">
    <label class="search-box">
      ${icon("search", 14)}
      <input class="input" data-filter="hosts" data-focus-key="host-filter" value="${esc(S.hostFilter)}" placeholder="搜索主机、所有者、成员或 Bot…" autocomplete="off" />
    </label>
    <span class="result-count">${q ? `找到 ${filtered.length} / ${hosts.length} 台` : `共 ${hosts.length} 台电脑`}</span>
  </div>
  ${
    !S.loaded.hosts
      ? `<div class="card"><div class="card-body page-loading"><span class="skeleton"></span><span class="skeleton"></span><span class="skeleton"></span></div></div>`
      : sorted.length
        ? `<div class="host-grid">${sorted.map(renderHostCard).join("")}</div>`
        : emptyBlock(
            q ? "没有匹配的电脑" : "还没有注册电脑",
            q ? "换一个关键词再搜索。" : "在桌面端登录同一个 Gateway 账号会自动绑定；也可以手动注册一台 Host。",
            `<button type="button" class="btn btn-primary btn-sm" data-action="register-host">${icon("plus", 13)}注册主机</button>`,
          )
  }`;
}

function renderHostCard(host) {
  const canManage = host.role === "owner" || host.role === "admin";
  const online = host.status === "online";
  const bots = Array.isArray(host.bots) ? host.bots : [];
  const members = Array.isArray(host.members) ? host.members : [];
  const ownerName = userName(host.ownerUserId);
  const desktopName = userName(host.desktopControlUserId);
  const relayHost = relayHostStats(host.id);
  return `<article class="host-card">
    <div class="host-card-head">
      <span class="host-card-icon">${icon("monitor", 18)}</span>
      <div class="grow">
        <div class="host-card-title">
          <span class="host-card-name" title="${esc(host.name)}">${esc(host.name)}</span>
          ${host.isHome ? `<span class="badge badge-accent">主电脑</span>` : ""}
          ${online ? `<span class="badge badge-success"><span class="status-dot is-online"></span>在线</span>` : `<span class="badge">离线</span>`}
          ${hostRoleBadge(host.role)}
          ${hostP2PBadge(host)}
        </div>
        <div class="host-card-meta">
          <span>${esc(platformLabel(host.platform))}</span>
          ${host.version ? `<span>· v${esc(host.version)}</span>` : ""}
          <span>· ${online ? "隧道在线" : `最后在线 ${relativeTime(host.lastSeenAt)}`}</span>
          ${relayHost ? `<span>· Relay v2${online ? " 已连接" : ""}</span>` : ""}
        </div>
      </div>
    </div>
    <div class="host-card-body">
      <div class="host-fact"><span>Host ID</span><div><button type="button" class="copy-chip" data-action="copy" data-copy="${esc(host.id)}" title="复制 Host ID">${esc(host.id)} ${icon("copy", 11)}</button></div></div>
      <div class="host-fact"><span>所有者</span><div title="${esc(host.ownerUserId)}">${esc(ownerName)}</div></div>
      <div class="host-fact"><span>桌面控制</span><div title="${esc(host.desktopControlUserId)}">${esc(desktopName)}</div></div>
      <div class="host-fact"><span>传输能力</span><div title="${esc(hostTransportLabel(host))}">${esc(hostTransportLabel(host))}</div></div>
      ${relayHost ? `<div class="host-fact"><span>Relay v2 通道</span><div>${formatNumber(relayHost.activeChannels)} 活跃 · ${formatNumber(relayHost.pendingChannels)} 等待</div></div>` : ""}
      ${host.endpoint ? `<div class="host-fact"><span>访问地址</span><div title="${esc(host.endpoint)}">${esc(host.endpoint)}</div></div>` : ""}
      <div>
        <div class="host-bots-label"><span>Bot</span><span>${bots.length} 个</span></div>
        ${
          bots.length
            ? `<div class="bot-chips">${bots.slice(0, 8).map((bot) => `<span class="bot-chip" title="${esc(bot.id)}"><span class="bot-chip-avatar">${esc(initials(bot.name))}</span><span class="bot-chip-name">${esc(bot.name)}</span>${bot.primary ? `<span class="badge badge-accent">主</span>` : bot.phase ? `<span class="bot-chip-phase">${esc(bot.phase)}</span>` : ""}</span>`).join("")}${bots.length > 8 ? `<span class="bot-chip"><span class="bot-chip-phase">+${bots.length - 8}</span></span>` : ""}</div>`
            : `<div class="dim small">这台电脑还没有上报 Bot</div>`
        }
      </div>
      <div>
        <div class="host-bots-label"><span>成员</span><span>${members.length} 人</span></div>
        ${
          members.length
            ? `<div class="member-chips">${members.slice(0, 6).map((member) => `<span class="member-chip"><b>${esc(member.name || member.userId)}</b>${esc(roleLabel(member.role))}</span>`).join("")}${members.length > 6 ? `<span class="member-chip">+${members.length - 6}</span>` : ""}</div>`
            : `<div class="dim small">仅所有者</div>`
        }
      </div>
    </div>
    <div class="host-card-foot">
      <span class="dim small">${online ? "可经 2026 入口访问" : "需要电脑登录才能连接"}</span>
      <div class="row">
        ${
          online
            ? `<a class="btn btn-primary btn-sm" href="/api/admin/hosts/${encodeURIComponent(host.id)}/enter" data-action="enter-host" target="_blank" rel="noopener" title="以 admin 权限直接进入这台电脑的 Bot 界面">${icon("arrowRight", 13)}进入</a>`
            : `<button type="button" class="btn btn-secondary btn-sm" disabled title="电脑离线，无法进入">${icon("arrowRight", 13)}进入</button>`
        }
        ${
          canManage
            ? `<button type="button" class="btn btn-secondary btn-sm" data-action="manage-host" data-id="${esc(host.id)}">${icon("edit", 13)}管理主机</button>`
            : `<span class="dim small">由所有者 ${esc(ownerName)} 管理</span>`
        }
      </div>
    </div>
  </article>`;
}

/* ---------------- Friends ---------------- */

function renderFriendsPage() {
  const tabs = FRIEND_TABS.map(([key, label]) => {
    let count = "";
    if (key === "list") count = `<span class="count">${S.friends.length}</span>`;
    else if (key === "requests") count = S.incoming.length ? `<span class="badge badge-danger">${S.incoming.length}</span>` : "";
    else if (key === "blocks") count = S.blocks.length ? `<span class="count">${S.blocks.length}</span>` : "";
    else if (key === "groups") count = S.groups.length ? `<span class="count">${S.groups.length}</span>` : "";
    return `<button type="button" class="segmented-btn ${S.friendsTab === key ? "is-active" : ""}" data-action="friends-tab" data-tab="${key}">${label}${count}</button>`;
  }).join("");
  let content = "";
  if (S.friendsTab === "add") content = renderFriendAdd();
  else if (S.friendsTab === "qr") content = renderFriendQr();
  else if (S.friendsTab === "requests") content = renderFriendRequests();
  else if (S.friendsTab === "blocks") content = renderFriendBlocks();
  else if (S.friendsTab === "groups") content = renderFriendGroups();
  else content = renderFriendList();
  return `${pageHeader(
    "message",
    "好友",
    "管理好友、分组、备注、请求与黑名单；精确用户名搜索受对方隐私设置约束。",
    `<button type="button" class="btn btn-primary" data-action="friends-tab" data-tab="add">${icon("userPlus", 14)}添加好友</button>`,
  )}
  <div class="segmented friends-tabs">${tabs}</div>
  ${content}`;
}

function renderFriendQr() {
  const inv = S.friendInvite;
  const active = inv && inv.expiresAt > Date.now();
  const inviteView = S.friendQrLoading
    ? `<div class="card-body qr-loading"><span class="spinner"></span><span>正在生成二维码…</span></div>`
    : active
      ? `<div class="card-body qr-card-body">
          <div class="qr-image-wrap">${renderQrSvg(buildFriendInvitePayload(inv.token), "我的好友二维码")}</div>
          <div class="qr-me">@${esc(S.me.name)}</div>
          <p class="qr-hint">让好友在「好友 → 二维码 → 扫一扫」里扫描这张二维码，扫码后直接成为好友。</p>
          <div class="qr-meta">有效期至 ${esc(formatDateTime(inv.expiresAt))} · 最多 ${inv.maxUses} 人扫码</div>
          <div class="qr-actions">
            <button type="button" class="btn btn-secondary btn-sm" data-action="qr-refresh">${icon("rotate", 14)}刷新二维码</button>
            <button type="button" class="btn btn-secondary btn-sm" data-action="copy" data-copy="${esc(inv.token)}">${icon("copy", 14)}复制口令</button>
          </div>
        </div>`
      : `<div class="card-body qr-empty">
          <span class="empty-icon">${icon("qr", 20)}</span>
          <div class="empty-title">${inv ? "二维码已过期" : "还没有生成二维码"}</div>
          <p class="empty-desc">${inv ? "旧二维码已失效，刷新后会生成一张新的邀请二维码。" : "生成后会展示你的专属好友二维码；刷新二维码会让旧码立即失效。"}</p>
          <div class="empty-action"><button type="button" class="btn btn-primary btn-sm" data-action="qr-refresh">${icon("qr", 14)}生成二维码</button></div>
        </div>`;

  return `${S.qrError ? `<div class="inline-note is-danger" style="margin-bottom:12px">${icon("alert", 14)}<span>${esc(S.qrError)}</span></div>` : ""}
  <div class="qr-grid">
    <section class="card qr-card">
      <div class="card-header">
        <div>
          <h2 class="card-title">${icon("qr", 15)}我的二维码</h2>
          <p class="card-subtitle">好友扫码即可直接添加你；仅用于好友关系，不含账号密码。</p>
        </div>
      </div>
      ${inviteView}
    </section>
    <section class="card qr-card">
      <div class="card-header">
        <div>
          <h2 class="card-title">${icon("image", 15)}扫一扫</h2>
          <p class="card-subtitle">用摄像头扫描对方二维码，或上传二维码图片 / 粘贴邀请口令。</p>
        </div>
      </div>
      <div class="card-body qr-scan-body">
        <div class="qr-video-wrap" id="qr-video-wrap">
          <video id="qr-video" class="qr-video" muted playsinline hidden></video>
          <div class="qr-video-placeholder" id="qr-video-placeholder">${icon("qr", 28)}<span>点击下方按钮开启摄像头扫码</span></div>
        </div>
        <div class="qr-actions">
          <button type="button" class="btn btn-primary btn-sm" data-action="qr-scan-start">${icon("qr", 14)}开启摄像头扫码</button>
          <button type="button" class="btn btn-secondary btn-sm" data-action="qr-scan-stop" hidden>停止扫码</button>
          <label class="btn btn-secondary btn-sm qr-upload-btn">${icon("image", 14)}上传二维码图片<input type="file" id="qr-upload-input" accept="image/*" hidden /></label>
        </div>
        <div class="qr-scan-status" id="qr-scan-status">也可以让对方保存二维码图片后上传识别；摄像头需要 HTTPS 与授权。</div>
        <form id="qr-manual-form" class="qr-manual-form" novalidate>
          <label class="field">
            <span class="field-label">邀请口令 / 二维码内容</span>
            <input class="input" name="code" placeholder="粘贴 hl-agents://friend-invite/… 或邀请口令" autocomplete="off" spellcheck="false" required />
          </label>
          <button type="submit" class="btn btn-secondary">${icon("link", 14)}用口令添加</button>
        </form>
      </div>
    </section>
  </div>`;
}

/* ---------------- Friend QR ---------------- */

function stopFriendScan() {
  const scanner = qrScanner;
  qrScanner = null;
  if (scanner) {
    if (scanner.timer) clearInterval(scanner.timer);
    if (scanner.stream) {
      for (const track of scanner.stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // ignore
        }
      }
    }
  }
  const video = document.getElementById("qr-video");
  if (video instanceof HTMLVideoElement) {
    try {
      video.pause();
      video.srcObject = null;
    } catch {
      // ignore
    }
    video.hidden = true;
  }
  const placeholder = document.getElementById("qr-video-placeholder");
  if (placeholder) placeholder.hidden = false;
  const wrap = document.getElementById("qr-video-wrap");
  if (wrap) wrap.classList.remove("is-scanning");
  const startBtn = root.querySelector('[data-action="qr-scan-start"]');
  const stopBtn = root.querySelector('[data-action="qr-scan-stop"]');
  if (startBtn instanceof HTMLButtonElement) {
    startBtn.hidden = false;
    startBtn.disabled = false;
  }
  if (stopBtn instanceof HTMLButtonElement) stopBtn.hidden = true;
}

function setQrScanStatus(text, isError = false) {
  const el = document.getElementById("qr-scan-status");
  if (!el) return;
  el.textContent = text;
  el.classList.toggle("is-error", isError);
}

function openFriendsTab(tab) {
  stopFriendScan();
  S.friendsTab = tab || "list";
  S.qrError = "";
  render();
  if (S.friendsTab === "qr") {
    const inv = S.friendInvite;
    if (!S.friendQrLoading && (!inv || inv.expiresAt <= Date.now())) void loadFriendQr();
  }
}

async function loadFriendQr() {
  stopFriendScan();
  S.friendQrLoading = true;
  S.qrError = "";
  if (S.page === "friends" && S.friendsTab === "qr") render();
  try {
    // 同一时间只保留一张有效二维码：先撤销自己之前未用完的邀请，再生成新码
    const existing = await api("/api/friend-invites").catch(() => ({ invites: [] }));
    for (const invite of existing?.invites || []) {
      if (invite.status !== "pending") continue;
      await api(`/api/friend-invites/${encodeURIComponent(invite.id)}`, { method: "DELETE" }).catch(() => undefined);
    }
    const created = await api("/api/friend-invites", { method: "POST", body: {} });
    S.friendInvite = created?.invite || null;
    if (!S.friendInvite?.token) throw new Error("生成二维码失败");
  } catch (error) {
    S.friendInvite = null;
    S.qrError = error instanceof Error ? error.message : String(error);
  } finally {
    S.friendQrLoading = false;
  }
  if (S.page === "friends" && S.friendsTab === "qr") render();
}

async function startFriendScan() {
  if (qrScanner) return;
  if (!navigator.mediaDevices?.getUserMedia) {
    setQrScanStatus("当前浏览器无法使用摄像头（需 HTTPS 或 localhost），请改用上传二维码图片或粘贴邀请口令。", true);
    return;
  }
  if (typeof jsQR !== "function") {
    setQrScanStatus("扫码组件未加载，请刷新页面后重试，或改用上传二维码图片。", true);
    return;
  }
  const startBtn = root.querySelector('[data-action="qr-scan-start"]');
  const stopBtn = root.querySelector('[data-action="qr-scan-stop"]');
  if (startBtn instanceof HTMLButtonElement) startBtn.disabled = true;
  setQrScanStatus("正在请求摄像头权限…");
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: "environment" } },
      audio: false,
    });
  } catch (error) {
    if (startBtn instanceof HTMLButtonElement) startBtn.disabled = false;
    const name = error && typeof error === "object" && "name" in error ? String(error.name) : "";
    const message =
      name === "NotAllowedError" || name === "SecurityError"
        ? "未获得摄像头权限。可在浏览器地址栏允许摄像头，或改用上传二维码图片 / 粘贴邀请口令。"
        : name === "NotFoundError" || name === "OverconstrainedError"
          ? "没有找到可用的摄像头，请改用上传二维码图片 / 粘贴邀请口令。"
          : "无法打开摄像头，请改用上传二维码图片 / 粘贴邀请口令。";
    setQrScanStatus(message, true);
    return;
  }
  const video = document.getElementById("qr-video");
  const placeholder = document.getElementById("qr-video-placeholder");
  const wrap = document.getElementById("qr-video-wrap");
  if (!(video instanceof HTMLVideoElement)) {
    for (const track of stream.getTracks()) track.stop();
    return;
  }
  video.srcObject = stream;
  video.hidden = false;
  if (placeholder) placeholder.hidden = true;
  if (wrap) wrap.classList.add("is-scanning");
  if (startBtn instanceof HTMLButtonElement) {
    startBtn.hidden = true;
    startBtn.disabled = false;
  }
  if (stopBtn instanceof HTMLButtonElement) stopBtn.hidden = false;
  try {
    await video.play();
  } catch {
    // 部分浏览器自动播放策略只允许静音视频；继续尝试解码帧
  }
  setQrScanStatus("将二维码放入取景框内，识别成功后会自动添加好友…");
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) {
    stopFriendScan();
    setQrScanStatus("当前浏览器无法处理摄像头画面，请改用上传二维码图片。", true);
    return;
  }
  const scan = {
    stream,
    timer: null,
  };
  qrScanner = scan;
  scan.timer = setInterval(() => {
    if (qrScanner !== scan || qrAccepting) return;
    if (video.readyState < 2 || !video.videoWidth || !video.videoHeight) return;
    const scale = Math.min(1, 720 / Math.max(video.videoWidth, video.videoHeight));
    const width = Math.max(1, Math.round(video.videoWidth * scale));
    const height = Math.max(1, Math.round(video.videoHeight * scale));
    canvas.width = width;
    canvas.height = height;
    try {
      ctx.drawImage(video, 0, 0, width, height);
      const image = ctx.getImageData(0, 0, width, height);
      const result = jsQR(image.data, width, height, { inversionAttempts: "attemptBoth" });
      if (result?.data) {
        stopFriendScan();
        void acceptFriendInviteByCode(result.data);
      }
    } catch {
      // 单帧读取失败忽略，下一轮继续
    }
  }, 180);
}

function decodeQrFromImage(image) {
  if (typeof jsQR !== "function") throw new Error("扫码组件未加载，请刷新页面后重试");
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) throw new Error("当前浏览器无法读取图片");
  const scale = Math.min(1, 1400 / Math.max(image.width, image.height));
  const width = Math.max(1, Math.round(image.width * scale));
  const height = Math.max(1, Math.round(image.height * scale));
  canvas.width = width;
  canvas.height = height;
  context.drawImage(image, 0, 0, width, height);
  const pixels = context.getImageData(0, 0, width, height);
  return jsQR(pixels.data, width, height, { inversionAttempts: "attemptBoth" })?.data || "";
}

async function handleQrUpload(file) {
  if (!file) return;
  if (!file.type.startsWith("image/")) {
    setQrScanStatus("请选择二维码图片文件。", true);
    return;
  }
  stopFriendScan();
  setQrScanStatus("正在识别图片中的二维码…");
  try {
    let data = "";
    if (typeof createImageBitmap === "function") {
      const bitmap = await createImageBitmap(file);
      try {
        data = decodeQrFromImage(bitmap);
      } finally {
        bitmap.close?.();
      }
    } else {
      const url = URL.createObjectURL(file);
      try {
        const image = await new Promise((resolve, reject) => {
          const img = new Image();
          img.onload = () => resolve(img);
          img.onerror = () => reject(new Error("图片读取失败"));
          img.src = url;
        });
        data = decodeQrFromImage(image);
      } finally {
        URL.revokeObjectURL(url);
      }
    }
    if (!data) {
      setQrScanStatus("未识别到二维码，请换一张更清晰、完整的二维码图片重试。", true);
      return;
    }
    await acceptFriendInviteByCode(data);
  } catch (error) {
    setQrScanStatus(error instanceof Error ? error.message : String(error), true);
  }
}

async function acceptFriendInviteByCode(raw) {
  if (qrAccepting) return false;
  const token = parseFriendInviteCode(raw);
  if (!token) {
    S.qrError = "这不是有效的好友邀请二维码或口令，请确认使用了对方「我的二维码」生成的内容。";
    if (S.page === "friends" && S.friendsTab === "qr") render();
    toast(S.qrError, "danger", "无法添加好友");
    return false;
  }
  qrAccepting = true;
  stopFriendScan();
  S.qrError = "";
  try {
    const res = await api(`/api/friend-invites/${encodeURIComponent(token)}/accept`, { method: "POST" });
    const friendName = res?.friend?.user?.name || "好友";
    await refreshSocial();
    S.friendsTab = "list";
    S.friendFilter = "";
    render();
    toast(`已通过二维码添加 ${friendName} 为好友`, "success");
    return true;
  } catch (error) {
    S.qrError = error instanceof Error ? error.message : String(error);
    if (S.page === "friends" && S.friendsTab === "qr") render();
    toast(S.qrError, "danger", "添加好友失败");
    return false;
  } finally {
    qrAccepting = false;
  }
}

function renderFriendList() {
  const q = S.friendFilter.trim().toLowerCase();
  const filtered = S.friends.filter((friend) => {
    if (!q) return true;
    const display = friend.remark || friend.user.name;
    return display.toLowerCase().includes(q) || friend.user.name.toLowerCase().includes(q) || (friend.remark || "").toLowerCase().includes(q);
  });
  const groups = new Map();
  for (const friend of filtered) {
    const group = friend.groupId ? S.groups.find((entry) => entry.id === friend.groupId)?.name || "未分组" : "未分组";
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push(friend);
  }
  const rows = [...groups.entries()]
    .map(([groupName, items]) => {
      return `<div class="friend-group-title">${icon("folder", 12)}<span>${esc(groupName)}</span><span class="count">${items.length}</span></div>
        ${items.map((friend) => renderFriendRow(friend)).join("")}`;
    })
    .join("");
  return `<div class="card list-card">
    <div class="card-body">
      <div class="toolbar">
        <label class="search-box">
          ${icon("search", 14)}
          <input class="input" data-filter="friends" data-focus-key="friend-filter" value="${esc(S.friendFilter)}" placeholder="搜索好友备注或用户名…" autocomplete="off" />
        </label>
        <span class="result-count">${q ? `找到 ${filtered.length} / ${S.friends.length} 位好友` : `共 ${S.friends.length} 位好友`}</span>
      </div>
    </div>
    ${
      filtered.length
        ? rows
        : `<div class="card-body">${emptyBlock("message", q ? "没有匹配的好友" : "还没有好友", q ? "换一个关键词再搜索。" : "通过「添加好友」按精确用户名查找，对方同意后即可私聊和共享电脑。", `<button type="button" class="btn btn-primary btn-sm" data-action="friends-tab" data-tab="add">${icon("userPlus", 13)}添加好友</button>`)}</div>`
    }
  </div>`;
}

function renderFriendRow(friend) {
  const display = friend.remark || friend.user.name;
  return `<div class="friend-row">
    <span class="avatar">${esc(initials(display))}</span>
    <div class="friend-info">
      <div class="friend-name-line">
        <span class="friend-name">${esc(display)}</span>
        ${friend.online ? `<span class="badge" style="display:inline-flex;align-items:center;gap:4px"><span style="width:6px;height:6px;border-radius:9999px;background:#10b981;display:inline-block"></span>在线</span>` : `<span class="badge" style="opacity:.65">离线</span>`}
        ${friend.remark ? `<span class="friend-handle">@${esc(friend.user.name)}</span>` : ""}
        ${friend.pinned ? `<span class="badge badge-accent">${icon("pin", 10)}置顶</span>` : ""}
        ${friend.user.role !== "member" ? `<span class="badge badge-${roleTone(friend.user.role)}">${esc(roleLabel(friend.user.role))}</span>` : ""}
      </div>
      <div class="friend-meta">
        ${friend.remark ? "" : `<span>@${esc(friend.user.name)}</span><span class="sep">·</span>`}
        <span>好友于 ${formatShortTime(friend.friendSince)}</span>
      </div>
    </div>
    <div class="friend-actions">
      <button type="button" class="btn btn-primary btn-sm" data-action="friend-dm" data-id="${esc(friend.user.id)}">${icon("message", 13)}发消息</button>
      <select class="select select-sm group-select" data-change="friend-group" data-id="${esc(friend.user.id)}" aria-label="好友分组" title="移动到分组">
        <option value="">未分组</option>
        ${S.groups.map((group) => `<option value="${esc(group.id)}" ${friend.groupId === group.id ? "selected" : ""}>${esc(group.name)}</option>`).join("")}
      </select>
      <button type="button" class="btn btn-ghost btn-icon btn-sm" data-action="friend-pin" data-id="${esc(friend.user.id)}" data-pinned="${friend.pinned ? "1" : "0"}" title="${friend.pinned ? "取消置顶" : "置顶好友"}" aria-label="${friend.pinned ? "取消置顶" : "置顶好友"}">${icon("pin", 14)}</button>
      <button type="button" class="btn btn-ghost btn-icon btn-sm" data-action="friend-remark" data-id="${esc(friend.user.id)}" data-value="${esc(friend.remark || "")}" title="设置备注" aria-label="设置备注">${icon("edit", 14)}</button>
      <button type="button" class="btn btn-ghost btn-icon btn-sm text-danger" data-action="friend-block" data-id="${esc(friend.user.id)}" data-name="${esc(display)}" title="拉黑" aria-label="拉黑 ${esc(display)}">${icon("ban", 14)}</button>
      <button type="button" class="btn btn-ghost btn-icon btn-sm text-danger" data-action="friend-remove" data-id="${esc(friend.user.id)}" data-name="${esc(display)}" title="删除好友" aria-label="删除好友 ${esc(display)}">${icon("trash", 14)}</button>
    </div>
  </div>`;
}

function renderFriendAdd() {
  const search = S.friendSearch;
  let result = "";
  if (search.error) {
    result = `<div class="inline-note is-danger" style="margin-top:12px">${icon("alert", 14)}<span>${esc(search.error)}</span></div>`;
  } else if (search.result) {
    const user = search.result;
    result = `<div class="user-search-card">
      <span class="avatar avatar-lg">${esc(initials(user.name))}</span>
      <div class="grow">
        <div class="list-row-title"><span class="list-row-name">${esc(user.name)}</span><span class="badge badge-${roleTone(user.role)}">${esc(roleLabel(user.role))}</span></div>
        <div class="list-row-meta"><button type="button" class="copy-chip" data-action="copy" data-copy="${esc(user.id)}" title="复制用户 ID">${esc(user.id)} ${icon("copy", 11)}</button></div>
      </div>
    </div>
    <form id="friend-add-form" class="form-stack" data-handle="${esc(user.name)}" style="margin-top:14px">
      <label class="field">
        <span class="field-label">验证消息（可选）</span>
        <input class="input" name="message" maxlength="200" placeholder="介绍一下自己，或直接发送请求…" autocomplete="off" />
      </label>
      <div class="row friend-add-actions">
        <button type="submit" class="btn btn-primary">${icon("send", 14)}向 ${esc(user.name)} 发送好友请求</button>
        <span class="field-hint">对方拒绝、已拉黑或关闭搜索时，请求会被服务端拒绝。</span>
      </div>
    </form>`;
  }
  return `<div class="card">
    <div class="card-header"><div><h2 class="card-title">${icon("userPlus", 15)}查找用户</h2><p class="card-subtitle">只支持精确用户名 / handle；对方隐私关闭时不会返回结果。</p></div></div>
    <div class="card-body">
      <form id="friend-search-form" class="inline-form">
        <label class="field" style="flex:1 1 280px">
          <span class="field-label">Gateway 用户名</span>
          <span class="input-wrap">
            <span class="input-icon-left">${icon("search", 14)}</span>
            <input class="input" name="handle" value="${esc(search.handle)}" placeholder="例如 alice 或 @alice" spellcheck="false" autocomplete="off" required />
          </span>
        </label>
        <button type="submit" class="btn btn-primary" ${search.loading ? "disabled" : ""}>${search.loading ? `<span class="spinner"></span>查找中` : "查找用户"}</button>
      </form>
      ${result}
      <p class="field-hint" style="margin-top:12px">为保护隐私，必须输入完整用户名；无法按模糊关键词或用户 ID 查找。</p>
    </div>
  </div>`;
}

function renderFriendRequests() {
  const incoming = S.incoming.length
    ? S.incoming.map((req) => `<div class="request-card">
        <span class="avatar">${esc(initials(req.from.name))}</span>
        <div class="grow">
          <div class="list-row-title"><span class="list-row-name">${esc(req.from.name)}</span><span class="badge">请求添加你为好友</span></div>
          ${req.message ? `<p class="request-message">${esc(req.message)}</p>` : ""}
          <div class="list-row-meta">${esc(formatDateTime(req.createdAt))}</div>
        </div>
        <div class="list-row-actions">
          <button type="button" class="btn btn-primary btn-sm" data-action="request-accept" data-id="${esc(req.id)}">${icon("check", 13)}接受</button>
          <button type="button" class="btn btn-secondary btn-sm" data-action="request-reject" data-id="${esc(req.id)}">拒绝</button>
        </div>
      </div>`).join("")
    : `<div class="card-body">${emptyBlock("inbox", "暂无收到的好友请求", "别人通过用户名找到你并发送请求后，会显示在这里。")}</div>`;
  const outgoing = S.outgoing.length
    ? S.outgoing.map((req) => `<div class="request-card">
        <span class="avatar">${esc(initials(req.to.name))}</span>
        <div class="grow">
          <div class="list-row-title"><span class="list-row-name">${esc(req.to.name)}</span><span class="badge badge-warning">等待对方处理</span></div>
          ${req.message ? `<p class="request-message">${esc(req.message)}</p>` : ""}
          <div class="list-row-meta">${esc(formatDateTime(req.createdAt))}</div>
        </div>
        <div class="list-row-actions"><button type="button" class="btn btn-secondary btn-sm" data-action="request-cancel" data-id="${esc(req.id)}">撤回请求</button></div>
      </div>`).join("")
    : `<div class="card-body">${emptyBlock("send", "暂无发出的请求", "在「添加好友」中搜索用户名并发送请求。")}</div>`;
  return `<div class="stack-4">
    <section class="card list-card">
      <div class="card-header"><div><h2 class="card-title">${icon("inbox", 15)}收到的请求<span class="badge badge-accent">${S.incoming.length}</span></h2></div></div>
      ${incoming}
    </section>
    <section class="card list-card">
      <div class="card-header"><div><h2 class="card-title">${icon("send", 15)}已发送的请求<span class="badge">${S.outgoing.length}</span></h2></div></div>
      ${outgoing}
    </section>
  </div>`;
}

function renderFriendBlocks() {
  return `<div class="card list-card">
    <div class="card-header"><div><h2 class="card-title">${icon("ban", 15)}黑名单</h2><p class="card-subtitle">拉黑会同时解除好友关系并阻止好友请求与私聊；可以随时解除。</p></div></div>
    ${
      S.blocks.length
        ? S.blocks.map((user) => `<div class="list-row">
            <span class="avatar">${esc(initials(user.name))}</span>
            <div class="list-row-main">
              <div class="list-row-title"><span class="list-row-name">${esc(user.name)}</span></div>
              <div class="list-row-meta"><button type="button" class="copy-chip" data-action="copy" data-copy="${esc(user.id)}">${esc(user.id)} ${icon("copy", 11)}</button></div>
            </div>
            <div class="list-row-actions"><button type="button" class="btn btn-secondary btn-sm" data-action="unblock-user" data-id="${esc(user.id)}" data-name="${esc(user.name)}">解除拉黑</button></div>
          </div>`).join("")
        : `<div class="card-body">${emptyBlock("ban", "黑名单为空", "在好友列表或用户卡片中拉黑后，会显示在这里。")}</div>`
    }
  </div>`;
}

function renderFriendGroups() {
  const groups = [...S.groups].sort((a, b) => a.order - b.order || a.createdAt - b.createdAt);
  return `<div class="card list-card">
    <div class="card-header"><div><h2 class="card-title">${icon("folder", 15)}好友分组</h2><p class="card-subtitle">分组只作用于你自己的好友视图，可调整顺序、重命名或删除；删除后好友回到未分组。</p></div></div>
    <div class="card-body">
      <form id="friend-group-create-form" class="inline-form">
        <label class="field" style="flex:1 1 220px">
          <span class="field-label">新分组名称</span>
          <input class="input" name="name" maxlength="24" placeholder="例如 工作、实验室、家人" required autocomplete="off" />
        </label>
        <button type="submit" class="btn btn-primary">${icon("plus", 14)}新建分组</button>
      </form>
    </div>
    ${
      groups.length
        ? groups.map((group, index) => {
            const count = S.friends.filter((friend) => friend.groupId === group.id).length;
            return `<div class="list-row">
              <span class="avatar avatar-sm">${icon("folder", 14)}</span>
              <div class="list-row-main">
                <div class="list-row-title"><span class="list-row-name">${esc(group.name)}</span><span class="badge">${count} 位好友</span></div>
                <div class="list-row-meta">顺序 ${index + 1}</div>
              </div>
              <div class="list-row-actions">
                <button type="button" class="btn btn-ghost btn-icon btn-sm" data-action="group-move" data-id="${esc(group.id)}" data-dir="-1" ${index === 0 ? "disabled" : ""} title="上移" aria-label="分组上移">${icon("arrowUp", 14)}</button>
                <button type="button" class="btn btn-ghost btn-icon btn-sm" data-action="group-move" data-id="${esc(group.id)}" data-dir="1" ${index === groups.length - 1 ? "disabled" : ""} title="下移" aria-label="分组下移">${icon("arrowDown", 14)}</button>
                <button type="button" class="btn btn-secondary btn-sm" data-action="group-edit" data-id="${esc(group.id)}" data-name="${esc(group.name)}">重命名</button>
                <button type="button" class="btn btn-danger-soft btn-sm" data-action="group-delete" data-id="${esc(group.id)}" data-name="${esc(group.name)}">${icon("trash", 13)}删除</button>
              </div>
            </div>`;
          }).join("")
        : `<div class="card-body">${emptyBlock("folder", "还没有自定义分组", "创建分组后，可在好友列表中把联系人移动到对应分组。")}</div>`
    }
  </div>`;
}

/* ---------------- DM ---------------- */

function friendFor(userId) {
  return S.friends.find((friend) => friend.user.id === userId) || null;
}

function convOther(conv) {
  return (conv?.participants || []).find((participant) => participant.id !== S.me?.id) || null;
}

function convTitle(conv) {
  const other = convOther(conv);
  if (!other) return "未知联系人";
  const friend = friendFor(other.id);
  return friend?.remark || other.name;
}

function convPreview(conv) {
  if (!conv.lastMessage) return "还没有消息";
  const prefix = conv.lastMessage.senderType === "bot" ? "[AI 助手] " : "";
  return prefix + String(conv.lastMessage.content || "").replace(/\s+/g, " ");
}

function activeConv() {
  return S.conversations.find((conv) => conv.id === S.dmConvId) || null;
}

function draftBadge(convId) {
  const count = S.drafts.filter((draft) => draft.conversationId === convId).length;
  return count > 0 ? `<span class="badge badge-accent">${icon("sparkles", 10)}草稿${count > 1 ? " " + count : ""}</span>` : "";
}

function renderDmPage() {
  const convs = [...S.conversations].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  const q = S.convFilter.trim().toLowerCase();
  const filtered = q
    ? convs.filter((conv) => convTitle(conv).toLowerCase().includes(q) || convPreview(conv).toLowerCase().includes(q))
    : convs;
  const active = activeConv();
  const hasActive = Boolean(S.dmConvId);
  const convList = filtered.length
    ? filtered
        .map((conv) => {
          const title = convTitle(conv);
          const other = convOther(conv);
          const selected = conv.id === S.dmConvId;
          return `<button type="button" class="conv-item ${selected ? "is-active" : ""}" data-action="open-conv" data-id="${esc(conv.id)}">
            <span class="avatar">${esc(initials(title))}</span>
            <span class="conv-copy">
              <span class="conv-top">
                <span class="conv-name">${esc(title)}</span>
                <span class="conv-time">${formatShortTime(conv.lastMessage?.createdAt || conv.updatedAt)}</span>
              </span>
              <span class="conv-preview">
                <span class="conv-preview-text">${esc(convPreview(conv))}</span>
                ${draftBadge(conv.id)}
                ${conv.unread ? `<span class="conv-unread">${conv.unread > 99 ? "99+" : conv.unread}</span>` : ""}
              </span>
              ${other ? `<span class="conv-preview"><span class="conv-preview-text">@${esc(other.name)}</span></span>` : ""}
            </span>
          </button>`;
        })
        .join("")
    : `<div class="card-body">${emptyBlock("messages", q ? "没有匹配的会话" : "还没有会话", q ? "换个关键词搜索。" : "从好友列表点「发消息」开始一个私聊。")}</div>`;

  let chat = "";
  if (!hasActive) {
    chat = emptyBlock("message", "选择或开始一个会话", "在左侧选择已有会话；也可以从好友列表点「发消息」。", `<button type="button" class="btn btn-secondary btn-sm" data-action="navigate" data-page="friends">${icon("users", 13)}打开好友列表</button>`);
  } else if (S.dmConvError) {
    chat = emptyBlock("alert", "无法打开这个会话", S.dmConvError, `<button type="button" class="btn btn-secondary btn-sm" data-action="dm-back">返回会话列表</button>`);
  } else if (!active) {
    chat = `<div class="card-body page-loading"><span class="skeleton"></span><span class="skeleton"></span><span class="skeleton"></span></div>`;
  } else {
    const other = convOther(active);
    const title = convTitle(active);
    const policy = active.botPolicy || { mode: "off", allowBotReplies: true, peerAllowsBotReplies: true };
    const drafts = S.drafts.filter((draft) => draft.conversationId === active.id);
    const messages = S.messagesConvId === active.id ? S.messages : [];
    const drafting = S.dmConvId === active.id && S.messagesConvId === active.id;
    const messagesHtml = messages
      .map((message) => {
        const isBot = message.senderType === "bot";
        const mine = isBot ? message.onBehalfOfUserId === S.me.id : message.senderUserId === S.me.id;
        const who = isBot ? (mine ? "我的主 Bot" : "对方主 Bot") : mine ? "我" : title;
        return `<div class="msg-row ${mine ? "is-mine" : ""} ${isBot ? "is-bot" : ""}">
          <div class="msg-author"><span>${esc(who)}</span>${isBot ? `<span class="badge badge-accent">Bot</span>` : ""}<span>· ${formatShortTime(message.createdAt)}</span></div>
          <div class="msg-bubble">${esc(message.content)}</div>
        </div>`;
      })
      .join("");
    const draftHtml = drafts
      .map((draft) => `<div class="draft-banner">
        <div class="draft-head">${icon("sparkles", 13)}主 Bot 草稿 · 仅你可见</div>
        <div class="draft-content">${esc(draft.message.content)}</div>
        <div class="draft-actions">
          <button type="button" class="btn btn-primary btn-sm" data-action="dm-draft-send" data-id="${esc(draft.message.id)}">${icon("send", 12)}作为我的消息发送</button>
          <button type="button" class="btn btn-secondary btn-sm" data-action="dm-draft-use" data-id="${esc(draft.message.id)}">填入输入框</button>
          <button type="button" class="btn btn-ghost btn-sm" data-action="dm-dismiss-draft" data-id="${esc(draft.message.id)}">忽略</button>
        </div>
      </div>`)
      .join("");
    chat = `<div class="chat-head">
        <button type="button" class="btn btn-ghost btn-icon btn-sm chat-back" data-action="dm-back" aria-label="返回会话列表">${icon("chevronLeft", 16)}</button>
        <span class="avatar">${esc(initials(title))}</span>
        <div class="grow">
          <div class="chat-peer-name">${esc(title)}</div>
          <div class="chat-peer-meta">${other ? "@" + esc(other.name) + " · " + esc(roleLabel(other.role)) : "私聊"}</div>
        </div>
      </div>
      <div class="policy-bar">
        <span class="policy-label">${icon("bot", 14)}主 Bot 授权</span>
        <select class="select select-sm policy-select" data-change="dm-bot-mode" data-conv-id="${esc(active.id)}" aria-label="主 Bot 授权模式">
          <option value="off" ${policy.mode === "off" ? "selected" : ""}>关闭</option>
          <option value="listen" ${policy.mode === "listen" ? "selected" : ""}>仅监听</option>
          <option value="draft" ${policy.mode === "draft" ? "selected" : ""}>生成草稿</option>
          <option value="reply" ${policy.mode === "reply" ? "selected" : ""}>自动回复</option>
        </select>
        <span class="policy-desc">${esc(DM_MODE_DESC[policy.mode] || "")}</span>
        <button type="button" class="switch" role="switch" aria-checked="${policy.allowBotReplies ? "true" : "false"}" data-action="toggle-dm-allow-bot" data-conv-id="${esc(active.id)}" aria-label="允许对方主 Bot 自动回复我" title="允许对方主 Bot 自动回复我"></button>
        <span class="policy-toggle">允许对方 Bot 回复我</span>
        <span class="badge badge-${policy.peerAllowsBotReplies ? "success" : "neutral"}">${policy.peerAllowsBotReplies ? "对方允许我方 Bot 回复" : "对方已关闭 Bot 回复"}</span>
      </div>
      <div class="message-scroll" id="message-scroll">
        ${
          !drafting
            ? `<div class="load-more-row"><span class="skeleton" style="width:120px"></span></div>`
            : `${
                S.messagesHasMore
                  ? `<div class="load-more-row"><button type="button" class="btn btn-secondary btn-sm" data-action="dm-load-more" ${S.messagesLoading ? "disabled" : ""}>${S.messagesLoading ? `<span class="spinner"></span>加载中` : "加载更早的消息"}</button></div>`
                  : ""
              }
              ${messagesHtml || emptyBlock("message", "还没有消息", "发送第一条文字消息，对方在线时会实时收到。")}`
        }
      </div>
      ${draftHtml}
      <form id="dm-send-form" class="composer">
        <textarea id="dm-input" class="textarea" name="content" data-focus-key="dm-composer" rows="1" maxlength="4000" placeholder="输入消息，Enter 发送…" title="Enter 发送，Shift+Enter 换行" autocomplete="off">${esc(S.dmDraft)}</textarea>
        <button type="submit" class="btn btn-primary" ${S.dmSending ? "disabled" : ""}>${S.dmSending ? `<span class="spinner"></span>` : icon("send", 15)}${S.dmSending ? "发送中" : "发送"}</button>
      </form>`;
  }

  return `${pageHeader(
    "messages",
    "私聊",
    "与好友的一对一文字私聊；主 Bot 助手可按会话授权监听、生成草稿或自动回复。消息记录保存在 Gateway。",
    "",
  )}
  <div class="dm-shell ${hasActive ? "has-active" : ""}">
    <aside class="conv-pane">
      <div class="conv-pane-head">
        <div class="row between"><h2 class="card-title">${icon("messages", 15)}会话<span class="badge">${convs.length}</span></h2></div>
        <label class="search-box">
          ${icon("search", 14)}
          <input class="input input-sm" data-filter="convs" data-focus-key="conv-filter" value="${esc(S.convFilter)}" placeholder="搜索会话…" autocomplete="off" />
        </label>
      </div>
      <div class="conv-list">${convList}</div>
    </aside>
    <section class="chat-pane">${chat}</section>
  </div>`;
}

/* ---------------- Privacy & account ---------------- */

function renderPrivacyPage() {
  const p = S.privacy || { searchableByHandle: true, requestPolicy: "everyone", showOnline: true };
  const pushCount = S.pushStatus?.subscriptionCount;
  const pushText = S.errors.push
    ? "暂时无法获取推送状态"
    : S.pushStatus
      ? `${pushCount || 0} 台设备已订阅推送`
      : "正在读取推送状态…";
  return `${pageHeader(
    "shield",
    "隐私与账号",
    "控制好友可见性与请求策略，查看当前账号、推送订阅并修改密码。",
    "",
  )}
  <div class="grid-2 grid-2-equal">
    <div class="stack-4">
      <form id="privacy-form" class="card">
        <div class="card-header"><div><h2 class="card-title">${icon("shield", 15)}隐私设置</h2><p class="card-subtitle">这些设置影响其他 Gateway 用户如何找到你并发送好友请求。</p></div></div>
        <div class="card-body">
          <div class="setting-row">
            <div><div class="setting-title">允许按用户名精确搜索</div><p class="setting-desc">关闭后，别人无法通过 @用户名 搜索到你；已存在的好友关系不受影响。</p></div>
            <div class="setting-control"><button type="button" class="switch" role="switch" aria-checked="${p.searchableByHandle ? "true" : "false"}" data-privacy-toggle="searchableByHandle" aria-label="允许按用户名精确搜索"></button></div>
          </div>
          <div class="setting-row">
            <div><div class="setting-title">谁可以发送好友请求</div><p class="setting-desc">「仅邀请链接」和「不允许」会阻止直接通过用户名发送的请求，适合不希望被陌生人打扰时使用。</p></div>
            <div class="setting-control">
              <select class="select" name="requestPolicy" aria-label="好友请求策略">
                <option value="everyone" ${p.requestPolicy === "everyone" ? "selected" : ""}>所有人</option>
                <option value="link-only" ${p.requestPolicy === "link-only" ? "selected" : ""}>仅邀请链接</option>
                <option value="nobody" ${p.requestPolicy === "nobody" ? "selected" : ""}>不允许</option>
              </select>
            </div>
          </div>
          <div class="setting-row">
            <div><div class="setting-title">向好友展示在线状态</div><p class="setting-desc">控制其他好友是否能看到你的在线状态；不会影响电脑连接与 Bot 在线校验。</p></div>
            <div class="setting-control"><button type="button" class="switch" role="switch" aria-checked="${p.showOnline ? "true" : "false"}" data-privacy-toggle="showOnline" aria-label="向好友展示在线状态"></button></div>
          </div>
          <div class="row" style="margin-top:14px">
            <button type="submit" class="btn btn-primary">${icon("check", 14)}保存隐私设置</button>
            <span class="field-hint">保存后立即生效。</span>
          </div>
        </div>
      </form>

      <section class="card">
        <div class="card-header"><div><h2 class="card-title">${icon("user", 15)}当前账号</h2><p class="card-subtitle">账号由 Gateway 统一管理，用户名不可在控制台修改。</p></div></div>
        <div class="card-body">
          <div class="row">
            <span class="avatar avatar-lg">${esc(initials(S.me.name))}</span>
            <div class="grow">
              <div class="list-row-title"><span class="list-row-name">${esc(S.me.name)}</span><span class="badge badge-${roleTone(S.me.role)}">${esc(roleLabel(S.me.role))}</span><span class="badge">admin</span></div>
              <div class="list-row-meta"><button type="button" class="copy-chip" data-action="copy" data-copy="${esc(S.me.id)}">${esc(S.me.id)} ${icon("copy", 11)}</button></div>
            </div>
          </div>
        </div>
      </section>
    </div>

    <div class="stack-4">
      <section class="card">
        <div class="card-header"><div><h2 class="card-title">${icon("lock", 15)}账号安全</h2><p class="card-subtitle">密码修改会撤销所有设备会话，包括当前登录。</p></div></div>
        <div class="card-body">
          <div class="inline-note">${icon("info", 14)}<span>修改密码后需要重新登录；关联的 Host 凭证会在下次 Host 登录时重新领取。管理员重置其他用户密码也会立即吊销该用户的 Host 凭证与入口连接。</span></div>
          <div class="row" style="margin-top:12px">
            <button type="button" class="btn btn-primary" data-action="change-password">${icon("key", 14)}修改当前账号密码</button>
          </div>
        </div>
      </section>

      <section class="card">
        <div class="card-header"><div><h2 class="card-title">${icon("wifi", 15)}离线推送订阅</h2><p class="card-subtitle">Push Hub 统一保存手机 PWA 的订阅，只在离线时发送简短通知与深链。</p></div></div>
        <div class="card-body">
          <div class="setting-row" style="border-top:0;padding-top:0">
            <div><div class="setting-title">当前账号订阅设备</div><p class="setting-desc">在 2026 入口 / 手机 PWA 登录后授权通知，即会出现在这里。</p></div>
            <div class="setting-control"><span class="badge badge-${S.pushStatus && S.pushStatus.subscriptionCount > 0 ? "success" : "neutral"}">${esc(pushText)}</span></div>
          </div>
          ${S.pushStatus?.publicKey ? `<div class="setting-row"><div><div class="setting-title">VAPID 公钥</div><p class="setting-desc">当前 Gateway 用于 Web Push 的公开标识。</p></div><div class="setting-control"><button type="button" class="copy-chip" data-action="copy" data-copy="${esc(S.pushStatus.publicKey)}" title="复制 VAPID 公钥">${esc(S.pushStatus.publicKey.slice(0, 18))}… ${icon("copy", 11)}</button></div></div>` : ""}
        </div>
      </section>
    </div>
  </div>`;
}

/* ---------------- Ops ---------------- */

function renderTransportP2PCard() {
  const transport = transportMetrics();
  const p2p = p2pMetrics();
  const config = p2pConfig();
  const signaling = p2pSignaling();
  const v2 = transport?.v2 === true;
  const enabled = p2p?.enabled === true;
  const metric = (label, value) =>
    `<div class="ops-mini"><span>${esc(label)}</span><b>${esc(value)}</b></div>`;
  const signalValue = (value) =>
    enabled && signaling ? formatNumber(numericMetric(value)) : "—";
  let noteClass = "inline-note transport-note";
  let noteText = "正在读取传输指标…";
  if (S.errors.metrics) {
    noteClass = "inline-note is-danger transport-note";
    noteText = `传输指标读取失败：${S.errors.metrics}`;
  } else if (S.loaded.metrics && !p2p) {
    noteText = "尚未获取到 P2P 指标。";
  } else if (S.loaded.metrics && p2p && !enabled) {
    noteClass = "inline-note is-warning transport-note";
    noteText =
      "当前未启用。打开右上角开关即可同时开启 Transport v2 与 P2P 信令，保存后立即生效（无需重启 Gateway）；Host 端默认会自动协商 P2P，失败回退 Relay。STUN/TURN 仅在需要自定义/公网中继时于部署端配置。";
  } else if (S.loaded.metrics && enabled && !signaling) {
    noteClass = "inline-note is-danger transport-note";
    noteText = "P2P 开关已开启但信令服务未初始化，请检查启动日志与 P2P ticket 密钥配置。";
  } else if (S.loaded.metrics && enabled) {
    noteText = "P2P 信令服务运行中；客户端协商成功时侧栏显示「P2P 直连」，失败自动回退 Relay v2。";
  }
  const configPills = config
    ? [
        ["STUN", `${numericMetric(config.stunServerCount)} 个`],
        ["TURN", `${numericMetric(config.turnServerCount)} 个`],
        ["TURN 凭据", config.turnConfigured === true ? "已配置" : "未配置"],
        ["仅 TURN", config.turnOnly === true ? "是" : "否"],
        ["连接超时", `${(numericMetric(config.connectTimeoutMs) / 1000).toFixed(numericMetric(config.connectTimeoutMs) % 1000 === 0 ? 0 : 1)}s`],
      ]
        .map(([label, value]) => `<span class="transport-pill">${esc(label)} <b>${esc(value)}</b></span>`)
        .join("")
    : `<span class="transport-pill">配置摘要不可用</span>`;
  return `<section class="card transport-card" data-transport-card="p2p">
    <div class="card-header has-border">
      <div>
        <h2 class="card-title">${icon("wifi", 15)}传输与 P2P</h2>
        <p class="card-subtitle">P2P 信令状态机与 STUN/TURN 配置摘要；右上角总开关即时生效并持久化，STUN/TURN 等高级参数由部署端环境变量控制。</p>
      </div>
      <div class="card-actions">
        ${renderTransportSwitch()}
        <span class="badge ${v2 ? "badge-success" : ""}">Transport v2 ${v2 ? "已开启" : "未开启"}</span>
        ${p2pStateBadge()}
      </div>
    </div>
    <div class="card-body">
      <div class="${noteClass}">${icon(enabled ? "info" : "alert", 14)}<span>${esc(noteText)}</span></div>
      ${
        enabled && !v2
          ? `<div class="inline-note is-warning transport-note">${icon("alert", 14)}<span>Transport v2 当前未开启：客户端无法建立 Relay v2 多路复用隧道，P2P 失败回退只能走 Legacy v1。</span></div>`
          : ""
      }
      <div class="ops-mini-grid transport-metrics-grid">
        ${metric("活跃会话", signalValue(signaling?.active))}
        ${metric("已创建", signalValue(signaling?.created))}
        ${metric("已连接", signalValue(signaling?.connected))}
        ${metric("失败", signalValue(signaling?.failed))}
        ${metric("回退 Relay", signalValue(signaling?.fallback))}
        ${metric("已关闭", signalValue(signaling?.closed))}
        ${metric("已撤销", signalValue(signaling?.revoked))}
        ${metric("已过期", signalValue(signaling?.expired))}
        ${metric("接受信令", signalValue(signaling?.signalsAccepted))}
        ${metric("信令数据", enabled && signaling ? formatBytes(signaling.signalBytes) : "—")}
      </div>
      <div class="transport-config-row">${configPills}</div>
    </div>
  </section>`;
}

function renderTransportRelayCard() {
  const relay = relayMetrics();
  const metric = (label, value) =>
    `<div class="ops-mini"><span>${esc(label)}</span><b>${esc(value)}</b></div>`;
  const relayValue = (value) => (relay ? formatNumber(numericMetric(value)) : "—");
  const relayBytes = (value) => (relay ? formatBytes(numericMetric(value)) : "—");
  const hostEntries = relay
    ? Object.entries(recordOrNull(relay.hosts) || {})
        .map(([id, raw]) => [id, recordOrNull(raw)])
        .filter(([, stats]) => Boolean(stats))
    : [];
  hostEntries.sort((a, b) => numericMetric(b[1]?.activeChannels) - numericMetric(a[1]?.activeChannels));
  const hostRows = hostEntries
    .map(([id, stats]) => {
      const host = hostById(id);
      const name = host?.name || id;
      return `<div class="transport-host-row">
        <div class="transport-host-main">
          <b title="${esc(name)}">${esc(name)}</b>
          <span title="${esc(id)}">${esc(id)}</span>
        </div>
        <div class="transport-host-metrics">
          <span>活跃通道 <b>${formatNumber(stats.activeChannels)}</b></span>
          <span>等待 <b>${formatNumber(stats.pendingChannels)}</b></span>
          <span>桥接 <b>${formatNumber(stats.bridges)}</b></span>
          <span>本地会话 <b>${formatNumber(stats.localSessions)}</b></span>
          <span>入/出 <b>${formatBytes(stats.bytesIn)} / ${formatBytes(stats.bytesOut)}</b></span>
        </div>
      </div>`;
    })
    .join("");
  return `<section class="card transport-card" data-transport-card="relay">
    <div class="card-header has-border">
      <div>
        <h2 class="card-title">${icon("link", 15)}Relay v2 中继</h2>
        <p class="card-subtitle">Transport v2 多路复用隧道的 Host 连接、通道与字节计数（自 Gateway 启动累计）。</p>
      </div>
      <div class="card-actions">
        <span class="badge ${relay ? "badge-accent" : ""}">${relay ? `${relayValue(relay.connectedHosts)} 台 Host 已连接` : "暂无数据"}</span>
      </div>
    </div>
    <div class="card-body">
      <div class="ops-mini-grid transport-metrics-grid">
        ${metric("连接 Host", relayValue(relay?.connectedHosts))}
        ${metric("客户端连接", relayValue(relay?.clientConnections))}
        ${metric("活跃通道", relayValue(relay?.activeChannels))}
        ${metric("等待通道", relayValue(relay?.pendingChannels))}
        ${metric("累计通道", relayValue(relay?.totalChannels))}
        ${metric("拒绝通道", relayValue(relay?.rejectedChannels))}
        ${metric("入站字节", relayBytes(relay?.bytesIn))}
        ${metric("出站字节", relayBytes(relay?.bytesOut))}
        ${metric("关闭", relayValue(relay?.closes))}
        ${metric("重置", relayValue(relay?.resets))}
        ${metric("取消", relayValue(relay?.cancels))}
        ${metric("错误", relayValue(relay?.errors))}
      </div>
      ${
        hostRows
          ? `<div class="transport-host-list">${hostRows}</div>`
          : `<div class="inline-note transport-note">${icon("info", 14)}<span>${relay ? "当前没有 Host 通过 Relay v2 连接；Host 需开启 Transport v2，且 Gateway 的 HL_GATEWAY_TRANSPORT_V2=1。" : "正在读取 Relay v2 指标或指标不可用。"}</span></div>`
      }
    </div>
  </section>`;
}

function renderOpsPage() {
  const traffic = S.traffic || { day: "", inboundBytes: 0, outboundBytes: 0, totalBytes: 0, requests: 0, wsMessages: 0, dailyLimitBytes: 0, exceeded: false };
  const limit = Number(traffic.dailyLimitBytes || 0);
  const total = Number(traffic.totalBytes || 0);
  const percent = limit > 0 ? Math.min(100, (total / limit) * 100) : 0;
  const backups = S.backups || [];
  return `${pageHeader(
    "activity",
    "运维",
    "今日中转流量保护、Gateway 数据目录快照与运行状态。只读观测 + 手动备份，不在此处开放在线恢复。",
    `<button type="button" class="btn btn-primary" data-action="create-backup">${icon("database", 14)}立即备份</button>`,
  )}
  <div class="stack-4">
    <section class="card">
      <div class="card-header has-border">
        <div>
          <h2 class="card-title">${icon("activity", 15)}今日中转流量</h2>
          <p class="card-subtitle">统计日期 ${esc(traffic.day || "—")} · 仅统计 2026 入口经 Gateway 转发到 Host 的流量，每日自动重置</p>
        </div>
        ${traffic.exceeded ? `<span class="badge badge-danger">${icon("alert", 12)}已达上限</span>` : `<span class="badge badge-success"><span class="status-dot is-online"></span>正常</span>`}
      </div>
      <div class="card-body">
        <div class="traffic-summary">
          <div class="traffic-big">${esc(formatBytes(total))}${limit > 0 ? `<small> / ${esc(formatBytes(limit))}</small>` : `<small> / 未设置每日上限</small>`}</div>
          <div class="traffic-percent">${limit > 0 ? `已用 ${percent.toFixed(1)}%（剩余 ${formatBytes(Math.max(0, limit - total))}）` : "未限制中转流量"}</div>
        </div>
        ${limit > 0 ? `<div class="progress" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${percent.toFixed(1)}" aria-label="今日中转流量使用比例"><div class="progress-bar ${traffic.exceeded ? "is-danger" : ""}" style="width:${percent}%"></div></div>` : ""}
        ${
          traffic.exceeded
            ? `<div class="inline-note is-danger" style="margin-top:12px">${icon("alert", 15)}<span>今日中转流量已达上限：2026 入口会暂停转发并显示「今日中转流量已达上限」提示；直接连接本机或桌面端不受影响。次日自动重置。</span></div>`
            : `<div class="inline-note" style="margin-top:12px">${icon("info", 15)}<span>${limit > 0 ? "达到每日上限后将暂停 2026 入口的 Gateway 中转，并把等待页切换为流量保护提示。" : "可通过 HL_GATEWAY_DAILY_TRAFFIC_LIMIT_MB 设置每日中转上限。"}</span></div>`
        }
        <div class="ops-mini-grid">
          <div class="ops-mini"><span>入站流量</span><b>${esc(formatBytes(traffic.inboundBytes))}</b></div>
          <div class="ops-mini"><span>出站流量</span><b>${esc(formatBytes(traffic.outboundBytes))}</b></div>
          <div class="ops-mini"><span>HTTP 中转请求</span><b>${esc(formatNumber(traffic.requests))}</b></div>
          <div class="ops-mini"><span>WebSocket 消息</span><b>${esc(formatNumber(traffic.wsMessages))}</b></div>
        </div>
      </div>
    </section>

    ${renderTransportP2PCard()}

    ${renderTransportRelayCard()}

    <section class="card list-card">
      <div class="card-header">
        <div>
          <h2 class="card-title">${icon("database", 15)}数据快照备份</h2>
          <p class="card-subtitle">自动备份 Gateway 数据目录 JSON 文件；保留策略由服务端配置（默认最近 7 份）。</p>
        </div>
        <span class="badge">${backups.length} 份</span>
      </div>
      ${
        backups.length
          ? backups.map((backup) => {
              const files = Array.isArray(backup.files) ? backup.files : [];
              return `<div class="backup-row">
                <span class="backup-icon">${icon("database", 15)}</span>
                <div class="grow">
                  <div class="list-row-title">
                    <span class="list-row-name">${esc(formatDateTime(backup.createdAt))}</span>
                    <span class="badge badge-${backup.reason === "manual" ? "accent" : "neutral"}">${esc(backupReasonLabel(backup.reason))}</span>
                    <span class="badge">${files.length} 个文件</span>
                  </div>
                  <div class="list-row-meta"><button type="button" class="copy-chip" data-action="copy" data-copy="${esc(backup.id)}" title="复制备份 ID">${esc(backup.id)} ${icon("copy", 11)}</button></div>
                  ${files.length ? `<div class="backup-files">${files.slice(0, 8).map((file) => `<span class="backup-file">${esc(file)}</span>`).join("")}${files.length > 8 ? `<span class="backup-file">+${files.length - 8}</span>` : ""}</div>` : ""}
                </div>
              </div>`;
            }).join("")
          : `<div class="card-body">${emptyBlock("database", "还没有备份记录", "点击右上角「立即备份」创建一份快照，或等待定时任务自动生成。", `<button type="button" class="btn btn-primary btn-sm" data-action="create-backup">${icon("database", 13)}立即备份</button>`)}</div>`
      }
      <div class="card-body">
        <div class="inline-note">${icon("info", 14)}<span>备份只保存在服务器数据目录的 <code>backups/</code> 下；控制台不提供在线恢复/下载，恢复需按运维流程在服务器端确认后执行，避免在线覆盖数据。</span></div>
      </div>
    </section>
  </div>`;
}

/* ---------------- Auth screens ---------------- */

function authStoryHtml(title, subtitle, pillars) {
  return `<aside class="auth-story">
    <div class="auth-story-brand">
      ${brandMark(32)}
      <span class="name">HL Gateway</span>
      <span class="kicker">Control Console</span>
    </div>
    <h1>${title}</h1>
    <p class="lede">${subtitle}</p>
    <div class="auth-pillars">
      ${pillars.map((item) => `<div class="auth-pillar"><span class="pillar-icon">${icon(item.icon, 14)}</span><span><b>${esc(item.title)}</b>${item.desc ? ` · ${esc(item.desc)}` : ""}</span><span>${esc(item.meta || "")}</span></div>`).join("")}
    </div>
  </aside>`;
}

function showLoginScreen(message = "") {
  if (sessionRedirecting) return;
  sessionRedirecting = true;
  stopTimers();
  closeModal(false);
  const health = S.health;
  resetState();
  S.health = health;
  root.innerHTML = `<section class="auth-screen">
    <div class="auth-layout">
      ${authStoryHtml(
        "管理你的<br />Agent 网络。",
        "Gateway 是账号、好友私聊与电脑路由的唯一控制面。只有 admin 管理员可以从这里管理用户、电脑与运维数据。",
        [
          { icon: "users", title: "账号与权限", desc: "全局用户与角色", meta: S.health?.version ? `v${S.health.version}` : "2025" },
          { icon: "monitor", title: "电脑与 Bot", desc: "主机、成员与桌面控制", meta: "Gateway" },
          { icon: "activity", title: "流量与备份", desc: "中转限额与数据快照", meta: "Ops" },
        ],
      )}
      <div class="auth-card">
        <div class="auth-mobile-brand">${brandMark(28)}<div class="brand-word"><span class="brand-name">HL Gateway</span><span class="brand-kicker">Control Console</span></div></div>
        <h2>登录管理后台</h2>
        <p class="auth-sub">仅 admin 管理员账号可进入 Gateway 管理后台；普通用户的 Bot 界面请访问 2026 入口。</p>
        <form id="login-form" class="form-stack" novalidate>
          <label class="field">
            <span class="field-label">管理员账号</span>
            <input class="input" name="username" value="admin" autocomplete="username" spellcheck="false" required />
          </label>
          <label class="field">
            <span class="field-label">密码</span>
            <input class="input" name="password" type="password" autocomplete="current-password" placeholder="输入密码" required />
          </label>
          <div id="login-error" class="form-error" role="alert" ${message ? "" : "hidden"}>${icon("alert", 14)}<span>${esc(message)}</span></div>
          <button id="login-submit" type="submit" class="btn btn-primary btn-block">登录后台</button>
        </form>
        <div class="auth-foot">账号由 Gateway 管理；连续输错密码会触发临时锁定。忘记密码需由服务器管理员在数据目录重置。</div>
      </div>
    </div>
  </section>`;
  syncThemeUi();
  requestAnimationFrame(() => {
    sessionRedirecting = false;
    const password = root.querySelector('#login-form input[name="password"]');
    if (password instanceof HTMLInputElement) password.focus();
  });
}

function renderBootstrapScreen(message = "") {
  stopTimers();
  closeModal(false);
  root.innerHTML = `<section class="auth-screen">
    <div class="auth-layout">
      ${authStoryHtml(
        "首次启动，<br />创建首位 owner。",
        "输入服务器启动日志里打印的一次性 bootstrap token，创建 Gateway 的首个管理员账号。Token 只能使用一次。",
        [
          { icon: "key", title: "一次性 bootstrap token", desc: "来自服务器日志", meta: "仅一次" },
          { icon: "userPlus", title: "首位 owner", desc: "admin 管理账号", meta: "≥6 位密码" },
          { icon: "shield", title: "后续账号", desc: "由管理后台创建", meta: "不开放注册" },
        ],
      )}
      <div class="auth-card">
        <div class="auth-mobile-brand">${brandMark(28)}<div class="brand-word"><span class="brand-name">HL Gateway</span><span class="brand-kicker">Bootstrap</span></div></div>
        <h2>初始化 Gateway</h2>
        <p class="auth-sub">使用服务器日志中的 bootstrap token 创建首个管理员账号并自动登录。</p>
        <form id="bootstrap-form" class="form-stack" novalidate>
          <label class="field">
            <span class="field-label">Bootstrap Token</span>
            <input class="input mono" name="token" autocomplete="off" spellcheck="false" placeholder="粘贴服务器日志里的 token" required />
          </label>
          <label class="field">
            <span class="field-label">管理员用户名</span>
            <input class="input" name="username" value="admin" readonly />
          </label>
          <div class="form-grid">
            <label class="field">
              <span class="field-label">管理员密码（至少 6 位）</span>
              <input class="input" name="password" type="password" minlength="6" autocomplete="new-password" required />
            </label>
            <label class="field">
              <span class="field-label">确认密码</span>
              <input class="input" name="confirm" type="password" minlength="6" autocomplete="new-password" required />
            </label>
          </div>
          <div id="bootstrap-error" class="form-error" role="alert" ${message ? "" : "hidden"}>${icon("alert", 14)}<span>${esc(message)}</span></div>
          <button id="bootstrap-submit" type="submit" class="btn btn-primary btn-block">创建管理员并登录</button>
        </form>
        <div class="auth-foot">创建完成后 bootstrap token 立即失效；请使用强密码并妥善保存。</div>
      </div>
    </div>
  </section>`;
  syncThemeUi();
  requestAnimationFrame(() => {
    const token = root.querySelector('#bootstrap-form input[name="token"]');
    if (token instanceof HTMLInputElement) token.focus();
  });
}

async function submitLoginForm(form) {
  const username = String(form.querySelector('[name="username"]')?.value || "").trim();
  const password = String(form.querySelector('[name="password"]')?.value || "");
  const errorBox = form.querySelector("#login-error");
  const submit = form.querySelector("#login-submit");
  const showError = (text) => {
    if (!errorBox) return;
    errorBox.hidden = !text;
    const span = errorBox.querySelector("span");
    if (span) span.textContent = text;
  };
  if (!username || !password) {
    showError("请输入管理员账号和密码");
    return;
  }
  showError("");
  if (submit instanceof HTMLButtonElement) {
    submit.disabled = true;
    submit.innerHTML = `<span class="spinner"></span>登录中…`;
  }
  try {
    await api("/api/admin/login", { method: "POST", body: { username, password } });
    await loadMeAndEnter();
  } catch (error) {
    if (submit instanceof HTMLButtonElement) {
      submit.disabled = false;
      submit.textContent = "登录后台";
    }
    showError(error instanceof Error ? error.message : String(error));
  }
}

async function submitBootstrapForm(form) {
  const token = String(form.querySelector('[name="token"]')?.value || "").trim();
  const username = String(form.querySelector('[name="username"]')?.value || "admin").trim();
  const password = String(form.querySelector('[name="password"]')?.value || "");
  const confirm = String(form.querySelector('[name="confirm"]')?.value || "");
  const errorBox = form.querySelector("#bootstrap-error");
  const submit = form.querySelector("#bootstrap-submit");
  const showError = (text) => {
    if (!errorBox) return;
    errorBox.hidden = !text;
    const span = errorBox.querySelector("span");
    if (span) span.textContent = text;
  };
  if (!token || !password) {
    showError("请填写 bootstrap token 和管理员密码");
    return;
  }
  if (password.length < 6) {
    showError("管理员密码至少 6 位");
    return;
  }
  if (password !== confirm) {
    showError("两次输入的密码不一致");
    return;
  }
  showError("");
  if (submit instanceof HTMLButtonElement) {
    submit.disabled = true;
    submit.innerHTML = `<span class="spinner"></span>创建中…`;
  }
  try {
    await api("/api/bootstrap", { method: "POST", body: { token, username, password } });
    await loadMeAndEnter();
  } catch (error) {
    if (submit instanceof HTMLButtonElement) {
      submit.disabled = false;
      submit.textContent = "创建管理员并登录";
    }
    showError(error instanceof Error ? error.message : String(error));
  }
}

/* ---------------- Modals ---------------- */

function openCreateUserModal() {
  openModal({
    title: "创建 Gateway 用户",
    subtitle: "用户名会成为好友搜索用的 handle；密码至少 6 位。",
    size: "md",
    body: `<form id="create-user-form" class="form-stack" novalidate>
      <div class="form-grid">
        <label class="field">
          <span class="field-label">用户名 / handle</span>
          <input class="input" name="username" placeholder="3-32 位字母、数字、_ . -" autocomplete="off" spellcheck="false" required />
        </label>
        <label class="field">
          <span class="field-label">全局角色</span>
          <select class="select" name="role">
            <option value="member">member · 普通成员</option>
            <option value="admin">admin · 管理员</option>
            <option value="viewer">viewer · 只读</option>
            <option value="owner">owner · 所有者</option>
          </select>
        </label>
        <label class="field">
          <span class="field-label">初始密码（至少 6 位）</span>
          <input class="input" name="password" type="password" minlength="6" autocomplete="new-password" required />
        </label>
        <label class="field">
          <span class="field-label">确认密码</span>
          <input class="input" name="confirm" type="password" minlength="6" autocomplete="new-password" required />
        </label>
      </div>
      <div class="inline-note">${icon("info", 14)}<span>2025 管理后台只允许名字为 admin 的 owner/admin 账号登录；其他角色用于 2026 入口与桌面端 Bot 界面。</span></div>
    </form>`,
    footer: `<button type="button" class="btn btn-secondary" data-modal-close>取消</button>
      <button type="submit" form="create-user-form" class="btn btn-primary">${icon("plus", 14)}创建用户</button>`,
  });
}

function openResetPasswordModal(userId, name) {
  const self = userId === S.me.id;
  openModal({
    title: `重置 ${name} 的密码`,
    subtitle: "重置后该用户所有会话立即失效；如为 Host 所有者，还会吊销 Host 凭证。",
    size: "sm",
    body: `<form id="reset-password-form" class="form-stack" data-user-id="${esc(userId)}" data-user-name="${esc(name)}" novalidate>
      <label class="field">
        <span class="field-label">新密码（至少 6 位）</span>
        <input class="input" name="password" type="password" minlength="6" autocomplete="new-password" required />
      </label>
      <label class="field">
        <span class="field-label">确认新密码</span>
        <input class="input" name="confirm" type="password" minlength="6" autocomplete="new-password" required />
      </label>
      ${self ? `<div class="inline-note is-warning">${icon("alert", 14)}<span>这是当前登录账号；重置成功后你也会被退出，需要立即用新密码重新登录。</span></div>` : `<div class="inline-note">${icon("info", 14)}<span>该用户的手机/电脑连接会断开，主电脑下次登录会自动重新绑定 Host。</span></div>`}
    </form>`,
    footer: `<button type="button" class="btn btn-secondary" data-modal-close>取消</button>
      <button type="submit" form="reset-password-form" class="btn btn-primary">${icon("key", 14)}重置密码</button>`,
  });
}

function openChangePasswordModal() {
  openModal({
    title: "修改当前账号密码",
    subtitle: "修改后所有设备会话将失效，需要重新登录。",
    size: "sm",
    body: `<form id="change-password-form" class="form-stack" novalidate>
      <label class="field">
        <span class="field-label">当前密码</span>
        <input class="input" name="oldPassword" type="password" autocomplete="current-password" required />
      </label>
      <label class="field">
        <span class="field-label">新密码（至少 6 位）</span>
        <input class="input" name="newPassword" type="password" minlength="6" autocomplete="new-password" required />
      </label>
      <label class="field">
        <span class="field-label">确认新密码</span>
        <input class="input" name="confirm" type="password" minlength="6" autocomplete="new-password" required />
      </label>
      <div class="inline-note is-warning">${icon("alert", 14)}<span>修改成功后当前登录也会被撤销，需要立即使用新密码重新登录。</span></div>
    </form>`,
    footer: `<button type="button" class="btn btn-secondary" data-modal-close>取消</button>
      <button type="submit" form="change-password-form" class="btn btn-primary">${icon("check", 14)}修改密码</button>`,
  });
}

function openRegisterHostModal() {
  openModal({
    title: "注册主机",
    subtitle: "通常桌面端首次登录 Gateway 会自动注册并绑定主机；这里用于手动为 CLI 或测试设备生成凭证。",
    size: "md",
    body: `<form id="register-host-form" class="form-stack" novalidate>
      <div class="form-grid">
        <label class="field">
          <span class="field-label">电脑名称</span>
          <input class="input" name="name" maxlength="60" placeholder="例如 我的 Windows" required autocomplete="off" />
        </label>
        <label class="field">
          <span class="field-label">平台</span>
          <select class="select" name="platform">
            <option value="win32">Windows</option>
            <option value="darwin">macOS</option>
            <option value="linux">Linux</option>
          </select>
        </label>
        <label class="field">
          <span class="field-label">Host ID（可选）</span>
          <input class="input mono" name="id" maxlength="64" placeholder="留空自动生成；3-64 位字母数字 . _ -" autocomplete="off" spellcheck="false" />
        </label>
        <label class="field">
          <span class="field-label">访问地址（可选）</span>
          <input class="input" name="endpoint" placeholder="https://…（一般留空，由隧道/桌面端上报）" autocomplete="off" />
        </label>
      </div>
      <label class="row" style="gap:8px;cursor:pointer">
        <input type="checkbox" name="makeHome" />
        <span class="small">设为主电脑（如果你还没有主电脑，第一台会自动成为主电脑）</span>
      </label>
      <div class="inline-note">${icon("key", 14)}<span>创建成功后会返回一次性的 hostSecret；请填入本地 Host 配置或环境变量，离开结果框后不会再次显示。</span></div>
    </form>`,
    footer: `<button type="button" class="btn btn-secondary" data-modal-close>取消</button>
      <button type="submit" form="register-host-form" class="btn btn-primary">${icon("plus", 14)}注册主机</button>`,
  });
}

function openAcceptInviteModal() {
  openModal({
    title: "接受主机邀请",
    subtitle: "输入主机所有者或管理员生成的一次性邀请 token。",
    size: "sm",
    body: `<form id="accept-invite-form" class="form-stack" novalidate>
      <label class="field">
        <span class="field-label">邀请 token</span>
        <input class="input mono" name="token" autocomplete="off" spellcheck="false" placeholder="粘贴邀请 token" required />
      </label>
      <div class="inline-note">${icon("info", 14)}<span>接受后会成为该主机的共享成员；具体权限由邀请角色决定。</span></div>
    </form>`,
    footer: `<button type="button" class="btn btn-secondary" data-modal-close>取消</button>
      <button type="submit" form="accept-invite-form" class="btn btn-primary">${icon("check", 14)}加入主机</button>`,
  });
}

function showSecretResult({ title, subtitle, fields, note, hostManagerId = "" }) {
  const fieldHtml = fields
    .map((field) => `<div class="result-kv"><span>${esc(field.label)}</span><code>${esc(field.value)}</code></div>`)
    .join("");
  openModal({
    title,
    subtitle,
    size: "md",
    body: `<div class="result-panel">
      ${fieldHtml}
      ${note ? `<div class="inline-note is-warning">${icon("alert", 15)}<span>${esc(note)}</span></div>` : ""}
    </div>`,
    footer: `${hostManagerId ? `<button type="button" class="btn btn-secondary" data-action="reopen-host" data-id="${esc(hostManagerId)}">返回主机管理</button>` : ""}
      <button type="button" class="btn btn-primary" data-action="result-done">完成</button>`,
    initialFocus: "[data-action='result-done']",
  });
}

function inviteStatusBadge(status) {
  if (status === "pending") return `<span class="badge badge-success">待使用</span>`;
  if (status === "used") return `<span class="badge">已使用</span>`;
  if (status === "revoked") return `<span class="badge badge-warning">已撤销</span>`;
  if (status === "expired") return `<span class="badge badge-danger">已过期</span>`;
  return `<span class="badge">${esc(status)}</span>`;
}

async function openHostManager(hostId) {
  if (!hostId) return;
  S.activeHostModalId = hostId;
  await Promise.all([refreshHosts(), refreshUsers()]);
  const host = hostById(hostId);
  if (!host) {
    toast("主机不存在或已被移除", "danger");
    S.activeHostModalId = "";
    return;
  }
  const role = host.role;
  const canAdmin = role === "owner" || role === "admin";
  if (!canAdmin) {
    toast("你没有管理这台主机的权限", "danger");
    S.activeHostModalId = "";
    return;
  }
  const isOwner = role === "owner";
  let invites = [];
  let inviteError = "";
  try {
    const res = await api(`/api/hosts/${encodeURIComponent(hostId)}/invites`);
    invites = Array.isArray(res?.invites) ? res.invites : [];
  } catch (error) {
    inviteError = error instanceof Error ? error.message : String(error);
  }
  const members = Array.isArray(host.members) ? host.members : [];
  const memberRows = members
    .map((member) => {
      const targetIsOwner = member.role === "owner";
      const canEdit =
        !targetIsOwner &&
        (isOwner || (canAdmin && (HOST_ROLE_RANK[member.role] ?? 9) > (HOST_ROLE_RANK[role] ?? 9)));
      return `<div class="member-row">
        <span class="avatar avatar-sm">${esc(initials(member.name || member.userId))}</span>
        <div class="grow">
          <div class="list-row-title"><span class="list-row-name">${esc(member.name || member.userId)}</span><span class="badge badge-${roleTone(member.role)}">${esc(roleLabel(member.role))}</span>${host.desktopControlUserId === member.userId ? `<span class="badge badge-accent">桌面控制</span>` : ""}</div>
          <div class="list-row-meta"><button type="button" class="copy-chip" data-action="copy" data-copy="${esc(member.userId)}">${esc(member.userId)} ${icon("copy", 11)}</button></div>
        </div>
        ${targetIsOwner ? "" : canEdit ? `<select class="select select-sm role-select" data-change="host-member-role" data-host-id="${esc(hostId)}" data-user-id="${esc(member.userId)}" aria-label="修改 ${esc(member.name)} 的主机角色">${["admin", "member", "viewer"].map((r) => `<option value="${r}" ${member.role === r ? "selected" : ""}>${roleLabel(r)}</option>`).join("")}</select><button type="button" class="btn btn-danger-soft btn-sm" data-action="remove-member" data-host-id="${esc(hostId)}" data-user-id="${esc(member.userId)}" data-name="${esc(member.name || member.userId)}">${icon("trash", 12)}移除</button>` : `<span class="dim small">${esc(roleLabel(member.role))}</span>`}
      </div>`;
    })
    .join("");
  const inviteRows = invites.length
    ? invites.map((invite) => `<div class="invite-row">
        <div class="invite-row-main">
          <div class="invite-row-title">${inviteStatusBadge(invite.status)}<span class="badge">${esc(roleLabel(invite.role))}</span><span class="dim">创建于 ${esc(formatDateTime(invite.createdAt))}</span></div>
          <div class="invite-row-meta">${esc(invite.createdByName || invite.createdBy)} · 过期 ${esc(formatDateTime(invite.expiresAt))}${invite.usedAt ? ` · 使用于 ${esc(formatDateTime(invite.usedAt))}` : ""}${invite.revokedAt ? ` · 撤销于 ${esc(formatDateTime(invite.revokedAt))}` : ""}</div>
        </div>
        ${invite.status === "pending" ? `<button type="button" class="btn btn-secondary btn-sm" data-action="revoke-invite" data-invite-id="${esc(invite.id)}" data-host-id="${esc(hostId)}">撤销</button>` : ""}
      </div>`).join("")
    : `<div class="dim small">还没有生成过邀请。</div>`;

  openModal({
    title: `管理主机 · ${host.name}`,
    subtitle: `${platformLabel(host.platform)} · Host ID ${host.id} · ${host.status === "online" ? "在线" : "离线"}`,
    size: "xl",
    body: `<div class="factor">
      <section class="modal-section">
        <div class="modal-section-head"><div><h3>基础信息</h3><p class="section-caption">修改主机显示名称与访问地址；不会改变所有者、成员与密钥。</p></div></div>
        <form id="host-edit-form" class="inline-form" data-host-id="${esc(hostId)}">
          <label class="field">
            <span class="field-label">电脑名称</span>
            <input class="input" name="name" maxlength="60" value="${esc(host.name)}" required />
          </label>
          <label class="field">
            <span class="field-label">访问地址（可选）</span>
            <input class="input" name="endpoint" value="${esc(host.endpoint || "")}" placeholder="https://…" />
          </label>
          <button type="submit" class="btn btn-primary">${icon("check", 14)}保存</button>
        </form>
      </section>

      <section class="modal-section">
        <div class="modal-section-head">
          <div><h3>成员管理</h3><p class="section-caption">主机所有者不可被修改或移除；成员只能管理权限低于自己的成员。</p></div>
        </div>
        ${memberRows || `<div class="dim small">暂无成员</div>`}
        <form id="invite-create-form" class="inline-form" data-host-id="${esc(hostId)}" style="margin-top:12px">
          <label class="field narrow">
            <span class="field-label">邀请角色</span>
            <select class="select select-sm" name="role">
              <option value="member" selected>member · 成员</option>
              <option value="admin">admin · 管理员</option>
              <option value="viewer">viewer · 只读</option>
            </select>
          </label>
          <label class="field narrow">
            <span class="field-label">有效期</span>
            <select class="select select-sm" name="expires">
              <option value="3600000">1 小时</option>
              <option value="86400000" selected>24 小时</option>
              <option value="604800000">7 天</option>
              <option value="1209600000">14 天</option>
            </select>
          </label>
          <button type="submit" class="btn btn-primary btn-sm">${icon("plus", 13)}生成邀请 token</button>
        </form>
      </section>

      <section class="modal-section">
        <div class="modal-section-head"><div><h3>邀请记录</h3><p class="section-caption">只展示元数据，不会再次返回一次性 token；可撤销未使用且未过期的邀请。</p></div></div>
        ${inviteError ? `<div class="inline-note is-danger">${icon("alert", 14)}<span>${esc(inviteError)}</span></div>` : inviteRows}
      </section>

      ${isOwner ? `<section class="modal-section">
        <div class="modal-section-head"><div><h3>桌面控制用户</h3><p class="section-caption">每台电脑只能有一个桌面控制用户，可使用远程桌面、终端、语音与浏览器能力。只有主机所有者可以设置。</p></div></div>
        <form id="host-desktop-form" class="inline-form" data-host-id="${esc(hostId)}">
          <label class="field">
            <span class="field-label">当前桌面控制用户</span>
            <select class="select" name="userId">
              ${members.map((member) => `<option value="${esc(member.userId)}" ${host.desktopControlUserId === member.userId ? "selected" : ""}>${esc(member.name || member.userId)}（${esc(roleLabel(member.role))}）</option>`).join("")}
            </select>
          </label>
          <button type="submit" class="btn btn-secondary">${icon("check", 14)}保存桌面控制用户</button>
        </form>
      </section>

      <section class="modal-section">
        <div class="modal-section-head"><div><h3>Host 凭证</h3><p class="section-caption">重新生成 hostSecret 后，旧凭证立即失效；本地 Host 需要重新登录 Gateway 领取新凭证。</p></div></div>
        <button type="button" class="btn btn-secondary btn-sm" data-action="rotate-host-secret" data-id="${esc(hostId)}" data-name="${esc(host.name)}">${icon("rotate", 14)}重新生成 hostSecret</button>
      </section>

      <section class="modal-section">
        <div class="modal-section-head"><div><h3 class="text-danger">移除主机</h3><p class="section-caption">删除主机将同时清理成员、邀请与主电脑映射；本地 Bot 与工作区文件不会删除，但该主机需重新注册才能连接。</p></div></div>
        <button type="button" class="btn btn-danger-soft btn-sm" data-action="delete-host" data-id="${esc(hostId)}" data-name="${esc(host.name)}">${icon("trash", 14)}移除这台主机</button>
      </section>` : `<div class="inline-note">${icon("info", 14)}<span>桌面控制用户、Host 凭证轮换与移除主机只允许主机所有者操作。</span></div>`}
    </div>`,
    footer: `<button type="button" class="btn btn-secondary" data-modal-close>关闭</button>`,
  });
}

/* ---------------- Operations ---------------- */

async function refreshCurrentPage(manual = false) {
  if (!S.me) return;
  const tasks = [];
  if (S.page === "overview") tasks.push(refreshUsers(), refreshSocial(), refreshHosts(), refreshOps(), refreshMetrics());
  else if (S.page === "users") tasks.push(refreshUsers(), refreshHosts());
  else if (S.page === "hosts") tasks.push(refreshHosts(), refreshUsers(), refreshMetrics());
  else if (S.page === "friends") tasks.push(refreshSocial(), refreshUsers());
  else if (S.page === "dm") {
    tasks.push(refreshSocial());
    if (S.dmConvId) tasks.push(ensureConversationMessages(S.dmConvId));
  } else if (S.page === "privacy") tasks.push(refreshPushStatus().then(() => api("/api/auth/me").then((res) => {
    if (res?.user) S.me = res.user;
    if (res?.privacy) S.privacy = res.privacy;
  }).catch(() => undefined)));
  else if (S.page === "ops") tasks.push(refreshOps(), refreshMetrics());
  await Promise.allSettled(tasks);
  if (manual) {
    render();
    if (S.errors.users || S.errors.social || S.errors.hosts || S.errors.ops || S.errors.metrics) toast("部分数据刷新失败，请稍后重试", "warning");
    else toast("已刷新当前页面", "success");
  }
}

async function createBackup() {
  try {
    const res = await api("/api/admin/backup", { method: "POST" });
    await refreshOps();
    render();
    const backup = res?.backup;
    toast(backup ? `已创建备份，包含 ${(backup.files || []).length} 个数据文件` : "备份已创建", "success", "备份完成");
  } catch (error) {
    handleActionError(error, "创建备份失败");
  }
}

/* ---------------- User actions ---------------- */

async function changeUserRole(select) {
  const userId = select.dataset.userId;
  if (!userId) return;
  const role = select.value;
  try {
    await api(`/api/auth/users/${encodeURIComponent(userId)}`, { method: "PATCH", body: { role } });
    await refreshUsers();
    render();
    toast("角色已更新", "success", userName(userId));
  } catch (error) {
    handleActionError(error, "修改角色失败");
    render();
  }
}

async function deleteUser(userId, name) {
  const ok = await confirmDialog({
    title: `删除用户 ${name}？`,
    message: "删除后该用户将无法登录，好友关系、私聊（对方仍保留历史）与主机成员关系会被清理。",
    detail: "该操作不可撤销。owner 账号与当前登录账号不能删除。",
    confirmLabel: "删除用户",
    danger: true,
  });
  if (!ok) return;
  try {
    await api(`/api/auth/users/${encodeURIComponent(userId)}`, { method: "DELETE" });
    await Promise.all([refreshUsers(), refreshHosts(), refreshSocial()]);
    render();
    toast(`已删除用户 ${name}`, "success");
  } catch (error) {
    handleActionError(error, "删除用户失败");
  }
}

/* ---------------- Host actions ---------------- */

async function revokeInvite(inviteId, hostId) {
  const ok = await confirmDialog({
    title: "撤销这条邀请？",
    message: "撤销后 token 立即失效，无法再用于加入主机。",
    confirmLabel: "撤销邀请",
    danger: true,
  });
  if (!ok) return;
  try {
    await api(`/api/host-invites/${encodeURIComponent(inviteId)}`, { method: "DELETE" });
    if (hostId) await openHostManager(hostId);
    await refreshHosts();
    render();
    toast("邀请已撤销", "success");
  } catch (error) {
    handleActionError(error, "撤销邀请失败");
  }
}

async function removeHostMember(hostId, userId, name) {
  const ok = await confirmDialog({
    title: `移除成员 ${name}？`,
    message: "移除后该用户将不能访问这台主机；如果对方是桌面控制用户，会自动回落到主机所有者。",
    detail: "主电脑仍在该主机上的成员需要先迁移主电脑，否则服务端会拒绝移除。",
    confirmLabel: "移除成员",
    danger: true,
  });
  if (!ok) return;
  try {
    await api(`/api/hosts/${encodeURIComponent(hostId)}/members/${encodeURIComponent(userId)}`, { method: "DELETE" });
    await openHostManager(hostId);
    render();
    toast(`已移除成员 ${name}`, "success");
  } catch (error) {
    handleActionError(error, "移除成员失败");
  }
}

async function rotateHostSecret(hostId, name) {
  const ok = await confirmDialog({
    title: `重新生成 ${name} 的 hostSecret？`,
    message: "旧的 Host 凭证会立即失效，正在运行的 Host 隧道会被断开；需要本地 Host 重新登录 Gateway 才能恢复连接。",
    detail: "新 secret 只显示一次。",
    confirmLabel: "重新生成",
    danger: true,
  });
  if (!ok) return;
  try {
    const res = await api(`/api/hosts/${encodeURIComponent(hostId)}/rotate-secret`, { method: "POST" });
    await refreshHosts();
    render();
    showSecretResult({
      title: "Host 凭证已轮换",
      subtitle: `${name} · 请立即更新本地 Host 的 hostSecret`,
      fields: [
        { label: "Host ID", value: res.host?.id || hostId },
        { label: "新的 hostSecret（仅显示一次）", value: res.hostSecret || "" },
      ],
      note: "旧 hostSecret 已失效；本地桌面端重新使用同一 Gateway 账号登录后会自动领取新凭证。",
      hostManagerId: hostId,
    });
  } catch (error) {
    handleActionError(error, "轮换 hostSecret 失败");
  }
}

async function deleteHost(hostId, name) {
  const host = hostById(hostId);
  const bots = host?.bots?.length || 0;
  const ok = await confirmDialog({
    title: `移除主机 ${name}？`,
    message: `将删除主机注册、成员关系、邀请记录与主电脑映射；本地 Bot 与工作区数据不会删除${bots ? `（当前上报 ${bots} 个 Bot，会从 Gateway 概览中消失）` : ""}。`,
    detail: "此操作不可撤销；重新连接需要本地 Host 重新注册并绑定。",
    confirmLabel: "移除主机",
    danger: true,
  });
  if (!ok) return;
  try {
    await api(`/api/hosts/${encodeURIComponent(hostId)}`, { method: "DELETE" });
    closeModal();
    S.activeHostModalId = "";
    await Promise.all([refreshHosts(), refreshOps()]);
    render();
    toast(`已移除主机 ${name}`, "success");
  } catch (error) {
    handleActionError(error, "移除主机失败");
  }
}

/* ---------------- Friend actions ---------------- */

async function toggleFriendPin(userId, pinned) {
  try {
    await api(`/api/friends/${encodeURIComponent(userId)}`, { method: "PATCH", body: { pinned: !pinned } });
    await refreshSocial();
    render();
    toast(pinned ? "已取消置顶" : "已置顶好友", "success");
  } catch (error) {
    handleActionError(error, "更新置顶失败");
  }
}

async function editFriendRemark(userId, current) {
  const value = await promptDialog({
    title: "设置好友备注",
    label: "备注名（留空清除）",
    value: current,
    placeholder: "例如 小王",
    maxLength: 32,
    confirmLabel: "保存备注",
  });
  if (value === null) return;
  try {
    await api(`/api/friends/${encodeURIComponent(userId)}`, { method: "PATCH", body: { remark: value || null } });
    await refreshSocial();
    render();
    toast(value ? "备注已更新" : "已清除备注", "success");
  } catch (error) {
    handleActionError(error, "保存备注失败");
  }
}

async function blockFriend(userId, name) {
  const ok = await confirmDialog({
    title: `拉黑 ${name}？`,
    message: "拉黑会同时解除好友关系、撤回待处理请求并阻止私聊；之后可在「黑名单」中解除。",
    confirmLabel: "拉黑",
    danger: true,
  });
  if (!ok) return;
  try {
    await api("/api/friends/blocks", { method: "POST", body: { userId } });
    await refreshSocial();
    render();
    toast(`已拉黑 ${name}`, "success");
  } catch (error) {
    handleActionError(error, "拉黑失败");
  }
}

async function removeFriend(userId, name) {
  const ok = await confirmDialog({
    title: `删除好友 ${name}？`,
    message: "删除后双方不再保持好友关系；已有私聊历史仍保存在 Gateway 中。",
    confirmLabel: "删除好友",
    danger: true,
  });
  if (!ok) return;
  try {
    await api(`/api/friends/${encodeURIComponent(userId)}`, { method: "DELETE" });
    await refreshSocial();
    render();
    toast(`已删除好友 ${name}`, "success");
  } catch (error) {
    handleActionError(error, "删除好友失败");
  }
}

async function openFriendDm(userId) {
  try {
    const existing = S.conversations.find((conv) => (conv.participants || []).some((p) => p.id === userId));
    let convId = existing?.id;
    if (!convId) {
      const created = await api("/api/dm/conversations", { method: "POST", body: { userId } });
      convId = created?.conversation?.id;
      await refreshSocial();
    }
    if (convId) navigate("dm", convId);
  } catch (error) {
    handleActionError(error, "无法打开私聊");
  }
}

async function handleRequestAction(requestId, action) {
  try {
    await api(`/api/friends/requests/${encodeURIComponent(requestId)}/${action}`, { method: "POST" });
    await refreshSocial();
    render();
    toast(action === "accept" ? "已接受好友请求" : action === "reject" ? "已拒绝好友请求" : "已撤回好友请求", "success");
  } catch (error) {
    handleActionError(error, "处理好友请求失败");
  }
}

async function unblockUser(userId, name) {
  const ok = await confirmDialog({
    title: `解除拉黑 ${name}？`,
    message: "解除后对方可以重新向你发送好友请求（受隐私设置限制）。",
    confirmLabel: "解除拉黑",
  });
  if (!ok) return;
  try {
    await api(`/api/friends/blocks/${encodeURIComponent(userId)}`, { method: "DELETE" });
    await refreshSocial();
    render();
    toast(`已解除对 ${name} 的拉黑`, "success");
  } catch (error) {
    handleActionError(error, "解除拉黑失败");
  }
}

async function editGroup(groupId, current) {
  const value = await promptDialog({
    title: "重命名好友分组",
    label: "分组名称",
    value: current,
    maxLength: 24,
    confirmLabel: "保存名称",
  });
  if (value === null) return;
  if (!value) {
    toast("分组名称不能为空", "warning");
    return;
  }
  try {
    await api(`/api/friend-groups/${encodeURIComponent(groupId)}`, { method: "PATCH", body: { name: value } });
    await refreshSocial();
    render();
    toast("分组已重命名", "success");
  } catch (error) {
    handleActionError(error, "重命名分组失败");
  }
}

async function deleteGroup(groupId, name) {
  const ok = await confirmDialog({
    title: `删除分组 ${name}？`,
    message: "分组内的好友会回到「未分组」，好友关系与私聊不会受影响。",
    confirmLabel: "删除分组",
    danger: true,
  });
  if (!ok) return;
  try {
    await api(`/api/friend-groups/${encodeURIComponent(groupId)}`, { method: "DELETE" });
    await refreshSocial();
    render();
    toast(`已删除分组 ${name}`, "success");
  } catch (error) {
    handleActionError(error, "删除分组失败");
  }
}

async function moveGroup(groupId, dir) {
  const groups = [...S.groups].sort((a, b) => a.order - b.order || a.createdAt - b.createdAt);
  const index = groups.findIndex((group) => group.id === groupId);
  const target = index + dir;
  if (index < 0 || target < 0 || target >= groups.length) return;
  const next = [...groups];
  [next[index], next[target]] = [next[target], next[index]];
  try {
    await api("/api/friend-groups/reorder", { method: "POST", body: { groupIds: next.map((group) => group.id) } });
    await refreshSocial();
    render();
  } catch (error) {
    handleActionError(error, "调整分组顺序失败");
  }
}

/* ---------------- DM actions ---------------- */

function mergeMessages(first, second) {
  const map = new Map();
  for (const message of [...(first || []), ...(second || [])]) {
    if (message && message.id) map.set(message.id, message);
  }
  return [...map.values()].sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0) || String(a.id).localeCompare(String(b.id)));
}

async function ensureConversationMessages(convId) {
  if (!convId) return;
  if (S.messagesConvId !== convId) {
    S.messages = [];
    S.messagesHasMore = false;
    S.messagesConvId = convId;
  }
  S.dmConvError = "";
  try {
    const res = await api(`/api/dm/conversations/${encodeURIComponent(convId)}/messages?limit=50`);
    const existing = S.messagesConvId === convId ? S.messages : [];
    S.messages = mergeMessages(existing, res?.messages || []);
    S.messagesHasMore = existing.length > 0 ? Boolean(S.messagesHasMore || res?.hasMore) : Boolean(res?.hasMore);
    S.messagesConvId = convId;
    S.scrollToBottom = true;
    const conv = S.conversations.find((entry) => entry.id === convId);
    if (conv && conv.unread > 0) {
      try {
        const updated = await api(`/api/dm/conversations/${encodeURIComponent(convId)}/read`, { method: "POST", body: {} });
        if (updated?.conversation) {
          S.conversations = S.conversations.map((entry) => (entry.id === convId ? updated.conversation : entry));
        } else {
          S.conversations = S.conversations.map((entry) => (entry.id === convId ? { ...entry, unread: 0 } : entry));
        }
      } catch {
        // 已读失败不影响查看消息
      }
    }
  } catch (error) {
    if (error?.status === 401) {
      showLoginScreen("登录已过期，请重新登录");
      return;
    }
    S.dmConvError = error instanceof Error ? error.message : String(error);
  }
}

async function loadEarlierMessages() {
  if (S.messagesLoading || !S.messagesHasMore || !S.messages[0] || !S.dmConvId) return;
  S.messagesLoading = true;
  const scroll = root.querySelector(".message-scroll");
  const height = scroll ? scroll.scrollHeight : 0;
  const top = scroll ? scroll.scrollTop : 0;
  render();
  try {
    const first = S.messages[0];
    const res = await api(`/api/dm/conversations/${encodeURIComponent(S.dmConvId)}/messages?limit=50&before=${encodeURIComponent(first.createdAt)}`);
    S.messages = mergeMessages(res?.messages || [], S.messages);
    S.messagesHasMore = Boolean(res?.hasMore);
    S.scrollAdjust = { height, top };
  } catch (error) {
    S.messagesLoading = false;
    handleActionError(error, "加载更早消息失败");
    render();
    return;
  }
  S.messagesLoading = false;
  S.scrollToBottom = false;
  render();
}

async function toggleAllowBotReplies(convId, current) {
  try {
    const updated = await api(`/api/dm/conversations/${encodeURIComponent(convId)}/bot-policy`, {
      method: "PATCH",
      body: { allowBotReplies: !current },
    });
    if (updated?.conversation) {
      S.conversations = S.conversations.map((conv) => (conv.id === convId ? updated.conversation : conv));
    }
    render();
    toast(!current ? "已允许对方 Bot 回复我" : "已关闭对方 Bot 回复", "success");
  } catch (error) {
    handleActionError(error, "更新 Bot 授权失败");
  }
}

async function sendDraft(draftId) {
  const draft = S.drafts.find((entry) => entry.message.id === draftId);
  if (!draft) return;
  const convId = draft.conversationId;
  try {
    S.dmSending = true;
    await api(`/api/dm/conversations/${encodeURIComponent(convId)}/messages`, {
      method: "POST",
      body: { content: draft.message.content, clientMessageId: "gw-draft-" + draftId },
    });
    S.drafts = S.drafts.filter((entry) => entry.message.id !== draftId);
    S.dmSending = false;
    S.scrollToBottom = true;
    await refreshSocial();
    await ensureConversationMessages(convId);
    render();
    toast("草稿已作为你的消息发送", "success");
  } catch (error) {
    S.dmSending = false;
    handleActionError(error, "发送草稿失败");
    render();
  }
}

function useDraft(draftId) {
  const draft = S.drafts.find((entry) => entry.message.id === draftId);
  if (!draft) return;
  S.dmDraft = draft.message.content;
  S.drafts = S.drafts.filter((entry) => entry.message.id !== draftId);
  focusAfterRender = "dm-composer";
  S.scrollToBottom = true;
  render();
}

function dismissDraft(draftId) {
  S.drafts = S.drafts.filter((entry) => entry.message.id !== draftId);
  render();
}

/* ---------------- SSE / polling ---------------- */

function connectEvents() {
  if (sse) {
    sse.close();
    sse = null;
  }
  if (typeof EventSource === "undefined") return;
  sse = new EventSource("/api/events");
  const schedule = (fn) => {
    if (sseTimer) clearTimeout(sseTimer);
    sseTimer = setTimeout(() => {
      sseTimer = null;
      void fn().catch(() => undefined);
    }, 100);
  };
  const reloadSocial = () =>
    schedule(async () => {
      if (!S.me) return;
      await refreshSocial();
      if (S.page === "dm" && S.dmConvId) await ensureConversationMessages(S.dmConvId);
      if (S.me && !(S.page === "friends" && S.friendsTab === "qr" && qrScanner)) render();
    });
  for (const name of ["friend.request", "friend.accepted", "friend.removed", "friend.blocked", "friend.presence"]) {
    sse.addEventListener(name, reloadSocial);
  }
  for (const name of ["dm.message", "dm.read"]) {
    sse.addEventListener(name, () => {
      schedule(async () => {
        if (!S.me) return;
        await refreshSocial();
        if (S.page === "dm" && S.dmConvId) {
          S.scrollToBottom = true;
          await ensureConversationMessages(S.dmConvId);
        }
        if (S.me) render();
      });
    });
  }
  for (const name of ["host.invited", "host.member.changed"]) {
    sse.addEventListener(name, () =>
      schedule(async () => {
        if (!S.me) return;
        await refreshHosts();
        if (S.me && !(S.page === "friends" && S.friendsTab === "qr" && qrScanner)) render();
      }),
    );
  }
  sse.addEventListener("dm.bot_draft", (event) => {
    if (!S.me) return;
    try {
      const payload = JSON.parse(event.data);
      const message = payload?.message;
      const conversationId = payload?.conversationId;
      if (!conversationId || !message?.id || !message?.content) return;
      if (!S.drafts.some((entry) => entry.message.id === message.id)) {
        S.drafts.push({ conversationId, message, receivedAt: Date.now() });
      }
      toast(String(message.content).slice(0, 100), "success", "收到主 Bot 私聊草稿");
      if (S.page === "dm") {
        S.scrollToBottom = S.dmConvId === conversationId;
        render();
      }
    } catch {
      // ignore malformed event
    }
  });
}

function startPolling() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = setInterval(() => {
    if (!S.me || document.hidden) return;
    if (document.querySelector(".modal-backdrop")) return;
    if (!["overview", "hosts", "ops"].includes(S.page)) return;
    void (async () => {
      if (S.page === "overview") await Promise.allSettled([refreshHosts(), refreshOps(), refreshMetrics(), refreshUsers(), refreshSocial()]);
      else if (S.page === "hosts") await Promise.allSettled([refreshHosts(), refreshMetrics()]);
      else if (S.page === "ops") await Promise.allSettled([refreshOps(), refreshMetrics()]);
      if (S.me && S.page !== "privacy" && !document.querySelector(".modal-backdrop")) render();
    })();
  }, 15_000);
}

async function onRouteChange() {
  if (!S.me) return;
  stopFriendScan();
  const route = parseRoute();
  const wasDm = S.page === "dm";
  const previousConv = S.dmConvId;
  S.page = route.page;
  S.dmConvId = route.page === "dm" ? route.param : "";
  S.mobileNavOpen = false;
  if (S.page === "dm") {
    if (S.dmConvId && (S.dmConvId !== previousConv || S.messagesConvId !== S.dmConvId || !wasDm)) {
      await ensureConversationMessages(S.dmConvId);
    } else if (!S.dmConvId) {
      S.messages = [];
      S.messagesConvId = "";
      S.dmConvError = "";
    }
  }
  render();
}

/* ---------------- Auth flow ---------------- */

async function loadMeAndEnter() {
  stopTimers();
  closeModal(false);
  const health = S.health;
  const meRes = await api("/api/auth/me");
  if (!isPortalAdmin(meRes.user)) {
    showLoginScreen("当前账号不是 admin 管理员，请使用 admin 账号登录");
    return;
  }
  resetState();
  S.health = health || S.health;
  S.me = meRes.user;
  S.privacy = meRes.privacy;
  root.innerHTML = `<div class="boot-screen"><span class="boot-mark">${brandMark(30)}</span><span>正在加载 Gateway 数据…</span></div>`;
  await refreshAll();
  const route = parseRoute();
  S.page = route.page;
  S.dmConvId = route.page === "dm" ? route.param : "";
  if (S.page === "dm" && S.dmConvId) await ensureConversationMessages(S.dmConvId);
  connectEvents();
  startPolling();
  render();
}

async function init() {
  resetState();
  try {
    S.health = await api("/api/health");
  } catch {
    S.health = { version: "0.0.10" };
  }
  if (S.health?.needsBootstrap) {
    renderBootstrapScreen();
    return;
  }
  try {
    await loadMeAndEnter();
  } catch (error) {
    if (error?.status === 401) showLoginScreen();
    else if (error?.status === 403) showLoginScreen("当前账号不是 admin 管理员，请使用 admin 账号登录");
    else showLoginScreen(error instanceof Error ? error.message : "无法连接 Gateway");
  }
}

/* ---------------- Event delegation ---------------- */

const clickActions = {
  theme: () => {
    cycleThemeMode();
  },
  navigate: (el) => {
    navigate(el.dataset.page || "overview", el.dataset.param || "");
  },
  "nav-toggle": () => {
    S.mobileNavOpen = !S.mobileNavOpen;
    render();
  },
  "nav-close": () => {
    S.mobileNavOpen = false;
    render();
  },
  refresh: async () => {
    await refreshCurrentPage(true);
  },
  logout: async () => {
    const ok = await confirmDialog({
      title: "退出管理后台？",
      message: "退出后需要重新使用 admin 账号和密码登录。",
      confirmLabel: "退出登录",
    });
    if (!ok) return;
    try {
      await api("/api/auth/logout", { method: "POST" });
    } catch {
      // ignore
    }
    showLoginScreen();
  },
  copy: async (el) => {
    await copyText(el.dataset.copy || "");
  },
  "create-user": () => openCreateUserModal(),
  "reset-password": (el) => openResetPasswordModal(el.dataset.id, el.dataset.name),
  "delete-user": (el) => deleteUser(el.dataset.id, el.dataset.name),
  "register-host": () => openRegisterHostModal(),
  "accept-invite": () => openAcceptInviteModal(),
  "manage-host": (el) => openHostManager(el.dataset.id),
  "revoke-invite": (el) => revokeInvite(el.dataset.inviteId, el.dataset.hostId),
  "remove-member": (el) => removeHostMember(el.dataset.hostId, el.dataset.userId, el.dataset.name),
  "rotate-host-secret": (el) => rotateHostSecret(el.dataset.id, el.dataset.name),
  "delete-host": (el) => deleteHost(el.dataset.id, el.dataset.name),
  "reopen-host": async (el) => {
    const id = el.dataset.id;
    closeModal();
    await openHostManager(id);
    render();
  },
  "result-done": () => {
    closeModal();
  },
  "friends-tab": (el) => {
    openFriendsTab(el.dataset.tab || "list");
  },
  "qr-refresh": () => {
    void loadFriendQr();
  },
  "qr-scan-start": () => {
    void startFriendScan();
  },
  "qr-scan-stop": () => {
    stopFriendScan();
    setQrScanStatus("已停止扫码。可以重新开启摄像头，或上传二维码图片。");
  },
  "friend-pin": (el) => toggleFriendPin(el.dataset.id, el.dataset.pinned === "1"),
  "friend-remark": (el) => editFriendRemark(el.dataset.id, el.dataset.value || ""),
  "friend-dm": (el) => openFriendDm(el.dataset.id),
  "friend-block": (el) => blockFriend(el.dataset.id, el.dataset.name),
  "friend-remove": (el) => removeFriend(el.dataset.id, el.dataset.name),
  "request-accept": (el) => handleRequestAction(el.dataset.id, "accept"),
  "request-reject": (el) => handleRequestAction(el.dataset.id, "reject"),
  "request-cancel": (el) => handleRequestAction(el.dataset.id, "cancel"),
  "unblock-user": (el) => unblockUser(el.dataset.id, el.dataset.name),
  "group-edit": (el) => editGroup(el.dataset.id, el.dataset.name),
  "group-delete": (el) => deleteGroup(el.dataset.id, el.dataset.name),
  "group-move": (el) => moveGroup(el.dataset.id, Number(el.dataset.dir)),
  "open-conv": (el) => navigate("dm", el.dataset.id),
  "dm-back": () => navigate("dm"),
  "dm-load-more": () => loadEarlierMessages(),
  "dm-draft-send": (el) => sendDraft(el.dataset.id),
  "dm-draft-use": (el) => useDraft(el.dataset.id),
  "dm-dismiss-draft": (el) => dismissDraft(el.dataset.id),
  "toggle-dm-allow-bot": (el) => toggleAllowBotReplies(el.dataset.convId, el.getAttribute("aria-checked") === "true"),
  "toggle-password": (el) => {
    const selector = el.dataset.passwordTarget;
    const input = selector ? document.querySelector(selector) : el.closest(".input-wrap")?.querySelector("input");
    if (!(input instanceof HTMLInputElement)) return;
    const showing = input.type === "text";
    input.type = showing ? "password" : "text";
    el.innerHTML = icon(showing ? "eye" : "eyeOff", 14);
    el.setAttribute("aria-label", showing ? "显示密码" : "隐藏密码");
  },
  "privacy-toggle": (el) => {
    const next = el.getAttribute("aria-checked") !== "true";
    el.setAttribute("aria-checked", next ? "true" : "false");
  },
  "create-backup": () => createBackup(),
  "toggle-transport": () => setTransportEnabled(!transportMasterEnabled()),
  "change-password": () => openChangePasswordModal(),
};

document.addEventListener("click", async (event) => {
  const el = event.target instanceof Element ? event.target.closest("[data-action]") : null;
  if (!el) return;
  const action = el.dataset.action;
  const handler = clickActions[action];
  if (!handler) return;
  if (el instanceof HTMLButtonElement && el.disabled) return;
  try {
    await handler(el, event);
  } catch (error) {
    handleActionError(error);
  }
});

document.addEventListener("compositionstart", (event) => {
  if (event.target instanceof Element && event.target.hasAttribute("data-filter")) composing = true;
});
document.addEventListener("compositionend", (event) => {
  if (event.target instanceof Element && event.target.hasAttribute("data-filter")) {
    composing = false;
    applyFilterInput(event.target);
  }
});

function applyFilterInput(el) {
  if (!(el instanceof HTMLInputElement)) return;
  const filter = el.dataset.filter;
  if (filter === "users") S.userFilter = el.value;
  else if (filter === "hosts") S.hostFilter = el.value;
  else if (filter === "friends") S.friendFilter = el.value;
  else if (filter === "convs") S.convFilter = el.value;
  else return;
  render();
}

document.addEventListener("input", (event) => {
  const el = event.target;
  if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)) return;
  if (el.dataset.filter) {
    if (!composing) applyFilterInput(el);
    return;
  }
  if (el.id === "dm-input") {
    S.dmDraft = el.value;
    el.style.height = "auto";
    el.style.height = Math.min(120, Math.max(38, el.scrollHeight)) + "px";
  }
});

document.addEventListener("keydown", (event) => {
  const el = event.target;
  if (!(el instanceof HTMLTextAreaElement) || el.id !== "dm-input") return;
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing && !composing) {
    event.preventDefault();
    const form = el.closest("form");
    if (form) form.requestSubmit();
  }
});

document.addEventListener("change", async (event) => {
  const el = event.target;
  if (el instanceof HTMLInputElement && el.id === "qr-upload-input") {
    const file = el.files?.[0];
    if (file) await handleQrUpload(file);
    return;
  }
  if (!(el instanceof HTMLSelectElement)) return;
  const change = el.dataset.change;
  try {
    if (change === "user-role") {
      await changeUserRole(el);
      return;
    }
    if (change === "friend-group") {
      const userId = el.dataset.id;
      await api(`/api/friends/${encodeURIComponent(userId)}`, { method: "PATCH", body: { groupId: el.value || null } });
      await refreshSocial();
      render();
      return;
    }
    if (change === "host-member-role") {
      const hostId = el.dataset.hostId;
      const userId = el.dataset.userId;
      if (!hostId || !userId) return;
      await api(`/api/hosts/${encodeURIComponent(hostId)}/members/${encodeURIComponent(userId)}`, { method: "PATCH", body: { role: el.value } });
      await openHostManager(hostId);
      render();
      toast("成员角色已更新", "success");
      return;
    }
    if (change === "dm-bot-mode") {
      const convId = el.dataset.convId;
      if (!convId) return;
      const updated = await api(`/api/dm/conversations/${encodeURIComponent(convId)}/bot-policy`, { method: "PATCH", body: { mode: el.value } });
      if (updated?.conversation) {
        S.conversations = S.conversations.map((conv) => (conv.id === convId ? updated.conversation : conv));
      }
      render();
      toast("主 Bot 授权已更新", "success");
    }
  } catch (error) {
    handleActionError(error);
    render();
  }
});

document.addEventListener("submit", async (event) => {
  const form = event.target;
  if (!(form instanceof HTMLFormElement)) return;
  const id = form.getAttribute("id") || "";
  if (!id) return;
  if (id === "login-form") {
    event.preventDefault();
    await submitLoginForm(form);
    return;
  }
  if (id === "bootstrap-form") {
    event.preventDefault();
    await submitBootstrapForm(form);
    return;
  }
  const data = new FormData(form);
  try {
    if (id === "create-user-form") {
      event.preventDefault();
      const username = String(data.get("username") || "").trim();
      const password = String(data.get("password") || "");
      const confirm = String(data.get("confirm") || "");
      const role = String(data.get("role") || "member");
      if (!username) throw new Error("请输入用户名");
      if (password.length < 6) throw new Error("密码至少 6 位");
      if (password !== confirm) throw new Error("两次输入的密码不一致");
      await api("/api/auth/users", { method: "POST", body: { username, password, role } });
      closeModal();
      await Promise.all([refreshUsers(), refreshHosts()]);
      render();
      toast(`用户 ${username} 已创建`, "success");
      return;
    }
    if (id === "reset-password-form") {
      event.preventDefault();
      const password = String(data.get("password") || "");
      const confirm = String(data.get("confirm") || "");
      if (password.length < 6) throw new Error("密码至少 6 位");
      if (password !== confirm) throw new Error("两次输入的密码不一致");
      const userId = form.dataset.userId || "";
      const name = form.dataset.userName || "";
      await api(`/api/auth/users/${encodeURIComponent(userId)}/reset-password`, { method: "POST", body: { password } });
      closeModal();
      if (userId === S.me.id) {
        showLoginScreen("密码已重置，请重新登录");
        return;
      }
      await Promise.all([refreshUsers(), refreshHosts()]);
      render();
      toast(`已重置 ${name} 的密码，旧会话和 Host 凭证已失效`, "success");
      return;
    }
    if (id === "change-password-form") {
      event.preventDefault();
      const oldPassword = String(data.get("oldPassword") || "");
      const newPassword = String(data.get("newPassword") || "");
      const confirm = String(data.get("confirm") || "");
      if (newPassword.length < 6) throw new Error("新密码至少 6 位");
      if (newPassword !== confirm) throw new Error("两次输入的新密码不一致");
      await api("/api/auth/change-password", { method: "POST", body: { oldPassword, newPassword } });
      closeModal();
      showLoginScreen("密码已修改，请重新登录");
      return;
    }
    if (id === "register-host-form") {
      event.preventDefault();
      const name = String(data.get("name") || "").trim();
      const platform = String(data.get("platform") || "win32");
      const customId = String(data.get("id") || "").trim();
      const endpoint = String(data.get("endpoint") || "").trim();
      const makeHome = form.querySelector('[name="makeHome"]')?.checked === true;
      if (!name) throw new Error("请输入电脑名称");
      const res = await api("/api/hosts", {
        method: "POST",
        body: {
          name,
          platform,
          ...(customId ? { id: customId } : {}),
          ...(endpoint ? { endpoint } : {}),
          ...(makeHome ? { makeHome: true } : {}),
        },
      });
      await Promise.all([refreshHosts(), refreshUsers()]);
      render();
      showSecretResult({
        title: "主机已注册",
        subtitle: `${res.host?.name || name} · 请保存一次性 Host 凭证`,
        fields: [
          { label: "Host ID", value: res.host?.id || customId || "" },
          { label: "hostSecret（仅显示一次）", value: res.hostSecret || "" },
        ],
        note: "请将 Host ID 与 hostSecret 填入本地 Host 配置（或环境变量 HL_GATEWAY_HOST_ID / HL_GATEWAY_HOST_SECRET）。离开此窗口后不会再显示 secret。",
      });
      return;
    }
    if (id === "accept-invite-form") {
      event.preventDefault();
      const tokenValue = String(data.get("token") || "").trim();
      if (!tokenValue) throw new Error("请输入邀请 token");
      const res = await api(`/api/host-invites/${encodeURIComponent(tokenValue)}/accept`, { method: "POST" });
      closeModal();
      await refreshHosts();
      render();
      toast(`已加入主机「${res.host?.name || res.host?.id || "主机"}」`, "success");
      return;
    }
    if (id === "host-edit-form") {
      event.preventDefault();
      const hostId = form.dataset.hostId || "";
      const name = String(data.get("name") || "").trim();
      const endpoint = String(data.get("endpoint") || "").trim();
      if (!name) throw new Error("电脑名称不能为空");
      await api(`/api/hosts/${encodeURIComponent(hostId)}`, { method: "PATCH", body: { name, endpoint } });
      await openHostManager(hostId);
      render();
      toast("主机信息已更新", "success");
      return;
    }
    if (id === "invite-create-form") {
      event.preventDefault();
      const hostId = form.dataset.hostId || "";
      const role = String(data.get("role") || "member");
      const expiresInMs = Number(data.get("expires") || 86400000);
      const res = await api(`/api/hosts/${encodeURIComponent(hostId)}/invites`, { method: "POST", body: { role, expiresInMs } });
      await refreshHosts();
      render();
      const invite = res.invite || {};
      showSecretResult({
        title: "主机邀请已生成",
        subtitle: `${roleLabel(invite.role || role)} · ${hostById(hostId)?.name || hostId}`,
        fields: [
          { label: "一次性邀请 token（仅显示一次）", value: invite.token || "" },
          { label: "有效期至", value: formatDateTime(invite.expiresAt) },
        ],
        note: "请把 token 发给好友，让对方在「电脑与 Bot → 接受邀请」中输入。关闭窗口后无法再次查看 token。",
        hostManagerId: hostId,
      });
      return;
    }
    if (id === "host-desktop-form") {
      event.preventDefault();
      const hostId = form.dataset.hostId || "";
      const userId = String(data.get("userId") || "").trim();
      if (!userId) throw new Error("请选择桌面控制用户");
      await api(`/api/hosts/${encodeURIComponent(hostId)}/desktop-control`, { method: "POST", body: { userId } });
      await openHostManager(hostId);
      render();
      toast("桌面控制用户已更新", "success");
      return;
    }
    if (id === "friend-search-form") {
      event.preventDefault();
      const handle = String(data.get("handle") || "").trim().replace(/^@/, "");
      if (!handle) return;
      S.friendSearch = { handle, loading: true, result: null, error: "" };
      render();
      focusAfterRender = "friend-search";
      try {
        const res = await api(`/api/users/search?handle=${encodeURIComponent(handle)}`);
        S.friendSearch = { handle, loading: false, result: res.user || null, error: "" };
      } catch (error) {
        S.friendSearch = { handle, loading: false, result: null, error: error instanceof Error ? error.message : String(error) };
      }
      render();
      return;
    }
    if (id === "friend-add-form") {
      event.preventDefault();
      const handle = form.dataset.handle || "";
      const message = String(data.get("message") || "").trim();
      if (!handle) return;
      const res = await api("/api/friends/requests", { method: "POST", body: { handle, ...(message ? { message } : {}) } });
      S.friendSearch = { handle: "", loading: false, result: null, error: "" };
      await refreshSocial();
      if (res.autoAccepted) {
        S.friendsTab = "list";
        render();
        toast("对方此前已向你发送请求，已直接成为好友", "success");
      } else {
        S.friendsTab = "requests";
        render();
        toast("好友请求已发送，等待对方处理", "success");
      }
      return;
    }
    if (id === "qr-manual-form") {
      event.preventDefault();
      const code = String(data.get("code") || "").trim();
      if (!code) throw new Error("请输入邀请口令或二维码内容");
      await acceptFriendInviteByCode(code);
      return;
    }
    if (id === "friend-group-create-form") {
      event.preventDefault();
      const name = String(data.get("name") || "").trim();
      if (!name) throw new Error("分组名称不能为空");
      await api("/api/friend-groups", { method: "POST", body: { name } });
      await refreshSocial();
      render();
      toast(`分组 ${name} 已创建`, "success");
      return;
    }
    if (id === "privacy-form") {
      event.preventDefault();
      const searchableToggle = form.querySelector('[data-privacy-toggle="searchableByHandle"]');
      const onlineToggle = form.querySelector('[data-privacy-toggle="showOnline"]');
      const body = {
        searchableByHandle: searchableToggle?.getAttribute("aria-checked") === "true",
        showOnline: onlineToggle?.getAttribute("aria-checked") === "true",
        requestPolicy: String(data.get("requestPolicy") || "everyone"),
      };
      const res = await api("/api/me/privacy", { method: "PATCH", body });
      if (res?.privacy) S.privacy = res.privacy;
      render();
      toast("隐私设置已保存", "success");
      return;
    }
    if (id === "dm-send-form") {
      event.preventDefault();
      const content = String(S.dmDraft || data.get("content") || "").trim();
      if (!content) return;
      if (!S.dmConvId) return;
      if (content.length > 4000) {
        toast("单条消息不能超过 4000 字符", "warning");
        return;
      }
      if (S.dmSending) return;
      S.dmSending = true;
      render();
      try {
        await api(`/api/dm/conversations/${encodeURIComponent(S.dmConvId)}/messages`, {
          method: "POST",
          body: {
            content,
            clientMessageId: "gw-" + Date.now() + "-" + Math.random().toString(36).slice(2, 8),
          },
        });
        S.dmDraft = "";
        S.dmSending = false;
        S.scrollToBottom = true;
        await refreshSocial();
        await ensureConversationMessages(S.dmConvId);
        render();
        const input = root.querySelector("#dm-input");
        if (input instanceof HTMLTextAreaElement) input.style.height = "38px";
      } catch (error) {
        S.dmSending = false;
        handleActionError(error, "发送消息失败");
        render();
      }
    }
  } catch (error) {
    handleActionError(error, "操作失败");
    if (id === "friend-search-form") {
      S.friendSearch = { ...S.friendSearch, loading: false };
      render();
    }
  }
});

window.addEventListener("hashchange", () => {
  if (!S.me) return;
  void onRouteChange();
});

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && S.mobileNavOpen) {
    S.mobileNavOpen = false;
    render();
  }
});

void init();

import { brandMark, icon } from "./icons.js";
import { cycleThemeMode, esc, syncThemeUi, toast } from "./ui.js";

const root = document.getElementById("entry-root");
let pollTimer = null;
let currentView = "";
let currentSignature = "";
let loginBusy = false;
let selectBusyId = "";
let loginError = "";

hydrateIcons();
syncThemeUi();
bindGlobal();

function hydrateIcons() {
  document.querySelectorAll("[data-icon]").forEach((el) => {
    if (el.dataset.iconReady) return;
    el.innerHTML = icon(el.dataset.icon, Number(el.dataset.size || 16));
    el.dataset.iconReady = "1";
  });
}

function bindGlobal() {
  document.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target.closest("[data-entry-action]") : null;
    if (!target) return;
    const action = target.dataset.entryAction;
    if (action === "theme") {
      cycleThemeMode();
      return;
    }
    if (action === "toggle-password") {
      const input = document.getElementById("password");
      if (!input) return;
      const showing = input.type === "text";
      input.type = showing ? "password" : "text";
      target.innerHTML = icon(showing ? "eye" : "eyeOff", 15);
      target.setAttribute("aria-label", showing ? "显示密码" : "隐藏密码");
      return;
    }
    if (action === "logout") {
      void logout();
      return;
    }
    if (action === "retry") {
      stopPolling();
      void loadState();
      return;
    }
    if (action === "select-host") {
      const hostId = target.dataset.hostId || "";
      if (hostId && !selectBusyId) void selectHost(hostId, target);
      return;
    }
  });

  document.addEventListener("submit", (event) => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement)) return;
    if (form.id === "entry-login-form") {
      event.preventDefault();
      void submitLogin(form);
    }
  });
}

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

function cardBrand() {
  return `<div class="entry-card-brand">${brandMark(30)}<div class="brand-text"><span class="brand-name">HL Agents</span><span class="brand-sub">Gateway 入口</span></div></div>`;
}

function stopPolling() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

function setCard(inner) {
  root.innerHTML = cardBrand() + inner;
  hydrateIcons();
}

function renderLogin(message = "") {
  stopPolling();
  currentView = "login";
  currentSignature = `login:${message}`;
  loginError = message;
  loginBusy = false;
  setCard(`<div class="entry-view">
    <h2>登录你的 Bot 界面</h2>
    <p class="entry-sub">使用 Gateway 账号登录。登录后会检查你的电脑是否在线，再进入 Bot 工作台。</p>
    <form id="entry-login-form" class="entry-form" novalidate>
      <label class="field">
        <span class="field-label">用户名</span>
        <input class="input" id="username" name="username" autocomplete="username" spellcheck="false" placeholder="你的 Gateway 用户名" required />
      </label>
      <label class="field">
        <span class="field-label">密码</span>
        <span class="input-wrap has-right">
          <input class="input" id="password" name="password" type="password" autocomplete="current-password" placeholder="密码" required />
          <button type="button" class="input-icon-right" data-entry-action="toggle-password" aria-label="显示密码" title="显示/隐藏密码">${icon("eye", 15)}</button>
        </span>
      </label>
      <div id="login-error" class="form-error" role="alert" ${message ? "" : "hidden"}>${icon("alert", 14)}<span>${esc(message)}</span></div>
      <button id="login-submit" type="submit" class="btn btn-primary btn-block">登录</button>
    </form>
    <p class="entry-foot">账号由 Gateway 管理员创建；登录后需要你的电脑在线才能连接。<br />遇到账号锁定或无法登录，请联系管理员在后台重置密码。</p>
  </div>`);
  const username = document.getElementById("username");
  if (username) username.focus();
}

function showLoginError(message) {
  loginError = message || "";
  const box = document.getElementById("login-error");
  if (!box) {
    renderLogin(message);
    return;
  }
  box.hidden = !message;
  const span = box.querySelector("span");
  if (span) span.textContent = message;
}

async function submitLogin(form) {
  if (loginBusy) return;
  const username = form.querySelector("#username")?.value.trim() || "";
  const password = form.querySelector("#password")?.value || "";
  if (!username || !password) {
    showLoginError("请输入用户名和密码");
    return;
  }
  loginBusy = true;
  showLoginError("");
  const button = document.getElementById("login-submit");
  if (button) {
    button.disabled = true;
    button.innerHTML = `<span class="spinner"></span>登录中…`;
  }
  try {
    const state = await api("/portal-api/login", {
      method: "POST",
      body: { username, password },
    });
    loginBusy = false;
    const passwordInput = document.getElementById("password");
    if (passwordInput) passwordInput.value = "";
    routeState(state);
  } catch (error) {
    loginBusy = false;
    if (button) {
      button.disabled = false;
      button.textContent = "登录";
    }
    showLoginError(error instanceof Error ? error.message : String(error));
  }
}

function hostRoleText(host) {
  if (host.role === "owner") return "我的电脑";
  if (host.role === "admin") return "共享电脑 · 管理员";
  if (host.role === "viewer") return "共享电脑 · 只读";
  return "共享电脑 · 成员";
}

function renderWaiting(state) {
  currentView = "waiting";
  const hosts = Array.isArray(state?.hosts) ? state.hosts : [];
  const known = hosts.find((host) => host.isHome) || hosts[0] || null;
  const user = state?.user || null;
  const traffic = Boolean(state?.trafficLimited);
  const sig = JSON.stringify({ traffic, host: known?.id, name: known?.name, online: known?.online, user: user?.name });
  const card = `<div class="entry-view wait-card">
    <div class="wait-icon ${traffic ? "is-traffic" : ""}">${icon(traffic ? "alert" : "clock", 20)}</div>
    <h2>${traffic ? "今日中转流量已达上限" : "需要电脑登录才能连接"}</h2>
    <p class="wait-detail" id="wait-detail">${
      traffic
        ? "今日 Gateway 中转流量已达保护上限。请明天再试，或直接回到电脑本地使用桌面端；管理员可在 Gateway 后台查看今日流量。"
        : known && known.name
          ? `你的电脑「${esc(known.name)}」当前离线。请在电脑上启动 HL Agents，并用同一个 Gateway 账号登录；电脑在线后这里会自动进入。`
          : "这个账号还没有登录绑定过电脑。请先在自己的电脑上启动 HL Agents，并用同一个 Gateway 账号登录绑定。"
    }</p>
    ${user ? `<span class="wait-account"><span class="status-dot is-accent"></span>当前账号：${esc(user.name)}</span>` : ""}
    <div class="wait-polling"><span class="status-dot ${traffic ? "is-offline" : "is-pulse"}"></span><span>${traffic ? "页面会自动检查流量状态是否恢复" : "正在等待电脑上线，无需刷新页面"}</span></div>
    <div class="wait-actions">
      <button type="button" class="btn btn-secondary" data-entry-action="retry">${icon("refresh", 14)}立即检查</button>
      <button type="button" class="btn btn-ghost" data-entry-action="logout">${icon("logout", 14)}切换账号</button>
    </div>
  </div>`;
  const nextSig = `waiting:${sig}`;
  if (nextSig === currentSignature && currentView === "waiting") {
    // 仅更新动态字段，避免轮询时整卡重建
    const detail = document.getElementById("wait-detail");
    if (detail && !traffic && known?.name) {
      detail.textContent = `你的电脑「${known.name}」当前离线。请在电脑上启动 HL Agents，并用同一个 Gateway 账号登录；电脑在线后这里会自动进入。`;
    }
    return;
  }
  currentSignature = nextSig;
  setCard(card);
  stopPolling();
  pollTimer = setInterval(() => void pollState(), 2500);
}

function renderPortal(state, message = "") {
  currentView = "portal";
  const hosts = Array.isArray(state?.hosts) ? [...state.hosts] : [];
  hosts.sort((a, b) => {
    if (a.online !== b.online) return a.online ? -1 : 1;
    if (a.isHome !== b.isHome) return a.isHome ? -1 : 1;
    return String(a.name || a.id).localeCompare(String(b.name || b.id), "zh-CN");
  });
  const user = state?.user || null;
  const selected = state?.selectedHostId || "";
  const sig = JSON.stringify({
    hosts: hosts.map((h) => [h.id, h.name, h.role, h.isHome, h.online]),
    selected,
    user: user?.name,
    message,
  });
  if (`portal:${sig}` === currentSignature && currentView === "portal") return;
  currentSignature = `portal:${sig}`;
  stopPolling();
  const list = hosts.length
    ? hosts.map((host) => {
        const online = Boolean(host.online);
        const busy = selectBusyId === host.id;
        return `<div class="host-pick ${online ? "is-online" : "is-offline"} ${host.id === selected ? "is-selected" : ""}">
          <span class="host-pick-icon">${icon("monitor", 17)}</span>
          <div class="host-pick-copy">
            <div class="host-pick-name">
              <span class="host-pick-title"><span class="status-dot ${online ? "is-online" : "is-offline"}"></span><span>${esc(host.name || host.id)}</span></span>
              ${host.isHome ? `<span class="badge badge-accent">主电脑</span>` : ""}
              ${host.role === "owner" ? "" : `<span class="badge">${esc(hostRoleText(host))}</span>`}
            </div>
            <div class="host-pick-meta">
              <span>${online ? "在线" : "离线 · 需要电脑登录才能连接"}</span>
              ${host.role === "owner" ? `<span>·</span><span>${esc(hostRoleText(host))}</span>` : ""}
            </div>
          </div>
          ${
            online
              ? `<button type="button" class="btn btn-primary btn-sm" data-entry-action="select-host" data-host-id="${esc(host.id)}" ${busy || selectBusyId ? "disabled" : ""}>${busy ? `<span class="spinner"></span>进入中` : `进入${icon("arrowRight", 13)}`}</button>`
              : `<span class="badge">离线</span>`
          }
        </div>`;
      }).join("")
    : `<div class="empty"><span class="empty-icon">${icon("monitor", 18)}</span><div class="empty-title">还没有可用的电脑</div><p class="empty-desc">请先在自己的电脑上启动 HL Agents，并用同一个 Gateway 账号登录绑定。</p></div>`;
  setCard(`<div class="entry-view">
    <div class="portal-account">
      <span class="avatar">${esc((user?.name || "?").slice(0, 1))}</span>
      <div class="portal-account-copy"><b>${esc(user?.name || "当前账号")}</b><span>选择要进入的电脑</span></div>
      <span class="badge badge-success"><span class="status-dot is-online"></span>${hosts.filter((h) => h.online).length} 台在线</span>
    </div>
    <div class="portal-list">${list}</div>
    ${message ? `<div class="portal-msg" role="alert">${esc(message)}</div>` : ""}
    <div class="portal-foot">
      <span class="entry-refreshing"><span class="status-dot is-accent is-pulse"></span>自动刷新电脑状态</span>
      <button type="button" class="btn btn-ghost btn-sm" data-entry-action="logout">${icon("logout", 14)}切换账号</button>
    </div>
  </div>`);
  pollTimer = setInterval(() => void pollState(), 4000);
}

function routeState(state) {
  stopPolling();
  if (state?.trafficLimited) {
    renderWaiting(state);
    return;
  }
  if (state?.online) {
    window.location.href = "/";
    return;
  }
  const onlineHosts = Array.isArray(state?.hosts) ? state.hosts.filter((host) => host.online) : [];
  if (onlineHosts.length > 0) {
    renderPortal(state);
    return;
  }
  renderWaiting(state);
}

async function pollState() {
  if (document.hidden) return;
  try {
    const state = await api("/portal-api/state");
    if (state?.trafficLimited) {
      renderWaiting(state);
      return;
    }
    if (state?.online) {
      stopPolling();
      window.location.href = "/";
      return;
    }
    const onlineHosts = Array.isArray(state?.hosts) ? state.hosts.filter((host) => host.online) : [];
    if (onlineHosts.length > 0) renderPortal(state);
    else renderWaiting(state);
  } catch (error) {
    if (error?.status === 401) {
      renderLogin("登录已过期，请重新登录");
    }
  }
}

async function selectHost(hostId, button) {
  if (selectBusyId) return;
  selectBusyId = hostId;
  if (button) {
    button.disabled = true;
    button.innerHTML = `<span class="spinner"></span>进入中`;
  }
  try {
    await api("/portal-api/select-host", { method: "POST", body: { hostId } });
    stopPolling();
    window.location.href = "/";
  } catch (error) {
    selectBusyId = "";
    const state = await api("/portal-api/state").catch(() => null);
    if (state) renderPortal(state, error instanceof Error ? error.message : String(error));
    else {
      const msg = document.querySelector(".portal-msg");
      if (msg) msg.textContent = error instanceof Error ? error.message : String(error);
      else toast(error instanceof Error ? error.message : String(error), "danger");
    }
  }
}

async function logout() {
  stopPolling();
  try {
    await api("/portal-api/logout", { method: "POST" });
  } catch {
    // ignore
  }
  renderLogin();
}

async function loadState() {
  currentSignature = "";
  root.innerHTML = `${cardBrand()}<div class="boot-screen entry-card-boot"><span class="boot-mark">${brandMark(32)}</span><span>正在检查登录与电脑状态…</span></div>`;
  try {
    const state = await api("/portal-api/state");
    routeState(state);
  } catch (error) {
    if (error?.status === 401) {
      renderLogin();
      return;
    }
    renderLogin(error instanceof Error ? error.message : "加载入口状态失败");
  }
}

void loadState();

import { icon } from "./icons.js";

export function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
}

export function $(selector, root = document) {
  return root.querySelector(selector);
}

export function $all(selector, root = document) {
  return Array.from(root.querySelectorAll(selector));
}

export function initials(name) {
  const text = String(name ?? "").trim();
  return (text ? text[0] : "?").toUpperCase();
}

const BYTE_UNITS = ["B", "KB", "MB", "GB", "TB"];
export function formatBytes(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  let size = n;
  let unit = 0;
  while (size >= 1024 && unit < BYTE_UNITS.length - 1) {
    size /= 1024;
    unit += 1;
  }
  const digits = unit === 0 ? 0 : size >= 100 ? 0 : size >= 10 ? 1 : 2;
  return `${size.toFixed(digits)} ${BYTE_UNITS[unit]}`;
}

export function formatNumber(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return "0";
  return new Intl.NumberFormat("zh-CN").format(n);
}

export function formatDateTime(value) {
  const ts = typeof value === "number" ? value : Date.parse(String(value ?? ""));
  if (!Number.isFinite(ts)) return "—";
  return new Date(ts).toLocaleString("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

export function formatShortTime(value) {
  const ts = typeof value === "number" ? value : Date.parse(String(value ?? ""));
  if (!Number.isFinite(ts)) return "";
  const date = new Date(ts);
  const now = new Date();
  const sameDay = date.toDateString() === now.toDateString();
  if (sameDay) return date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
  const sameYear = date.getFullYear() === now.getFullYear();
  return date.toLocaleDateString("zh-CN", {
    ...(sameYear ? {} : { year: "2-digit" }),
    month: "2-digit",
    day: "2-digit",
  });
}

export function relativeTime(value) {
  const ts = typeof value === "number" ? value : Date.parse(String(value ?? ""));
  if (!Number.isFinite(ts) || ts <= 0) return "—";
  const diff = Date.now() - ts;
  if (diff < 45_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.max(1, Math.round(diff / 60_000))} 分钟前`;
  if (diff < 86_400_000) return `${Math.max(1, Math.round(diff / 3_600_000))} 小时前`;
  if (diff < 7 * 86_400_000) return `${Math.max(1, Math.round(diff / 86_400_000))} 天前`;
  return formatShortTime(ts);
}

export function roleLabel(role) {
  return ({ owner: "所有者", admin: "管理员", member: "成员", viewer: "只读" })[role] || String(role || "成员");
}

export function roleTone(role) {
  return ({ owner: "accent", admin: "warning", member: "neutral", viewer: "neutral" })[role] || "neutral";
}

function toastRoot() {
  let root = document.getElementById("toast-root");
  if (!root) {
    root = document.createElement("div");
    root.id = "toast-root";
    root.className = "toast-root";
    root.setAttribute("aria-live", "polite");
    document.body.append(root);
  }
  return root;
}

export function toast(message, tone = "neutral", title = "") {
  const root = toastRoot();
  while (root.children.length >= 4) root.firstElementChild?.remove();
  const el = document.createElement("div");
  el.className = `toast toast-${tone}`;
  el.setAttribute("role", tone === "danger" ? "alert" : "status");
  const icoName = tone === "success" ? "check" : tone === "danger" ? "alert" : tone === "warning" ? "alert" : "info";
  el.innerHTML = `<span class="toast-icon">${icon(icoName, 15)}</span><div class="toast-text">${title ? `<b>${esc(title)}</b>` : ""}<span>${esc(message)}</span></div><button type="button" class="toast-close" aria-label="关闭通知">${icon("x", 13)}</button>`;
  const remove = () => {
    el.classList.add("toast-leave");
    setTimeout(() => el.remove(), 180);
  };
  el.querySelector(".toast-close")?.addEventListener("click", remove);
  root.append(el);
  setTimeout(remove, tone === "danger" ? 5200 : 3200);
}

export async function copyText(text, { silent = false } = {}) {
  const value = String(text ?? "");
  if (!value) return false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
    } else {
      const area = document.createElement("textarea");
      area.value = value;
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.append(area);
      area.select();
      const ok = document.execCommand("copy");
      area.remove();
      if (!ok) throw new Error("copy failed");
    }
    if (!silent) toast("已复制到剪贴板", "success");
    return true;
  } catch {
    if (!silent) toast("复制失败，请手动选择文本复制", "danger");
    return false;
  }
}

export function getThemeMode() {
  return window.__hlTheme?.readMode?.() || document.documentElement.dataset.themeMode || "auto";
}

export function themeModeLabel(mode) {
  return ({ auto: "跟随系统", light: "浅色", dark: "深色" })[mode] || "跟随系统";
}

export function themeModeIcon(mode) {
  return mode === "light" ? "sun" : mode === "dark" ? "moon" : "auto";
}

export function syncThemeUi() {
  const mode = getThemeMode();
  const label = themeModeLabel(mode);
  $all("[data-theme-icon]").forEach((el) => {
    el.innerHTML = icon(themeModeIcon(mode), 15);
  });
  $all("[data-theme-label]").forEach((el) => {
    el.textContent = label;
  });
  $all("[data-theme-toggle]").forEach((el) => {
    el.setAttribute("title", `外观：${label}（点击切换）`);
    el.setAttribute("aria-label", `切换外观，当前${label}`);
  });
}

export function setThemeMode(mode) {
  const next = mode === "light" || mode === "dark" || mode === "auto" ? mode : "auto";
  try {
    localStorage.setItem(window.__hlTheme?.key || "hl.gw.theme", next);
  } catch {
    // ignore
  }
  window.__hlTheme?.apply?.(next);
  syncThemeUi();
  document.dispatchEvent(new CustomEvent("gw:theme-change", { detail: next }));
}

export function cycleThemeMode() {
  const order = ["auto", "light", "dark"];
  const current = getThemeMode();
  const next = order[(order.indexOf(current) + 1) % order.length];
  setThemeMode(next);
  return next;
}

/* ---------------- Modal ---------------- */

let modalState = null;

function focusableWithin(panel) {
  return $all(
    'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    panel,
  ).filter((el) => el.offsetParent !== null || el === document.activeElement);
}

export function closeModal(restoreFocus = true) {
  if (!modalState) return;
  const { root, previousFocus, onKey, onClose } = modalState;
  modalState = null;
  document.removeEventListener("keydown", onKey, true);
  root.innerHTML = "";
  document.body.classList.remove("modal-open");
  if (restoreFocus && previousFocus && typeof previousFocus.focus === "function") {
    try {
      previousFocus.focus({ preventScroll: true });
    } catch {
      // ignore
    }
  }
  try {
    onClose?.();
  } catch {
    // ignore
  }
}

export function openModal({
  title,
  subtitle = "",
  body = "",
  footer = "",
  size = "md",
  className = "",
  dismissible = true,
  onMount,
  onClose,
  initialFocus = "",
}) {
  let root = document.getElementById("modal-root");
  if (!root) {
    root = document.createElement("div");
    root.id = "modal-root";
    document.body.append(root);
  }
  if (modalState) closeModal(false);
  const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  root.innerHTML = `<div class="modal-backdrop" data-modal-backdrop="true">
    <div class="modal-panel modal-${esc(size)} ${esc(className)}" role="dialog" aria-modal="true" aria-labelledby="modal-title" tabindex="-1">
      <header class="modal-header">
        <div class="modal-heading">
          <h2 id="modal-title">${esc(title)}</h2>
          ${subtitle ? `<p class="modal-subtitle">${esc(subtitle)}</p>` : ""}
        </div>
        <button type="button" class="btn btn-ghost btn-icon modal-close" data-modal-close aria-label="关闭对话" title="关闭">${icon("x", 18)}</button>
      </header>
      <div class="modal-body">${body}</div>
      ${footer ? `<footer class="modal-footer">${footer}</footer>` : ""}
    </div>
  </div>`;
  document.body.classList.add("modal-open");
  const backdrop = root.querySelector("[data-modal-backdrop]");
  const panel = root.querySelector(".modal-panel");
  const mountBody = root.querySelector(".modal-body");
  const close = () => closeModal(true);
  const onKey = (event) => {
    if (event.key === "Escape" && dismissible) {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (event.key !== "Tab" || !panel) return;
    const items = focusableWithin(panel);
    if (items.length === 0) {
      event.preventDefault();
      panel.focus();
      return;
    }
    const first = items[0];
    const last = items[items.length - 1];
    const active = document.activeElement;
    if (event.shiftKey && (active === first || !panel.contains(active))) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && active === last) {
      event.preventDefault();
      first.focus();
    }
  };
  document.addEventListener("keydown", onKey, true);
  backdrop?.addEventListener("mousedown", (event) => {
    if (event.target === backdrop && dismissible) close();
  });
  root.querySelectorAll("[data-modal-close]").forEach((button) => {
    button.addEventListener("click", close);
  });
  modalState = { root, panel, previousFocus, onKey, onClose };
  onMount?.(mountBody, {
    panel,
    close,
    setBody: (content) => {
      if (mountBody) mountBody.innerHTML = content;
    },
    setFooter: (content) => {
      const footerEl = root.querySelector(".modal-footer");
      if (footerEl) footerEl.innerHTML = content;
    },
  });
  const target =
    (initialFocus && panel?.querySelector(initialFocus)) ||
    panel?.querySelector("[autofocus]") ||
    panel?.querySelector("input:not([type=hidden]), select, textarea") ||
    panel?.querySelector(".modal-footer .btn-primary, .modal-footer .btn-danger") ||
    panel?.querySelector("button, a[href]") ||
    panel;
  requestAnimationFrame(() => {
    try {
      target?.focus({ preventScroll: true });
    } catch {
      // ignore
    }
  });
  return { close, panel, body: mountBody };
}

export function confirmDialog({
  title,
  message = "",
  detail = "",
  confirmLabel = "确认",
  cancelLabel = "取消",
  danger = false,
}) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
      closeModal(true);
    };
    openModal({
      title,
      size: "sm",
      body: `<div class="confirm-body">
        <span class="confirm-icon ${danger ? "is-danger" : ""}">${icon(danger ? "alert" : "info", 20)}</span>
        <div class="confirm-copy">
          ${message ? `<p>${esc(message)}</p>` : ""}
          ${detail ? `<p class="confirm-detail">${esc(detail)}</p>` : ""}
        </div>
      </div>`,
      footer: `<button type="button" class="btn btn-secondary" data-confirm-cancel>${esc(cancelLabel)}</button>
        <button type="button" class="btn ${danger ? "btn-danger" : "btn-primary"}" data-confirm-ok>${esc(confirmLabel)}</button>`,
      initialFocus: danger ? "[data-confirm-cancel]" : "[data-confirm-ok]",
      onClose: () => finish(false),
      onMount: (_body, { panel }) => {
        panel.querySelector("[data-confirm-cancel]")?.addEventListener("click", () => finish(false));
        panel.querySelector("[data-confirm-ok]")?.addEventListener("click", () => finish(true));
      },
    });
  });
}

export function promptDialog({
  title,
  subtitle = "",
  label,
  message = "",
  value = "",
  placeholder = "",
  confirmLabel = "保存",
  maxLength = 64,
  required = false,
}) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (next) => {
      if (settled) return;
      settled = true;
      resolve(next);
      closeModal(true);
    };
    openModal({
      title,
      subtitle,
      size: "sm",
      body: `<form id="modal-prompt-form" class="form-stack" novalidate>
        ${message ? `<p class="modal-copy">${esc(message)}</p>` : ""}
        <label class="field">
          <span class="field-label">${esc(label)}</span>
          <input class="input" name="value" value="${esc(value)}" placeholder="${esc(placeholder)}" maxlength="${Number(maxLength) || 64}" autocomplete="off" ${required ? "required" : ""} />
        </label>
      </form>`,
      footer: `<button type="button" class="btn btn-secondary" data-prompt-cancel>取消</button>
        <button type="submit" form="modal-prompt-form" class="btn btn-primary">${esc(confirmLabel)}</button>`,
      onClose: () => finish(null),
      onMount: (_body, { panel }) => {
        const form = panel.querySelector("#modal-prompt-form");
        const input = form?.querySelector("input");
        panel.querySelector("[data-prompt-cancel]")?.addEventListener("click", () => finish(null));
        form?.addEventListener("submit", (event) => {
          event.preventDefault();
          const next = String(input?.value ?? "").trim();
          if (required && !next) {
            input?.focus();
            return;
          }
          finish(next);
        });
      },
    });
  });
}

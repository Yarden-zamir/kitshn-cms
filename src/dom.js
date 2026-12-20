// Small DOM helpers for the editor UI.

import { icon } from "./widgets.js";

/**
 * Creates an element. Props: `class`, `text`, `html` is not supported (no innerHTML anywhere), `on<Event>` handlers,
 * `dataset`, `style` (object), `attrs` (object) and boolean or string DOM properties. Children may be strings,
 * nodes, arrays, or null/false/undefined (skipped).
 */
export function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props ?? {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key === "class") el.className = Array.isArray(value) ? value.filter(Boolean).join(" ") : value;
    else if (key === "text") el.textContent = String(value);
    else if (key === "dataset") Object.assign(el.dataset, value);
    else if (key === "style") Object.assign(el.style, value);
    else if (key === "value") el.value = String(value);
    else if (key === "attrs") for (const [k, v] of Object.entries(value)) v !== undefined && v !== null && v !== false && el.setAttribute(k, v === true ? "" : String(v));
    else if (key.startsWith("on") && typeof value === "function") el.addEventListener(key.slice(2).toLowerCase(), value);
    else if (key in el && typeof value !== "string") el[key] = value;
    else el.setAttribute(key, value === true ? "" : String(value));
  }
  append(el, children);
  return el;
}

function append(el, children) {
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    if (Array.isArray(child)) append(el, child);
    else el.append(child instanceof Node ? child : String(child));
  }
}

/** A button with an optional icon and a visible or hidden label. */
export function btn(label, onClick, opts = {}) {
  const b = h("button", {
    type: "button",
    class: ["kcms-btn", opts.variant && `kcms-btn-${opts.variant}`, opts.iconOnly && "kcms-btn-icon", opts.class],
    title: opts.title ?? (opts.iconOnly ? label : undefined),
    attrs: { "aria-label": opts.iconOnly ? label : undefined, ...(opts.attrs ?? {}) },
    disabled: opts.disabled,
    onClick,
  });
  if (opts.icon) b.append(typeof opts.icon === "string" ? uiIcon(opts.icon) : opts.icon);
  if (!opts.iconOnly) b.append(h("span", { class: "kcms-btn-label", text: label }));
  return b;
}

const UI_ICONS = {
  lock: "M7 11V8a5 5 0 0110 0v3M5.5 11h13v9.5h-13z",
  pencil: "M4 20h4L19 9l-4-4L4 16v4zM13.5 6.5l4 4",
  studio: "M4 5h16v14H4zM9 5v14",
  inbox: "M4 13l2.5-8h11L20 13v6H4zM4 13h5l1 2h4l1-2h5",
  logout: "M10 5H5v14h5M14 8l4 4-4 4M18 12H9",
  undo: "M9 7L4 12l5 5M4 12h11a5 5 0 010 10h-2",
  redo: "M15 7l5 5-5 5M20 12H9a5 5 0 000 10h2",
  close: "M6 6l12 12M18 6L6 18",
  plus: "M12 5v14M5 12h14",
  up: "M12 19V5M6 11l6-6 6 6",
  down: "M12 5v14M6 13l6 6 6-6",
  start: "M15 6l-6 6 6 6",
  end: "M9 6l6 6-6 6",
  trash: "M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13",
  copy: "M8 8h11v12H8zM5 16V4h11",
  star: "M12 4l2.5 5 5.5.8-4 3.9.9 5.5L12 16.6 7.1 19.2l.9-5.5-4-3.9 5.5-.8z",
  upload: "M12 16V4M7 9l5-5 5 5M5 20h14",
  download: "M12 4v12M7 11l5 5 5-5M5 20h14",
  refresh: "M20 11a8 8 0 10-2.3 5.7M20 5v6h-6",
  external: "M14 4h6v6M20 4l-9 9M18 14v6H4V6h6",
  mail: "M4 6h16v12H4zM4 7l8 6 8-6",
  chat: "M5 19l1.3-3.6A7.5 7.5 0 1112 19.5a7.6 7.6 0 01-3.4-.8z",
  image: "M4 5h16v14H4zM4 16l5-5 4 4 3-3 4 4M15 9.5a1 1 0 100-.01",
  check: "M5 12.5l4.5 4.5L19 7",
  draft: "M6 4h8l4 4v12H6zM14 4v4h4M9 12h6M9 16h4",
  eye: "M2.5 12s3.5-6 9.5-6 9.5 6 9.5 6-3.5 6-9.5 6-9.5-6-9.5-6zM12 15a3 3 0 100-6 3 3 0 000 6z",
  link: "M10 14a4 4 0 005.6.3l2.4-2.4a4 4 0 00-5.6-5.6L11 7.7M14 10a4 4 0 00-5.6-.3L6 12.1a4 4 0 005.6 5.6L13 16.3",
  send: "M20 4L11 13M20 4l-6 16-3-7-7-3z",
  branch: "M7 5a2 2 0 100 4 2 2 0 000-4zM7 15a2 2 0 100 4 2 2 0 000-4zM17 7a2 2 0 100 4 2 2 0 000-4zM7 9v6M17 11a4 4 0 01-4 4H7",
  more: "M6 12a1 1 0 100-.01M12 12a1 1 0 100-.01M18 12a1 1 0 100-.01",
};

/** An editor icon by name. */
export const uiIcon = (name, size = 18) => icon(document, UI_ICONS[name] ?? name, size);

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** Keeps Tab / Shift+Tab cycling within `container`. */
export function trapTab(container, event) {
  if (!container || event.key !== "Tab") return;
  const all = [...container.querySelectorAll(FOCUSABLE)].filter((el) => {
    if (el.hidden || el.disabled) return false;
    if (typeof el.closest === "function" && el.closest("[hidden]")) return false;
    return true;
  });
  if (!all.length) return;
  const visible = all.filter((el) => el.offsetParent !== null || el === document.activeElement);
  const list = visible.length ? visible : all;
  const i = list.indexOf(document.activeElement);
  event.preventDefault();
  if (i < 0) list[event.shiftKey ? list.length - 1 : 0].focus();
  else list[(i + (event.shiftKey ? -1 : 1) + list.length) % list.length].focus();
}

/** A modal confirmation inside host. Resolves to the chosen option value, or null on cancel/Escape. */
export function confirmDialog(host, { title, message, choices, cancelLabel }) {
  return new Promise((resolve) => {
    const opener = document.activeElement;
    const done = (value) => {
      overlay.remove();
      document.removeEventListener("keydown", onKey, true);
      if (opener && typeof opener.focus === "function") opener.focus();
      resolve(value);
    };
    const onKey = (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        done(null);
      } else if (e.key === "Tab") {
        trapTab(dialog, e);
      }
    };
    const cancelBtn = cancelLabel ? btn(cancelLabel, () => done(null), { variant: "ghost" }) : null;
    const buttons = (choices ?? [{ label: "OK", value: true, variant: "primary" }]).map((c) =>
      btn(c.label, () => done(c.value), { variant: c.variant ?? "ghost" }),
    );
    const dialog = h(
      "div",
      { class: "kcms-dialog", role: "alertdialog", attrs: { "aria-modal": "true", "aria-label": title ?? message }, tabindex: "-1" },
      title && h("h2", { class: "kcms-dialog-title", text: title }),
      h("p", { class: "kcms-dialog-text", text: message }),
      h("div", { class: "kcms-dialog-actions" }, cancelBtn, buttons),
    );
    const overlay = h("div", { class: "kcms-dialog-overlay", onClick: (e) => e.target === overlay && done(null) }, dialog);
    host.append(overlay);
    document.addEventListener("keydown", onKey, true);
    const safeButton = cancelBtn ?? buttons.find((b) => !b.classList.contains("kcms-btn-danger")) ?? buttons[0] ?? dialog;
    safeButton.focus();
  });
}

/** A custom modal dialog inside host. Returns `{ dialog, overlay, close }`. */
export function modalDialog(host, { title, body, actions, onClose, className }) {
  const opener = document.activeElement;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    overlay.remove();
    document.removeEventListener("keydown", onKey, true);
    if (opener && typeof opener.focus === "function") opener.focus();
    if (typeof onClose === "function") onClose();
  };
  const onKey = (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close();
    } else if (e.key === "Tab") {
      trapTab(dialog, e);
    }
  };
  const dialog = h(
    "div",
    { class: ["kcms-dialog", className], role: "dialog", attrs: { "aria-modal": "true", "aria-label": title ?? "" }, tabindex: "-1" },
    title && h("h2", { class: "kcms-dialog-title", text: title }),
    body,
    actions && h("div", { class: "kcms-dialog-actions" }, actions),
  );
  const overlay = h("div", { class: "kcms-dialog-overlay", onClick: (e) => e.target === overlay && close() }, dialog);
  host.append(overlay);
  document.addEventListener("keydown", onKey, true);
  const firstFocusable = dialog.querySelector("input, textarea, select, button");
  (firstFocusable ?? dialog).focus();
  return { dialog, overlay, close };
}

/** A transient message in the corner of host, with an optional action button (e.g. Undo). */
export function toast(host, message, kind = "info", ms = 3200, action = null) {
  let stack = host.querySelector(":scope > .kcms-toasts");
  if (!stack) {
    stack = h("div", { class: "kcms-toasts", attrs: { "aria-live": "polite" } });
    host.append(stack);
  }
  const el = h(
    "div",
    { class: ["kcms-toast", `kcms-toast-${kind}`, action && "has-action"], role: kind === "error" ? "alert" : "status" },
    h("span", { text: message }),
  );
  let timer = 0;
  if (action && typeof action.onClick === "function" && action.label) {
    el.append(
      h("button", {
        type: "button",
        class: "kcms-toast-action",
        text: action.label,
        onClick: () => {
          if (timer) clearTimeout(timer);
          el.remove();
          action.onClick();
        },
      }),
    );
  }
  stack.append(el);
  timer = setTimeout(() => el.remove(), ms);
  return el;
}

/** Saves a JSON value as a file download. */
export function downloadJson(filename, data) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = h("a", { href: url, download: filename });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

let activePickerCleanup = null;

/** Opens the file picker. Resolves to the chosen files (empty when cancelled). */
export function pickFiles({ accept = "image/*", multiple = false } = {}) {
  if (activePickerCleanup) {
    activePickerCleanup();
    activePickerCleanup = null;
  }
  return new Promise((resolve) => {
    let settled = false;
    let focusTimer = 0;
    const supportsCancel =
      typeof HTMLInputElement !== "undefined" &&
      Boolean(HTMLInputElement.prototype) &&
      "oncancel" in HTMLInputElement.prototype;
    const finish = (files) => {
      if (settled) return;
      settled = true;
      if (activePickerCleanup === cancelPending) activePickerCleanup = null;
      if (focusTimer) clearTimeout(focusTimer);
      if (typeof window !== "undefined") window.removeEventListener("focus", onFocus);
      input.remove();
      resolve(files);
    };
    const cancelPending = () => finish([]);
    activePickerCleanup = cancelPending;
    const onFocus = () => {
      if (focusTimer) clearTimeout(focusTimer);
      // Legacy browsers without `oncancel`: give slow mobile/iCloud pickers ample time before settling.
      focusTimer = setTimeout(() => finish([...(input.files ?? [])]), 5000);
    };
    const input = h("input", { type: "file", accept, multiple, style: { display: "none" } });
    input.addEventListener("change", () => finish([...(input.files ?? [])]));
    input.addEventListener("cancel", () => finish([]));
    if (!supportsCancel && typeof window !== "undefined") window.addEventListener("focus", onFocus);
    document.body.append(input);
    input.click();
  });
}

/** Grows a textarea to fit its text. */
export function autosize(textarea) {
  const fit = () => {
    textarea.style.height = "auto";
    textarea.style.height = `${Math.min(textarea.scrollHeight + 2, 640)}px`;
  };
  textarea.addEventListener("input", fit);
  requestAnimationFrame(fit);
  return textarea;
}

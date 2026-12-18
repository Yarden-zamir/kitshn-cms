// The owner editor: footer login slot, owner toolbar, inline page editing, the schema-driven Content Studio and the
// owner inbox. Anonymous visitors only get the quiet login button; everything else loads for `control` callers.

import {
  CmsError,
  deleteCollectionRow,
  getMe,
  listCollectionRows,
  login,
  logout,
  patchCollectionRow,
  uploadImage,
} from "./client.js";
import { btn, confirmDialog, downloadJson, h, pickFiles, toast, uiIcon } from "./dom.js";
import { localeDir, localeName, renderField, renderFields } from "./fields.js";
import { applyCmsToDom, clearCmsCache, loadCmsStore, parseRef, saveCmsSections } from "./hydrate.js";
import { dirOf, resolveLocale, translator } from "./i18n.js";
import {
  contactOf,
  countByStatus,
  filterRows,
  itemsTotal,
  mailtoUrl,
  parseItems,
  rowFields,
  rowStatus,
  statusFieldOf,
  statusesOf,
  whatsappUrl,
} from "./inbox.js";
import { getByPath, isPlainObject, joinPath, parsePath } from "./path.js";
import { DEFAULT_LOCALES, fieldAtPath, humanize, labelOf, validateSchema } from "./schema.js";
import {
  canRedo,
  canUndo,
  changeCount,
  changesForSave,
  createBackup,
  createEditorStore,
  dirtySections,
  isDirty,
  parseBackup,
} from "./state.js";

const EDITABLE = "[data-cms-text],[data-cms-paragraphs],[data-cms-image],[data-cms-gallery],[data-cms-href]";
const KIND_ORDER = ["gallery", "image", "paragraphs", "text", "href"];
/** Actions after which the Studio redraws its pane; field edits redraw only themselves. */
const STRUCTURAL = new Set(["undo", "redo", "discard", "load", "import", "reset-section", "replace-section"]);

const raf = (fn) => (typeof requestAnimationFrame === "function" ? requestAnimationFrame(fn) : setTimeout(fn, 16));

// ---------------------------------------------------------------------------------------------------------------
// Session: the draft, its published revisions and publishing

/** Whether the published manifest names an entry for this section. */
function publishedIn(meta, sectionId) {
  const sections = meta?.manifest?.sections;
  if (Array.isArray(sections)) return sections.includes(sectionId);
  return Boolean(sections && typeof sections === "object" && Object.hasOwn(sections, sectionId));
}

/** The editing session shared by inline mode and the Studio. */
export function createCmsSession(config = {}) {
  const t = translator(resolveLocale(config.locale), config.strings);
  const listeners = new Set();
  const status = { loading: false, loaded: false, saving: false, conflict: false, error: null, remoteChanged: false, lastSavedAt: null };
  let meta = null;
  let store = null;
  let loading = null;
  let frame = 0;
  let remoteDuringSave = null;
  const root = config.root ?? (typeof document === "undefined" ? null : document);
  const runtime = () => globalThis.__kitshnCms;

  const emit = (action) => {
    for (const fn of [...listeners]) {
      try {
        fn(action);
      } catch (error) {
        console.error(error);
      }
    }
  };

  function preview() {
    if (frame) return;
    frame = raf(() => {
      frame = 0;
      const state = store.getState();
      const rt = runtime();
      if (rt && rt.config === config) {
        rt.editing = isDirty(state);
        rt.apply(state.current, "preview");
      } else applyCmsToDom(state.current, config, root, "preview");
    });
  }

  async function load() {
    status.loading = true;
    emit({ type: "status" });
    try {
      const result = await loadCmsStore(config, { allSections: true });
      if (!result.available) throw new CmsError(t("unavailable"), { code: "unavailable" });
      if (result.errors.length) throw result.errors[0].error;
      meta = result;
      if (!store) {
        store = createEditorStore({ base: result.store, defaults: config.defaults ?? {} });
        store.subscribe((_state, action) => {
          preview();
          emit(action);
        });
      } else store.dispatch({ type: "load", base: result.store, defaults: config.defaults ?? {} });
      Object.assign(status, { loaded: true, conflict: false, remoteChanged: false, error: null });
    } finally {
      status.loading = false;
      emit({ type: "status" });
    }
  }

  if (typeof document !== "undefined") {
    document.addEventListener("kcms:remote-change", (e) => {
      if (status.saving) remoteDuringSave = e.detail?.entry ?? {};
      else if (store && isDirty(store.getState())) {
        status.remoteChanged = true;
        emit({ type: "status" });
      }
    });
    document.addEventListener("kcms:hydrated", (e) => {
      // Someone published while this tab had no draft: follow along.
      if (e.detail?.reason === "live" && store && !isDirty(store.getState()) && !status.saving) session.reload().catch(() => {});
    });
  }

  const session = {
    config,
    t,
    status,
    get meta() {
      return meta;
    },
    get store() {
      return store;
    },
    get state() {
      return store ? store.getState() : null;
    },
    ensureLoaded() {
      if (!loading) loading = load().catch((error) => {
        loading = null;
        throw error;
      });
      return loading;
    },
    reload() {
      loading = load().catch((error) => {
        loading = null;
        throw error;
      });
      return loading;
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    set(sectionId, path, value, opts = {}) {
      if (!store) return;
      store.dispatch({ type: "set", sectionId, path, value, coalesceKey: opts.coalesce ? `${sectionId}:${opts.coalesce}` : null });
    },
    dispatch(action) {
      return store ? store.dispatch(action) : null;
    },
    endTyping() {
      if (store) store.dispatch({ type: "break-coalesce" });
    },
    undo() {
      session.dispatch({ type: "undo" });
    },
    redo() {
      session.dispatch({ type: "redo" });
    },
    discard() {
      session.dispatch({ type: "discard" });
    },
    hasOverride(sectionId) {
      return publishedIn(meta, sectionId);
    },
    resetSection(sectionId) {
      session.dispatch({ type: "reset-section", sectionId, hasOverride: publishedIn(meta, sectionId) });
    },
    uploadImage(file, field) {
      return uploadImage(file, {
        maxDim: field?.maxDim ?? config.images?.maxDim,
        quality: field?.quality ?? config.images?.quality,
      });
    },
    async save() {
      if (!store || status.saving) return false;
      const changes = changesForSave(store.getState());
      if (!changes.length) return true;
      status.saving = true;
      status.error = null;
      remoteDuringSave = null;
      emit({ type: "status" });
      try {
        const saved = await saveCmsSections(changes, meta, { cache: config.cache !== false });
        meta = { ...meta, ...saved };
        store.dispatch({ type: "saved", sectionIds: changes.map((c) => c.sectionId) });
        const rt = runtime();
        if (rt) {
          const current = store.getState().current;
          rt.result = { ...rt.result, manifest: saved.manifest, manifestRevision: saved.manifestRevision, manifestVersion: saved.manifestVersion, store: current };
          rt.store = current;
          rt.editing = isDirty(store.getState());
        }
        if (remoteDuringSave && remoteDuringSave.revision && remoteDuringSave.revision !== saved.manifestRevision && remoteDuringSave.version > saved.manifestVersion)
          status.remoteChanged = true;
        status.lastSavedAt = Date.now();
        return true;
      } catch (error) {
        if (error && error.savedMeta) meta = { ...meta, ...error.savedMeta };
        if (error && (error.isConflict || error.status === 409)) status.conflict = true;
        else status.error = error instanceof Error ? error.message : String(error);
        return false;
      } finally {
        status.saving = false;
        remoteDuringSave = null;
        emit({ type: "status" });
      }
    },
    /** Field editor context for one section. */
    fieldContext(sectionId, ui, host) {
      return {
        t,
        locale: resolveLocale(config.locale),
        config,
        sectionId,
        ui,
        host,
        get: (path) => {
          const section = store?.getState().current[sectionId];
          return path ? getByPath(section, path) : section;
        },
        set: (path, value, opts) => session.set(sectionId, path, value, opts),
        endTyping: () => session.endTyping(),
        upload: (file, field) => session.uploadImage(file, field),
      };
    },
  };
  return session;
}

// ---------------------------------------------------------------------------------------------------------------
// Shared app context

function createApp(config, me, host, opts = {}) {
  const locale = resolveLocale(config.locale);
  const t = translator(locale, config.strings);
  const session = createCmsSession(config);
  const app = {
    config,
    me,
    host,
    locale,
    dir: config.dir ?? dirOf(locale),
    t,
    session,
    page: Boolean(opts.page),
    inboxCounts: {},
    chrome: new Set(),
    refreshChrome() {
      for (const fn of app.chrome) fn();
    },
    sectionLabel(sectionId) {
      const section = (config.sections ?? []).find((s) => s.id === sectionId);
      return labelOf(section?.label, locale) || humanize(sectionId);
    },
    setInboxCount(name, rows) {
      const col = (config.collections ?? []).find((c) => c.name === name);
      app.inboxCounts[name] = rows.filter((r) => rowStatus(r, col) === "new").length;
      app.refreshChrome();
    },
    async loadInboxCounts() {
      await Promise.all(
        (config.collections ?? []).map(async (col) => {
          try {
            const res = await listCollectionRows(col.name, { sort: "createdAt", dir: "desc", limit: 100 });
            app.setInboxCount(col.name, res.rows);
          } catch {
            // Counts are a hint; the inbox shows the error when opened.
          }
        }),
      );
    },
    totalUnread() {
      return Object.values(app.inboxCounts).reduce((a, b) => a + b, 0);
    },
    async confirmDiscard() {
      if (!session.state || !isDirty(session.state)) return true;
      const ok = await confirmDialog(app.host, {
        message: t("discardConfirm"),
        cancelLabel: t("cancel"),
        choices: [{ label: t("discardChanges"), value: true, variant: "danger" }],
      });
      if (ok) session.discard();
      return Boolean(ok);
    },
    async save() {
      const ok = await session.save();
      if (ok) toast(app.host, t("saved"), "success");
      else if (session.status.error) toast(app.host, t("saveFailed", { message: session.status.error }), "error", 6000);
      return ok;
    },
    exportDraft() {
      const state = session.state;
      if (!state) return;
      downloadJson(backupName(config, "draft"), createBackup(state.current, { siteName: config.siteName }));
    },
  };
  session.subscribe((action) => {
    if (action.type !== "set" || action.coalesceKey === null) app.refreshChrome();
    else scheduleChrome(app);
  });
  return app;
}

const chromeFrames = new WeakMap();
function scheduleChrome(app) {
  if (chromeFrames.get(app)) return;
  chromeFrames.set(app, true);
  raf(() => {
    chromeFrames.delete(app);
    app.refreshChrome();
  });
}

function backupName(config, kind) {
  const site = String(config.siteName ?? "site").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "site";
  const date = new Date().toISOString().slice(0, 10);
  return `${site}-content-${kind}-${date}.json`;
}

function statusText(app) {
  const s = app.session.status;
  const state = app.session.state;
  if (s.saving) return { text: app.t("saving"), kind: "busy" };
  if (!state) return { text: s.loading ? app.t("loading") : "", kind: "idle" };
  const n = changeCount(state);
  if (n === 0) return { text: app.t("noChanges"), kind: "clean" };
  return { text: n === 1 ? app.t("unsavedChange") : app.t("unsavedChanges", { n }), kind: "dirty" };
}

/** Conflict, remote-change and error notices with their actions. */
function renderBanners(app) {
  const s = app.session.status;
  const out = [];
  const reload = async () => {
    try {
      await app.session.reload();
    } catch (error) {
      toast(app.host, app.t("loadFailed", { message: error?.message ?? String(error) }), "error");
    }
  };
  if (s.conflict)
    out.push(h("div", { class: "kcms-banner kcms-banner-warn", role: "alert" },
      h("span", { text: app.t("conflict") }),
      btn(app.t("exportDraft"), () => app.exportDraft(), { variant: "ghost", icon: "download" }),
      btn(app.t("reloadLatest"), reload, { variant: "primary", icon: "refresh" })));
  else if (s.remoteChanged)
    out.push(h("div", { class: "kcms-banner kcms-banner-info", role: "status" },
      h("span", { text: app.t("remoteChange") }),
      btn(app.t("reloadLatest"), async () => {
        if (app.session.state && isDirty(app.session.state)) {
          const ok = await confirmDialog(app.host, { message: app.t("discardConfirm"), cancelLabel: app.t("cancel"), choices: [{ label: app.t("reloadLatest"), value: true, variant: "danger" }] });
          if (!ok) return;
        }
        reload();
      }, { variant: "ghost", icon: "refresh" })));
  if (s.error)
    out.push(h("div", { class: "kcms-banner kcms-banner-error", role: "alert" }, h("span", { text: app.t("saveFailed", { message: s.error }) })));
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Toolbar, auth slot and save bar

/** This page without an editor hash (`#cms-…`), to come back to after signing out. */
function publicPageHref() {
  if (typeof location === "undefined") return "/";
  const hash = location.hash.startsWith("#cms-") ? "" : location.hash;
  return location.pathname + location.search + hash;
}

/** Forgets this tab's cached published content, signs out and opens `returnTo`. */
function signOut(config, returnTo) {
  clearCmsCache(config.storage);
  return logout(returnTo);
}

function renderLoginSlots(slots, me, t) {
  for (const slot of slots) {
    const b = h(
      "button",
      {
        type: "button",
        class: "kcms-auth-btn",
        title: me.signedIn ? t("signedInNoAccess", { name: me.name ?? "" }) : undefined,
        onClick: () => login(),
      },
      uiIcon("lock", 13),
      h("span", { text: t("ownerLogin") }),
    );
    slot.replaceChildren(b);
  }
}

function createToolbar(app, inline, studio) {
  const t = app.t;
  const editBtn = btn(t("editPage"), () => inline.toggle(), { icon: "pencil", class: "kcms-tool", attrs: { "aria-pressed": "false" } });
  const studioBtn = btn(t("contentStudio"), () => studio.open(), { icon: "studio", class: "kcms-tool" });
  const badge = h("span", { class: "kcms-count", hidden: true });
  const inboxBtn = (app.config.collections ?? []).length
    ? btn(t("inbox"), () => studio.open({ collection: app.config.collections[0].name }), { icon: "inbox", class: "kcms-tool" })
    : null;
  if (inboxBtn) inboxBtn.append(badge);
  const outBtn = btn(t("signOut"), () => signOut(app.config, publicPageHref()), { icon: "logout", class: "kcms-tool kcms-tool-quiet" });
  const bar = h("div", { class: "kcms-toolbar", role: "toolbar", attrs: { "aria-label": t("ownerTools") } }, editBtn, studioBtn, inboxBtn, outBtn);
  app.host.append(bar);
  app.chrome.add(() => {
    editBtn.setAttribute("aria-pressed", String(inline.on));
    editBtn.querySelector(".kcms-btn-label").textContent = inline.on ? t("doneEditing") : t("editPage");
    const n = app.totalUnread();
    badge.hidden = n === 0;
    badge.textContent = n > 99 ? "99+" : String(n);
    bar.hidden = studio.isOpen || inline.on;
    app.host.dataset.toolbar = bar.hidden ? "hidden" : "shown";
  });
  return bar;
}

function createSaveBar(app, inline, studio) {
  const t = app.t;
  const text = h("span", { class: "kcms-savebar-text" });
  const undoBtn = btn(t("undo"), () => app.session.undo(), { icon: "undo", iconOnly: true, class: "kcms-flip-rtl" });
  const redoBtn = btn(t("redo"), () => app.session.redo(), { icon: "redo", iconOnly: true, class: "kcms-flip-rtl" });
  const discardBtn = btn(t("discard"), () => app.confirmDiscard(), { variant: "ghost" });
  const saveBtn = btn(t("saveAndPublish"), () => app.save(), { variant: "primary", icon: "check" });
  const doneBtn = btn(t("doneEditing"), () => inline.toggle(false), { variant: "quiet" });
  const banners = h("div", { class: "kcms-savebar-banners" });
  const bar = h(
    "div",
    { class: "kcms-savebar", role: "region", attrs: { "aria-label": t("saveAndPublish") }, hidden: true },
    banners,
    h("div", { class: "kcms-savebar-row" },
      h("span", { class: "kcms-savebar-status" }, h("span", { class: "kcms-dot" }), text),
      h("div", { class: "kcms-savebar-actions" }, undoBtn, redoBtn, discardBtn, saveBtn, doneBtn)),
  );
  app.host.append(bar);
  app.chrome.add(() => {
    const state = app.session.state;
    const dirty = Boolean(state && isDirty(state));
    bar.hidden = studio.isOpen || !(inline.on || dirty || app.session.status.conflict);
    if (bar.hidden) return;
    const st = statusText(app);
    text.textContent = st.text;
    bar.dataset.state = st.kind;
    undoBtn.disabled = !state || !canUndo(state);
    redoBtn.disabled = !state || !canRedo(state);
    discardBtn.disabled = !dirty || app.session.status.saving;
    saveBtn.disabled = !dirty || app.session.status.saving || app.session.status.conflict;
    doneBtn.hidden = !inline.on;
    banners.replaceChildren(...renderBanners(app));
  });
  return bar;
}

// ---------------------------------------------------------------------------------------------------------------
// Inline page editing

function elementLocale(el, app) {
  const lang = el.closest("[lang]")?.getAttribute("lang") ?? app.locale;
  return String(lang).slice(0, 2).toLowerCase();
}

function inferField(value, kind) {
  if (kind === "gallery" || (Array.isArray(value) && value.every((v) => isPlainObject(v) && typeof v.src === "string"))) return { type: "gallery" };
  if (kind === "image" || (isPlainObject(value) && typeof value.src === "string")) return { type: "image" };
  if (kind === "paragraphs" || (Array.isArray(value) && value.every((v) => typeof v === "string"))) return { type: "paragraphs" };
  if (kind === "href") return { type: "url" };
  if (typeof value === "number") return { type: "number" };
  if (typeof value === "boolean") return { type: "boolean" };
  return { type: typeof value === "string" && (value.length > 90 || value.includes("\n")) ? "textarea" : "text" };
}

const lastKey = (path) => {
  const segs = parsePath(path);
  const last = [...segs].reverse().find((s) => typeof s === "string");
  return last ?? "";
};

/** The field and path that edit one `sectionId:path` reference on the page, resolving `{ en, he }` values. */
function resolveEditTarget(app, ref, kind, el) {
  const { sectionId, path } = parseRef(ref);
  const state = app.session.state;
  const section = state.current[sectionId];
  let editPath = path;
  let value = path ? getByPath(section, path) : section;
  const locales = app.config.locales ?? DEFAULT_LOCALES;
  if (isPlainObject(value) && !Object.hasOwn(value, "src") && locales.some((l) => Object.hasOwn(value, l))) {
    const loc = elementLocale(el, app);
    editPath = joinPath(path, locales.includes(loc) ? loc : locales[0]);
    value = getByPath(section, editPath);
  }
  let field = null;
  try {
    field = fieldAtPath(app.config, sectionId, editPath);
  } catch {
    field = null;
  }
  if (!field || field.type === "object") field = inferField(value, kind);
  const label = labelOf(field.label, app.locale) || humanize(lastKey(editPath)) || app.sectionLabel(sectionId);
  return { sectionId, path: editPath, field: { ...field, label }, kind };
}

function createInline(app, getStudio) {
  const added = [];
  let popover = null;
  let badge = null;
  const doc = document;
  const api = {
    on: false,
    async toggle(next = !api.on) {
      if (next === api.on) return;
      if (next) {
        try {
          await app.session.ensureLoaded();
        } catch (error) {
          toast(app.host, app.t("loadFailed", { message: error?.message ?? String(error) }), "error", 6000);
          return;
        }
        api.on = true;
        doc.documentElement.setAttribute("data-cms-editing", "true");
        for (const el of doc.querySelectorAll(EDITABLE)) {
          if (app.host.contains(el) || el.hasAttribute("tabindex")) continue;
          el.setAttribute("tabindex", "0");
          added.push(el);
        }
        doc.addEventListener("click", onClick, true);
        doc.addEventListener("keydown", onKey, true);
        doc.addEventListener("mouseover", onOver);
        doc.addEventListener("focusin", onOver);
        window.addEventListener("scroll", hideBadge, { passive: true, capture: true });
      } else {
        closePopover();
        hideBadge();
        doc.removeEventListener("mouseover", onOver);
        doc.removeEventListener("focusin", onOver);
        window.removeEventListener("scroll", hideBadge, { capture: true });
        api.on = false;
        doc.documentElement.removeAttribute("data-cms-editing");
        for (const el of added.splice(0)) el.removeAttribute("tabindex");
        doc.removeEventListener("click", onClick, true);
        doc.removeEventListener("keydown", onKey, true);
      }
      app.refreshChrome();
    },
    close: () => closePopover(),
  };

  function target(node) {
    const el = node && typeof node.closest === "function" ? node.closest(EDITABLE) : null;
    if (!el || app.host.contains(el)) return null;
    return el;
  }
  function hideBadge() {
    if (badge) badge.hidden = true;
  }
  function onOver(e) {
    const el = popover ? null : target(e.target);
    if (!el) return hideBadge();
    const kind = KIND_ORDER.find((k) => el.hasAttribute(`data-cms-${k}`));
    const { sectionId, path } = parseRef(el.getAttribute(`data-cms-${kind}`));
    if (!badge) {
      badge = h("span", { class: "kcms-edit-badge", attrs: { "aria-hidden": "true" } }, uiIcon("pencil", 12), h("span"));
      app.host.append(badge);
    }
    badge.lastChild.textContent = humanize(lastKey(path)) || app.sectionLabel(sectionId);
    const rect = el.getBoundingClientRect();
    badge.hidden = false;
    badge.style.top = `${Math.round(Math.max(rect.top - 4, 24))}px`;
    badge.style.left = `${Math.round(Math.min(Math.max(rect.left, 8), window.innerWidth - 160))}px`;
  }
  function onClick(e) {
    if (app.host.contains(e.target) || (popover && popover.contains(e.target))) return;
    const el = target(e.target);
    if (!el) return;
    e.preventDefault();
    e.stopPropagation();
    open(el);
  }
  function onKey(e) {
    if ((e.key === "Enter" || e.key === " ") && e.target && e.target.matches && e.target.matches(EDITABLE) && !app.host.contains(e.target)) {
      e.preventDefault();
      open(e.target);
    }
  }

  function open(el) {
    const refs = KIND_ORDER.filter((k) => el.hasAttribute(`data-cms-${k}`)).map((kind) => ({ kind, ref: el.getAttribute(`data-cms-${kind}`) }));
    const media = refs.find((r) => r.kind === "gallery" || r.kind === "image");
    if (media) {
      const { sectionId, path } = parseRef(media.ref);
      closePopover();
      getStudio().open({ focus: { sectionId, path } });
      return;
    }
    showPopover(el, refs);
  }

  function closePopover() {
    if (!popover) return;
    popover.cleanup();
    popover.remove();
    popover = null;
  }

  function showPopover(el, refs) {
    closePopover();
    hideBadge();
    app.session.endTyping();
    const startPast = app.session.state.past.length;
    const ui = new Map();
    const targets = refs.map(({ kind, ref }) => resolveEditTarget(app, ref, kind, el));
    const first = targets[0];
    const body = h("div", { class: "kcms-popover-body" },
      targets.map((tg) => {
        const ctx = app.session.fieldContext(tg.sectionId, ui, app.host);
        const loc = elementLocale(el, app);
        const editor = renderField(ctx, tg.field, tg.path);
        if (tg.field.type === "text" || tg.field.type === "textarea" || tg.field.type === "paragraphs") editor.setAttribute("dir", localeDir(loc));
        return editor;
      }));
    const cancel = () => {
      while (app.session.state.past.length > startPast) app.session.undo();
      closePopover();
    };
    const done = () => {
      app.session.endTyping();
      closePopover();
      el.focus?.({ preventScroll: true });
    };
    const box = h(
      "div",
      { class: "kcms-popover", role: "dialog", attrs: { "aria-label": `${app.t("editing")}: ${app.sectionLabel(first.sectionId)}` } },
      h("div", { class: "kcms-popover-head" },
        h("span", { class: "kcms-popover-title", text: app.sectionLabel(first.sectionId) }),
        btn(app.t("close"), done, { icon: "close", iconOnly: true, variant: "quiet" })),
      body,
      h("div", { class: "kcms-popover-foot" },
        btn(app.t("contentStudio"), () => {
          done();
          getStudio().open({ focus: { sectionId: first.sectionId, path: first.path } });
        }, { variant: "quiet", icon: "studio" }),
        h("span", { class: "kcms-spacer" }),
        btn(app.t("cancel"), cancel, { variant: "ghost" }),
        btn(app.t("apply"), done, { variant: "primary" })),
    );
    el.classList.add("kcms-editing-target");
    const place = () => {
      if (typeof window === "undefined" || window.innerWidth < 640) return;
      const rect = el.getBoundingClientRect();
      const w = box.offsetWidth;
      const hgt = box.offsetHeight;
      let top = rect.bottom + 10;
      if (top + hgt > window.innerHeight - 12) top = Math.max(12, rect.top - hgt - 10);
      const left = Math.min(Math.max(12, rect.left), window.innerWidth - w - 12);
      box.style.top = `${Math.round(top)}px`;
      box.style.left = `${Math.round(left)}px`;
    };
    const onScroll = () => raf(place);
    const onEsc = (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        done();
      }
    };
    box.cleanup = () => {
      el.classList.remove("kcms-editing-target");
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onScroll);
      box.removeEventListener("keydown", onEsc);
    };
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onScroll);
    box.addEventListener("keydown", onEsc);
    app.host.append(box);
    popover = box;
    place();
    raf(() => body.querySelector("input, textarea, select, button")?.focus());
  }

  return api;
}

// ---------------------------------------------------------------------------------------------------------------
// Studio

function routeFrom(opts, config) {
  if (opts?.focus) return { kind: "section", id: opts.focus.sectionId, focus: opts.focus.path || null };
  if (opts?.collection) return { kind: "collection", name: opts.collection };
  if (opts?.settings) return { kind: "settings" };
  if (opts?.section) return { kind: "section", id: opts.section, focus: null };
  const first = config.sections?.[0];
  if (first) return { kind: "section", id: first.id, focus: null };
  if (config.collections?.[0]) return { kind: "collection", name: config.collections[0].name };
  return { kind: "settings" };
}

function createStudio(app, opts = {}) {
  const { config, t, session } = app;
  const container = opts.container ?? null;
  const ui = new Map();
  const inbox = new Map();
  let route = routeFrom(null, config);
  let root = null;
  let overlay = null;
  let head;
  let nav;
  let pane;
  let banners;
  let navSignature = "";

  const api = {
    isOpen: false,
    open,
    close,
    get route() {
      return route;
    },
  };

  function build() {
    head = h("div", { class: "kcms-studio-head" });
    banners = h("div", { class: "kcms-studio-banners" });
    nav = h("div", { class: "kcms-nav", role: "navigation", attrs: { "aria-label": t("contentStudio") } });
    pane = h("div", { class: "kcms-pane", tabindex: "-1" });
    root = h(
      "div",
      { class: ["kcms-studio", container && "kcms-studio-page"], role: container ? "region" : "dialog", attrs: { "aria-modal": container ? undefined : "true", "aria-label": t("contentStudio") } },
      head,
      banners,
      h("div", { class: "kcms-studio-body" }, nav, pane),
    );
    if (container) container.append(root);
    else {
      overlay = h("div", { class: "kcms-studio-overlay", hidden: true }, root);
      app.host.append(overlay);
      overlay.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && !e.defaultPrevented && !app.host.querySelector(".kcms-dialog-overlay")) {
          e.preventDefault();
          close();
        }
      });
    }
  }

  async function open(o = {}) {
    if (!root) build();
    if (o && Object.keys(o).length) route = routeFrom(o, config);
    api.isOpen = true;
    if (overlay) {
      overlay.hidden = false;
      document.documentElement.classList.add("kcms-studio-open");
    }
    app.refreshChrome();
    renderAll();
    try {
      await session.ensureLoaded();
    } catch (error) {
      pane.replaceChildren(h("div", { class: "kcms-empty kcms-empty-error", role: "alert", text: app.t("loadFailed", { message: error?.message ?? String(error) }) }));
      return;
    }
    renderAll();
    pane.focus({ preventScroll: true });
  }

  async function close() {
    if (container || !api.isOpen) return;
    const state = session.state;
    if (state && isDirty(state)) {
      const choice = await confirmDialog(app.host, {
        message: t("closeConfirm"),
        choices: [
          { label: t("discardChanges"), value: "discard", variant: "danger" },
          { label: t("keepEditing"), value: "keep", variant: "ghost" },
          { label: t("closeKeepDraft"), value: "close", variant: "primary" },
        ],
      });
      if (choice === null || choice === "keep") return;
      if (choice === "discard") session.discard();
    }
    api.isOpen = false;
    overlay.hidden = true;
    document.documentElement.classList.remove("kcms-studio-open");
    app.refreshChrome();
  }

  function go(next) {
    route = next;
    renderNav(true);
    renderPane();
    pane.scrollTop = 0;
    pane.focus({ preventScroll: true });
  }

  function renderAll() {
    renderHead();
    renderNav(true);
    renderPane();
  }

  function renderHead() {
    const state = session.state;
    const st = statusText(app);
    const dirty = Boolean(state && isDirty(state));
    head.replaceChildren(
      h("div", { class: "kcms-studio-title" },
        config.siteName && h("strong", { text: config.siteName }),
        h("span", { text: t("contentStudio") })),
      h("div", { class: ["kcms-studio-status", `is-${st.kind}`], attrs: { "aria-live": "polite" } }, h("span", { class: "kcms-dot" }), h("span", { text: st.text })),
      h("div", { class: "kcms-studio-actions" },
        btn(t("undo"), () => session.undo(), { icon: "undo", iconOnly: true, class: "kcms-flip-rtl", disabled: !state || !canUndo(state) }),
        btn(t("redo"), () => session.redo(), { icon: "redo", iconOnly: true, class: "kcms-flip-rtl", disabled: !state || !canRedo(state) }),
        btn(t("discard"), () => app.confirmDiscard(), { variant: "ghost", disabled: !dirty || session.status.saving, class: "kcms-hide-sm" }),
        btn(t("saveAndPublish"), () => app.save(), { variant: "primary", icon: "check", disabled: !dirty || session.status.saving || session.status.conflict }),
        container
          ? h("a", { class: "kcms-btn kcms-btn-ghost", href: config.siteUrl ?? "/", title: config.siteName ?? "/" }, uiIcon("external"), h("span", { class: "kcms-btn-label kcms-hide-sm", text: config.siteName ?? "Site" }))
          : btn(t("close"), () => close(), { icon: "close", iconOnly: true, variant: "quiet" })),
    );
    banners.replaceChildren(...renderBanners(app));
  }

  function renderNav(force) {
    const state = session.state;
    const dirty = state ? new Set(dirtySections(state)) : new Set();
    const signature = JSON.stringify([route, [...dirty], app.inboxCounts, session.meta?.manifest?.sections ?? []]);
    if (!force && signature === navSignature) return;
    navSignature = signature;
    const item = (label, active, onClick, extra) =>
      h("button", { type: "button", class: ["kcms-nav-item", active && "is-active"], attrs: { "aria-current": active ? "page" : undefined }, onClick },
        h("span", { class: "kcms-nav-label", text: label }), extra);
    const sections = (config.sections ?? []).map((s) =>
      item(
        labelOf(s.label, app.locale) || humanize(s.id),
        route.kind === "section" && route.id === s.id,
        () => go({ kind: "section", id: s.id, focus: null }),
        dirty.has(s.id)
          ? h("span", { class: "kcms-dot kcms-dot-dirty", title: t("unsavedChange") })
          : session.hasOverride(s.id) && h("span", { class: "kcms-dot kcms-dot-custom", title: t("customized") }),
      ),
    );
    const cols = (config.collections ?? []).map((c) =>
      item(
        labelOf(c.label, app.locale) || humanize(c.name),
        route.kind === "collection" && route.name === c.name,
        () => go({ kind: "collection", name: c.name }),
        app.inboxCounts[c.name] ? h("span", { class: "kcms-count", text: String(app.inboxCounts[c.name]) }) : null,
      ),
    );
    nav.replaceChildren(
      sections.length && h("div", { class: "kcms-nav-group" }, h("div", { class: "kcms-nav-heading", text: t("sections") }), sections),
      cols.length && h("div", { class: "kcms-nav-group" }, h("div", { class: "kcms-nav-heading", text: t("collections") }), cols),
      h("div", { class: "kcms-nav-group kcms-nav-end" },
        item(t("settings"), route.kind === "settings", () => go({ kind: "settings" }))),
    );
  }

  function renderPane() {
    if (!session.state) {
      pane.replaceChildren(h("div", { class: "kcms-empty", text: t("loading") }));
      return;
    }
    const scroll = pane.scrollTop;
    if (route.kind === "section") pane.replaceChildren(sectionPane(route.id, route.focus));
    else if (route.kind === "collection") pane.replaceChildren(inboxPane(route.name));
    else pane.replaceChildren(settingsPane());
    pane.scrollTop = scroll;
  }

  function sectionPane(sectionId, focus) {
    const section = (config.sections ?? []).find((s) => s.id === sectionId);
    const ctx = session.fieldContext(sectionId, ui, app.host);
    const label = app.sectionLabel(sectionId);
    const canReset = session.hasOverride(sectionId) || (session.state && dirtySections(session.state).includes(sectionId));
    const header = h("div", { class: "kcms-pane-head" },
      h("div", {},
        h("h2", { class: "kcms-pane-title", text: label }),
        section?.description && h("p", { class: "kcms-help", text: labelOf(section.description, app.locale) })),
      h("div", { class: "kcms-row-actions" },
        section?.page && section.page !== location.pathname && h("a", { class: "kcms-btn kcms-btn-ghost", href: section.page }, uiIcon("external"), h("span", { class: "kcms-btn-label", text: t("viewOnPage") })),
        canReset && btn(t("resetSection"), async () => {
          const ok = await confirmDialog(app.host, {
            message: t("resetSectionConfirm", { name: label }),
            cancelLabel: t("cancel"),
            choices: [{ label: t("resetSection"), value: true, variant: "danger" }],
          });
          if (ok) session.resetSection(sectionId);
        }, { variant: "ghost", icon: "refresh" })));
    if (focus) {
      let field = null;
      try {
        field = fieldAtPath(config, sectionId, focus);
      } catch {
        field = null;
      }
      const value = ctx.get(focus);
      if (!field || field.type === "object") field = inferField(value, Array.isArray(value) ? "gallery" : isPlainObject(value) && "src" in value ? "image" : "text");
      const fieldName = labelOf(field.label, app.locale) || humanize(lastKey(focus));
      return h("div", { class: "kcms-pane-inner" },
        header,
        h("div", { class: "kcms-focus-bar" },
          h("span", { class: "kcms-crumb", text: `${label} › ${fieldName}` }),
          btn(t("showFullSection"), () => go({ kind: "section", id: sectionId, focus: null }), { variant: "quiet" })),
        renderField(ctx, { ...field, label: fieldName }, focus));
    }
    if (!section)
      return h("div", { class: "kcms-pane-inner" }, header, h("p", { class: "kcms-empty", text: t("noItems") }));
    return h("div", { class: "kcms-pane-inner" }, header, renderFields(ctx, section.fields ?? [], ""));
  }

  // ----- Inbox

  function inboxState(name) {
    if (!inbox.has(name)) inbox.set(name, { rows: [], cursor: null, status: "all", query: "", loading: false, error: null, loaded: false });
    return inbox.get(name);
  }

  async function loadRows(col, more = false) {
    const st = inboxState(col.name);
    st.loading = true;
    st.error = null;
    if (route.kind === "collection" && route.name === col.name) renderPane();
    try {
      const res = await listCollectionRows(col.name, { sort: "createdAt", dir: "desc", limit: 50, cursor: more ? st.cursor : undefined });
      st.rows = more ? [...st.rows, ...res.rows] : res.rows;
      st.cursor = res.cursor;
      st.loaded = true;
      app.setInboxCount(col.name, st.rows);
    } catch (error) {
      st.error = error?.message ?? String(error);
    } finally {
      st.loading = false;
      if (route.kind === "collection" && route.name === col.name) {
        renderPane();
        renderNav(true);
      }
    }
  }

  function inboxPane(name) {
    const col = (config.collections ?? []).find((c) => c.name === name) ?? { name };
    const st = inboxState(name);
    if (!st.loaded && !st.loading && !st.error) queueMicrotask(() => loadRows(col));
    const counts = countByStatus(st.rows, col);
    const filtered = filterRows(st.rows, { status: st.status, query: st.query }, col);
    const search = h("input", { class: "kcms-input kcms-search", type: "search", value: st.query, placeholder: t("search"), attrs: { "aria-label": t("search") } });
    search.addEventListener("input", () => {
      st.query = search.value;
      const list = pane.querySelector(".kcms-rows");
      list.replaceChildren(...rowCards(col, filterRows(st.rows, { status: st.status, query: st.query }, col)));
    });
    const pills = h("div", { class: "kcms-pills", role: "tablist" },
      ["all", ...statusesOf(col)].map((s) =>
        h("button", {
          type: "button",
          role: "tab",
          class: "kcms-pill",
          attrs: { "aria-selected": String(st.status === s) },
          onClick: () => {
            st.status = s;
            renderPane();
          },
        }, h("span", { text: s === "all" ? t("all") : statusLabel(s) }), h("span", { class: "kcms-pill-count", text: String(counts[s] ?? 0) }))));
    return h("div", { class: "kcms-pane-inner" },
      h("div", { class: "kcms-pane-head" },
        h("h2", { class: "kcms-pane-title", text: labelOf(col.label, app.locale) || humanize(col.name) }),
        btn(t("refresh"), () => loadRows(col), { icon: "refresh", variant: "ghost", disabled: st.loading })),
      h("div", { class: "kcms-inbox-filters" }, search, pills),
      st.error && h("div", { class: "kcms-banner kcms-banner-error", role: "alert", text: st.error }),
      st.loading && !st.rows.length && h("p", { class: "kcms-empty", text: t("loading") }),
      h("div", { class: "kcms-rows" }, rowCards(col, filtered)),
      !st.loading && st.loaded && !filtered.length && h("p", { class: "kcms-empty", text: st.rows.length ? t("noResults") : t("inboxEmpty") }),
      st.cursor && btn(t("loadMore"), () => loadRows(col, true), { variant: "ghost", disabled: st.loading }));
  }

  const statusLabel = (s) => {
    const key = `status_${s}`;
    const text = t(key);
    return text === key ? humanize(s) : text;
  };

  function rowCards(col, rows) {
    const st = inboxState(col.name);
    const dateFmt = new Intl.DateTimeFormat(app.locale === "he" ? "he-IL" : "en-GB", { dateStyle: "medium", timeStyle: "short" });
    return rows.map((row) => {
      const status = rowStatus(row, col);
      const name = contactOf(row, col, "name");
      const email = contactOf(row, col, "email");
      const phone = contactOf(row, col, "phone");
      const cond = row.revision ? { ifRevision: row.revision } : { ifVersion: row.version };
      const replace = (next) => {
        st.rows = st.rows.map((r) => (r.id === row.id ? next : r));
        app.setInboxCount(col.name, st.rows);
        renderPane();
        renderNav(true);
      };
      const select = h("select", { class: "kcms-input kcms-select kcms-select-sm", attrs: { "aria-label": t("status") } },
        statusesOf(col).map((s) => h("option", { value: s, selected: s === status, text: statusLabel(s) })));
      select.addEventListener("change", async () => {
        select.disabled = true;
        try {
          const next = await patchCollectionRow(col.name, row.id, { [statusFieldOf(col)]: select.value }, cond);
          replace(next && next.id ? next : { ...row, data: { ...row.data, [statusFieldOf(col)]: select.value } });
        } catch (error) {
          toast(app.host, error?.isConflict ? t("rowConflict") : error?.message ?? String(error), "error");
          loadRows(col);
        }
      });
      const remove = btn(t("delete"), async () => {
        const ok = await confirmDialog(app.host, { message: t("deleteRowConfirm"), cancelLabel: t("cancel"), choices: [{ label: t("delete"), value: true, variant: "danger" }] });
        if (!ok) return;
        try {
          await deleteCollectionRow(col.name, row.id, cond);
          st.rows = st.rows.filter((r) => r.id !== row.id);
          app.setInboxCount(col.name, st.rows);
          renderPane();
          renderNav(true);
        } catch (error) {
          toast(app.host, error?.isConflict ? t("rowConflict") : error?.message ?? String(error), "error");
          loadRows(col);
        }
      }, { icon: "trash", iconOnly: true, variant: "danger" });
      const subject = labelOf(col.replySubject, app.locale) || `Re: ${config.siteName ?? (typeof location !== "undefined" ? location.hostname : "")}`;
      const mail = email ? mailtoUrl(email, subject) : null;
      const wa = phone ? whatsappUrl(phone, undefined, config.phoneCountryCode) : null;
      return h("div", { class: ["kcms-row-card", `is-${status}`], role: "article" },
        h("div", { class: "kcms-row-head" },
          h("div", { class: "kcms-row-who" },
            h("strong", { text: name ?? email ?? phone ?? row.id }),
            h("time", { text: row.createdAt ? dateFmt.format(new Date(row.createdAt)) : "", attrs: { datetime: row.createdAt ? new Date(row.createdAt).toISOString() : undefined } })),
          h("div", { class: "kcms-row-actions" }, select, remove)),
        h("dl", { class: "kcms-row-fields" }, rowFields(row, col).map((f) => [
          h("dt", { text: labelOf(f.label, app.locale) || (f.format === "items" ? t("items") : humanize(f.key)) }),
          h("dd", {}, fieldValue(f, col)),
        ])),
        (mail || wa) && h("div", { class: "kcms-row-foot" },
          mail && h("a", { class: "kcms-btn kcms-btn-ghost", href: mail }, uiIcon("mail"), h("span", { class: "kcms-btn-label", text: t("replyEmail") })),
          wa && h("a", { class: "kcms-btn kcms-btn-ghost", href: wa, target: "_blank", rel: "noopener noreferrer" }, uiIcon("chat"), h("span", { class: "kcms-btn-label", text: t("replyWhatsApp") }))));
    });
  }

  function fieldValue(f, col) {
    const v = f.value;
    if (f.format === "items") {
      const lines = parseItems(v);
      if (lines) {
        const total = itemsTotal(lines);
        return h("table", { class: "kcms-items" },
          h("thead", {}, h("tr", {}, h("th", { text: "" }), h("th", { text: t("qty") }), h("th", { text: t("lineTotal") }))),
          h("tbody", {}, lines.map((l) => h("tr", {}, h("td", { text: l.name }), h("td", { text: String(l.qty) }), h("td", { text: l.total === null ? "" : formatMoney(l.total) })))),
          total !== null && h("tfoot", {}, h("tr", {}, h("th", { text: t("orderTotal") }), h("td", { text: "" }), h("td", { text: formatMoney(total) }))));
      }
    }
    const text = typeof v === "string" ? v : JSON.stringify(v);
    if (f.format === "email" && mailtoUrl(text)) return h("a", { href: mailtoUrl(text), text, dir: "ltr" });
    if (f.format === "phone") return h("a", { href: `tel:${text.replace(/[^\d+]/g, "")}`, text, dir: "ltr" });
    return h("span", { class: f.format === "multiline" ? "kcms-multiline" : undefined, text, dir: "auto" });
  }

  const formatMoney = (n) => new Intl.NumberFormat(app.locale === "he" ? "he-IL" : "en-GB", { maximumFractionDigits: 2 }).format(n);

  // ----- Settings

  function settingsPane() {
    const meta = session.meta;
    const manifest = meta?.manifest;
    const date = manifest?.updatedAt ? new Intl.DateTimeFormat(app.locale === "he" ? "he-IL" : "en-GB", { dateStyle: "medium", timeStyle: "short" }).format(new Date(manifest.updatedAt)) : "";
    const importBackup = async () => {
      const [file] = await pickFiles({ accept: "application/json,.json" });
      if (!file) return;
      try {
        const parsed = parseBackup(await file.text(), config);
        session.dispatch({ type: "import", sections: parsed.sections });
        toast(app.host, t("imported", { n: Object.keys(parsed.sections).length }), "success", 6000);
        if (parsed.ignored.length) toast(app.host, t("importIgnored", { ids: parsed.ignored.join(", ") }), "info", 6000);
      } catch (error) {
        toast(app.host, error?.message ?? String(error), "error", 6000);
      }
    };
    const resettable = (config.sections ?? []).filter((s) => session.hasOverride(s.id));
    return h("div", { class: "kcms-pane-inner" },
      h("div", { class: "kcms-pane-head" }, h("h2", { class: "kcms-pane-title", text: t("settings") })),
      h("div", { class: "kcms-card" },
        h("p", { text: manifest && manifest.version ? t("publishedVersion", { version: manifest.version, date }) : t("neverPublished") }),
        app.me?.name && h("p", { class: "kcms-help", text: t("signedInAs", { name: app.me.name }) }),
        h("p", { class: "kcms-help", text: t("keyboardHint") })),
      h("div", { class: "kcms-card" },
        h("h3", { class: "kcms-card-title", text: t("backup") }),
        h("div", { class: "kcms-row-actions kcms-wrap" },
          btn(t("exportJson"), () => downloadJson(backupName(config, "backup"), createBackup(session.state.current, { siteName: config.siteName })), { icon: "download", variant: "ghost" }),
          btn(t("importJson"), importBackup, { icon: "upload", variant: "ghost" }))),
      resettable.length > 0 && h("div", { class: "kcms-card" },
        h("h3", { class: "kcms-card-title", text: t("resetSections") }),
        h("ul", { class: "kcms-reset-list" }, resettable.map((s) => {
          const label = labelOf(s.label, app.locale) || humanize(s.id);
          return h("li", {}, h("span", { text: label }), btn(t("resetSection"), async () => {
            const ok = await confirmDialog(app.host, { message: t("resetSectionConfirm", { name: label }), cancelLabel: t("cancel"), choices: [{ label: t("resetSection"), value: true, variant: "danger" }] });
            if (ok) session.resetSection(s.id);
          }, { variant: "ghost", icon: "refresh" }));
        }))),
      h("div", { class: "kcms-card" }, btn(t("signOut"), () => signOut(config, app.page ? config.siteUrl ?? "/" : publicPageHref()), { icon: "logout", variant: "ghost" })));
  }

  session.subscribe((action) => {
    if (!api.isOpen || !root) return;
    if (STRUCTURAL.has(action.type) || (action.type === "status" && !session.status.loading && pane.querySelector(".kcms-empty") && session.state)) renderPane();
    renderHead();
    renderNav(false);
  });

  return api;
}

// ---------------------------------------------------------------------------------------------------------------
// Entry points

function hostElement(app) {
  const host = h("div", { class: "kcms-root", dir: app.dir, lang: app.locale });
  document.body.append(host);
  return host;
}

function bindShortcuts(app, active) {
  const onKey = (e) => {
    if (!app.session.store || !active()) return;
    const mod = e.metaKey || e.ctrlKey;
    if (!mod) return;
    const key = e.key.toLowerCase();
    if (key === "s") {
      e.preventDefault();
      app.save();
      return;
    }
    const typing = e.target && e.target.closest && e.target.closest("input, textarea, select, [contenteditable]");
    if (typing) return;
    if (key === "z" && !e.shiftKey) {
      e.preventDefault();
      app.session.undo();
    } else if ((key === "z" && e.shiftKey) || key === "y") {
      e.preventDefault();
      app.session.redo();
    }
  };
  const onUnload = (e) => {
    const state = app.session.state;
    if (state && isDirty(state)) {
      e.preventDefault();
      e.returnValue = "";
    }
  };
  document.addEventListener("keydown", onKey);
  window.addEventListener("beforeunload", onUnload);
  return () => {
    document.removeEventListener("keydown", onKey);
    window.removeEventListener("beforeunload", onUnload);
  };
}

function warnSchema(config) {
  const problems = validateSchema(config);
  if (problems.length) console.warn(`[kitshn-cms] configuration problems:\n- ${problems.join("\n- ")}`);
  return problems;
}

/**
 * Starts the editor on a public page. Renders the footer login slot for everyone; for callers with `control`, adds
 * the owner toolbar, inline page editing, the Studio and the inbox. Never throws for anonymous visitors.
 */
export async function initCmsEditor(config = {}) {
  warnSchema(config);
  const locale = resolveLocale(config.locale);
  const t = translator(locale, config.strings);
  const slots = [...document.querySelectorAll("[data-cms-auth-slot]")];
  const me = await getMe();
  const inert = { me, canEdit: false, session: null, openStudio() {}, toggleEditMode() {}, destroy() {} };
  if (!me.canControl) {
    if (me.available || config.alwaysShowLogin) renderLoginSlots(slots, me, t);
    return inert;
  }
  const app = createApp(config, me, null);
  app.host = hostElement(app);
  let studio = null;
  const inline = createInline(app, () => studio);
  studio = createStudio(app);
  createToolbar(app, inline, studio);
  createSaveBar(app, inline, studio);
  for (const slot of slots)
    slot.replaceChildren(
      h("button", { type: "button", class: "kcms-auth-btn is-owner", onClick: () => studio.open() }, uiIcon("pencil", 13), h("span", { text: t("editSite") })),
    );
  const unbind = bindShortcuts(app, () => inline.on || studio.isOpen);
  app.refreshChrome();
  app.loadInboxCounts();
  const hash = typeof location !== "undefined" ? location.hash : "";
  if (hash === "#cms-studio") studio.open();
  else if (hash === "#cms-inbox" && config.collections?.length) studio.open({ collection: config.collections[0].name });
  else if (hash === "#cms-edit") inline.toggle(true);
  return {
    me,
    canEdit: true,
    session: app.session,
    openStudio: (o) => studio.open(o),
    toggleEditMode: (on) => inline.toggle(on),
    destroy() {
      unbind();
      inline.toggle(false);
      app.host.remove();
    },
  };
}

/** Mounts the Studio full-page inside container (for an `/admin/` route). */
export async function mountCmsStudio(container, config = {}) {
  warnSchema(config);
  const locale = resolveLocale(config.locale);
  const t = translator(locale, config.strings);
  container.classList.add("kcms-root", "kcms-root-page");
  container.setAttribute("dir", config.dir ?? dirOf(locale));
  container.setAttribute("lang", locale);
  container.replaceChildren(h("div", { class: "kcms-gate" }, h("p", { text: t("loading") })));
  const me = await getMe();
  if (!me.available) {
    container.replaceChildren(h("div", { class: "kcms-gate" }, h("p", { text: t("unavailable") })));
    return { me, canEdit: false, session: null, openStudio() {}, destroy() {} };
  }
  if (!me.canControl) {
    container.replaceChildren(h("div", { class: "kcms-gate" },
      uiIcon("lock", 28),
      h("p", { text: me.signedIn ? t("signedInNoAccess", { name: me.name ?? "" }) : t("noAccess") }),
      btn(t("signInToEdit"), () => login(), { variant: "primary" }),
      me.signedIn && btn(t("signOut"), () => signOut(config, config.siteUrl ?? "/"), { variant: "ghost" })));
    return { me, canEdit: false, session: null, openStudio() {}, destroy() {} };
  }
  container.replaceChildren();
  const app = createApp(config, me, container, { page: true });
  const studio = createStudio(app, { container });
  const unbind = bindShortcuts(app, () => true);
  const hash = typeof location !== "undefined" ? location.hash : "";
  const route = hash === "#inbox" && config.collections?.length ? { collection: config.collections[0].name } : hash === "#settings" ? { settings: true } : {};
  await studio.open(route);
  app.loadInboxCounts();
  return {
    me,
    canEdit: true,
    session: app.session,
    openStudio: (o) => studio.open(o),
    destroy() {
      unbind();
      container.replaceChildren();
    },
  };
}

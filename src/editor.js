// The owner editor: footer login slot, owner toolbar, inline page editing, the schema-driven Content Studio and the
// owner inbox. Anonymous visitors only get the quiet login button (and draft preview chrome on ?draft=<slug>);
// everything else loads for `control` callers.

import {
  CmsError,
  deleteCollectionRow,
  deleteUpload,
  getMe,
  listCollectionRows,
  listUploadsDetailed,
  login,
  logout,
  patchCollectionRow,
  uploadImage,
} from "./client.js";
import { btn, confirmDialog, downloadJson, h, modalDialog, pickFiles, toast, trapTab, uiIcon } from "./dom.js";
import {
  applySubmission,
  collectReferencedUploadIds,
  deleteDraft,
  dismissSubmission,
  draftUrl,
  getActiveDraftId,
  isValidDraftId,
  listDrafts,
  listSubmissions,
  loadDraft,
  publishDraft,
  resolveDraftsConfig,
  sanitizeOrigin,
  sanitizePreviewUrl,
  saveDraft,
  slugifyDraftId,
} from "./drafts.js";
import { localeDir, renderField, renderFields } from "./fields.js";
import { applyCmsToDom, clearCmsCache, loadCmsStore, mergeStore, parseRef, sanitizeUrl, saveCmsSections } from "./hydrate.js";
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
import { cloneJson, deepEqual, getByPath, isPlainObject, joinPath, parsePath } from "./path.js";
import { DEFAULT_LOCALES, fieldAtPath, humanize, labelOf, validateSchema, validateSection } from "./schema.js";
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

const EDITABLE =
  "[data-cms-text],[data-cms-lines],[data-cms-paragraphs],[data-cms-image],[data-cms-bg],[data-cms-gallery],[data-cms-href],[data-cms-tel],[data-cms-mailto],[data-cms-list]";
const KIND_ORDER = ["list", "gallery", "image", "bg", "paragraphs", "lines", "text", "href", "tel", "mailto"];
const STUDIO_FOCUS_KINDS = new Set(["list", "gallery", "image", "bg"]);
/** Actions after which the Studio redraws its pane; field edits redraw only themselves. */
const STRUCTURAL = new Set(["undo", "redo", "discard", "load", "import", "reset-section", "replace-section"]);

const raf = (fn) => (typeof requestAnimationFrame === "function" ? requestAnimationFrame(fn) : setTimeout(fn, 16));
const cancelRaf = (id) => (typeof cancelAnimationFrame === "function" ? cancelAnimationFrame(id) : clearTimeout(id));

let modalSeq = 0;
const modalUid = (prefix = "kcms-m") => `${prefix}-${++modalSeq}`;

function intlLocale(locale) {
  if (locale === "he") return "he-IL";
  if (locale === "ar") return "ar";
  return locale && locale !== "en" ? locale : "en-GB";
}

function isEmbeddedStudioPreview() {
  if (typeof window === "undefined" || !window.parent || window.parent === window) return false;
  try {
    const params = new URLSearchParams(window.location?.search ?? "");
    if (params.get("kcms_preview") === "1") return true;
  } catch {
    // Ignore malformed search string.
  }
  try {
    if (window.parent.__kitshnCmsStudio) return true;
  } catch {
    // Cross-origin parent throws SecurityError; not a same-origin Studio frame.
  }
  return false;
}

function resolveDraftPreviewSrc(previewUrl, siteUrl) {
  const safe = sanitizePreviewUrl(previewUrl);
  if (!safe) return null;
  if (typeof location === "undefined") return safe;
  try {
    const target = new URL(safe);
    if (target.pathname !== "/" && target.pathname !== "") return target.href;
    let curPath = location.pathname || "/";
    if (siteUrl) {
      const sitePath = new URL(siteUrl, location.href).pathname;
      if (sitePath !== "/" && curPath.startsWith(sitePath)) {
        curPath = "/" + curPath.slice(sitePath.length).replace(/^\/+/, "");
      }
    }
    if (curPath && curPath !== "/" && curPath !== "/index.html" && !curPath.startsWith("//") && !curPath.includes("\\")) {
      target.pathname = curPath;
      return sanitizePreviewUrl(target.href) ?? safe;
    }
    return target.href;
  } catch {
    return safe;
  }
}

function withPreviewQuery(href) {
  try {
    const url = new URL(href, typeof location !== "undefined" ? location.href : "https://kitshn-cms.local");
    url.searchParams.set("kcms_preview", "1");
    return url.href;
  } catch {
    return href;
  }
}

function collectValidationProblems(config, storeData, sectionIds) {
  const sections = config?.sections ?? [];
  const problems = [];
  for (const secId of sectionIds) {
    const section = sections.find((s) => s.id === secId);
    if (!section) continue;
    for (const p of validateSection(section, storeData?.[secId] ?? {}, config)) {
      problems.push({ sectionId: secId, ...p });
    }
  }
  return problems;
}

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
  const status = {
    loading: false,
    loaded: false,
    saving: false,
    savingKind: null,
    conflict: false,
    error: null,
    remoteChanged: false,
    lastSavedAt: null,
  };
  let draftsCfg = { enabled: false, param: "draft", schemaVersion: 1 };
  try {
    draftsCfg = resolveDraftsConfig(config);
  } catch {
    draftsCfg = { enabled: false, param: "draft", schemaVersion: 1 };
  }
  let meta = null;
  let store = null;
  let loading = null;
  let frame = 0;
  let remoteDuringSave = null;
  let draftId = draftsCfg.enabled && !config.previewMode ? getActiveDraftId(undefined, draftsCfg.param) : null;
  let draft = null;
  let draftNotFound = false;
  let drafts = [];
  let draftsError = null;
  let submissions = [];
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

  function syncRuntime(currentStore) {
    const rt = runtime();
    if (!rt || rt.config !== config) return;
    rt.draftId = draftId;
    rt.draft = draft;
    rt.draftRevision = draft?.revision ?? null;
    rt.draftNotFound = draftNotFound;
    if (meta) rt.result = meta;
    if (currentStore !== undefined) rt.store = currentStore;
    if (store) rt.editing = isDirty(store.getState());
  }

  function preview() {
    if (frame) return;
    frame = raf(() => {
      frame = 0;
      if (!store) return;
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
      const loadCfg = draftId ? { ...config, cache: false } : config;
      const result = await loadCmsStore(loadCfg, { allSections: true });
      if (!result.available) throw new CmsError(t("unavailable"), { code: "unavailable" });
      if (result.errors.length) throw result.errors[0].error;
      meta = result;
      let base = result.store;
      if (draftId && draftsCfg.enabled) {
        const loaded = await loadDraft(config, draftId);
        if (loaded) {
          draft = loaded;
          draftNotFound = false;
          base = mergeStore(result.store, loaded.sections);
        } else {
          draft = null;
          draftNotFound = true;
        }
      } else {
        draft = null;
        draftNotFound = false;
      }
      if (!store) {
        store = createEditorStore({ base, defaults: config.defaults ?? {} });
        store.subscribe((_state, action) => {
          preview();
          emit(action);
        });
      } else store.dispatch({ type: "load", base, defaults: config.defaults ?? {} });
      syncRuntime(store.getState().current);
      preview();
      Object.assign(status, { loaded: true, conflict: false, remoteChanged: false, error: null });
    } finally {
      status.loading = false;
      emit({ type: "status" });
    }
  }

  const onRemoteChange = (e) => {
    if (status.saving) remoteDuringSave = e.detail?.entry ?? {};
    else if (store && isDirty(store.getState())) {
      status.remoteChanged = true;
      emit({ type: "status" });
    }
  };
  const onHydrated = (e) => {
    // Someone published while this tab had no draft: follow along.
    if (e.detail?.reason === "live" && store && !isDirty(store.getState()) && !status.saving) session.reload().catch(() => {});
  };

  if (typeof document !== "undefined") {
    document.addEventListener("kcms:remote-change", onRemoteChange);
    document.addEventListener("kcms:hydrated", onHydrated);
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
    get draftId() {
      return draftId;
    },
    get draft() {
      return draft;
    },
    get draftNotFound() {
      return draftNotFound;
    },
    get drafts() {
      return drafts;
    },
    get draftsError() {
      return draftsError;
    },
    get submissions() {
      return submissions;
    },
    ensureLoaded() {
      if (!loading)
        loading = load().catch((error) => {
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
    async refreshDrafts() {
      if (!draftsCfg.enabled) return;
      const [draftsRes, subsRes] = await Promise.allSettled([listDrafts(config), listSubmissions(config)]);
      if (draftsRes.status === "fulfilled") {
        drafts = draftsRes.value;
        draftsError = null;
      } else {
        const err = draftsRes.reason;
        draftsError = err instanceof Error ? err.message : String(err);
      }
      if (subsRes.status === "fulfilled") {
        submissions = subsRes.value;
      }
      emit({ type: "status" });
    },
    async switchDraft(nextDraftId) {
      draftId = nextDraftId && isValidDraftId(nextDraftId) ? nextDraftId : null;
      await session.reload();
      await session.refreshDrafts();
    },
    syncDraftMeta(updated) {
      if (!updated || !draftId || updated.id !== draftId) return;
      const existingSections = draft?.sections ?? {};
      draft = {
        ...(draft ?? {}),
        ...updated,
        sections: existingSections,
        sectionIds: Object.keys(existingSections).sort(),
        record: {
          ...(draft?.record ?? {}),
          id: updated.id,
          title: updated.title,
          baseRevision: updated.baseRevision,
          schemaVersion: updated.schemaVersion,
          code: updated.code,
          sectionKeys: updated.sectionKeys,
          updatedAt: updated.updatedAt,
        },
        errors: draft?.errors ?? [],
      };
      draftNotFound = false;
      syncRuntime(store?.getState().current);
      emit({ type: "status" });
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
      status.savingKind = "live";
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
        status.savingKind = null;
        remoteDuringSave = null;
        emit({ type: "status" });
      }
    },
    async saveAsNewDraft({ id, title, code, includeCurrentEdits = true }) {
      if (status.saving) return { ok: false, error: t("savingDraft") };
      status.saving = true;
      status.savingKind = "draft";
      status.error = null;
      emit({ type: "status" });
      try {
        /** @type {Record<string, unknown>} */
        const sections = {};
        if (includeCurrentEdits && store) {
          const state = store.getState();
          const ids = new Set(dirtySections(state));
          if (draft) for (const secId of Object.keys(draft.sections)) ids.add(secId);
          for (const secId of ids) sections[secId] = state.current[secId];
        }
        const saved = await saveDraft(config, {
          id,
          title,
          baseRevision: meta?.manifestRevision ?? null,
          code,
          sections,
          createOnly: true,
        });
        status.lastSavedAt = Date.now();
        await session.refreshDrafts();
        return { ok: true, draft: saved };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const isConflict = Boolean(error && (error.isConflict || error.status === 409));
        status.error = message;
        return { ok: false, error: message, isConflict };
      } finally {
        status.saving = false;
        status.savingKind = null;
        emit({ type: "status" });
      }
    },
    async updateCurrentDraft(opts = {}) {
      if (!draftId || !store || status.saving) return { ok: false, error: t("savingDraft") };
      status.saving = true;
      status.savingKind = "draft";
      status.error = null;
      emit({ type: "status" });
      try {
        const state = store.getState();
        const dirty = dirtySections(state);
        /** @type {Record<string, unknown>} */
        const changedSections = {};
        for (const secId of dirty) changedSections[secId] = state.current[secId];
        const saved = await saveDraft(config, {
          id: draftId,
          ...(opts.title !== undefined ? { title: opts.title } : {}),
          ...(opts.code !== undefined ? { code: opts.code } : {}),
          ...(dirty.length ? { sections: changedSections } : {}),
          expectedRevision: draft?.revision ?? null,
        });
        const mergedSections = { ...(draft?.sections ?? {}), ...changedSections };
        draft = {
          ...(draft ?? {}),
          ...saved,
          sections: mergedSections,
          sectionIds: Object.keys(mergedSections).sort(),
          record: {
            id: saved.id,
            title: saved.title,
            baseRevision: saved.baseRevision,
            schemaVersion: saved.schemaVersion,
            code: saved.code,
            sectionKeys: saved.sectionKeys,
            updatedAt: saved.updatedAt,
          },
          errors: [],
        };
        draftNotFound = false;
        if (dirty.length) store.dispatch({ type: "saved", sectionIds: dirty });
        syncRuntime(store.getState().current);
        status.lastSavedAt = Date.now();
        await session.refreshDrafts();
        return { ok: true, draft: saved };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const isConflict = Boolean(error && (error.isConflict || error.status === 409));
        if (isConflict) status.conflict = true;
        else status.error = message;
        return { ok: false, error: message, isConflict };
      } finally {
        status.saving = false;
        status.savingKind = null;
        emit({ type: "status" });
      }
    },
    async publishCurrentDraft(opts = {}) {
      if (!draftId) return { ok: false, reason: "not_found" };
      if (store && isDirty(store.getState())) {
        const savedDraft = await session.updateCurrentDraft();
        if (!savedDraft.ok) return { ok: false, reason: "draft_save_failed", error: savedDraft.error };
      }
      if (status.saving) return { ok: false, reason: "draft_save_failed", error: t("saving") };
      status.saving = true;
      status.savingKind = "live";
      status.error = null;
      emit({ type: "status" });
      try {
        const res = await publishDraft(config, draftId, opts);
        if (!res.ok) return res;
        if (res.draftDeleted) {
          draftId = null;
          draft = null;
          draftNotFound = false;
        }
        const refreshed = await loadCmsStore({ ...config, cache: false }, { allSections: true });
        meta = refreshed;
        if (store) store.dispatch({ type: "load", base: refreshed.store, defaults: config.defaults ?? {} });
        syncRuntime(refreshed.store);
        preview();
        status.lastSavedAt = Date.now();
        await session.refreshDrafts();
        return res;
      } catch (error) {
        status.error = error instanceof Error ? error.message : String(error);
        return { ok: false, reason: "draft_save_failed", error: status.error };
      } finally {
        status.saving = false;
        status.savingKind = null;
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
    destroy() {
      if (frame) {
        cancelRaf(frame);
        frame = 0;
      }
      if (typeof document !== "undefined") {
        document.removeEventListener("kcms:remote-change", onRemoteChange);
        document.removeEventListener("kcms:hydrated", onHydrated);
      }
      listeners.clear();
    },
  };
  return session;
}

// ---------------------------------------------------------------------------------------------------------------
// Full-viewport linked redesign draft preview (`/?draft=<slug>` with `code.previewUrl`)

function createLinkedDraftPreview({ host, config, t, getDraft, getStore, getDraftId, onRemotePick }) {
  let wrap = null;
  let iframe = null;
  let loadingCover = null;
  let hintBar = null;
  let currentSrc = null;
  let targetOrigin = null;
  let ready = false;
  let inlineEnabled = false;
  let slowTimer = 0;
  let onMessage = null;

  const clearSlowTimer = () => {
    if (slowTimer) {
      clearTimeout(slowTimer);
      slowTimer = 0;
    }
  };

  function pushNow() {
    if (!iframe || !targetOrigin) return;
    const data = getStore();
    if (!data) return;
    const cw = iframe.contentWindow;
    if (!cw) return;
    try {
      cw.postMessage(
        {
          type: "kcms:preview-apply",
          data,
          baseOrigin: typeof location !== "undefined" ? location.origin : "",
          draftId: getDraftId() ?? null,
        },
        targetOrigin,
      );
    } catch {
      // Ignore transient frame unload errors.
    }
  }

  function postInline(enabled) {
    if (!iframe || !targetOrigin) return;
    const cw = iframe.contentWindow;
    if (!cw) return;
    try {
      cw.postMessage({ type: "kcms:preview-inline", enabled: Boolean(enabled) }, targetOrigin);
    } catch {
      // Ignore transient frame errors.
    }
  }

  function clearInlineTarget() {
    if (!iframe || !targetOrigin) return;
    const cw = iframe.contentWindow;
    if (!cw) return;
    try {
      cw.postMessage({ type: "kcms:preview-inline-clear" }, targetOrigin);
    } catch {
      // Ignore transient frame errors.
    }
  }

  function unmount() {
    clearSlowTimer();
    if (onMessage && typeof window !== "undefined") window.removeEventListener("message", onMessage);
    onMessage = null;
    if (wrap) wrap.remove();
    wrap = null;
    iframe = null;
    loadingCover = null;
    hintBar = null;
    currentSrc = null;
    targetOrigin = null;
    ready = false;
    if (typeof document !== "undefined") document.documentElement.classList.remove("kcms-draft-preview-active");
  }

  function mount(src, title) {
    const origin = sanitizeOrigin(src);
    if (!origin) return unmount();
    if (wrap && currentSrc === src && targetOrigin === origin) return;
    unmount();
    currentSrc = src;
    targetOrigin = origin;
    ready = false;

    loadingCover = h("div", { class: "kcms-draft-preview-loading", role: "status" }, h("span", { text: t("loading") }));
    hintBar = h(
      "div",
      { class: "kcms-preview-hint", hidden: true, role: "status" },
      h("span", { text: t("previewSlowHint") }),
      h("a", { class: "kcms-btn kcms-btn-ghost", href: src, target: "_blank", rel: "noopener noreferrer" }, uiIcon("external", 15), h("span", { class: "kcms-btn-label", text: t("openPreviewDirectly") })),
      btn(t("close"), () => {
        if (hintBar) hintBar.hidden = true;
      }, { icon: "close", iconOnly: true, variant: "quiet" }),
    );
    iframe = h("iframe", {
      class: "kcms-draft-preview-frame",
      src,
      title: title || t("livePreview"),
    });
    iframe.addEventListener("load", () => {
      if (loadingCover) loadingCover.hidden = true;
    });
    wrap = h("div", { class: "kcms-draft-preview-wrap" }, hintBar, loadingCover, iframe);
    host.prepend(wrap);
    if (typeof document !== "undefined") document.documentElement.classList.add("kcms-draft-preview-active");

    onMessage = (event) => {
      if (!event || event.origin !== targetOrigin) return;
      if (!iframe || event.source !== iframe.contentWindow) return;
      const msg = event.data;
      if (!isPlainObject(msg)) return;
      if (msg.type === "kcms:preview-ready") {
        ready = true;
        clearSlowTimer();
        if (loadingCover) loadingCover.hidden = true;
        if (hintBar) hintBar.hidden = true;
        pushNow();
        if (inlineEnabled) postInline(true);
        return;
      }
      if (msg.type === "kcms:preview-pick" && typeof onRemotePick === "function" && inlineEnabled) {
        const rawRefs = Array.isArray(msg.refs)
          ? msg.refs.filter((r) => isPlainObject(r) && typeof r.ref === "string" && KIND_ORDER.includes(r.kind))
          : typeof msg.ref === "string" && KIND_ORDER.includes(msg.kind)
            ? [{ kind: msg.kind, ref: msg.ref }]
            : [];
        if (!rawRefs.length) return;
        const fr = iframe.getBoundingClientRect();
        const r = isPlainObject(msg.rect) ? msg.rect : null;
        const rect = r
          ? {
              top: fr.top + Number(r.top || 0),
              left: fr.left + Number(r.left || 0),
              right: fr.left + Number(r.right || 0),
              bottom: fr.top + Number(r.bottom || 0),
              width: Number(r.width || 0),
              height: Number(r.height || 0),
            }
          : { top: fr.top + 80, left: fr.left + 20, right: fr.left + 220, bottom: fr.top + 120, width: 200, height: 40 };
        onRemotePick({ refs: rawRefs, rect, locale: typeof msg.locale === "string" ? msg.locale : "" });
      }
    };
    if (typeof window !== "undefined") window.addEventListener("message", onMessage);

    slowTimer = setTimeout(() => {
      slowTimer = 0;
      if (!ready && hintBar) hintBar.hidden = false;
      if (loadingCover) loadingCover.hidden = true;
    }, 4000);
  }

  function sync() {
    if (typeof window === "undefined" || window.parent !== window || config.previewMode) {
      unmount();
      return;
    }
    const d = getDraft();
    const rawPreview = d?.code?.previewUrl;
    if (!d || !rawPreview) {
      unmount();
      return;
    }
    const src = resolveDraftPreviewSrc(rawPreview, config.siteUrl);
    if (!src) {
      unmount();
      return;
    }
    mount(src, d.title);
    if (ready) pushNow();
  }

  return {
    sync,
    isActive: () => Boolean(wrap),
    pushNow,
    setInlineMode(enabled) {
      inlineEnabled = Boolean(enabled);
      if (wrap) postInline(inlineEnabled);
    },
    clearInlineTarget,
    destroy: unmount,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Shared app context

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1).replace(/\.0$/, "")} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2).replace(/\.00$/, "")} MB`;
}

async function copyText(text) {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to selection copy.
  }
  if (typeof document === "undefined") return false;
  const ta = h("textarea", { value: text, style: { position: "fixed", opacity: "0", pointerEvents: "none" } });
  document.body.append(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  }
  ta.remove();
  return ok;
}

function createApp(config, me, host, opts = {}) {
  const locale = resolveLocale(config.locale);
  const t = translator(locale, config.strings);
  const session = createCmsSession(config);
  let draftsCfg = { enabled: false, param: "draft", schemaVersion: 1 };
  try {
    draftsCfg = resolveDraftsConfig(config);
  } catch {
    draftsCfg = { enabled: false, param: "draft", schemaVersion: 1 };
  }

  function syncDraftQuery(nextDraftId) {
    if (typeof history !== "undefined" && typeof history.replaceState === "function" && typeof location !== "undefined") {
      history.replaceState(null, "", draftUrl(nextDraftId, location.href, draftsCfg.param));
    }
  }

  const app = {
    config,
    me,
    host,
    locale,
    dir: config.dir ?? dirOf(locale),
    t,
    session,
    draftsCfg,
    draftsEnabled: draftsCfg.enabled && !config.previewMode,
    page: Boolean(opts.page),
    isStudioOpen: () => false,
    onContextChanged: () => {},
    linkedPreview: null,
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
    async confirmValidation(storeData, sectionIds) {
      const problems = collectValidationProblems(config, storeData, sectionIds);
      if (!problems.length) return true;
      const proceed = await confirmDialog(app.host, {
        title: t("validationWarningTitle"),
        message: t("validationWarningBody", { n: problems.length }),
        cancelLabel: t("reviewErrors"),
        choices: [{ label: t("publishAnyway"), value: true, variant: "danger" }],
      });
      return Boolean(proceed);
    },
    async save() {
      if (!session.state) return false;
      const changes = changesForSave(session.state);
      if (!changes.length) return true;
      const checkIds = changes.filter((c) => !c.reset).map((c) => c.sectionId);
      if (checkIds.length && !(await app.confirmValidation(session.state.current, checkIds))) return false;
      const ok = await session.save();
      if (ok) toast(app.host, t("saved"), "success");
      else if (session.status.error) toast(app.host, t("saveFailed", { message: session.status.error }), "error", 6000);
      return ok;
    },
    triggerPrimarySave() {
      if (session.draftId) {
        if (session.state && isDirty(session.state)) return app.openDraftSaveModal();
        return;
      }
      return app.save();
    },
    async copyDraftLink(id) {
      if (!id) return;
      const base = app.page ? new URL(config.siteUrl ?? "/", location.href).href : location.href;
      const url = draftUrl(id, base, draftsCfg.param);
      await copyText(url);
      toast(app.host, t("linkCopied"), "success");
    },
    async switchContext(nextDraftId) {
      if (session.state && isDirty(session.state)) {
        const ok = await app.confirmDiscard();
        if (!ok) return false;
      }
      try {
        await session.switchDraft(nextDraftId);
        syncDraftQuery(session.draftId);
        app.linkedPreview?.sync();
        app.onContextChanged();
        app.refreshChrome();
        return true;
      } catch (error) {
        toast(app.host, t("loadFailed", { message: error?.message ?? String(error) }), "error", 6000);
        return false;
      }
    },
    async openNewDraftModal({ mode = "create", draft: existingDraft = null } = {}) {
      const isEdit = mode === "edit" && existingDraft;
      if (mode === "create" && session.state && isDirty(session.state)) {
        const ok = await app.confirmDiscard();
        if (!ok) return;
      }
      let slugTouched = Boolean(isEdit);
      const fallbackSlug = `draft-${Date.now().toString(36).slice(-5)}`;

      const titleId = modalUid("title");
      const slugId = modalUid("slug");
      const previewId = modalUid("preview");
      const branchId = modalUid("branch");
      const prId = modalUid("pr");

      const titleInput = h("input", {
        id: titleId,
        class: "kcms-input",
        type: "text",
        value: isEdit ? existingDraft.title : "",
        placeholder: t("draftTitlePlaceholder"),
        attrs: { autocomplete: "off" },
      });
      const slugInput = h("input", {
        id: slugId,
        class: "kcms-input",
        type: "text",
        value: isEdit ? existingDraft.id : "",
        disabled: Boolean(isEdit),
        attrs: { dir: "ltr", spellcheck: "false", autocomplete: "off", placeholder: "spring-launch" },
      });
      const previewInput = h("input", {
        id: previewId,
        class: "kcms-input",
        type: "url",
        value: isEdit ? existingDraft.code?.previewUrl ?? "" : "",
        attrs: { dir: "ltr", spellcheck: "false", placeholder: "https://pr-12.example.com/" },
      });
      const branchInput = h("input", {
        id: branchId,
        class: "kcms-input",
        type: "text",
        value: isEdit ? existingDraft.code?.branch ?? "" : "",
        attrs: { dir: "ltr", spellcheck: "false", placeholder: "redesign/spring" },
      });
      const prInput = h("input", {
        id: prId,
        class: "kcms-input",
        type: "number",
        value: isEdit && existingDraft.code?.pullRequest ? String(existingDraft.code.pullRequest) : "",
        attrs: { dir: "ltr", min: "1", step: "1", placeholder: "42" },
      });
      const errEl = h("p", { class: "kcms-error", hidden: true, role: "alert" });

      if (!isEdit) {
        titleInput.addEventListener("input", () => {
          if (slugTouched) return;
          const auto = slugifyDraftId(titleInput.value);
          slugInput.value = auto || (titleInput.value.trim() ? fallbackSlug : "");
        });
        slugInput.addEventListener("input", () => {
          slugTouched = slugInput.value.trim().length > 0;
        });
      }

      let modal;
      const submit = async (e) => {
        if (e) e.preventDefault();
        errEl.hidden = true;
        const title = titleInput.value.trim();
        const slug = isEdit ? existingDraft.id : slugifyDraftId(slugInput.value.trim() || title || fallbackSlug);
        if (!isValidDraftId(slug)) {
          errEl.textContent = t("draftSlugInvalid");
          errEl.hidden = false;
          slugInput.focus();
          return;
        }
        const rawPreview = previewInput.value.trim();
        if (rawPreview && !sanitizePreviewUrl(rawPreview)) {
          errEl.textContent = t("draftPreviewUrlInvalid");
          errEl.hidden = false;
          previewInput.focus();
          return;
        }
        const branch = branchInput.value.trim();
        const prNum = prInput.value.trim() ? Number(prInput.value.trim()) : undefined;
        const codeObj = {};
        if (rawPreview) codeObj.previewUrl = rawPreview;
        if (branch) codeObj.branch = branch;
        if (prNum && Number.isInteger(prNum) && prNum > 0) codeObj.pullRequest = prNum;
        const code = Object.keys(codeObj).length ? codeObj : isEdit ? null : undefined;

        submitBtn.disabled = true;
        try {
          if (isEdit) {
            const updated = await saveDraft(config, {
              id: existingDraft.id,
              title: title || existingDraft.id,
              code,
              expectedRevision: existingDraft.revision ?? null,
            });
            if (session.draftId === existingDraft.id) {
              // Update active draft metadata in memory so unsaved edits are never lost.
              session.syncDraftMeta(updated);
            }
            await session.refreshDrafts();
            app.linkedPreview?.sync();
            app.onContextChanged();
            app.refreshChrome();
            toast(app.host, t("draftSaved"), "success");
            modal.close();
            return;
          }

          const includeCurrentEdits = mode === "save-from-live" || mode === "fork";
          const res = await session.saveAsNewDraft({
            id: slug,
            title: title || slug,
            code,
            includeCurrentEdits,
          });
          if (!res.ok) {
            errEl.textContent = res.error;
            errEl.hidden = false;
            return;
          }
          modal.close();
          toast(app.host, t("draftCreated", { title: res.draft.title }), "success");
          try {
            await session.switchDraft(res.draft.id);
            syncDraftQuery(res.draft.id);
            app.linkedPreview?.sync();
            app.onContextChanged();
            app.refreshChrome();
          } catch (switchErr) {
            toast(app.host, t("loadFailed", { message: switchErr?.message ?? String(switchErr) }), "error", 6000);
          }
        } catch (error) {
          errEl.textContent = error instanceof Error ? error.message : String(error);
          errEl.hidden = false;
        } finally {
          submitBtn.disabled = false;
        }
      };

      const submitBtn = btn(isEdit ? t("saveDetails") : t("createDraft"), submit, { variant: "primary", icon: "check" });
      const form = h(
        "form",
        { class: "kcms-draft-form", onSubmit: submit },
        h("div", { class: "kcms-field" }, h("label", { class: "kcms-label", attrs: { for: titleId }, text: t("draftTitle") }), titleInput),
        h(
          "div",
          { class: "kcms-field" },
          h("label", { class: "kcms-label", attrs: { for: slugId }, text: t("draftSlug") }),
          slugInput,
          !isEdit && h("p", { class: "kcms-help", text: t("draftSlugHelp") }),
        ),
        h(
          "div",
          { class: "kcms-field" },
          h("label", { class: "kcms-label", attrs: { for: previewId }, text: t("draftPreviewUrl") }),
          previewInput,
          h("p", { class: "kcms-help", text: t("draftPreviewUrlHelp") }),
        ),
        h(
          "div",
          { class: "kcms-draft-form-row" },
          h("div", { class: "kcms-field" }, h("label", { class: "kcms-label", attrs: { for: branchId }, text: t("draftBranch") }), branchInput),
          h("div", { class: "kcms-field" }, h("label", { class: "kcms-label", attrs: { for: prId }, text: t("draftPrNumber") }), prInput),
        ),
        errEl,
      );
      modal = modalDialog(app.host, {
        title: isEdit ? t("editDraftDetails") : mode === "save-from-live" || mode === "fork" ? t("saveAsNewDraft") : t("newDraft"),
        body: form,
        actions: [btn(t("cancel"), () => modal.close(), { variant: "ghost" }), submitBtn],
      });
      titleInput.focus();
    },
    openDraftSaveModal() {
      if (!session.draftId) return;
      const title = session.draft?.title ?? session.draftId;
      let modal;
      const choiceCard = (label, desc, onClick, opts = {}) =>
        h(
          "button",
          { type: "button", class: ["kcms-choice-card", opts.primary && "is-primary"], onClick },
          h("strong", { class: "kcms-choice-title", text: label }),
          h("span", { class: "kcms-choice-desc", text: desc }),
        );
      const body = h(
        "div",
        { class: "kcms-choice-list" },
        h("p", { class: "kcms-dialog-text", text: t("saveDraftModalIntro") }),
        choiceCard(
          t("updateDraftAction", { title }),
          t("updateDraftDesc"),
          async () => {
            modal.close();
            const res = await session.updateCurrentDraft();
            if (res.ok) toast(app.host, t("draftSaved"), "success");
            else if (res.isConflict) toast(app.host, t("draftConflict"), "error", 6000);
            else toast(app.host, t("draftSaveFailed", { message: res.error }), "error", 6000);
          },
          { primary: true },
        ),
        choiceCard(
          t("forkDraftAction"),
          t("forkDraftDesc"),
          () => {
            modal.close();
            app.openNewDraftModal({ mode: "fork" });
          },
        ),
        choiceCard(
          t("publishDraftAction"),
          t("publishDraftDesc"),
          async () => {
            modal.close();
            await app.publishDraftFlow(session.draftId, { skipConfirm: true });
          },
        ),
      );
      modal = modalDialog(app.host, {
        title: t("saveDraftModalTitle", { title }),
        body,
        actions: [btn(t("cancel"), () => modal.close(), { variant: "ghost" })],
        className: "kcms-dialog-choices",
      });
    },
    async publishDraftFlow(targetDraftId, { force = false, skipConfirm = false } = {}) {
      if (!targetDraftId) return false;
      const isCurrent = targetDraftId === session.draftId;
      const targetSummary =
        (isCurrent ? session.draft : null) ?? session.drafts.find((d) => d.id === targetDraftId) ?? null;
      const draftTitle = targetSummary?.title ?? targetDraftId;

      if (!force && !skipConfirm) {
        const ok = await confirmDialog(app.host, {
          title: t("publishDraft"),
          message: t("publishDraftConfirm", { title: draftTitle }),
          cancelLabel: t("cancel"),
          choices: [{ label: t("publishDraft"), value: true, variant: "primary" }],
        });
        if (!ok) return false;
      }

      if (!force) {
        if (isCurrent && session.state) {
          const sectionIds = [...new Set([...(session.draft?.sectionIds ?? []), ...dirtySections(session.state)])];
          if (sectionIds.length && !(await app.confirmValidation(session.state.current, sectionIds))) return false;
        } else {
          try {
            const loaded = await loadDraft(config, targetDraftId);
            if (loaded && loaded.sectionIds.length) {
              const baseStore = mergeStore(session.meta?.store ?? config.defaults ?? {}, loaded.sections);
              if (!(await app.confirmValidation(baseStore, loaded.sectionIds))) return false;
            }
          } catch {
            // Proceed; publishDraft will surface load errors.
          }
        }
      }

      let res;
      try {
        res = isCurrent
          ? await session.publishCurrentDraft({ force })
          : await publishDraft(config, targetDraftId, { force });
      } catch (error) {
        toast(app.host, t("saveFailed", { message: error?.message ?? String(error) }), "error", 6000);
        return false;
      }
      if (!res.ok) {
        if (res.reason === "base_changed") {
          const confirmForce = await confirmDialog(app.host, {
            title: t("draftBaseChangedTitle"),
            message: t("draftBaseChanged"),
            cancelLabel: t("cancel"),
            choices: [{ label: t("publishAnyway"), value: true, variant: "danger" }],
          });
          if (confirmForce) return app.publishDraftFlow(targetDraftId, { force: true, skipConfirm: true });
          return false;
        }
        const msg = "error" in res && res.error ? res.error : t("draftNotFound", { id: targetDraftId });
        toast(app.host, t("saveFailed", { message: msg }), "error", 6000);
        return false;
      }
      toast(app.host, t("draftPublished"), "success");
      if (!isCurrent) {
        await session.refreshDrafts();
        if (!session.draftId && session.store && !isDirty(session.store.getState())) await session.reload();
      }
      if (isCurrent && res.draftDeleted) {
        syncDraftQuery(null);
      }
      app.linkedPreview?.sync();
      app.onContextChanged();
      app.refreshChrome();
      return true;
    },
    async cleanUnusedUploadsFlow() {
      try {
        const listed = await listUploadsDetailed();
        if (!listed.supported) {
          toast(app.host, t("uploadsListUnsupported"), "info", 5500);
          return { supported: false };
        }
        const uploads = listed.uploads;
        if (!uploads.length) {
          toast(app.host, t("noUploadsFound"), "info");
          return { supported: true, deleted: 0 };
        }
        const live = await loadCmsStore({ ...config, cache: false }, { allSections: true });
        if (live.errors.length > 0) {
          toast(app.host, t("cleanUnusedAborted"), "error", 6000);
          return { supported: true, aborted: true };
        }
        let allDrafts = [];
        let allSubmissions = [];
        if (app.draftsEnabled) {
          try {
            [allDrafts, allSubmissions] = await Promise.all([listDrafts(config), listSubmissions(config)]);
          } catch {
            toast(app.host, t("cleanUnusedAborted"), "error", 6000);
            return { supported: true, aborted: true };
          }
        }
        let loadedDrafts;
        try {
          loadedDrafts = await Promise.all(
            allDrafts.map(async (d) => {
              const loaded = await loadDraft(config, d.id);
              if (!loaded || loaded.errors.length > 0) throw new Error(`Could not load draft ${d.id}`);
              return loaded;
            }),
          );
        } catch {
          toast(app.host, t("cleanUnusedAborted"), "error", 6000);
          return { supported: true, aborted: true };
        }
        const referenced = collectReferencedUploadIds([
          live.store,
          live.overrides,
          ...loadedDrafts.map((d) => d.sections),
          ...allSubmissions.map((s) => s.sections),
          session.state?.current,
        ]);
        const unused = uploads.filter((u) => !referenced.has(u.id));
        if (!unused.length) {
          toast(app.host, t("allUploadsInUse", { n: uploads.length }), "info");
          return { supported: true, deleted: 0 };
        }
        const totalBytes = unused.reduce((sum, u) => sum + (typeof u.sizeBytes === "number" ? u.sizeBytes : 0), 0);
        const sizeLabel = formatBytes(totalBytes);
        const ok = await confirmDialog(app.host, {
          title: t("cleanUnusedUploads"),
          message: t("cleanUnusedConfirm", { n: unused.length, size: sizeLabel }),
          cancelLabel: t("cancel"),
          choices: [{ label: t("deleteUnusedAction", { n: unused.length }), value: true, variant: "danger" }],
        });
        if (!ok) return { supported: true, deleted: 0 };
        let deletedCount = 0;
        let freedBytes = 0;
        for (const item of unused) {
          try {
            await deleteUpload(item.id);
            deletedCount++;
            freedBytes += typeof item.sizeBytes === "number" ? item.sizeBytes : 0;
          } catch {
            // Continue deleting remaining unreferenced files.
          }
        }
        toast(app.host, t("cleanedUnused", { n: deletedCount, size: formatBytes(freedBytes) }), "success", 5000);
        return { supported: true, deleted: deletedCount };
      } catch (error) {
        toast(app.host, t("cleanUnusedFailed", { message: error?.message ?? String(error) }), "error", 6000);
        return { supported: true, error };
      }
    },
    exportDraft() {
      const state = session.state;
      if (!state) return;
      downloadJson(backupName(config, "draft"), createBackup(state.current, { siteName: config.siteName }));
    },
  };
  session.subscribe((action) => {
    if (action.type !== "status") app.linkedPreview?.pushNow();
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
  if (s.saving) return { text: s.savingKind === "draft" ? app.t("savingDraft") : app.t("saving"), kind: "busy" };
  if (!state) return { text: s.loading ? app.t("loading") : "", kind: "idle" };
  const n = changeCount(state);
  if (n === 0) return { text: app.session.draftId ? app.t("noDraftChanges") : app.t("noChanges"), kind: "clean" };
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
    out.push(
      h(
        "div",
        { class: "kcms-banner kcms-banner-warn", role: "alert" },
        h("span", { text: app.session.draftId ? app.t("draftConflict") : app.t("conflict") }),
        btn(app.t("exportDraft"), () => app.exportDraft(), { variant: "ghost", icon: "download" }),
        btn(app.t("reloadLatest"), reload, { variant: "primary", icon: "refresh" }),
      ),
    );
  else if (s.remoteChanged)
    out.push(
      h(
        "div",
        { class: "kcms-banner kcms-banner-info", role: "status" },
        h("span", { text: app.t("remoteChange") }),
        btn(
          app.t("reloadLatest"),
          async () => {
            if (app.session.state && isDirty(app.session.state)) {
              const ok = await confirmDialog(app.host, {
                message: app.t("discardConfirm"),
                cancelLabel: app.t("cancel"),
                choices: [{ label: app.t("reloadLatest"), value: true, variant: "danger" }],
              });
              if (!ok) return;
            }
            reload();
          },
          { variant: "ghost", icon: "refresh" },
        ),
      ),
    );
  if (s.error)
    out.push(h("div", { class: "kcms-banner kcms-banner-error", role: "alert" }, h("span", { text: app.t("saveFailed", { message: s.error }) })));
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Toolbar, draft banner, auth slot and save bar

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
  const draftsBadge = h("span", { class: "kcms-count", hidden: true });
  const draftsBtn = app.draftsEnabled
    ? btn(t("drafts"), () => studio.open({ drafts: true }), { icon: "draft", class: "kcms-tool" })
    : null;
  if (draftsBtn) draftsBtn.append(draftsBadge);
  const badge = h("span", { class: "kcms-count", hidden: true });
  const inboxBtn = (app.config.collections ?? []).length
    ? btn(t("inbox"), () => studio.open({ collection: app.config.collections[0].name }), { icon: "inbox", class: "kcms-tool" })
    : null;
  if (inboxBtn) inboxBtn.append(badge);
  const outBtn = btn(t("signOut"), () => signOut(app.config, publicPageHref()), { icon: "logout", class: "kcms-tool kcms-tool-quiet" });
  const bar = h(
    "div",
    { class: "kcms-toolbar", role: "toolbar", attrs: { "aria-label": t("ownerTools") } },
    editBtn,
    studioBtn,
    draftsBtn,
    inboxBtn,
    outBtn,
  );
  app.host.append(bar);
  app.chrome.add(() => {
    editBtn.setAttribute("aria-pressed", String(inline.on));
    editBtn.querySelector(".kcms-btn-label").textContent = inline.on ? t("doneEditing") : t("editPage");
    if (draftsBtn) {
      const subCount = app.session.submissions.length;
      const draftCount = app.session.drafts.length;
      const count = subCount > 0 ? subCount : draftCount;
      draftsBadge.hidden = count === 0;
      draftsBadge.textContent = count > 99 ? "99+" : String(count);
      draftsBadge.classList.toggle("is-muted", subCount === 0 && draftCount > 0);
    }
    const n = app.totalUnread();
    badge.hidden = n === 0;
    badge.textContent = n > 99 ? "99+" : String(n);
    bar.hidden = studio.isOpen || inline.on;
    app.host.dataset.toolbar = bar.hidden ? "hidden" : "shown";
  });
  return bar;
}

function createDraftBanner(app, studio) {
  const t = app.t;
  const bar = h("div", { class: "kcms-draft-bar kcms-draft-banner", role: "region", attrs: { "aria-label": t("draftBadge") }, hidden: true });
  app.host.append(bar);
  let lastSig = "";

  const syncBarHeight = () => {
    if (typeof document === "undefined") return;
    if (bar.hidden) {
      document.documentElement.classList.remove("kcms-has-draft-bar");
      document.documentElement.style.removeProperty("--kcms-draft-bar-h");
      return;
    }
    const height = Math.ceil(bar.getBoundingClientRect().height || bar.offsetHeight || 0);
    document.documentElement.classList.add("kcms-has-draft-bar");
    if (height > 0) document.documentElement.style.setProperty("--kcms-draft-bar-h", `${height}px`);
  };

  let ro = null;
  if (typeof ResizeObserver === "function") {
    ro = new ResizeObserver(syncBarHeight);
    ro.observe(bar);
  }
  const onResize = () => syncBarHeight();
  if (typeof window !== "undefined") window.addEventListener("resize", onResize);

  app.chrome.add(() => {
    const draftId = app.session.draftId;
    const hide = !draftId || studio.isOpen;
    bar.hidden = hide;
    if (hide) {
      syncBarHeight();
      return;
    }
    const rt = globalThis.__kitshnCms;
    const draft = app.session.draft ?? (rt && rt.draftId === draftId ? rt.draft : null);
    const notFound = app.session.draftNotFound || (rt && rt.draftId === draftId && rt.draftNotFound);
    const title = draft?.title ?? draftId;
    const linkedUrl = draft?.code?.previewUrl ? sanitizePreviewUrl(draft.code.previewUrl) : null;
    const draftsList = app.session.drafts ?? [];
    const dirty = Boolean(app.session.state && isDirty(app.session.state));
    const sectionCount = draft?.sectionIds?.length ?? 0;
    const canPublish = !notFound && !app.session.status.saving && (sectionCount > 0 || dirty);
    const sig = JSON.stringify([draftId, title, notFound, linkedUrl, canPublish, app.session.status.saving, draftsList.map((d) => [d.id, d.title])]);
    if (sig === lastSig) {
      syncBarHeight();
      return;
    }
    lastSig = sig;
    const switcher = h(
      "select",
      { class: "kcms-input kcms-select kcms-select-sm kcms-draft-select", attrs: { "aria-label": t("switchDraft") } },
      h("option", { value: "", selected: false, text: t("liveSite") }),
      draftsList.some((d) => d.id === draftId)
        ? null
        : h("option", { value: draftId, selected: true, text: title }),
      draftsList.map((d) => h("option", { value: d.id, selected: d.id === draftId, text: d.title })),
    );
    switcher.addEventListener("change", () => {
      app.switchContext(switcher.value || null);
    });
    bar.replaceChildren(
      h(
        "div",
        { class: "kcms-draft-bar-info" },
        h("span", { class: "kcms-draft-badge", text: t("draftBadge") }),
        notFound && h("strong", { class: "kcms-draft-bar-title", text: t("draftNotFound", { id: draftId }) }),
        switcher,
      ),
      h(
        "div",
        { class: "kcms-draft-bar-actions" },
        linkedUrl &&
          h(
            "a",
            { class: "kcms-btn kcms-btn-ghost", href: linkedUrl, target: "_blank", rel: "noopener noreferrer" },
            uiIcon("external", 15),
            h("span", { class: "kcms-btn-label", text: t("openPreviewFull") }),
          ),
        !notFound && btn(t("copyShareLink"), () => app.copyDraftLink(draftId), { variant: "ghost", icon: "link" }),
        !notFound && btn(t("publishDraft"), () => app.publishDraftFlow(draftId), { variant: "primary", icon: "send", disabled: !canPublish }),
        btn(t("backToLive"), () => app.switchContext(null), { variant: "quiet" }),
      ),
    );
    raf(syncBarHeight);
  });

  return {
    el: bar,
    destroy() {
      ro?.disconnect();
      if (typeof window !== "undefined") window.removeEventListener("resize", onResize);
      if (typeof document !== "undefined") {
        document.documentElement.classList.remove("kcms-has-draft-bar");
        document.documentElement.style.removeProperty("--kcms-draft-bar-h");
      }
    },
  };
}

function createSaveBar(app, inline, studio) {
  const t = app.t;
  const text = h("span", { class: "kcms-savebar-text" });
  const undoBtn = btn(t("undo"), () => app.session.undo(), { icon: "undo", iconOnly: true, class: "kcms-flip-rtl" });
  const redoBtn = btn(t("redo"), () => app.session.redo(), { icon: "redo", iconOnly: true, class: "kcms-flip-rtl" });
  const discardBtn = btn(t("discard"), () => app.confirmDiscard(), { variant: "ghost" });
  const newDraftBtn = app.draftsEnabled
    ? btn(t("saveAsNewDraft"), () => app.openNewDraftModal({ mode: "save-from-live" }), { variant: "ghost", icon: "draft" })
    : null;
  const saveBtn = btn(t("publishLive"), () => app.triggerPrimarySave(), { variant: "primary", icon: "check" });
  const doneBtn = btn(t("doneEditing"), () => inline.toggle(false), { variant: "quiet" });
  const banners = h("div", { class: "kcms-savebar-banners" });
  const bar = h(
    "div",
    { class: "kcms-savebar", role: "region", attrs: { "aria-label": t("publishLive") }, hidden: true },
    banners,
    h(
      "div",
      { class: "kcms-savebar-row" },
      h("span", { class: "kcms-savebar-status" }, h("span", { class: "kcms-dot" }), text),
      h("div", { class: "kcms-savebar-actions" }, undoBtn, redoBtn, discardBtn, newDraftBtn, saveBtn, doneBtn),
    ),
  );
  app.host.append(bar);
  app.chrome.add(() => {
    const state = app.session.state;
    const dirty = Boolean(state && isDirty(state));
    const inDraft = Boolean(app.session.draftId);
    bar.hidden = studio.isOpen || !(inline.on || dirty || app.session.status.conflict);
    if (bar.hidden) return;
    const st = statusText(app);
    text.textContent = st.text;
    bar.dataset.state = st.kind;
    undoBtn.disabled = !state || !canUndo(state);
    redoBtn.disabled = !state || !canRedo(state);
    discardBtn.disabled = !dirty || app.session.status.saving;
    if (newDraftBtn) {
      newDraftBtn.hidden = inDraft;
      newDraftBtn.disabled = !dirty || app.session.status.saving;
    }
    saveBtn.querySelector(".kcms-btn-label").textContent = inDraft ? t("saveChanges") : t("publishLive");
    saveBtn.disabled = !dirty || app.session.status.saving || app.session.status.conflict;
    doneBtn.hidden = !inline.on;
    banners.replaceChildren(...renderBanners(app));
  });
  return bar;
}

// ---------------------------------------------------------------------------------------------------------------
// Inline page editing (host DOM + linked cross-origin preview iframe)

function elementLocale(el, app, explicitLocale) {
  const lang = explicitLocale || el?.closest?.("[lang]")?.getAttribute("lang") || app.locale;
  return String(lang).slice(0, 2).toLowerCase();
}

function inferField(value, kind) {
  if (kind === "gallery" || (Array.isArray(value) && value.every((v) => isPlainObject(v) && typeof v.src === "string"))) return { type: "gallery" };
  if (kind === "image" || kind === "bg" || (isPlainObject(value) && typeof value.src === "string")) return { type: "image" };
  if (kind === "paragraphs" || (Array.isArray(value) && value.every((v) => typeof v === "string"))) return { type: "paragraphs" };
  if (kind === "lines") return { type: "textarea" };
  if (kind === "tel") return { type: "phone" };
  if (kind === "mailto") return { type: "email" };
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

/** The field and path that edit one `sectionId:path` reference on the page, resolving `{ en, he, ar }` values. */
function resolveEditTarget(app, ref, kind, el, explicitLocale) {
  const { sectionId, path } = parseRef(ref);
  const state = app.session.state;
  const section = state.current[sectionId];
  let editPath = path;
  let value = path ? getByPath(section, path) : section;
  const locales = app.config.locales ?? DEFAULT_LOCALES;
  if (isPlainObject(value) && !Object.hasOwn(value, "src") && locales.some((l) => Object.hasOwn(value, l))) {
    const loc = elementLocale(el, app, explicitLocale);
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
  let backdrop = null;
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
        app.linkedPreview?.setInlineMode(true);
      } else {
        closePopover();
        hideBadge();
        app.linkedPreview?.setInlineMode(false);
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
    openRemotePick({ refs, rect, locale }) {
      if (!api.on || !refs?.length) return;
      const studioFocus = refs.find((r) => STUDIO_FOCUS_KINDS.has(r.kind));
      if (studioFocus) {
        const { sectionId, path } = parseRef(studioFocus.ref);
        closePopover();
        app.linkedPreview?.clearInlineTarget();
        getStudio().open({ focus: { sectionId, path } });
        return;
      }
      showPopover(null, refs, { remote: true, rect, locale });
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
  function badgeLabelFor(el, kind) {
    const ref = el.getAttribute(`data-cms-${kind}`);
    const { sectionId, path } = parseRef(ref);
    let field = null;
    try {
      field = fieldAtPath(app.config, sectionId, path);
    } catch {
      field = null;
    }
    return labelOf(field?.label, app.locale) || humanize(lastKey(path)) || app.sectionLabel(sectionId);
  }
  function onOver(e) {
    const el = popover ? null : target(e.target);
    if (!el) return hideBadge();
    const kind = KIND_ORDER.find((k) => el.hasAttribute(`data-cms-${k}`));
    if (!kind) return hideBadge();
    if (!badge) {
      badge = h("span", { class: "kcms-edit-badge", attrs: { "aria-hidden": "true" } }, uiIcon("pencil", 12), h("span"));
      app.host.append(badge);
    }
    badge.lastChild.textContent = badgeLabelFor(el, kind);
    const rect = el.getBoundingClientRect();
    badge.hidden = false;
    const bw = badge.offsetWidth || 120;
    const anchor = app.dir === "rtl" ? rect.right - bw : rect.left;
    badge.style.top = `${Math.round(Math.max(rect.top - 4, 24))}px`;
    badge.style.left = `${Math.round(Math.min(Math.max(anchor, 8), Math.max(8, window.innerWidth - bw - 8)))}px`;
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
    const studioFocus = refs.find((r) => STUDIO_FOCUS_KINDS.has(r.kind));
    if (studioFocus) {
      const { sectionId, path } = parseRef(studioFocus.ref);
      closePopover();
      getStudio().open({ focus: { sectionId, path } });
      return;
    }
    showPopover(el, refs);
  }

  function closePopover() {
    if (backdrop) {
      backdrop.remove();
      backdrop = null;
    }
    if (!popover) return;
    popover.cleanup();
    popover.remove();
    popover = null;
  }

  function showPopover(el, refs, opts = {}) {
    closePopover();
    hideBadge();
    app.session.endTyping();
    const ui = new Map();
    const targets = refs.map(({ kind, ref }) => resolveEditTarget(app, ref, kind, el, opts.locale));
    const first = targets[0];
    // Snapshot pre-popover section values so Cancel works reliably even at HISTORY_LIMIT.
    const snapshots = new Map();
    for (const tg of targets) {
      if (!snapshots.has(tg.sectionId)) snapshots.set(tg.sectionId, cloneJson(app.session.state.current[tg.sectionId]));
    }
    const body = h(
      "div",
      { class: "kcms-popover-body" },
      targets.map((tg) => {
        const ctx = app.session.fieldContext(tg.sectionId, ui, app.host);
        const loc = elementLocale(el, app, opts.locale);
        const editor = renderField(ctx, tg.field, tg.path);
        if (tg.field.type === "text" || tg.field.type === "textarea" || tg.field.type === "paragraphs") editor.setAttribute("dir", localeDir(loc));
        return editor;
      }),
    );
    const cancel = () => {
      app.session.endTyping();
      for (const [secId, snap] of snapshots) {
        if (!deepEqual(app.session.state.current[secId], snap)) {
          app.session.dispatch({ type: "replace-section", sectionId: secId, value: snap });
        }
      }
      closePopover();
      if (opts.remote) app.linkedPreview?.clearInlineTarget();
      else el?.focus?.({ preventScroll: true });
    };
    const done = () => {
      app.session.endTyping();
      closePopover();
      if (opts.remote) app.linkedPreview?.clearInlineTarget();
      else el?.focus?.({ preventScroll: true });
    };
    const box = h(
      "div",
      { class: "kcms-popover", role: "dialog", attrs: { "aria-label": `${app.t("editing")}: ${app.sectionLabel(first.sectionId)}` } },
      h(
        "div",
        { class: "kcms-popover-head" },
        h("span", { class: "kcms-popover-title", text: app.sectionLabel(first.sectionId) }),
        btn(app.t("close"), done, { icon: "close", iconOnly: true, variant: "quiet" }),
      ),
      body,
      h(
        "div",
        { class: "kcms-popover-foot" },
        btn(
          app.t("contentStudio"),
          () => {
            done();
            getStudio().open({ focus: { sectionId: first.sectionId, path: first.path } });
          },
          { variant: "quiet", icon: "studio" },
        ),
        h("span", { class: "kcms-spacer" }),
        btn(app.t("cancel"), cancel, { variant: "ghost" }),
        btn(app.t("apply"), done, { variant: "primary" }),
      ),
    );
    if (el) el.classList.add("kcms-editing-target");
    const place = () => {
      if (typeof window === "undefined" || window.innerWidth < 640) return;
      const rect = el ? el.getBoundingClientRect() : opts.rect;
      if (!rect) return;
      const w = box.offsetWidth;
      const hgt = box.offsetHeight;
      let top = rect.bottom + 10;
      if (top + hgt > window.innerHeight - 12) top = Math.max(12, rect.top - hgt - 10);
      const rawLeft = app.dir === "rtl" ? rect.right - w : rect.left;
      const left = Math.min(Math.max(12, rawLeft), Math.max(12, window.innerWidth - w - 12));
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
    backdrop = h("div", {
      class: "kcms-popover-backdrop",
      onClick: (e) => {
        e.preventDefault();
        e.stopPropagation();
        done();
      },
    });
    box.cleanup = () => {
      if (el) el.classList.remove("kcms-editing-target");
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onScroll);
      box.removeEventListener("keydown", onEsc);
    };
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onScroll);
    box.addEventListener("keydown", onEsc);
    app.host.append(backdrop, box);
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
  if (opts?.drafts) return { kind: "drafts" };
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
  let bodyEl = null;
  let head;
  let nav;
  let pane;
  let previewHost;
  let banners;
  let navSignature = "";
  let previewOpen = false;
  let previewUrl = null;
  let previewTargetOrigin = null;
  let previewCrossOrigin = false;
  let previewFrame = null;
  let previewUrlEl = null;
  let previewHintEl = null;
  let previewReady = false;
  let previewTimer = 0;
  let previewSlowTimer = 0;
  let onPreviewMessage = null;
  let previewSelectedPage = null;

  const api = {
    isOpen: false,
    open,
    close,
    destroyPreview: closePreview,
    get route() {
      return route;
    },
  };

  app.isStudioOpen = () => api.isOpen;
  app.onContextChanged = () => {
    app.linkedPreview?.sync();
    if (!api.isOpen || !root) return;
    if (previewOpen) {
      const next = resolvePreviewTarget(previewSelectedPage);
      if (!next) closePreview();
      else if (next.url !== previewUrl) openPreview(next.url);
      else pushPreviewNow();
    }
    renderAll();
  };

  function availablePreviewPages() {
    const pages = [];
    const seen = new Set();
    const add = (p, label) => {
      if (!p || typeof p !== "string") return;
      const trimmed = p.trim();
      if (!trimmed || seen.has(trimmed)) return;
      seen.add(trimmed);
      pages.push({ page: trimmed, label: label || trimmed });
    };
    const fallback = config.siteUrl ?? "/";
    for (const s of config.sections ?? []) {
      if (s.page) add(s.page, `${labelOf(s.label, app.locale) || humanize(s.id)} (${s.page})`);
    }
    add(fallback, `${t("liveSite")} (${fallback})`);
    return pages;
  }

  function activeSectionPage() {
    if (route.kind === "section") {
      const sec = (config.sections ?? []).find((s) => s.id === route.id);
      if (sec?.page) return sec.page;
    }
    return config.siteUrl ?? "/";
  }

  function resolvePreviewTarget(pageOverride) {
    if (config.previewMode || typeof location === "undefined") return null;
    const linked = session.draftId && session.draft?.code?.previewUrl ? sanitizePreviewUrl(session.draft.code.previewUrl) : null;
    if (linked && !pageOverride) {
      const targetOrigin = sanitizeOrigin(linked);
      if (targetOrigin) return { url: linked, targetOrigin, crossOrigin: targetOrigin !== location.origin };
    }
    if (linked && pageOverride) {
      const targetOrigin = sanitizeOrigin(linked);
      if (targetOrigin) {
        try {
          const u = new URL(linked);
          const p = new URL(pageOverride, location.href).pathname;
          u.pathname = p;
          const safe = sanitizePreviewUrl(u.href) ?? linked;
          return { url: safe, targetOrigin, crossOrigin: targetOrigin !== location.origin };
        } catch {
          return { url: linked, targetOrigin, crossOrigin: targetOrigin !== location.origin };
        }
      }
    }
    const basePage = pageOverride ?? activeSectionPage();
    const baseHref = new URL(basePage, location.href).href;
    const withDraft = session.draftId ? draftUrl(session.draftId, baseHref, app.draftsCfg.param) : baseHref;
    const sameUrl = withPreviewQuery(withDraft);
    return { url: sameUrl, targetOrigin: location.origin, crossOrigin: false };
  }

  function pushPreviewNow() {
    if (!previewOpen || !previewFrame || !previewTargetOrigin || !session.state) return;
    const cw = previewFrame.contentWindow;
    if (!cw) return;
    try {
      cw.postMessage(
        {
          type: "kcms:preview-apply",
          data: session.state.current,
          baseOrigin: location.origin,
          draftId: session.draftId,
        },
        previewTargetOrigin,
      );
      if (!previewCrossOrigin && !previewReady) {
        try {
          cw.__kitshnCms?.apply?.(session.state.current, "preview");
        } catch {
          // Ignore if same-origin frame has not initialized yet.
        }
      }
    } catch {
      // Ignore transient frame unload errors.
    }
  }

  function schedulePreviewPush() {
    if (!previewOpen) return;
    if (previewTimer) clearTimeout(previewTimer);
    previewTimer = setTimeout(() => {
      previewTimer = 0;
      pushPreviewNow();
    }, 60);
  }

  function closePreview() {
    if (previewTimer) {
      clearTimeout(previewTimer);
      previewTimer = 0;
    }
    if (previewSlowTimer) {
      clearTimeout(previewSlowTimer);
      previewSlowTimer = 0;
    }
    if (onPreviewMessage && typeof window !== "undefined") {
      window.removeEventListener("message", onPreviewMessage);
    }
    onPreviewMessage = null;
    previewOpen = false;
    previewUrl = null;
    previewTargetOrigin = null;
    previewCrossOrigin = false;
    previewFrame = null;
    previewUrlEl = null;
    previewHintEl = null;
    previewReady = false;
    previewSelectedPage = null;
    if (bodyEl) bodyEl.classList.remove("is-preview-open");
    if (root) root.classList.remove("is-preview-open");
    if (previewHost) {
      previewHost.hidden = true;
      previewHost.replaceChildren();
    }
    if (api.isOpen && root) renderHead();
  }

  function openPreview(customUrl) {
    if (!root) return;
    let url = customUrl ?? null;
    let targetOrigin = null;
    let crossOrigin = false;
    if (url) {
      const safe = sanitizePreviewUrl(url);
      if (!safe) return;
      url = safe;
      targetOrigin = sanitizeOrigin(safe);
      crossOrigin = Boolean(targetOrigin && typeof location !== "undefined" && targetOrigin !== location.origin);
      if (!crossOrigin) url = withPreviewQuery(url);
    } else {
      const resolved = resolvePreviewTarget(previewSelectedPage);
      if (!resolved) return;
      url = resolved.url;
      targetOrigin = resolved.targetOrigin;
      crossOrigin = resolved.crossOrigin;
    }
    if (!targetOrigin) return;
    const preservedPage = previewSelectedPage;
    closePreview();
    previewSelectedPage = preservedPage;
    previewOpen = true;
    previewUrl = url;
    previewTargetOrigin = targetOrigin;
    previewCrossOrigin = crossOrigin;
    previewReady = false;

    const iframe = h("iframe", {
      class: "kcms-preview-frame",
      src: url,
      title: t("livePreview"),
    });
    previewFrame = iframe;

    const cleanDisplayUrl = (() => {
      try {
        const u = new URL(url);
        u.searchParams.delete("kcms_preview");
        return crossOrigin ? u.href : `${u.pathname}${u.search}`;
      } catch {
        return url;
      }
    })();

    previewUrlEl = h("span", { class: "kcms-preview-url", text: cleanDisplayUrl, dir: "ltr", title: cleanDisplayUrl });
    previewHintEl = h(
      "div",
      { class: "kcms-preview-hint", hidden: true, role: "status" },
      h("span", { text: t("previewSlowHint") }),
      h("a", { class: "kcms-btn kcms-btn-ghost", href: url, target: "_blank", rel: "noopener noreferrer" }, uiIcon("external", 14), h("span", { class: "kcms-btn-label", text: t("openPreviewDirectly") })),
    );

    onPreviewMessage = (event) => {
      if (!event || event.origin !== previewTargetOrigin) return;
      if (!previewFrame || event.source !== previewFrame.contentWindow) return;
      if (isPlainObject(event.data) && event.data.type === "kcms:preview-ready") {
        previewReady = true;
        if (previewSlowTimer) {
          clearTimeout(previewSlowTimer);
          previewSlowTimer = 0;
        }
        if (previewHintEl) previewHintEl.hidden = true;
        if (typeof event.data.path === "string" && event.data.path && previewUrlEl) {
          const shown = previewCrossOrigin ? `${previewTargetOrigin}${event.data.path}` : event.data.path;
          previewUrlEl.textContent = shown;
          previewUrlEl.title = shown;
        }
        pushPreviewNow();
      }
    };
    if (typeof window !== "undefined") window.addEventListener("message", onPreviewMessage);
    iframe.addEventListener("load", () => {
      if (!previewCrossOrigin) setTimeout(pushPreviewNow, 50);
    });

    if (crossOrigin) {
      previewSlowTimer = setTimeout(() => {
        previewSlowTimer = 0;
        if (!previewReady && previewHintEl) previewHintEl.hidden = false;
      }, 4000);
    }

    const pages = availablePreviewPages();
    const pageSelect =
      pages.length >= 2
        ? (() => {
            const sel = h(
              "select",
              { class: "kcms-input kcms-select kcms-select-sm kcms-preview-page-select", attrs: { "aria-label": t("previewPage") } },
              pages.map((p) =>
                h("option", {
                  value: p.page,
                  selected: p.page === (previewSelectedPage ?? activeSectionPage()),
                  text: p.label,
                }),
              ),
            );
            sel.addEventListener("change", () => {
              previewSelectedPage = sel.value;
              openPreview();
            });
            return sel;
          })()
        : null;

    const externalHref = (() => {
      try {
        const u = new URL(url);
        u.searchParams.delete("kcms_preview");
        return u.href;
      } catch {
        return url;
      }
    })();

    const header = h(
      "div",
      { class: "kcms-preview-head" },
      h(
        "div",
        { class: "kcms-preview-meta" },
        h("span", { class: ["kcms-preview-tag", crossOrigin && "is-cross"], text: crossOrigin ? t("crossOriginPreview") : t("livePreview") }),
        pageSelect,
        previewUrlEl,
      ),
      h(
        "div",
        { class: "kcms-row-actions" },
        btn(t("backToEditor"), () => closePreview(), { variant: "ghost", class: "kcms-preview-back-mobile" }),
        btn(
          t("refresh"),
          () => {
            previewReady = false;
            iframe.src = url;
          },
          { icon: "refresh", iconOnly: true, variant: "quiet" },
        ),
        h(
          "a",
          {
            class: "kcms-btn kcms-btn-quiet kcms-btn-icon",
            href: externalHref,
            target: "_blank",
            rel: "noopener noreferrer",
            title: t("openInNewTab"),
            attrs: { "aria-label": t("openInNewTab") },
          },
          uiIcon("external"),
        ),
        btn(t("close"), () => closePreview(), { icon: "close", iconOnly: true, variant: "quiet" }),
      ),
    );
    previewHost.replaceChildren(header, previewHintEl, iframe);
    previewHost.hidden = false;
    bodyEl.classList.add("is-preview-open");
    root.classList.add("is-preview-open");
    renderHead();
  }

  function build() {
    head = h("div", { class: "kcms-studio-head" });
    banners = h("div", { class: "kcms-studio-banners" });
    nav = h("div", { class: "kcms-nav", role: "navigation", attrs: { "aria-label": t("contentStudio") } });
    pane = h("div", { class: "kcms-pane", tabindex: "-1" });
    previewHost = h("div", { class: "kcms-preview-pane", hidden: true });
    bodyEl = h("div", { class: "kcms-studio-body" }, nav, pane, previewHost);
    root = h(
      "div",
      {
        class: ["kcms-studio", container && "kcms-studio-page"],
        role: container ? "region" : "dialog",
        attrs: { "aria-modal": container ? undefined : "true", "aria-label": t("contentStudio") },
      },
      head,
      banners,
      bodyEl,
    );
    if (container) container.append(root);
    else {
      overlay = h("div", { class: "kcms-studio-overlay", hidden: true }, root);
      app.host.append(overlay);
      overlay.addEventListener("keydown", (e) => {
        if (app.host.querySelector(".kcms-dialog-overlay")) return;
        if (e.key === "Escape" && !e.defaultPrevented) {
          e.preventDefault();
          close();
        } else if (e.key === "Tab") {
          trapTab(root, e);
        }
      });
    }
  }

  async function open(o = {}) {
    if (!root) build();
    if (o && Object.keys(o).length) route = routeFrom(o, config);
    api.isOpen = true;
    if (typeof window !== "undefined") window.__kitshnCmsStudio = true;
    if (overlay) {
      overlay.hidden = false;
      document.documentElement.classList.add("kcms-studio-open");
    }
    app.refreshChrome();
    renderAll();
    try {
      await session.ensureLoaded();
      if (app.draftsEnabled) session.refreshDrafts();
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
    closePreview();
    api.isOpen = false;
    if (typeof window !== "undefined") delete window.__kitshnCmsStudio;
    overlay.hidden = true;
    document.documentElement.classList.remove("kcms-studio-open");
    // Ensure URL, host DOM and linked redesign preview iframe match the latest state on close.
    if (typeof history !== "undefined" && typeof history.replaceState === "function" && typeof location !== "undefined") {
      history.replaceState(null, "", draftUrl(session.draftId, location.href, app.draftsCfg.param));
    }
    app.linkedPreview?.sync();
    app.linkedPreview?.pushNow();
    app.refreshChrome();
  }

  function syncRouteHash(next) {
    if (!container || typeof history === "undefined" || typeof history.replaceState !== "function" || typeof location === "undefined") return;
    const hash =
      next.kind === "drafts"
        ? "#drafts"
        : next.kind === "collection"
          ? "#inbox"
          : next.kind === "settings"
            ? "#settings"
            : "";
    const target = `${location.pathname}${location.search}${hash}`;
    if (target !== `${location.pathname}${location.search}${location.hash}`) history.replaceState(null, "", target);
  }

  function go(next) {
    route = next;
    syncRouteHash(next);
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
    const inDraft = Boolean(session.draftId);
    const draftTitle = session.draft?.title ?? session.draftId ?? "";
    const draftCount = session.drafts.length;
    const subCount = session.submissions.length;
    const livePillText =
      draftCount > 0
        ? `${t("liveSite")} · ${draftCount === 1 ? t("draftCountOne") : t("draftsCount", { n: draftCount })}`
        : t("liveSite");

    const contextBadge = app.draftsEnabled
      ? h(
          "button",
          {
            type: "button",
            class: ["kcms-context-pill", inDraft ? "is-draft" : "is-live"],
            title: inDraft ? t("editingDraft", { title: draftTitle }) : t("editingLive"),
            onClick: () => {
              go({ kind: "drafts" });
              session.refreshDrafts();
            },
          },
          h("span", { class: "kcms-context-tag", text: inDraft ? t("draftBadge") : t("liveBadge") }),
          h("span", { class: "kcms-context-name", text: inDraft ? draftTitle : livePillText }),
          !inDraft && subCount > 0 && h("span", { class: "kcms-count", text: String(subCount) }),
          h("span", { class: "kcms-context-chevron", text: "▾", attrs: { "aria-hidden": "true" } }),
        )
      : null;

    const previewBtn =
      !config.previewMode && !session.draftNotFound
        ? btn(previewOpen ? t("closePreview") : t("livePreview"), () => (previewOpen ? closePreview() : openPreview()), {
            variant: previewOpen ? "primary" : "ghost",
            icon: "eye",
          })
        : null;

    const primarySaveControls = inDraft
      ? dirty
        ? [btn(t("saveChanges"), () => app.openDraftSaveModal(), { variant: "primary", icon: "check", disabled: session.status.saving || session.status.conflict })]
        : [
            btn(t("publishDraft"), () => app.publishDraftFlow(session.draftId), {
              variant: "primary",
              icon: "send",
              disabled: session.status.saving || session.draftNotFound || !(session.draft?.sectionIds?.length),
            }),
          ]
      : [
          app.draftsEnabled &&
            btn(t("saveAsNewDraft"), () => app.openNewDraftModal({ mode: "save-from-live" }), {
              variant: "ghost",
              icon: "draft",
              disabled: !dirty || session.status.saving,
            }),
          btn(t("publishLive"), () => app.save(), { variant: "primary", icon: "check", disabled: !dirty || session.status.saving || session.status.conflict }),
        ];

    const siteLinkHref = inDraft && !session.draftNotFound
      ? draftUrl(session.draftId, config.siteUrl ?? "/", app.draftsCfg.param)
      : config.siteUrl ?? "/";

    head.replaceChildren(
      h("div", { class: "kcms-studio-title" }, config.siteName && h("strong", { text: config.siteName }), h("span", { text: t("contentStudio") })),
      contextBadge,
      h("div", { class: ["kcms-studio-status", `is-${st.kind}`], attrs: { "aria-live": "polite" } }, h("span", { class: "kcms-dot" }), h("span", { text: st.text })),
      h(
        "div",
        { class: "kcms-studio-actions" },
        previewBtn,
        btn(t("undo"), () => session.undo(), { icon: "undo", iconOnly: true, class: "kcms-flip-rtl", disabled: !state || !canUndo(state) }),
        btn(t("redo"), () => session.redo(), { icon: "redo", iconOnly: true, class: "kcms-flip-rtl", disabled: !state || !canRedo(state) }),
        btn(t("discard"), () => app.confirmDiscard(), { variant: "ghost", disabled: !dirty || session.status.saving }),
        ...primarySaveControls,
        container
          ? h(
              "a",
              { class: "kcms-btn kcms-btn-ghost", href: siteLinkHref, title: config.siteName ?? "/" },
              uiIcon("external"),
              h("span", { class: "kcms-btn-label kcms-hide-sm", text: config.siteName ?? "Site" }),
            )
          : btn(t("close"), () => close(), { icon: "close", iconOnly: true, variant: "quiet" }),
      ),
    );
    banners.replaceChildren(...renderBanners(app));
  }

  function renderNav(force) {
    const state = session.state;
    const dirty = state ? new Set(dirtySections(state)) : new Set();
    const signature = JSON.stringify([
      route,
      [...dirty],
      app.inboxCounts,
      session.meta?.manifest?.sections ?? [],
      session.draftId,
      session.drafts.length,
      session.submissions.length,
    ]);
    if (!force && signature === navSignature) return;
    navSignature = signature;
    const item = (label, active, onClick, extra) =>
      h(
        "button",
        { type: "button", class: ["kcms-nav-item", active && "is-active"], attrs: { "aria-current": active ? "page" : undefined }, onClick },
        h("span", { class: "kcms-nav-label", text: label }),
        extra,
      );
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
    const draftsBadgeCount = session.submissions.length;
    const metaGroups = h(
      "div",
      { class: "kcms-nav-meta" },
      app.draftsEnabled &&
        h(
          "div",
          { class: "kcms-nav-group" },
          h("div", { class: "kcms-nav-heading", text: t("drafts") }),
          item(
            t("drafts"),
            route.kind === "drafts",
            () => {
              go({ kind: "drafts" });
              session.refreshDrafts();
            },
            draftsBadgeCount > 0
              ? h("span", { class: "kcms-count", text: String(draftsBadgeCount) })
              : session.drafts.length > 0
                ? h("span", { class: "kcms-pill-count", text: String(session.drafts.length) })
                : null,
          ),
        ),
      cols.length && h("div", { class: "kcms-nav-group" }, h("div", { class: "kcms-nav-heading", text: t("collections") }), cols),
      h("div", { class: "kcms-nav-group kcms-nav-end" }, item(t("settings"), route.kind === "settings", () => go({ kind: "settings" }))),
    );
    nav.replaceChildren(
      sections.length && h("div", { class: "kcms-nav-group kcms-nav-sections-group" }, h("div", { class: "kcms-nav-heading", text: t("sections") }), sections),
      metaGroups,
    );
  }

  function renderPane() {
    if (!session.state) {
      pane.replaceChildren(h("div", { class: "kcms-empty", text: t("loading") }));
      return;
    }
    const scroll = pane.scrollTop;
    if (route.kind === "section") pane.replaceChildren(sectionPane(route.id, route.focus));
    else if (route.kind === "drafts") pane.replaceChildren(draftsPane());
    else if (route.kind === "collection") pane.replaceChildren(inboxPane(route.name));
    else pane.replaceChildren(settingsPane());
    pane.scrollTop = scroll;
  }

  function sectionPane(sectionId, focus) {
    const section = (config.sections ?? []).find((s) => s.id === sectionId);
    const ctx = session.fieldContext(sectionId, ui, app.host);
    const label = app.sectionLabel(sectionId);
    const canReset = !config.authoritative && (session.hasOverride(sectionId) || (session.state && dirtySections(session.state).includes(sectionId)));
    const pageHref =
      section?.page && section.page !== location.pathname
        ? session.draftId && !session.draftNotFound
          ? draftUrl(session.draftId, section.page, app.draftsCfg.param)
          : section.page
        : null;
    const header = h(
      "div",
      { class: "kcms-pane-head" },
      h("div", {}, h("h2", { class: "kcms-pane-title", text: label }), section?.description && h("p", { class: "kcms-help", text: labelOf(section.description, app.locale) })),
      h(
        "div",
        { class: "kcms-row-actions" },
        pageHref && h("a", { class: "kcms-btn kcms-btn-ghost", href: pageHref }, uiIcon("external"), h("span", { class: "kcms-btn-label", text: t("viewOnPage") })),
        canReset &&
          btn(
            t("resetSection"),
            async () => {
              const ok = await confirmDialog(app.host, {
                message: t("resetSectionConfirm", { name: label }),
                cancelLabel: t("cancel"),
                choices: [{ label: t("resetSection"), value: true, variant: "danger" }],
              });
              if (ok) session.resetSection(sectionId);
            },
            { variant: "ghost", icon: "refresh" },
          ),
      ),
    );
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
      return h(
        "div",
        { class: "kcms-pane-inner" },
        header,
        h(
          "div",
          { class: "kcms-focus-bar" },
          h("span", { class: "kcms-crumb", text: `${label} › ${fieldName}` }),
          btn(t("showFullSection"), () => go({ kind: "section", id: sectionId, focus: null }), { variant: "quiet" }),
        ),
        renderField(ctx, { ...field, label: fieldName }, focus),
      );
    }
    if (!section) return h("div", { class: "kcms-pane-inner" }, header, h("p", { class: "kcms-empty", text: t("noItems") }));
    return h("div", { class: "kcms-pane-inner" }, header, renderFields(ctx, section.fields ?? [], ""));
  }

  // ----- Drafts & Agent Submissions

  function draftsPane() {
    const dateFmt = new Intl.DateTimeFormat(intlLocale(app.locale), { dateStyle: "medium", timeStyle: "short" });
    const liveRev = session.meta?.manifestRevision ?? null;
    const inDraft = Boolean(session.draftId);
    const activeTitle = session.draft?.title ?? session.draftId ?? "";

    const contextCard = h(
      "div",
      { class: ["kcms-card", "kcms-draft-context", inDraft ? "is-draft" : "is-live"] },
      h(
        "div",
        { class: "kcms-draft-card-head" },
        h(
          "div",
          {},
          h("span", { class: ["kcms-context-tag", inDraft ? "is-draft" : "is-live"], text: inDraft ? t("draftBadge") : t("liveBadge") }),
          h("strong", { class: "kcms-draft-card-title", text: inDraft ? t("editingDraft", { title: activeTitle }) : t("editingLive") }),
        ),
        inDraft &&
          h(
            "div",
            { class: "kcms-row-actions kcms-wrap" },
            btn(t("livePreview"), () => openPreview(), { variant: "ghost", icon: "eye" }),
            btn(t("switchToLive"), () => app.switchContext(null), { variant: "ghost" }),
          ),
      ),
    );

    const errorBanner = session.draftsError
      ? h(
          "div",
          { class: "kcms-banner kcms-banner-error kcms-card", role: "alert" },
          h("span", { text: t("draftsLoadFailed", { message: session.draftsError }) }),
          btn(t("retry"), () => session.refreshDrafts().then(() => renderPane()), { variant: "ghost", icon: "refresh" }),
        )
      : null;

    const draftCards = session.drafts.map((d) => {
      const isActive = session.draftId === d.id;
      const isStale = Boolean(liveRev && d.baseRevision !== liveRev);
      const updated = d.updatedAt ? dateFmt.format(new Date(d.updatedAt)) : "";
      const prMeta = [];
      if (d.code?.pullRequest) prMeta.push(t("linkedPr", { n: d.code.pullRequest }));
      if (d.code?.branch) prMeta.push(d.code.branch);
      if (d.code?.previewUrl) prMeta.push(d.code.previewUrl);
      const canPublishCard = !session.status.saving && d.sectionIds.length > 0;

      return h(
        "div",
        { class: ["kcms-card", "kcms-draft-card", isActive && "is-active"], role: "article", dataset: { draftId: d.id } },
        h(
          "div",
          { class: "kcms-draft-card-head" },
          h(
            "div",
            { class: "kcms-draft-card-meta" },
            h("strong", { class: "kcms-draft-card-title", text: d.title }),
            h("span", { class: "kcms-draft-slug", text: `?${app.draftsCfg.param}=${d.id}`, dir: "ltr" }),
            updated && h("time", { class: "kcms-help", text: updated }),
          ),
          h(
            "div",
            { class: "kcms-draft-tags" },
            isActive && h("span", { class: "kcms-draft-tag is-active", text: t("currentlyEditing") }),
            isStale && h("span", { class: "kcms-draft-tag is-warn", text: t("draftStaleNotice") }),
            h("span", {
              class: "kcms-draft-tag",
              text:
                d.sectionIds.length === 1
                  ? t("draftModifiedSection")
                  : d.sectionIds.length > 1
                    ? t("draftModifiedSections", { n: d.sectionIds.length })
                    : t("draftNoSections"),
            }),
          ),
        ),
        d.sectionIds.length > 0 && h("div", { class: "kcms-draft-sections" }, d.sectionIds.map((id) => h("span", { class: "kcms-section-chip", text: app.sectionLabel(id) }))),
        prMeta.length > 0 && h("p", { class: "kcms-help kcms-draft-pr", text: prMeta.join(" · "), dir: "ltr" }),
        h(
          "div",
          { class: "kcms-row-actions kcms-wrap kcms-draft-actions" },
          !isActive &&
            btn(
              t("editInStudio"),
              async () => {
                const ok = await app.switchContext(d.id);
                if (ok && config.sections?.[0]) go({ kind: "section", id: config.sections[0].id, focus: null });
              },
              { variant: "primary", icon: "pencil" },
            ),
          btn(
            d.code?.previewUrl ? t("openRedesignPreview") : t("livePreview"),
            async () => {
              if (session.draftId !== d.id) {
                const ok = await app.switchContext(d.id);
                if (!ok) return;
              }
              if (config.sections?.[0]) go({ kind: "section", id: config.sections[0].id, focus: null });
              openPreview(d.code?.previewUrl ?? undefined);
            },
            { variant: "ghost", icon: "eye" },
          ),
          btn(t("copyShareLink"), () => app.copyDraftLink(d.id), { variant: "ghost", icon: "link" }),
          btn(t("editDraftDetails"), () => app.openNewDraftModal({ mode: "edit", draft: d }), { variant: "ghost", icon: "branch" }),
          btn(t("publishDraft"), () => app.publishDraftFlow(d.id), { variant: "ghost", icon: "send", disabled: !canPublishCard }),
          btn(
            t("delete"),
            async () => {
              const ok = await confirmDialog(app.host, {
                message: t("deleteDraftConfirm", { title: d.title }),
                cancelLabel: t("cancel"),
                choices: [{ label: t("delete"), value: true, variant: "danger" }],
              });
              if (!ok) return;
              try {
                await deleteDraft(config, d.id);
                if (session.draftId === d.id) {
                  session.discard();
                  await app.switchContext(null);
                } else {
                  await session.refreshDrafts();
                }
                toast(app.host, t("draftDeleted"), "success");
                renderAll();
              } catch (error) {
                toast(app.host, error?.message ?? String(error), "error", 6000);
              }
            },
            { variant: "danger", icon: "trash" },
          ),
        ),
      );
    });

    const submissionCards = session.submissions.map((sub) => {
      const created = sub.createdAt ? dateFmt.format(new Date(sub.createdAt)) : "";
      return h(
        "div",
        { class: "kcms-card kcms-submission-card", role: "article", dataset: { submissionRowId: sub.rowId } },
        h(
          "div",
          { class: "kcms-draft-card-head" },
          h(
            "div",
            { class: "kcms-draft-card-meta" },
            h("strong", { class: "kcms-draft-card-title", text: sub.title }),
            h("span", { class: "kcms-draft-slug", text: t("submissionForDraft", { id: sub.draftId }) }),
            created && h("time", { class: "kcms-help", text: created }),
          ),
          h(
            "div",
            { class: "kcms-row-actions" },
            btn(
              t("applySubmission"),
              async () => {
                if (session.draftId === sub.draftId && session.state && isDirty(session.state)) {
                  const ok = await app.confirmDiscard();
                  if (!ok) return;
                }
                try {
                  const res = await applySubmission(config, sub.rowId);
                  toast(app.host, t("submissionApplied", { id: res.draftId }), "success");
                  if (session.draftId === res.draftId) await session.reload();
                  await session.refreshDrafts();
                  renderAll();
                } catch (error) {
                  toast(app.host, t("submissionFailed", { message: error?.message ?? String(error) }), "error", 6000);
                }
              },
              { variant: "primary", icon: "check" },
            ),
            btn(
              t("dismissSubmission"),
              async () => {
                const ok = await confirmDialog(app.host, {
                  message: t("dismissSubmissionConfirm"),
                  cancelLabel: t("cancel"),
                  choices: [{ label: t("dismissSubmission"), value: true, variant: "danger" }],
                });
                if (!ok) return;
                try {
                  await dismissSubmission(config, sub.rowId);
                  await session.refreshDrafts();
                  toast(app.host, t("submissionDismissed"), "info");
                  renderAll();
                } catch (error) {
                  toast(app.host, error?.message ?? String(error), "error", 6000);
                }
              },
              { variant: "ghost", icon: "trash" },
            ),
          ),
        ),
        sub.note && h("p", { class: "kcms-submission-note", text: sub.note }),
        h("div", { class: "kcms-draft-sections" }, sub.sectionIds.map((id) => h("span", { class: "kcms-section-chip", text: app.sectionLabel(id) }))),
      );
    });

    return h(
      "div",
      { class: "kcms-pane-inner" },
      h(
        "div",
        { class: "kcms-pane-head" },
        h("h2", { class: "kcms-pane-title", text: t("drafts") }),
        h(
          "div",
          { class: "kcms-row-actions" },
          btn(t("refresh"), () => session.refreshDrafts().then(() => renderPane()), { icon: "refresh", variant: "ghost" }),
          btn(t("newDraft"), () => app.openNewDraftModal({ mode: "create" }), { icon: "plus", variant: "primary" }),
        ),
      ),
      errorBanner,
      contextCard,
      submissionCards.length > 0 && h("div", { class: "kcms-submissions-group" }, h("h3", { class: "kcms-section-subheading", text: t("agentSubmissions") }), submissionCards),
      draftCards.length > 0 ? draftCards : !session.draftsError && h("p", { class: "kcms-empty", text: t("noDrafts") }),
    );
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
    const rowsEl = h("div", { class: "kcms-rows" }, rowCards(col, filtered));
    const emptyEl = h("p", {
      class: "kcms-empty",
      hidden: st.loading || !st.loaded || filtered.length > 0,
      text: st.rows.length ? t("noResults") : t("inboxEmpty"),
    });
    const search = h("input", { class: "kcms-input kcms-search", type: "search", value: st.query, placeholder: t("search"), attrs: { "aria-label": t("search") } });
    search.addEventListener("input", () => {
      st.query = search.value;
      const nextFiltered = filterRows(st.rows, { status: st.status, query: st.query }, col);
      rowsEl.replaceChildren(...rowCards(col, nextFiltered));
      emptyEl.hidden = st.loading || !st.loaded || nextFiltered.length > 0;
      emptyEl.textContent = st.rows.length ? t("noResults") : t("inboxEmpty");
    });
    const pills = h(
      "div",
      { class: "kcms-pills", role: "tablist" },
      ["all", ...statusesOf(col)].map((s) =>
        h(
          "button",
          {
            type: "button",
            role: "tab",
            class: "kcms-pill",
            attrs: { "aria-selected": String(st.status === s) },
            onClick: () => {
              st.status = s;
              renderPane();
            },
          },
          h("span", { text: s === "all" ? t("all") : statusLabel(s) }),
          h("span", { class: "kcms-pill-count", text: String(counts[s] ?? 0) }),
        ),
      ),
    );
    return h(
      "div",
      { class: "kcms-pane-inner" },
      h(
        "div",
        { class: "kcms-pane-head" },
        h("h2", { class: "kcms-pane-title", text: labelOf(col.label, app.locale) || humanize(col.name) }),
        btn(t("refresh"), () => loadRows(col), { icon: "refresh", variant: "ghost", disabled: st.loading }),
      ),
      h("div", { class: "kcms-inbox-filters" }, search, pills),
      st.error && h("div", { class: "kcms-banner kcms-banner-error", role: "alert", text: st.error }),
      st.loading && !st.rows.length && h("p", { class: "kcms-empty", text: t("loading") }),
      rowsEl,
      emptyEl,
      st.cursor && btn(t("loadMore"), () => loadRows(col, true), { variant: "ghost", disabled: st.loading }),
    );
  }

  const statusLabel = (s) => {
    const key = `status_${s}`;
    const text = t(key);
    return text === key ? humanize(s) : text;
  };

  function rowCards(col, rows) {
    const st = inboxState(col.name);
    const dateFmt = new Intl.DateTimeFormat(intlLocale(app.locale), { dateStyle: "medium", timeStyle: "short" });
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
      const select = h(
        "select",
        { class: "kcms-input kcms-select kcms-select-sm", attrs: { "aria-label": t("status") } },
        statusesOf(col).map((s) => h("option", { value: s, selected: s === status, text: statusLabel(s) })),
      );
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
      const remove = btn(
        t("delete"),
        async () => {
          const ok = await confirmDialog(app.host, {
            message: t("deleteRowConfirm"),
            cancelLabel: t("cancel"),
            choices: [{ label: t("delete"), value: true, variant: "danger" }],
          });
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
        },
        { icon: "trash", iconOnly: true, variant: "danger" },
      );
      const subject = labelOf(col.replySubject, app.locale) || `Re: ${config.siteName ?? (typeof location !== "undefined" ? location.hostname : "")}`;
      const mail = email ? mailtoUrl(email, subject) : null;
      const wa = phone ? whatsappUrl(phone, undefined, config.phoneCountryCode) : null;
      return h(
        "div",
        { class: ["kcms-row-card", `is-${status}`], role: "article" },
        h(
          "div",
          { class: "kcms-row-head" },
          h(
            "div",
            { class: "kcms-row-who" },
            h("strong", { text: name ?? email ?? phone ?? row.id }),
            h("time", { text: row.createdAt ? dateFmt.format(new Date(row.createdAt)) : "", attrs: { datetime: row.createdAt ? new Date(row.createdAt).toISOString() : undefined } }),
          ),
          h("div", { class: "kcms-row-actions" }, select, remove),
        ),
        h(
          "dl",
          { class: "kcms-row-fields" },
          rowFields(row, col).map((f) => [
            h("dt", { text: labelOf(f.label, app.locale) || (f.format === "items" ? t("items") : humanize(f.key)) }),
            h("dd", {}, fieldValue(f, dateFmt)),
          ]),
        ),
        (mail || wa) &&
          h(
            "div",
            { class: "kcms-row-foot" },
            mail && h("a", { class: "kcms-btn kcms-btn-ghost", href: mail }, uiIcon("mail"), h("span", { class: "kcms-btn-label", text: t("replyEmail") })),
            wa && h("a", { class: "kcms-btn kcms-btn-ghost", href: wa, target: "_blank", rel: "noopener noreferrer" }, uiIcon("chat"), h("span", { class: "kcms-btn-label", text: t("replyWhatsApp") })),
          ),
      );
    });
  }

  function fieldValue(f, dateFmt) {
    const v = f.value;
    if (f.format === "items") {
      const lines = parseItems(v);
      if (lines) {
        const total = itemsTotal(lines);
        return h(
          "table",
          { class: "kcms-items" },
          h("thead", {}, h("tr", {}, h("th", { text: "" }), h("th", { text: t("qty") }), h("th", { text: t("lineTotal") }))),
          h("tbody", {}, lines.map((l) => h("tr", {}, h("td", { text: l.name }), h("td", { text: String(l.qty) }), h("td", { text: l.total === null ? "" : formatMoney(l.total) })))),
          total !== null && h("tfoot", {}, h("tr", {}, h("th", { text: t("orderTotal") }), h("td", { text: "" }), h("td", { text: formatMoney(total) }))),
        );
      }
    }
    if (f.format === "date") {
      const d = typeof v === "number" || typeof v === "string" ? new Date(v) : null;
      if (d && !Number.isNaN(d.getTime())) {
        return h("time", { text: dateFmt.format(d), attrs: { datetime: d.toISOString() } });
      }
    }
    const text = typeof v === "string" ? v : JSON.stringify(v);
    if (f.format === "email" && mailtoUrl(text)) return h("a", { href: mailtoUrl(text), text, dir: "ltr" });
    if (f.format === "phone") {
      const tel = text.replace(/[^\d+]/g, "");
      if (/\d/.test(tel)) return h("a", { href: `tel:${tel}`, text, dir: "ltr" });
    }
    return h("span", { class: f.format === "multiline" ? "kcms-multiline" : undefined, text, dir: "auto" });
  }

  const formatMoney = (n) => new Intl.NumberFormat(intlLocale(app.locale), { maximumFractionDigits: 2 }).format(n);

  // ----- Settings

  function settingsPane() {
    const meta = session.meta;
    const manifest = meta?.manifest;
    const date = manifest?.updatedAt ? new Intl.DateTimeFormat(intlLocale(app.locale), { dateStyle: "medium", timeStyle: "short" }).format(new Date(manifest.updatedAt)) : "";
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
    const resettable = config.authoritative ? [] : (config.sections ?? []).filter((s) => session.hasOverride(s.id));
    const mediaNote = h("p", { class: "kcms-help", hidden: true });
    const cleanBtn = btn(
      t("cleanUnusedUploads"),
      async () => {
        cleanBtn.disabled = true;
        const lbl = cleanBtn.querySelector(".kcms-btn-label");
        if (lbl) lbl.textContent = t("scanningUploads");
        try {
          const outcome = await app.cleanUnusedUploadsFlow();
          if (outcome && outcome.supported === false) {
            mediaNote.textContent = t("uploadsListUnsupported");
            mediaNote.hidden = false;
          }
        } finally {
          cleanBtn.disabled = false;
          if (lbl) lbl.textContent = t("cleanUnusedUploads");
        }
      },
      { icon: "trash", variant: "ghost" },
    );

    return h(
      "div",
      { class: "kcms-pane-inner" },
      h("div", { class: "kcms-pane-head" }, h("h2", { class: "kcms-pane-title", text: t("settings") })),
      h(
        "div",
        { class: "kcms-card" },
        h("p", { text: manifest && manifest.version ? t("publishedVersion", { version: manifest.version, date }) : t("neverPublished") }),
        config.authoritative && h("p", { class: "kcms-help", text: t("authoritativeNotice") }),
        app.me?.name && h("p", { class: "kcms-help", text: t("signedInAs", { name: app.me.name }) }),
        h("p", { class: "kcms-help", text: t("keyboardHint") }),
      ),
      h(
        "div",
        { class: "kcms-card" },
        h("h3", { class: "kcms-card-title", text: t("backup") }),
        h(
          "div",
          { class: "kcms-row-actions kcms-wrap" },
          btn(t("exportJson"), () => downloadJson(backupName(config, "backup"), createBackup(session.state.current, { siteName: config.siteName })), { icon: "download", variant: "ghost" }),
          btn(t("importJson"), importBackup, { icon: "upload", variant: "ghost" }),
        ),
      ),
      h(
        "div",
        { class: "kcms-card" },
        h("h3", { class: "kcms-card-title", text: t("mediaCleanup") }),
        h("div", { class: "kcms-row-actions kcms-wrap" }, cleanBtn),
        mediaNote,
      ),
      resettable.length > 0 &&
        h(
          "div",
          { class: "kcms-card" },
          h("h3", { class: "kcms-card-title", text: t("resetSections") }),
          h(
            "ul",
            { class: "kcms-reset-list" },
            resettable.map((s) => {
              const label = labelOf(s.label, app.locale) || humanize(s.id);
              return h(
                "li",
                {},
                h("span", { text: label }),
                btn(
                  t("resetSection"),
                  async () => {
                    const ok = await confirmDialog(app.host, {
                      message: t("resetSectionConfirm", { name: label }),
                      cancelLabel: t("cancel"),
                      choices: [{ label: t("resetSection"), value: true, variant: "danger" }],
                    });
                    if (ok) session.resetSection(s.id);
                  },
                  { variant: "ghost", icon: "refresh" },
                ),
              );
            }),
          ),
        ),
      h("div", { class: "kcms-card" }, btn(t("signOut"), () => signOut(config, app.page ? config.siteUrl ?? "/" : publicPageHref()), { icon: "logout", variant: "ghost" })),
    );
  }

  session.subscribe((action) => {
    if (!api.isOpen || !root) return;
    if (STRUCTURAL.has(action.type) || (action.type === "status" && (route.kind === "drafts" || (!session.status.loading && pane.querySelector(".kcms-empty") && session.state)))) renderPane();
    if (action.type !== "status") schedulePreviewPush();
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
      app.triggerPrimarySave();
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

function mountStandalonePreviewBanner(config, locale, t) {
  const host = h("div", { class: "kcms-root", dir: config.dir ?? dirOf(locale), lang: locale });
  const adminUrl = config.productionAdminUrl ? sanitizePreviewUrl(config.productionAdminUrl) ?? sanitizeUrl(config.productionAdminUrl) : null;
  const pill = h(
    "div",
    { class: "kcms-public-pill kcms-preview-mode-pill", role: "status" },
    h("span", { text: t("previewModeBanner") }),
    adminUrl && h("a", { class: "kcms-public-pill-link", href: adminUrl, target: "_blank", rel: "noopener noreferrer", text: t("openLiveStudio") }),
  );
  host.append(pill);
  document.body.append(host);
  return host;
}

async function mountPublicDraftExperience(config, locale, t, draftId, param) {
  const rt = globalThis.__kitshnCms;
  let draft = rt && rt.draftId === draftId ? rt.draft : null;
  let notFound = Boolean(rt && rt.draftId === draftId && rt.draftNotFound);
  if (!draft && !notFound) {
    try {
      draft = await loadDraft(config, draftId);
      notFound = draft === null;
    } catch {
      notFound = true;
    }
  }
  const host = h("div", { class: "kcms-root", dir: config.dir ?? dirOf(locale), lang: locale });
  const linkedUrl = !notFound && draft?.code?.previewUrl ? sanitizePreviewUrl(draft.code.previewUrl) : null;
  const pill = h(
    "div",
    { class: "kcms-public-pill kcms-public-draft-pill", role: "status" },
    h("span", { class: "kcms-draft-badge", text: t("draftBadge") }),
    h("span", { text: notFound ? t("draftNotFound", { id: draftId }) : t("draftPreviewPill", { title: draft.title }) }),
    linkedUrl && h("a", { class: "kcms-public-pill-link", href: linkedUrl, target: "_blank", rel: "noopener noreferrer", text: t("openPreviewFull") }),
    h("a", { class: "kcms-public-pill-link", href: draftUrl(null, undefined, param), text: t("viewLiveSite") }),
  );
  host.append(pill);
  document.body.append(host);

  let linkedPreview = null;
  if (linkedUrl) {
    const storeForPreview = rt && rt.draftId === draftId ? rt.store : mergeStore(config.defaults ?? {}, draft.sections ?? {});
    linkedPreview = createLinkedDraftPreview({
      host,
      config,
      t,
      getDraft: () => draft,
      getStore: () => globalThis.__kitshnCms?.store ?? storeForPreview,
      getDraftId: () => draftId,
    });
    linkedPreview.sync();
  }

  return {
    destroy() {
      linkedPreview?.destroy();
      host.remove();
    },
  };
}

/**
 * Starts the editor on a public page. Renders the footer login slot for everyone; for callers with `control`, adds
 * the owner toolbar, inline page editing, the Studio and the inbox. Never throws for anonymous visitors.
 */
export async function initCmsEditor(config = {}) {
  warnSchema(config);
  const locale = resolveLocale(config.locale);
  const t = translator(locale, config.strings);
  const anon = { available: false, signedIn: false, canView: true, canUse: false, canControl: false, name: null, principalId: null, level: null };

  if (config.previewMode) {
    const embedded = typeof window !== "undefined" && window.parent && window.parent !== window;
    const bannerHost = embedded ? null : mountStandalonePreviewBanner(config, locale, t);
    return {
      me: anon,
      canEdit: false,
      session: null,
      openStudio() {},
      toggleEditMode() {},
      destroy() {
        bannerHost?.remove();
      },
    };
  }
  if (isEmbeddedStudioPreview()) {
    return {
      me: anon,
      canEdit: false,
      session: null,
      openStudio() {},
      toggleEditMode() {},
      destroy() {},
    };
  }
  let draftsCfg = { enabled: false, param: "draft", schemaVersion: 1 };
  try {
    draftsCfg = resolveDraftsConfig(config);
  } catch {
    draftsCfg = { enabled: false, param: "draft", schemaVersion: 1 };
  }
  const activeDraftId = draftsCfg.enabled ? getActiveDraftId(undefined, draftsCfg.param) : null;
  const slots = [...document.querySelectorAll("[data-cms-auth-slot]")];
  const me = await getMe();
  if (!me.canControl) {
    if (me.available || config.alwaysShowLogin) renderLoginSlots(slots, me, t);
    let publicDraft = null;
    if (activeDraftId) publicDraft = await mountPublicDraftExperience(config, locale, t, activeDraftId, draftsCfg.param);
    return {
      me,
      canEdit: false,
      session: null,
      openStudio() {},
      toggleEditMode() {},
      destroy() {
        publicDraft?.destroy();
      },
    };
  }
  const app = createApp(config, me, null);
  app.host = hostElement(app);
  let studio = null;
  const inline = createInline(app, () => studio);
  studio = createStudio(app);
  app.linkedPreview = createLinkedDraftPreview({
    host: app.host,
    config,
    t,
    getDraft: () => {
      const id = app.session.draftId;
      if (!id) return null;
      const rt = globalThis.__kitshnCms;
      return app.session.draft ?? (rt && rt.draftId === id ? rt.draft : null);
    },
    getStore: () => app.session.state?.current ?? globalThis.__kitshnCms?.store ?? config.defaults ?? {},
    getDraftId: () => app.session.draftId,
    onRemotePick: (pick) => inline.openRemotePick(pick),
  });
  const draftBanner = createDraftBanner(app, studio);
  createToolbar(app, inline, studio);
  createSaveBar(app, inline, studio);
  for (const slot of slots)
    slot.replaceChildren(
      h("button", { type: "button", class: "kcms-auth-btn is-owner", onClick: () => studio.open() }, uiIcon("pencil", 13), h("span", { text: t("editSite") })),
    );
  const unbind = bindShortcuts(app, () => inline.on || studio.isOpen);
  app.refreshChrome();
  app.linkedPreview.sync();
  app.loadInboxCounts();
  if (app.draftsEnabled) {
    app.session.refreshDrafts();
    // If ?draft=<slug> is active and hydrateCms didn't already populate the draft (e.g. editor initialized standalone), load it.
    if (activeDraftId && !(globalThis.__kitshnCms?.draftId === activeDraftId && (globalThis.__kitshnCms.draft || globalThis.__kitshnCms.draftNotFound))) {
      app.session.ensureLoaded().then(() => {
        app.linkedPreview?.sync();
        app.refreshChrome();
      }).catch(() => {});
    }
  }
  const hash = typeof location !== "undefined" ? location.hash : "";
  if (hash === "#cms-studio") studio.open();
  else if (hash === "#cms-drafts" && app.draftsEnabled) studio.open({ drafts: true });
  else if (hash === "#cms-inbox" && config.collections?.length) studio.open({ collection: config.collections[0].name });
  else if (hash === "#cms-edit") inline.toggle(true);
  return {
    me,
    canEdit: true,
    session: app.session,
    openStudio: (o) => studio.open(o),
    toggleEditMode: (on) => inline.toggle(on),
    destroy() {
      studio.destroyPreview();
      app.linkedPreview?.destroy();
      draftBanner.destroy();
      unbind();
      inline.toggle(false);
      app.session.destroy();
      if (typeof window !== "undefined") delete window.__kitshnCmsStudio;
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
  if (config.previewMode) {
    const adminUrl = config.productionAdminUrl ? sanitizePreviewUrl(config.productionAdminUrl) ?? sanitizeUrl(config.productionAdminUrl) : null;
    container.replaceChildren(
      h(
        "div",
        { class: "kcms-gate" },
        h("p", { text: t("previewModeBanner") }),
        adminUrl &&
          h(
            "a",
            { class: "kcms-btn kcms-btn-primary", href: adminUrl, target: "_blank", rel: "noopener noreferrer" },
            uiIcon("external", 16),
            h("span", { class: "kcms-btn-label", text: t("openLiveStudio") }),
          ),
      ),
    );
    const anon = { available: false, signedIn: false, canView: true, canUse: false, canControl: false, name: null, principalId: null, level: null };
    return { me: anon, canEdit: false, session: null, openStudio() {}, destroy() { container.replaceChildren(); } };
  }
  container.replaceChildren(h("div", { class: "kcms-gate" }, h("p", { text: t("loading") })));
  const me = await getMe();
  if (!me.available) {
    container.replaceChildren(h("div", { class: "kcms-gate" }, h("p", { text: t("unavailable") })));
    return { me, canEdit: false, session: null, openStudio() {}, destroy() {} };
  }
  if (!me.canControl) {
    container.replaceChildren(
      h(
        "div",
        { class: "kcms-gate" },
        uiIcon("lock", 28),
        h("p", { text: me.signedIn ? t("signedInNoAccess", { name: me.name ?? "" }) : t("noAccess") }),
        btn(t("signInToEdit"), () => login(), { variant: "primary" }),
        me.signedIn && btn(t("signOut"), () => signOut(config, config.siteUrl ?? "/"), { variant: "ghost" }),
      ),
    );
    return { me, canEdit: false, session: null, openStudio() {}, destroy() {} };
  }
  container.replaceChildren();
  const app = createApp(config, me, container, { page: true });
  const studio = createStudio(app, { container });
  const unbind = bindShortcuts(app, () => true);
  const hash = typeof location !== "undefined" ? location.hash : "";
  const route =
    hash === "#drafts" && app.draftsEnabled
      ? { drafts: true }
      : hash === "#inbox" && config.collections?.length
        ? { collection: config.collections[0].name }
        : hash === "#settings"
          ? { settings: true }
          : {};
  await studio.open(route);
  app.loadInboxCounts();
  return {
    me,
    canEdit: true,
    session: app.session,
    openStudio: (o) => studio.open(o),
    destroy() {
      studio.destroyPreview();
      unbind();
      app.session.destroy();
      if (typeof window !== "undefined") delete window.__kitshnCmsStudio;
      container.replaceChildren();
    },
  };
}

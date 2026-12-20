// The owner editor: footer login slot, owner toolbar, inline page editing, the schema-driven Content Studio and the
// owner inbox. Anonymous visitors only get the quiet login button; everything else loads for `control` callers.

import {
  CmsError,
  deleteCollectionRow,
  deleteUpload,
  getMe,
  listCollectionRows,
  listUploads,
  login,
  logout,
  patchCollectionRow,
  uploadImage,
} from "./client.js";
import { btn, confirmDialog, downloadJson, h, modalDialog, pickFiles, toast, uiIcon } from "./dom.js";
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
import { localeDir, localeName, renderField, renderFields } from "./fields.js";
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
    get submissions() {
      return submissions;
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
    async refreshDrafts() {
      if (!draftsCfg.enabled) return;
      try {
        const [nextDrafts, nextSubs] = await Promise.all([listDrafts(config), listSubmissions(config)]);
        drafts = nextDrafts;
        submissions = nextSubs;
        emit({ type: "status" });
      } catch {
        // Non-fatal: collections may not be configured on legacy sites.
      }
    },
    async switchDraft(nextDraftId) {
      draftId = nextDraftId && isValidDraftId(nextDraftId) ? nextDraftId : null;
      await session.reload();
      await session.refreshDrafts();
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
    async saveAsNewDraft({ id, title, code, includeCurrentEdits = true }) {
      if (status.saving) return { ok: false, error: t("saving") };
      status.saving = true;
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
        if (includeCurrentEdits && store) {
          store.dispatch({ type: "saved", sectionIds: Object.keys(sections) });
        }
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
        emit({ type: "status" });
      }
    },
    async updateCurrentDraft(opts = {}) {
      if (!draftId || !store || status.saving) return { ok: false, error: t("saving") };
      status.saving = true;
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
        const rt = runtime();
        if (rt && rt.config === config) {
          rt.draft = draft;
          rt.draftRevision = saved.revision;
          rt.draftNotFound = false;
          rt.store = store.getState().current;
          rt.editing = isDirty(store.getState());
        }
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
        const rt = runtime();
        if (rt && rt.config === config) {
          rt.draftId = draftId;
          rt.draft = draft;
          rt.draftRevision = draft?.revision ?? null;
          rt.draftNotFound = false;
          rt.result = refreshed;
          rt.store = refreshed.store;
          rt.editing = false;
        }
        status.lastSavedAt = Date.now();
        await session.refreshDrafts();
        return res;
      } catch (error) {
        status.error = error instanceof Error ? error.message : String(error);
        return { ok: false, reason: "draft_save_failed", error: status.error };
      } finally {
        status.saving = false;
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
      if (!app.page && !app.isStudioOpen()) {
        if (session.state && isDirty(session.state)) {
          const ok = await app.confirmDiscard();
          if (!ok) return false;
        }
        location.assign(draftUrl(nextDraftId, undefined, draftsCfg.param));
        return true;
      }
      if (session.state && isDirty(session.state)) {
        const ok = await app.confirmDiscard();
        if (!ok) return false;
      }
      try {
        await session.switchDraft(nextDraftId);
        if (typeof history !== "undefined" && typeof history.replaceState === "function" && typeof location !== "undefined") {
          history.replaceState(null, "", draftUrl(nextDraftId, location.href, draftsCfg.param));
        }
        app.onContextChanged();
        app.refreshChrome();
        return true;
      } catch (error) {
        toast(app.host, t("loadFailed", { message: error?.message ?? String(error) }), "error", 6000);
        return false;
      }
    },
    openNewDraftModal({ mode = "create", draft: existingDraft = null } = {}) {
      const isEdit = mode === "edit" && existingDraft;
      let slugTouched = Boolean(isEdit);
      const fallbackSlug = `draft-${Date.now().toString(36).slice(-5)}`;

      const titleInput = h("input", {
        class: "kcms-input",
        type: "text",
        value: isEdit ? existingDraft.title : "",
        placeholder: t("draftTitlePlaceholder"),
        attrs: { autocomplete: "off" },
      });
      const slugInput = h("input", {
        class: "kcms-input",
        type: "text",
        value: isEdit ? existingDraft.id : "",
        disabled: Boolean(isEdit),
        attrs: { dir: "ltr", spellcheck: "false", autocomplete: "off", placeholder: "spring-launch" },
      });
      const previewInput = h("input", {
        class: "kcms-input",
        type: "url",
        value: isEdit ? existingDraft.code?.previewUrl ?? "" : "",
        attrs: { dir: "ltr", spellcheck: "false", placeholder: "https://pr-12.example.com/" },
      });
      const branchInput = h("input", {
        class: "kcms-input",
        type: "text",
        value: isEdit ? existingDraft.code?.branch ?? "" : "",
        attrs: { dir: "ltr", spellcheck: "false", placeholder: "redesign/spring" },
      });
      const prInput = h("input", {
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
              await session.reload();
            }
            await session.refreshDrafts();
            app.onContextChanged();
            app.refreshChrome();
            toast(app.host, t("draftSaved"), "success");
            modal.close();
            void updated;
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
          if (includeCurrentEdits && !app.page && !app.isStudioOpen()) {
            location.assign(draftUrl(res.draft.id, undefined, draftsCfg.param));
            return;
          }
          await session.switchDraft(res.draft.id);
          if (typeof history !== "undefined" && typeof history.replaceState === "function" && typeof location !== "undefined") {
            history.replaceState(null, "", draftUrl(res.draft.id, location.href, draftsCfg.param));
          }
          app.onContextChanged();
          app.refreshChrome();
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
        h("div", { class: "kcms-field" },
          h("label", { class: "kcms-label", text: t("draftTitle") }),
          titleInput),
        h("div", { class: "kcms-field" },
          h("label", { class: "kcms-label", text: t("draftSlug") }),
          slugInput,
          !isEdit && h("p", { class: "kcms-help", text: t("draftSlugHelp") })),
        h("div", { class: "kcms-field" },
          h("label", { class: "kcms-label", text: t("draftPreviewUrl") }),
          previewInput,
          h("p", { class: "kcms-help", text: t("draftPreviewUrlHelp") })),
        h("div", { class: "kcms-draft-form-row" },
          h("div", { class: "kcms-field" }, h("label", { class: "kcms-label", text: t("draftBranch") }), branchInput),
          h("div", { class: "kcms-field" }, h("label", { class: "kcms-label", text: t("draftPrNumber") }), prInput)),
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
            await app.publishDraftFlow(session.draftId);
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
    async publishDraftFlow(targetDraftId, { force = false } = {}) {
      if (!targetDraftId) return false;
      const isCurrent = targetDraftId === session.draftId;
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
          if (confirmForce) return app.publishDraftFlow(targetDraftId, { force: true });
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
      app.onContextChanged();
      app.refreshChrome();
      if (isCurrent && res.draftDeleted) {
        if (!app.page && !app.isStudioOpen()) {
          location.assign(draftUrl(null, undefined, draftsCfg.param));
        } else if (typeof history !== "undefined" && typeof history.replaceState === "function" && typeof location !== "undefined") {
          history.replaceState(null, "", draftUrl(null, location.href, draftsCfg.param));
        }
      }
      return true;
    },
    async cleanUnusedUploadsFlow() {
      try {
        const uploads = await listUploads();
        if (!uploads.length) {
          toast(app.host, t("noUploadsFound"), "info");
          return;
        }
        const [live, allDrafts] = await Promise.all([
          loadCmsStore({ ...config, cache: false }, { allSections: true }),
          app.draftsEnabled ? listDrafts(config) : Promise.resolve([]),
        ]);
        const loadedDrafts = await Promise.all(allDrafts.map((d) => loadDraft(config, d.id).catch(() => null)));
        const referenced = collectReferencedUploadIds([
          live.store,
          live.overrides,
          ...loadedDrafts.map((d) => d?.sections),
          session.state?.current,
        ]);
        const unused = uploads.filter((u) => !referenced.has(u.id));
        if (!unused.length) {
          toast(app.host, t("allUploadsInUse", { n: uploads.length }), "info");
          return;
        }
        const totalBytes = unused.reduce((sum, u) => sum + (typeof u.sizeBytes === "number" ? u.sizeBytes : 0), 0);
        const sizeLabel = formatBytes(totalBytes);
        const ok = await confirmDialog(app.host, {
          title: t("cleanUnusedUploads"),
          message: t("cleanUnusedConfirm", { n: unused.length, size: sizeLabel }),
          cancelLabel: t("cancel"),
          choices: [{ label: t("deleteUnusedAction", { n: unused.length }), value: true, variant: "danger" }],
        });
        if (!ok) return;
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
      } catch (error) {
        toast(app.host, t("cleanUnusedFailed", { message: error?.message ?? String(error) }), "error", 6000);
      }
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
    out.push(h("div", { class: "kcms-banner kcms-banner-warn", role: "alert" },
      h("span", { text: app.session.draftId ? app.t("draftConflict") : app.t("conflict") }),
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

function createDraftBanner(app, inline, studio) {
  const t = app.t;
  const bar = h("div", { class: "kcms-draft-bar", role: "region", attrs: { "aria-label": t("draftBadge") }, hidden: true });
  app.host.append(bar);
  let lastSig = "";
  app.chrome.add(() => {
    const draftId = app.session.draftId;
    const hide = !draftId || studio.isOpen;
    bar.hidden = hide;
    if (hide) return;
    const rt = globalThis.__kitshnCms;
    const draft = app.session.draft ?? (rt && rt.draftId === draftId ? rt.draft : null);
    const notFound = app.session.draftNotFound || (rt && rt.draftId === draftId && rt.draftNotFound);
    const title = draft?.title ?? draftId;
    const draftsList = app.session.drafts ?? [];
    const sig = JSON.stringify([draftId, title, notFound, inline.on, app.session.status.saving, draftsList.map((d) => [d.id, d.title])]);
    if (sig === lastSig) return;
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
    const liveHref = draftUrl(null, undefined, app.draftsCfg.param);
    bar.replaceChildren(
      h("div", { class: "kcms-draft-bar-info" },
        h("span", { class: "kcms-draft-badge", text: t("draftBadge") }),
        h("strong", { class: "kcms-draft-bar-title", text: notFound ? t("draftNotFound", { id: draftId }) : title }),
        switcher),
      h("div", { class: "kcms-draft-bar-actions" },
        !notFound && btn(t("copyShareLink"), () => app.copyDraftLink(draftId), { variant: "ghost", icon: "link" }),
        !notFound && btn(inline.on ? t("doneEditing") : t("editPage"), () => inline.toggle(), { variant: "ghost", icon: "pencil" }),
        btn(t("contentStudio"), () => studio.open(), { variant: "ghost", icon: "studio" }),
        !notFound && btn(t("publishDraft"), () => app.publishDraftFlow(draftId), { variant: "primary", icon: "send", disabled: app.session.status.saving }),
        h("a", { class: "kcms-btn kcms-btn-quiet", href: liveHref }, h("span", { class: "kcms-btn-label", text: t("backToLive") }))),
    );
  });
  return bar;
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
    h("div", { class: "kcms-savebar-row" },
      h("span", { class: "kcms-savebar-status" }, h("span", { class: "kcms-dot" }), text),
      h("div", { class: "kcms-savebar-actions" }, undoBtn, redoBtn, discardBtn, newDraftBtn, saveBtn, doneBtn)),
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
  let previewReady = false;
  let previewTimer = 0;
  let onPreviewMessage = null;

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
    if (!api.isOpen || !root) return;
    if (previewOpen) {
      const next = resolvePreviewTarget();
      if (!next) closePreview();
      else if (next.url !== previewUrl) openPreview(next.url);
      else pushPreviewNow();
    }
    renderAll();
  };

  function resolvePreviewTarget() {
    if (!session.draftId || typeof location === "undefined") return null;
    const linked = session.draft?.code?.previewUrl ? sanitizePreviewUrl(session.draft.code.previewUrl) : null;
    if (linked) {
      const targetOrigin = sanitizeOrigin(linked);
      if (targetOrigin) return { url: linked, targetOrigin, crossOrigin: targetOrigin !== location.origin };
    }
    const base = new URL(config.siteUrl ?? "/", location.href).href;
    const sameUrl = draftUrl(session.draftId, base, app.draftsCfg.param);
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
    if (onPreviewMessage && typeof window !== "undefined") {
      window.removeEventListener("message", onPreviewMessage);
    }
    onPreviewMessage = null;
    previewOpen = false;
    previewUrl = null;
    previewTargetOrigin = null;
    previewCrossOrigin = false;
    previewFrame = null;
    previewReady = false;
    if (bodyEl) bodyEl.classList.remove("is-preview-open");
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
    } else {
      const resolved = resolvePreviewTarget();
      if (!resolved) return;
      url = resolved.url;
      targetOrigin = resolved.targetOrigin;
      crossOrigin = resolved.crossOrigin;
    }
    if (!targetOrigin) return;
    closePreview();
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

    onPreviewMessage = (event) => {
      if (!event || event.origin !== previewTargetOrigin) return;
      if (!previewFrame || event.source !== previewFrame.contentWindow) return;
      if (isPlainObject(event.data) && event.data.type === "kcms:preview-ready") {
        previewReady = true;
        pushPreviewNow();
      }
    };
    if (typeof window !== "undefined") window.addEventListener("message", onPreviewMessage);
    iframe.addEventListener("load", () => {
      if (!previewCrossOrigin) setTimeout(pushPreviewNow, 50);
    });

    const header = h(
      "div",
      { class: "kcms-preview-head" },
      h("div", { class: "kcms-preview-meta" },
        h("span", { class: ["kcms-preview-tag", crossOrigin && "is-cross"], text: crossOrigin ? t("crossOriginPreview") : t("livePreview") }),
        h("span", { class: "kcms-preview-url", text: url, dir: "ltr", title: url })),
      h("div", { class: "kcms-row-actions" },
        btn(t("backToEditor"), () => closePreview(), { variant: "ghost", class: "kcms-preview-back-mobile" }),
        btn(t("refresh"), () => {
          previewReady = false;
          iframe.src = url;
        }, { icon: "refresh", iconOnly: true, variant: "quiet" }),
        h("a", { class: "kcms-btn kcms-btn-quiet kcms-btn-icon", href: url, target: "_blank", rel: "noopener noreferrer", title: t("openInNewTab"), attrs: { "aria-label": t("openInNewTab") } }, uiIcon("external")),
        btn(t("close"), () => closePreview(), { icon: "close", iconOnly: true, variant: "quiet" })),
    );
    previewHost.replaceChildren(header, iframe);
    previewHost.hidden = false;
    bodyEl.classList.add("is-preview-open");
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
      { class: ["kcms-studio", container && "kcms-studio-page"], role: container ? "region" : "dialog", attrs: { "aria-modal": container ? undefined : "true", "aria-label": t("contentStudio") } },
      head,
      banners,
      bodyEl,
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
    const inDraft = Boolean(session.draftId);
    const draftTitle = session.draft?.title ?? session.draftId ?? "";
    const contextBadge = app.draftsEnabled
      ? h(
          "button",
          {
            type: "button",
            class: ["kcms-context-pill", inDraft ? "is-draft" : "is-live"],
            title: inDraft ? t("editingDraft", { title: draftTitle }) : t("editingLive"),
            onClick: () => go({ kind: "drafts" }),
          },
          h("span", { class: "kcms-context-tag", text: inDraft ? t("draftBadge") : t("liveBadge") }),
          h("span", { class: "kcms-context-name", text: inDraft ? draftTitle : t("liveSite") }),
        )
      : null;

    const previewBtn =
      inDraft && !session.draftNotFound
        ? btn(previewOpen ? t("closePreview") : t("livePreview"), () => (previewOpen ? closePreview() : openPreview()), {
            variant: previewOpen ? "primary" : "ghost",
            icon: "eye",
          })
        : null;

    const primarySaveControls = inDraft
      ? dirty
        ? [btn(t("saveChanges"), () => app.openDraftSaveModal(), { variant: "primary", icon: "check", disabled: session.status.saving || session.status.conflict })]
        : [btn(t("publishDraft"), () => app.publishDraftFlow(session.draftId), { variant: "primary", icon: "send", disabled: session.status.saving || session.draftNotFound || !(session.draft?.sectionIds?.length) })]
      : [
          app.draftsEnabled && btn(t("saveAsNewDraft"), () => app.openNewDraftModal({ mode: "save-from-live" }), { variant: "ghost", icon: "draft", disabled: !dirty || session.status.saving, class: "kcms-hide-sm" }),
          btn(t("publishLive"), () => app.save(), { variant: "primary", icon: "check", disabled: !dirty || session.status.saving || session.status.conflict }),
        ];

    const siteLinkHref = inDraft && !session.draftNotFound
      ? draftUrl(session.draftId, config.siteUrl ?? "/", app.draftsCfg.param)
      : config.siteUrl ?? "/";

    head.replaceChildren(
      h("div", { class: "kcms-studio-title" },
        config.siteName && h("strong", { text: config.siteName }),
        h("span", { text: t("contentStudio") })),
      contextBadge,
      h("div", { class: ["kcms-studio-status", `is-${st.kind}`], attrs: { "aria-live": "polite" } }, h("span", { class: "kcms-dot" }), h("span", { text: st.text })),
      h("div", { class: "kcms-studio-actions" },
        previewBtn,
        btn(t("undo"), () => session.undo(), { icon: "undo", iconOnly: true, class: "kcms-flip-rtl", disabled: !state || !canUndo(state) }),
        btn(t("redo"), () => session.redo(), { icon: "redo", iconOnly: true, class: "kcms-flip-rtl", disabled: !state || !canRedo(state) }),
        btn(t("discard"), () => app.confirmDiscard(), { variant: "ghost", disabled: !dirty || session.status.saving, class: "kcms-hide-sm" }),
        ...primarySaveControls,
        container
          ? h("a", { class: "kcms-btn kcms-btn-ghost", href: siteLinkHref, title: config.siteName ?? "/" }, uiIcon("external"), h("span", { class: "kcms-btn-label kcms-hide-sm", text: config.siteName ?? "Site" }))
          : btn(t("close"), () => close(), { icon: "close", iconOnly: true, variant: "quiet" })),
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
    const draftsBadgeCount = session.submissions.length;
    nav.replaceChildren(
      sections.length && h("div", { class: "kcms-nav-group" }, h("div", { class: "kcms-nav-heading", text: t("sections") }), sections),
      app.draftsEnabled && h("div", { class: "kcms-nav-group" },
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
        )),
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

  // ----- Drafts & Agent Submissions

  function draftsPane() {
    const dateFmt = new Intl.DateTimeFormat(app.locale === "he" ? "he-IL" : "en-GB", { dateStyle: "medium", timeStyle: "short" });
    const liveRev = session.meta?.manifestRevision ?? null;
    const inDraft = Boolean(session.draftId);
    const activeTitle = session.draft?.title ?? session.draftId ?? "";

    const contextCard = h(
      "div",
      { class: ["kcms-card", "kcms-draft-context", inDraft ? "is-draft" : "is-live"] },
      h("div", { class: "kcms-draft-card-head" },
        h("div", {},
          h("span", { class: ["kcms-context-tag", inDraft ? "is-draft" : "is-live"], text: inDraft ? t("draftBadge") : t("liveBadge") }),
          h("strong", { class: "kcms-draft-card-title", text: inDraft ? t("editingDraft", { title: activeTitle }) : t("editingLive") })),
        inDraft && h("div", { class: "kcms-row-actions kcms-wrap" },
          btn(t("livePreview"), () => openPreview(), { variant: "ghost", icon: "eye" }),
          btn(t("switchToLive"), () => app.switchContext(null), { variant: "ghost" }))),
    );

    const draftCards = session.drafts.map((d) => {
      const isActive = session.draftId === d.id;
      const isStale = Boolean(d.baseRevision && liveRev && d.baseRevision !== liveRev);
      const updated = d.updatedAt ? dateFmt.format(new Date(d.updatedAt)) : "";
      const prMeta = [];
      if (d.code?.pullRequest) prMeta.push(t("linkedPr", { n: d.code.pullRequest }));
      if (d.code?.branch) prMeta.push(d.code.branch);
      if (d.code?.previewUrl) prMeta.push(d.code.previewUrl);

      return h(
        "div",
        { class: ["kcms-card", "kcms-draft-card", isActive && "is-active"], role: "article", dataset: { draftId: d.id } },
        h("div", { class: "kcms-draft-card-head" },
          h("div", { class: "kcms-draft-card-meta" },
            h("strong", { class: "kcms-draft-card-title", text: d.title }),
            h("span", { class: "kcms-draft-slug", text: `?${app.draftsCfg.param}=${d.id}`, dir: "ltr" }),
            updated && h("time", { class: "kcms-help", text: updated })),
          h("div", { class: "kcms-draft-tags" },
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
            }))),
        d.sectionIds.length > 0 && h("div", { class: "kcms-draft-sections" },
          d.sectionIds.map((id) => h("span", { class: "kcms-section-chip", text: app.sectionLabel(id) }))),
        prMeta.length > 0 && h("p", { class: "kcms-help kcms-draft-pr", text: prMeta.join(" · "), dir: "ltr" }),
        h("div", { class: "kcms-row-actions kcms-wrap kcms-draft-actions" },
          !isActive && btn(t("editInStudio"), async () => {
            const ok = await app.switchContext(d.id);
            if (ok && config.sections?.[0]) go({ kind: "section", id: config.sections[0].id, focus: null });
          }, { variant: "primary", icon: "pencil" }),
          btn(d.code?.previewUrl ? t("openRedesignPreview") : t("livePreview"), async () => {
            if (session.draftId !== d.id) {
              const ok = await app.switchContext(d.id);
              if (!ok) return;
            }
            if (config.sections?.[0]) go({ kind: "section", id: config.sections[0].id, focus: null });
            openPreview(d.code?.previewUrl ?? undefined);
          }, { variant: "ghost", icon: "eye" }),
          btn(t("copyShareLink"), () => app.copyDraftLink(d.id), { variant: "ghost", icon: "link" }),
          btn(t("editDraftDetails"), () => app.openNewDraftModal({ mode: "edit", draft: d }), { variant: "ghost", icon: "branch" }),
          btn(t("publishDraft"), () => app.publishDraftFlow(d.id), { variant: "ghost", icon: "send", disabled: session.status.saving }),
          btn(t("delete"), async () => {
            const ok = await confirmDialog(app.host, {
              message: t("deleteDraftConfirm", { title: d.title }),
              cancelLabel: t("cancel"),
              choices: [{ label: t("delete"), value: true, variant: "danger" }],
            });
            if (!ok) return;
            try {
              await deleteDraft(config, d.id);
              if (session.draftId === d.id) await app.switchContext(null);
              else await session.refreshDrafts();
              toast(app.host, t("draftDeleted"), "success");
              renderAll();
            } catch (error) {
              toast(app.host, error?.message ?? String(error), "error", 6000);
            }
          }, { variant: "danger", icon: "trash" })),
      );
    });

    const submissionCards = session.submissions.map((sub) => {
      const created = sub.createdAt ? dateFmt.format(new Date(sub.createdAt)) : "";
      return h(
        "div",
        { class: "kcms-card kcms-submission-card", role: "article", dataset: { submissionRowId: sub.rowId } },
        h("div", { class: "kcms-draft-card-head" },
          h("div", { class: "kcms-draft-card-meta" },
            h("strong", { class: "kcms-draft-card-title", text: sub.title }),
            h("span", { class: "kcms-draft-slug", text: t("submissionForDraft", { id: sub.draftId }) }),
            created && h("time", { class: "kcms-help", text: created })),
          h("div", { class: "kcms-row-actions" },
            btn(t("applySubmission"), async () => {
              try {
                const res = await applySubmission(config, sub.rowId);
                toast(app.host, t("submissionApplied", { id: res.draftId }), "success");
                if (session.draftId === res.draftId) await session.reload();
                await session.refreshDrafts();
                renderAll();
              } catch (error) {
                toast(app.host, t("submissionFailed", { message: error?.message ?? String(error) }), "error", 6000);
              }
            }, { variant: "primary", icon: "check" }),
            btn(t("dismissSubmission"), async () => {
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
            }, { variant: "ghost", icon: "trash" }))),
        sub.note && h("p", { class: "kcms-submission-note", text: sub.note }),
        h("div", { class: "kcms-draft-sections" },
          sub.sectionIds.map((id) => h("span", { class: "kcms-section-chip", text: app.sectionLabel(id) }))),
      );
    });

    return h(
      "div",
      { class: "kcms-pane-inner" },
      h("div", { class: "kcms-pane-head" },
        h("h2", { class: "kcms-pane-title", text: t("drafts") }),
        h("div", { class: "kcms-row-actions" },
          btn(t("refresh"), () => session.refreshDrafts().then(() => renderPane()), { icon: "refresh", variant: "ghost" }),
          btn(t("newDraft"), () => app.openNewDraftModal({ mode: "create" }), { icon: "plus", variant: "primary" }))),
      contextCard,
      submissionCards.length > 0 && h("div", { class: "kcms-submissions-group" },
        h("h3", { class: "kcms-section-subheading", text: t("agentSubmissions") }),
        submissionCards),
      draftCards.length > 0 ? draftCards : h("p", { class: "kcms-empty", text: t("noDrafts") }),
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
    const resettable = config.authoritative ? [] : (config.sections ?? []).filter((s) => session.hasOverride(s.id));
    const cleanBtn = btn(t("cleanUnusedUploads"), async () => {
      cleanBtn.disabled = true;
      const lbl = cleanBtn.querySelector(".kcms-btn-label");
      if (lbl) lbl.textContent = t("scanningUploads");
      try {
        await app.cleanUnusedUploadsFlow();
      } finally {
        cleanBtn.disabled = false;
        if (lbl) lbl.textContent = t("cleanUnusedUploads");
      }
    }, { icon: "trash", variant: "ghost" });

    return h("div", { class: "kcms-pane-inner" },
      h("div", { class: "kcms-pane-head" }, h("h2", { class: "kcms-pane-title", text: t("settings") })),
      h("div", { class: "kcms-card" },
        h("p", { text: manifest && manifest.version ? t("publishedVersion", { version: manifest.version, date }) : t("neverPublished") }),
        config.authoritative && h("p", { class: "kcms-help", text: t("authoritativeNotice") }),
        app.me?.name && h("p", { class: "kcms-help", text: t("signedInAs", { name: app.me.name }) }),
        h("p", { class: "kcms-help", text: t("keyboardHint") })),
      h("div", { class: "kcms-card" },
        h("h3", { class: "kcms-card-title", text: t("backup") }),
        h("div", { class: "kcms-row-actions kcms-wrap" },
          btn(t("exportJson"), () => downloadJson(backupName(config, "backup"), createBackup(session.state.current, { siteName: config.siteName })), { icon: "download", variant: "ghost" }),
          btn(t("importJson"), importBackup, { icon: "upload", variant: "ghost" }))),
      h("div", { class: "kcms-card" },
        h("h3", { class: "kcms-card-title", text: t("mediaCleanup") }),
        h("div", { class: "kcms-row-actions kcms-wrap" }, cleanBtn)),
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

async function mountPublicDraftPill(config, locale, t, draftId, param) {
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
  const pill = h(
    "div",
    { class: "kcms-public-pill kcms-public-draft-pill", role: "status" },
    h("span", { class: "kcms-draft-badge", text: t("draftBadge") }),
    h("span", { text: notFound ? t("draftNotFound", { id: draftId }) : t("draftPreviewPill", { title: draft.title }) }),
    h("a", { class: "kcms-public-pill-link", href: draftUrl(null, undefined, param), text: t("viewLiveSite") }),
  );
  host.append(pill);
  document.body.append(host);
  return host;
}

/**
 * Starts the editor on a public page. Renders the footer login slot for everyone; for callers with `control`, adds
 * the owner toolbar, inline page editing, the Studio and the inbox. Never throws for anonymous visitors.
 */
export async function initCmsEditor(config = {}) {
  warnSchema(config);
  const locale = resolveLocale(config.locale);
  const t = translator(locale, config.strings);
  if (config.previewMode) {
    const embedded = typeof window !== "undefined" && window.parent && window.parent !== window;
    const bannerHost = embedded ? null : mountStandalonePreviewBanner(config, locale, t);
    const anon = { available: false, signedIn: false, canView: true, canUse: false, canControl: false, name: null, principalId: null, level: null };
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
    let publicPillHost = null;
    if (activeDraftId) publicPillHost = await mountPublicDraftPill(config, locale, t, activeDraftId, draftsCfg.param);
    return {
      me,
      canEdit: false,
      session: null,
      openStudio() {},
      toggleEditMode() {},
      destroy() {
        publicPillHost?.remove();
      },
    };
  }
  const app = createApp(config, me, null);
  app.host = hostElement(app);
  let studio = null;
  const inline = createInline(app, () => studio);
  studio = createStudio(app);
  createDraftBanner(app, inline, studio);
  createToolbar(app, inline, studio);
  createSaveBar(app, inline, studio);
  for (const slot of slots)
    slot.replaceChildren(
      h("button", { type: "button", class: "kcms-auth-btn is-owner", onClick: () => studio.open() }, uiIcon("pencil", 13), h("span", { text: t("editSite") })),
    );
  const unbind = bindShortcuts(app, () => inline.on || studio.isOpen);
  app.refreshChrome();
  app.loadInboxCounts();
  if (app.draftsEnabled) app.session.refreshDrafts();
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
      container.replaceChildren();
    },
  };
}

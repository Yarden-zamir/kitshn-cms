// Versioned public drafts (`cms_drafts`) and agent draft submissions (`cms_submissions`).
//
// Storage model inside `cms_drafts`:
// - Draft metadata row: `draft-<slug>` holding `{ id, title, baseRevision, schemaVersion, code?, sections?, sectionKeys?, updatedAt }`.
// - Section payload rows: `dsec-<slug>-<sec>-<stamp>` holding `{ draftId, sectionId, value }`, immutable and under kitshn's 256 KiB row limit.
// Reading resolves both `sectionKeys` (browser/large-safe writes) and inline `sections` (1-call agent `site.rows_mutate`), with `sectionKeys` taking precedence.

import {
  addCollectionRow,
  CmsError,
  conditionForEntry,
  deleteCollectionRow,
  getCollectionRow,
  listCollectionRows,
  loadKitshnSdk,
  patchCollectionRow,
} from "./client.js";
import { jsonBytes, loadCmsStore, MAX_SECTION_BYTES, mergeStore, saveCmsSections } from "./hydrate.js";
import { cloneJson, deepMerge, isPlainObject } from "./path.js";

export const DEFAULT_DRAFTS_COLLECTION = "cms_drafts";
export const DEFAULT_SUBMISSIONS_COLLECTION = "cms_submissions";
export const DEFAULT_DRAFT_PARAM = "draft";
export const DEFAULT_SCHEMA_VERSION = 1;
export const DRAFT_ROW_PREFIX = "draft-";
export const DRAFT_SECTION_PREFIX = "dsec-";

const COLLECTION_NAME = /^[a-z][a-z0-9_-]{0,63}$/;
const DRAFT_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const URL_CONTROLS = /[\u0000-\u001F\u007F-\u009F\u00AD\u200B-\u200F\u2028\u2029\u2060\uFEFF]/;
const UPLOAD_PATH_RE = /(?:^|\/)_kitshn\/uploads\/([^/?#\s"'<>]+)/g;
const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const MAX_LIST_PAGES = 20;

function stamp() {
  const bytes = new Uint8Array(6);
  if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  const random = [...bytes].map((b) => b.toString(36).padStart(2, "0")).join("").slice(0, 10);
  return `${Date.now().toString(36)}-${random}`;
}

function sortedRecord(obj) {
  return Object.fromEntries(
    Object.entries(obj)
      .filter(([k]) => k !== "__proto__" && k !== "constructor" && k !== "prototype")
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
}

/** Resolves `config.drafts` into validated defaults. */
export function resolveDraftsConfig(config) {
  const raw = config?.drafts;
  if (raw === false) {
    return {
      enabled: false,
      collection: DEFAULT_DRAFTS_COLLECTION,
      submissionsCollection: DEFAULT_SUBMISSIONS_COLLECTION,
      param: DEFAULT_DRAFT_PARAM,
      schemaVersion: DEFAULT_SCHEMA_VERSION,
    };
  }
  const opts = isPlainObject(raw) ? raw : {};
  const collection = opts.collection ?? DEFAULT_DRAFTS_COLLECTION;
  const submissionsCollection = opts.submissionsCollection ?? DEFAULT_SUBMISSIONS_COLLECTION;
  const param = typeof opts.param === "string" && /^[a-zA-Z][a-zA-Z0-9_-]{0,31}$/.test(opts.param) ? opts.param : DEFAULT_DRAFT_PARAM;
  const schemaVersion = typeof opts.schemaVersion === "number" && Number.isInteger(opts.schemaVersion) && opts.schemaVersion > 0
    ? opts.schemaVersion
    : DEFAULT_SCHEMA_VERSION;
  if (typeof collection !== "string" || !COLLECTION_NAME.test(collection))
    throw new CmsError(`drafts.collection "${collection}" is not a kitshn collection name.`, { code: "invalid" });
  if (typeof submissionsCollection !== "string" || !COLLECTION_NAME.test(submissionsCollection))
    throw new CmsError(`drafts.submissionsCollection "${submissionsCollection}" is not a kitshn collection name.`, { code: "invalid" });
  return { enabled: true, collection, submissionsCollection, param, schemaVersion };
}

function shortRand(len = 4) {
  const bytes = new Uint8Array(4);
  if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  return [...bytes].map((b) => b.toString(36).padStart(2, "0")).join("").slice(0, len);
}

/** Normalizes arbitrary input into a valid draft slug (`[a-z0-9][a-z0-9-]{0,39}`), or `""` when no ASCII slug exists. */
export function slugifyDraftId(input) {
  if (typeof input !== "string") return "";
  const slug = input
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
  if (!slug) return "";
  // Titles in Hebrew/Arabic that only preserve a year or digits (e.g. "עדכון קיץ 2026" -> "2026")
  // would collide across drafts; prefix and salt them cleanly.
  if (/^\d[\d-]*$/.test(slug)) {
    const core = slug.slice(0, 29).replace(/-+$/g, "");
    return `draft-${core}-${shortRand(4)}`.slice(0, 40).replace(/-+$/g, "");
  }
  return slug;
}

/** True when `id` matches `[a-z0-9][a-z0-9-]{0,39}`. */
export function isValidDraftId(id) {
  return typeof id === "string" && DRAFT_ID_RE.test(id);
}

/** Row id of a draft metadata row (`draft-<slug>`). Throws `CmsError` `invalid` for bad ids. */
export function draftRowId(draftId) {
  if (!isValidDraftId(draftId))
    throw new CmsError(`Draft id "${draftId}" must match [a-z0-9][a-z0-9-]{0,39}.`, { code: "invalid" });
  return DRAFT_ROW_PREFIX + draftId;
}

/** Fresh immutable row id for one section payload of a draft (`dsec-<slug>-<sec>-<stamp>`, <= 64 chars). */
export function newDraftSectionKey(draftId, sectionId) {
  if (!isValidDraftId(draftId))
    throw new CmsError(`Draft id "${draftId}" must match [a-z0-9][a-z0-9-]{0,39}.`, { code: "invalid" });
  const dSlug = draftId.slice(0, 18).replace(/-+$/g, "") || "d";
  const sSlug = String(sectionId).replace(/[^A-Za-z0-9_-]+/g, "_").slice(0, 16).replace(/[-_]+$/g, "") || "s";
  return `${DRAFT_SECTION_PREFIX}${dSlug}-${sSlug}-${stamp()}`.slice(0, 64);
}

/**
 * Validates a preview URL: allows ONLY `https://` or local `http://127.0.0.1` / `http://localhost` (no credentials or
 * control characters). Returns the normalized URL string, or `null` when invalid.
 */
export function sanitizePreviewUrl(raw) {
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  if (!text || URL_CONTROLS.test(text) || text.includes("\\")) return null;
  let url;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.username || url.password || !url.hostname) return null;
  if (url.protocol === "https:") return url.href;
  if (url.protocol === "http:" && LOCAL_HOSTS.has(url.hostname.toLowerCase())) return url.href;
  return null;
}

/**
 * Validates an exact origin for `postMessage` or build-time fetch (`https://...` or local `http://127.0.0.1` /
 * `http://localhost`). Never accepts `"*"`. Returns `url.origin` or `null`.
 */
export function sanitizeOrigin(raw) {
  if (typeof raw !== "string") return null;
  const safe = sanitizePreviewUrl(raw);
  if (!safe) return null;
  try {
    return new URL(safe).origin;
  } catch {
    return null;
  }
}

/** Reads `?draft=<slug>` from `search` (default `location.search`) and returns it if valid, else `null`. */
export function getActiveDraftId(search, param = DEFAULT_DRAFT_PARAM) {
  const rawSearch = search !== undefined ? search : typeof location !== "undefined" ? location.search : "";
  if (typeof rawSearch !== "string" || !rawSearch) return null;
  const val = new URLSearchParams(rawSearch).get(param);
  if (!val) return null;
  const trimmed = val.trim();
  return isValidDraftId(trimmed) ? trimmed : null;
}

/** Builds a clean URL with `?draft=<slug>`, or strips `?draft` when `draftId` is `null` or empty. */
export function draftUrl(draftId, baseHref, param = DEFAULT_DRAFT_PARAM) {
  const rawBase = baseHref !== undefined ? String(baseHref) : typeof location !== "undefined" ? location.href : "/";
  const relative = rawBase.startsWith("/") && !rawBase.startsWith("//");
  const url = new URL(rawBase, "https://kitshn-cms.local");
  if (draftId === null || draftId === undefined || draftId === "") {
    url.searchParams.delete(param);
  } else {
    if (!isValidDraftId(draftId))
      throw new CmsError(`Draft id "${draftId}" must match [a-z0-9][a-z0-9-]{0,39}.`, { code: "invalid" });
    url.searchParams.set(param, draftId);
  }
  return relative ? `${url.pathname}${url.search}${url.hash}` : url.href;
}

/**
 * Pure immutable deep helper that rewrites relative `/_kitshn/uploads/...` strings to
 * `${baseOrigin}/_kitshn/uploads/...`. Ignores invalid `baseOrigin` values.
 */
export function rewriteUploadUrls(value, baseOrigin) {
  const origin = sanitizeOrigin(baseOrigin);
  if (!origin) return value;
  const walk = (node) => {
    if (typeof node === "string") return node.startsWith("/_kitshn/uploads/") ? origin + node : node;
    if (Array.isArray(node)) return node.map(walk);
    if (isPlainObject(node)) {
      /** @type {Record<string, unknown>} */
      const out = {};
      for (const [k, v] of Object.entries(node)) {
        if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
        out[k] = walk(v);
      }
      return out;
    }
    return node;
  };
  return walk(value);
}

/** Pure helper scanning any array of store or draft objects for `/_kitshn/uploads/<id>` references. */
export function collectReferencedUploadIds(stores) {
  const ids = new Set();
  const seen = new WeakSet();
  const walk = (node) => {
    if (typeof node === "string") {
      UPLOAD_PATH_RE.lastIndex = 0;
      let m;
      while ((m = UPLOAD_PATH_RE.exec(node))) {
        let id = m[1];
        try {
          id = decodeURIComponent(id);
        } catch {
          // Keep raw segment if percent-encoding is malformed.
        }
        if (id) ids.add(id);
      }
      return;
    }
    if (!node || typeof node !== "object") return;
    if (seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    for (const v of Object.values(node)) walk(v);
  };
  if (Array.isArray(stores)) for (const item of stores) walk(item);
  else walk(stores);
  return ids;
}

function normalizeCodeLink(code, strict = false) {
  if (code === undefined) return undefined;
  if (code === null) return null;
  if (!isPlainObject(code)) {
    if (strict) throw new CmsError("Draft code metadata must be an object or null.", { code: "invalid" });
    return null;
  }
  /** @type {Record<string, unknown>} */
  const out = {};
  if (typeof code.branch === "string" && code.branch.trim()) out.branch = code.branch.trim().slice(0, 200);
  if (code.pullRequest !== undefined && code.pullRequest !== null && code.pullRequest !== "") {
    const pr = Number(code.pullRequest);
    if (Number.isInteger(pr) && pr > 0) out.pullRequest = pr;
    else if (strict) throw new CmsError("pullRequest must be a positive integer.", { code: "invalid" });
  }
  if (typeof code.commit === "string" && code.commit.trim()) out.commit = code.commit.trim().slice(0, 64);
  if (typeof code.previewUrl === "string" && code.previewUrl.trim()) {
    const safe = sanitizePreviewUrl(code.previewUrl);
    if (!safe) {
      if (strict)
        throw new CmsError("Preview URL must use https:// (or http://127.0.0.1 / http://localhost).", { code: "invalid" });
    } else {
      out.previewUrl = safe;
    }
  }
  return Object.keys(out).length ? out : null;
}

function cleanSectionKeys(raw) {
  /** @type {Record<string, string>} */
  const out = {};
  if (!isPlainObject(raw)) return out;
  for (const [secId, key] of Object.entries(raw)) {
    if (secId && secId !== "__proto__" && typeof key === "string" && key) out[secId] = key;
  }
  return out;
}

function cleanInlineSections(raw) {
  /** @type {Record<string, unknown>} */
  const out = {};
  if (!isPlainObject(raw)) return out;
  for (const [secId, val] of Object.entries(raw)) {
    if (secId && secId !== "__proto__" && val !== undefined) out[secId] = val;
  }
  return out;
}

function normalizeDraftSummary(row, defaultSchemaVersion = DEFAULT_SCHEMA_VERSION) {
  const rowId = String(row.id);
  const id = rowId.startsWith(DRAFT_ROW_PREFIX) ? rowId.slice(DRAFT_ROW_PREFIX.length) : rowId;
  const data = isPlainObject(row.data) ? row.data : {};
  const sectionKeys = cleanSectionKeys(data.sectionKeys);
  const inline = cleanInlineSections(data.sections);
  const sectionIds = [...new Set([...Object.keys(inline), ...Object.keys(sectionKeys)])].sort();
  const updatedAt =
    typeof data.updatedAt === "string" && data.updatedAt
      ? data.updatedAt
      : typeof row.updatedAt === "number" && Number.isFinite(row.updatedAt)
        ? new Date(row.updatedAt).toISOString()
        : "";
  return {
    id,
    rowId,
    title: typeof data.title === "string" && data.title.trim() ? data.title.trim() : id,
    baseRevision: typeof data.baseRevision === "string" && data.baseRevision ? data.baseRevision : null,
    schemaVersion: typeof data.schemaVersion === "number" && Number.isInteger(data.schemaVersion) ? data.schemaVersion : defaultSchemaVersion,
    code: normalizeCodeLink(data.code, false) ?? null,
    sectionIds,
    sectionKeys,
    updatedAt,
    revision: typeof row.revision === "string" ? row.revision : null,
    version: typeof row.version === "number" ? row.version : 0,
  };
}

function extractSectionRowValue(row) {
  if (!row || row.version === 0 || row.data === null || row.data === undefined) return undefined;
  if (isPlainObject(row.data) && Object.hasOwn(row.data, "value")) return row.data.value;
  return row.data;
}

const definitelyRefused = (error) => {
  const status = error && typeof error === "object" ? error.status : undefined;
  return (typeof status === "number" && status >= 400 && status < 500) || Boolean(error && error.code === "too_large");
};

/** Lists all drafts in `cms_drafts` (filtering strictly to `draft-*` rows), sorted by `updatedAt` desc. */
export async function listDrafts(config = {}) {
  const cfg = resolveDraftsConfig(config);
  if (!cfg.enabled) return [];
  const sdk = await loadKitshnSdk();
  if (!sdk) return [];
  const rows = [];
  let cursor = undefined;
  for (let page = 0; page < MAX_LIST_PAGES; page++) {
    let res;
    try {
      res = await listCollectionRows(cfg.collection, { limit: 200, cursor });
    } catch (error) {
      if (error && (error.status === 404 || error.isUnavailable)) return [];
      throw error;
    }
    rows.push(...res.rows);
    if (!res.cursor || res.cursor === cursor) break;
    cursor = res.cursor;
  }
  return rows
    .filter((row) => typeof row?.id === "string" && row.id.startsWith(DRAFT_ROW_PREFIX) && isValidDraftId(row.id.slice(DRAFT_ROW_PREFIX.length)))
    .map((row) => normalizeDraftSummary(row, cfg.schemaVersion))
    .sort((a, b) => (b.updatedAt > a.updatedAt ? 1 : b.updatedAt < a.updatedAt ? -1 : a.id.localeCompare(b.id)));
}

/**
 * Loads one draft (`draft-<slug>`) and resolves both inline `sections` and `sectionKeys` rows in parallel
 * (`sectionKeys` takes precedence over inline `sections` for the same section id). Returns `null` when missing.
 */
export async function loadDraft(config = {}, draftId) {
  const cfg = resolveDraftsConfig(config);
  if (!cfg.enabled || !isValidDraftId(draftId)) return null;
  let row;
  try {
    row = await getCollectionRow(cfg.collection, draftRowId(draftId));
  } catch (error) {
    if (error && (error.status === 404 || error.isUnavailable)) return null;
    throw error;
  }
  if (!row || !row.data || row.version === 0) return null;
  const summary = normalizeDraftSummary(row, cfg.schemaVersion);
  const inline = cleanInlineSections(row.data.sections);
  /** @type {Record<string, unknown>} */
  const sections = {};
  for (const [secId, val] of Object.entries(inline)) sections[secId] = cloneJson(val);
  const errors = [];
  const entries = await Promise.all(
    Object.entries(summary.sectionKeys).map(async ([secId, key]) => {
      try {
        return [secId, key, await getCollectionRow(cfg.collection, key)];
      } catch (error) {
        errors.push({ key, error });
        return [secId, key, undefined];
      }
    }),
  );
  for (const [secId, key, secRow] of entries) {
    if (secRow === undefined) continue;
    const val = extractSectionRowValue(secRow);
    if (val !== undefined) sections[secId] = cloneJson(val);
    else errors.push({ key, error: new CmsError(`Draft section row "${key}" is missing.`, { code: "invalid", status: 404 }) });
  }
  const record = {
    id: summary.id,
    title: summary.title,
    baseRevision: summary.baseRevision,
    schemaVersion: summary.schemaVersion,
    code: summary.code,
    ...(Object.keys(inline).length ? { sections: inline } : {}),
    ...(Object.keys(summary.sectionKeys).length ? { sectionKeys: summary.sectionKeys } : {}),
    updatedAt: summary.updatedAt,
  };
  return {
    ...summary,
    sectionIds: Object.keys(sections).sort(),
    sections,
    record,
    errors,
  };
}

/**
 * Creates or atomically updates a draft in `cms_drafts`.
 * - Writes changed sections to immutable `dsec-<slug>-<sec>-<stamp>` rows first.
 * - Creates (`addCollectionRow`) or conditionally patches (`patchCollectionRow` with `ifRevision`) `draft-<slug>`.
 * - Supports metadata-only updates (e.g. changing `title` or `code.previewUrl`) without rewriting untouched `dsec-*` rows.
 * - Best-effort deletes superseded `dsec-*` rows after commit (or newly created ones on a definite refusal).
 */
export async function saveDraft(config = {}, input) {
  const cfg = resolveDraftsConfig(config);
  if (!cfg.enabled) throw new CmsError("Drafts are disabled in config.", { code: "invalid" });
  if (!isPlainObject(input)) throw new CmsError("Draft input is required.", { code: "invalid" });
  const draftId = input.id;
  const rowId = draftRowId(draftId);
  const nextCode = normalizeCodeLink(input.code, true);
  const sectionsInput = input.sections !== undefined ? input.sections : null;
  if (sectionsInput !== null && !isPlainObject(sectionsInput))
    throw new CmsError("Draft sections must be an object.", { code: "invalid" });
  const removeSections = Array.isArray(input.removeSections) ? input.removeSections.filter((s) => typeof s === "string" && s) : [];

  if (sectionsInput) {
    for (const [secId, value] of Object.entries(sectionsInput)) {
      if (secId === "__proto__" || secId === "constructor" || secId === "prototype") continue;
      const bytes = jsonBytes(value);
      if (bytes > MAX_SECTION_BYTES)
        throw new CmsError(`Section "${secId}" is larger than ${Math.round(MAX_SECTION_BYTES / 1024)} KiB.`, {
          code: "too_large",
          sectionId: secId,
          sizeBytes: bytes,
          maxBytes: MAX_SECTION_BYTES,
        });
    }
  }

  let existing = null;
  const rawExisting = await getCollectionRow(cfg.collection, rowId);
  if (!rawExisting) throw new CmsError("The kitshn site backend is not available here.", { code: "unavailable" });
  if (rawExisting.version > 0 && rawExisting.data) existing = rawExisting;

  if (input.createOnly && existing)
    throw new CmsError(`Draft "${draftId}" already exists.`, { code: "conflict", status: 409 });
  if (!existing && input.expectedRevision)
    throw new CmsError(`Draft "${draftId}" no longer exists.`, { code: "conflict", status: 409 });
  if (existing && input.expectedRevision && existing.revision && existing.revision !== input.expectedRevision)
    throw new CmsError(`Draft "${draftId}" changed elsewhere.`, { code: "conflict", status: 409 });

  const prevData = existing && isPlainObject(existing.data) ? existing.data : {};
  const prevSectionKeys = cleanSectionKeys(existing ? prevData.sectionKeys : input.existingSectionKeys);
  const prevInline = cleanInlineSections(prevData.sections);
  const nextSectionKeys = { ...prevSectionKeys };
  /** @type {Record<string, string | null>} */
  const sectionKeysPatch = {};
  /** @type {Record<string, null>} */
  const inlineNulls = {};
  const createdKeys = [];
  let swapping = false;
  let savedRow;

  try {
    if (sectionsInput) {
      for (const [secId, value] of Object.entries(sectionsInput)) {
        if (secId === "__proto__" || secId === "constructor" || secId === "prototype") continue;
        const key = newDraftSectionKey(draftId, secId);
        createdKeys.push(key);
        await addCollectionRow(cfg.collection, { draftId, sectionId: secId, value }, { id: key });
        nextSectionKeys[secId] = key;
        sectionKeysPatch[secId] = key;
        if (Object.hasOwn(prevInline, secId)) inlineNulls[secId] = null;
      }
    }
    for (const secId of removeSections) {
      if (Object.hasOwn(nextSectionKeys, secId)) {
        delete nextSectionKeys[secId];
        sectionKeysPatch[secId] = null;
      }
      if (Object.hasOwn(prevInline, secId)) inlineNulls[secId] = null;
    }

    for (const secId of Object.keys(prevInline)) {
      if (Object.hasOwn(nextSectionKeys, secId)) inlineNulls[secId] = null;
    }

    const updatedAt = new Date().toISOString();
    const title =
      typeof input.title === "string" && input.title.trim()
        ? input.title.trim()
        : typeof prevData.title === "string" && prevData.title.trim()
          ? prevData.title.trim()
          : draftId;
    const baseRevision =
      input.baseRevision !== undefined
        ? input.baseRevision
        : typeof prevData.baseRevision === "string"
          ? prevData.baseRevision
          : null;
    const schemaVersion =
      typeof input.schemaVersion === "number" && Number.isInteger(input.schemaVersion)
        ? input.schemaVersion
        : typeof prevData.schemaVersion === "number" && Number.isInteger(prevData.schemaVersion)
          ? prevData.schemaVersion
          : cfg.schemaVersion;

    swapping = true;
    if (!existing) {
      const record = {
        id: draftId,
        title,
        baseRevision,
        schemaVersion,
        ...(nextCode !== undefined ? { code: nextCode } : {}),
        sectionKeys: sortedRecord(nextSectionKeys),
        updatedAt,
      };
      savedRow = await addCollectionRow(cfg.collection, record, { id: rowId });
    } else {
      /** @type {Record<string, unknown>} */
      const patch = { id: draftId, title, baseRevision, schemaVersion, updatedAt };
      if (Object.keys(sectionKeysPatch).length) patch.sectionKeys = sectionKeysPatch;
      if (Object.keys(inlineNulls).length) {
        const remainingInline = Object.keys(prevInline).filter((k) => !Object.hasOwn(inlineNulls, k));
        patch.sections = remainingInline.length ? inlineNulls : null;
      }
      if (nextCode !== undefined) {
        if (nextCode === null) {
          patch.code = null;
        } else {
          const prevCode = isPlainObject(prevData.code) ? prevData.code : {};
          /** @type {Record<string, unknown>} */
          const codePatch = { ...nextCode };
          for (const k of Object.keys(prevCode)) if (!Object.hasOwn(codePatch, k)) codePatch[k] = null;
          patch.code = codePatch;
        }
      }
      const cond =
        typeof input.expectedRevision === "string" && input.expectedRevision
          ? { ifRevision: input.expectedRevision }
          : typeof input.expectedVersion === "number" && input.expectedVersion > 0
            ? { ifVersion: input.expectedVersion }
            : conditionForEntry(existing);
      savedRow = await patchCollectionRow(cfg.collection, rowId, patch, cond);
    }
  } catch (error) {
    if (!swapping || definitelyRefused(error))
      await Promise.allSettled(createdKeys.map((k) => deleteCollectionRow(cfg.collection, k)));
    throw error;
  }

  const liveKeys = new Set(Object.values(nextSectionKeys));
  const retire = [...new Set(Object.values(prevSectionKeys))].filter((k) => !liveKeys.has(k));
  const results = await Promise.allSettled(retire.map((k) => deleteCollectionRow(cfg.collection, k)));
  const retired = retire.filter((_, i) => results[i].status === "fulfilled");
  const cleanupFailed = retire.filter((_, i) => results[i].status === "rejected");

  const summary = normalizeDraftSummary(savedRow, cfg.schemaVersion);
  return {
    ...summary,
    created: !existing,
    retired,
    cleanupFailed,
    row: savedRow,
  };
}

/** Deletes `draft-<slug>` and best-effort deletes every referenced `dsec-*` row. */
export async function deleteDraft(config = {}, draftId) {
  const cfg = resolveDraftsConfig(config);
  const rowId = draftRowId(draftId);
  let sectionKeys = {};
  try {
    const existing = await getCollectionRow(cfg.collection, rowId);
    if (existing && existing.version > 0 && isPlainObject(existing.data)) sectionKeys = cleanSectionKeys(existing.data.sectionKeys);
  } catch {
    // Still attempt deleting the metadata row below.
  }
  await deleteCollectionRow(cfg.collection, rowId);
  const keys = [...new Set(Object.values(sectionKeys))];
  const results = await Promise.allSettled(keys.map((k) => deleteCollectionRow(cfg.collection, k)));
  const retired = keys.filter((_, i) => results[i].status === "fulfilled");
  const cleanupFailed = keys.filter((_, i) => results[i].status === "rejected");
  return { ok: true, id: draftId, retired, cleanupFailed };
}

/**
 * Promotes a draft's modified sections atomically to the live `cms` store.
 * Refuses with `{ ok: false, reason: "base_changed", baseRevision, currentRevision }` when live `cms` moved ahead
 * since `draft.baseRevision`, unless `opts.force` is true. Deletes the promoted draft unless `opts.keepDraft` is true.
 */
export async function publishDraft(config = {}, draftId, opts = {}) {
  const [live, draft] = await Promise.all([
    loadCmsStore({ ...config, cache: false }, { allSections: true }),
    loadDraft(config, draftId),
  ]);
  if (!draft) return { ok: false, reason: "not_found" };
  if (draft.errors.length > 0) throw draft.errors[0].error;
  if (!live.available) throw new CmsError("The kitshn site backend is not available here.", { code: "unavailable" });
  if (live.errors.length > 0) throw live.errors[0].error;

  if (
    !opts.force &&
    live.manifestRevision !== null &&
    draft.baseRevision !== live.manifestRevision
  ) {
    return {
      ok: false,
      reason: "base_changed",
      baseRevision: draft.baseRevision,
      currentRevision: live.manifestRevision,
    };
  }

  const sectionIds = Object.keys(draft.sections);
  const merged = mergeStore(live.store, draft.sections);
  const changes = sectionIds.map((sectionId) => ({ sectionId, value: merged[sectionId] }));
  const saved = changes.length
    ? await saveCmsSections(changes, live, { storage: config.storage, cache: config.cache !== false })
    : { ...live, written: [], retired: [], cleanupFailed: [] };

  let draftDeleted = false;
  if (!opts.keepDraft) {
    try {
      await deleteDraft(config, draftId);
      draftDeleted = true;
    } catch {
      draftDeleted = false;
    }
  } else if (opts.clearPromoted && sectionIds.length > 0) {
    try {
      await saveDraft(config, {
        id: draftId,
        removeSections: sectionIds,
        baseRevision: saved.manifestRevision ?? live.manifestRevision ?? null,
        expectedRevision: draft.revision,
      });
    } catch {
      // Content promotion already succeeded; keep the redesign draft row intact even if metadata cleanup fails.
    }
  }
  return { ok: true, saved, promotedSections: sectionIds, draftDeleted };
}

// ---------------------------------------------------------------------------------------------------------------
// Agent Draft Submissions (`cms_submissions`)

function normalizeSubmission(row, defaultSchemaVersion = DEFAULT_SCHEMA_VERSION) {
  if (!row || row.id === undefined || row.id === null) return null;
  const data = isPlainObject(row.data) ? row.data : null;
  const rawDraftId = typeof data?.draftId === "string" ? data.draftId.trim() : "";
  const hasValidSectionsObj = Boolean(data && isPlainObject(data.sections));
  const sections = hasValidSectionsObj ? cleanInlineSections(data.sections) : {};
  const sectionIds = Object.keys(sections).sort();
  const draftId = isValidDraftId(rawDraftId) ? rawDraftId : slugifyDraftId(rawDraftId);
  let malformedReason = null;
  if (!hasValidSectionsObj) malformedReason = "invalid_sections";
  else if (!isValidDraftId(draftId)) malformedReason = "invalid_draft_id";
  else if (sectionIds.length === 0) malformedReason = "empty_sections";
  return {
    rowId: String(row.id),
    submissionId: typeof data?.submissionId === "string" && data.submissionId ? data.submissionId : String(row.id),
    draftId: isValidDraftId(draftId) ? draftId : "",
    rawDraftId,
    title: typeof data?.title === "string" && data.title.trim() ? data.title.trim() : (isValidDraftId(draftId) ? draftId : rawDraftId || String(row.id)),
    baseRevision: typeof data?.baseRevision === "string" && data.baseRevision ? data.baseRevision : null,
    schemaVersion: typeof data?.schemaVersion === "number" && Number.isInteger(data.schemaVersion) ? data.schemaVersion : defaultSchemaVersion,
    note: typeof data?.note === "string" ? data.note.trim() : "",
    sections,
    sectionIds,
    malformed: malformedReason !== null,
    malformedReason,
    createdAt: typeof row.createdAt === "number" ? row.createdAt : 0,
    updatedAt: typeof row.updatedAt === "number" ? row.updatedAt : 0,
    revision: typeof row.revision === "string" ? row.revision : null,
    version: typeof row.version === "number" ? row.version : 0,
  };
}

/** Lists pending agent draft submissions in `cms_submissions`, newest first. */
export async function listSubmissions(config = {}) {
  const cfg = resolveDraftsConfig(config);
  if (!cfg.enabled) return [];
  const sdk = await loadKitshnSdk();
  if (!sdk) return [];
  let res;
  try {
    res = await listCollectionRows(cfg.submissionsCollection, { sort: "createdAt", dir: "desc", limit: 100 });
  } catch (error) {
    if (error && (error.status === 404 || error.isUnavailable)) return [];
    throw error;
  }
  return res.rows
    .map((row) => normalizeSubmission(row, cfg.schemaVersion))
    .filter(Boolean)
    .sort((a, b) => (b.createdAt - a.createdAt) || b.rowId.localeCompare(a.rowId));
}

/**
 * Applies one agent submission row into its target draft (creating or merging over the draft), then deletes the
 * submission row. Rejects unknown section ids when `config.sections` is configured.
 */
export async function applySubmission(config = {}, rowId, opts = {}) {
  const cfg = resolveDraftsConfig(config);
  if (!cfg.enabled) throw new CmsError("Drafts are disabled in config.", { code: "invalid" });
  const row = await getCollectionRow(cfg.submissionsCollection, rowId);
  if (!row) throw new CmsError("The kitshn site backend is not available here.", { code: "unavailable" });
  if (row.version === 0 || !isPlainObject(row.data))
    throw new CmsError(`Submission "${rowId}" was not found.`, { code: "invalid", status: 404 });

  const rawSections = row.data.sections;
  if (!isPlainObject(rawSections))
    throw new CmsError("Submission sections must be a plain object.", { code: "invalid" });
  const incoming = cleanInlineSections(rawSections);
  const incomingIds = Object.keys(incoming);
  if (!incomingIds.length)
    throw new CmsError("Submission contains no sections.", { code: "invalid" });

  if (Array.isArray(config.sections) && config.sections.length > 0) {
    const known = new Set(config.sections.map((s) => s.id));
    for (const secId of incomingIds) {
      if (!known.has(secId))
        throw new CmsError(`Submission targets unknown section "${secId}".`, { code: "invalid" });
    }
  }

  const rawTarget = opts.targetDraftId ?? row.data.draftId;
  const targetDraftId = isValidDraftId(rawTarget) ? rawTarget : slugifyDraftId(String(rawTarget ?? ""));
  if (!isValidDraftId(targetDraftId))
    throw new CmsError(`Submission draftId "${rawTarget}" is not valid.`, { code: "invalid" });

  const existing = await loadDraft(config, targetDraftId);
  let baseRevision = existing ? existing.baseRevision : typeof row.data.baseRevision === "string" ? row.data.baseRevision : null;
  if (!existing && baseRevision === null) {
    const live = await loadCmsStore({ ...config, cache: false });
    baseRevision = live.manifestRevision;
  }

  /** @type {Record<string, unknown>} */
  const nextSections = {};
  for (const [secId, val] of Object.entries(incoming)) {
    nextSections[secId] =
      existing && Object.hasOwn(existing.sections, secId)
        ? deepMerge(cloneJson(existing.sections[secId]), cloneJson(val))
        : cloneJson(val);
  }

  const title =
    typeof opts.title === "string" && opts.title.trim()
      ? opts.title.trim()
      : existing
        ? existing.title
        : typeof row.data.title === "string" && row.data.title.trim()
          ? row.data.title.trim()
          : targetDraftId;

  const saved = await saveDraft(config, {
    id: targetDraftId,
    title,
    baseRevision,
    schemaVersion:
      typeof row.data.schemaVersion === "number" && Number.isInteger(row.data.schemaVersion)
        ? row.data.schemaVersion
        : existing?.schemaVersion ?? cfg.schemaVersion,
    sections: nextSections,
    expectedRevision: existing?.revision ?? null,
  });

  let deleteFailed = false;
  let deleteError = undefined;
  try {
    await deleteCollectionRow(cfg.submissionsCollection, rowId);
  } catch (error) {
    deleteFailed = true;
    deleteError = error instanceof Error ? error.message : String(error);
  }
  return {
    ok: true,
    draftId: targetDraftId,
    appliedSections: incomingIds.sort(),
    draft: saved,
    ...(deleteFailed ? { deleteFailed: true, deleteError } : {}),
  };
}

/** Deletes one pending agent submission row. */
export async function dismissSubmission(config = {}, rowId) {
  const cfg = resolveDraftsConfig(config);
  await deleteCollectionRow(cfg.submissionsCollection, rowId);
}

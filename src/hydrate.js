// Live content: loads published overrides from kitshn, merges them over the site's built-in defaults and patches
// the page through declarative data-cms-* attributes.
//
// Storage: one manifest, `{ version, updatedAt, sections: { <sectionId>: <key> } }`, and one immutable entry per
// published section version, each well under kitshn's 256 KiB value limit. A publish writes new section entries
// first, swaps the manifest with one conditional write, and only then retires the entries it no longer names. A
// public page reads the manifest once and fetches only the entries it names, so a site without overrides costs one
// small request, and a reader never sees half of a publish.
//
// Two backends hold the same layout:
// - `{ kind: "kv" }` (default): shared KV keys `cms-manifest` and `cms-sec-<sectionId>-<stamp>`. Any Member with
//   `use` may write KV, so the Site's Wires decide who can publish.
// - `{ kind: "collection", collection: "cms" }`: rows `manifest` and `sec-<sectionId>-<stamp>` of a collection
//   whose rules let only `control` create, update and delete. kitshn enforces that on every write.

import {
  addCollectionRow,
  CmsError,
  conditionForEntry,
  deleteCollectionRow,
  getCollectionRow,
  getMe,
  kvDelete,
  kvGet,
  kvSet,
  patchCollectionRow,
  subscribeCollection,
  subscribeKv,
} from "./client.js";
import { getActiveDraftId, loadDraft, resolveDraftsConfig, rewriteUploadUrls, sanitizeOrigin } from "./drafts.js";
import { cloneJson, deepMerge, getByPath, isPlainObject } from "./path.js";

export const MANIFEST_KEY = "cms-manifest";
export const SECTION_KEY_PREFIX = "cms-sec-";
/** The row id of the manifest in a collection-backed store. */
export const MANIFEST_ROW_ID = "manifest";
/** The collection a `{ kind: "collection" }` store uses when it names none. */
export const DEFAULT_CMS_COLLECTION = "cms";
/** Refuse to store a section above this many bytes of JSON (kitshn allows 256 KiB per key or row). */
export const MAX_SECTION_BYTES = 240 * 1024;

/** The legacy mutable key of a section, `cms-sec-<id>`, which manifests with a `sections` array name. */
export const sectionKey = (sectionId) => SECTION_KEY_PREFIX + sectionId;

const COLLECTION_NAME = /^[a-z][a-z0-9_-]{0,63}$/;

/** The storage backend of a config: `{ kind: "kv" }` unless `config.storage` names a collection. */
export function resolveStorage(storage) {
  if (storage === undefined || storage === null) return { kind: "kv" };
  if (isPlainObject(storage) && storage.kind === "kv") return { kind: "kv" };
  if (isPlainObject(storage) && storage.kind === "collection") {
    const collection = storage.collection ?? DEFAULT_CMS_COLLECTION;
    if (typeof collection !== "string" || !COLLECTION_NAME.test(collection))
      throw new CmsError(`storage.collection "${collection}" is not a kitshn collection name.`, { code: "invalid" });
    return { kind: "collection", collection };
  }
  throw new CmsError('config.storage is { kind: "kv" } or { kind: "collection", collection }.', { code: "invalid" });
}

function stamp() {
  const bytes = new Uint8Array(6);
  if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  const random = [...bytes].map((b) => b.toString(36).padStart(2, "0")).join("").slice(0, 10);
  return `${Date.now().toString(36)}-${random}`;
}

/**
 * A fresh immutable key for one version of a section. A KV key keeps the section id (kitshn allows 128 characters);
 * a row id is limited to 64 letters, digits, `_` and `-`, so it keeps a readable slug of the id.
 */
export function newSectionKey(sectionId, storage) {
  const s = resolveStorage(storage);
  if (s.kind === "collection") {
    const slug = String(sectionId).replace(/[^A-Za-z0-9_-]+/g, "_").slice(0, 36) || "_";
    return `sec-${slug}-${stamp()}`;
  }
  return `${SECTION_KEY_PREFIX}${String(sectionId).replace(/[/\p{Cc}]/gu, "_").slice(0, 96)}-${stamp()}`;
}

/**
 * A manifest with valid fields, whatever was stored. `sections` maps each published section id to the key of its
 * entry. A legacy manifest with `sections: [ids]` maps each id to its legacy key `cms-sec-<id>`.
 */
export function normalizeManifest(value) {
  const v = isPlainObject(value) ? value : {};
  /** @type {Record<string, string>} */
  const sections = {};
  if (Array.isArray(v.sections)) {
    for (const id of v.sections) if (typeof id === "string" && id) sections[id] = sectionKey(id);
  } else if (isPlainObject(v.sections)) {
    for (const [id, key] of Object.entries(v.sections)) if (id && typeof key === "string" && key) sections[id] = key;
  }
  return {
    version: typeof v.version === "number" && Number.isFinite(v.version) ? v.version : 0,
    updatedAt: typeof v.updatedAt === "string" ? v.updatedAt : null,
    sections,
  };
}

/** UTF-8 size of a JSON value. */
export function jsonBytes(value) {
  const text = JSON.stringify(value) ?? "";
  if (typeof TextEncoder === "function") return new TextEncoder().encode(text).length;
  return text.length;
}

/** Merges each section's override over its defaults (objects merge, arrays and scalars replace). */
export function mergeStore(defaults, overrides) {
  const store = {};
  const ids = new Set([...Object.keys(defaults ?? {}), ...Object.keys(overrides ?? {})]);
  for (const id of ids) {
    const base = defaults?.[id] === undefined ? undefined : cloneJson(defaults[id]);
    store[id] = overrides && Object.hasOwn(overrides, id) ? deepMerge(base, cloneJson(overrides[id])) : base;
  }
  return store;
}

// ---------------------------------------------------------------------------------------------------------------
// Session cache. A tab keeps the published overrides it last read, so the next page of the site paints them before
// any request and then revalidates. It holds only published content (never drafts, inbox rows or `me`), one entry per
// storage backend. Its invariant: `overrides[id]` is the value of the entry `manifest.sections[id]` names. Section
// keys are immutable, so a section whose key is unchanged is reused without a read. Every access is guarded: a
// missing, full or throwing sessionStorage only loses the cache.

/** The sessionStorage key prefix of the published-content cache. */
export const CACHE_KEY_PREFIX = "kcms:cache:v1:";

/** The sessionStorage key that caches published overrides of one backend: `kcms:cache:v1:kv` or `…:col:<name>`. */
export function cmsCacheKey(storage) {
  const s = resolveStorage(storage);
  return s.kind === "kv" ? `${CACHE_KEY_PREFIX}kv` : `${CACHE_KEY_PREFIX}col:${s.collection}`;
}

function sessionStore() {
  try {
    const store = globalThis.sessionStorage;
    return store && typeof store.getItem === "function" ? store : null;
  } catch {
    return null;
  }
}

function cacheKeyOrNull(storage) {
  try {
    return cmsCacheKey(storage);
  } catch {
    return null;
  }
}

function removeCacheKey(key) {
  try {
    sessionStore()?.removeItem(key);
  } catch {
    // Nothing to do: the next load revalidates anyway.
  }
}

/** Forgets the cached published overrides of a backend (default KV). Never throws. */
export function clearCmsCache(storage) {
  const key = cacheKeyOrNull(storage);
  if (key) removeCacheKey(key);
}

/** The cached published overrides of a backend (default KV), or null when absent, empty or unreadable. Never throws. */
export function readCmsCache(storage) {
  const key = cacheKeyOrNull(storage);
  if (!key) return null;
  let text;
  try {
    text = sessionStore()?.getItem(key);
  } catch {
    return null;
  }
  if (typeof text !== "string" || !text) return null;
  let v;
  try {
    v = JSON.parse(text);
  } catch {
    v = null;
  }
  if (!isPlainObject(v) || !isPlainObject(v.overrides)) {
    removeCacheKey(key);
    return null;
  }
  const manifest = normalizeManifest(v.manifest);
  /** @type {Record<string, any>} */
  const overrides = {};
  for (const [id, value] of Object.entries(v.overrides))
    if (id !== "__proto__" && Object.hasOwn(manifest.sections, id) && value !== null && value !== undefined) overrides[id] = value;
  if (Object.keys(overrides).length === 0) {
    removeCacheKey(key);
    return null;
  }
  return {
    manifest,
    manifestRevision: typeof v.manifestRevision === "string" ? v.manifestRevision : null,
    manifestVersion: typeof v.manifestVersion === "number" && Number.isFinite(v.manifestVersion) ? v.manifestVersion : 0,
    overrides,
    savedAt: typeof v.savedAt === "number" ? v.savedAt : null,
  };
}

/** Stores published overrides, or removes the entry when there are none. A failed write removes the stale entry. */
function writeCmsCache(storage, { manifest, manifestRevision, manifestVersion, overrides }) {
  const key = cacheKeyOrNull(storage);
  if (!key) return;
  if (!overrides || Object.keys(overrides).length === 0) {
    removeCacheKey(key);
    return;
  }
  try {
    const text = JSON.stringify({ manifest, manifestRevision, manifestVersion, overrides, savedAt: Date.now() });
    const store = sessionStore();
    if (store) store.setItem(key, text);
  } catch {
    removeCacheKey(key);
  }
}

/**
 * Whether a cached section value still stands for `key`: the cache names the same immutable key. A legacy mutable
 * key (`cms-sec-<id>`) can change in place, so it is always read again.
 */
function reusable(cached, id, key) {
  return Boolean(
    cached && key && key !== sectionKey(id) && cached.manifest?.sections?.[id] === key && Object.hasOwn(cached.overrides ?? {}, id),
  );
}

function makeResult(parts) {
  const result = {
    ...parts,
    getSection: (id) => result.store[id],
    getValue: (id, path) => (path ? getByPath(result.store[id], path) : result.store[id]),
  };
  return result;
}

// ---------------------------------------------------------------------------------------------------------------
// Backends. Each read resolves to `{ value, version, revision }` (version 0 when missing) or null without a backend.

const rowEntry = (row) =>
  row
    ? {
        value: row.data ?? null,
        version: typeof row.version === "number" ? row.version : 0,
        revision: typeof row.revision === "string" ? row.revision : null,
      }
    : null;

function backendOf(storage) {
  const s = resolveStorage(storage);
  if (s.kind === "kv")
    return {
      storage: s,
      manifestKey: MANIFEST_KEY,
      readManifest: () => kvGet(MANIFEST_KEY),
      readSection: async (key) => kvGet(key),
      // ifVersion 0: create-only, so a key is never overwritten once published.
      createSection: (key, _sectionId, value) => kvSet(key, value, { ifVersion: 0 }),
      writeManifest: (manifest, _previous, meta) =>
        kvSet(MANIFEST_KEY, manifest, conditionForEntry({ version: meta.manifestVersion ?? 0, revision: meta.manifestRevision ?? null })),
      removeSection: (key) => kvDelete(key),
      subscribe: (cb) => subscribeKv(MANIFEST_KEY, cb),
    };
  const name = s.collection;
  return {
    storage: s,
    manifestKey: `${name}/${MANIFEST_ROW_ID}`,
    readManifest: async () => rowEntry(await getCollectionRow(name, MANIFEST_ROW_ID)),
    readSection: async (key) => {
      const entry = rowEntry(await getCollectionRow(name, key));
      if (entry && isPlainObject(entry.value)) entry.value = entry.value.value ?? null;
      return entry;
    },
    // A chosen row id is create-only: kitshn refuses an id that exists.
    createSection: async (key, sectionId, value) => rowEntry(await addCollectionRow(name, { sectionId, value }, { id: key })),
    async writeManifest(manifest, previous, meta) {
      if (!(meta.manifestVersion > 0)) return rowEntry(await addCollectionRow(name, manifest, { id: MANIFEST_ROW_ID }));
      // A merge patch: name every new key and null every section that is gone, so the row ends up equal to
      // `manifest` whatever shape the previous one had.
      const sections = { ...manifest.sections };
      for (const id of Object.keys(previous.sections)) if (!Object.hasOwn(sections, id)) sections[id] = null;
      const patch = { version: manifest.version, updatedAt: manifest.updatedAt, sections };
      const cond = conditionForEntry({ version: meta.manifestVersion, revision: meta.manifestRevision ?? null });
      return rowEntry(await patchCollectionRow(name, MANIFEST_ROW_ID, patch, cond));
    },
    removeSection: (key) => deleteCollectionRow(name, key),
    subscribe(cb) {
      return subscribeCollection(name, (message) => {
        if (message?.type === "connected") cb(null);
        else if (message?.type === "row" && message.id === MANIFEST_ROW_ID)
          cb({ version: message.row?.version ?? 0, revision: message.row?.revision ?? null });
      });
    },
  };
}

async function readStore(backend, ids, manifestEntry, errors, cached) {
  const manifest = normalizeManifest(manifestEntry?.value);
  const revisions = {};
  const versions = {};
  const overrides = {};
  let missing = 0;
  const entries = await Promise.all(
    [...ids].map(async (id) => {
      const key = manifest.sections[id];
      if (!key) return [id, null];
      // An immutable entry is created once (version 1); its revision is not cached.
      if (reusable(cached, id, key)) return [id, { value: cached.overrides[id], version: 1, revision: null }];
      try {
        return [id, await backend.readSection(key)];
      } catch (error) {
        errors.push({ key, error });
        return [id, undefined];
      }
    }),
  );
  for (const [id, entry] of entries) {
    if (entry === null && !manifest.sections[id]) {
      revisions[id] = null;
      versions[id] = 0;
      continue;
    }
    revisions[id] = entry?.revision ?? null;
    versions[id] = entry?.version ?? 0;
    if (entry && entry.version > 0 && entry.value !== null && entry.value !== undefined) overrides[id] = entry.value;
    else if (entry) missing++;
  }
  return { manifest, revisions, versions, overrides, missing };
}

/**
 * Reads the manifest and the section entries it names, from `config.storage` (default KV). `allSections` also
 * reports every configured section in `versions`/`revisions` (0/null when unpublished), as the editor expects.
 * Never throws: a missing backend or a failed read leaves the defaults in place and is reported in `errors`.
 *
 * `cached` (from `readCmsCache`) reuses the value of every section whose immutable key the cache already names, so an
 * unchanged manifest costs one read. The manifest itself is always read. Unless `config.cache` is false, a load
 * without errors stores what it read in the session cache, or removes the entry when nothing is published.
 */
export async function loadCmsStore(config = {}, opts = {}) {
  const defaults = config.defaults ?? {};
  const errors = [];
  let backend = null;
  try {
    backend = backendOf(config.storage);
  } catch (error) {
    errors.push({ key: "storage", error });
  }
  let manifestEntry = null;
  if (backend) {
    try {
      manifestEntry = await backend.readManifest();
    } catch (error) {
      errors.push({ key: backend.manifestKey, error });
    }
  }
  const available = manifestEntry !== null || errors.length > 0;

  const idsOf = (entry) => {
    const ids = new Set(Object.keys(normalizeManifest(entry?.value).sections));
    if (opts.allSections && available) {
      for (const id of Object.keys(defaults)) ids.add(id);
      for (const section of config.sections ?? []) ids.add(section.id);
    }
    return ids;
  };

  const cached = opts.cached ?? null;
  let read = { manifest: normalizeManifest(manifestEntry?.value), revisions: {}, versions: {}, overrides: {}, missing: 0 };
  if (backend && manifestEntry !== null) {
    read = await readStore(backend, idsOf(manifestEntry), manifestEntry, errors, cached);
    // A named entry is gone: a publish retired it between our two reads. Read the newer manifest once.
    if (read.missing > 0) {
      try {
        const again = await backend.readManifest();
        if (again && again.revision !== manifestEntry.revision) {
          manifestEntry = again;
          read = await readStore(backend, idsOf(again), again, errors, cached);
        }
      } catch (error) {
        errors.push({ key: backend.manifestKey, error });
      }
    }
  }

  if (config.cache !== false && backend && manifestEntry !== null && errors.length === 0)
    writeCmsCache(backend.storage, {
      manifest: read.manifest,
      manifestRevision: manifestEntry.revision ?? null,
      manifestVersion: manifestEntry.version ?? 0,
      overrides: read.overrides,
    });

  return makeResult({
    store: mergeStore(defaults, read.overrides),
    defaults,
    overrides: read.overrides,
    manifest: read.manifest,
    manifestRevision: manifestEntry?.revision ?? null,
    manifestVersion: manifestEntry?.version ?? 0,
    revisions: read.revisions,
    versions: read.versions,
    storage: backend ? backend.storage : { kind: "kv" },
    available,
    hasOverrides: Object.keys(read.overrides).length > 0,
    errors,
  });
}

/** Whether a failed request certainly changed nothing (a 4xx answer), as opposed to a lost reply or server error. */
const definitelyRefused = (error) => {
  const status = error && typeof error === "object" ? error.status : undefined;
  return (typeof status === "number" && status >= 400 && status < 500) || Boolean(error && error.code === "too_large");
};

function attach(error, fields) {
  if (error && typeof error === "object") {
    try {
      Object.assign(error, fields);
    } catch {
      // A frozen error cannot carry progress.
    }
  }
  return error;
}

/**
 * Publishes section changes atomically:
 * 1. writes each changed section to a new immutable key (create-only),
 * 2. swaps the manifest with one conditional write (`ifRevision`, or `ifVersion: 0` for the first publish),
 * 3. deletes the entries the previous manifest named and the new one does not (best effort).
 * A reset section is dropped from the manifest in step 2 and its entry deleted in step 3.
 *
 * Until step 2 succeeds the published manifest is untouched, so a failure or a conflict (`isConflict: true`, from a
 * stale manifest) leaves every reader on the previous version. The new entries of a refused publish are deleted; after
 * a lost reply they are kept, since the manifest may name them. The error carries `savedMeta`, the unchanged meta.
 * The storage comes from `opts.storage`, else `meta.storage` (a `CmsLoadResult` carries it), else KV.
 */
export async function saveCmsSections(changes, meta, opts = {}) {
  const backend = backendOf(opts.storage ?? meta.storage);
  const previous = normalizeManifest(meta.manifest);
  const revisions = { ...(meta.revisions ?? {}) };
  const versions = { ...(meta.versions ?? {}) };
  const sections = { ...previous.sections };
  const written = [];
  const created = [];

  for (const change of changes) {
    if (!change.reset && jsonBytes(change.value) > MAX_SECTION_BYTES)
      throw new CmsError(`Section "${change.sectionId}" is larger than ${Math.round(MAX_SECTION_BYTES / 1024)} KiB.`, {
        code: "too_large",
      });
  }

  let entry;
  let manifest;
  let swapping = false;
  try {
    for (const change of changes) {
      const id = change.sectionId;
      if (change.reset) {
        delete sections[id];
        revisions[id] = null;
        versions[id] = 0;
      } else {
        const key = newSectionKey(id, backend.storage);
        created.push(key);
        const stored = await backend.createSection(key, id, change.value);
        sections[id] = key;
        revisions[id] = stored?.revision ?? null;
        versions[id] = stored?.version || 1;
      }
      written.push(id);
    }
    manifest = {
      version: previous.version + 1,
      updatedAt: new Date().toISOString(),
      sections: Object.fromEntries(Object.entries(sections).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
    };
    swapping = true;
    entry = await backend.writeManifest(manifest, previous, meta);
  } catch (error) {
    // The published manifest still names the previous entries, unless the swap itself lost its reply: then it may
    // name ours, so they stay. Otherwise drop the entries this publish created (a missing one is ignored).
    const orphaned = [];
    if (!swapping || definitelyRefused(error)) await Promise.allSettled(created.map((key) => backend.removeSection(key)));
    else orphaned.push(...created);
    throw attach(error, { savedMeta: { ...meta, written: [] }, orphaned });
  }

  const live = new Set(Object.values(manifest.sections));
  const retire = [...new Set(Object.values(previous.sections))].filter((key) => !live.has(key));
  const results = await Promise.allSettled(retire.map((key) => backend.removeSection(key)));
  const retired = retire.filter((_, i) => results[i].status === "fulfilled");
  const cleanupFailed = retire.filter((_, i) => results[i].status === "rejected");

  const manifestRevision = entry?.revision ?? null;
  const manifestVersion = entry?.version ?? (meta.manifestVersion ?? 0) + 1;
  if (opts.cache !== false) cacheSaved(backend.storage, changes, { manifest, manifestRevision, manifestVersion });

  return {
    ...meta,
    storage: backend.storage,
    revisions,
    versions,
    manifest,
    manifestRevision,
    manifestVersion,
    written,
    retired,
    cleanupFailed,
  };
}

/**
 * Writes a publish through to the session cache, so the next page shows it at once. A written section takes its new
 * value; an unchanged one keeps the cached value of the same key. When the cache lacks one, the entry is removed and
 * the next page reads everything again.
 */
function cacheSaved(storage, changes, { manifest, manifestRevision, manifestVersion }) {
  const values = new Map();
  for (const change of changes) if (!change.reset) values.set(change.sectionId, change.value);
  const cached = readCmsCache(storage);
  /** @type {Record<string, any>} */
  const overrides = {};
  for (const [id, key] of Object.entries(manifest.sections)) {
    if (values.has(id)) overrides[id] = values.get(id);
    else if (cached && cached.manifest.sections[id] === key && Object.hasOwn(cached.overrides, id)) overrides[id] = cached.overrides[id];
    else {
      clearCmsCache(storage);
      return;
    }
  }
  writeCmsCache(storage, { manifest, manifestRevision, manifestVersion, overrides });
}

// ---------------------------------------------------------------------------------------------------------------
// DOM

const SELECTOR =
  "[data-cms-text],[data-cms-paragraphs],[data-cms-image],[data-cms-href],[data-cms-gallery],[data-cms-show],[data-cms-list]";

/** Splits `sectionId:path` into its parts. */
export function parseRef(ref) {
  const text = String(ref ?? "").trim();
  const i = text.indexOf(":");
  if (i < 0) return { sectionId: text, path: "" };
  return { sectionId: text.slice(0, i).trim(), path: text.slice(i + 1).trim() };
}

/** Reads `sectionId:path` from a store; undefined when missing. */
export function resolveRef(store, ref) {
  const { sectionId, path } = parseRef(ref);
  const section = store?.[sectionId];
  if (!path) return section;
  try {
    return getByPath(section, path);
  } catch {
    return undefined;
  }
}

function pageLocale(el, config) {
  const own = el && typeof el.closest === "function" ? el.closest("[lang]") : null;
  const lang = own?.getAttribute("lang") || config?.locale || "";
  return String(lang).slice(0, 2).toLowerCase();
}

/** A `{ en, he }` value reads as the page locale; anything else stays as it is. */
export function localize(value, locale, locales) {
  if (!isPlainObject(value) || Object.hasOwn(value, "src")) return value;
  const known = locales ?? ["en", "he"];
  if (!Object.keys(value).some((k) => known.includes(k))) return value;
  return value[locale] ?? value.en ?? value[known[0]];
}

const isText = (v) => typeof v === "string" || typeof v === "number";

// C0 and C1 controls, and the invisible characters a browser drops or treats as a line break inside a URL.
const URL_CONTROLS = /[\u0000-\u001F\u007F-\u009F\u00AD\u200B-\u200F\u2028\u2029\u2060\uFEFF]/;

/**
 * Returns a URL that is safe to put in `href` or `src`, or null. Allows only a root-relative path (`/x`, never
 * `//host`), `./x`, `../x`, `#fragment`, `https://` and `http://`, plus `mailto:` and `tel:` when
 * `allowMailTel` is set (links only, never images). Refuses `javascript:`, `data:`, `blob:`, `vbscript:`, every
 * other scheme, protocol-relative URLs and control characters. Surrounding spaces are trimmed.
 */
export function sanitizeUrl(raw, opts = {}) {
  if (typeof raw !== "string") return null;
  const url = raw.trim();
  if (!url || URL_CONTROLS.test(url) || url.includes("\\")) return null;
  if (url.startsWith("#")) return url;
  if (url.startsWith("/")) return url.startsWith("//") ? null : url;
  if (url.startsWith("./") || url.startsWith("../")) return url;
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(url)?.[1].toLowerCase();
  if (scheme === "https" || scheme === "http") return /^https?:\/\/[^/?#@\s]/i.test(url) ? url : null;
  if ((scheme === "mailto" || scheme === "tel") && opts.allowMailTel) return url;
  return null;
}

function setAttr(el, name, value) {
  if (value === undefined || value === null || value === "") {
    if (el.hasAttribute(name)) el.removeAttribute(name);
  } else if (el.getAttribute(name) !== String(value)) el.setAttribute(name, String(value));
}

function findTag(el, tag) {
  if (el.tagName === tag) return el;
  return el.querySelector(tag.toLowerCase());
}

function patchImage(img, value, locale, locales, setDims = false) {
  const v = typeof value === "string" ? { src: value } : value;
  if (!isPlainObject(v)) return false;
  const src = sanitizeUrl(v.src);
  if (!src) return false;
  if (img.getAttribute("src") !== src) {
    img.setAttribute("src", src);
    // A stale srcset would keep showing the old photo.
    if (img.hasAttribute("srcset")) img.removeAttribute("srcset");
    if (img.hasAttribute("sizes")) img.removeAttribute("sizes");
    const picture = img.parentElement;
    if (picture && picture.tagName === "PICTURE")
      for (const source of [...picture.querySelectorAll("source")]) source.remove();
  }
  // An empty alt is meaningful (a decorative photo), so it is set, never removed.
  if (v.alt !== undefined) {
    const alt = localize(v.alt, locale, locales);
    img.setAttribute("alt", typeof alt === "string" ? alt : "");
  }
  // Width and height change only where the markup already declares them (or for new default items): on an image
  // sized by CSS width alone, a height attribute would stretch it.
  if (v.width && (setDims || img.hasAttribute("width"))) setAttr(img, "width", v.width);
  if (v.height && (setDims || img.hasAttribute("height"))) setAttr(img, "height", v.height);
  return true;
}

const galleryTemplates = new WeakMap();

function galleryTemplate(el) {
  if (galleryTemplates.has(el)) return galleryTemplates.get(el);
  const marked = el.querySelector("[data-cms-gallery-item]");
  const first = marked ?? el.firstElementChild;
  const template = first ? first.cloneNode(true) : null;
  galleryTemplates.set(el, template);
  return template;
}

function defaultGalleryItem(doc) {
  const a = doc.createElement("a");
  a.setAttribute("class", "kcms-gallery-item");
  a.setAttribute("data-lightbox-item", "");
  const img = doc.createElement("img");
  img.setAttribute("loading", "lazy");
  img.setAttribute("decoding", "async");
  a.appendChild(img);
  return a;
}

function renderGalleryItems(el, items, ctx) {
  const doc = el.ownerDocument;
  const template = galleryTemplate(el);
  if (!el.hasAttribute("data-lightbox-group")) el.setAttribute("data-lightbox-group", ctx.ref);
  const nodes = items
    .map((raw) => (typeof raw === "string" ? { src: raw } : raw))
    .filter((item) => isPlainObject(item) && sanitizeUrl(item.src) !== null)
    .map((raw, index) => {
      const item = { ...raw, src: sanitizeUrl(raw.src) };
      const node = template ? template.cloneNode(true) : defaultGalleryItem(doc);
      const img = findTag(node, "IMG");
      if (img) {
        patchImage(img, item, ctx.locale, ctx.config.locales, !template);
        if (!item.alt) img.setAttribute("alt", "");
      }
      const link = findTag(node, "A");
      if (link) link.setAttribute("href", item.src);
      const target = node.hasAttribute("data-lightbox-item") ? node : (node.querySelector("[data-lightbox-item]") ?? link ?? node);
      if (!target.hasAttribute("data-lightbox-item")) target.setAttribute("data-lightbox-item", "");
      target.setAttribute("data-lightbox-src", item.src);
      const caption = localize(item.caption, ctx.locale, ctx.config.locales);
      setAttr(target, "data-caption", typeof caption === "string" ? caption : "");
      const figcaption = node.querySelector("figcaption");
      if (figcaption) {
        figcaption.textContent = typeof caption === "string" ? caption : "";
        if (caption) figcaption.removeAttribute("hidden");
        else figcaption.setAttribute("hidden", "");
      }
      node.setAttribute("data-cms-index", String(index));
      node.removeAttribute("data-cms-gallery-item");
      return node;
    });
  el.replaceChildren(...nodes);
}

function patchElement(el, kind, value, ctx) {
  switch (kind) {
    case "text": {
      const v = localize(value, ctx.locale, ctx.config.locales);
      if (!isText(v)) return false;
      if (el.textContent !== String(v)) el.textContent = String(v);
      return true;
    }
    case "paragraphs": {
      let v = localize(value, ctx.locale, ctx.config.locales);
      if (typeof v === "string") v = v.split(/\n\s*\n/);
      if (!Array.isArray(v)) return false;
      const texts = v.filter(isText).map(String);
      const current = [...el.children].filter((c) => c.tagName === "P").map((p) => p.textContent);
      if (current.length === texts.length && current.every((t, i) => t === texts[i])) return true;
      const template = [...el.children].find((c) => c.tagName === "P") ?? null;
      const doc = el.ownerDocument;
      el.replaceChildren(
        ...texts.map((text) => {
          const p = template ? template.cloneNode(false) : doc.createElement("p");
          p.textContent = text;
          return p;
        }),
      );
      return true;
    }
    case "image": {
      const img = findTag(el, "IMG");
      if (!img || !patchImage(img, value, ctx.locale, ctx.config.locales)) return false;
      const src = sanitizeUrl(typeof value === "string" ? value : value.src);
      const link = el.hasAttribute("data-lightbox-item") ? el : img.parentElement;
      if (link && link.hasAttribute("data-lightbox-item")) {
        if (link.tagName === "A") link.setAttribute("href", src);
        if (link.hasAttribute("data-lightbox-src")) link.setAttribute("data-lightbox-src", src);
      }
      return true;
    }
    case "href": {
      const v = localize(value, ctx.locale, ctx.config.locales);
      const a = findTag(el, "A");
      const href = sanitizeUrl(v, { allowMailTel: true });
      if (!a || !href) return false;
      setAttr(a, "href", href);
      return true;
    }
    case "show": {
      if (value) el.removeAttribute("hidden");
      else el.setAttribute("hidden", "");
      return true;
    }
    case "gallery": {
      if (!Array.isArray(value)) return false;
      const custom = ctx.config.renderGallery;
      if (custom && custom(el, value, ctx) !== false) return true;
      renderGalleryItems(el, value, ctx);
      return true;
    }
    case "list": {
      const name = el.getAttribute("data-cms-renderer");
      const render = name ? ctx.config.renderers?.[name] : undefined;
      if (!render) return false;
      render(el, value, ctx);
      return true;
    }
    default:
      return false;
  }
}

const KINDS = ["text", "paragraphs", "image", "href", "gallery", "show", "list"];

/**
 * Patches every data-cms-* element under root from the store, then calls `config.onHydrate(store, ctx)`.
 * Elements whose value is missing keep their built-in content. Returns the number of patched elements.
 */
export function applyCmsToDom(store, config = {}, root = typeof document === "undefined" ? null : document, reason = "load", only = null) {
  if (!root) return 0;
  let patched = 0;
  const elements = root.querySelectorAll(SELECTOR);
  for (const el of elements) {
    for (const kind of KINDS) {
      const ref = el.getAttribute(`data-cms-${kind}`);
      if (ref === null) continue;
      if (only && !only.includes(parseRef(ref).sectionId)) continue;
      const value = resolveRef(store, ref);
      if (value === undefined || value === null) continue;
      const ctx = { store, config, root, ref, locale: pageLocale(el, config), reason };
      try {
        if (patchElement(el, kind, value, ctx)) patched++;
      } catch (error) {
        console.warn(`[kitshn-cms] could not apply ${kind} "${ref}"`, error);
      }
    }
  }
  if (typeof config.onHydrate === "function") {
    try {
      config.onHydrate(store, { config, root, reason, locale: pageLocale(root.documentElement ?? null, config) });
    } catch (error) {
      console.warn("[kitshn-cms] onHydrate failed", error);
    }
  }
  return patched;
}

function emit(name, detail) {
  if (typeof document === "undefined" || typeof CustomEvent !== "function") return;
  document.dispatchEvent(new CustomEvent(name, { detail }));
}

/**
 * Connects a preview iframe receiver to a trusted parent editor via `postMessage`.
 * Strictly validates BOTH `event.origin` (against `config.trustedPreviewOrigins`, never `"*"`) AND
 * `event.source === window.parent`. Rewrites relative `/_kitshn/uploads/...` URLs using `baseOrigin` before calling
 * `runtime.apply(merged, "preview")`. Returns an unsubscribe function.
 */
export function connectPreviewReceiver(runtime, opts = {}) {
  const config = runtime?.config ?? {};
  const rawOrigins = Array.isArray(config.trustedPreviewOrigins) ? config.trustedPreviewOrigins : [];
  const trusted = new Set();
  for (const item of rawOrigins) {
    const safe = sanitizeOrigin(item);
    if (safe) trusted.add(safe);
  }
  const win = opts.window ?? (typeof window !== "undefined" ? window : null);
  const doc = opts.document ?? (typeof document !== "undefined" ? document : null);
  if (!trusted.size || !win || !win.parent || win.parent === win || typeof win.addEventListener !== "function") {
    return () => {};
  }

  let schemaVersion = 1;
  try {
    schemaVersion = resolveDraftsConfig(config).schemaVersion;
  } catch {
    schemaVersion = 1;
  }

  const onMessage = (event) => {
    if (!event || typeof event.origin !== "string" || !trusted.has(event.origin)) return;
    if (event.source !== win.parent) return;
    const msg = event.data;
    if (!isPlainObject(msg) || msg.type !== "kcms:preview-apply" || !isPlainObject(msg.data)) return;
    const safeBase = typeof msg.baseOrigin === "string" ? sanitizeOrigin(msg.baseOrigin) : null;
    const incoming = safeBase ? rewriteUploadUrls(msg.data, safeBase) : msg.data;
    const merged = mergeStore(config.defaults ?? {}, incoming);
    runtime.previewEmbedded = true;
    runtime.apply(merged, "preview");
    emit("kcms:hydrated", { store: merged, reason: "preview", draftId: typeof msg.draftId === "string" ? msg.draftId : null });
  };

  win.addEventListener("message", onMessage);

  const readyMsg = {
    type: "kcms:preview-ready",
    path: win.location?.pathname ?? "/",
    schemaVersion,
  };
  let refOrigin = null;
  if (typeof doc?.referrer === "string" && doc.referrer) {
    refOrigin = sanitizeOrigin(doc.referrer);
  }
  const targets = refOrigin && trusted.has(refOrigin) ? [refOrigin] : [...trusted];
  for (const targetOrigin of targets) {
    try {
      win.parent.postMessage(readyMsg, targetOrigin);
    } catch {
      // Ignore unreachable parent targets.
    }
  }

  return () => {
    win.removeEventListener("message", onMessage);
  };
}

/**
 * Loads published overrides once (plus an active `?draft=<id>` when present), applies them to the page and caches
 * the runtime on `window.__kitshnCms`. Never throws.
 *
 * Opens no live socket by default. A `/_kitshn/live` socket shares the names of signed-in visitors through presence
 * and counts toward the Site's anonymous socket limit, so `live: true` follows published edits only for a caller
 * with `control` (an editor). A page can still opt a visitor in explicitly with `runtime.startLive()`.
 *
 * Unless `config.cache` is false (or a draft / preview mode is active), the overrides this tab cached on an earlier
 * page are painted synchronously, before any request (`reason: "cache"`), and then revalidated: the manifest is
 * read, only sections with a new key are fetched, and only sections that changed are patched again. A section the
 * server no longer overrides is patched back to its defaults.
 */
export async function hydrateCms(config = {}) {
  const root = config.root ?? (typeof document === "undefined" ? null : document);
  let draftsCfg = { enabled: false, param: "draft", schemaVersion: 1 };
  try {
    draftsCfg = resolveDraftsConfig(config);
  } catch (error) {
    console.warn("[kitshn-cms] invalid drafts config", error);
  }
  const activeDraftId = !config.previewMode && draftsCfg.enabled ? getActiveDraftId(undefined, draftsCfg.param) : null;
  const useLiveCache = config.cache !== false && activeDraftId === null && !config.previewMode;
  const cached = useLiveCache ? readCmsCache(config.storage) : null;
  /** @type {string[]} */
  const painted = [];
  if (cached) {
    try {
      const store = mergeStore(config.defaults ?? {}, cached.overrides);
      painted.push(...Object.keys(cached.overrides));
      applyCmsToDom(store, config, root, "cache", painted);
      emit("kcms:hydrated", { store, reason: "cache", draftId: null });
    } catch (error) {
      console.warn("[kitshn-cms] could not apply cached content", error);
    }
  }
  const loadConfig = useLiveCache ? config : { ...config, cache: false };
  const result = config.previewMode
    ? makeResult({
        store: mergeStore(config.defaults ?? {}, {}),
        defaults: config.defaults ?? {},
        overrides: {},
        manifest: normalizeManifest(null),
        manifestRevision: null,
        manifestVersion: 0,
        revisions: {},
        versions: {},
        storage: { kind: "kv" },
        available: false,
        hasOverrides: false,
        errors: [],
      })
    : await loadCmsStore(loadConfig, { cached });
  let loadedDraft = null;
  let draftNotFound = false;
  if (activeDraftId !== null) {
    try {
      loadedDraft = await loadDraft(config, activeDraftId);
      draftNotFound = loadedDraft === null;
    } catch (error) {
      console.warn(`[kitshn-cms] could not load draft "${activeDraftId}"`, error);
      draftNotFound = true;
    }
  }
  const initialStore = loadedDraft ? mergeStore(result.store, loadedDraft.sections) : result.store;

  /** @type {(() => void) | null} */
  let stopLive = null;
  /** @type {(() => void) | null} */
  let stopPreview = null;
  /** @type {any} */
  const runtime = {
    config,
    result,
    store: initialStore,
    draftId: activeDraftId,
    draft: loadedDraft,
    draftRevision: loadedDraft?.revision ?? null,
    draftNotFound,
    previewEmbedded: false,
    editing: false,
    stale: false,
    apply(store, reason = "preview") {
      runtime.store = store;
      return applyCmsToDom(store, config, root, reason);
    },
    async refresh() {
      const canCache = config.cache !== false && runtime.draftId === null && !config.previewMode;
      const next = await loadCmsStore(canCache ? config : { ...config, cache: false }, {
        cached: canCache ? readCmsCache(config.storage) : null,
      });
      // A refresh follows a known change: a failed one must not leave the older content for the next page.
      if (canCache && next.errors.length) clearCmsCache(config.storage);
      runtime.result = next;
      if (runtime.draftId !== null) {
        try {
          const nextDraft = await loadDraft(config, runtime.draftId);
          runtime.draft = nextDraft;
          runtime.draftRevision = nextDraft?.revision ?? null;
          runtime.draftNotFound = nextDraft === null;
          runtime.store = nextDraft ? mergeStore(next.store, nextDraft.sections) : next.store;
        } catch {
          runtime.store = next.store;
        }
      } else {
        runtime.store = next.store;
      }
      runtime.stale = false;
      applyCmsToDom(runtime.store, config, root, "live");
      emit("kcms:hydrated", { store: runtime.store, reason: "live", draftId: runtime.draftId });
      return next;
    },
    stop() {
      if (stopLive) stopLive();
      stopLive = null;
      if (stopPreview) stopPreview();
      stopPreview = null;
    },
    startLive() {
      if (stopLive) return;
      let backend;
      try {
        backend = backendOf(config.storage);
      } catch {
        return;
      }
      const onManifest = (entry) => {
        const cur = runtime.result;
        if (entry.version === cur.manifestVersion && entry.revision === cur.manifestRevision) return;
        if (runtime.editing) {
          runtime.stale = true;
          emit("kcms:remote-change", { entry });
          return;
        }
        runtime.refresh().catch((error) => console.warn("[kitshn-cms] live refresh failed", error));
      };
      stopLive = backend.subscribe((entry) => {
        // null: a (re)connect, after which missed changes are read back.
        if (entry) onManifest(entry);
        else
          backend
            .readManifest()
            .then((e) => e && onManifest({ version: e.version, revision: e.revision }))
            .catch(() => {});
      });
    },
  };
  // The HTML already shows the defaults: patch only the sections with published overrides (or active draft sections),
  // minus those the cache already painted with the same entry, plus cached sections the server no longer overrides
  // (back to defaults). A failed read keeps what the cache painted.
  const changedSet = new Set(
    Object.keys(result.overrides).filter(
      (id) => !(painted.includes(id) && reusable(cached, id, result.manifest.sections[id])),
    ),
  );
  if (loadedDraft) for (const id of Object.keys(loadedDraft.sections)) changedSet.add(id);
  if (result.available && result.errors.length === 0) for (const id of painted) if (!Object.hasOwn(result.overrides, id)) changedSet.add(id);
  const changed = [...changedSet];
  if (changed.length) applyCmsToDom(runtime.store, config, root, "load", changed);
  if (Array.isArray(config.trustedPreviewOrigins) && config.trustedPreviewOrigins.length > 0) {
    stopPreview = connectPreviewReceiver(runtime);
  }
  if (config.live === true && result.available && !config.previewMode) {
    const me = await getMe();
    if (me.signedIn && me.canControl) runtime.startLive();
  }
  if (typeof globalThis !== "undefined") globalThis.__kitshnCms = runtime;
  emit("kcms:hydrated", { store: runtime.store, reason: "load", draftId: runtime.draftId });
  return runtime;
}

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
import { draftUrl, getActiveDraftId, loadDraft, resolveDraftsConfig, rewriteUploadUrls, sanitizeOrigin } from "./drafts.js";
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

/** Whether every live manifest entry is an immutable key that `built` (baked into the static HTML) also names. */
function manifestsMatchBuilt(live, built) {
  if (!isPlainObject(built) || !isPlainObject(built.sections)) return false;
  const liveIds = Object.keys(live.sections);
  const builtIds = Object.keys(built.sections);
  if (!liveIds.length || liveIds.length !== builtIds.length) return false;
  for (const id of liveIds) {
    const key = live.sections[id];
    if (!key || key === sectionKey(id) || built.sections[id] !== key) return false;
  }
  return true;
}

/** Whether `cached` holds a section under a key the live manifest no longer names, so what it painted is stale. */
function cacheStale(cached, live) {
  if (!cached || !isPlainObject(cached.overrides)) return false;
  return Object.keys(cached.overrides).some((id) => !reusable(cached, id, live.sections[id]));
}

/** A copy of the baked value of each live section, or null when `builtContent` misses one. */
function builtOverrides(live, builtContent) {
  if (!isPlainObject(builtContent)) return null;
  /** @type {Record<string, any>} */
  const overrides = {};
  for (const id of Object.keys(live.sections)) {
    const value = builtContent[id];
    if (value === null || value === undefined) return null;
    overrides[id] = cloneJson(value);
  }
  return overrides;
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
  const liveManifest = normalizeManifest(manifestEntry?.value);
  // Every published section matches the immutable keys already baked into the static HTML at build time: skip all
  // section reads. Not when this tab's session cache painted a section under another key (a publish older or newer
  // than the build): the page then no longer shows the baked content, so the full read below repaints it. Supplied
  // `builtContent` must cover every live section to stand in for the reads.
  const hasBuiltContent = config.builtContent !== undefined && config.builtContent !== null;
  const baked = hasBuiltContent ? builtOverrides(liveManifest, config.builtContent) : null;
  if (
    !opts.allSections &&
    backend &&
    manifestEntry !== null &&
    errors.length === 0 &&
    manifestsMatchBuilt(liveManifest, config.builtManifest) &&
    (!hasBuiltContent || baked !== null) &&
    !cacheStale(cached, liveManifest)
  ) {
    const overrides = baked ?? {};
    return makeResult({
      store: mergeStore(defaults, overrides),
      defaults,
      overrides,
      manifest: liveManifest,
      manifestRevision: manifestEntry.revision ?? null,
      manifestVersion: manifestEntry.version ?? 0,
      revisions: {},
      versions: {},
      storage: backend.storage,
      available: true,
      hasOverrides: Object.keys(overrides).length > 0,
      builtMatch: true,
      errors: [],
    });
  }

  let read = { manifest: liveManifest, revisions: {}, versions: {}, overrides: {}, missing: 0 };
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
    if (!change.reset) {
      const bytes = jsonBytes(change.value);
      if (bytes > MAX_SECTION_BYTES)
        throw new CmsError(`Section "${change.sectionId}" is larger than ${Math.round(MAX_SECTION_BYTES / 1024)} KiB.`, {
          code: "too_large",
          sectionId: change.sectionId,
          sizeBytes: bytes,
          maxBytes: MAX_SECTION_BYTES,
        });
    }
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
  "[data-cms-text],[data-cms-lines],[data-cms-paragraphs],[data-cms-image],[data-cms-bg],[data-cms-href],[data-cms-tel],[data-cms-mailto],[data-cms-gallery],[data-cms-show],[data-cms-list]";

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
  const rawSrc = typeof v.src === "string" ? v.src.trim() : null;
  if (rawSrc === "") {
    if (img.hasAttribute("src")) img.removeAttribute("src");
    // A deferred slideshow source would bring the deleted photo back once its slide is shown.
    if (img.hasAttribute("data-src")) img.removeAttribute("data-src");
    if (img.hasAttribute("srcset")) img.removeAttribute("srcset");
    if (img.hasAttribute("sizes")) img.removeAttribute("sizes");
    const picture = img.parentElement;
    if (picture && picture.tagName === "PICTURE")
      for (const source of [...picture.querySelectorAll("source")]) source.remove();
    if (v.alt !== undefined) {
      const alt = localize(v.alt, locale, locales);
      img.setAttribute("alt", typeof alt === "string" ? alt : "");
    }
    return true;
  }
  const src = sanitizeUrl(v.src);
  if (!src) return false;
  // A deferred slideshow source would replace the new photo once its slide is shown.
  if (img.hasAttribute("data-src")) img.removeAttribute("data-src");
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

const paragraphTemplates = new WeakMap();

function paragraphTemplate(el) {
  if (paragraphTemplates.has(el)) return paragraphTemplates.get(el);
  const first = [...el.children].find((c) => c.tagName === "P") ?? null;
  const template = first ? first.cloneNode(false) : null;
  paragraphTemplates.set(el, template);
  return template;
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

const SIMPLE_EMAIL_RE = /^[^\s\u0000-\u001F\u007F@<>()[\]\\,;:"'?&#=]+@[^\s\u0000-\u001F\u007F@<>()[\]\\,;:"'?&#=]+\.[^\s\u0000-\u001F\u007F@<>()[\]\\,;:"'?&#=]+$/;

function patchElement(el, kind, value, ctx) {
  switch (kind) {
    case "text": {
      const v = localize(value, ctx.locale, ctx.config.locales);
      if (!isText(v)) return false;
      if (el.textContent !== String(v)) el.textContent = String(v);
      return true;
    }
    case "lines": {
      const v = localize(value, ctx.locale, ctx.config.locales);
      if (!isText(v)) return false;
      const parts = String(v).split(/\r?\n/);
      const doc = el.ownerDocument;
      const nodes = [];
      parts.forEach((line, idx) => {
        if (idx > 0) nodes.push(doc.createElement("br"));
        nodes.push(line);
      });
      el.replaceChildren(...nodes);
      return true;
    }
    case "paragraphs": {
      let v = localize(value, ctx.locale, ctx.config.locales);
      if (typeof v === "string") v = v.split(/\n\s*\n/);
      if (!Array.isArray(v)) return false;
      const texts = v.filter(isText).map(String);
      const current = [...el.children].filter((c) => c.tagName === "P").map((p) => p.textContent);
      const template = paragraphTemplate(el);
      if (current.length === texts.length && current.every((t, i) => t === texts[i])) return true;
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
      const rawSrc = typeof value === "string" ? value.trim() : typeof value?.src === "string" ? value.src.trim() : "";
      const src = rawSrc === "" ? "" : sanitizeUrl(rawSrc);
      const link = el.hasAttribute("data-lightbox-item") ? el : (typeof img.closest === "function" ? img.closest("[data-lightbox-item]") : img.parentElement);
      if (link && link.hasAttribute("data-lightbox-item")) {
        if (link.tagName === "A") setAttr(link, "href", src);
        if (link.hasAttribute("data-lightbox-src")) setAttr(link, "data-lightbox-src", src);
      }
      return true;
    }
    case "bg": {
      const raw = isPlainObject(value) && Object.hasOwn(value, "src") ? value.src : localize(value, ctx.locale, ctx.config.locales);
      if (typeof raw !== "string") return false;
      if (raw.trim() === "") {
        if (el.style) el.style.backgroundImage = "";
        else el.removeAttribute("style");
        return true;
      }
      const src = sanitizeUrl(raw);
      if (!src) return false;
      const cssVal = `url("${src.replace(/["\\]/g, "\\$&")}")`;
      if (el.style) el.style.backgroundImage = cssVal;
      else el.setAttribute("style", `background-image:${cssVal}`);
      return true;
    }
    case "href": {
      const v = localize(value, ctx.locale, ctx.config.locales);
      const a = findTag(el, "A");
      if (!a || typeof v !== "string") return false;
      if (v.trim() === "") {
        setAttr(a, "href", "");
        return true;
      }
      const href = sanitizeUrl(v, { allowMailTel: true });
      if (!href) return false;
      setAttr(a, "href", href);
      return true;
    }
    case "tel": {
      const v = localize(value, ctx.locale, ctx.config.locales);
      const a = findTag(el, "A");
      if (!a || typeof v !== "string") return false;
      if (v.trim() === "") {
        setAttr(a, "href", "");
        return true;
      }
      const cleaned = v.trim().replace(/[^\d+]/g, "");
      if (!/\d/.test(cleaned)) return false;
      setAttr(a, "href", `tel:${cleaned}`);
      return true;
    }
    case "mailto": {
      const v = localize(value, ctx.locale, ctx.config.locales);
      const a = findTag(el, "A");
      if (!a || typeof v !== "string") return false;
      if (v.trim() === "") {
        setAttr(a, "href", "");
        return true;
      }
      const addr = v.trim();
      if (!SIMPLE_EMAIL_RE.test(addr)) return false;
      setAttr(a, "href", `mailto:${addr}`);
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

const KINDS = ["text", "lines", "paragraphs", "image", "bg", "href", "tel", "mailto", "gallery", "show", "list"];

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
      const { sectionId } = parseRef(ref);
      if (only && !only.includes(sectionId)) continue;
      const value = resolveRef(store, ref);
      if (value === undefined || value === null) {
        if (kind !== "show" || !store || !Object.hasOwn(store, sectionId)) continue;
      }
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

const PREVIEW_EDITABLE =
  "[data-cms-text],[data-cms-lines],[data-cms-paragraphs],[data-cms-image],[data-cms-bg],[data-cms-gallery],[data-cms-href],[data-cms-tel],[data-cms-mailto],[data-cms-list]";
const PREVIEW_KIND_ORDER = ["list", "gallery", "image", "bg", "paragraphs", "lines", "text", "href", "tel", "mailto"];
const PREVIEW_PARENT_KEY = "kcms:preview-parent";

function readStoredPreviewParent() {
  try {
    return sanitizeOrigin(sessionStore()?.getItem(PREVIEW_PARENT_KEY));
  } catch {
    return null;
  }
}

function writeStoredPreviewParent(origin) {
  const safe = sanitizeOrigin(origin);
  if (!safe) return;
  try {
    sessionStore()?.setItem(PREVIEW_PARENT_KEY, safe);
  } catch {
    // Private/sandboxed frames may block sessionStorage.
  }
}

function humanizeSegment(path) {
  const cleaned = String(path ?? "").replace(/\[[^\]]*\]/g, "");
  const last = cleaned.split(".").filter(Boolean).pop() ?? "";
  const text = last.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").trim().toLowerCase();
  return text ? text[0].toUpperCase() + text.slice(1) : "";
}

/**
 * Connects a preview iframe receiver to a trusted parent editor via `postMessage`.
 * Strictly validates BOTH `event.origin` and `event.source === window.parent`. Cross-origin `trustedPreviewOrigins`
 * are ONLY accepted when `config.previewMode === true`; live production sites accept ONLY exact `location.origin`
 * (for Studio's own live preview pane). Rewrites relative `/_kitshn/uploads/...` URLs using `baseOrigin` before
 * calling `runtime.apply(merged, "preview")`. Also supports cross-origin inline editing (`kcms:preview-inline` ->
 * `kcms:preview-pick`) without exposing credentials to the preview host. Returns an unsubscribe function.
 */
export function connectPreviewReceiver(runtime, opts = {}) {
  const config = runtime?.config ?? {};
  const isPreviewHost = config.previewMode === true;
  const rawOrigins = isPreviewHost && Array.isArray(config.trustedPreviewOrigins) ? config.trustedPreviewOrigins : [];
  const win = opts.window ?? (typeof window !== "undefined" ? window : null);
  const doc = opts.document ?? (typeof document !== "undefined" ? document : null);
  if (!win || !win.parent || win.parent === win || typeof win.addEventListener !== "function") {
    return () => {};
  }

  const trusted = new Set();
  for (const item of rawOrigins) {
    const safe = sanitizeOrigin(item);
    if (safe) trusted.add(safe);
  }
  const ownOrigin = opts.allowSameOrigin === false ? null : sanitizeOrigin(win.location?.origin);
  if (ownOrigin) trusted.add(ownOrigin);
  if (!trusted.size) return () => {};

  let schemaVersion = 1;
  try {
    schemaVersion = resolveDraftsConfig(config).schemaVersion;
  } catch {
    schemaVersion = 1;
  }

  let inlineOn = false;
  let parentOrigin = null;
  let badge = null;
  let inlineStyle = null;
  let pickedEl = null;
  const addedTabindex = [];

  const clearPicked = () => {
    if (pickedEl && pickedEl.classList) pickedEl.classList.remove("kcms-editing-target");
    pickedEl = null;
  };
  const hideBadge = () => {
    if (badge) {
      badge.hidden = true;
      if (badge.style) badge.style.display = "none";
    }
  };
  const findEditable = (node) => {
    const el = node && typeof node.closest === "function" ? node.closest(PREVIEW_EDITABLE) : null;
    if (!el || el.tagName === "OPTION" || el.tagName === "OPTGROUP") return null;
    return el;
  };

  const labelForElement = (el, ref) => {
    const { sectionId, path } = parseRef(ref);
    const sec = (config.sections ?? []).find((s) => s.id === sectionId);
    const loc = pageLocale(el, config) || "en";
    const secLbl = sec?.label ? (typeof sec.label === "string" ? sec.label : (sec.label[loc] ?? sec.label.en ?? Object.values(sec.label)[0])) : "";
    return humanizeSegment(path) || secLbl || humanizeSegment(sectionId) || sectionId;
  };

  const onOver = (e) => {
    if (!inlineOn || pickedEl || !doc?.body) return;
    const el = findEditable(e.target);
    if (!el) return hideBadge();
    const kind = PREVIEW_KIND_ORDER.find((k) => el.hasAttribute(`data-cms-${k}`));
    if (!kind) return hideBadge();
    const ref = el.getAttribute(`data-cms-${kind}`);
    if (!badge) {
      badge = doc.createElement("span");
      badge.className = "kcms-edit-badge kcms-preview-edit-badge";
      badge.setAttribute("aria-hidden", "true");
      doc.body.appendChild(badge);
    }
    badge.textContent = labelForElement(el, ref);
    if (typeof el.getBoundingClientRect === "function") {
      const rect = el.getBoundingClientRect();
      const vw = win.innerWidth || 1024;
      const rtl = (doc.documentElement.getAttribute("dir") || "").toLowerCase() === "rtl";
      badge.hidden = false;
      if (badge.style) badge.style.display = "";
      const bw = badge.offsetWidth || 120;
      const left = rtl ? rect.right - bw : rect.left;
      badge.style.top = `${Math.round(Math.max(rect.top - 4, 24))}px`;
      badge.style.left = `${Math.round(Math.min(Math.max(left, 8), Math.max(8, vw - bw - 8)))}px`;
    }
  };

  const pickElement = (el) => {
    if (!parentOrigin) return;
    const refs = PREVIEW_KIND_ORDER.filter((k) => el.hasAttribute(`data-cms-${k}`)).map((kind) => ({
      kind,
      ref: el.getAttribute(`data-cms-${kind}`),
    }));
    if (!refs.length) return;
    clearPicked();
    if (el.classList) el.classList.add("kcms-editing-target");
    pickedEl = el;
    hideBadge();
    const r = typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : null;
    const rect = r
      ? { top: r.top, left: r.left, right: r.right, bottom: r.bottom, width: r.width, height: r.height }
      : { top: 60, left: 20, right: 220, bottom: 100, width: 200, height: 40 };
    const locale = pageLocale(el, config) || "";
    try {
      win.parent.postMessage(
        {
          type: "kcms:preview-pick",
          ref: refs[0].ref,
          kind: refs[0].kind,
          refs,
          rect,
          locale,
        },
        parentOrigin,
      );
    } catch {
      // Ignore unreachable parent.
    }
  };

  const onClick = (e) => {
    if (!inlineOn) return;
    const el = findEditable(e.target);
    if (!el) return;
    e.preventDefault();
    e.stopPropagation();
    pickElement(el);
  };

  const onKey = (e) => {
    if (!inlineOn) return;
    if (
      (e.key === "Enter" || e.key === " ") &&
      e.target &&
      typeof e.target.matches === "function" &&
      e.target.matches(PREVIEW_EDITABLE) &&
      e.target.tagName !== "OPTION" &&
      e.target.tagName !== "OPTGROUP"
    ) {
      e.preventDefault();
      e.stopPropagation();
      pickElement(e.target);
    }
  };

  function setInlineMode(enabled) {
    const next = Boolean(enabled);
    if (next === inlineOn || !doc) return;
    inlineOn = next;
    if (inlineOn) {
      doc.documentElement.setAttribute("data-cms-editing", "true");
      if (!inlineStyle && doc.head && typeof doc.createElement === "function") {
        inlineStyle = doc.createElement("style");
        inlineStyle.setAttribute("data-kcms-preview-inline-style", "");
        inlineStyle.textContent =
          `html[data-cms-editing="true"] :is(${PREVIEW_EDITABLE}):not(option):not(optgroup){outline:1.5px dashed rgba(47,111,94,.6);outline-offset:3px;cursor:pointer;pointer-events:auto !important;}` +
          `html[data-cms-editing="true"] :is(${PREVIEW_EDITABLE}):not(option):not(optgroup):hover,html[data-cms-editing="true"] :is(${PREVIEW_EDITABLE}):not(option):not(optgroup):focus-visible{outline:2px solid #2f6f5e;outline-offset:3px;}` +
          `html[data-cms-editing="true"] .kcms-editing-target{outline:2.5px solid #c8794a !important;outline-offset:4px;}` +
          `.kcms-preview-edit-badge{position:fixed;z-index:2147483000;display:inline-flex;align-items:center;padding:3px 7px;border-radius:6px;background:#2f6f5e;color:#fff;font:600 11px/1.15 system-ui,sans-serif;pointer-events:none;box-shadow:0 4px 12px rgba(28,31,30,.24);transform:translateY(-100%);}` +
          `.kcms-preview-edit-badge[hidden]{display:none !important;}`;
        doc.head.appendChild(inlineStyle);
      }
      for (const el of doc.querySelectorAll(PREVIEW_EDITABLE)) {
        if (el.tagName === "OPTION" || el.tagName === "OPTGROUP" || el.hasAttribute("tabindex")) continue;
        el.setAttribute("tabindex", "0");
        addedTabindex.push(el);
      }
      if (typeof doc.addEventListener === "function") {
        doc.addEventListener("click", onClick, true);
        doc.addEventListener("keydown", onKey, true);
        doc.addEventListener("mouseover", onOver);
        doc.addEventListener("focusin", onOver);
      }
      win.addEventListener("scroll", hideBadge, { passive: true, capture: true });
    } else {
      clearPicked();
      hideBadge();
      if (badge) {
        badge.remove();
        badge = null;
      }
      if (inlineStyle) {
        inlineStyle.remove();
        inlineStyle = null;
      }
      doc.documentElement.removeAttribute("data-cms-editing");
      for (const el of addedTabindex.splice(0)) el.removeAttribute("tabindex");
      if (typeof doc.removeEventListener === "function") {
        doc.removeEventListener("click", onClick, true);
        doc.removeEventListener("keydown", onKey, true);
        doc.removeEventListener("mouseover", onOver);
        doc.removeEventListener("focusin", onOver);
      }
      win.removeEventListener("scroll", hideBadge, { capture: true });
    }
  }

  const onMessage = (event) => {
    if (!event || typeof event.origin !== "string" || !trusted.has(event.origin)) return;
    if (event.source !== win.parent) return;
    const msg = event.data;
    if (!isPlainObject(msg)) return;
    parentOrigin = event.origin;
    if (isPreviewHost && event.origin !== ownOrigin) writeStoredPreviewParent(event.origin);
    if (msg.type === "kcms:preview-apply" && isPlainObject(msg.data)) {
      const safeBase = typeof msg.baseOrigin === "string" ? sanitizeOrigin(msg.baseOrigin) : null;
      const incoming = safeBase ? rewriteUploadUrls(msg.data, safeBase) : msg.data;
      const merged = mergeStore(config.defaults ?? {}, incoming);
      runtime.previewEmbedded = true;
      runtime.apply(merged, "preview");
      emit("kcms:hydrated", { store: merged, reason: "preview", draftId: typeof msg.draftId === "string" ? msg.draftId : null });
      return;
    }
    if (msg.type === "kcms:preview-inline") {
      setInlineMode(Boolean(msg.enabled));
      return;
    }
    if (msg.type === "kcms:preview-inline-clear") {
      clearPicked();
    }
  };

  win.addEventListener("message", onMessage);

  const readyMsg = {
    type: "kcms:preview-ready",
    path: win.location?.pathname ?? "/",
    schemaVersion,
  };
  // Optional: the parent mirrors it into its own tab title. Parents that predate it ignore the extra field.
  if (typeof doc?.title === "string" && doc.title.trim()) readyMsg.title = doc.title;
  let refOrigin = null;
  if (typeof doc?.referrer === "string" && doc.referrer) {
    refOrigin = sanitizeOrigin(doc.referrer);
  }
  // Exclude ownOrigin from the referrer shortcut: after navigating to a subpage inside a PR preview iframe,
  // document.referrer becomes ownOrigin, which would otherwise drop the cross-origin parent handshake.
  let targets;
  if (refOrigin && refOrigin !== ownOrigin && trusted.has(refOrigin)) {
    if (isPreviewHost) writeStoredPreviewParent(refOrigin);
    targets = [refOrigin];
  } else {
    const storedParent = isPreviewHost ? readStoredPreviewParent() : null;
    if (storedParent && storedParent !== ownOrigin && trusted.has(storedParent)) targets = [storedParent];
    else targets = [...trusted];
  }
  for (const targetOrigin of targets) {
    try {
      win.parent.postMessage(readyMsg, targetOrigin);
    } catch {
      // Ignore unreachable parent targets.
    }
  }

  return () => {
    setInlineMode(false);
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
  // The baked HTML stands for published content: a draft or a preview host never takes the build fast path.
  const bakedApplies = activeDraftId === null && !config.previewMode;
  const loadConfig = {
    ...config,
    ...(useLiveCache ? {} : { cache: false }),
    ...(bakedApplies ? {} : { builtManifest: undefined, builtContent: undefined }),
  };
  let result;
  let loadedDraft = null;
  let draftNotFound = false;
  if (config.previewMode) {
    result = makeResult({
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
    });
  } else if (activeDraftId !== null) {
    const draftPromise = loadDraft(config, activeDraftId).catch((error) => {
      console.warn(`[kitshn-cms] could not load draft "${activeDraftId}"`, error);
      return null;
    });
    const [loadedStore, draft] = await Promise.all([loadCmsStore(loadConfig, { cached }), draftPromise]);
    result = loadedStore;
    loadedDraft = draft;
    draftNotFound = loadedDraft === null;
  } else {
    result = await loadCmsStore(loadConfig, { cached });
  }
  const initialStore = loadedDraft ? mergeStore(result.store, loadedDraft.sections) : result.store;

  /** @type {(() => void) | null} */
  let stopLive = null;
  /** @type {(() => void) | null} */
  let stopPreview = null;
  /** @type {(() => void) | null} */
  let stopDraftLinks = null;
  /** @type {any} */
  const runtime = {
    config,
    result,
    store: initialStore,
    draftId: activeDraftId,
    draft: loadedDraft,
    draftRevision: loadedDraft?.revision ?? null,
    draftNotFound,
    builtMatch: Boolean(result.builtMatch),
    previewEmbedded: false,
    editing: false,
    stale: false,
    apply(store, reason = "preview") {
      runtime.store = store;
      return applyCmsToDom(store, config, root, reason);
    },
    async refresh() {
      const canCache = config.cache !== false && runtime.draftId === null && !config.previewMode;
      // A refresh repaints every section from `runtime.store`, so it always reads the real content: the build fast
      // path would leave only the defaults there.
      const next = await loadCmsStore(
        { ...config, cache: canCache, builtManifest: undefined, builtContent: undefined },
        { cached: canCache ? readCmsCache(config.storage) : null },
      );
      // A refresh follows a known change: a failed one must not leave the older content for the next page.
      if (canCache && next.errors.length) clearCmsCache(config.storage);
      runtime.result = next;
      runtime.builtMatch = false;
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
      emit("kcms:hydrated", { store: runtime.store, reason: "live", draftId: runtime.draftId, builtMatch: false });
      return next;
    },
    stop() {
      if (stopLive) stopLive();
      stopLive = null;
      if (stopPreview) stopPreview();
      stopPreview = null;
      if (stopDraftLinks) stopDraftLinks();
      stopDraftLinks = null;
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
  // (back to defaults). A failed read keeps what the cache painted. When `result.builtMatch` is true, the page already
  // shows the live content (the baked HTML, plus cached sections under the same keys), so nothing is patched: without
  // `builtContent` the store holds only the defaults, which must never be painted over it.
  /** @type {string[]} */
  let changed = [];
  if (!result.builtMatch) {
    const changedSet = new Set(
      Object.keys(result.overrides).filter(
        (id) => !(painted.includes(id) && reusable(cached, id, result.manifest.sections[id])),
      ),
    );
    if (loadedDraft) for (const id of Object.keys(loadedDraft.sections)) changedSet.add(id);
    if (result.available && result.errors.length === 0) {
      for (const id of painted) if (!Object.hasOwn(result.overrides, id)) changedSet.add(id);
      // A section baked into the HTML and reset since the build still shows its baked content: back to defaults.
      // An authoritative site has no built-in defaults to go back to.
      const builtSections = isPlainObject(config.builtManifest) ? config.builtManifest.sections : null;
      if (!config.authoritative && isPlainObject(builtSections))
        for (const id of Object.keys(builtSections)) if (!Object.hasOwn(result.overrides, id)) changedSet.add(id);
    }
    changed = [...changedSet];
  }
  if (changed.length) applyCmsToDom(runtime.store, config, root, "load", changed);
  if (typeof window !== "undefined" && window.parent && window.parent !== window) {
    stopPreview = connectPreviewReceiver(runtime);
  }
  if (!config.previewMode && draftsCfg.enabled && root && typeof root.addEventListener === "function" && typeof location !== "undefined") {
    const onDraftLinkClick = (e) => {
      if (!runtime.draftId || runtime.previewEmbedded) return;
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      if (typeof document !== "undefined" && document.documentElement?.getAttribute?.("data-cms-editing") === "true") return;
      const a = e.target && typeof e.target.closest === "function" ? e.target.closest("a[href]") : null;
      const targetAttr = a ? String(a.getAttribute?.("target") ?? a.target ?? "").trim() : "";
      if (!a || (targetAttr && targetAttr !== "_self") || a.hasAttribute("download")) return;
      if (typeof a.closest === "function" && a.closest(".kcms-root")) return;
      const rawHref = a.getAttribute("href");
      if (!rawHref || rawHref.startsWith("#")) return;
      let target;
      try {
        target = new URL(rawHref, location.href);
      } catch {
        return;
      }
      if (target.origin !== location.origin) return;
      if (target.pathname === "/admin" || target.pathname.startsWith("/admin/") || target.pathname.startsWith("/_kitshn/")) return;
      if (target.pathname === location.pathname && target.search === location.search && target.hash) return;
      if (target.searchParams.has(draftsCfg.param)) return;
      e.preventDefault();
      const nextHref = draftUrl(runtime.draftId, target.href, draftsCfg.param);
      if (typeof location.assign === "function") location.assign(nextHref);
      else location.href = nextHref;
    };
    root.addEventListener("click", onDraftLinkClick);
    stopDraftLinks = () => root.removeEventListener("click", onDraftLinkClick);
  }
  if (config.live === true && result.available && !config.previewMode) {
    const me = await getMe();
    if (me.signedIn && me.canControl) runtime.startLive();
  }
  if (typeof globalThis !== "undefined") globalThis.__kitshnCms = runtime;
  emit("kcms:hydrated", { store: runtime.store, reason: "load", draftId: runtime.draftId, builtMatch: runtime.builtMatch });
  return runtime;
}

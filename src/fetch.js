// Build-time live content fetcher for static generators (Astro, Vite, scripts). Pure standard `fetch`: zero browser
// globals, zero Node-only imports, zero extra runtime dependencies.

import { CmsError } from "./client.js";
import {
  DEFAULT_DRAFTS_COLLECTION,
  DEFAULT_SCHEMA_VERSION,
  draftRowId,
  isValidDraftId,
  rewriteUploadUrls,
  sanitizeOrigin,
  sanitizePreviewUrl,
} from "./drafts.js";
import { DEFAULT_CMS_COLLECTION, MANIFEST_ROW_ID, mergeStore, normalizeManifest } from "./hydrate.js";
import { cloneJson, isPlainObject } from "./path.js";
import { defaultsForFields } from "./schema.js";

const COLLECTION_NAME = /^[a-z][a-z0-9_-]{0,63}$/;

/** Derives clean empty structural defaults from `SectionSchema[]` when no `src/data/*.json` exists in Git. */
export function createEmptyStore(sections = [], config) {
  /** @type {Record<string, unknown>} */
  const store = {};
  for (const section of sections ?? []) {
    if (!section || typeof section.id !== "string" || !section.id) continue;
    store[section.id] = defaultsForFields(section.fields ?? [], config);
  }
  return store;
}

function validateCollection(name, label) {
  if (typeof name !== "string" || !COLLECTION_NAME.test(name))
    throw new CmsError(`${label} "${name}" is not a kitshn collection name.`, { code: "invalid" });
  return name;
}

function extractValue(row) {
  if (!row || !isPlainObject(row)) return undefined;
  const data = row.data;
  if (data === null || data === undefined) return undefined;
  if (isPlainObject(data) && Object.hasOwn(data, "value")) return data.value;
  return data;
}

function normalizeCode(raw) {
  if (!isPlainObject(raw)) return null;
  /** @type {Record<string, unknown>} */
  const out = {};
  if (typeof raw.branch === "string" && raw.branch.trim()) out.branch = raw.branch.trim();
  if (typeof raw.pullRequest === "number" && Number.isInteger(raw.pullRequest) && raw.pullRequest > 0)
    out.pullRequest = raw.pullRequest;
  if (typeof raw.commit === "string" && raw.commit.trim()) out.commit = raw.commit.trim();
  if (typeof raw.previewUrl === "string") {
    const safe = sanitizePreviewUrl(raw.previewUrl);
    if (safe) out.previewUrl = safe;
  }
  return Object.keys(out).length ? out : null;
}

/**
 * Fetches live published CMS content (and optionally overlays a versioned draft from `cms_drafts`) directly from a
 * kitshn Active Site's `/_kitshn/data/<collection>/<id>` endpoints.
 */
export async function fetchLiveCmsContent(options) {
  if (!isPlainObject(options)) throw new CmsError("fetchLiveCmsContent options are required.", { code: "invalid" });
  const origin = sanitizeOrigin(options.siteOrigin);
  if (!origin)
    throw new CmsError(`siteOrigin "${options.siteOrigin}" must be a valid https:// (or localhost) origin.`, { code: "invalid" });

  const collection = validateCollection(options.collection ?? DEFAULT_CMS_COLLECTION, "collection");
  const draftsCollection = validateCollection(options.draftsCollection ?? DEFAULT_DRAFTS_COLLECTION, "draftsCollection");
  const draftId = options.draftId ?? null;
  if (draftId !== null && !isValidDraftId(draftId))
    throw new CmsError(`draftId "${draftId}" must match [a-z0-9][a-z0-9-]{0,39}.`, { code: "invalid" });

  const rewriteOrigin = options.rewriteUploadsOrigin ? sanitizeOrigin(options.rewriteUploadsOrigin) : null;
  if (options.rewriteUploadsOrigin && !rewriteOrigin)
    throw new CmsError(`rewriteUploadsOrigin "${options.rewriteUploadsOrigin}" is not a valid origin.`, { code: "invalid" });

  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== "function")
    throw new CmsError("No fetch implementation is available in this runtime.", { code: "unavailable" });
  const timeoutMs = typeof options.timeoutMs === "number" && options.timeoutMs > 0 ? options.timeoutMs : 15000;
  const extraHeaders = isPlainObject(options.headers) ? options.headers : {};

  async function fetchRow(col, id) {
    const url = `${origin}/_kitshn/data/${encodeURIComponent(col)}/${encodeURIComponent(id)}`;
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    try {
      const res = await fetchFn(url, {
        method: "GET",
        headers: { accept: "application/json", ...extraHeaders },
        ...(controller ? { signal: controller.signal } : {}),
      });
      if (res.status === 404) return null;
      if (!res.ok) {
        const code = res.status === 401 || res.status === 403 ? "auth" : res.status === 429 ? "rate_limited" : "http";
        throw new CmsError(`GET ${url} failed with HTTP ${res.status}.`, { code, status: res.status });
      }
      return await res.json();
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  async function readLive(manifestRow) {
    const manifest = normalizeManifest(manifestRow?.data);
    /** @type {Record<string, unknown>} */
    const overrides = {};
    let missing = 0;
    const rows = await Promise.all(
      Object.entries(manifest.sections).map(async ([secId, key]) => [secId, await fetchRow(collection, key)]),
    );
    for (const [secId, row] of rows) {
      const value = extractValue(row);
      if (value !== undefined) overrides[secId] = value;
      else missing++;
    }
    return { manifest, overrides, missing };
  }

  let manifestRow = await fetchRow(collection, MANIFEST_ROW_ID);
  let live = manifestRow ? await readLive(manifestRow) : { manifest: normalizeManifest(null), overrides: {}, missing: 0 };
  if (manifestRow && live.missing > 0) {
    const again = await fetchRow(collection, MANIFEST_ROW_ID);
    if (again && again.revision !== manifestRow.revision) {
      manifestRow = again;
      live = await readLive(again);
    }
  }

  const base = options.defaults
    ? cloneJson(options.defaults)
    : Array.isArray(options.sections)
      ? createEmptyStore(options.sections, options.locales ? { locales: options.locales } : undefined)
      : {};
  let content = mergeStore(base, live.overrides);
  let draft = null;

  if (draftId !== null) {
    const rowId = draftRowId(draftId);
    const draftRow = await fetchRow(draftsCollection, rowId);
    if (!draftRow || !isPlainObject(draftRow.data))
      throw new CmsError(`Draft "${draftId}" was not found in "${draftsCollection}".`, { code: "invalid", status: 404 });
    const data = draftRow.data;
    const inline = isPlainObject(data.sections) ? data.sections : {};
    /** @type {Record<string, string>} */
    const sectionKeys = {};
    if (isPlainObject(data.sectionKeys)) {
      for (const [secId, key] of Object.entries(data.sectionKeys)) {
        if (secId && secId !== "__proto__" && typeof key === "string" && key) sectionKeys[secId] = key;
      }
    }
    /** @type {Record<string, unknown>} */
    const draftSections = {};
    for (const [secId, val] of Object.entries(inline)) {
      if (secId && secId !== "__proto__" && val !== undefined) draftSections[secId] = cloneJson(val);
    }
    const errors = [];
    const fetchedDraftSections = await Promise.all(
      Object.entries(sectionKeys).map(async ([secId, key]) => [secId, key, await fetchRow(draftsCollection, key)]),
    );
    for (const [secId, key, secRow] of fetchedDraftSections) {
      const val = extractValue(secRow);
      if (val !== undefined) draftSections[secId] = cloneJson(val);
      else errors.push({ key, error: new CmsError(`Draft section row "${key}" was not found.`, { code: "invalid", status: 404 }) });
    }
    const updatedAt =
      typeof data.updatedAt === "string" && data.updatedAt
        ? data.updatedAt
        : typeof draftRow.updatedAt === "number"
          ? new Date(draftRow.updatedAt).toISOString()
          : "";
    const code = normalizeCode(data.code);
    draft = {
      id: draftId,
      rowId,
      title: typeof data.title === "string" && data.title.trim() ? data.title.trim() : draftId,
      baseRevision: typeof data.baseRevision === "string" && data.baseRevision ? data.baseRevision : null,
      schemaVersion: typeof data.schemaVersion === "number" && Number.isInteger(data.schemaVersion) ? data.schemaVersion : DEFAULT_SCHEMA_VERSION,
      code,
      sectionIds: Object.keys(draftSections).sort(),
      sectionKeys,
      sections: draftSections,
      record: {
        id: draftId,
        title: typeof data.title === "string" && data.title.trim() ? data.title.trim() : draftId,
        baseRevision: typeof data.baseRevision === "string" && data.baseRevision ? data.baseRevision : null,
        schemaVersion: typeof data.schemaVersion === "number" && Number.isInteger(data.schemaVersion) ? data.schemaVersion : DEFAULT_SCHEMA_VERSION,
        code,
        ...(Object.keys(inline).length ? { sections: inline } : {}),
        ...(Object.keys(sectionKeys).length ? { sectionKeys } : {}),
        updatedAt,
      },
      updatedAt,
      revision: typeof draftRow.revision === "string" ? draftRow.revision : null,
      version: typeof draftRow.version === "number" ? draftRow.version : 0,
      errors,
    };
    content = mergeStore(content, draftSections);
  }

  if (rewriteOrigin) content = rewriteUploadUrls(content, rewriteOrigin);

  const complete = live.missing === 0;
  const builtManifest =
    complete && draftId === null && Object.keys(live.manifest.sections).length > 0 ? live.manifest : null;

  return {
    content,
    manifest: live.manifest,
    builtManifest,
    complete,
    manifestRevision: typeof manifestRow?.revision === "string" ? manifestRow.revision : null,
    draft,
    fetchedAt: new Date().toISOString(),
  };
}

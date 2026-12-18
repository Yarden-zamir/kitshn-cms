// Live content: loads published overrides from kitshn KV, merges them over the site's built-in defaults and patches
// the page through declarative data-cms-* attributes.
//
// Storage: `cms-manifest` = { version, updatedAt, sections: [ids] } and one key per edited section, `cms-sec-<id>`,
// each well under kitshn's 256 KiB per-key limit. A public page reads the manifest once and fetches only the
// sections it lists, so a site without overrides costs one small request.

import { CmsError, conditionForEntry, kvDelete, kvGet, kvSet, subscribeKv } from "./client.js";
import { cloneJson, deepMerge, getByPath, isPlainObject } from "./path.js";

export const MANIFEST_KEY = "cms-manifest";
export const SECTION_KEY_PREFIX = "cms-sec-";
/** Refuse to store a section above this many bytes of JSON (kitshn allows 256 KiB per key). */
export const MAX_SECTION_BYTES = 240 * 1024;

export const sectionKey = (sectionId) => SECTION_KEY_PREFIX + sectionId;

/** A manifest with valid fields, whatever was stored. */
export function normalizeManifest(value) {
  const v = isPlainObject(value) ? value : {};
  const sections = Array.isArray(v.sections) ? [...new Set(v.sections.filter((s) => typeof s === "string" && s))] : [];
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

function makeResult(parts) {
  const result = {
    ...parts,
    getSection: (id) => result.store[id],
    getValue: (id, path) => (path ? getByPath(result.store[id], path) : result.store[id]),
  };
  return result;
}

/**
 * Reads the manifest and the sections it lists. With `allSections`, also reads the key of every configured
 * section (the editor needs each key's revision to write it), but merges only the listed ones.
 * Never throws: a missing backend or a failed read leaves the defaults in place and is reported in `errors`.
 */
export async function loadCmsStore(config = {}, opts = {}) {
  const defaults = config.defaults ?? {};
  const errors = [];
  let manifestEntry = null;
  try {
    manifestEntry = await kvGet(MANIFEST_KEY);
  } catch (error) {
    errors.push({ key: MANIFEST_KEY, error });
  }
  const available = manifestEntry !== null || errors.length > 0;
  const manifest = normalizeManifest(manifestEntry?.value);
  const listed = new Set(manifest.sections);
  const ids = new Set(manifest.sections);
  if (opts.allSections && available) {
    for (const id of Object.keys(defaults)) ids.add(id);
    for (const section of config.sections ?? []) ids.add(section.id);
  }

  const revisions = {};
  const versions = {};
  const overrides = {};
  if (manifestEntry !== null) {
    const entries = await Promise.all(
      [...ids].map(async (id) => {
        try {
          return [id, await kvGet(sectionKey(id))];
        } catch (error) {
          errors.push({ key: sectionKey(id), error });
          return [id, null];
        }
      }),
    );
    for (const [id, entry] of entries) {
      revisions[id] = entry?.revision ?? null;
      versions[id] = entry?.version ?? 0;
      if (listed.has(id) && entry && entry.version > 0 && entry.value !== null && entry.value !== undefined)
        overrides[id] = entry.value;
    }
  }

  return makeResult({
    store: mergeStore(defaults, overrides),
    defaults,
    overrides,
    manifest,
    manifestRevision: manifestEntry?.revision ?? null,
    manifestVersion: manifestEntry?.version ?? 0,
    revisions,
    versions,
    available,
    hasOverrides: Object.keys(overrides).length > 0,
    errors,
  });
}

/**
 * Publishes section changes: writes each `cms-sec-<id>` with its read revision, deletes reset sections, then
 * writes the manifest last, so public pages switch only after every section is stored. A stale revision rejects
 * with `isConflict: true`. On any failure the error carries `savedMeta`, the revisions of the writes that landed.
 */
export async function saveCmsSections(changes, meta) {
  const revisions = { ...(meta.revisions ?? {}) };
  const versions = { ...(meta.versions ?? {}) };
  const listed = new Set(normalizeManifest(meta.manifest).sections);
  const written = [];
  const progress = () => ({ ...meta, revisions: { ...revisions }, versions: { ...versions } });

  for (const change of changes) {
    const value = change.value;
    if (!change.reset && jsonBytes(value) > MAX_SECTION_BYTES)
      throw new CmsError(`Section "${change.sectionId}" is larger than ${Math.round(MAX_SECTION_BYTES / 1024)} KiB.`, {
        code: "too_large",
      });
  }

  try {
    for (const change of changes) {
      const id = change.sectionId;
      const key = sectionKey(id);
      const cond = conditionForEntry({ version: versions[id] ?? 0, revision: revisions[id] ?? null });
      if (change.reset) {
        if ((versions[id] ?? 0) > 0) await kvDelete(key, cond);
        revisions[id] = null;
        versions[id] = 0;
        listed.delete(id);
      } else {
        const entry = await kvSet(key, change.value, cond);
        revisions[id] = entry.revision;
        versions[id] = entry.version;
        listed.add(id);
      }
      written.push(id);
    }
    const manifest = {
      version: normalizeManifest(meta.manifest).version + 1,
      updatedAt: new Date().toISOString(),
      sections: [...listed].sort(),
    };
    const entry = await kvSet(
      MANIFEST_KEY,
      manifest,
      conditionForEntry({ version: meta.manifestVersion ?? 0, revision: meta.manifestRevision ?? null }),
    );
    return {
      ...meta,
      revisions,
      versions,
      manifest,
      manifestRevision: entry.revision,
      manifestVersion: entry.version,
      written,
    };
  } catch (error) {
    if (error && typeof error === "object") {
      try {
        error.savedMeta = { ...progress(), written };
      } catch {
        // A frozen error cannot carry progress.
      }
    }
    throw error;
  }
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
  if (!isPlainObject(v) || typeof v.src !== "string" || !v.src) return false;
  if (img.getAttribute("src") !== v.src) {
    img.setAttribute("src", v.src);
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
    .filter((item) => item && (typeof item === "string" || typeof item.src === "string"))
    .map((raw, index) => {
      const item = typeof raw === "string" ? { src: raw } : raw;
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
      const src = typeof value === "string" ? value : value.src;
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
      if (!a || typeof v !== "string" || !v) return false;
      setAttr(a, "href", v);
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
 * Loads published overrides once, applies them to the page and caches the runtime on `window.__kitshnCms`.
 * With `config.live`, follows `cms-manifest` so published edits show in open tabs. Never throws.
 */
export async function hydrateCms(config = {}) {
  const root = config.root ?? (typeof document === "undefined" ? null : document);
  const result = await loadCmsStore(config);
  /** @type {any} */
  const runtime = {
    config,
    result,
    store: result.store,
    editing: false,
    stale: false,
    apply(store, reason = "preview") {
      runtime.store = store;
      return applyCmsToDom(store, config, root, reason);
    },
    async refresh() {
      const next = await loadCmsStore(config);
      runtime.result = next;
      runtime.store = next.store;
      runtime.stale = false;
      applyCmsToDom(next.store, config, root, "live");
      emit("kcms:hydrated", { store: next.store, reason: "live" });
      return next;
    },
    stop() {},
  };
  // The HTML already shows the defaults: patch only the sections with published overrides.
  if (result.hasOverrides) applyCmsToDom(result.store, config, root, "load", Object.keys(result.overrides));
  if (config.live) {
    runtime.stop = subscribeKv(MANIFEST_KEY, (entry) => {
      const cur = runtime.result;
      if (entry.version === cur.manifestVersion && entry.revision === cur.manifestRevision) return;
      if (runtime.editing) {
        runtime.stale = true;
        emit("kcms:remote-change", { entry });
        return;
      }
      runtime.refresh().catch((error) => console.warn("[kitshn-cms] live refresh failed", error));
    });
  }
  if (typeof globalThis !== "undefined") globalThis.__kitshnCms = runtime;
  emit("kcms:hydrated", { store: result.store, reason: "load" });
  return runtime;
}

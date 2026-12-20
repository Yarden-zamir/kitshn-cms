import type { KvEntry, Revision } from "./client.js";
import type { CmsDraftLoaded, DraftsConfig } from "./drafts.js";
import type { CollectionSchema, Label, Locale, SectionSchema } from "./schema.js";

/** Section id → section data. */
export type CmsStore = Record<string, any>;

export interface CmsManifest {
  readonly version: number;
  readonly updatedAt: string | null;
  /**
   * Section id → the immutable key (KV) or row id (collection) of its published entry. A stored legacy manifest
   * with `sections: [ids]` reads as `{ id: "cms-sec-<id>" }`.
   */
  readonly sections: Readonly<Record<string, string>>;
}

/**
 * Where published content lives.
 * - `{ kind: "kv" }` (default): shared KV keys. kitshn lets any Member with `use` write KV.
 * - `{ kind: "collection", collection: "cms" }`: rows of a collection whose rules keep create, update and delete
 *   at `control`, so kitshn refuses a publish from anyone else.
 */
export type CmsStorage = { readonly kind: "kv" } | { readonly kind: "collection"; readonly collection: string };

export interface HydrateContext {
  readonly store: CmsStore;
  readonly config: CmsConfig;
  readonly root: ParentNode;
  /** The `sectionId:path` of the element being patched. */
  readonly ref: string;
  /** The two-letter language of the element (closest `[lang]`), or `config.locale`. */
  readonly locale: string;
  readonly reason: HydrateReason;
}

/**
 * Why the page is being patched: overrides this tab cached on an earlier page (painted before any request), the
 * first load, a live update from another tab, or an editor preview.
 */
export type HydrateReason = "cache" | "load" | "live" | "preview";

export interface OnHydrateContext {
  readonly config: CmsConfig;
  readonly root: ParentNode;
  readonly reason: HydrateReason;
  readonly locale: string;
}

export interface CmsConfig {
  /** Built-in content per section id, usually imported from the site's data files. */
  readonly defaults?: CmsStore;
  /** Editable sections (the editor). */
  readonly sections?: ReadonlyArray<SectionSchema>;
  /** Owner inbox collections (the editor). */
  readonly collections?: ReadonlyArray<CollectionSchema>;
  /** The editor UI language. Default: `<html lang>`, else "en". */
  readonly locale?: Locale;
  /** The editor UI direction. Default: "rtl" for Hebrew, else "ltr". */
  readonly dir?: "ltr" | "rtl";
  /** The content locales of bilingual fields. Default ["en", "he"]. */
  readonly locales?: ReadonlyArray<Locale>;
  /** Where published content lives. Default `{ kind: "kv" }`. */
  readonly storage?: CmsStorage | { readonly kind: "collection"; readonly collection?: string };
  /**
   * Follow published edits over `/_kitshn/live` (needs `live: true` on the site). Default false. Only a caller
   * with `control` subscribes; other visitors open no socket unless the page calls `runtime.startLive()`.
   */
  readonly live?: boolean;
  /**
   * Keep published overrides in sessionStorage, paint them on the next page before any request, then revalidate
   * (only sections with a new entry key are fetched). Holds only published content. Default true.
   */
  readonly cache?: boolean;
  /**
   * The live manifest whose published content is baked into the static HTML (the `manifest` from
   * `fetchLiveCmsContent` without `draftId`). When the live manifest names exactly these immutable keys,
   * `hydrateCms` reads only the manifest, patches nothing and sets `runtime.builtMatch`. It still reads the sections
   * when this tab's session cache painted another publish, and it ignores this with `allSections`, an active
   * `?draft=` or `previewMode`, and in `runtime.refresh()`. Honored with `cache: false`.
   *
   * Never pass the manifest of a build that baked a draft (a PR preview built with `draftId`): the HTML then
   * differs from the live content this manifest names.
   */
  readonly builtManifest?: CmsManifest | { readonly sections: Readonly<Record<string, string>> } | null;
  /**
   * The published content baked into the static HTML with `builtManifest` (the `content` from
   * `fetchLiveCmsContent`). On a build match it becomes the result's `overrides` and `runtime.store`, so code that
   * reads the store sees the live content without a section read. Without it, a build match leaves only `defaults`
   * in `runtime.store` (the page itself keeps the baked content): read the page, or supply this, when code needs
   * the values. A value that misses a live section disables the build match.
   */
  readonly builtContent?: CmsStore | null;
  /** The element to patch. Default `document`. */
  readonly root?: ParentNode;
  /** Re-render components that data attributes cannot express (slideshows, product grids, FAQ lists). */
  readonly onHydrate?: (store: CmsStore, ctx: OnHydrateContext) => void;
  /** Renders a `[data-cms-gallery]` element. Return `false` to fall back to the built-in renderer. */
  readonly renderGallery?: (el: Element, items: any[], ctx: HydrateContext) => void | boolean;
  /** Named renderers for `[data-cms-list][data-cms-renderer="<name>"]`. */
  readonly renderers?: Readonly<Record<string, (el: Element, value: any, ctx: HydrateContext) => void>>;
  /** The site name shown in the editor. */
  readonly siteName?: string;
  /** The Studio route for a full-page editor, such as "/admin/". */
  readonly adminPath?: string;
  /** Options for photo uploads. */
  readonly images?: { readonly maxDim?: number; readonly quality?: number };
  /** Versioned public drafts & agent submissions configuration. Pass `false` to disable. */
  readonly drafts?: DraftsConfig | false;
  /** When true, SiteDO `cms` is the sole source of truth, not an overlay over Git defaults; disables destructive "Reset section to default". */
  readonly authoritative?: boolean;
  /** Explicit `https://...` or local `http://127.0.0.1:...` / `http://localhost:...` origins allowed to drive this page as a preview iframe via `postMessage`. Never `"*"`. */
  readonly trustedPreviewOrigins?: ReadonlyArray<string>;
  /** When true on an isolated PR preview host, skips editing the preview card's empty SiteDO and shows a non-intrusive standalone banner linking to `productionAdminUrl`. */
  readonly previewMode?: boolean;
  /** Optional list of site pages offered in the Studio Live Preview page selector. */
  readonly previewPages?: ReadonlyArray<string | { readonly path: string; readonly label?: Label }>;
  /** Production Content Studio URL shown in the standalone banner when `previewMode` is true. */
  readonly productionAdminUrl?: string;
  readonly [extra: string]: unknown;
}

export interface CmsLoadResult {
  /** Defaults merged with every published override. */
  readonly store: CmsStore;
  readonly defaults: CmsStore;
  /** The stored value of each published section. */
  readonly overrides: CmsStore;
  readonly manifest: CmsManifest;
  readonly manifestRevision: Revision | null;
  /** Storage version of the manifest; 0 when it does not exist. */
  readonly manifestVersion: number;
  /** Revision of each read section entry; null when unpublished. */
  readonly revisions: Readonly<Record<string, Revision | null>>;
  /** Storage version of each read section entry; 0 when unpublished. */
  readonly versions: Readonly<Record<string, number>>;
  readonly storage: CmsStorage;
  /** False when no kitshn backend answered (static preview). */
  readonly available: boolean;
  readonly hasOverrides: boolean;
  /**
   * True when the live manifest matched `config.builtManifest` and all section reads were skipped. `store` and
   * `overrides` then hold `config.builtContent` when supplied, otherwise only the defaults.
   */
  readonly builtMatch?: boolean;
  readonly errors: ReadonlyArray<{ readonly key: string; readonly error: unknown }>;
  getSection<T = any>(sectionId: string): T | undefined;
  getValue<T = any>(sectionId: string, path?: string): T | undefined;
}

/** Revisions needed to publish. A `CmsLoadResult` is one. */
export interface CmsSaveMeta {
  readonly manifest: CmsManifest | unknown;
  readonly manifestRevision: Revision | null;
  readonly manifestVersion: number;
  readonly revisions: Readonly<Record<string, Revision | null>>;
  readonly versions: Readonly<Record<string, number>>;
  /** Default `{ kind: "kv" }`. */
  readonly storage?: CmsStorage;
}

export interface CmsSavedMeta extends CmsSaveMeta {
  readonly manifest: CmsManifest;
  readonly storage: CmsStorage;
  /** Section ids written or reset by this save. */
  readonly written: string[];
  /** Keys the previous manifest named and this one does not, now deleted. */
  readonly retired: string[];
  /** Keys that could not be deleted; they are unreferenced and safe to remove later. */
  readonly cleanupFailed: string[];
}

/** Fields `saveCmsSections` adds to its error. */
export interface CmsSaveError extends Error {
  /** The meta to keep: the published manifest is unchanged. */
  readonly savedMeta?: CmsSaveMeta & { readonly written: string[] };
  /** New entries kept because a lost reply may have published the manifest that names them. */
  readonly orphaned?: string[];
  readonly isConflict?: boolean;
}

export type SectionChange =
  | { readonly sectionId: string; readonly value: unknown; readonly reset?: false }
  | { readonly sectionId: string; readonly reset: true; readonly value?: undefined };

export interface HydrateRuntime {
  readonly config: CmsConfig;
  result: CmsLoadResult;
  store: CmsStore;
  /** Active draft id from `?draft=<id>`, or null when viewing the live site. */
  draftId: string | null;
  /** Loaded draft data when `?draft=<id>` is active and found, else null. */
  draft: CmsDraftLoaded | null;
  /** Revision of the active draft metadata row, or null. */
  draftRevision: Revision | null;
  /** True when `?draft=<id>` was requested in the URL but no matching draft existed. */
  draftNotFound: boolean;
  /**
   * True when the first load matched `config.builtManifest`: the page kept its baked HTML and `store` holds
   * `config.builtContent` when supplied, otherwise only the defaults. `refresh()` sets it to false.
   */
  builtMatch: boolean;
  /** True once a trusted parent editor has driven this page over `postMessage`. */
  previewEmbedded: boolean;
  /** True while the editor holds a draft; live updates then only set `stale`. */
  editing: boolean;
  stale: boolean;
  /** Patches the page from another store (editor preview). */
  apply(store: CmsStore, reason?: HydrateReason): number;
  /** Reloads published content (and active draft, if any) and patches the page. Never takes the build fast path. */
  refresh(): Promise<CmsLoadResult>;
  /** Stops following live updates and disconnects any preview receiver. */
  stop(): void;
  /** Follows published edits for this visitor, whoever they are (idempotent). See `CmsConfig.live`. */
  startLive(): void;
}

declare global {
  // eslint-disable-next-line no-var
  var __kitshnCms: HydrateRuntime | undefined;
}

export declare const MANIFEST_KEY: "cms-manifest";
export declare const SECTION_KEY_PREFIX: "cms-sec-";
export declare const MANIFEST_ROW_ID: "manifest";
export declare const DEFAULT_CMS_COLLECTION: "cms";
export declare const MAX_SECTION_BYTES: number;
/** The legacy mutable KV key of a section, `cms-sec-<id>`. */
export declare function sectionKey(sectionId: string): string;
/** A fresh immutable key (KV) or row id (collection) for one published version of a section. */
export declare function newSectionKey(sectionId: string, storage?: CmsConfig["storage"]): string;
/** Throws a `CmsError` with code "invalid" for an unknown storage. */
export declare function resolveStorage(storage: CmsConfig["storage"] | null | undefined): CmsStorage;
export declare function normalizeManifest(value: unknown): CmsManifest;
/**
 * A URL safe for `href` or `src`, or null: `/path` (not `//`), `./`, `../`, `#`, `https:`, `http:`, and with
 * `allowMailTel` also `mailto:` and `tel:`. Everything else (`javascript:`, `data:`, `blob:`, control characters)
 * is refused.
 */
export declare function sanitizeUrl(raw: unknown, opts?: { allowMailTel?: boolean }): string | null;
export declare function jsonBytes(value: unknown): number;
export declare function mergeStore(defaults: CmsStore | undefined, overrides: CmsStore | undefined): CmsStore;
/** Published overrides this tab cached, as `readCmsCache` returns them. */
export interface CmsCacheEntry {
  readonly manifest: CmsManifest;
  readonly manifestRevision: Revision | null;
  readonly manifestVersion: number;
  /** Section id → published value of the entry `manifest.sections` names. Never empty. */
  readonly overrides: CmsStore;
  /** `Date.now()` of the write. */
  readonly savedAt: number | null;
}

/** The sessionStorage key prefix of the published-content cache. */
export declare const CACHE_KEY_PREFIX: "kcms:cache:v1:";
/** `kcms:cache:v1:kv` or `kcms:cache:v1:col:<collection>`. Throws a `CmsError` for an unknown storage. */
export declare function cmsCacheKey(storage?: CmsConfig["storage"] | null): string;
/** The cached published overrides of a backend (default KV), or null. Never throws. */
export declare function readCmsCache(storage?: CmsConfig["storage"] | null): CmsCacheEntry | null;
/** Forgets the cached published overrides of a backend (default KV). Never throws. */
export declare function clearCmsCache(storage?: CmsConfig["storage"] | null): void;
/**
 * `cached` reuses the cached value of every section whose immutable key is unchanged; the manifest is always read.
 * Unless `config.cache` is false, a load without errors updates the session cache.
 */
export declare function loadCmsStore(
  config?: CmsConfig,
  opts?: { allSections?: boolean; cached?: CmsCacheEntry | null },
): Promise<CmsLoadResult>;
/**
 * Writes new immutable section entries, swaps the manifest with one conditional write, then deletes the entries it
 * replaced. Rejects with a `CmsSaveError`; a stale manifest rejects with `isConflict: true`. Unless `opts.cache` is
 * false, a publish updates the session cache (or removes it when the cache lacks an unchanged section).
 */
export declare function saveCmsSections<M extends CmsSaveMeta>(
  changes: ReadonlyArray<SectionChange>,
  meta: M,
  opts?: { readonly storage?: CmsConfig["storage"]; readonly cache?: boolean },
): Promise<Omit<M, keyof CmsSavedMeta> & CmsSavedMeta>;
export declare function parseRef(ref: string | null | undefined): { sectionId: string; path: string };
export declare function resolveRef(store: CmsStore, ref: string): unknown;
export declare function localize(value: unknown, locale: string, locales?: ReadonlyArray<string>): unknown;
/** `only` limits patching to these section ids (first load patches only published overrides). */
export declare function applyCmsToDom(
  store: CmsStore,
  config?: CmsConfig,
  root?: ParentNode | null,
  reason?: HydrateReason,
  only?: ReadonlyArray<string> | null,
): number;
export declare function connectPreviewReceiver(
  runtime: Pick<HydrateRuntime, "config" | "apply" | "store"> & { previewEmbedded?: boolean },
  opts?: { readonly window?: Window; readonly document?: Document; readonly allowSameOrigin?: boolean },
): () => void;
/**
 * Loads published content (plus an active `?draft=`), patches the page and dispatches `kcms:hydrated` on `document`
 * with `{ store, reason, draftId, builtMatch }` (`builtMatch` true when the page kept its baked HTML).
 */
export declare function hydrateCms(config?: CmsConfig): Promise<HydrateRuntime>;

export type { KvEntry };

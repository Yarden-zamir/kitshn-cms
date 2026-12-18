import type { KvEntry, Revision } from "./client.js";
import type { CollectionSchema, Locale, SectionSchema } from "./schema.js";

/** Section id → section data. */
export type CmsStore = Record<string, any>;

export interface CmsManifest {
  readonly version: number;
  readonly updatedAt: string | null;
  readonly sections: string[];
}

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

/** Why the page is being patched: first load, a live update from another tab, or an editor preview. */
export type HydrateReason = "load" | "live" | "preview";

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
  /** Follow `cms-manifest` over `/_kitshn/live` (needs `live: true` on the site). Default false. */
  readonly live?: boolean;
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
  /** KV version of `cms-manifest`; 0 when it does not exist. */
  readonly manifestVersion: number;
  /** Revision of each read `cms-sec-<id>` key; null when missing. */
  readonly revisions: Readonly<Record<string, Revision | null>>;
  readonly versions: Readonly<Record<string, number>>;
  /** False when no kitshn backend answered (static preview). */
  readonly available: boolean;
  readonly hasOverrides: boolean;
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
}

export interface CmsSavedMeta extends CmsSaveMeta {
  readonly manifest: CmsManifest;
  /** Section ids written or reset by this save. */
  readonly written: string[];
}

export type SectionChange =
  | { readonly sectionId: string; readonly value: unknown; readonly reset?: false }
  | { readonly sectionId: string; readonly reset: true; readonly value?: undefined };

export interface HydrateRuntime {
  readonly config: CmsConfig;
  result: CmsLoadResult;
  store: CmsStore;
  /** True while the editor holds a draft; live updates then only set `stale`. */
  editing: boolean;
  stale: boolean;
  /** Patches the page from another store (editor preview). */
  apply(store: CmsStore, reason?: HydrateReason): number;
  /** Reloads published content and patches the page. */
  refresh(): Promise<CmsLoadResult>;
  /** Stops following live updates. */
  stop(): void;
}

declare global {
  // eslint-disable-next-line no-var
  var __kitshnCms: HydrateRuntime | undefined;
}

export declare const MANIFEST_KEY: "cms-manifest";
export declare const SECTION_KEY_PREFIX: "cms-sec-";
export declare const MAX_SECTION_BYTES: number;
export declare function sectionKey(sectionId: string): string;
export declare function normalizeManifest(value: unknown): CmsManifest;
export declare function jsonBytes(value: unknown): number;
export declare function mergeStore(defaults: CmsStore | undefined, overrides: CmsStore | undefined): CmsStore;
export declare function loadCmsStore(config?: CmsConfig, opts?: { allSections?: boolean }): Promise<CmsLoadResult>;
/** Resolves to `meta` with the new revisions. A failure carries `savedMeta` (the writes that landed) on the error. */
export declare function saveCmsSections<M extends CmsSaveMeta>(
  changes: ReadonlyArray<SectionChange>,
  meta: M,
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
export declare function hydrateCms(config?: CmsConfig): Promise<HydrateRuntime>;

export type { KvEntry };

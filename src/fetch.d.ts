import type { Revision } from "./client.js";
import type { CmsDraftLoaded } from "./drafts.js";
import type { CmsConfig, CmsManifest, CmsStore } from "./hydrate.js";
import type { Locale, SectionSchema } from "./schema.js";

export interface FetchLiveCmsOptions {
  /** Origin of the live kitshn Active Site (e.g. `"https://site.example.com"` or `"http://127.0.0.1:4173"`). */
  readonly siteOrigin: string;
  /** Published CMS collection name. Default `"cms"`. */
  readonly collection?: string;
  /** Optional draft slug to overlay from `draftsCollection`. */
  readonly draftId?: string | null;
  /** Drafts collection name. Default `"cms_drafts"`. */
  readonly draftsCollection?: string;
  /** If set, rewrites relative `/_kitshn/uploads/<id>` strings to `<rewriteUploadsOrigin>/_kitshn/uploads/<id>`. */
  readonly rewriteUploadsOrigin?: string | null;
  /** Optional baseline defaults merged under live content. */
  readonly defaults?: CmsStore;
  /** Optional section schemas used to derive empty structural defaults when `defaults` is omitted. */
  readonly sections?: ReadonlyArray<SectionSchema>;
  /** Optional content locales passed to `createEmptyStore` when deriving defaults from `sections`. */
  readonly locales?: ReadonlyArray<Locale>;
  /** Extra request headers (for example auth headers on private sites). */
  readonly headers?: Readonly<Record<string, string>>;
  /** Custom fetch implementation (for tests or custom runtimes). */
  readonly fetchImpl?: typeof fetch;
  /** Per-request timeout in milliseconds. Default `15000`. */
  readonly timeoutMs?: number;
}

export interface FetchLiveCmsResult {
  readonly content: CmsStore;
  readonly manifest: CmsManifest;
  /** Safe to embed as `config.builtManifest`: non-null only when every section loaded cleanly and no draft was overlaid. */
  readonly builtManifest: CmsManifest | null;
  /** True when every section named by `manifest` was present during the fetch. */
  readonly complete: boolean;
  readonly manifestRevision: Revision | null;
  readonly draft: CmsDraftLoaded | null;
  readonly fetchedAt: string;
}

/** Derives clean empty structural defaults from `SectionSchema[]` when no `src/data/*.json` exists in Git. */
export declare function createEmptyStore(sections?: ReadonlyArray<SectionSchema>, config?: Pick<CmsConfig, "locales">): CmsStore;

/** Fetches live published CMS content (and optional draft overlay) directly from `/_kitshn/data/<collection>/...`. */
export declare function fetchLiveCmsContent(options: FetchLiveCmsOptions): Promise<FetchLiveCmsResult>;

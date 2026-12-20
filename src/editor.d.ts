import type { Me, UploadedImage } from "./client.js";
import type { CmsDraftCodeLink, CmsDraftLoaded, CmsDraftSaved, CmsDraftSummary, CmsSubmission, PublishDraftResult } from "./drafts.js";
import type { FieldContext } from "./fields.js";
import type { CmsConfig, CmsLoadResult } from "./hydrate.js";
import type { GalleryField, ImageField } from "./schema.js";
import type { EditorAction, EditorState, EditorStore } from "./state.js";

export interface EditorConfig extends CmsConfig {
  /** Show the footer login button even when no kitshn backend answers (static previews). Default false. */
  readonly alwaysShowLogin?: boolean;
  /**
   * Where the full-page Studio's site link points, and where signing out of it returns. Default "/". Sign-out only
   * follows a same-origin URL, else it returns to "/".
   */
  readonly siteUrl?: string;
  /** Country calling code for local phone numbers in WhatsApp replies. Default "972". */
  readonly phoneCountryCode?: string;
  /** Overrides for editor strings, per locale. */
  readonly strings?: Partial<Record<"en" | "he" | "ar" | (string & {}), Record<string, unknown>>>;
}

export interface SessionStatus {
  loading: boolean;
  loaded: boolean;
  saving: boolean;
  /** Distinguishes draft saves from live publishes while `saving` is true. */
  savingKind: "live" | "draft" | null;
  /** A publish hit a stale revision; reload before publishing again. */
  conflict: boolean;
  error: string | null;
  /** Someone published while this tab holds a draft. */
  remoteChanged: boolean;
  lastSavedAt: number | null;
}

export type SessionEvent = EditorAction | { readonly type: "status" };

export interface CmsSession {
  readonly config: EditorConfig;
  readonly t: (key: string, vars?: Readonly<Record<string, string | number>>) => string;
  readonly status: SessionStatus;
  readonly meta: CmsLoadResult | null;
  readonly store: EditorStore | null;
  readonly state: EditorState | null;
  /** Active draft slug being edited, or null when editing the live site. */
  readonly draftId: string | null;
  /** Loaded active draft metadata and sections, or null. */
  readonly draft: CmsDraftLoaded | null;
  /** True when `draftId` was requested but no matching draft row existed. */
  readonly draftNotFound: boolean;
  /** Cached list of drafts in `cms_drafts`. */
  readonly drafts: ReadonlyArray<CmsDraftSummary>;
  /** Last error from `listDrafts`, or null when healthy. */
  readonly draftsError: string | null;
  /** Cached list of pending agent submissions in `cms_submissions`. */
  readonly submissions: ReadonlyArray<CmsSubmission>;
  /** Loads published content (and active draft, if any) with every section's revision (once). */
  ensureLoaded(): Promise<void>;
  /** Loads the latest published content (and active draft, if any) and drops unsaved edits. */
  reload(): Promise<void>;
  /** Refreshes the drafts and agent submissions lists. */
  refreshDrafts(): Promise<void>;
  /** Switches active editing context (`null` for live site, or a draft slug) and reloads. */
  switchDraft(draftId: string | null): Promise<void>;
  /** Updates active draft metadata in memory without discarding unsaved edits. */
  syncDraftMeta(updated: CmsDraftSummary): void;
  subscribe(fn: (event: SessionEvent) => void): () => void;
  set(sectionId: string, path: string, value: unknown, opts?: { coalesce?: string }): void;
  dispatch(action: EditorAction): EditorState | null;
  endTyping(): void;
  undo(): void;
  redo(): void;
  discard(): void;
  hasOverride(sectionId: string): boolean;
  resetSection(sectionId: string): void;
  uploadImage(file: File, field?: ImageField | GalleryField): Promise<UploadedImage>;
  /** Publishes directly to live `cms`. Resolves false on failure; `status` says why. */
  save(): Promise<boolean>;
  /** Saves current edits (or forks the active draft) into a brand new draft row in `cms_drafts`. */
  saveAsNewDraft(opts: {
    readonly id: string;
    readonly title: string;
    readonly code?: CmsDraftCodeLink | null;
    readonly includeCurrentEdits?: boolean;
  }): Promise<{ readonly ok: true; readonly draft: CmsDraftSaved } | { readonly ok: false; readonly error: string; readonly isConflict?: boolean }>;
  /** Updates the active draft in `cms_drafts` with `ifRevision` check (live site untouched). */
  updateCurrentDraft(opts?: {
    readonly title?: string;
    readonly code?: CmsDraftCodeLink | null;
  }): Promise<{ readonly ok: true; readonly draft: CmsDraftSaved } | { readonly ok: false; readonly error: string; readonly isConflict?: boolean }>;
  /** Saves unsaved edits to the active draft and promotes it atomically to live `cms`. */
  publishCurrentDraft(opts?: {
    readonly force?: boolean;
    readonly keepDraft?: boolean;
  }): Promise<PublishDraftResult | { readonly ok: false; readonly reason: "draft_save_failed"; readonly error: string }>;
  fieldContext(sectionId: string, ui: Map<string, any>, host: Element): FieldContext;
  /** Removes document event listeners and cancels pending preview frames. */
  destroy(): void;
}

export interface StudioOpenOptions {
  /** Open one field: the target of a clicked image or gallery. */
  readonly focus?: { readonly sectionId: string; readonly path: string };
  readonly section?: string;
  readonly collection?: string;
  readonly drafts?: boolean;
  readonly settings?: boolean;
}

export interface CmsEditorController {
  readonly me: Me;
  /** True for callers with `control`. */
  readonly canEdit: boolean;
  readonly session: CmsSession | null;
  openStudio(opts?: StudioOpenOptions): void | Promise<void>;
  toggleEditMode?(on?: boolean): void | Promise<void>;
  destroy(): void;
}

export declare function createCmsSession(config?: EditorConfig): CmsSession;
export declare function initCmsEditor(config?: EditorConfig): Promise<CmsEditorController>;
export declare function mountCmsStudio(container: HTMLElement, config?: EditorConfig): Promise<CmsEditorController>;

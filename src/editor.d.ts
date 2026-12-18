import type { Me, UploadedImage } from "./client.js";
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
  readonly strings?: Partial<Record<"en" | "he", Record<string, unknown>>>;
}

export interface SessionStatus {
  loading: boolean;
  loaded: boolean;
  saving: boolean;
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
  /** Loads published content with every section's revision (once). */
  ensureLoaded(): Promise<void>;
  /** Loads the latest published content and drops the draft. */
  reload(): Promise<void>;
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
  /** Publishes the draft. Resolves false on failure; `status` says why. */
  save(): Promise<boolean>;
  fieldContext(sectionId: string, ui: Map<string, any>, host: Element): FieldContext;
}

export interface StudioOpenOptions {
  /** Open one field: the target of a clicked image or gallery. */
  readonly focus?: { readonly sectionId: string; readonly path: string };
  readonly section?: string;
  readonly collection?: string;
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

import type { CollectionRow, Revision } from "./client.js";
import type { CmsConfig, CmsLoadResult, CmsSavedMeta, CmsStore } from "./hydrate.js";

export interface DraftsConfig {
  /** Collection holding drafts and their section rows. Default `"cms_drafts"`. */
  readonly collection?: string;
  /** Collection holding agent-submitted draft patches. Default `"cms_submissions"`. */
  readonly submissionsCollection?: string;
  /** URL query parameter activating a draft preview. Default `"draft"`. */
  readonly param?: string;
  /** Schema version written to new drafts and reported in preview handshakes. Default `1`. */
  readonly schemaVersion?: number;
}

export interface ResolvedDraftsConfig {
  readonly enabled: boolean;
  readonly collection: string;
  readonly submissionsCollection: string;
  readonly param: string;
  readonly schemaVersion: number;
}

export interface CmsDraftCodeLink {
  readonly branch?: string;
  readonly pullRequest?: number;
  /** Strictly validated `https://` or local `http://127.0.0.1` / `http://localhost` URL. */
  readonly previewUrl?: string;
  readonly commit?: string;
}

export interface CmsDraftRecord {
  readonly id: string;
  readonly title: string;
  /** Live `cms` manifest revision when this draft was created or synced. */
  readonly baseRevision: string | null;
  readonly schemaVersion: number;
  readonly code?: CmsDraftCodeLink | null;
  /** Inline small sections (used by agents calling `site.rows_mutate` in 1 call). */
  readonly sections?: Record<string, unknown>;
  /** Large or browser-written sections stored as immutable `dsec-*` rows in `cms_drafts`. */
  readonly sectionKeys?: Record<string, string>;
  readonly updatedAt: string;
}

export interface CmsDraftSummary {
  readonly id: string;
  readonly rowId: string;
  readonly title: string;
  readonly baseRevision: string | null;
  readonly schemaVersion: number;
  readonly code: CmsDraftCodeLink | null;
  readonly sectionIds: string[];
  readonly sectionKeys: Readonly<Record<string, string>>;
  readonly updatedAt: string;
  readonly revision: Revision | null;
  readonly version: number;
}

export interface CmsDraftLoaded extends CmsDraftSummary {
  /** Resolved section overrides (inline `sections` merged with `sectionKeys` rows; `sectionKeys` wins). */
  readonly sections: CmsStore;
  readonly record: CmsDraftRecord;
  readonly errors: ReadonlyArray<{ readonly key: string; readonly error: unknown }>;
}

export interface SaveDraftInput {
  readonly id: string;
  readonly title?: string;
  readonly baseRevision?: string | null;
  readonly schemaVersion?: number;
  readonly code?: CmsDraftCodeLink | null;
  readonly sections?: Readonly<Record<string, unknown>>;
  readonly removeSections?: ReadonlyArray<string>;
  readonly expectedRevision?: Revision | null;
  readonly expectedVersion?: number;
  readonly existingSectionKeys?: Readonly<Record<string, string>>;
  readonly createOnly?: boolean;
}

export interface CmsDraftSaved extends CmsDraftSummary {
  readonly created: boolean;
  readonly retired: string[];
  readonly cleanupFailed: string[];
  readonly row: CollectionRow<CmsDraftRecord & Record<string, unknown>>;
}

export interface DeleteDraftResult {
  readonly ok: true;
  readonly id: string;
  readonly retired: string[];
  readonly cleanupFailed: string[];
}

export type PublishDraftResult =
  | {
      readonly ok: true;
      readonly saved: CmsSavedMeta | (CmsLoadResult & { readonly written: string[]; readonly retired: string[]; readonly cleanupFailed: string[] });
      readonly promotedSections: string[];
      readonly draftDeleted: boolean;
    }
  | {
      readonly ok: false;
      readonly reason: "base_changed";
      readonly baseRevision: string | null;
      readonly currentRevision: string;
    }
  | {
      readonly ok: false;
      readonly reason: "not_found";
    };

export interface CmsSubmissionData {
  readonly submissionId?: string;
  readonly draftId: string;
  readonly title?: string;
  readonly baseRevision?: string | null;
  readonly schemaVersion?: number;
  readonly note?: string;
  readonly sections: Record<string, unknown>;
}

export interface CmsSubmission {
  readonly rowId: string;
  readonly submissionId: string;
  readonly draftId: string;
  readonly rawDraftId?: string;
  readonly title: string;
  readonly baseRevision: string | null;
  readonly schemaVersion: number;
  readonly note: string;
  readonly sections: Record<string, unknown>;
  readonly sectionIds: string[];
  readonly malformed?: boolean;
  readonly malformedReason?: "invalid_sections" | "invalid_draft_id" | "empty_sections" | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly revision: Revision | null;
  readonly version: number;
}

export interface ApplySubmissionResult {
  readonly ok: true;
  readonly draftId: string;
  readonly appliedSections: string[];
  readonly draft: CmsDraftSaved;
  readonly deleteFailed?: boolean;
  readonly deleteError?: string;
}

export declare const DEFAULT_DRAFTS_COLLECTION: "cms_drafts";
export declare const DEFAULT_SUBMISSIONS_COLLECTION: "cms_submissions";
export declare const DEFAULT_DRAFT_PARAM: "draft";
export declare const DEFAULT_SCHEMA_VERSION: 1;
export declare const DRAFT_ROW_PREFIX: "draft-";
export declare const DRAFT_SECTION_PREFIX: "dsec-";

export declare function resolveDraftsConfig(config?: CmsConfig): ResolvedDraftsConfig;
export declare function slugifyDraftId(input: string): string;
export declare function isValidDraftId(id: unknown): id is string;
export declare function draftRowId(draftId: string): string;
export declare function newDraftSectionKey(draftId: string, sectionId: string): string;
export declare function sanitizePreviewUrl(raw: unknown): string | null;
export declare function sanitizeOrigin(raw: unknown): string | null;
export declare function getActiveDraftId(search?: string, param?: string): string | null;
export declare function draftUrl(draftId: string | null | undefined, baseHref?: string, param?: string): string;
export declare function rewriteUploadUrls<T>(value: T, baseOrigin: string): T;
export declare function collectReferencedUploadIds(stores: unknown): Set<string>;
export declare function listDrafts(config?: CmsConfig): Promise<CmsDraftSummary[]>;
export declare function loadDraft(config: CmsConfig | undefined, draftId: string): Promise<CmsDraftLoaded | null>;
export declare function saveDraft(config: CmsConfig | undefined, input: SaveDraftInput): Promise<CmsDraftSaved>;
export declare function deleteDraft(config: CmsConfig | undefined, draftId: string): Promise<DeleteDraftResult>;
export declare function publishDraft(
  config: CmsConfig | undefined,
  draftId: string,
  opts?: { readonly force?: boolean; readonly keepDraft?: boolean; readonly clearPromoted?: boolean },
): Promise<PublishDraftResult>;
export declare function listSubmissions(config?: CmsConfig): Promise<CmsSubmission[]>;
export declare function applySubmission(
  config: CmsConfig | undefined,
  rowId: string,
  opts?: { readonly targetDraftId?: string; readonly title?: string },
): Promise<ApplySubmissionResult>;
export declare function dismissSubmission(config: CmsConfig | undefined, rowId: string): Promise<void>;

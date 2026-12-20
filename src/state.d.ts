import type { DataPath } from "./path.js";
import type { CmsStore, SectionChange } from "./hydrate.js";
import type { SectionSchema } from "./schema.js";

export interface HistoryEntry {
  readonly current: CmsStore;
  readonly resets: ReadonlyArray<string>;
}

export interface EditorState {
  /** Published content (defaults merged with overrides). */
  readonly base: CmsStore;
  /** The draft. */
  readonly current: CmsStore;
  readonly defaults: CmsStore;
  /** Sections whose stored override will be deleted on save. */
  readonly resets: ReadonlyArray<string>;
  readonly past: ReadonlyArray<HistoryEntry>;
  readonly future: ReadonlyArray<HistoryEntry>;
  /** Consecutive `set` actions with the same coalesce key share one undo step (typing). */
  readonly lastKey: string | null;
}

export type EditorAction =
  | { readonly type: "set"; readonly sectionId: string; readonly path?: DataPath; readonly value: unknown; readonly coalesceKey?: string | null }
  | { readonly type: "replace-section"; readonly sectionId: string; readonly value: unknown }
  | {
      readonly type: "revert-section";
      readonly sectionId: string;
      readonly value: unknown;
      readonly past?: ReadonlyArray<HistoryEntry>;
      readonly future?: ReadonlyArray<HistoryEntry>;
      readonly resets?: ReadonlyArray<string>;
    }
  | { readonly type: "import"; readonly sections: Readonly<Record<string, unknown>> }
  /** `hasOverride: false` when the section has no stored key: the reset then only edits the draft. */
  | { readonly type: "reset-section"; readonly sectionId: string; readonly hasOverride?: boolean }
  | { readonly type: "undo" }
  | { readonly type: "redo" }
  | { readonly type: "discard" }
  | { readonly type: "load"; readonly base: CmsStore; readonly defaults?: CmsStore }
  | { readonly type: "saved"; readonly sectionIds?: ReadonlyArray<string> }
  | { readonly type: "break-coalesce" };

export interface EditorStore {
  getState(): EditorState;
  dispatch(action: EditorAction): EditorState;
  subscribe(fn: (state: EditorState, action: EditorAction, prev: EditorState) => void): () => void;
}

export interface CmsBackup {
  readonly format: "kitshn-cms-backup";
  readonly version: 1;
  readonly site: string | null;
  readonly exportedAt: string;
  readonly sections: CmsStore;
}

export declare const HISTORY_LIMIT: number;
export declare const BACKUP_FORMAT: "kitshn-cms-backup";
export declare function createEditorState(init: { base: CmsStore; defaults?: CmsStore }): EditorState;
export declare function editorReducer(state: EditorState, action: EditorAction): EditorState;
export declare function dirtySections(state: EditorState): string[];
export declare function isDirty(state: EditorState): boolean;
export declare function changeCount(state: EditorState): number;
export declare function canUndo(state: EditorState): boolean;
export declare function canRedo(state: EditorState): boolean;
export declare function changesForSave(state: EditorState): SectionChange[];
export declare function createEditorStore(init: { base: CmsStore; defaults?: CmsStore }): EditorStore;
export declare function createBackup(store: CmsStore, info?: { siteName?: string }): CmsBackup;
export declare function parseBackup(
  input: string | unknown,
  config?: { sections?: ReadonlyArray<SectionSchema>; defaults?: CmsStore },
): { sections: CmsStore; ignored: string[]; exportedAt: string | null; site: string | null };

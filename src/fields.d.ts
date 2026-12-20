import type { UploadedImage } from "./client.js";
import type { CmsConfig } from "./hydrate.js";
import type { FieldSchema, GalleryField, ImageField, ListField, Locale } from "./schema.js";

/** What a field editor needs from its host (the Studio or the inline popover). */
export interface FieldContext {
  readonly t: (key: string, vars?: Readonly<Record<string, string | number>>) => string;
  /** The editor UI locale. */
  readonly locale: Locale;
  readonly config: CmsConfig;
  readonly sectionId: string;
  /** Reads a value of the section draft. */
  get(path: string): any;
  /** Reads the full current CMS store across all sections (for dynamic select options). */
  getStore?(): Record<string, any>;
  /** Writes a value of the section draft. Writes with the same `coalesce` key in a row share one undo step. */
  set(path: string, value: unknown, opts?: { coalesce?: string }): void;
  /** Ends the current typing undo step. */
  endTyping(): void;
  /** Uploads a photo with the field's or the site's image options. */
  upload(file: File, field: ImageField | GalleryField, opts?: { readonly onStage?: (stage: "preparing" | "uploading") => void }): Promise<UploadedImage>;
  /** UI state that survives redraws (selected list item, active locale tab). */
  readonly ui: Map<string, any>;
  /** Where dialogs open. */
  readonly host: Element;
}

export declare function localeName(locale: string): string;
export declare function localeDir(locale: string): "ltr" | "rtl";
export declare function renderField(ctx: FieldContext, field: FieldSchema, path: string): HTMLElement;
export declare function renderFields(ctx: FieldContext, fields: ReadonlyArray<FieldSchema>, basePath: string): HTMLElement;
export declare function duplicateItem<T>(field: ListField, items: ReadonlyArray<T>, index: number): T;

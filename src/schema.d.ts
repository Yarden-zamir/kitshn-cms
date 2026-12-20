import type { DataPath } from "./path.js";

export type Locale = "en" | "he" | "ar" | (string & {});
/** A plain string, or one string per locale: `{ en: "Title", he: "כותרת", ar: "عنوان" }`. */
export type Label = string | { readonly en?: string; readonly he?: string; readonly ar?: string; readonly [locale: string]: string | undefined };

export type FieldType =
  | "text"
  | "textarea"
  | "paragraphs"
  | "number"
  | "boolean"
  | "url"
  | "email"
  | "phone"
  | "youtube"
  | "select"
  | "image"
  | "gallery"
  | "object"
  | "bilingual"
  | "list";

interface BaseField {
  /** The property this field edits. Only `object` and grouped `bilingual` fields may omit it (children stay at this level). */
  readonly key?: string;
  readonly label?: Label;
  readonly help?: Label;
  readonly placeholder?: Label;
  readonly required?: boolean;
  /** The value of a new item or an empty field. */
  readonly default?: unknown;
}

export interface TextField extends BaseField {
  readonly type: "text";
  readonly maxLength?: number;
  /** Optional regular expression pattern the value must match when non-empty. */
  readonly pattern?: string;
  /** Text direction of the input, for a field that always holds one language. */
  readonly dir?: "ltr" | "rtl" | "auto";
}
export interface TextareaField extends BaseField {
  readonly type: "textarea";
  readonly rows?: number;
  readonly maxLength?: number;
  readonly pattern?: string;
  readonly dir?: "ltr" | "rtl" | "auto";
}
/** An array of strings, one per paragraph. */
export interface ParagraphsField extends BaseField {
  readonly type: "paragraphs";
  readonly dir?: "ltr" | "rtl" | "auto";
}
export interface NumberField extends BaseField {
  readonly type: "number";
  readonly min?: number;
  readonly max?: number;
  readonly step?: number;
  /** Shown after the input, such as "₪". */
  readonly unit?: string;
}
export interface BooleanField extends BaseField {
  readonly type: "boolean";
}
export interface UrlField extends BaseField {
  readonly type: "url";
  readonly dir?: "ltr" | "rtl" | "auto";
}
export interface EmailField extends BaseField {
  readonly type: "email";
  readonly dir?: "ltr" | "rtl" | "auto";
}
export interface PhoneField extends BaseField {
  readonly type: "phone";
  readonly dir?: "ltr" | "rtl" | "auto";
}
export interface YouTubeField extends BaseField {
  readonly type: "youtube";
}
export type SelectOption = string | { readonly value: string; readonly label?: Label };
export interface SelectOptionsFrom {
  readonly section: string;
  readonly path: string;
  readonly valueKey: string;
  readonly labelKey: string;
}
export interface SelectField extends BaseField {
  readonly type: "select";
  readonly options?: ReadonlyArray<SelectOption> | ((store: Record<string, any>, config?: any) => ReadonlyArray<SelectOption>);
  readonly optionsFrom?: SelectOptionsFrom;
}

/** A stored photo. `uploadId` is set for photos uploaded through kitshn. */
export interface ImageValue {
  src: string;
  alt?: Label;
  caption?: Label;
  width?: number | null;
  height?: number | null;
  uploadId?: string;
  [extra: string]: unknown;
}

export interface ImageField extends BaseField {
  readonly type: "image";
  /** "object" (default) stores `ImageValue`; "src" stores the URL string only. */
  readonly valueFormat?: "object" | "src";
  /** Force per-locale alt text inputs even when the initial alt value is a string or empty. */
  readonly localizedAlt?: boolean;
  readonly maxDim?: number;
  readonly quality?: number;
}
export interface GalleryField extends BaseField {
  readonly type: "gallery";
  /** Show a caption input per photo. Default true. */
  readonly captions?: boolean;
  /** Custom label for each photo's caption input. */
  readonly captionLabel?: Label;
  /** Force per-locale alt text inputs on every photo. */
  readonly localizedAlt?: boolean;
  /** Force per-locale caption inputs on every photo. */
  readonly localizedCaption?: boolean;
  readonly maxDim?: number;
  readonly quality?: number;
}
export interface ObjectField extends BaseField {
  readonly type: "object";
  readonly fields: ReadonlyArray<FieldSchema>;
  /** Start collapsed in the Studio. */
  readonly collapsed?: boolean;
  /** At least one of these child keys/paths must be non-empty. */
  readonly requireOneOf?: ReadonlyArray<string>;
}
/**
 * One value per locale. With `fields`, each locale holds an object of those fields (`<key>.en.title`); without a key
 * the locales live at the current level (`en.title`). Without `fields`, `of` (default text) is edited once per
 * locale (`<key>.en`).
 */
export interface BilingualField extends BaseField {
  readonly type: "bilingual";
  readonly fields?: ReadonlyArray<FieldSchema>;
  readonly of?: Exclude<FieldSchema, ObjectField | BilingualField | ListField>;
  readonly locales?: ReadonlyArray<Locale>;
  /** Only enforce `required` on these locales; other locales may remain blank. */
  readonly requiredLocales?: ReadonlyArray<Locale>;
  /** When true (or a list of locales), at least one locale must satisfy `required` instead of every locale. */
  readonly requireOneOf?: boolean | ReadonlyArray<Locale>;
  /** "columns" places locales side by side on wide screens (default); "tabs" always shows one. */
  readonly layout?: "columns" | "tabs";
}
export interface ListField extends BaseField {
  readonly type: "list";
  /** Fields for object items. Omit when using `of` for primitive arrays (e.g. tags or bullet lines). */
  readonly fields?: ReadonlyArray<FieldSchema>;
  /** Simple field schema for primitive array items (e.g. `{ type: "text" }`). */
  readonly of?: Exclude<FieldSchema, ObjectField | BilingualField | ListField>;
  /** A new item. A function runs per added item. */
  readonly defaultItem?: unknown | (() => unknown);
  /** A path in the item (`{locale}` is replaced by the editor locale) or a function that names an item. */
  readonly itemLabel?: string | ((item: any, index: number, locale: Locale) => string);
  /** A path in the item that holds a thumbnail image. */
  readonly itemImage?: string;
  /** The singular noun for buttons, such as "Tour". */
  readonly itemNoun?: Label;
  /** A key kept unique on add, duplicate and validation (default "slug" or "id" when present for add/duplicate). */
  readonly uniqueKey?: string;
  /** Item key (such as `"category"`) used to render quick filter chips above the list. */
  readonly filterBy?: string;
  /** At least one of these keys/paths must be non-empty on each object item. */
  readonly requireOneOf?: ReadonlyArray<string>;
}

export type FieldSchema =
  | TextField
  | TextareaField
  | ParagraphsField
  | NumberField
  | BooleanField
  | UrlField
  | EmailField
  | PhoneField
  | YouTubeField
  | SelectField
  | ImageField
  | GalleryField
  | ObjectField
  | BilingualField
  | ListField;

export interface SectionSchema {
  /** Unique section identifier (used in `cms` collection rows and legacy `cms-sec-<id>` keys). Letters, digits, "-" and "_". */
  readonly id: string;
  readonly label?: Label;
  readonly description?: Label;
  /** The page where this section appears, for "View on page" and Studio Live Preview. */
  readonly page?: string;
  readonly fields: ReadonlyArray<FieldSchema>;
  /** At least one of these keys/paths must be non-empty in the section. */
  readonly requireOneOf?: ReadonlyArray<string>;
}

export interface CollectionFieldSchema {
  readonly key: string;
  readonly label?: Label;
  /** How the inbox shows the value. "items" parses a JSON array of order lines. */
  readonly format?: "text" | "email" | "phone" | "date" | "items" | "multiline";
}

export interface CollectionSchema {
  /** The Active Site collection name. */
  readonly name: string;
  readonly label?: Label;
  /** The data field that holds the status. Default "status". */
  readonly statusField?: string;
  readonly statuses?: ReadonlyArray<string>;
  /** Fields in display order. Default: every data field. */
  readonly fields?: ReadonlyArray<CollectionFieldSchema>;
  readonly nameField?: string;
  readonly emailField?: string;
  readonly phoneField?: string;
  readonly messageField?: string;
  /** A JSON string or array of order lines (`[{ name, qty, price }]`). Default "itemsJson". */
  readonly itemsField?: string;
  /** Subject line of email replies. */
  readonly replySubject?: Label;
}

export declare const FIELD_TYPES: ReadonlyArray<FieldType>;
export declare const DEFAULT_LOCALES: ReadonlyArray<Locale>;
export declare function labelOf(label: Label | null | undefined, locale?: Locale): string;
export declare function humanize(key: string | null | undefined): string;
export declare function fieldLabel(field: { label?: Label; key?: string }, locale?: Locale): string;
export declare function localesOf(
  field: { locales?: ReadonlyArray<Locale> },
  config?: { locales?: ReadonlyArray<Locale> } | null,
): ReadonlyArray<Locale>;
export declare function resolveSelectOptions(
  field: Pick<SelectField, "options" | "optionsFrom">,
  storeData?: Record<string, any> | null,
  config?: { locales?: ReadonlyArray<Locale>; defaults?: Record<string, any>; store?: Record<string, any> } | null,
  locale?: Locale,
): Array<{ value: string; label: string }>;
export declare function defaultForField(
  field: FieldSchema,
  config?: { locales?: ReadonlyArray<Locale>; defaults?: Record<string, any>; store?: Record<string, any> },
): unknown;
export declare function defaultsForFields(
  fields: ReadonlyArray<FieldSchema>,
  config?: { locales?: ReadonlyArray<Locale> },
): Record<string, unknown>;
export declare function defaultItemFor(
  field: ListField & { readonly of: Exclude<FieldSchema, ObjectField | BilingualField | ListField>; readonly fields?: undefined },
  config?: { locales?: ReadonlyArray<Locale> },
): unknown;
export declare function defaultItemFor(field: ListField, config?: { locales?: ReadonlyArray<Locale> }): Record<string, unknown>;
export declare function itemLabel(field: ListField, item: unknown, index: number, locale?: Locale): string;
export declare function validateSchema(config: {
  sections?: ReadonlyArray<SectionSchema>;
  collections?: ReadonlyArray<CollectionSchema>;
}): string[];

export interface ValueProblem {
  readonly path: string;
  /** A stable code: "required", "too-long", "invalid-url", "invalid-email", "invalid-phone", "invalid-youtube", "expected-number", ... */
  readonly message: string;
}
export declare function validateValue(
  field: FieldSchema,
  value: unknown,
  path?: string,
  config?: { locales?: ReadonlyArray<Locale>; defaults?: Record<string, any>; store?: Record<string, any> },
): ValueProblem[];
export declare function validateFields(
  fields: ReadonlyArray<FieldSchema>,
  data: unknown,
  basePath?: string,
  config?: { locales?: ReadonlyArray<Locale>; defaults?: Record<string, any>; store?: Record<string, any> },
): ValueProblem[];
export declare function validateSection(
  section: SectionSchema,
  data: unknown,
  config?: { locales?: ReadonlyArray<Locale>; defaults?: Record<string, any>; store?: Record<string, any> },
  storeData?: Record<string, any>,
): ValueProblem[];
export declare function fieldAtPath(
  config: { sections?: ReadonlyArray<SectionSchema>; locales?: ReadonlyArray<Locale> },
  sectionId: string,
  path: DataPath,
): (FieldSchema & { readonly locale?: Locale }) | { readonly type: "object"; readonly fields?: ReadonlyArray<FieldSchema>; readonly label?: Label; readonly key?: string } | null;

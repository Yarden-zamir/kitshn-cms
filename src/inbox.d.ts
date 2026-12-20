import type { CollectionRow } from "./client.js";
import type { CollectionSchema, Label } from "./schema.js";

export interface OrderLine {
  readonly name: string;
  readonly qty: number;
  readonly price: number | null;
  readonly total: number | null;
  readonly raw: Record<string, unknown>;
}

export interface RowField {
  readonly key: string;
  readonly label: Label | undefined;
  readonly value: unknown;
  readonly format: "text" | "email" | "phone" | "date" | "items" | "multiline";
}

export declare const DEFAULT_STATUSES: ReadonlyArray<string>;
export declare function statusFieldOf(col: CollectionSchema | null | undefined): string;
export declare function statusesOf(col: CollectionSchema | null | undefined): ReadonlyArray<string>;
export declare function rowStatus(row: Pick<CollectionRow, "data">, col?: CollectionSchema | null): string;
export declare function countByStatus(
  rows: ReadonlyArray<Pick<CollectionRow, "data">>,
  col?: CollectionSchema | null,
): Record<string, number>;
/** Folds text for diacritic-insensitive search across Latin, Hebrew niqqud and Arabic harakat/alef variants. */
export declare function foldText(text: unknown): string;
export declare function filterRows<R extends Pick<CollectionRow, "data" | "id">>(
  rows: ReadonlyArray<R>,
  filter?: { status?: string; query?: string },
  col?: CollectionSchema | null,
): R[];
export declare function normalizePhone(phone: unknown, countryCode?: string): string | null;
export declare function whatsappUrl(phone: unknown, text?: string, countryCode?: string): string | null;
export declare function mailtoUrl(email: unknown, subject?: string, body?: string): string | null;
export declare function parseItems(value: unknown): OrderLine[] | null;
export declare function itemsTotal(lines: ReadonlyArray<OrderLine> | null | undefined): number | null;
export declare function rowFields(row: Pick<CollectionRow, "data">, col?: CollectionSchema | null): RowField[];
export declare function contactOf(
  row: Pick<CollectionRow, "data">,
  col: CollectionSchema | null | undefined,
  kind: "email" | "phone" | "name",
): string | null;

export type UiLocale = "en" | "he";
type Strings = { readonly [key: string]: string | Strings };

export declare const STRINGS: { readonly en: Strings; readonly he: Strings };
/** "he" for any Hebrew tag ("he", "he-IL"), else "en". Without an argument, reads `<html lang>`. */
export declare function resolveLocale(locale?: string | null): UiLocale;
export declare function dirOf(locale?: string | null): "ltr" | "rtl";
export declare function translate(
  locale: string | null | undefined,
  key: string,
  vars?: Readonly<Record<string, string | number>>,
  overrides?: Partial<Record<UiLocale, Strings>>,
): string;
export declare function translator(
  locale: string | null | undefined,
  overrides?: Partial<Record<UiLocale, Strings>>,
): (key: string, vars?: Readonly<Record<string, string | number>>) => string;

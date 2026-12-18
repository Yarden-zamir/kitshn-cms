/** A key, an array index, or a `[key=value]` selector that picks the first matching array item. */
export type PathSegment = string | number | { readonly key: string; readonly value: string };
/** `home.en.welcomeTitle`, `galleries[slug=wooden-bathtubs].en.title`, `products[0].priceIls` or parsed segments. */
export type DataPath = string | ReadonlyArray<PathSegment>;

export declare class PathError extends Error {
  constructor(message: string, path?: string);
  readonly path: string | undefined;
}

export declare function isPlainObject(value: unknown): value is Record<string, unknown>;
export declare function parsePath(path: DataPath | null | undefined): PathSegment[];
export declare function formatPath(segments: ReadonlyArray<PathSegment>): string;
export declare function joinPath(base: string | null | undefined, key: string | number | null | undefined): string;
export declare function getByPath<T = unknown>(obj: unknown, path: DataPath): T | undefined;
/** Returns a new value; untouched branches are shared. Throws `PathError` when a `[key=value]` item is missing. */
export declare function setByPath<T>(obj: T, path: DataPath, value: unknown): T;
/** Returns a new value without the addressed key or array item. */
export declare function deleteByPath<T>(obj: T, path: DataPath): T;
export declare function cloneJson<T>(value: T): T;
export declare function deepEqual(a: unknown, b: unknown): boolean;
/** Plain objects merge recursively; arrays and scalars in `override` replace `base`. */
export declare function deepMerge<T>(base: T, override: unknown): T;
export declare function countChanges(a: unknown, b: unknown): number;

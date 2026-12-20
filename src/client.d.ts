/** The opaque revision kitshn returns with every stored key and row (`r` + 32 hex characters). */
export type Revision = string;

export interface WriteCondition {
  readonly ifRevision?: Revision;
  readonly ifVersion?: number;
}

export interface KvEntry<T = unknown> {
  readonly value: T | null;
  /** 0 for a key that does not exist. */
  readonly version: number;
  readonly revision: Revision | null;
  readonly updatedAt: number | null;
  readonly updatedBy: string | null;
}

export interface Me {
  /** False when the page is not served by a kitshn Active Site, or `me()` failed. */
  readonly available: boolean;
  readonly signedIn: boolean;
  readonly canView: boolean;
  readonly canUse: boolean;
  readonly canControl: boolean;
  readonly name: string | null;
  readonly principalId: string | null;
  readonly level: "view" | "use" | "control" | null | string;
  readonly error?: string;
  readonly [extra: string]: unknown;
}

export interface CollectionRow<T extends Record<string, unknown> = Record<string, unknown>> {
  readonly id: string;
  readonly collection?: string;
  readonly data: T;
  readonly version: number;
  readonly revision?: Revision;
  readonly createdBy?: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface ListRowsOptions {
  readonly where?: Readonly<Record<string, string | number | boolean | null>>;
  readonly sort?: string;
  readonly dir?: "asc" | "desc";
  readonly limit?: number;
  readonly cursor?: string | null;
  readonly includeTotal?: boolean;
}

export interface ListRowsResult<T extends Record<string, unknown> = Record<string, unknown>> {
  readonly rows: CollectionRow<T>[];
  readonly cursor: string | null;
  readonly total?: number;
}

export type SubmitResult =
  | {
      readonly ok: true;
      readonly id: string | null;
      /** True when the create used a recovery handle (`prepareAdd` / `submit`). */
      readonly recoverable?: boolean;
      /** True when this call replayed an earlier unconfirmed attempt: `id` is the row that attempt created. */
      readonly replayed?: boolean;
    }
  | {
      readonly ok: false;
      /** "pending": the same form is already being sent from this page. */
      readonly reason: "unavailable" | "rate_limited" | "pending" | "error";
      readonly message: string;
      readonly status?: number | null;
      readonly retryAfterSec?: number;
      readonly recoverable?: boolean;
      /**
       * The outcome is unknown (no reply, or a server error) and the handle is kept: calling `submitCollectionRow`
       * again with the same data replays it without creating a second row. `checkPendingSubmission` asks kitshn.
       */
      readonly pending?: boolean;
    };

export interface SubmitOptions {
  /** Use kitshn's recoverable create when the Site offers it. Default true; false always uses `add()`. */
  readonly recoverable?: boolean;
  /** The sessionStorage key of the pending handle. Default `kitshn-cms:pending:<collection>`. */
  readonly pendingKey?: string;
}

export type PendingSubmissionStatus =
  | { readonly status: "none" }
  | { readonly status: "committed"; readonly id: string | null }
  | { readonly status: "unknown" };

/** The handle `prepareAdd()` returns. */
export interface RecoveryAction {
  readonly id: string;
  readonly [extra: string]: unknown;
}

export interface UploadImageOptions {
  /** Longest side after resizing. Default 1600. */
  readonly maxDim?: number;
  /** Encoder quality from 0 to 1. Default 0.84. */
  readonly quality?: number;
  readonly alt?: string;
  /** Optional progress callback invoked before preparing (HEIC/resize) and before uploading. */
  readonly onStage?: (stage: "preparing" | "uploading") => void;
}

export interface UploadedImage {
  readonly id: string;
  /** The `/_kitshn/uploads/<id>` URL. */
  readonly src: string;
  readonly width: number | null;
  readonly height: number | null;
  readonly alt: string;
  readonly filename: string;
  readonly sizeBytes: number | null;
  readonly contentType: string | null;
}

export interface PreparedImage {
  readonly file: Blob & { readonly name?: string };
  readonly width: number | null;
  readonly height: number | null;
  readonly processed: boolean;
}

/** The subset of `/_kitshn/sdk.js` this package calls. */
export interface KitshnSdk {
  me(): Promise<Record<string, unknown>>;
  login(returnTo?: string): void;
  /** kitshn's SDK ignores `returnTo`; a stand-in may use it. */
  logout(returnTo?: string): void;
  kv(key: string, opts?: { scope?: "me"; debounceMs?: number }): {
    get(): Promise<unknown>;
    set(value: unknown, opts?: WriteCondition): Promise<unknown>;
    delete(opts?: WriteCondition): Promise<unknown>;
    subscribe(cb: (entry: any) => void): () => void;
  };
  collection(name: string): {
    list(opts?: ListRowsOptions): Promise<any>;
    get(id: string): Promise<any>;
    add(data: Record<string, unknown>, opts?: { id?: string }): Promise<any>;
    /** Present on kitshn versions with recoverable creates. */
    prepareAdd?(): Promise<RecoveryAction>;
    submit?(data: Record<string, unknown>, action: RecoveryAction, opts?: { id?: string }): Promise<{ status: string; id: string }>;
    addStatus?(id: string): Promise<{ status: "committed"; id: string } | { status: "unknown" }>;
    patch(id: string, patch: Record<string, unknown>, opts?: WriteCondition): Promise<any>;
    delete(id: string, opts?: WriteCondition): Promise<unknown>;
    subscribe(cb: (message: any) => void): () => void;
  };
  upload(file: Blob, opts?: { filename?: string }): Promise<any>;
  deleteUpload(id: string): Promise<unknown>;
  uploads?: { list?(): Promise<any> };
  listUploads?(): Promise<any>;
  [extra: string]: unknown;
}

export type CmsErrorCode = "unavailable" | "conflict" | "rate_limited" | "auth" | "too_large" | "invalid" | "unsupported_image" | "http";

export declare class CmsError extends Error {
  constructor(
    message: string,
    options?: {
      code?: CmsErrorCode;
      status?: number | null;
      body?: unknown;
      retryAfterSec?: number;
      sectionId?: string;
      sizeBytes?: number;
      maxBytes?: number;
      cause?: unknown;
    },
  );
  readonly code: CmsErrorCode;
  readonly status: number | null;
  readonly body: unknown;
  readonly isConflict: boolean;
  readonly isUnavailable: boolean;
  readonly isRateLimited: boolean;
  readonly isAuthError: boolean;
  readonly retryAfterSec?: number;
  readonly sectionId?: string;
  readonly sizeBytes?: number;
  readonly maxBytes?: number;
}

/** Any error thrown by the write helpers carries these flags. */
export interface TaggedError extends Error {
  status?: number;
  isConflict?: boolean;
  isRateLimited?: boolean;
  isAuthError?: boolean;
  isUnavailable?: boolean;
  retryAfterSec?: number;
}

export declare function tagError<E>(error: E): E & TaggedError;
export declare function isConflictError(error: unknown): boolean;
export declare function setKitshnSdk(sdk: KitshnSdk | null | undefined): void;
export declare function loadKitshnSdk(): Promise<KitshnSdk | null>;
export declare function getMe(): Promise<Me>;
export declare function login(returnTo?: string): Promise<void>;
/**
 * Signs the visitor out and returns them to `returnTo`, a same-origin path (default: this page; anything else: "/").
 * Clears the kitshn and Access cookies of this host in place and confirms with `/_kitshn/me`. A session that
 * survives falls back to the full `/_kitshn/logout` navigation.
 */
export declare function logout(returnTo?: string): Promise<void>;
export declare function conditionOf(opts: WriteCondition | null | undefined): WriteCondition | undefined;
export declare function conditionForEntry(
  entry: Pick<KvEntry, "version" | "revision"> | null | undefined,
): WriteCondition;
export declare function kvGet<T = unknown>(key: string): Promise<KvEntry<T> | null>;
export declare function kvSet<T = unknown>(key: string, value: T, opts?: WriteCondition): Promise<KvEntry<T>>;
export declare function kvDelete(key: string, opts?: WriteCondition): Promise<void>;
export declare function subscribeKv<T = unknown>(key: string, cb: (entry: KvEntry<T>) => void): () => void;
export declare function subscribeCollection(name: string, cb: (message: Record<string, unknown>) => void): () => void;
export declare function fitWithin(
  width: number,
  height: number,
  maxDim: number,
): { width: number; height: number };
/** True when the file is an image by MIME type or, when the type is empty, by its extension (including `.heic`). */
export declare function isImageFile(file: (Blob & { readonly name?: string }) | null | undefined): boolean;
/** True for HEIC/HEIF by MIME type, by `.heic`/`.heif`/`.hif` extension or by the `ftyp` brand in its first bytes. */
export declare function isHeicFile(file: (Blob & { readonly name?: string }) | null | undefined): Promise<boolean>;
/**
 * Resizes and re-encodes an image to WebP or JPEG. Converts HEIC/HEIF with a lazily loaded decoder when the browser
 * cannot. Rejects with CmsError `unsupported_image` when a non-web format cannot be converted.
 */
export declare function prepareImage(file: Blob & { name?: string }, opts?: UploadImageOptions): Promise<PreparedImage>;
export interface ListUploadsResult {
  readonly supported: boolean;
  readonly uploads: UploadedImage[];
}

export declare function uploadImage(file: Blob & { name?: string }, opts?: UploadImageOptions): Promise<UploadedImage>;
export declare function listUploads(): Promise<UploadedImage[]>;
export declare function listUploadsDetailed(): Promise<ListUploadsResult>;
export declare function deleteUpload(id: string): Promise<void>;
export declare const PENDING_SUBMISSION_PREFIX: "kitshn-cms:pending:";
export declare function submitCollectionRow(
  collectionName: string,
  data: Record<string, unknown>,
  opts?: SubmitOptions,
): Promise<SubmitResult>;
export declare function checkPendingSubmission(
  collectionName: string,
  opts?: Pick<SubmitOptions, "pendingKey">,
): Promise<PendingSubmissionStatus>;
export declare function forgetPendingSubmission(collectionName: string, opts?: Pick<SubmitOptions, "pendingKey">): void;
/** Null without a backend; a missing row reads as `{ id, data: null, version: 0, revision: null }`. */
export declare function getCollectionRow<T extends Record<string, unknown> = Record<string, unknown>>(
  collectionName: string,
  id: string,
): Promise<
  | CollectionRow<T>
  | { readonly id: string; readonly data: null; readonly version: 0; readonly revision: null }
  | null
>;
export declare function addCollectionRow<T extends Record<string, unknown> = Record<string, unknown>>(
  collectionName: string,
  data: T,
  opts?: { id?: string },
): Promise<CollectionRow<T>>;
export declare function listCollectionRows<T extends Record<string, unknown> = Record<string, unknown>>(
  collectionName: string,
  opts?: ListRowsOptions,
): Promise<ListRowsResult<T>>;
export declare function patchCollectionRow<T extends Record<string, unknown> = Record<string, unknown>>(
  collectionName: string,
  id: string,
  patch: Record<string, unknown>,
  cond?: WriteCondition,
): Promise<CollectionRow<T>>;
export declare function deleteCollectionRow(collectionName: string, id: string, cond?: WriteCondition): Promise<void>;

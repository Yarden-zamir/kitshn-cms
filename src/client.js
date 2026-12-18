// Bridge to the kitshn Active Site client at `/_kitshn/sdk.js`. The SDK loads once at runtime; outside a kitshn host
// (static preview, SSR, tests) every call degrades to a safe fallback instead of throwing on import.

const SDK_URL = "/_kitshn/sdk.js";

/** @type {Promise<any> | null} */
let sdkPromise = null;

/** Errors raised by this module. `code` is "unavailable", "conflict", "rate_limited", "auth", "too_large" or "http". */
export class CmsError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = "CmsError";
    this.code = options.code ?? "http";
    this.status = options.status ?? null;
    this.body = options.body ?? null;
    this.isConflict = this.code === "conflict" || this.status === 409;
    this.isUnavailable = this.code === "unavailable";
    this.isRateLimited = this.code === "rate_limited" || this.status === 429;
    this.isAuthError = this.code === "auth" || this.status === 401 || this.status === 403;
    if (options.retryAfterSec !== undefined) this.retryAfterSec = options.retryAfterSec;
    if (options.cause !== undefined) this.cause = options.cause;
  }
}

/** Adds `isConflict`, `isRateLimited` and `isAuthError` flags to an SDK error and returns it. */
export function tagError(error) {
  if (!error || typeof error !== "object") return new CmsError(String(error));
  const status = typeof error.status === "number" ? error.status : null;
  try {
    error.isConflict = status === 409;
    error.isRateLimited = status === 429;
    error.isAuthError = status === 401 || status === 403;
    if (status === 429 && error.retryAfterSec === undefined) {
      const body = error.body && typeof error.body === "object" ? error.body : {};
      const retry = body.retryAfterSec ?? body.error?.retryAfterSec;
      if (typeof retry === "number") error.retryAfterSec = retry;
    }
  } catch {
    // A frozen error keeps its own fields.
  }
  return error;
}

export const isConflictError = (error) => Boolean(error && (error.isConflict || error.status === 409));

const unavailable = () =>
  new CmsError("The kitshn site backend is not available here.", { code: "unavailable" });

/**
 * Replaces the SDK, for tests and local previews. Pass `undefined` to forget it and load `/_kitshn/sdk.js` again
 * on the next call; pass `null` to behave as if no SDK exists.
 */
export function setKitshnSdk(sdk) {
  sdkPromise = sdk === undefined ? null : Promise.resolve(sdk);
}

/** Loads `/_kitshn/sdk.js` once. Resolves to the SDK, or null when this page is not served by a kitshn Active Site. */
export function loadKitshnSdk() {
  if (!sdkPromise) {
    sdkPromise = (async () => {
      try {
        const url = SDK_URL;
        const mod = await import(/* @vite-ignore */ url);
        const sdk = mod && (mod.default ?? mod);
        return sdk && typeof sdk.me === "function" ? sdk : null;
      } catch {
        return null;
      }
    })();
  }
  return sdkPromise;
}

const ANONYMOUS = Object.freeze({
  available: false,
  signedIn: false,
  canView: false,
  canUse: false,
  canControl: false,
  name: null,
  principalId: null,
  level: null,
});

/** Who is looking at the page. Never throws: without a backend the caller is anonymous with `available: false`. */
export async function getMe() {
  const sdk = await loadKitshnSdk();
  if (!sdk) return { ...ANONYMOUS };
  try {
    const me = (await sdk.me()) ?? {};
    return {
      ...me,
      available: true,
      signedIn: Boolean(me.signedIn),
      canView: Boolean(me.canView),
      canUse: Boolean(me.canUse),
      canControl: Boolean(me.canControl),
      name: me.name ?? null,
      principalId: me.principalId ?? null,
      level: me.level ?? null,
    };
  } catch (error) {
    return { ...ANONYMOUS, error: error instanceof Error ? error.message : String(error) };
  }
}

/** Sends the visitor to the kitshn login of this site and back to `returnTo` (default: this page). */
export async function login(returnTo) {
  const sdk = await loadKitshnSdk();
  if (sdk) return sdk.login(returnTo);
  if (typeof location !== "undefined") {
    const next = returnTo ?? location.pathname + location.search + location.hash;
    location.href = `/_kitshn/login?next=${encodeURIComponent(next)}`;
  }
}

export async function logout() {
  const sdk = await loadKitshnSdk();
  if (sdk) return sdk.logout();
  if (typeof location !== "undefined") location.href = "/_kitshn/logout";
}

/** Picks one optimistic concurrency condition. A revision wins over a version. */
export function conditionOf(opts) {
  if (!opts) return undefined;
  if (typeof opts.ifRevision === "string" && opts.ifRevision) return { ifRevision: opts.ifRevision };
  if (typeof opts.ifVersion === "number") return { ifVersion: opts.ifVersion };
  return undefined;
}

/** The write condition that matches what was read: the entry's revision, or "must not exist" for a missing key. */
export function conditionForEntry(entry) {
  if (!entry || !entry.version) return { ifVersion: 0 };
  if (entry.revision) return { ifRevision: entry.revision };
  return { ifVersion: entry.version };
}

function normalizeEntry(entry) {
  const e = entry && typeof entry === "object" ? entry : {};
  return {
    value: e.value === undefined ? null : e.value,
    version: typeof e.version === "number" ? e.version : 0,
    revision: typeof e.revision === "string" ? e.revision : null,
    updatedAt: e.updatedAt ?? null,
    updatedBy: e.updatedBy ?? null,
  };
}

async function requireSdk() {
  const sdk = await loadKitshnSdk();
  if (!sdk) throw unavailable();
  return sdk;
}

/** Reads a shared key. Resolves to null when no backend is available; a missing key reads as version 0. */
export async function kvGet(key) {
  const sdk = await loadKitshnSdk();
  if (!sdk) return null;
  try {
    return normalizeEntry(await sdk.kv(key).get());
  } catch (error) {
    if (error && error.status === 404) return normalizeEntry(null);
    throw tagError(error);
  }
}

/** Writes a shared key. A stale `ifRevision`/`ifVersion` rejects with `isConflict: true`. */
export async function kvSet(key, value, opts) {
  const sdk = await requireSdk();
  try {
    return normalizeEntry(await sdk.kv(key).set(value, conditionOf(opts)));
  } catch (error) {
    throw tagError(error);
  }
}

export async function kvDelete(key, opts) {
  const sdk = await requireSdk();
  try {
    await sdk.kv(key).delete(conditionOf(opts));
  } catch (error) {
    if (error && error.status === 404) return;
    throw tagError(error);
  }
}

/** Calls cb with each change of a shared key. Needs `live: true` on the site. Returns an unsubscribe function. */
export function subscribeKv(key, cb) {
  let stop = null;
  let cancelled = false;
  loadKitshnSdk().then((sdk) => {
    if (cancelled || !sdk) return;
    try {
      stop = sdk.kv(key).subscribe((entry) => cb(normalizeEntry(entry)));
    } catch {
      stop = null;
    }
  });
  return () => {
    cancelled = true;
    if (stop) stop();
    stop = null;
  };
}

/** Calls cb on each row event of a collection and after each reconnect. Returns an unsubscribe function. */
export function subscribeCollection(name, cb) {
  let stop = null;
  let cancelled = false;
  loadKitshnSdk().then((sdk) => {
    if (cancelled || !sdk) return;
    try {
      stop = sdk.collection(name).subscribe(cb);
    } catch {
      stop = null;
    }
  });
  return () => {
    cancelled = true;
    if (stop) stop();
    stop = null;
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Images

const PASSTHROUGH_TYPES = new Set(["image/gif", "image/svg+xml"]);
const WEB_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/avif"]);
const SMALL_ENOUGH = 400 * 1024;

/** Scales width × height to fit inside maxDim, keeping the aspect ratio. Never enlarges. */
export function fitWithin(width, height, maxDim) {
  if (!width || !height || !maxDim || (width <= maxDim && height <= maxDim)) return { width, height };
  const scale = maxDim / Math.max(width, height);
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

async function decodeImage(file) {
  if (typeof createImageBitmap === "function") {
    try {
      const bmp = await createImageBitmap(file, { imageOrientation: "from-image" });
      return { source: bmp, width: bmp.width, height: bmp.height, close: () => bmp.close?.() };
    } catch {
      // Fall through to <img>, which decodes more formats in some browsers (HEIC in Safari).
    }
  }
  if (typeof Image === "function" && typeof URL !== "undefined" && URL.createObjectURL) {
    const url = URL.createObjectURL(file);
    try {
      const img = new Image();
      img.decoding = "async";
      img.src = url;
      await img.decode();
      return { source: img, width: img.naturalWidth, height: img.naturalHeight, close: () => URL.revokeObjectURL(url) };
    } catch {
      URL.revokeObjectURL(url);
    }
  }
  return null;
}

function makeCanvas(width, height) {
  if (typeof OffscreenCanvas === "function") return new OffscreenCanvas(width, height);
  if (typeof document !== "undefined") {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    return canvas;
  }
  return null;
}

async function canvasToBlob(canvas, type, quality) {
  if (typeof canvas.convertToBlob === "function") {
    try {
      return await canvas.convertToBlob({ type, quality });
    } catch {
      return null;
    }
  }
  return new Promise((resolve) => canvas.toBlob(resolve, type, quality));
}

/** @type {Promise<boolean> | null} */
let webpSupport = null;
function supportsWebp() {
  if (!webpSupport)
    webpSupport = (async () => {
      const canvas = makeCanvas(1, 1);
      if (!canvas || !canvas.getContext("2d")) return false;
      const blob = await canvasToBlob(canvas, "image/webp", 0.8);
      return Boolean(blob && blob.type === "image/webp");
    })().catch(() => false);
  return webpSupport;
}

function renamed(name, type) {
  const base = String(name || "photo").replace(/\.[^./\\]+$/, "") || "photo";
  return `${base}.${type === "image/webp" ? "webp" : "jpg"}`;
}

/**
 * Resizes and re-encodes an image in the browser: WebP when the browser can encode it, JPEG otherwise. Keeps the
 * original when it is already small, cannot be decoded, is animated (GIF) or vector (SVG).
 */
export async function prepareImage(file, opts = {}) {
  const maxDim = opts.maxDim ?? 1600;
  const quality = opts.quality ?? 0.84;
  const type = file.type || "";
  const original = { file, width: null, height: null, processed: false };
  if (!type.startsWith("image/") || PASSTHROUGH_TYPES.has(type)) return original;
  const decoded = await decodeImage(file);
  if (!decoded) return original;
  try {
    const target = fitWithin(decoded.width, decoded.height, maxDim);
    const resized = target.width !== decoded.width || target.height !== decoded.height;
    if (!resized && file.size <= SMALL_ENOUGH && WEB_TYPES.has(type))
      return { file, width: decoded.width, height: decoded.height, processed: false };
    const canvas = makeCanvas(target.width, target.height);
    const ctx = canvas && canvas.getContext("2d");
    if (!ctx) return { file, width: decoded.width, height: decoded.height, processed: false };
    const format = (await supportsWebp()) ? "image/webp" : "image/jpeg";
    ctx.imageSmoothingQuality = "high";
    // JPEG has no alpha, so paint white under transparent pixels.
    if (format === "image/jpeg") {
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, target.width, target.height);
    }
    ctx.drawImage(decoded.source, 0, 0, target.width, target.height);
    const blob = await canvasToBlob(canvas, format, quality);
    if (!blob || (!resized && blob.size >= file.size))
      return { file, width: decoded.width, height: decoded.height, processed: false };
    const name = renamed(file.name, blob.type);
    const out = typeof File === "function" ? new File([blob], name, { type: blob.type }) : Object.assign(blob, { name });
    return { file: out, width: target.width, height: target.height, processed: true };
  } finally {
    decoded.close();
  }
}

/** Compresses an image (see prepareImage) and uploads it with `kitshn.upload`. */
export async function uploadImage(file, opts = {}) {
  const sdk = await requireSdk();
  const prepared = await prepareImage(file, opts);
  const filename = prepared.file.name || file.name || "photo";
  try {
    const upload = await sdk.upload(prepared.file, { filename });
    return {
      id: upload.id,
      src: upload.url,
      width: prepared.width,
      height: prepared.height,
      alt: opts.alt ?? "",
      filename: upload.filename ?? filename,
      sizeBytes: upload.sizeBytes ?? prepared.file.size ?? null,
      contentType: upload.contentType ?? prepared.file.type ?? null,
    };
  } catch (error) {
    throw tagError(error);
  }
}

export async function deleteUpload(id) {
  const sdk = await requireSdk();
  try {
    await sdk.deleteUpload(id);
  } catch (error) {
    if (error && error.status === 404) return;
    throw tagError(error);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Collections

function submitFailure(e, extra = {}) {
  const message = e instanceof Error ? e.message : String(e);
  if (e && e.status === 429) {
    const out = { ok: false, reason: "rate_limited", status: 429, message, ...extra };
    if (typeof e.retryAfterSec === "number") out.retryAfterSec = e.retryAfterSec;
    return out;
  }
  return { ok: false, reason: "error", status: (e && e.status) ?? null, message, ...extra };
}

/** @type {WeakMap<object, Promise<boolean>>} */
const recoveryChecks = new WeakMap();

/** Whether this Site can recover a lost create reply: `me().recovery` offers `row.create`. Asked once per SDK. */
function recoveryAvailable(sdk) {
  let check = recoveryChecks.get(sdk);
  if (!check) {
    check = (async () => {
      try {
        const recovery = (await sdk.me())?.recovery;
        if (!recovery || typeof recovery !== "object") return false;
        return !Array.isArray(recovery.actions) || recovery.actions.includes("row.create");
      } catch {
        return false;
      }
    })();
    recoveryChecks.set(sdk, check);
  }
  return check;
}

/** sessionStorage key prefix of unconfirmed recoverable submissions: `kitshn-cms:pending:<collection>`. */
export const PENDING_SUBMISSION_PREFIX = "kitshn-cms:pending:";

/** Stand-in for pages where sessionStorage throws (sandboxed frames, some private modes). */
const memoryPending = new Map();
const memoryStore = {
  getItem: (k) => (memoryPending.has(k) ? memoryPending.get(k) : null),
  setItem: (k, v) => void memoryPending.set(k, String(v)),
  removeItem: (k) => void memoryPending.delete(k),
};

function pendingStore() {
  try {
    const store = globalThis.sessionStorage;
    if (store && typeof store.getItem === "function") {
      store.getItem(PENDING_SUBMISSION_PREFIX);
      return store;
    }
  } catch {
    // Fall through to memory.
  }
  return memoryStore;
}

function readPending(key) {
  try {
    const text = pendingStore().getItem(key);
    if (!text) return null;
    const saved = JSON.parse(text);
    return saved && saved.action && typeof saved.action.id === "string" ? { ...saved, text } : null;
  } catch {
    return null;
  }
}

function writePending(key, value) {
  try {
    pendingStore().setItem(key, JSON.stringify(value));
  } catch {
    // A full store only loses recovery across reloads.
    memoryStore.setItem(key, JSON.stringify(value));
  }
}

/** Removes the handle; with `expected`, only while it is still that exact handle. */
function clearPending(key, expected) {
  for (const store of [pendingStore(), memoryStore]) {
    try {
      if (expected === undefined || store.getItem(key) === expected) store.removeItem(key);
    } catch {
      // Nothing to clear.
    }
  }
}

/**
 * A digest of the submitted data, so a retry can be told apart from a new submission without keeping the visitor's
 * data (names, phone numbers, addresses) in sessionStorage.
 */
async function fingerprint(data) {
  const text = JSON.stringify(data) ?? "";
  const subtle = globalThis.crypto?.subtle;
  if (subtle && typeof TextEncoder === "function") {
    try {
      const digest = await subtle.digest("SHA-256", new TextEncoder().encode(text));
      return `sha256:${[...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
    } catch {
      // No WebCrypto here: fall through.
    }
  }
  let a = 0x811c9dc5;
  let b = 0x9747b28c;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193) >>> 0;
    b = Math.imul(b ^ c, 0x5bd1e995) >>> 0;
  }
  return `fnv:${text.length.toString(36)}:${a.toString(16)}:${b.toString(16)}`;
}

const pendingKeyOf = (collectionName, opts) => opts?.pendingKey ?? PENDING_SUBMISSION_PREFIX + collectionName;

/** A definite refusal (4xx, or a paused kitshn): the request created nothing. */
const isRefusal = (e) =>
  Boolean(e && ((typeof e.status === "number" && e.status >= 400 && e.status < 500) || e.code === "paused"));

const sending = new Set();

/**
 * Adds one row, for public forms. Never throws: resolves to `{ ok: true, id }` or `{ ok: false, reason, message }`.
 *
 * When the Site offers recovery (`me().recovery`: HTTPS or a signed-in caller), the create is recoverable. The handle
 * from `prepareAdd()` is stored in sessionStorage before any data is sent. If the reply is lost, calling this again
 * with the same data replays that handle, and kitshn answers with the original row id instead of adding a second
 * order. `{ recoverable: false }`, a plain-HTTP preview or an SDK without `prepareAdd` uses `add()`.
 */
export async function submitCollectionRow(collectionName, data, opts = {}) {
  const sdk = await loadKitshnSdk();
  if (!sdk)
    return { ok: false, reason: "unavailable", message: "Sending is not available on this preview of the site." };
  const key = pendingKeyOf(collectionName, opts);
  if (sending.has(key)) return { ok: false, reason: "pending", message: "This form is already being sent." };
  sending.add(key);
  try {
    const col = sdk.collection(collectionName);
    const recoverable =
      opts?.recoverable !== false &&
      typeof col.prepareAdd === "function" &&
      typeof col.submit === "function" &&
      (await recoveryAvailable(sdk));
    if (!recoverable) {
      try {
        const row = await col.add(data);
        return { ok: true, id: row && typeof row.id === "string" ? row.id : null, recoverable: false };
      } catch (error) {
        return submitFailure(tagError(error), { recoverable: false });
      }
    }
    return await submitRecoverable(collectionName, col, data, key, opts);
  } catch (error) {
    return submitFailure(tagError(error));
  } finally {
    sending.delete(key);
  }
}

async function submitRecoverable(collectionName, col, data, key, opts) {
  const digest = await fingerprint(data);
  let saved = readPending(key);
  // The visitor changed the form after an unconfirmed attempt: this is a new submission, not a retry.
  if (saved && saved.fingerprint !== digest) {
    clearPending(key);
    saved = null;
  }
  const retry = saved !== null;
  try {
    const action = retry ? saved.action : await col.prepareAdd();
    // Keep the handle before any data leaves the page.
    if (!retry) writePending(key, { action, fingerprint: digest, at: Date.now() });
    const proof = await col.submit(data, action);
    clearPending(key);
    return { ok: true, id: proof && typeof proof.id === "string" ? proof.id : null, recoverable: true, replayed: retry };
  } catch (error) {
    const e = tagError(error);
    if (isRefusal(e)) {
      if (!retry) clearPending(key);
      else if (e.status !== 429) {
        // A refused retry says nothing about the first attempt, so ask kitshn what that attempt did.
        const status = await checkPendingSubmission(collectionName, opts).catch(() => null);
        if (status && status.status === "committed")
          return { ok: true, id: status.id ?? null, recoverable: true, replayed: true };
        // No row exists for this handle and the handle itself is refused (expired, or the cookie is gone).
        if (status && status.status === "unknown") clearPending(key);
      }
    }
    // Otherwise no reply arrived or the server failed: the row may exist, so the handle stays for a retry.
    return submitFailure(e, { recoverable: true, pending: readPending(key) !== null });
  }
}

/**
 * Asks kitshn what happened to the unconfirmed recoverable submission of this collection: `{ status: "none" }` when
 * nothing is pending, `{ status: "committed", id }` (and forgets the handle) when the row was created, or
 * `{ status: "unknown" }` when kitshn has no record of it yet.
 */
export async function checkPendingSubmission(collectionName, opts = {}) {
  const key = pendingKeyOf(collectionName, opts);
  const saved = readPending(key);
  if (!saved) return { status: "none" };
  const sdk = await loadKitshnSdk();
  const col = sdk ? sdk.collection(collectionName) : null;
  if (!col || typeof col.addStatus !== "function") return { status: "unknown" };
  try {
    const result = await col.addStatus(saved.action.id);
    if (result && result.status === "committed") {
      clearPending(key, saved.text);
      return { status: "committed", id: typeof result.id === "string" ? result.id : null };
    }
    return { status: "unknown" };
  } catch (error) {
    throw tagError(error);
  }
}

/** Forgets the unconfirmed submission of this collection, once the visitor has resolved it another way. */
export function forgetPendingSubmission(collectionName, opts = {}) {
  clearPending(pendingKeyOf(collectionName, opts));
}

/** Reads one row. Null without a backend; a missing row reads as `{ id, data: null, version: 0, revision: null }`. */
export async function getCollectionRow(collectionName, id) {
  const sdk = await loadKitshnSdk();
  if (!sdk) return null;
  try {
    const row = await sdk.collection(collectionName).get(id);
    return row && typeof row === "object" ? row : { id, data: null, version: 0, revision: null };
  } catch (error) {
    if (error && error.status === 404) return { id, data: null, version: 0, revision: null };
    throw tagError(error);
  }
}

/** Adds one row. With `opts.id` it is create-only: an existing id rejects with `isConflict: true` (409). */
export async function addCollectionRow(collectionName, data, opts) {
  const sdk = await requireSdk();
  try {
    return await sdk.collection(collectionName).add(data, opts && opts.id ? { id: opts.id } : undefined);
  } catch (error) {
    throw tagError(error);
  }
}

/** Lists rows of a collection. `opts` follows `kitshn.collection(name).list`. */
export async function listCollectionRows(collectionName, opts) {
  const sdk = await requireSdk();
  try {
    const res = (await sdk.collection(collectionName).list(opts)) ?? {};
    return {
      rows: Array.isArray(res.rows) ? res.rows : [],
      cursor: res.cursor ?? null,
      ...(typeof res.total === "number" ? { total: res.total } : {}),
    };
  } catch (error) {
    throw tagError(error);
  }
}

export async function patchCollectionRow(collectionName, id, patch, cond) {
  const sdk = await requireSdk();
  try {
    return await sdk.collection(collectionName).patch(id, patch, conditionOf(cond));
  } catch (error) {
    throw tagError(error);
  }
}

export async function deleteCollectionRow(collectionName, id, cond) {
  const sdk = await requireSdk();
  try {
    await sdk.collection(collectionName).delete(id, conditionOf(cond));
  } catch (error) {
    if (error && error.status === 404) return;
    throw tagError(error);
  }
}

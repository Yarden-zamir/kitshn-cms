// Bridge to the kitshn Active Site client at `/_kitshn/sdk.js`. The SDK loads once at runtime; outside a kitshn host
// (static preview, SSR, tests) every call degrades to a safe fallback instead of throwing on import.

const SDK_URL = "/_kitshn/sdk.js";

/** @type {Promise<any> | null} */
let sdkPromise = null;

/**
 * Errors raised by this module. `code` is "unavailable", "conflict", "rate_limited", "auth", "too_large",
 * "invalid", "unsupported_image" or "http".
 */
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
    if (options.sectionId !== undefined) this.sectionId = options.sectionId;
    if (options.sizeBytes !== undefined) this.sizeBytes = options.sizeBytes;
    if (options.maxBytes !== undefined) this.maxBytes = options.maxBytes;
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

const LOGOUT_PATH = "/_kitshn/logout";
const ACCESS_LOGOUT_PATH = "/cdn-cgi/access/logout";

/**
 * A same-origin path to return to: `returnTo` as a path, "/" when it points elsewhere or is not a URL, and this page
 * when it is absent.
 */
function returnPath(returnTo) {
  const here = typeof location !== "undefined" ? location : null;
  if (returnTo === undefined || returnTo === null || returnTo === "")
    return here ? here.pathname + here.search + here.hash : undefined;
  if (typeof returnTo !== "string" || /[\u0000-\u001f\u007f\\]/.test(returnTo)) return "/";
  if (!here) return /^\/(?!\/)/.test(returnTo) ? returnTo : "/";
  try {
    const url = new URL(returnTo, here.href);
    if (url.origin !== here.origin || (url.protocol !== "https:" && url.protocol !== "http:")) return "/";
    return url.pathname + url.search + url.hash;
  } catch {
    return "/";
  }
}

/** Opens `target` as a fresh page load, also when it is this page or differs from it only by its hash. */
function reopen(target) {
  const here = location.pathname + location.search;
  const hashAt = target.indexOf("#");
  const base = hashAt < 0 ? target : target.slice(0, hashAt);
  // A different document, or dropping the hash, is a full navigation by itself.
  if (base !== here || (hashAt < 0 && location.hash)) return location.assign(target);
  // A hash change alone does not load the page again.
  if (target !== here + location.hash) location.assign(target);
  location.reload();
}

/**
 * Signs the visitor out and returns them to `returnTo` (a same-origin path; default: this page). In a browser it
 * clears the kitshn and Access cookies of this host in place, checks `/_kitshn/me`, and only then opens `returnTo`,
 * so the visitor stays on the site instead of the Access logout page. A session that survives falls back to the
 * full `/_kitshn/logout` navigation.
 */
export async function logout(returnTo) {
  const target = returnPath(returnTo);
  const sdk = await loadKitshnSdk();
  if (sdk && typeof fetch === "function" && typeof location !== "undefined") {
    for (const path of [LOGOUT_PATH, ACCESS_LOGOUT_PATH]) {
      try {
        await fetch(path, { method: "GET", credentials: "include", redirect: "manual", cache: "no-store" });
      } catch {
        // The check below decides.
      }
    }
    const me = await getMe();
    if (me.available && !me.signedIn) return reopen(target);
  }
  if (sdk) return sdk.logout(target);
  if (typeof location !== "undefined") location.href = LOGOUT_PATH;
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
const HEIC_TYPES = new Set(["image/heic", "image/heif", "image/heic-sequence", "image/heif-sequence"]);
// ISO BMFF `ftyp` brands of HEIC/HEIF stills and sequences. AVIF shares `mif1`/`msf1`, so its own brands win.
const HEIC_BRANDS = new Set(["heic", "heix", "hevc", "hevx", "heim", "heis", "hevm", "hevs", "mif1", "msf1"]);
const AVIF_BRANDS = new Set(["avif", "avis"]);
const EXTENSION_TYPES = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  jfif: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  avif: "image/avif",
  gif: "image/gif",
  svg: "image/svg+xml",
  heic: "image/heic",
  heif: "image/heif",
  hif: "image/heif",
  bmp: "image/bmp",
  tif: "image/tiff",
  tiff: "image/tiff",
  dng: "image/x-adobe-dng",
  cr2: "image/x-canon-cr2",
  nef: "image/x-nikon-nef",
  arw: "image/x-sony-arw",
};
const SMALL_ENOUGH = 400 * 1024;

const extensionOf = (file) => /\.([^./\\]+)$/.exec(String(file?.name ?? ""))?.[1]?.toLowerCase() ?? "";
const typeFromName = (file) => EXTENSION_TYPES[extensionOf(file)] ?? "";

/** True when the file says it is an image by MIME type or, when the browser left the type empty, by extension. */
export function isImageFile(file) {
  if (!file) return false;
  const type = String(file.type || "").toLowerCase();
  return type.startsWith("image/") || typeFromName(file) !== "";
}

async function hasHeicBrand(file) {
  try {
    const head = typeof file.slice === "function" ? file.slice(0, 32) : file;
    if (typeof head?.arrayBuffer !== "function") return false;
    const bytes = new Uint8Array(await head.arrayBuffer()).subarray(0, 32);
    const ascii = (from) => String.fromCharCode(...bytes.subarray(from, from + 4));
    if (bytes.length < 12 || ascii(4) !== "ftyp") return false;
    const size = (bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3];
    const end = Math.min(bytes.length, size >= 16 ? size : 16);
    const brands = [ascii(8)];
    for (let at = 16; at + 4 <= end; at += 4) brands.push(ascii(at));
    if (brands.some((b) => AVIF_BRANDS.has(b))) return false;
    return brands.some((b) => HEIC_BRANDS.has(b));
  } catch {
    return false;
  }
}

/** True for HEIC/HEIF by MIME type, by `.heic`/`.heif`/`.hif` extension or by the `ftyp` brand in its first bytes. */
export async function isHeicFile(file) {
  if (!file) return false;
  const type = String(file.type || "").toLowerCase();
  if (HEIC_TYPES.has(type)) return true;
  if (HEIC_TYPES.has(typeFromName(file))) return true;
  return hasHeicBrand(file);
}

/** @type {Promise<any> | null} */
let libheifPromise = null;

// Loads the libheif WASM decoder on first use only, so visitors and ordinary uploads never download it.
function loadLibheif() {
  if (!libheifPromise) {
    libheifPromise = import("libheif-js/libheif-wasm/libheif-bundle.mjs")
      .then(async (m) => {
        const mod = m.default ?? m;
        return typeof mod === "function" ? await mod() : mod;
      })
      .catch((error) => {
        libheifPromise = null;
        throw error;
      });
  }
  return libheifPromise;
}

// Decodes HEIC/HEIF with libheif for browsers that cannot (Chrome, Firefox, Android). Returns a source already
// scaled to fit maxDim when the browser can resize while creating a bitmap.
async function decodeHeic(file, maxDim) {
  let libheif;
  try {
    libheif = await loadLibheif();
  } catch {
    return null;
  }
  let images = [];
  try {
    images = new libheif.HeifDecoder().decode(new Uint8Array(await file.arrayBuffer()));
    const image = images[0];
    if (!image) return null;
    const width = image.get_width();
    const height = image.get_height();
    if (!width || !height) return null;
    const data = new Uint8ClampedArray(width * height * 4);
    const ok = await new Promise((resolve) => image.display({ data, width, height }, (out) => resolve(Boolean(out))));
    if (!ok) return null;
    const target = fitWithin(width, height, maxDim);
    if (typeof createImageBitmap === "function" && typeof ImageData === "function") {
      try {
        const bmp = await createImageBitmap(new ImageData(data, width, height), {
          resizeWidth: target.width,
          resizeHeight: target.height,
          resizeQuality: "high",
        });
        return { source: bmp, width, height, close: () => bmp.close?.() };
      } catch {
        // Fall back to a full-size canvas below.
      }
    }
    const tmp = makeCanvas(width, height);
    const tctx = tmp && tmp.getContext("2d");
    if (!tctx || typeof ImageData !== "function") return null;
    tctx.putImageData(new ImageData(data, width, height), 0, 0);
    return {
      source: tmp,
      width,
      height,
      close: () => {
        tmp.width = 0;
        tmp.height = 0;
      },
    };
  } catch {
    return null;
  } finally {
    for (const image of images) {
      try {
        image.free?.();
      } catch {
        // Already released.
      }
    }
  }
}

const unsupportedImage = (file) =>
  new CmsError(
    `${file?.name ? `"${file.name}"` : "This image"} is in a format this browser cannot convert for the web. Save it as JPEG, PNG or WebP and upload it again.`,
    { code: "unsupported_image" },
  );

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
 * original when it is already a small web format, is animated (GIF) or vector (SVG). Converts HEIC/HEIF with a
 * lazily loaded libheif decoder when the browser cannot decode it. Throws CmsError `unsupported_image` instead of
 * returning a file browsers cannot show.
 */
export async function prepareImage(file, opts = {}) {
  const maxDim = opts.maxDim ?? 1600;
  const quality = opts.quality ?? 0.84;
  const declared = String(file.type || "").toLowerCase();
  const heic = await isHeicFile(file);
  const type = heic && !HEIC_TYPES.has(declared) ? "image/heic" : declared || typeFromName(file);
  const original = { file, width: null, height: null, processed: false };
  if (!type.startsWith("image/") || PASSTHROUGH_TYPES.has(type)) return original;
  const web = WEB_TYPES.has(type);
  const decoded = (await decodeImage(file)) ?? (heic ? await decodeHeic(file, maxDim) : null);
  if (!decoded) {
    if (web) return original;
    throw unsupportedImage(file);
  }
  try {
    const target = fitWithin(decoded.width, decoded.height, maxDim);
    const resized = target.width !== decoded.width || target.height !== decoded.height;
    if (!resized && file.size <= SMALL_ENOUGH && web)
      return { file, width: decoded.width, height: decoded.height, processed: false };
    const canvas = makeCanvas(target.width, target.height);
    const ctx = canvas && canvas.getContext("2d");
    if (!ctx) {
      if (web) return { file, width: decoded.width, height: decoded.height, processed: false };
      throw unsupportedImage(file);
    }
    const format = (await supportsWebp()) ? "image/webp" : "image/jpeg";
    ctx.imageSmoothingQuality = "high";
    // JPEG has no alpha, so paint white under transparent pixels.
    if (format === "image/jpeg") {
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, target.width, target.height);
    }
    ctx.drawImage(decoded.source, 0, 0, target.width, target.height);
    const blob = await canvasToBlob(canvas, format, quality);
    // Only a file browsers already show may stay as it is.
    if (!blob || (!resized && web && blob.size >= file.size)) {
      if (web) return { file, width: decoded.width, height: decoded.height, processed: false };
      throw unsupportedImage(file);
    }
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
  opts.onStage?.("preparing");
  const prepared = await prepareImage(file, opts);
  const filename = prepared.file.name || file.name || "photo";
  opts.onStage?.("uploading");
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

function normalizeUpload(u) {
  if (!u || typeof u !== "object" || typeof u.id !== "string" || !u.id) return null;
  return {
    id: u.id,
    src: typeof u.src === "string" ? u.src : typeof u.url === "string" ? u.url : `/_kitshn/uploads/${u.id}`,
    width: typeof u.width === "number" ? u.width : null,
    height: typeof u.height === "number" ? u.height : null,
    alt: typeof u.alt === "string" ? u.alt : "",
    filename: typeof u.filename === "string" ? u.filename : u.id,
    sizeBytes: typeof u.sizeBytes === "number" ? u.sizeBytes : null,
    contentType: typeof u.contentType === "string" ? u.contentType : null,
  };
}

function extractUploads(body) {
  const list = Array.isArray(body)
    ? body
    : body && typeof body === "object"
      ? Array.isArray(body.uploads)
        ? body.uploads
        : Array.isArray(body.items)
          ? body.items
          : Array.isArray(body.rows)
            ? body.rows
            : []
      : [];
  return list.map(normalizeUpload).filter(Boolean);
}

/**
 * Lists uploaded files on this site (`sdk.uploads.list()`, `sdk.listUploads()`, or `GET /_kitshn/uploads`),
 * distinguishing an unsupported endpoint (404/405 or missing backend) from an empty upload list.
 */
export async function listUploadsDetailed() {
  const sdk = await loadKitshnSdk();
  if (!sdk) return { supported: false, uploads: [] };
  try {
    if (sdk.uploads && typeof sdk.uploads.list === "function")
      return { supported: true, uploads: extractUploads(await sdk.uploads.list()) };
    if (typeof sdk.listUploads === "function")
      return { supported: true, uploads: extractUploads(await sdk.listUploads()) };
  } catch (error) {
    if (error && (error.status === 404 || error.status === 405)) return { supported: false, uploads: [] };
    throw tagError(error);
  }
  if (typeof fetch !== "function" || typeof location === "undefined") return { supported: false, uploads: [] };
  try {
    const res = await fetch("/_kitshn/uploads", { method: "GET", credentials: "same-origin", cache: "no-store" });
    if (res.status === 404 || res.status === 405) return { supported: false, uploads: [] };
    if (!res.ok) {
      const code = res.status === 401 || res.status === 403 ? "auth" : res.status === 429 ? "rate_limited" : "http";
      throw new CmsError(`Listing uploads failed with HTTP ${res.status}.`, { code, status: res.status });
    }
    const ct = res.headers?.get?.("content-type") ?? "";
    if (!ct.includes("json")) return { supported: false, uploads: [] };
    return { supported: true, uploads: extractUploads(await res.json()) };
  } catch (error) {
    if (error instanceof CmsError) throw error;
    return { supported: false, uploads: [] };
  }
}

/**
 * Lists uploaded files on this site (`sdk.uploads.list()`, `sdk.listUploads()`, or `GET /_kitshn/uploads`).
 * Returns an empty array when no backend answers or upload listing is unavailable.
 */
export async function listUploads() {
  try {
    const res = await listUploadsDetailed();
    return res.uploads;
  } catch (error) {
    if (error instanceof CmsError && error.code !== "unavailable") return [];
    throw error;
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

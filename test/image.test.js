// HEIC/HEIF handling in prepareImage. Browser image APIs are stubbed to behave like Chrome (no native HEIC
// decoding) or Safari (native HEIC decoding); the HEIC decoding itself runs the real libheif-js WASM build.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, test } from "node:test";

import { CmsError, isHeicFile, isImageFile, prepareImage } from "../src/client.js";

// 48×32 synthetic photo: left half red, right half blue, green rising from top to bottom.
const TINY_HEIC = readFileSync(new URL("./fixtures/tiny.heic", import.meta.url));

const ftyp = (major, ...compatible) => {
  const brands = [major, "\0\0\0\0", ...compatible].join("");
  const size = 8 + brands.length;
  return new Uint8Array([0, 0, 0, size, ...Buffer.from(`ftyp${brands}`, "latin1"), 0, 0, 0, 8]);
};

const GLOBALS = ["createImageBitmap", "ImageData", "OffscreenCanvas"];
const saved = Object.fromEntries(GLOBALS.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
afterEach(() => {
  for (const k of GLOBALS) {
    if (saved[k]) Object.defineProperty(globalThis, k, saved[k]);
    else delete globalThis[k];
  }
});

/** Installs browser image APIs. `nativeHeic` decides whether createImageBitmap(file) can decode HEIC (Safari). */
function fakeBrowser({ nativeHeic = false, encodedBytes = 100 } = {}) {
  const calls = { bitmaps: [], draws: [], encodes: [] };
  globalThis.ImageData = class ImageData {
    constructor(data, width, height) {
      Object.assign(this, { data, width, height });
    }
  };
  globalThis.createImageBitmap = async (source, opts = {}) => {
    calls.bitmaps.push({ source, opts });
    if (source instanceof globalThis.ImageData)
      return { width: opts.resizeWidth ?? source.width, height: opts.resizeHeight ?? source.height, close() {} };
    if (nativeHeic && (await isHeicFile(source))) return { width: 48, height: 32, close() {} };
    throw new Error("The source image could not be decoded.");
  };
  globalThis.OffscreenCanvas = class OffscreenCanvas {
    constructor(width, height) {
      Object.assign(this, { width, height });
    }
    getContext() {
      return {
        fillRect() {},
        putImageData() {},
        drawImage: (...args) => calls.draws.push(args),
      };
    }
    async convertToBlob({ type, quality }) {
      calls.encodes.push({ type, quality, width: this.width, height: this.height });
      return new Blob([new Uint8Array(this.width === 1 ? 1 : encodedBytes)], { type });
    }
  };
  return calls;
}

test("isHeicFile detects HEIC by MIME type, extension and ftyp brand", async () => {
  assert.equal(await isHeicFile(new File([], "a", { type: "image/heic" })), true);
  assert.equal(await isHeicFile(new File([], "a", { type: "image/heif-sequence" })), true);
  assert.equal(await isHeicFile(new File([], "IMG_0001.HEIC")), true);
  assert.equal(await isHeicFile(new File([], "IMG_0001.hif")), true);
  // Empty type, no extension: only the bytes say it is HEIC.
  assert.equal(await isHeicFile(new File([TINY_HEIC], "blob")), true);
  assert.equal(await isHeicFile(new File([ftyp("mif1", "heic")], "blob")), true);
  assert.equal(await isHeicFile(new File([ftyp("heix")], "blob")), true);
  // Mislabelled as JPEG, still HEIC inside.
  assert.equal(await isHeicFile(new File([TINY_HEIC], "photo.jpg", { type: "image/jpeg" })), true);

  // AVIF shares the mif1 brand but is not HEIC; JPEG and text are not HEIC.
  assert.equal(await isHeicFile(new File([ftyp("avif", "mif1", "miaf")], "blob")), false);
  assert.equal(await isHeicFile(new File([ftyp("mif1", "avif")], "blob")), false);
  assert.equal(await isHeicFile(new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0])], "a.jpg", { type: "image/jpeg" })), false);
  assert.equal(await isHeicFile(new File(["hello"], "notes.txt", { type: "text/plain" })), false);
  assert.equal(await isHeicFile(null), false);
});

test("isImageFile accepts image MIME types and image extensions when the type is empty", () => {
  assert.equal(isImageFile(new File([], "a.png", { type: "image/png" })), true);
  assert.equal(isImageFile(new File([], "IMG_0001.HEIC")), true);
  assert.equal(isImageFile(new File([], "photo.heif")), true);
  assert.equal(isImageFile(new File([], "notes.txt")), false);
  assert.equal(isImageFile(new File([], "report.pdf", { type: "application/pdf" })), false);
  assert.equal(isImageFile(null), false);
});

test("prepareImage converts HEIC that the browser cannot decode with libheif, to WebP", async () => {
  const calls = fakeBrowser();
  const file = new File([TINY_HEIC], "IMG_0001.HEIC");
  const prepared = await prepareImage(file);

  assert.equal(prepared.processed, true);
  assert.equal(prepared.file.type, "image/webp");
  assert.equal(prepared.file.name, "IMG_0001.webp");
  assert.deepEqual([prepared.width, prepared.height], [48, 32]);

  // libheif decoded real pixels: top-left is red with no green, top-right is blue.
  const fromPixels = calls.bitmaps.find((c) => c.source instanceof globalThis.ImageData);
  assert.ok(fromPixels, "decoded pixels went through createImageBitmap(ImageData)");
  const { data, width, height } = fromPixels.source;
  assert.deepEqual([width, height], [48, 32]);
  assert.ok(data[0] > 150 && data[1] < 60 && data[2] < 100, `top-left ${[...data.subarray(0, 4)]}`);
  const right = (width - 1) * 4;
  assert.ok(data[right] < 100 && data[right + 2] > 150, `top-right ${[...data.subarray(right, right + 4)]}`);
  assert.equal(data[3], 255);
  assert.deepEqual(calls.encodes.at(-1), { type: "image/webp", quality: 0.84, width: 48, height: 32 });
});

test("prepareImage resizes decoded HEIC while creating the bitmap", async () => {
  const calls = fakeBrowser();
  const prepared = await prepareImage(new File([TINY_HEIC], "big.heic", { type: "image/heic" }), { maxDim: 24 });
  assert.deepEqual([prepared.width, prepared.height], [24, 16]);
  const fromPixels = calls.bitmaps.find((c) => c.source instanceof globalThis.ImageData);
  assert.deepEqual(fromPixels.opts, { resizeWidth: 24, resizeHeight: 16, resizeQuality: "high" });
  assert.deepEqual(calls.draws.at(-1).slice(1), [0, 0, 24, 16]);
});

test("prepareImage never keeps raw HEIC, even when the encoded file is larger", async () => {
  fakeBrowser({ encodedBytes: TINY_HEIC.length * 10 });
  const prepared = await prepareImage(new File([TINY_HEIC], "IMG_0002.heic", { type: "image/heic" }));
  assert.equal(prepared.processed, true);
  assert.equal(prepared.file.type, "image/webp");
  assert.ok(prepared.file.size > TINY_HEIC.length);
});

test("prepareImage uses the browser's own HEIC decoder when it has one (Safari)", async () => {
  const calls = fakeBrowser({ nativeHeic: true });
  const prepared = await prepareImage(new File([TINY_HEIC], "IMG_0003.heic", { type: "image/heic" }));
  assert.equal(prepared.file.type, "image/webp");
  assert.equal(calls.bitmaps.some((c) => c.source instanceof globalThis.ImageData), false);
});

test("prepareImage rejects images it cannot convert instead of uploading them unchanged", async () => {
  fakeBrowser();
  const rejects = (file) =>
    assert.rejects(prepareImage(file), (error) => error instanceof CmsError && error.code === "unsupported_image");

  // Corrupt HEIC: right header, broken body.
  await rejects(new File([ftyp("heic", "mif1"), new Uint8Array(64)], "broken.heic", { type: "image/heic" }));
  await rejects(new File([new Uint8Array(64)], "scan.tiff", { type: "image/tiff" }));
  await rejects(new File([new Uint8Array(64)], "IMG_0004.dng"));

  // Web formats the browser could not decode still upload as they are.
  const png = new File([new Uint8Array(10)], "a.png", { type: "image/png" });
  assert.equal((await prepareImage(png)).file, png);
});

test("without a canvas to encode with, HEIC is rejected rather than uploaded raw", async () => {
  await assert.rejects(
    prepareImage(new File([TINY_HEIC], "IMG_0005.heic", { type: "image/heic" })),
    (error) => error instanceof CmsError && error.code === "unsupported_image",
  );
});

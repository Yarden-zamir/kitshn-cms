import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import {
  CmsError,
  conditionForEntry,
  conditionOf,
  deleteCollectionRow,
  fitWithin,
  getMe,
  isConflictError,
  kvDelete,
  kvGet,
  kvSet,
  listCollectionRows,
  listUploads,
  listUploadsDetailed,
  loadKitshnSdk,
  patchCollectionRow,
  prepareImage,
  setKitshnSdk,
  submitCollectionRow,
  subscribeKv,
  uploadImage,
} from "../src/client.js";
import { createMockSdk, MockKitshnError } from "./helpers/mock-sdk.js";

afterEach(() => setKitshnSdk(undefined));

test("outside a kitshn host the real /_kitshn/sdk.js import fails quietly", async () => {
  setKitshnSdk(undefined);
  assert.equal(await loadKitshnSdk(), null);
  assert.equal(await loadKitshnSdk(), null, "cached");
  const me = await getMe();
  assert.equal(me.available, false);
  assert.equal(me.canControl, false);
  assert.equal(me.signedIn, false);
  assert.equal(await kvGet("cms-manifest"), null);
  const sent = await submitCollectionRow("inquiries", { name: "A" });
  assert.equal(sent.ok, false);
  assert.equal(sent.reason, "unavailable");
  await assert.rejects(kvSet("k", 1), (e) => e instanceof CmsError && e.isUnavailable && e.code === "unavailable");
  await assert.rejects(listCollectionRows("inquiries"), (e) => e.isUnavailable);
  const stop = subscribeKv("cms-manifest", () => assert.fail("no callback without an SDK"));
  assert.equal(typeof stop, "function");
  stop();
});

test("getMe normalizes the SDK answer and survives a failing me()", async () => {
  setKitshnSdk(createMockSdk({ me: { signedIn: true, canControl: 1, name: "Noam", principalId: "p9", level: "control" } }));
  const me = await getMe();
  assert.equal(me.available, true);
  assert.equal(me.canControl, true);
  assert.equal(me.canUse, false);
  assert.equal(me.name, "Noam");
  setKitshnSdk(createMockSdk({ meError: new Error("offline") }));
  const failed = await getMe();
  assert.equal(failed.available, false);
  assert.equal(failed.error, "offline");
});

test("kv helpers pass one condition and tag 409 conflicts", async () => {
  const sdk = createMockSdk();
  setKitshnSdk(sdk);
  const missing = await kvGet("cms-sec-home");
  assert.deepEqual(missing, { value: null, version: 0, revision: null, updatedAt: null, updatedBy: null });
  const first = await kvSet("cms-sec-home", { a: 1 }, conditionForEntry(missing));
  assert.equal(first.version, 1);
  assert.match(first.revision, /^r[0-9a-f]{32}$/);
  assert.deepEqual(sdk.calls.at(-1), ["kv.set", "cms-sec-home", { ifVersion: 0 }]);

  const second = await kvSet("cms-sec-home", { a: 2 }, { ifRevision: first.revision, ifVersion: 9 });
  assert.deepEqual(sdk.calls.at(-1)[2], { ifRevision: first.revision }, "revision wins over version");

  await assert.rejects(kvSet("cms-sec-home", { a: 3 }, { ifRevision: first.revision }), (e) => {
    assert.equal(e.status, 409);
    assert.equal(e.isConflict, true);
    assert.ok(isConflictError(e));
    return true;
  });
  await assert.rejects(kvSet("cms-sec-home", { a: 3 }, { ifVersion: 0 }), (e) => e.isConflict);
  await kvDelete("cms-sec-home", { ifRevision: second.revision });
  assert.equal((await kvGet("cms-sec-home")).version, 0);
  await kvDelete("cms-sec-home", { ifVersion: 1 }); // already gone: 404 is fine
});

test("conditionOf and conditionForEntry", () => {
  assert.equal(conditionOf(undefined), undefined);
  assert.equal(conditionOf({}), undefined);
  assert.deepEqual(conditionOf({ ifVersion: 0 }), { ifVersion: 0 });
  assert.deepEqual(conditionForEntry(null), { ifVersion: 0 });
  assert.deepEqual(conditionForEntry({ version: 3, revision: "rabc" }), { ifRevision: "rabc" });
  assert.deepEqual(conditionForEntry({ version: 3, revision: null }), { ifVersion: 3 });
});

test("submitCollectionRow reports ok, rate limits and errors without throwing", async () => {
  const sdk = createMockSdk();
  setKitshnSdk(sdk);
  assert.deepEqual(await submitCollectionRow("inquiries", { name: "A" }), { ok: true, id: "row1", recoverable: false });

  const limited = new MockKitshnError(429, "Collection create limit reached.", { error: { code: "rate-limited", retryAfterSec: 60 } });
  setKitshnSdk(createMockSdk({ addError: limited }));
  const r = await submitCollectionRow("inquiries", { name: "A" });
  assert.equal(r.ok, false);
  assert.equal(r.reason, "rate_limited");
  assert.equal(r.retryAfterSec, 60);
  assert.equal(r.message, "Collection create limit reached.");

  setKitshnSdk(createMockSdk({ addError: new MockKitshnError(413, "Too large") }));
  const e = await submitCollectionRow("inquiries", { name: "A" });
  assert.deepEqual([e.ok, e.reason, e.status], [false, "error", 413]);
});

test("collection list, patch and delete pass conditions and tag conflicts", async () => {
  const sdk = createMockSdk();
  setKitshnSdk(sdk);
  await submitCollectionRow("orders", { name: "A", status: "new" });
  const { rows, cursor } = await listCollectionRows("orders", { sort: "createdAt", dir: "desc" });
  assert.equal(rows.length, 1);
  assert.equal(cursor, null);
  const row = rows[0];
  const patched = await patchCollectionRow("orders", row.id, { status: "replied" }, { ifRevision: row.revision });
  assert.equal(patched.data.status, "replied");
  await assert.rejects(patchCollectionRow("orders", row.id, { status: "archived" }, { ifRevision: row.revision }), (e) => e.isConflict);
  await deleteCollectionRow("orders", row.id, { ifRevision: patched.revision });
  assert.equal((await listCollectionRows("orders")).rows.length, 0);
});

test("subscribeKv forwards normalized entries and unsubscribes", async () => {
  const sdk = createMockSdk();
  setKitshnSdk(sdk);
  const seen = [];
  const stop = subscribeKv("cms-manifest", (entry) => seen.push(entry));
  await loadKitshnSdk();
  await new Promise((r) => setImmediate(r));
  await kvSet("cms-manifest", { version: 1, sections: [] });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].version, 1);
  stop();
  await kvSet("cms-manifest", { version: 2, sections: [] }, { ifVersion: 1 });
  assert.equal(seen.length, 1);
});

test("image helpers: fitWithin never enlarges; Node uploads the original file", async () => {
  assert.deepEqual(fitWithin(4000, 3000, 1600), { width: 1600, height: 1200 });
  assert.deepEqual(fitWithin(1200, 3000, 1600), { width: 640, height: 1600 });
  assert.deepEqual(fitWithin(800, 600, 1600), { width: 800, height: 600 });

  const file = new File([new Uint8Array(10)], "photo.png", { type: "image/png" });
  const prepared = await prepareImage(file);
  assert.equal(prepared.file, file);
  assert.equal(prepared.processed, false);
  const svg = new File(["<svg/>"], "logo.svg", { type: "image/svg+xml" });
  assert.equal((await prepareImage(svg)).file, svg);

  const sdk = createMockSdk();
  setKitshnSdk(sdk);
  const up = await uploadImage(file, { alt: "A table" });
  assert.deepEqual(up, {
    id: "up1",
    src: "/_kitshn/uploads/up1",
    width: null,
    height: null,
    alt: "A table",
    filename: "photo.png",
    sizeBytes: 10,
    contentType: "image/png",
  });
  const listed = await listUploads();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, "up1");
  assert.equal(listed[0].src, "/_kitshn/uploads/up1");
  const detailed = await listUploadsDetailed();
  assert.equal(detailed.supported, true);
  assert.equal(detailed.uploads.length, 1);

  // Empty supported list vs unsupported 404/405 vs missing SDK.
  const emptySdk = createMockSdk();
  setKitshnSdk(emptySdk);
  assert.deepEqual(await listUploadsDetailed(), { supported: true, uploads: [] });

  const unsupportedSdk = {
    ...createMockSdk(),
    uploads: {
      async list() {
        throw new MockKitshnError(404, "Not found");
      },
    },
  };
  setKitshnSdk(unsupportedSdk);
  assert.deepEqual(await listUploadsDetailed(), { supported: false, uploads: [] });
  assert.deepEqual(await listUploads(), []);

  // Without SDK, listUploads returns [] and listUploadsDetailed reports supported: false.
  setKitshnSdk(null);
  assert.deepEqual(await listUploads(), []);
  assert.deepEqual(await listUploadsDetailed(), { supported: false, uploads: [] });
});

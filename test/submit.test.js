// Recoverable public submissions: prepareAdd → keep the handle → submit, replaying the handle after a lost reply.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";

import {
  checkPendingSubmission,
  forgetPendingSubmission,
  PENDING_SUBMISSION_PREFIX,
  setKitshnSdk,
  submitCollectionRow,
} from "../src/client.js";
import { createMockSdk, MockKitshnError } from "./helpers/mock-sdk.js";

/** A sessionStorage stand-in, as in a browser tab. */
class MemoryStorage {
  map = new Map();
  getItem(k) {
    return this.map.has(k) ? this.map.get(k) : null;
  }
  setItem(k, v) {
    this.map.set(k, String(v));
  }
  removeItem(k) {
    this.map.delete(k);
  }
}

let storage;
beforeEach(() => {
  storage = new MemoryStorage();
  globalThis.sessionStorage = storage;
});
afterEach(() => {
  setKitshnSdk(undefined);
  delete globalThis.sessionStorage;
});

const order = { name: "Dana", phone: "050-1234567", items: ["bowl"] };
const key = PENDING_SUBMISSION_PREFIX + "orders";
const ops = (sdk) => sdk.calls.map((c) => c[0]).filter((c) => c.startsWith("collection."));

test("with recovery: prepareAdd, store the handle, submit, then clear it", async () => {
  const sdk = createMockSdk({ recovery: true });
  setKitshnSdk(sdk);
  let storedBeforeSubmit = null;
  const col = sdk.collection;
  sdk.collection = (name) => {
    const c = col(name);
    return { ...c, submit: (data, action) => ((storedBeforeSubmit = storage.getItem(key)), c.submit(data, action)) };
  };
  const result = await submitCollectionRow("orders", order);
  assert.deepEqual(result, { ok: true, id: "row1", recoverable: true, replayed: false });
  assert.deepEqual(ops(sdk), ["collection.prepareAdd", "collection.submit"]);
  const handle = JSON.parse(storedBeforeSubmit);
  assert.match(handle.action.id, /^a[0-9a-f]{32}$/, "the handle was stored before any data was sent");
  assert.match(handle.fingerprint, /^sha256:[0-9a-f]{64}$/);
  assert.equal(storedBeforeSubmit.includes("Dana"), false, "the visitor's data is not kept in sessionStorage");
  assert.equal(storage.getItem(key), null, "cleared on success");
  assert.equal(sdk.rows.get("orders").length, 1);
});

test("a dropped reply keeps the handle; the same submission replays it without a duplicate row", async () => {
  const sdk = createMockSdk({ recovery: true, dropReplies: 1 });
  setKitshnSdk(sdk);
  const lost = await submitCollectionRow("orders", order);
  assert.equal(lost.ok, false);
  assert.equal(lost.reason, "error");
  assert.equal(lost.pending, true);
  assert.equal(lost.recoverable, true);
  assert.notEqual(storage.getItem(key), null);
  assert.equal(sdk.rows.get("orders").length, 1, "the row landed although the reply was lost");

  // A reload (new module state, same tab storage) can ask what happened.
  assert.deepEqual(await checkPendingSubmission("orders"), { status: "committed", id: "row1" });
  assert.equal(storage.getItem(key), null, "a committed status clears the handle");
  assert.deepEqual(await checkPendingSubmission("orders"), { status: "none" });
});

test("retrying the same data after a lost reply returns the original row id", async () => {
  const sdk = createMockSdk({ recovery: true, dropReplies: 1 });
  setKitshnSdk(sdk);
  await submitCollectionRow("orders", order);
  const retry = await submitCollectionRow("orders", { ...order });
  assert.deepEqual(retry, { ok: true, id: "row1", recoverable: true, replayed: true });
  assert.equal(sdk.rows.get("orders").length, 1, "no duplicate order");
  assert.equal(ops(sdk).filter((o) => o === "collection.prepareAdd").length, 1, "the retry reused the handle");
  assert.equal(storage.getItem(key), null);
});

test("changed data after an unconfirmed attempt is a new submission with a new handle", async () => {
  const sdk = createMockSdk({ recovery: true, submitError: new TypeError("Failed to fetch") });
  setKitshnSdk(sdk);
  const first = await submitCollectionRow("orders", order);
  assert.equal(first.pending, true);
  const firstHandle = JSON.parse(storage.getItem(key)).action.id;
  const second = await submitCollectionRow("orders", { ...order, items: ["cup"] });
  assert.equal(second.pending, true);
  assert.notEqual(JSON.parse(storage.getItem(key)).action.id, firstHandle);
  assert.equal(ops(sdk).filter((o) => o === "collection.prepareAdd").length, 2);
});

test("a refused first attempt (4xx or paused) clears the handle", async () => {
  for (const error of [new MockKitshnError(400, "Invalid order"), Object.assign(new MockKitshnError(503, "Paused"), { code: "paused" })]) {
    storage.map.clear();
    setKitshnSdk(createMockSdk({ recovery: true, submitError: error }));
    const result = await submitCollectionRow("orders", order);
    assert.equal(result.ok, false);
    assert.equal(result.status, error.status);
    assert.equal(result.pending, false);
    assert.equal(storage.getItem(key), null, error.message);
  }
});

test("a server error keeps the handle; rate limiting keeps it and reports retryAfterSec", async () => {
  setKitshnSdk(createMockSdk({ recovery: true, submitError: new MockKitshnError(500, "Boom") }));
  const failed = await submitCollectionRow("orders", order);
  assert.deepEqual([failed.ok, failed.reason, failed.pending], [false, "error", true]);

  storage.map.clear();
  const limited = new MockKitshnError(429, "Slow down", { error: { retryAfterSec: 30 } });
  setKitshnSdk(createMockSdk({ recovery: true, submitError: limited }));
  const r = await submitCollectionRow("orders", order);
  assert.deepEqual([r.ok, r.reason, r.retryAfterSec], [false, "rate_limited", 30]);
});

test("a refused retry of an unknown handle (expired) clears it so the next try starts fresh", async () => {
  const sdk = createMockSdk({ recovery: true, submitError: new TypeError("Failed to fetch") });
  setKitshnSdk(sdk);
  await submitCollectionRow("orders", order);
  sdk.receipts.clear(); // kitshn forgot the handle
  const retry = await submitCollectionRow("orders", order);
  assert.equal(retry.ok, false);
  assert.equal(retry.status, 400);
  assert.equal(retry.pending, false);
  assert.equal(storage.getItem(key), null);
});

test("a second call while one is in flight is refused instead of sending twice", async () => {
  setKitshnSdk(createMockSdk({ recovery: true }));
  const [a, b] = await Promise.all([submitCollectionRow("orders", order), submitCollectionRow("orders", order)]);
  assert.equal(a.ok, true);
  assert.deepEqual([b.ok, b.reason], [false, "pending"]);
});

test("without recovery (plain HTTP preview, old SDK) or with recoverable: false it falls back to add()", async () => {
  const plain = createMockSdk(); // me() has no recovery
  setKitshnSdk(plain);
  assert.deepEqual(await submitCollectionRow("orders", order), { ok: true, id: "row1", recoverable: false });
  assert.deepEqual(ops(plain), ["collection.add"]);

  const offered = createMockSdk({ recovery: true });
  setKitshnSdk(offered);
  assert.deepEqual(await submitCollectionRow("orders", order, { recoverable: false }), { ok: true, id: "row1", recoverable: false });
  assert.deepEqual(ops(offered), ["collection.add"]);

  // An SDK without prepareAdd, even when me() offers recovery.
  const old = createMockSdk({ recovery: true });
  const col = old.collection;
  old.collection = (name) => {
    const { prepareAdd, submit, addStatus, ...rest } = col(name);
    return rest;
  };
  setKitshnSdk(old);
  assert.deepEqual(await submitCollectionRow("orders", order), { ok: true, id: "row1", recoverable: false });
  assert.equal(storage.map.size, 0);
});

test("without sessionStorage the handle lives in memory for the page", async () => {
  delete globalThis.sessionStorage;
  const sdk = createMockSdk({ recovery: true, dropReplies: 1 });
  setKitshnSdk(sdk);
  assert.equal((await submitCollectionRow("orders", order)).pending, true);
  assert.deepEqual(await submitCollectionRow("orders", order), { ok: true, id: "row1", recoverable: true, replayed: true });
  assert.equal(sdk.rows.get("orders").length, 1);
});

test("forgetPendingSubmission and a custom pendingKey", async () => {
  setKitshnSdk(createMockSdk({ recovery: true, submitError: new TypeError("Failed to fetch") }));
  await submitCollectionRow("orders", order, { pendingKey: "shop.checkout" });
  assert.notEqual(storage.getItem("shop.checkout"), null);
  assert.deepEqual(await checkPendingSubmission("orders", { pendingKey: "shop.checkout" }), { status: "unknown" });
  forgetPendingSubmission("orders", { pendingKey: "shop.checkout" });
  assert.equal(storage.getItem("shop.checkout"), null);
});

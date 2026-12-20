// The session cache of published overrides: instant paint on the next page, conditional revalidation, write-through
// on publish, and silent degradation when sessionStorage is missing, full or throwing.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";

import { setKitshnSdk } from "../src/client.js";
import { saveDraft } from "../src/drafts.js";
import {
  clearCmsCache,
  cmsCacheKey,
  hydrateCms,
  loadCmsStore,
  MANIFEST_KEY,
  readCmsCache,
  saveCmsSections,
  sectionKey,
} from "../src/hydrate.js";
import { el, FakeDocument } from "./helpers/fake-dom.js";
import { createMockSdk, seed, seedRow } from "./helpers/mock-sdk.js";

const KV_CACHE = "kcms:cache:v1:kv";

class MockSessionStorage {
  constructor() {
    this.map = new Map();
    this.calls = [];
  }
  getItem(k) {
    this.calls.push(["get", k]);
    return this.map.has(k) ? this.map.get(k) : null;
  }
  setItem(k, v) {
    this.calls.push(["set", k]);
    this.map.set(k, String(v));
  }
  removeItem(k) {
    this.calls.push(["remove", k]);
    this.map.delete(k);
  }
}

const original = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
/** @type {MockSessionStorage} */
let session;

function installStorage(value) {
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, get: () => value });
}

beforeEach(() => {
  session = new MockSessionStorage();
  installStorage(session);
});

afterEach(() => {
  setKitshnSdk(undefined);
  delete globalThis.__kitshnCms;
  if (original) Object.defineProperty(globalThis, "sessionStorage", original);
  else delete globalThis.sessionStorage;
});

const defaults = {
  home: { en: { welcomeTitle: "Welcome" } },
  site: { phone: "050-0000000" },
};

/** A fresh page with the built-in defaults in its HTML. */
function page() {
  const doc = new FakeDocument();
  const title = el(doc, "h1", { "data-cms-text": "home:en.welcomeTitle" }, "Welcome");
  const phone = el(doc, "span", { "data-cms-text": "site:phone" }, "050-0000000");
  doc.body.append(title, phone);
  return { doc, title, phone };
}

function published(sdk, sections) {
  const keys = {};
  for (const [id, [key, value]] of Object.entries(sections)) {
    seed(sdk, key, value);
    keys[id] = key;
  }
  seed(sdk, MANIFEST_KEY, { version: 1, sections: keys });
}

/** Holds manifest reads until `release()`, to observe what the page shows before revalidation. */
function gateManifest(sdk) {
  let release;
  const gate = new Promise((r) => (release = r));
  const kv = sdk.kv.bind(sdk);
  sdk.kv = (key) => {
    const handle = kv(key);
    if (key !== MANIFEST_KEY) return handle;
    return { ...handle, get: async () => (await gate, handle.get()) };
  };
  return () => release();
}

const sectionReads = (sdk) => sdk.calls.filter((c) => c[0] === "kv.get" && c[1] !== MANIFEST_KEY).map((c) => c[1]);

test("cmsCacheKey is scoped to the storage backend", () => {
  assert.equal(cmsCacheKey(undefined), KV_CACHE);
  assert.equal(cmsCacheKey({ kind: "kv" }), KV_CACHE);
  assert.equal(cmsCacheKey({ kind: "collection" }), "kcms:cache:v1:col:cms");
  assert.equal(cmsCacheKey({ kind: "collection", collection: "pages" }), "kcms:cache:v1:col:pages");
});

test("the next page paints cached overrides before the manifest answers and reads no section when nothing changed", async () => {
  const sdk = createMockSdk();
  published(sdk, { home: ["cms-sec-home-k1", { en: { welcomeTitle: "Hello" } }], site: ["cms-sec-site-k1", { phone: "052" }] });
  setKitshnSdk(sdk);

  const first = page();
  await hydrateCms({ defaults, root: first.doc });
  assert.equal(first.title.textContent, "Hello");
  assert.deepEqual(sectionReads(sdk).sort(), ["cms-sec-home-k1", "cms-sec-site-k1"]);
  const stored = JSON.parse(session.map.get(KV_CACHE));
  assert.deepEqual(Object.keys(stored).sort(), ["manifest", "manifestRevision", "manifestVersion", "overrides", "savedAt"]);
  assert.deepEqual(stored.overrides, { home: { en: { welcomeTitle: "Hello" } }, site: { phone: "052" } });

  sdk.calls.length = 0;
  const release = gateManifest(sdk);
  const second = page();
  const reasons = [];
  const pending = hydrateCms({ defaults, root: second.doc, onHydrate: (_store, ctx) => reasons.push(ctx.reason) });
  assert.equal(second.title.textContent, "Hello", "painted synchronously, before any request");
  assert.equal(second.phone.textContent, "052");
  assert.deepEqual(reasons, ["cache"]);
  release();
  const runtime = await pending;
  assert.deepEqual(sdk.calls.map((c) => c[1]), [MANIFEST_KEY], "one manifest read, no section reads");
  assert.deepEqual(reasons, ["cache"], "the same overrides are not patched twice");
  assert.equal(runtime.store.home.en.welcomeTitle, "Hello");
  assert.equal(runtime.result.versions.home, 1);
});

test("only the section whose immutable key changed is fetched", async () => {
  const sdk = createMockSdk();
  published(sdk, { home: ["cms-sec-home-k1", { en: { welcomeTitle: "Hello" } }], site: ["cms-sec-site-k1", { phone: "052" }] });
  setKitshnSdk(sdk);
  await hydrateCms({ defaults, root: page().doc });

  // Another tab publishes a new home entry.
  seed(sdk, "cms-sec-home-k2", { en: { welcomeTitle: "Updated" } });
  seed(sdk, MANIFEST_KEY, { version: 2, sections: { home: "cms-sec-home-k2", site: "cms-sec-site-k1" } });
  sdk.calls.length = 0;
  const next = page();
  const patched = [];
  const pending = hydrateCms({ defaults, root: next.doc, onHydrate: (_s, ctx) => patched.push(ctx.reason) });
  assert.equal(next.title.textContent, "Hello", "the cached value shows first");
  await pending;
  assert.deepEqual(sectionReads(sdk), ["cms-sec-home-k2"]);
  assert.equal(next.title.textContent, "Updated");
  assert.equal(next.phone.textContent, "052");
  assert.deepEqual(patched, ["cache", "load"]);
  assert.deepEqual(readCmsCache().manifest.sections, { home: "cms-sec-home-k2", site: "cms-sec-site-k1" });
  assert.deepEqual(readCmsCache().overrides.home, { en: { welcomeTitle: "Updated" } });
});

test("a legacy mutable key is always read again", async () => {
  const sdk = createMockSdk();
  seed(sdk, MANIFEST_KEY, { version: 1, sections: ["home"] });
  seed(sdk, sectionKey("home"), { en: { welcomeTitle: "Legacy" } });
  setKitshnSdk(sdk);
  await hydrateCms({ defaults, root: page().doc });
  seed(sdk, sectionKey("home"), { en: { welcomeTitle: "Changed in place" } });
  sdk.calls.length = 0;
  const next = page();
  await hydrateCms({ defaults, root: next.doc });
  assert.deepEqual(sectionReads(sdk), ["cms-sec-home"]);
  assert.equal(next.title.textContent, "Changed in place");
});

for (const [name, reset] of [
  ["emptied", (sdk) => seed(sdk, MANIFEST_KEY, { version: 2, sections: {} })],
  ["deleted", (sdk) => sdk.kvStore.delete(MANIFEST_KEY)],
]) {
  test(`a manifest ${name} on the server clears the cache and puts the defaults back`, async () => {
    const sdk = createMockSdk();
    published(sdk, { home: ["cms-sec-home-k1", { en: { welcomeTitle: "Hello" } }] });
    setKitshnSdk(sdk);
    await hydrateCms({ defaults, root: page().doc });
    assert.ok(session.map.has(KV_CACHE));

    reset(sdk);
    const next = page();
    const pending = hydrateCms({ defaults, root: next.doc });
    assert.equal(next.title.textContent, "Hello");
    await pending;
    assert.equal(next.title.textContent, "Welcome", "reverted to the defaults");
    assert.equal(session.map.has(KV_CACHE), false);
    assert.equal(readCmsCache(), null);
  });
}

test("a failed revalidation keeps the cached paint and the cache", async () => {
  const sdk = createMockSdk();
  published(sdk, { home: ["cms-sec-home-k1", { en: { welcomeTitle: "Hello" } }] });
  setKitshnSdk(sdk);
  await hydrateCms({ defaults, root: page().doc });
  const before = session.map.get(KV_CACHE);

  setKitshnSdk(createMockSdk({ failKeys: [MANIFEST_KEY] }));
  const next = page();
  const runtime = await hydrateCms({ defaults, root: next.doc });
  assert.equal(runtime.result.errors.length, 1);
  assert.equal(next.title.textContent, "Hello", "offline: the cached content stays");
  assert.equal(session.map.get(KV_CACHE), before);
});

test("saveCmsSections writes through, so the next page shows the edit at once and reads no section", async () => {
  const sdk = createMockSdk();
  published(sdk, { home: ["cms-sec-home-k1", { en: { welcomeTitle: "Hello" } }], site: ["cms-sec-site-k1", { phone: "052" }] });
  setKitshnSdk(sdk);
  const meta = await loadCmsStore({ defaults }, { allSections: true });
  assert.ok(session.map.has(KV_CACHE), "the editor's load fills the cache too");

  const saved = await saveCmsSections([{ sectionId: "home", value: { en: { welcomeTitle: "Edited" } } }], meta);
  const cached = readCmsCache();
  assert.equal(cached.manifestRevision, saved.manifestRevision);
  assert.equal(cached.manifestVersion, saved.manifestVersion);
  assert.deepEqual(cached.manifest.sections, saved.manifest.sections);
  assert.deepEqual(cached.overrides, { home: { en: { welcomeTitle: "Edited" } }, site: { phone: "052" } });

  sdk.calls.length = 0;
  const release = gateManifest(sdk);
  const next = page();
  const pending = hydrateCms({ defaults, root: next.doc });
  assert.equal(next.title.textContent, "Edited");
  release();
  await pending;
  assert.deepEqual(sectionReads(sdk), []);

  // A reset of every section removes the entry.
  await saveCmsSections([{ sectionId: "home", reset: true }, { sectionId: "site", reset: true }], saved);
  assert.equal(session.map.has(KV_CACHE), false);
});

test("a publish the cache cannot cover completely removes the entry instead of caching a partial store", async () => {
  const sdk = createMockSdk();
  published(sdk, { home: ["cms-sec-home-k1", { en: { welcomeTitle: "Hello" } }], site: ["cms-sec-site-k1", { phone: "052" }] });
  setKitshnSdk(sdk);
  const meta = await loadCmsStore({ defaults, cache: false }, { allSections: true });
  // A stale entry from an older manifest names another site key.
  session.setItem(KV_CACHE, JSON.stringify({ manifest: { version: 0, sections: { site: "cms-sec-site-old" } }, overrides: { site: { phone: "old" } } }));
  await saveCmsSections([{ sectionId: "home", value: { en: { welcomeTitle: "Edited" } } }], meta);
  assert.equal(session.map.has(KV_CACHE), false);
});

test("cache: false never touches sessionStorage", async () => {
  const sdk = createMockSdk();
  published(sdk, { home: ["cms-sec-home-k1", { en: { welcomeTitle: "Hello" } }] });
  setKitshnSdk(sdk);
  const config = { defaults, cache: false };
  const runtime = await hydrateCms({ ...config, root: page().doc });
  await runtime.refresh();
  const meta = await loadCmsStore(config, { allSections: true });
  await saveCmsSections([{ sectionId: "home", value: { en: { welcomeTitle: "x" } } }], meta, { cache: false });
  assert.deepEqual(session.calls, []);
});

test("previews and drafts are never cached", async () => {
  const sdk = createMockSdk();
  published(sdk, { home: ["cms-sec-home-k1", { en: { welcomeTitle: "Hello" } }] });
  setKitshnSdk(sdk);
  const runtime = await hydrateCms({ defaults, root: page().doc });
  const before = session.map.get(KV_CACHE);
  runtime.apply({ ...runtime.store, home: { en: { welcomeTitle: "Draft" } } });
  assert.equal(session.map.get(KV_CACHE), before);
});

test("runtime.refresh updates the cache, and removes it when the refresh fails", async () => {
  const sdk = createMockSdk();
  setKitshnSdk(sdk);
  const doc = page();
  const runtime = await hydrateCms({ defaults, root: doc.doc });
  assert.equal(session.map.has(KV_CACHE), false, "nothing published, nothing cached");

  published(sdk, { home: ["cms-sec-home-k1", { en: { welcomeTitle: "Live" } }] });
  await runtime.refresh();
  assert.equal(doc.title.textContent, "Live");
  assert.deepEqual(readCmsCache().overrides, { home: { en: { welcomeTitle: "Live" } } });

  seed(sdk, "cms-sec-home-k2", { en: { welcomeTitle: "Newer" } });
  seed(sdk, MANIFEST_KEY, { version: 2, sections: { home: "cms-sec-home-k2" } });
  setKitshnSdk(createMockSdk({ failKeys: [MANIFEST_KEY] }));
  await runtime.refresh();
  assert.equal(session.map.has(KV_CACHE), false);
});

test("the collection backend caches under its own key and reuses unchanged rows", async () => {
  const storage = { kind: "collection", collection: "cms" };
  const sdk = createMockSdk();
  seedRow(sdk, "cms", "sec-home-k1", { sectionId: "home", value: { en: { welcomeTitle: "Row" } } });
  seedRow(sdk, "cms", "manifest", { version: 1, sections: { home: "sec-home-k1" } });
  setKitshnSdk(sdk);
  await hydrateCms({ defaults, storage, root: page().doc });
  assert.ok(session.map.has("kcms:cache:v1:col:cms"));
  assert.equal(session.map.has(KV_CACHE), false);

  sdk.calls.length = 0;
  const next = page();
  const pending = hydrateCms({ defaults, storage, root: next.doc });
  assert.equal(next.title.textContent, "Row");
  await pending;
  assert.deepEqual(sdk.calls.map((c) => c.slice(0, 3)), [["collection.get", "cms", "manifest"]]);
  clearCmsCache(storage);
  assert.equal(session.map.has("kcms:cache:v1:col:cms"), false);
});

test("a corrupt or foreign entry is ignored and removed", async () => {
  session.setItem(KV_CACHE, "{not json");
  assert.equal(readCmsCache(), null);
  assert.equal(session.map.has(KV_CACHE), false);
  session.setItem(KV_CACHE, JSON.stringify({ manifest: { sections: { a: "k" } }, overrides: { b: 1 } }));
  assert.equal(readCmsCache(), null, "overrides the manifest does not name are dropped");
  session.setItem(KV_CACHE, '{"manifest":{"sections":{"a":"k-1"}},"overrides":{"a":{"x":1},"__proto__":{"polluted":true}}}');
  const entry = readCmsCache();
  assert.deepEqual(entry.overrides, { a: { x: 1 } });
  assert.equal(Object.getPrototypeOf(entry.overrides), Object.prototype);
  assert.equal({}.polluted, undefined);
});

for (const [name, install] of [
  ["absent", () => installStorage(undefined)],
  ["throws on access", () => Object.defineProperty(globalThis, "sessionStorage", { configurable: true, get: () => { throw new Error("SecurityError"); } })],
  [
    "throws on every call",
    () =>
      installStorage({
        getItem() { throw new Error("denied"); },
        setItem() { throw new Error("QuotaExceededError"); },
        removeItem() { throw new Error("denied"); },
      }),
  ],
]) {
  test(`hydrateCms and saveCmsSections work when sessionStorage ${name}`, async () => {
    install();
    const sdk = createMockSdk();
    published(sdk, { home: ["cms-sec-home-k1", { en: { welcomeTitle: "Hello" } }] });
    setKitshnSdk(sdk);
    const doc = page();
    const runtime = await hydrateCms({ defaults, root: doc.doc });
    assert.equal(doc.title.textContent, "Hello");
    const saved = await saveCmsSections([{ sectionId: "home", value: { en: { welcomeTitle: "Saved" } } }], runtime.result);
    assert.match(saved.manifest.sections.home, /^cms-sec-home-/);
    await runtime.refresh();
    assert.equal(doc.title.textContent, "Saved");
    assert.equal(readCmsCache(), null);
    clearCmsCache();
  });
}

test("a full sessionStorage drops the stale entry instead of keeping it", async () => {
  const sdk = createMockSdk();
  published(sdk, { home: ["cms-sec-home-k1", { en: { welcomeTitle: "Hello" } }] });
  setKitshnSdk(sdk);
  await hydrateCms({ defaults, root: page().doc });
  assert.ok(session.map.has(KV_CACHE));
  session.setItem = () => {
    throw new Error("QuotaExceededError");
  };
  seed(sdk, "cms-sec-home-k2", { en: { welcomeTitle: "Too big to cache" } });
  seed(sdk, MANIFEST_KEY, { version: 2, sections: { home: "cms-sec-home-k2" } });
  await loadCmsStore({ defaults });
  assert.equal(session.map.has(KV_CACHE), false);
});

test("builtManifest skips all section fetches and DOM patches when live immutable keys match", async () => {
  const sdk = createMockSdk();
  const storage = { kind: "collection", collection: "cms" };
  seedRow(sdk, "cms", "manifest", { version: 1, updatedAt: "2026-12-20T00:00:00Z", sections: { home: "sec-home-1a-aaaa", site: "sec-site-1a-bbbb" } });
  seedRow(sdk, "cms", "sec-home-1a-aaaa", { sectionId: "home", value: { en: { welcomeTitle: "Baked Title" } } });
  seedRow(sdk, "cms", "sec-site-1a-bbbb", { sectionId: "site", value: { phone: "050-1111111" } });
  setKitshnSdk(sdk);

  let hydratedCalls = 0;
  const doc = page();
  doc.title.textContent = "Baked Title";
  const builtManifest = { version: 1, sections: { home: "sec-home-1a-aaaa", site: "sec-site-1a-bbbb" } };
  const rt = await hydrateCms({
    defaults: { home: { en: { welcomeTitle: "" } }, site: { phone: "" } },
    storage,
    builtManifest,
    root: doc.doc,
    onHydrate() {
      hydratedCalls++;
    },
  });
  assert.equal(rt.result.builtMatch, true);
  assert.equal(hydratedCalls, 0, "onHydrate must not run when static HTML already matches builtManifest");
  assert.equal(doc.title.textContent, "Baked Title", "baked HTML text must stay untouched");
  const reads = sdk.calls.filter((c) => c[0] === "collection.get").map((c) => c[2]);
  assert.deepEqual(reads, ["manifest"], "only manifest should be read when builtManifest matches");

  // Once any section changes live, builtManifest fast-path falls through and fetches the live sections.
  sdk.calls.length = 0;
  seedRow(sdk, "cms", "sec-home-2b-cccc", { sectionId: "home", value: { en: { welcomeTitle: "Live Edit" } } });
  seedRow(sdk, "cms", "manifest", { version: 2, updatedAt: "2026-12-20T01:00:00Z", sections: { home: "sec-home-2b-cccc", site: "sec-site-1a-bbbb" } });
  const rt2 = await hydrateCms({
    defaults: { home: { en: { welcomeTitle: "" } }, site: { phone: "" } },
    storage,
    builtManifest,
    root: doc.doc,
    onHydrate() {
      hydratedCalls++;
    },
  });
  assert.equal(rt2.result.builtMatch, undefined);
  assert.equal(doc.title.textContent, "Live Edit");
  assert.ok(hydratedCalls > 0);

  // allSections (Studio/editor) always bypasses builtManifest to load real revisions.
  sdk.calls.length = 0;
  seedRow(sdk, "cms", "manifest", { version: 1, updatedAt: "2026-12-20T00:00:00Z", sections: { home: "sec-home-1a-aaaa", site: "sec-site-1a-bbbb" } });
  const editorLoad = await loadCmsStore({ defaults, storage, builtManifest }, { allSections: true });
  assert.equal(editorLoad.builtMatch, undefined);
  assert.equal(editorLoad.store.home.en.welcomeTitle, "Baked Title");
});

// ---------------------------------------------------------------------------------------------------------------
// builtManifest: the fast path never paints the defaults over the baked HTML or newer content.

const COL = { kind: "collection", collection: "cms" };
const COL_CACHE = "kcms:cache:v1:col:cms";
/** Empty structural defaults, as `createEmptyStore` derives them: painting them blanks the page. */
const emptyDefaults = { home: { en: { welcomeTitle: "" } }, site: { phone: "" } };

function publishRows(sdk, version, sections) {
  const keys = {};
  for (const [id, [key, value]] of Object.entries(sections)) {
    seedRow(sdk, "cms", key, { sectionId: id, value });
    keys[id] = key;
  }
  seedRow(sdk, "cms", "manifest", { version, updatedAt: `2026-12-20T0${version}:00:00Z`, sections: keys });
  return { version, sections: keys };
}

const rowReads = (sdk) => sdk.calls.filter((c) => c[0] === "collection.get" && c[2] !== "manifest").map((c) => c[2]);

/** Collects `kcms:hydrated` details from a global `document` for the duration of `fn`. */
async function withHydratedEvents(fn) {
  const prev = Object.getOwnPropertyDescriptor(globalThis, "document");
  const target = new EventTarget();
  const details = [];
  target.addEventListener("kcms:hydrated", (e) => details.push(/** @type {CustomEvent} */ (e).detail));
  Object.defineProperty(globalThis, "document", { configurable: true, writable: true, value: target });
  try {
    return await fn(details);
  } finally {
    if (prev) Object.defineProperty(globalThis, "document", prev);
    else delete globalThis.document;
  }
}

test("builtManifest: a tab that cached an older publish repaints the live content instead of blanking it", async () => {
  const sdk = createMockSdk();
  setKitshnSdk(sdk);
  publishRows(sdk, 2, { home: ["sec-home-v2", { en: { welcomeTitle: "V2 Title" } }], site: ["sec-site-v2", { phone: "052-2" }] });
  await hydrateCms({ defaults: emptyDefaults, storage: COL, root: page().doc });
  assert.equal(readCmsCache(COL).overrides.home.en.welcomeTitle, "V2 Title");

  // v3 is published and deployed: the new build bakes v3 into the HTML and passes the v3 manifest.
  const v3 = publishRows(sdk, 3, { home: ["sec-home-v3", { en: { welcomeTitle: "V3 Title" } }], site: ["sec-site-v2", { phone: "052-2" }] });
  const p = page();
  p.title.textContent = "V3 Title";
  p.phone.textContent = "052-2";
  sdk.calls.length = 0;
  const rt = await hydrateCms({ defaults: emptyDefaults, storage: COL, builtManifest: v3, root: p.doc });
  assert.equal(rt.builtMatch, false, "a stale cached paint disables the build match");
  assert.equal(p.title.textContent, "V3 Title", "never blanked to the empty default");
  assert.equal(p.phone.textContent, "052-2");
  assert.deepEqual(rowReads(sdk), ["sec-home-v3"], "only the changed section is read; the unchanged one comes from the cache");
  assert.equal(rt.store.home.en.welcomeTitle, "V3 Title");
  assert.equal(readCmsCache(COL).overrides.home.en.welcomeTitle, "V3 Title", "the cache now holds v3");

  // The same tab on the next page: the cache now matches the build, so the fast path applies again.
  sdk.calls.length = 0;
  const next = page();
  next.title.textContent = "V3 Title";
  next.phone.textContent = "052-2";
  const rt2 = await hydrateCms({ defaults: emptyDefaults, storage: COL, builtManifest: v3, root: next.doc });
  assert.equal(rt2.builtMatch, true);
  assert.deepEqual(rowReads(sdk), []);
  assert.equal(next.title.textContent, "V3 Title");
});

test("builtManifest: a cached section the live manifest dropped takes the normal read and returns to its default", async () => {
  const sdk = createMockSdk();
  setKitshnSdk(sdk);
  const v1 = publishRows(sdk, 1, { home: ["sec-home-v1", { en: { welcomeTitle: "V1 Title" } }] });
  // The cache holds a publish the live manifest no longer names (a section that is gone).
  publishRows(sdk, 2, { home: ["sec-home-v1", { en: { welcomeTitle: "V1 Title" } }], site: ["sec-site-v2", { phone: "052-2" }] });
  await hydrateCms({ defaults: emptyDefaults, storage: COL, root: page().doc });
  seedRow(sdk, "cms", "manifest", { version: 3, sections: v1.sections });
  const p = page();
  p.title.textContent = "V1 Title";
  const rt = await hydrateCms({ defaults: { ...emptyDefaults, site: { phone: "050-0000000" } }, storage: COL, builtManifest: v1, root: p.doc });
  assert.equal(rt.builtMatch, false);
  assert.equal(p.title.textContent, "V1 Title");
  assert.equal(p.phone.textContent, "050-0000000", "the cached section the server dropped goes back to its default");
});

test("builtManifest: runtime.refresh() reads the real content and never paints the defaults", async () => {
  const sdk = createMockSdk();
  setKitshnSdk(sdk);
  const v1 = publishRows(sdk, 1, { home: ["sec-home-v1", { en: { welcomeTitle: "Baked Title" } }], site: ["sec-site-v1", { phone: "052-1" }] });
  const p = page();
  p.title.textContent = "Baked Title";
  p.phone.textContent = "052-1";
  const rt = await hydrateCms({ defaults: emptyDefaults, storage: COL, builtManifest: v1, cache: false, root: p.doc });
  assert.equal(rt.builtMatch, true);
  sdk.calls.length = 0;
  const next = await rt.refresh();
  assert.equal(next.builtMatch, undefined);
  assert.equal(rt.builtMatch, false);
  assert.deepEqual(rowReads(sdk).sort(), ["sec-home-v1", "sec-site-v1"]);
  assert.equal(p.title.textContent, "Baked Title");
  assert.equal(p.phone.textContent, "052-1");
  assert.equal(rt.store.home.en.welcomeTitle, "Baked Title");
});

test("builtManifest: runtime.refresh() on a ?draft= page keeps the draft and the live content", async () => {
  const savedLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
  const sdk = createMockSdk();
  setKitshnSdk(sdk);
  try {
    const v1 = publishRows(sdk, 1, { home: ["sec-home-v1", { en: { welcomeTitle: "Live Title" } }], site: ["sec-site-v1", { phone: "052-1" }] });
    const config = { defaults: emptyDefaults, sections: [{ id: "home", fields: [] }, { id: "site", fields: [] }], storage: COL, builtManifest: v1 };
    await saveDraft(config, { id: "spring", title: "Spring", sections: { home: { en: { welcomeTitle: "Draft Title" } } } });
    Object.defineProperty(globalThis, "location", { value: new URL("https://site.example/?draft=spring"), configurable: true, writable: true });
    const p = page();
    p.title.textContent = "Live Title";
    p.phone.textContent = "052-1";
    const rt = await hydrateCms({ ...config, root: p.doc });
    assert.equal(rt.builtMatch, false, "a draft view never takes the build fast path");
    assert.equal(p.title.textContent, "Draft Title");
    assert.equal(p.phone.textContent, "052-1");
    await rt.refresh();
    assert.equal(p.title.textContent, "Draft Title");
    assert.equal(p.phone.textContent, "052-1", "refresh never paints the empty defaults");
  } finally {
    if (savedLocation) Object.defineProperty(globalThis, "location", savedLocation);
    else delete globalThis.location;
  }
});

test("builtManifest: builtContent fills runtime.store, and kcms:hydrated carries builtMatch", async () => {
  const sdk = createMockSdk();
  setKitshnSdk(sdk);
  const v1 = publishRows(sdk, 1, { home: ["sec-home-v1", { en: { welcomeTitle: "Baked Title" } }], site: ["sec-site-v1", { phone: "052-1" }] });
  const builtContent = { home: { en: { welcomeTitle: "Baked Title" } }, site: { phone: "052-1" } };

  await withHydratedEvents(async (details) => {
    const p = page();
    p.title.textContent = "Baked Title";
    let hydrated = 0;
    const rt = await hydrateCms({ defaults: emptyDefaults, storage: COL, builtManifest: v1, builtContent, root: p.doc, onHydrate: () => hydrated++ });
    assert.equal(rt.builtMatch, true);
    assert.equal(rt.result.hasOverrides, true);
    assert.equal(rt.store.home.en.welcomeTitle, "Baked Title");
    assert.equal(rt.store.site.phone, "052-1");
    assert.deepEqual(rt.result.overrides, builtContent);
    assert.notEqual(rt.result.overrides.home, builtContent.home, "a copy, not the caller's object");
    assert.equal(hydrated, 0, "the baked page is not patched");
    assert.deepEqual(rowReads(sdk), []);
    assert.deepEqual(details.map((d) => [d.reason, d.builtMatch]), [["load", true]]);
  });

  // Without builtContent the store holds only the defaults, and nothing paints them.
  await withHydratedEvents(async (details) => {
    const p = page();
    p.title.textContent = "Baked Title";
    p.phone.textContent = "052-1";
    const rt = await hydrateCms({ defaults: emptyDefaults, storage: COL, builtManifest: v1, cache: false, root: p.doc });
    assert.equal(rt.builtMatch, true);
    assert.equal(rt.store.home.en.welcomeTitle, "");
    assert.equal(p.title.textContent, "Baked Title");
    assert.equal(p.phone.textContent, "052-1");
    assert.deepEqual(details.map((d) => [d.reason, d.builtMatch]), [["load", true]]);
    await rt.refresh();
    assert.deepEqual(details.map((d) => [d.reason, d.builtMatch]), [["load", true], ["live", false]]);
    assert.equal(p.title.textContent, "Baked Title");
  });

  // builtContent that misses a live section cannot stand in for the reads.
  const partial = await loadCmsStore({ defaults: emptyDefaults, storage: COL, builtManifest: v1, builtContent: { home: builtContent.home }, cache: false });
  assert.equal(partial.builtMatch, undefined);
  assert.equal(partial.store.site.phone, "052-1");
});

test("builtManifest: cache: false still takes the build match", async () => {
  const sdk = createMockSdk();
  setKitshnSdk(sdk);
  const v1 = publishRows(sdk, 1, { home: ["sec-home-v1", { en: { welcomeTitle: "Baked Title" } }] });
  const p = page();
  p.title.textContent = "Baked Title";
  const rt = await hydrateCms({ defaults: emptyDefaults, storage: COL, builtManifest: v1, cache: false, root: p.doc });
  assert.equal(rt.builtMatch, true);
  assert.equal(rt.result.builtMatch, true);
  assert.deepEqual(rowReads(sdk), []);
  assert.equal(p.title.textContent, "Baked Title");
  assert.equal(session.map.has(COL_CACHE), false, "cache: false writes nothing");
});

test("builtManifest: a section reset after the build is patched back to its defaults unless authoritative", async () => {
  for (const authoritative of [false, true]) {
    const sdk = createMockSdk();
    setKitshnSdk(sdk);
    session.map.clear();
    const built = publishRows(sdk, 1, { home: ["sec-home-v1", { en: { welcomeTitle: "Baked Title" } }], site: ["sec-site-v1", { phone: "052-1" }] });
    // An editor resets `home` after the deploy: the manifest no longer names it.
    seedRow(sdk, "cms", "manifest", { version: 2, sections: { site: "sec-site-v1" } });
    const p = page();
    p.title.textContent = "Baked Title";
    p.phone.textContent = "052-1";
    const rt = await hydrateCms({ defaults, storage: COL, builtManifest: built, authoritative, root: p.doc });
    assert.equal(rt.builtMatch, false);
    assert.equal(p.title.textContent, authoritative ? "Baked Title" : "Welcome", `authoritative: ${authoritative}`);
    assert.equal(p.phone.textContent, "052-1");
    setKitshnSdk(undefined);
  }
});

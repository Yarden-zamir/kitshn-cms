// The collection-backed store: a `cms` collection whose rules keep writes at `control`, with immutable section rows
// and one manifest row swapped by a conditional write.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { setKitshnSdk } from "../src/client.js";
import {
  clearCmsCache,
  DEFAULT_CMS_COLLECTION,
  hydrateCms,
  loadCmsStore,
  MANIFEST_ROW_ID,
  newSectionKey,
  resolveStorage,
  saveCmsSections,
} from "../src/hydrate.js";
import { el, FakeDocument } from "./helpers/fake-dom.js";
import { createMockSdk, MockKitshnError, seedRow } from "./helpers/mock-sdk.js";

afterEach(() => {
  setKitshnSdk(undefined);
  delete globalThis.__kitshnCms;
  // Node 22+ has a process-wide sessionStorage: keep the published-content cache from leaking between tests.
  clearCmsCache({ kind: "kv" });
  clearCmsCache({ kind: "collection", collection: "cms" });
});

const storage = { kind: "collection", collection: "cms" };
const defaults = {
  home: { title: "Welcome", intro: "Static" },
  site: { phone: "050-0000000" },
  shop: { items: [] },
};
const ids = (sdk) => (sdk.rows.get("cms") ?? []).map((r) => r.id).sort();
const manifestRow = (sdk) => (sdk.rows.get("cms") ?? []).find((r) => r.id === MANIFEST_ROW_ID);

test("resolveStorage defaults to KV and validates a collection name", () => {
  assert.deepEqual(resolveStorage(undefined), { kind: "kv" });
  assert.deepEqual(resolveStorage({ kind: "kv" }), { kind: "kv" });
  assert.deepEqual(resolveStorage({ kind: "collection" }), { kind: "collection", collection: DEFAULT_CMS_COLLECTION });
  assert.deepEqual(resolveStorage(storage), storage);
  assert.throws(() => resolveStorage({ kind: "collection", collection: "Bad Name" }), (e) => e.code === "invalid");
  assert.throws(() => resolveStorage({ kind: "s3" }), (e) => e.code === "invalid");
  const key = newSectionKey("galleries.items/ü", storage);
  assert.match(key, /^sec-galleries_items_-[a-z0-9]+-[a-z0-9]+$/);
  assert.ok(key.length <= 64, "fits kitshn's row id limit");
  assert.ok(newSectionKey("x".repeat(200), storage).length <= 64);
  assert.notEqual(newSectionKey("home", storage), newSectionKey("home", storage));
});

test("an invalid storage is reported by loadCmsStore and refused by saveCmsSections", async () => {
  setKitshnSdk(createMockSdk());
  const result = await loadCmsStore({ defaults, storage: { kind: "collection", collection: "Nope!" } });
  assert.equal(result.errors[0].key, "storage");
  assert.deepEqual(result.store, defaults);
  await assert.rejects(saveCmsSections([{ sectionId: "home", value: {} }], result, { storage: { kind: "nope" } }), (e) => e.code === "invalid");
});

test("collection store: reads the manifest row and the rows it names, never KV", async () => {
  const sdk = createMockSdk();
  seedRow(sdk, "cms", MANIFEST_ROW_ID, { version: 3, updatedAt: "2026-12-01T00:00:00Z", sections: { home: "sec-home-a1" } });
  seedRow(sdk, "cms", "sec-home-a1", { sectionId: "home", value: { title: "Published" } });
  seedRow(sdk, "cms", "sec-site-zz", { sectionId: "site", value: { phone: "unreferenced" } });
  setKitshnSdk(sdk);
  const result = await loadCmsStore({ defaults, storage });
  assert.deepEqual(sdk.calls, [
    ["collection.get", "cms", MANIFEST_ROW_ID],
    ["collection.get", "cms", "sec-home-a1"],
  ]);
  assert.deepEqual(result.storage, storage);
  assert.equal(result.store.home.title, "Published");
  assert.equal(result.store.home.intro, "Static", "objects merge over defaults");
  assert.equal(result.store.site.phone, "050-0000000", "a row the manifest does not name is ignored");
  assert.equal(result.manifestVersion, 1);
  assert.equal(result.manifest.version, 3);
  assert.match(result.manifestRevision, /^r/);
});

test("collection store: no manifest row reads as defaults, one request", async () => {
  const sdk = createMockSdk();
  setKitshnSdk(sdk);
  const result = await loadCmsStore({ defaults, storage });
  assert.deepEqual(sdk.calls, [["collection.get", "cms", MANIFEST_ROW_ID]]);
  assert.equal(result.available, true);
  assert.equal(result.manifestVersion, 0);
  assert.deepEqual(result.store, defaults);
});

test("collection store: the first publish creates the manifest row create-only", async () => {
  const sdk = createMockSdk();
  setKitshnSdk(sdk);
  const meta = await loadCmsStore({ defaults, storage }, { allSections: true });
  sdk.calls.length = 0;
  const saved = await saveCmsSections([{ sectionId: "home", value: { title: "First" } }], meta);
  const key = saved.manifest.sections.home;
  assert.match(key, /^sec-home-/);
  assert.deepEqual(
    sdk.calls.map((c) => [c[0], c[3]?.id]),
    [
      ["collection.add", key],
      ["collection.add", MANIFEST_ROW_ID],
    ],
  );
  assert.deepEqual(sdk.calls[0][2], { sectionId: "home", value: { title: "First" } });
  assert.deepEqual(manifestRow(sdk).data.sections, { home: key });
  assert.equal(saved.manifestVersion, 1);
  assert.equal(saved.manifestRevision, manifestRow(sdk).revision);

  // A second first-publish from a stale tab conflicts on the existing manifest row and cleans up after itself.
  await assert.rejects(saveCmsSections([{ sectionId: "site", value: { phone: "1" } }], meta), (e) => e.isConflict);
  assert.deepEqual(ids(sdk), [key, MANIFEST_ROW_ID].sort());
});

test("collection store: a multi-section publish writes new rows, swaps the manifest with ifRevision, then retires the old rows", async () => {
  const sdk = createMockSdk();
  seedRow(sdk, "cms", MANIFEST_ROW_ID, { version: 7, updatedAt: "t", sections: { home: "sec-home-old", site: "sec-site-old", shop: "sec-shop-old" } });
  seedRow(sdk, "cms", "sec-home-old", { sectionId: "home", value: { title: "Old home" } });
  seedRow(sdk, "cms", "sec-site-old", { sectionId: "site", value: { phone: "old" } });
  seedRow(sdk, "cms", "sec-shop-old", { sectionId: "shop", value: { items: [1] } });
  setKitshnSdk(sdk);
  const meta = await loadCmsStore({ defaults, storage }, { allSections: true });
  const before = manifestRow(sdk);
  sdk.calls.length = 0;

  const saved = await saveCmsSections(
    [
      { sectionId: "home", value: { title: "New home" } },
      { sectionId: "site", value: { phone: "new" } },
      { sectionId: "shop", reset: true },
    ],
    meta,
  );
  const { home, site } = saved.manifest.sections;
  assert.deepEqual(Object.keys(saved.manifest.sections), ["home", "site"]);
  assert.deepEqual(
    sdk.calls.map((c) => [c[0], c[0] === "collection.add" ? c[3].id : c[2]]),
    [
      ["collection.add", home],
      ["collection.add", site],
      ["collection.patch", MANIFEST_ROW_ID],
      ["collection.delete", "sec-home-old"],
      ["collection.delete", "sec-site-old"],
      ["collection.delete", "sec-shop-old"],
    ],
    "new rows first, one manifest swap, then cleanup",
  );
  const patch = sdk.calls[2];
  assert.deepEqual(patch[4], { ifRevision: before.revision }, "the swap is conditional on the read manifest");
  assert.deepEqual(patch[3].sections, { home, site, shop: null }, "the reset section is removed by the merge patch");
  assert.deepEqual(manifestRow(sdk).data, saved.manifest);
  assert.equal(saved.manifest.version, 8);
  assert.deepEqual(saved.written, ["home", "site", "shop"]);
  assert.deepEqual(saved.retired, ["sec-home-old", "sec-site-old", "sec-shop-old"]);
  assert.deepEqual(ids(sdk), [home, MANIFEST_ROW_ID, site].sort());

  const reread = await loadCmsStore({ defaults, storage });
  assert.equal(reread.store.home.title, "New home");
  assert.equal(reread.store.site.phone, "new");
  assert.deepEqual(reread.store.shop, { items: [] }, "the reset section is back to defaults");
});

test("collection store: a failure mid-publish leaves the previous manifest and rows untouched", async () => {
  let failSite = true;
  const sdk = createMockSdk({
    intercept(op, _name, id) {
      if (failSite && op === "add" && id?.startsWith("sec-site-")) throw new MockKitshnError(500, "Storage hiccup");
    },
  });
  seedRow(sdk, "cms", MANIFEST_ROW_ID, { version: 2, updatedAt: "t", sections: { home: "sec-home-old" } });
  seedRow(sdk, "cms", "sec-home-old", { sectionId: "home", value: { title: "Old" } });
  setKitshnSdk(sdk);
  const meta = await loadCmsStore({ defaults, storage }, { allSections: true });
  const before = structuredClone(manifestRow(sdk));

  await assert.rejects(
    saveCmsSections(
      [
        { sectionId: "home", value: { title: "Half" } },
        { sectionId: "site", value: { phone: "x" } },
      ],
      meta,
    ),
    (e) => {
      assert.equal(e.status, 500);
      assert.deepEqual(e.savedMeta.manifest, meta.manifest, "the meta to keep is the one before the publish");
      assert.equal(e.savedMeta.manifestRevision, meta.manifestRevision);
      return true;
    },
  );
  assert.deepEqual(manifestRow(sdk), before, "the manifest row did not change");
  assert.deepEqual(ids(sdk), [MANIFEST_ROW_ID, "sec-home-old"], "the new home row was removed; the old one stays");
  assert.equal((await loadCmsStore({ defaults, storage })).store.home.title, "Old", "readers still see the old version");

  // The same meta publishes once the backend recovers.
  failSite = false;
  const saved = await saveCmsSections([{ sectionId: "home", value: { title: "Whole" } }], meta);
  assert.equal((await loadCmsStore({ defaults, storage })).store.home.title, "Whole");
  assert.deepEqual(ids(sdk), [MANIFEST_ROW_ID, saved.manifest.sections.home].sort());
});

test("collection store: a stale manifest conflicts on ifRevision and the other editor's version stays", async () => {
  const sdk = createMockSdk();
  seedRow(sdk, "cms", MANIFEST_ROW_ID, { version: 1, updatedAt: "t", sections: {} });
  setKitshnSdk(sdk);
  const mine = await loadCmsStore({ defaults, storage }, { allSections: true });
  const theirs = await loadCmsStore({ defaults, storage }, { allSections: true });
  const published = await saveCmsSections([{ sectionId: "home", value: { title: "Theirs" } }], theirs);

  await assert.rejects(saveCmsSections([{ sectionId: "home", value: { title: "Mine" } }], mine), (e) => {
    assert.equal(e.isConflict, true);
    assert.equal(e.status, 409);
    assert.deepEqual(e.orphaned, []);
    return true;
  });
  assert.deepEqual(manifestRow(sdk).data, published.manifest);
  assert.deepEqual(ids(sdk), [MANIFEST_ROW_ID, published.manifest.sections.home].sort(), "my refused row was removed");
  assert.equal((await loadCmsStore({ defaults, storage })).store.home.title, "Theirs");
});

test("collection store: after a lost manifest reply the new rows are kept, never deleted", async () => {
  const sdk = createMockSdk();
  seedRow(sdk, "cms", MANIFEST_ROW_ID, { version: 1, updatedAt: "t", sections: { home: "sec-home-old" } });
  seedRow(sdk, "cms", "sec-home-old", { sectionId: "home", value: { title: "Old" } });
  const collection = sdk.collection;
  sdk.collection = (name) => {
    const col = collection(name);
    return {
      ...col,
      async patch(...args) {
        await col.patch(...args);
        throw new TypeError("Failed to fetch");
      },
    };
  };
  setKitshnSdk(sdk);
  const meta = await loadCmsStore({ defaults, storage }, { allSections: true });
  let orphaned;
  await assert.rejects(saveCmsSections([{ sectionId: "home", value: { title: "Maybe" } }], meta), (e) => {
    orphaned = e.orphaned;
    return e instanceof TypeError;
  });
  assert.equal(orphaned.length, 1);
  // The swap did land: the row it names must still exist, so readers see the new version.
  assert.deepEqual(manifestRow(sdk).data.sections, { home: orphaned[0] });
  sdk.collection = collection;
  assert.equal((await loadCmsStore({ defaults, storage })).store.home.title, "Maybe");
});

test("collection store: a failed cleanup does not fail the publish", async () => {
  const sdk = createMockSdk({
    intercept(op, _name, id) {
      if (op === "delete" && id === "sec-home-old") throw new MockKitshnError(503, "Busy");
    },
  });
  seedRow(sdk, "cms", MANIFEST_ROW_ID, { version: 1, updatedAt: "t", sections: { home: "sec-home-old" } });
  seedRow(sdk, "cms", "sec-home-old", { sectionId: "home", value: { title: "Old" } });
  setKitshnSdk(sdk);
  const meta = await loadCmsStore({ defaults, storage }, { allSections: true });
  const saved = await saveCmsSections([{ sectionId: "home", value: { title: "New" } }], meta);
  assert.deepEqual(saved.retired, []);
  assert.deepEqual(saved.cleanupFailed, ["sec-home-old"]);
  assert.equal((await loadCmsStore({ defaults, storage })).store.home.title, "New");
});

test("collection store: resetting the only section empties the manifest and deletes its row", async () => {
  const sdk = createMockSdk();
  seedRow(sdk, "cms", MANIFEST_ROW_ID, { version: 5, updatedAt: "t", sections: { site: "sec-site-old" } });
  seedRow(sdk, "cms", "sec-site-old", { sectionId: "site", value: { phone: "052" } });
  setKitshnSdk(sdk);
  const meta = await loadCmsStore({ defaults, storage }, { allSections: true });
  assert.equal(meta.store.site.phone, "052");
  const saved = await saveCmsSections([{ sectionId: "site", reset: true }], meta);
  assert.deepEqual(saved.manifest.sections, {});
  assert.deepEqual(manifestRow(sdk).data.sections, {});
  assert.deepEqual(ids(sdk), [MANIFEST_ROW_ID]);
  assert.equal(saved.versions.site, 0);
  assert.equal((await loadCmsStore({ defaults, storage })).store.site.phone, "050-0000000");
});

test("a reader that loses a race with cleanup re-reads the newer manifest once", async () => {
  const sdk = createMockSdk();
  seedRow(sdk, "cms", MANIFEST_ROW_ID, { version: 1, updatedAt: "t", sections: { home: "sec-home-old" } });
  seedRow(sdk, "cms", "sec-home-old", { sectionId: "home", value: { title: "Old" } });
  setKitshnSdk(sdk);
  const editor = await loadCmsStore({ defaults, storage }, { allSections: true });
  // The reader got the old manifest; the publish and its cleanup finish before it reads the section row.
  const collection = sdk.collection;
  let raced = false;
  sdk.collection = (name) => {
    const col = collection(name);
    return {
      ...col,
      async get(id) {
        if (id === "sec-home-old" && !raced) {
          raced = true;
          sdk.collection = collection;
          await saveCmsSections([{ sectionId: "home", value: { title: "New" } }], editor);
        }
        return col.get(id);
      },
    };
  };
  const reader = await loadCmsStore({ defaults, storage });
  assert.equal(raced, true);
  assert.equal(reader.store.home.title, "New");
  assert.deepEqual(reader.errors, []);
});

test("collection store: live editors follow the manifest row; visitors open no socket", async () => {
  const sdk = createMockSdk({ me: { signedIn: false, canControl: false } });
  seedRow(sdk, "cms", MANIFEST_ROW_ID, { version: 1, updatedAt: "t", sections: {} });
  setKitshnSdk(sdk);
  const doc = new FakeDocument();
  const h1 = el(doc, "h1", { "data-cms-text": "home:title" }, "Static");
  doc.body.append(h1);
  await hydrateCms({ defaults, root: doc, storage, live: true });
  await new Promise((r) => setImmediate(r));
  assert.equal(sdk.calls.filter((c) => c[0].endsWith("subscribe")).length, 0);

  sdk.setMe({ signedIn: true, canControl: true, name: "Owner" });
  const runtime = await hydrateCms({ defaults, root: doc, storage, live: true });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(sdk.calls.filter((c) => c[0].endsWith("subscribe")), [["collection.subscribe", "cms"]]);
  await saveCmsSections([{ sectionId: "home", value: { title: "From another tab" } }], runtime.result);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(h1.textContent, "From another tab");
  runtime.stop();
});

test("the editor session publishes and resets through the collection store", async () => {
  const { createCmsSession } = await import("../src/editor.js");
  const sdk = createMockSdk();
  seedRow(sdk, "cms", MANIFEST_ROW_ID, { version: 1, updatedAt: "t", sections: ["site"] });
  setKitshnSdk(sdk);
  const session = createCmsSession({ defaults, storage, sections: [{ id: "home", fields: [] }, { id: "site", fields: [] }] });
  await session.ensureLoaded();
  assert.equal(session.hasOverride("site"), true, "a legacy array manifest still marks published sections");
  assert.equal(session.hasOverride("home"), false);

  session.set("home", "title", "Edited");
  assert.equal(await session.save(), true, session.status.error ?? "");
  assert.equal(session.hasOverride("home"), true);
  const key = session.meta.manifest.sections.home;
  assert.equal(sdk.rows.get("cms").find((r) => r.id === key).data.value.title, "Edited");

  session.resetSection("home");
  assert.equal(await session.save(), true, session.status.error ?? "");
  assert.equal(session.hasOverride("home"), false);
  assert.equal(sdk.rows.get("cms").some((r) => r.id === key), false, "the reset section's row is gone");
});

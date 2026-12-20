import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { setKitshnSdk } from "../src/client.js";
import { saveDraft } from "../src/drafts.js";
import { createCmsSession } from "../src/editor.js";
import { clearCmsCache } from "../src/hydrate.js";
import { isDirty } from "../src/state.js";
import { createMockSdk, MockKitshnError, seedRow } from "./helpers/mock-sdk.js";

const savedLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
const savedDocument = Object.getOwnPropertyDescriptor(globalThis, "document");

function restoreGlobals() {
  if (savedLocation) Object.defineProperty(globalThis, "location", savedLocation);
  else delete globalThis.location;
  if (savedDocument) Object.defineProperty(globalThis, "document", savedDocument);
  else delete globalThis.document;
}

afterEach(() => {
  setKitshnSdk(undefined);
  delete globalThis.__kitshnCms;
  restoreGlobals();
  clearCmsCache({ kind: "kv" });
  clearCmsCache({ kind: "collection", collection: "cms" });
});

const storage = { kind: "collection", collection: "cms" };
const defaults = { home: { en: { title: "Live Title" } } };
const sections = [{ id: "home", fields: [{ key: "en", type: "object", fields: [{ key: "title", type: "text" }] }] }];
const config = { defaults, sections, storage };

test("createCmsSession: saveAsNewDraft preserves dirty state until switchDraft, syncDraftMeta keeps unsaved edits, savingKind distinguishes draft vs live, destroy cleans document listeners", async () => {
  const docListeners = new Map();
  globalThis.document = {
    documentElement: { getAttribute: () => "en" },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
    querySelectorAll: () => [],
  };

  const sdk = createMockSdk();
  setKitshnSdk(sdk);
  const session = createCmsSession(config);
  assert.equal(docListeners.get("kcms:remote-change")?.size, 1);
  assert.equal(docListeners.get("kcms:hydrated")?.size, 1);

  await session.ensureLoaded();
  session.set("home", "en.title", "Unsaved Draft Title");
  assert.equal(isDirty(session.state), true);

  const seenSavingKinds = [];
  session.subscribe((ev) => {
    if (ev.type === "status" && session.status.saving) seenSavingKinds.push(session.status.savingKind);
  });

  // saveAsNewDraft uses savingKind "draft" and does NOT clear dirty state on live store prematurely.
  const created = await session.saveAsNewDraft({ id: "spring", title: "Spring", includeCurrentEdits: true });
  assert.equal(created.ok, true);
  assert.equal(isDirty(session.state), true, "dirty state preserved until context switches");
  assert.ok(seenSavingKinds.includes("draft"));

  // switchDraft loads the new draft cleanly as base.
  await session.switchDraft("spring");
  assert.equal(session.draftId, "spring");
  assert.equal(isDirty(session.state), false);
  assert.equal(session.state.current.home.en.title, "Unsaved Draft Title");

  // Make an unsaved edit inside the draft, then syncDraftMeta -> metadata updates without losing unsaved edit!
  session.set("home", "en.title", "In-progress edit");
  assert.equal(isDirty(session.state), true);
  const updatedMeta = await saveDraft(config, {
    id: "spring",
    title: "Spring Renamed",
    code: { previewUrl: "https://pr-7.example.com/" },
    expectedRevision: session.draft.revision,
  });
  session.syncDraftMeta(updatedMeta);
  assert.equal(session.draft.title, "Spring Renamed");
  assert.equal(session.draft.code.previewUrl, "https://pr-7.example.com/");
  assert.equal(session.state.current.home.en.title, "In-progress edit", "unsaved edits preserved");
  assert.equal(isDirty(session.state), true);

  // Switch back to live and publish -> savingKind is "live".
  session.discard();
  await session.switchDraft(null);
  session.set("home", "en.title", "Published Live");
  assert.equal(await session.save(), true);
  assert.ok(seenSavingKinds.includes("live"));

  // destroy() removes both document listeners.
  session.destroy();
  assert.equal(docListeners.get("kcms:remote-change")?.size, 0);
  assert.equal(docListeners.get("kcms:hydrated")?.size, 0);
});

test("createCmsSession.refreshDrafts uses Promise.allSettled to survive partial failure and surface draftsError", async () => {
  const baseSdk = createMockSdk();
  seedRow(baseSdk, "cms_submissions", "sub-1", {
    draftId: "spring",
    title: "Agent Proposal",
    sections: { home: { en: { title: "Proposed" } } },
  });
  const failingDraftsSdk = {
    ...baseSdk,
    collection(name) {
      const col = baseSdk.collection(name);
      if (name === "cms_drafts") {
        return {
          ...col,
          async list() {
            throw new MockKitshnError(500, "Drafts database offline");
          },
        };
      }
      return col;
    },
  };
  setKitshnSdk(failingDraftsSdk);

  const session = createCmsSession(config);
  await session.refreshDrafts();
  assert.equal(session.draftsError, "Drafts database offline");
  assert.equal(session.submissions.length, 1, "submissions still loaded despite drafts list failure");

  // Once drafts recovers, draftsError clears.
  setKitshnSdk(baseSdk);
  await session.refreshDrafts();
  assert.equal(session.draftsError, null);

  // Non-404 listSubmissions failure also surfaces in draftsError instead of being swallowed.
  const failingSubsSdk = {
    ...baseSdk,
    collection(name) {
      const col = baseSdk.collection(name);
      if (name === "cms_submissions") {
        return {
          ...col,
          async list() {
            throw new MockKitshnError(500, "Submissions offline");
          },
        };
      }
      return col;
    },
  };
  setKitshnSdk(failingSubsSdk);
  await session.refreshDrafts();
  assert.equal(session.draftsError, "Submissions offline");
  session.destroy();
});

test("createCmsSession tracks 401/403 authExpired, errorKind and sessionStorage dirty-draft autosave recovery", async () => {
  const prevStorage = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  const mem = new Map();
  Object.defineProperty(globalThis, "sessionStorage", {
    configurable: true,
    writable: true,
    value: {
      getItem: (k) => (mem.has(k) ? mem.get(k) : null),
      setItem: (k, v) => mem.set(k, String(v)),
      removeItem: (k) => mem.delete(k),
    },
  });

  try {
    const baseSdk = createMockSdk();
    let failMode = null;
    const wrappedSdk = {
      ...baseSdk,
      collection(name) {
        const col = baseSdk.collection(name);
        return {
          ...col,
          async add(...args) {
            if (failMode === "401") throw new MockKitshnError(401, "Unauthorized");
            if (failMode === "500") throw new MockKitshnError(500, "Server exploded");
            return col.add(...args);
          },
          async patch(...args) {
            if (failMode === "401") throw new MockKitshnError(401, "Unauthorized");
            if (failMode === "500") throw new MockKitshnError(500, "Server exploded");
            return col.patch(...args);
          },
        };
      },
      async upload(...args) {
        if (failMode === "403") throw new MockKitshnError(403, "Forbidden");
        return baseSdk.upload(...args);
      },
    };
    setKitshnSdk(wrappedSdk);

    const session = createCmsSession(config);
    await session.ensureLoaded();
    session.set("home", "en.title", "Unsaved Precious Edit");

    // 401 on live save -> sets authExpired, errorKind "live", preserves dirty edits, flushes autosave!
    failMode = "401";
    assert.equal(await session.save(), false);
    assert.equal(session.status.authExpired, true);
    assert.equal(session.status.errorKind, "live");
    assert.equal(isDirty(session.state), true);

    // 401 on saveAsNewDraft -> returns isAuthError: true and sets authExpired.
    const draftCreate = await session.saveAsNewDraft({ id: "my-draft", title: "My Draft", includeCurrentEdits: true });
    assert.equal(draftCreate.ok, false);
    assert.equal(draftCreate.isAuthError, true);
    assert.equal(session.status.authExpired, true);

    // 500 on saveAsNewDraft -> sets errorKind "draft" (not "live")!
    failMode = "500";
    const draftErr = await session.saveAsNewDraft({ id: "my-draft", title: "My Draft", includeCurrentEdits: true });
    assert.equal(draftErr.ok, false);
    assert.equal(session.status.errorKind, "draft");

    // 403 on uploadImage -> sets authExpired = true.
    failMode = "403";
    await assert.rejects(() => session.uploadImage(new File(["x"], "a.png", { type: "image/png" })));
    assert.equal(session.status.authExpired, true);
    session.destroy();

    // Fresh session loads -> detects autosave snapshot in sessionStorage and offers restore/discard!
    failMode = null;
    const session2 = createCmsSession(config);
    await session2.ensureLoaded();
    assert.equal(session2.status.hasRestorableDraft, true);
    assert.equal(session2.restorableDraft?.current?.home?.en?.title, "Unsaved Precious Edit");
    assert.equal(session2.restoreAutosave(), true);
    assert.equal(session2.state.current.home.en.title, "Unsaved Precious Edit");
    assert.equal(session2.status.hasRestorableDraft, false);

    // Successful save clears autosave snapshot so next load is clean!
    assert.equal(await session2.save(), true);
    assert.equal(session2.status.authExpired, false);
    session2.destroy();

    const session3 = createCmsSession(config);
    await session3.ensureLoaded();
    assert.equal(session3.status.hasRestorableDraft, false);
    session3.destroy();
  } finally {
    if (prevStorage) Object.defineProperty(globalThis, "sessionStorage", prevStorage);
    else delete globalThis.sessionStorage;
  }
});

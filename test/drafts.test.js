import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { setKitshnSdk } from "../src/client.js";
import {
  applySubmission,
  collectReferencedUploadIds,
  deleteDraft,
  dismissSubmission,
  draftRowId,
  draftUrl,
  getActiveDraftId,
  isValidDraftId,
  listDrafts,
  listSubmissions,
  loadDraft,
  newDraftSectionKey,
  publishDraft,
  rewriteUploadUrls,
  sanitizeOrigin,
  sanitizePreviewUrl,
  saveDraft,
  slugifyDraftId,
} from "../src/drafts.js";
import {
  clearCmsCache,
  hydrateCms,
  loadCmsStore,
  MANIFEST_ROW_ID,
  MAX_SECTION_BYTES,
  readCmsCache,
  saveCmsSections,
} from "../src/hydrate.js";
import { el, FakeDocument } from "./helpers/fake-dom.js";
import { createMockSdk, seedRow } from "./helpers/mock-sdk.js";

const savedLocation = Object.getOwnPropertyDescriptor(globalThis, "location");

function restoreLocation() {
  if (savedLocation) Object.defineProperty(globalThis, "location", savedLocation);
  else delete globalThis.location;
}

afterEach(() => {
  setKitshnSdk(undefined);
  delete globalThis.__kitshnCms;
  restoreLocation();
  clearCmsCache({ kind: "kv" });
  clearCmsCache({ kind: "collection", collection: "cms" });
});

const storage = { kind: "collection", collection: "cms" };
const defaults = {
  home: { en: { welcomeTitle: "Live Welcome", intro: ["A"] }, he: { welcomeTitle: "ברוכים הבאים" } },
  site: { phone: "050-0000000" },
};
const sections = [
  { id: "home", fields: [] },
  { id: "site", fields: [] },
];
const config = { defaults, sections, storage };

test("slugifyDraftId, isValidDraftId, draftRowId and newDraftSectionKey", () => {
  assert.equal(slugifyDraftId("Spring Launch 2026!"), "spring-launch-2026");
  assert.equal(slugifyDraftId("  ---Café__Menu---  "), "cafe-menu");
  assert.equal(slugifyDraftId("שלום עולם"), "");
  const heYear1 = slugifyDraftId("עדכון קיץ 2026");
  const heYear2 = slugifyDraftId("עדכון חורף 2026");
  assert.match(heYear1, /^draft-2026-[a-z0-9]+$/);
  assert.equal(isValidDraftId(heYear1), true);
  assert.notEqual(heYear1, heYear2, "numeric-only slugs get a unique suffix so they don't collide");
  assert.equal(slugifyDraftId("a".repeat(60)).length, 40);
  assert.equal(isValidDraftId("spring-launch"), true);
  assert.equal(isValidDraftId("Bad_Slug"), false);
  assert.equal(isValidDraftId("-leading"), false);
  assert.equal(isValidDraftId("a".repeat(41)), false);
  assert.equal(draftRowId("spring-launch"), "draft-spring-launch");
  assert.throws(() => draftRowId("NOPE!"), (e) => e.code === "invalid");

  const key = newDraftSectionKey("spring-launch-with-a-very-long-name-1234", "galleries.items/extra");
  assert.match(key, /^dsec-[A-Za-z0-9_-]+$/);
  assert.ok(key.length <= 64, `row id length ${key.length} fits kitshn 64-char cap`);
  assert.notEqual(newDraftSectionKey("spring", "home"), newDraftSectionKey("spring", "home"));
});

test("sanitizePreviewUrl and sanitizeOrigin allow only https or local 127.0.0.1/localhost", () => {
  assert.equal(sanitizePreviewUrl("https://pr-12.example.com/about?x=1"), "https://pr-12.example.com/about?x=1");
  assert.equal(sanitizePreviewUrl("http://127.0.0.1:4174/"), "http://127.0.0.1:4174/");
  assert.equal(sanitizePreviewUrl("http://localhost:4174/preview"), "http://localhost:4174/preview");
  assert.equal(sanitizePreviewUrl("http://example.com/"), null);
  assert.equal(sanitizePreviewUrl("javascript:alert(1)"), null);
  assert.equal(sanitizePreviewUrl("data:text/html,hi"), null);
  assert.equal(sanitizePreviewUrl("https://user:pass@example.com/"), null);
  assert.equal(sanitizePreviewUrl("*"), null);
  assert.equal(sanitizeOrigin("*"), null);
  assert.equal(sanitizeOrigin("https://site.example.com/admin/"), "https://site.example.com");
  assert.equal(sanitizeOrigin("http://127.0.0.1:4173/examples/"), "http://127.0.0.1:4173");
  assert.equal(sanitizeOrigin("http://evil.example/"), null);
});

test("getActiveDraftId and draftUrl handle query params cleanly", () => {
  assert.equal(getActiveDraftId("?draft=spring-launch&lang=he"), "spring-launch");
  assert.equal(getActiveDraftId("?draft=INVALID!"), null);
  assert.equal(getActiveDraftId("?lang=he"), null);
  assert.equal(getActiveDraftId("?preview=beta-1", "preview"), "beta-1");

  assert.equal(draftUrl("spring-launch", "https://site.example/about?lang=he#top"), "https://site.example/about?lang=he&draft=spring-launch#top");
  assert.equal(draftUrl(null, "https://site.example/about?lang=he&draft=spring-launch#top"), "https://site.example/about?lang=he#top");
  assert.equal(draftUrl("spring-launch", "/examples/?lang=he"), "/examples/?lang=he&draft=spring-launch");
  assert.equal(draftUrl(null, "/examples/?draft=spring-launch&lang=he"), "/examples/?lang=he");
});

test("rewriteUploadUrls is pure and immutable, and collectReferencedUploadIds finds all upload ids", () => {
  const input = {
    home: {
      cover: { src: "/_kitshn/uploads/u-cover-1", alt: "Cover" },
      staticImg: "/examples/img/photo1.svg",
      external: "https://cdn.example/pic.jpg",
      gallery: [
        { src: "/_kitshn/uploads/u-gal-2" },
        { src: "https://prod.example/_kitshn/uploads/u-gal-3?w=800" },
      ],
    },
  };
  const rewritten = rewriteUploadUrls(input, "https://prod.example");
  assert.equal(input.home.cover.src, "/_kitshn/uploads/u-cover-1", "input not mutated");
  assert.equal(rewritten.home.cover.src, "https://prod.example/_kitshn/uploads/u-cover-1");
  assert.equal(rewritten.home.staticImg, "/examples/img/photo1.svg");
  assert.equal(rewritten.home.external, "https://cdn.example/pic.jpg");
  assert.equal(rewritten.home.gallery[0].src, "https://prod.example/_kitshn/uploads/u-gal-2");
  assert.equal(rewritten.home.gallery[1].src, "https://prod.example/_kitshn/uploads/u-gal-3?w=800");
  assert.equal(rewriteUploadUrls(input, "javascript:alert(1)"), input);

  const ids = collectReferencedUploadIds([input, { other: { url: "http://127.0.0.1:4173/_kitshn/uploads/u-draft-4" } }]);
  assert.deepEqual([...ids].sort(), ["u-cover-1", "u-draft-4", "u-gal-2", "u-gal-3"]);
});

test("saveDraft, listDrafts, loadDraft, metadata-only updates, large sections and deleteDraft", async () => {
  const sdk = createMockSdk();
  setKitshnSdk(sdk);

  // Create draft with a ~175 KiB section (must fit comfortably under 240 KiB cap).
  const bigItems = Array.from({ length: 1200 }, (_, i) => ({
    id: `biz-${i}`,
    name: `Business number ${i}`,
    description: "Long realistic directory description text for testing large section payloads under kitshn 256 KiB limit.",
  }));
  const created = await saveDraft(config, {
    id: "spring-launch",
    title: "Spring Launch",
    baseRevision: "r00000000000000000000000000000001",
    code: { branch: "redesign/spring", pullRequest: 14, previewUrl: "https://pr-14.example.com/" },
    sections: {
      home: { en: { welcomeTitle: "Spring Edition" } },
      directory: { items: bigItems },
    },
    createOnly: true,
  });
  assert.equal(created.created, true);
  assert.equal(created.id, "spring-launch");
  assert.equal(created.title, "Spring Launch");
  assert.match(created.sectionKeys.home, /^dsec-spring-launch-home-/);
  assert.match(created.sectionKeys.directory, /^dsec-spring-launch-directory-/);

  // Create a second draft.
  await saveDraft(config, {
    id: "winter-sale",
    title: "Winter Sale",
    sections: { site: { phone: "052-9999999" } },
    createOnly: true,
  });

  // listDrafts filters strictly to draft-* rows (ignores dsec-* rows).
  const allRows = sdk.rows.get("cms_drafts");
  assert.ok(allRows.some((r) => r.id.startsWith("dsec-")), "dsec-* rows stored in cms_drafts");
  const list = await listDrafts(config);
  assert.equal(list.length, 2);
  assert.deepEqual(list.map((d) => d.id).sort(), ["spring-launch", "winter-sale"]);

  // Metadata-only update does NOT rewrite untouched dsec-* rows.
  const prevHomeKey = created.sectionKeys.home;
  const prevDirKey = created.sectionKeys.directory;
  sdk.calls.length = 0;
  const metaOnly = await saveDraft(config, {
    id: "spring-launch",
    title: "Spring Launch v2",
    code: { previewUrl: "http://127.0.0.1:4174/" },
    expectedRevision: created.revision,
  });
  assert.equal(metaOnly.title, "Spring Launch v2");
  assert.deepEqual(metaOnly.code, { previewUrl: "http://127.0.0.1:4174/" }, "removed code fields are cleared");
  assert.equal(metaOnly.sectionKeys.home, prevHomeKey);
  assert.equal(metaOnly.sectionKeys.directory, prevDirKey);
  assert.equal(sdk.calls.filter((c) => c[0] === "collection.add").length, 0, "no new dsec rows written");

  // Updating one section replaces only its dsec-* row and retires the old one.
  const updated = await saveDraft(config, {
    id: "spring-launch",
    sections: { home: { en: { welcomeTitle: "Spring Edition Updated" } } },
    expectedRevision: metaOnly.revision,
  });
  assert.notEqual(updated.sectionKeys.home, prevHomeKey);
  assert.equal(updated.sectionKeys.directory, prevDirKey);
  assert.deepEqual(updated.retired, [prevHomeKey]);
  assert.equal(sdk.rows.get("cms_drafts").some((r) => r.id === prevHomeKey), false);

  const loaded = await loadDraft(config, "spring-launch");
  assert.equal(loaded.title, "Spring Launch v2");
  assert.equal(loaded.sections.home.en.welcomeTitle, "Spring Edition Updated");
  assert.equal(loaded.sections.directory.items.length, 1200);

  // Oversized section is refused before any write.
  sdk.calls.length = 0;
  await assert.rejects(
    saveDraft(config, { id: "too-big", title: "Too Big", sections: { home: { big: "x".repeat(MAX_SECTION_BYTES) } } }),
    (e) => e.code === "too_large",
  );
  assert.equal(sdk.calls.length, 0);

  // Invalid previewUrl is refused.
  await assert.rejects(
    saveDraft(config, { id: "bad-url", title: "Bad", code: { previewUrl: "javascript:alert(1)" } }),
    (e) => e.code === "invalid",
  );

  // deleteDraft removes draft-* and all referenced dsec-* rows.
  const del = await deleteDraft(config, "spring-launch");
  assert.equal(del.ok, true);
  assert.equal(del.retired.length, 2);
  assert.equal(await loadDraft(config, "spring-launch"), null);
  assert.equal(sdk.rows.get("cms_drafts").some((r) => r.id.includes("spring-launch")), false);
});

test("saveDraft rejects stale expectedRevision with isConflict: true and cleans up new dsec rows", async () => {
  const sdk = createMockSdk();
  setKitshnSdk(sdk);
  const v1 = await saveDraft(config, { id: "race", title: "Race", sections: { home: { v: 1 } } });
  const v2 = await saveDraft(config, { id: "race", sections: { home: { v: 2 } }, expectedRevision: v1.revision });
  const rowsBefore = sdk.rows.get("cms_drafts").map((r) => r.id).sort();

  await assert.rejects(
    saveDraft(config, { id: "race", sections: { home: { v: 3 } }, expectedRevision: v1.revision }),
    (e) => e.isConflict === true && e.status === 409,
  );
  assert.deepEqual(sdk.rows.get("cms_drafts").map((r) => r.id).sort(), rowsBefore, "no orphan dsec rows left behind");
  assert.equal((await loadDraft(config, "race")).sections.home.v, 2);
  void v2;
});

test("loadDraft supports 1-call inline agent sections and merges with sectionKeys (sectionKeys wins)", async () => {
  const sdk = createMockSdk();
  seedRow(sdk, "cms_drafts", "draft-agent-draft", {
    id: "agent-draft",
    title: "Agent Draft",
    baseRevision: null,
    schemaVersion: 1,
    sections: {
      home: { en: { welcomeTitle: "Inline Home" } },
      site: { phone: "054-1111111" },
    },
    sectionKeys: {
      home: "dsec-agent-draft-home-1",
    },
    updatedAt: "2026-12-20T00:00:00.000Z",
  });
  seedRow(sdk, "cms_drafts", "dsec-agent-draft-home-1", {
    draftId: "agent-draft",
    sectionId: "home",
    value: { en: { welcomeTitle: "Keyed Home Wins" } },
  });
  setKitshnSdk(sdk);

  const loaded = await loadDraft(config, "agent-draft");
  assert.equal(loaded.sections.home.en.welcomeTitle, "Keyed Home Wins");
  assert.equal(loaded.sections.site.phone, "054-1111111");

  // Browser save updates `site` into a dsec-* row and clears its inline entry.
  const updated = await saveDraft(config, {
    id: "agent-draft",
    sections: { site: { phone: "054-2222222" } },
    expectedRevision: loaded.revision,
  });
  assert.equal(updated.row.data.sections, undefined, "inline sections map removed once all keys migrated");
  assert.equal((await loadDraft(config, "agent-draft")).sections.site.phone, "054-2222222");
});

test("publishDraft happy path, base_changed conflict guard, force override and keepDraft", async () => {
  const sdk = createMockSdk();
  setKitshnSdk(sdk);

  // Seed initial live cms content.
  const initMeta = await loadCmsStore(config, { allSections: true });
  const live1 = await saveCmsSections(
    [{ sectionId: "home", value: { en: { welcomeTitle: "Live V1", intro: ["A"] }, he: { welcomeTitle: "חי 1" } } }],
    initMeta,
    { storage },
  );

  // Create draft based on live1 with a partial inline update to home.en only.
  seedRow(sdk, "cms_drafts", "draft-launch", {
    id: "launch",
    title: "Launch",
    baseRevision: live1.manifestRevision,
    schemaVersion: 1,
    sections: { home: { en: { welcomeTitle: "Draft Launch Title" } } },
    updatedAt: new Date().toISOString(),
  });

  // Someone else updates live cms -> live2!
  const live2 = await saveCmsSections(
    [{ sectionId: "site", value: { phone: "052-LIVE-2" } }],
    live1,
    { storage },
  );

  // publishDraft without force MUST detect base_changed and leave live untouched!
  const blocked = await publishDraft(config, "launch");
  assert.deepEqual(blocked, {
    ok: false,
    reason: "base_changed",
    baseRevision: live1.manifestRevision,
    currentRevision: live2.manifestRevision,
  });
  assert.equal((await loadCmsStore(config)).store.home.en.welcomeTitle, "Live V1", "live site untouched");

  // With force: true and keepDraft: true, promotes while keeping draft.
  const forcedKeep = await publishDraft(config, "launch", { force: true, keepDraft: true });
  assert.equal(forcedKeep.ok, true);
  assert.equal(forcedKeep.draftDeleted, false);
  assert.deepEqual(forcedKeep.promotedSections, ["home"]);
  const liveAfter = await loadCmsStore(config);
  assert.equal(liveAfter.store.home.en.welcomeTitle, "Draft Launch Title");
  assert.equal(liveAfter.store.home.he.welcomeTitle, "חי 1", "untouched Hebrew key preserved when promoting partial draft");
  assert.equal(liveAfter.store.site.phone, "052-LIVE-2");
  assert.ok(await loadDraft(config, "launch"), "draft kept when keepDraft: true");

  // Normal publish (matching baseRevision) promotes and deletes draft.
  await saveDraft(config, {
    id: "clean-pub",
    title: "Clean Publish",
    baseRevision: liveAfter.manifestRevision,
    sections: { site: { phone: "050-FINAL" } },
  });
  const ok = await publishDraft(config, "clean-pub");
  assert.equal(ok.ok, true);
  assert.equal(ok.draftDeleted, true);
  assert.equal(await loadDraft(config, "clean-pub"), null);
  assert.equal((await loadCmsStore(config)).store.site.phone, "050-FINAL");

  // A draft created with baseRevision: null MUST also catch base_changed once live has a manifestRevision!
  await saveDraft(config, {
    id: "null-base",
    title: "Null Base",
    baseRevision: null,
    sections: { site: { phone: "050-NULLBASE" } },
  });
  const nullBlocked = await publishDraft(config, "null-base");
  assert.equal(nullBlocked.ok, false);
  assert.equal(nullBlocked.reason, "base_changed");
  assert.equal(nullBlocked.baseRevision, null);
  assert.ok(nullBlocked.currentRevision);
});

test("agent submissions: listSubmissions, applySubmission (new + merge + validation) and dismissSubmission", async () => {
  const sdk = createMockSdk();
  setKitshnSdk(sdk);

  const sub1 = seedRow(sdk, "cms_submissions", "sub-1", {
    draftId: "spring-launch",
    title: "Spring Launch",
    note: "Updated English headline for spring",
    sections: { home: { en: { welcomeTitle: "Agent Spring Title" } } },
  });
  const subBad = seedRow(sdk, "cms_submissions", "sub-bad", {
    draftId: "spring-launch",
    note: "Unknown section",
    sections: { nonexistent: { foo: 1 } },
  });
  const subDismiss = seedRow(sdk, "cms_submissions", "sub-dismiss", {
    draftId: "other",
    note: "Ignore me",
    sections: { site: { phone: "000" } },
  });

  const listed = await listSubmissions(config);
  assert.equal(listed.length, 3);

  // Rejects unknown section when config.sections is defined.
  await assert.rejects(applySubmission(config, subBad.id), (e) => e.code === "invalid");
  assert.equal((await listSubmissions(config)).length, 3, "invalid submission not deleted");

  // Apply valid submission -> creates draft-spring-launch and deletes submission row.
  const applied = await applySubmission(config, sub1.id);
  assert.equal(applied.ok, true);
  assert.equal(applied.draftId, "spring-launch");
  assert.deepEqual(applied.appliedSections, ["home"]);
  const draft = await loadDraft(config, "spring-launch");
  assert.equal(draft.sections.home.en.welcomeTitle, "Agent Spring Title");

  // Apply a second submission targeting the same draft -> merges cleanly without dropping existing keys.
  const sub2 = seedRow(sdk, "cms_submissions", "sub-2", {
    draftId: "spring-launch",
    note: "Add Hebrew headline too",
    sections: { home: { he: { welcomeTitle: "כותרת אביב" } }, site: { phone: "052-SPRING" } },
  });
  await applySubmission(config, sub2.id);
  const merged = await loadDraft(config, "spring-launch");
  assert.equal(merged.sections.home.en.welcomeTitle, "Agent Spring Title");
  assert.equal(merged.sections.home.he.welcomeTitle, "כותרת אביב");
  assert.equal(merged.sections.site.phone, "052-SPRING");

  // Dismiss remaining submissions.
  await dismissSubmission(config, subDismiss.id);
  await dismissSubmission(config, subBad.id);
  assert.equal((await listSubmissions(config)).length, 0);
});

test("hydrateCms overlays ?draft=<id> without reading or polluting live sessionStorage cache", async () => {
  const sdk = createMockSdk();
  setKitshnSdk(sdk);
  // Publish live content first and populate live cache.
  const meta = await loadCmsStore(config, { allSections: true });
  await saveCmsSections([{ sectionId: "home", value: { en: { welcomeTitle: "Live Title", intro: ["Live"] } } }], meta, { storage });
  assert.ok(readCmsCache(storage), "live cache populated");

  // Create draft.
  await saveDraft(config, {
    id: "preview-1",
    title: "Preview 1",
    sections: { home: { en: { welcomeTitle: "Draft Title" } } },
  });

  // Point location.search to ?draft=preview-1.
  Object.defineProperty(globalThis, "location", {
    value: new URL("https://site.example/?draft=preview-1"),
    configurable: true,
    writable: true,
  });

  const doc = new FakeDocument();
  doc.documentElement.setAttribute("lang", "en");
  const h1 = el(doc, "h1", { "data-cms-text": "home:en.welcomeTitle" }, "Static");
  doc.body.append(h1);

  const rt = await hydrateCms({ ...config, root: doc });
  assert.equal(rt.draftId, "preview-1");
  assert.equal(rt.draft.title, "Preview 1");
  assert.equal(rt.draftNotFound, false);
  assert.equal(h1.textContent, "Draft Title");
  // Live sessionStorage cache MUST still hold Live Title, NEVER Draft Title!
  assert.equal(readCmsCache(storage).overrides.home.en.welcomeTitle, "Live Title");

  // Missing draft marks draftNotFound and keeps live content.
  Object.defineProperty(globalThis, "location", {
    value: new URL("https://site.example/?draft=does-not-exist"),
    configurable: true,
    writable: true,
  });
  const rtMissing = await hydrateCms({ ...config, root: doc });
  assert.equal(rtMissing.draftId, "does-not-exist");
  assert.equal(rtMissing.draft, null);
  assert.equal(rtMissing.draftNotFound, true);
  assert.equal(h1.textContent, "Live Title");
});

test("publishDraft keepDraft + clearPromoted preserves redesign code link and clears promoted sections", async () => {
  const sdk = createMockSdk();
  setKitshnSdk(sdk);
  await saveDraft(config, {
    id: "redesign-pr",
    title: "Redesign PR #7",
    code: { previewUrl: "https://pr-7.pages.dev/", branch: "redesign", pullRequest: 7 },
    sections: { home: { en: { welcomeTitle: "Promoted Redesign Copy", intro: ["Live now"] } } },
  });

  const res = await publishDraft(config, "redesign-pr", { keepDraft: true, clearPromoted: true });
  assert.equal(res.ok, true);
  assert.equal(res.draftDeleted, false);

  // Live store received the promoted content.
  const live = await loadCmsStore({ ...config, cache: false }, { allSections: true });
  assert.equal(live.store.home.en.welcomeTitle, "Promoted Redesign Copy");

  // Redesign draft still exists with its PR preview link, baseRevision updated, and promoted sections cleared!
  const remaining = await loadDraft(config, "redesign-pr");
  assert.ok(remaining, "redesign draft row kept");
  assert.equal(remaining.code?.previewUrl, "https://pr-7.pages.dev/");
  assert.equal(remaining.code?.pullRequest, 7);
  assert.deepEqual(remaining.sectionIds, []);
  assert.equal(remaining.baseRevision, live.manifestRevision);
});

test("listSubmissions surfaces malformed submissions and applySubmission reports post-apply deleteFailed", async () => {
  const sdk = createMockSdk();
  setKitshnSdk(sdk);
  seedRow(sdk, "cms_submissions", "sub-hebrew", {
    draftId: "השקת אביב",
    title: "השקת אביב",
    sections: { home: { en: { welcomeTitle: "Hi" } } },
  });
  seedRow(sdk, "cms_submissions", "sub-good", {
    draftId: "spring-ok",
    title: "Spring OK",
    sections: { home: { en: { welcomeTitle: "Saved Despite Delete Failure" } } },
  });

  const subs = await listSubmissions(config);
  const bad = subs.find((s) => s.rowId === "sub-hebrew");
  assert.ok(bad, "malformed submission is surfaced instead of silently dropped");
  assert.equal(bad.malformed, true);
  assert.equal(bad.rawDraftId, "השקת אביב");

  // Fail delete ONLY on cms_submissions so applySubmission saves the draft then catches deleteFailed!
  const failingDeleteSdk = {
    ...sdk,
    collection(name) {
      const col = sdk.collection(name);
      if (name === "cms_submissions") {
        return {
          ...col,
          async delete() {
            throw new MockKitshnError(500, "delete timeout");
          },
        };
      }
      return col;
    },
  };
  setKitshnSdk(failingDeleteSdk);
  const res = await applySubmission(config, "sub-good");
  assert.equal(res.ok, true);
  assert.equal(res.deleteFailed, true);
  assert.equal(res.draftId, "spring-ok");
  const draft = await loadDraft(config, "spring-ok");
  assert.equal(draft.sections.home.en.welcomeTitle, "Saved Despite Delete Failure");
});

test("hydrateCms preserves ?draft=<slug> across same-origin internal link clicks and skips admin/hash/external links", async () => {
  const sdk = createMockSdk();
  setKitshnSdk(sdk);
  await saveDraft(config, { id: "spring", title: "Spring", sections: { home: { en: { welcomeTitle: "Draft" } } } });

  const navigated = [];
  Object.defineProperty(globalThis, "location", {
    configurable: true,
    writable: true,
    value: {
      origin: "https://site.example",
      href: "https://site.example/?draft=spring",
      pathname: "/",
      search: "?draft=spring",
      hash: "",
      assign: (url) => navigated.push(url),
    },
  });

  const listeners = new Map();
  const doc = new FakeDocument();
  doc.documentElement.setAttribute("lang", "en");
  doc.addEventListener = (type, fn) => {
    if (!listeners.has(type)) listeners.set(type, new Set());
    listeners.get(type).add(fn);
  };
  doc.removeEventListener = (type, fn) => listeners.get(type)?.delete(fn);

  const mkLink = (attrs) => {
    const a = el(doc, "a", attrs, "Link");
    a.closest = (sel) => (sel === "a[href]" ? a : null);
    doc.body.append(a);
    return a;
  };
  const internal = mkLink({ href: "/about" });
  const adminLink = mkLink({ href: "/admin/" });
  const hashOnly = mkLink({ href: "#contact" });
  const blankTarget = mkLink({ href: "/about", target: "_blank" });
  const external = mkLink({ href: "https://other.example/page" });

  const rt = await hydrateCms({ ...config, root: doc });
  const click = (target, extra = {}) => {
    let prevented = false;
    for (const fn of listeners.get("click") ?? []) {
      fn({ target, button: 0, preventDefault: () => { prevented = true; }, ...extra });
    }
    return prevented;
  };

  assert.equal(click(internal), true, "internal link intercepted");
  assert.deepEqual(navigated, ["https://site.example/about?draft=spring"]);

  assert.equal(click(internal, { metaKey: true }), false, "Cmd-click ignored");
  assert.equal(click(adminLink), false, "/admin/ ignored");
  assert.equal(click(hashOnly), false, "#hash ignored");
  assert.equal(click(blankTarget), false, "target=_blank ignored");
  assert.equal(click(external), false, "cross-origin ignored");
  assert.deepEqual(navigated, ["https://site.example/about?draft=spring"]);

  rt.stop();
  assert.equal(listeners.get("click")?.size ?? 0, 0, "stop removes link click listener");
});

import assert from "node:assert/strict";
import { test } from "node:test";

import { createEmptyStore, fetchLiveCmsContent } from "../src/fetch.js";

function makeMockFetch(collections) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, headers: init?.headers });
    const parsed = new URL(url);
    const m = /^\/_kitshn\/data\/([^/]+)\/([^/]+)$/.exec(parsed.pathname);
    if (!m) return new Response("Not found", { status: 404 });
    const col = decodeURIComponent(m[1]);
    const id = decodeURIComponent(m[2]);
    const row = collections[col]?.[id];
    if (!row) return new Response(JSON.stringify({ error: { code: "not-found" } }), { status: 404, headers: { "content-type": "application/json" } });
    if (row.__status) return new Response(JSON.stringify({ error: { message: "err" } }), { status: row.__status, headers: { "content-type": "application/json" } });
    return new Response(JSON.stringify(row), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { fetchImpl, calls };
}

test("createEmptyStore derives clean structural defaults from SectionSchema[]", () => {
  const empty = createEmptyStore([
    {
      id: "home",
      fields: [
        { type: "bilingual", fields: [{ key: "title", type: "text" }, { key: "intro", type: "paragraphs" }] },
        { key: "hero", type: "gallery" },
        { key: "cover", type: "image" },
        { key: "coverSrc", type: "image", valueFormat: "src" },
        { key: "enabled", type: "boolean" },
        { key: "count", type: "number" },
        { key: "mode", type: "select", options: ["grid", "list"] },
        { key: "items", type: "list", fields: [{ key: "name", type: "text" }] },
      ],
    },
  ]);
  assert.deepEqual(empty, {
    home: {
      en: { title: "", intro: [] },
      he: { title: "", intro: [] },
      hero: [],
      cover: { src: "", alt: "" },
      coverSrc: "",
      enabled: false,
      count: null,
      mode: "grid",
      items: [],
    },
  });
});

test("fetchLiveCmsContent fetches live sections, overlays draft (inline + sectionKeys), and rewrites upload URLs", async () => {
  const { fetchImpl, calls } = makeMockFetch({
    cms: {
      manifest: {
        id: "manifest",
        version: 3,
        revision: "r00000000000000000000000000000003",
        data: { version: 3, updatedAt: "2026-12-20T00:00:00Z", sections: { home: "sec-home-1", site: "sec-site-1" } },
      },
      "sec-home-1": {
        id: "sec-home-1",
        version: 1,
        data: {
          sectionId: "home",
          value: {
            en: { welcomeTitle: "Live Title" },
            he: { welcomeTitle: "כותרת חיה" },
            cover: { src: "/_kitshn/uploads/live-photo", alt: "Live" },
          },
        },
      },
      "sec-site-1": {
        id: "sec-site-1",
        version: 1,
        data: { sectionId: "site", value: { phone: "052-1111111" } },
      },
    },
    cms_drafts: {
      "draft-spring": {
        id: "draft-spring",
        version: 2,
        revision: "r00000000000000000000000000000009",
        data: {
          id: "spring",
          title: "Spring Launch",
          baseRevision: "r00000000000000000000000000000003",
          schemaVersion: 1,
          sections: { site: { phone: "052-DRAFT" }, home: { en: { welcomeTitle: "Inline Loses" } } },
          sectionKeys: { home: "dsec-spring-home-1" },
          updatedAt: "2026-12-20T01:00:00Z",
        },
      },
      "dsec-spring-home-1": {
        id: "dsec-spring-home-1",
        version: 1,
        data: {
          draftId: "spring",
          sectionId: "home",
          value: { en: { welcomeTitle: "Spring Draft Title" }, cover: { src: "/_kitshn/uploads/draft-photo", alt: "Draft" } },
        },
      },
    },
  });

  // Live only
  const live = await fetchLiveCmsContent({
    siteOrigin: "https://site.example.com",
    fetchImpl,
  });
  assert.equal(live.manifestRevision, "r00000000000000000000000000000003");
  assert.equal(live.complete, true);
  assert.deepEqual(live.builtManifest, live.manifest);
  assert.equal(live.draft, null);
  assert.equal(live.content.home.en.welcomeTitle, "Live Title");
  assert.equal(live.content.home.cover.src, "/_kitshn/uploads/live-photo");
  assert.equal(live.content.site.phone, "052-1111111");

  // Live + draft + upload URL rewrite
  const withDraft = await fetchLiveCmsContent({
    siteOrigin: "https://site.example.com",
    draftId: "spring",
    rewriteUploadsOrigin: "https://site.example.com",
    fetchImpl,
  });
  assert.equal(withDraft.draft.id, "spring");
  assert.equal(withDraft.draft.title, "Spring Launch");
  assert.equal(withDraft.content.home.en.welcomeTitle, "Spring Draft Title", "sectionKeys wins over inline");
  assert.equal(withDraft.content.home.he.welcomeTitle, "כותרת חיה", "untouched live key preserved");
  assert.equal(withDraft.content.home.cover.src, "https://site.example.com/_kitshn/uploads/draft-photo");
  assert.equal(withDraft.content.site.phone, "052-DRAFT");
  assert.ok(calls.length >= 6);
});

test("fetchLiveCmsContent handles empty site, missing draft and invalid inputs", async () => {
  const { fetchImpl } = makeMockFetch({ cms: {}, cms_drafts: {} });
  const empty = await fetchLiveCmsContent({
    siteOrigin: "http://127.0.0.1:4173",
    sections: [
      { id: "home", fields: [{ key: "title", type: "text" }, { key: "copy", type: "bilingual" }] },
    ],
    locales: ["he", "ar"],
    fetchImpl,
  });
  assert.deepEqual(empty.content, { home: { title: "", copy: { he: "", ar: "" } } });
  assert.equal(empty.manifestRevision, null);
  assert.equal(empty.complete, true);
  assert.equal(empty.builtManifest, null);

  // Missing section row during fetch must mark complete: false and builtManifest: null.
  const partial = await fetchLiveCmsContent({
    siteOrigin: "https://site.example.com",
    fetchImpl: makeMockFetch({
      cms: {
        manifest: { id: "manifest", version: 1, revision: "r00000000000000000000000000000001", data: { version: 1, sections: { site: "sec-site-missing" } } },
      },
      cms_drafts: {},
    }).fetchImpl,
  });
  assert.equal(partial.complete, false);
  assert.equal(partial.builtManifest, null);

  await assert.rejects(
    fetchLiveCmsContent({ siteOrigin: "https://site.example.com", draftId: "missing", fetchImpl }),
    (e) => e.status === 404,
  );
  await assert.rejects(
    fetchLiveCmsContent({ siteOrigin: "http://not-local.example.com", fetchImpl }),
    (e) => e.code === "invalid",
  );
  await assert.rejects(
    fetchLiveCmsContent({ siteOrigin: "https://site.example.com", draftId: "BAD!", fetchImpl }),
    (e) => e.code === "invalid",
  );
});

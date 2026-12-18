import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { setKitshnSdk } from "../src/client.js";
import {
  applyCmsToDom,
  hydrateCms,
  jsonBytes,
  loadCmsStore,
  localize,
  MANIFEST_KEY,
  MAX_SECTION_BYTES,
  mergeStore,
  normalizeManifest,
  parseRef,
  resolveRef,
  saveCmsSections,
  sectionKey,
} from "../src/hydrate.js";
import { el, FakeDocument } from "./helpers/fake-dom.js";
import { createMockSdk, seed } from "./helpers/mock-sdk.js";

afterEach(() => {
  setKitshnSdk(undefined);
  delete globalThis.__kitshnCms;
});

const defaults = {
  home: { en: { welcomeTitle: "Welcome", intro: ["One", "Two"] }, he: { welcomeTitle: "ברוכים הבאים" }, hero: { src: "/hero.jpg", alt: "Hero" } },
  galleries: { items: [{ slug: "wooden-bathtubs", en: { title: "Wooden bathtubs" }, photos: [{ src: "/a.jpg", alt: "A" }] }] },
  site: { phone: "050-0000000", instagram: "https://instagram.com/x" },
};

test("normalizeManifest, sectionKey, parseRef, localize", () => {
  assert.deepEqual(normalizeManifest(null), { version: 0, updatedAt: null, sections: [] });
  assert.deepEqual(normalizeManifest({ version: 3, updatedAt: "t", sections: ["a", "a", 4, ""] }), { version: 3, updatedAt: "t", sections: ["a"] });
  assert.equal(sectionKey("home"), "cms-sec-home");
  assert.deepEqual(parseRef("galleries:items[slug=x].photos"), { sectionId: "galleries", path: "items[slug=x].photos" });
  assert.deepEqual(parseRef("site"), { sectionId: "site", path: "" });
  assert.equal(localize({ en: "Hi", he: "שלום" }, "he"), "שלום");
  assert.equal(localize({ en: "Hi" }, "he"), "Hi");
  assert.deepEqual(localize({ src: "/x.jpg", en: "no" }, "he"), { src: "/x.jpg", en: "no" });
  assert.equal(resolveRef({ home: defaults.home }, "home:en.welcomeTitle"), "Welcome");
});

test("no manifest: one KV read and the defaults", async () => {
  const sdk = createMockSdk();
  setKitshnSdk(sdk);
  const result = await loadCmsStore({ defaults });
  assert.deepEqual(sdk.calls, [["kv.get", MANIFEST_KEY]]);
  assert.equal(result.hasOverrides, false);
  assert.equal(result.available, true);
  assert.deepEqual(result.store, defaults);
  assert.notEqual(result.store.home, defaults.home, "store is a copy");
  assert.equal(result.getValue("home", "en.welcomeTitle"), "Welcome");
});

test("no backend: defaults, available false, no throw", async () => {
  setKitshnSdk(null);
  const result = await loadCmsStore({ defaults });
  assert.equal(result.available, false);
  assert.deepEqual(result.store, defaults);
});

test("manifest lists sections: only those are fetched and merged over defaults", async () => {
  const sdk = createMockSdk();
  seed(sdk, MANIFEST_KEY, { version: 2, updatedAt: "2026-12-01T00:00:00Z", sections: ["home"] });
  seed(sdk, sectionKey("home"), { en: { welcomeTitle: "Hello there" }, extra: true });
  seed(sdk, sectionKey("site"), { phone: "unpublished" });
  setKitshnSdk(sdk);
  const result = await loadCmsStore({ defaults });
  assert.deepEqual(sdk.calls.map((c) => c[1]), [MANIFEST_KEY, "cms-sec-home"]);
  assert.equal(result.hasOverrides, true);
  assert.equal(result.store.home.en.welcomeTitle, "Hello there");
  assert.deepEqual(result.store.home.en.intro, ["One", "Two"], "objects merge, so new default fields stay");
  assert.equal(result.store.home.extra, true);
  assert.equal(result.store.site.phone, "050-0000000", "unlisted key is ignored");
  assert.equal(result.manifest.version, 2);
  assert.match(result.manifestRevision, /^r/);
  assert.match(result.revisions.home, /^r/);
});

test("allSections reads every configured key's revision but merges only listed ones", async () => {
  const sdk = createMockSdk();
  seed(sdk, MANIFEST_KEY, { version: 1, sections: [] });
  seed(sdk, sectionKey("site"), { phone: "orphan" });
  setKitshnSdk(sdk);
  const result = await loadCmsStore({ defaults, sections: [{ id: "extra", fields: [] }] }, { allSections: true });
  assert.deepEqual(new Set(sdk.calls.slice(1).map((c) => c[1])), new Set(["cms-sec-home", "cms-sec-galleries", "cms-sec-site", "cms-sec-extra"]));
  assert.equal(result.versions.site, 1);
  assert.match(result.revisions.site, /^r/);
  assert.equal(result.versions.home, 0);
  assert.equal(result.store.site.phone, "050-0000000");
});

test("a failing section read keeps its defaults and is reported", async () => {
  const sdk = createMockSdk({ failKeys: ["cms-sec-home"] });
  seed(sdk, MANIFEST_KEY, { version: 1, sections: ["home", "site"] });
  seed(sdk, sectionKey("site"), { phone: "052" });
  setKitshnSdk(sdk);
  const result = await loadCmsStore({ defaults });
  assert.equal(result.store.home.en.welcomeTitle, "Welcome");
  assert.equal(result.store.site.phone, "052");
  assert.equal(result.errors.length, 1);
  assert.equal(result.errors[0].key, "cms-sec-home");
});

test("mergeStore keeps sections without defaults", () => {
  assert.deepEqual(mergeStore({ a: { x: 1 } }, { b: { y: 2 } }), { a: { x: 1 }, b: { y: 2 } });
});

test("saveCmsSections writes sections, then the manifest, with revisions", async () => {
  const sdk = createMockSdk();
  seed(sdk, MANIFEST_KEY, { version: 4, sections: ["site"] });
  seed(sdk, sectionKey("site"), { phone: "1" });
  setKitshnSdk(sdk);
  const meta = await loadCmsStore({ defaults }, { allSections: true });
  sdk.calls.length = 0;
  const saved = await saveCmsSections(
    [
      { sectionId: "home", value: { en: { welcomeTitle: "New" } } },
      { sectionId: "site", reset: true },
    ],
    meta,
  );
  assert.deepEqual(
    sdk.calls.map((c) => [c[0], c[1], Object.keys(c[2] ?? {})[0]]),
    [
      ["kv.set", "cms-sec-home", "ifVersion"],
      ["kv.delete", "cms-sec-site", "ifRevision"],
      ["kv.set", MANIFEST_KEY, "ifRevision"],
    ],
  );
  assert.deepEqual(saved.manifest.sections, ["home"]);
  assert.equal(saved.manifest.version, 5);
  assert.deepEqual(saved.written, ["home", "site"]);
  assert.equal(saved.versions.site, 0);
  assert.equal(sdk.kvStore.get(MANIFEST_KEY).revision, saved.manifestRevision);

  // The saved meta is enough for the next publish.
  await saveCmsSections([{ sectionId: "home", value: { en: { welcomeTitle: "Newer" } } }], saved);
  assert.equal(sdk.kvStore.get("cms-sec-home").value.en.welcomeTitle, "Newer");

  const reread = await loadCmsStore({ defaults });
  assert.equal(reread.store.home.en.welcomeTitle, "Newer");
  assert.equal(reread.store.site.phone, "050-0000000");
});

test("saveCmsSections reports a conflict with the progress so far", async () => {
  const sdk = createMockSdk();
  setKitshnSdk(sdk);
  const meta = await loadCmsStore({ defaults }, { allSections: true });
  // Another editor publishes first.
  seed(sdk, MANIFEST_KEY, { version: 1, sections: [] });
  await assert.rejects(saveCmsSections([{ sectionId: "home", value: { a: 1 } }], meta), (e) => {
    assert.equal(e.isConflict, true);
    assert.deepEqual(e.savedMeta.written, ["home"]);
    assert.equal(e.savedMeta.versions.home, 1);
    return true;
  });
});

test("saveCmsSections refuses a section over the size limit before writing", async () => {
  const sdk = createMockSdk();
  setKitshnSdk(sdk);
  const meta = await loadCmsStore({ defaults }, { allSections: true });
  sdk.calls.length = 0;
  const big = { text: "x".repeat(MAX_SECTION_BYTES) };
  assert.ok(jsonBytes(big) > MAX_SECTION_BYTES);
  await assert.rejects(saveCmsSections([{ sectionId: "home", value: big }], meta), (e) => e.code === "too_large");
  assert.equal(sdk.calls.length, 0);
});

function page() {
  const doc = new FakeDocument();
  doc.documentElement.setAttribute("lang", "en");
  const intro = el(doc, "div", { "data-cms-paragraphs": "home:en.intro" }, el(doc, "p", { class: "lead text-lg" }, "Old one"));
  const heroImg = el(doc, "img", { src: "/old.jpg", srcset: "/old-2x.jpg 2x", alt: "Old", width: "800", height: "600" });
  const picture = el(doc, "picture", {}, el(doc, "source", { srcset: "/old.webp" }), heroImg);
  const hero = el(doc, "figure", { "data-cms-image": "home:hero" }, picture);
  const title = el(doc, "h1", { "data-cms-text": "home:en.welcomeTitle" }, "Static welcome");
  const heTitle = el(doc, "h2", { lang: "he", "data-cms-text": "home:title" }, "סטטי");
  const missing = el(doc, "p", { "data-cms-text": "home:en.nothing" }, "Keep me");
  const link = el(doc, "a", { href: "#", "data-cms-href": "site:instagram" }, "Instagram");
  const banner = el(doc, "div", { "data-cms-show": "site:showBanner" }, "Sale");
  const gallery = el(
    doc,
    "div",
    { "data-cms-gallery": "galleries:items[slug=wooden-bathtubs].photos", "data-lightbox-group": "tubs" },
    el(doc, "figure", { class: "tile" }, el(doc, "a", { href: "/a.jpg", "data-lightbox-item": "" }, el(doc, "img", { src: "/a.jpg", alt: "A", class: "thumb" })), el(doc, "figcaption", {}, "")),
  );
  for (const node of [title, heTitle, intro, hero, missing, link, banner, gallery]) doc.body.appendChild(node);
  return { doc, title, heTitle, intro, hero, heroImg, picture, missing, link, banner, gallery };
}

test("applyCmsToDom patches text, paragraphs, images, links, visibility and galleries", () => {
  const p = page();
  const store = {
    home: {
      en: { welcomeTitle: "Live welcome", intro: ["First", "Second", "Third"] },
      title: { en: "Hello", he: "שלום" },
      hero: { src: "/_kitshn/uploads/h1", alt: "New hero", width: 1600, height: 900 },
    },
    site: { instagram: "https://instagram.com/new", showBanner: false },
    galleries: {
      items: [
        {
          slug: "wooden-bathtubs",
          photos: [
            { src: "/_kitshn/uploads/1", alt: "One", caption: "First tub", width: 800, height: 600 },
            { src: "/_kitshn/uploads/2", alt: "", caption: "" },
          ],
        },
      ],
    },
  };
  const hydrated = [];
  const n = applyCmsToDom(store, { onHydrate: (s, ctx) => hydrated.push([s, ctx.reason]) }, p.doc);
  assert.equal(n, 7);
  assert.equal(p.title.textContent, "Live welcome");
  assert.equal(p.heTitle.textContent, "שלום", "closest [lang] picks the locale");
  assert.equal(p.missing.textContent, "Keep me");

  assert.deepEqual(p.intro.children.map((c) => c.textContent), ["First", "Second", "Third"]);
  assert.ok(p.intro.children.every((c) => c.getAttribute("class") === "lead text-lg"), "template classes kept");

  assert.equal(p.heroImg.getAttribute("src"), "/_kitshn/uploads/h1");
  assert.equal(p.heroImg.getAttribute("alt"), "New hero");
  assert.equal(p.heroImg.getAttribute("width"), "1600");
  assert.equal(p.heroImg.hasAttribute("srcset"), false);
  assert.equal(p.picture.querySelectorAll("source").length, 0);

  assert.equal(p.link.getAttribute("href"), "https://instagram.com/new");
  assert.equal(p.banner.hasAttribute("hidden"), true);

  const tiles = p.gallery.children;
  assert.equal(tiles.length, 2);
  assert.equal(tiles[0].getAttribute("class"), "tile", "template markup reused");
  assert.equal(tiles[0].querySelector("img").getAttribute("src"), "/_kitshn/uploads/1");
  assert.equal(tiles[0].querySelector("img").getAttribute("class"), "thumb");
  assert.equal(tiles[0].querySelector("a").getAttribute("href"), "/_kitshn/uploads/1");
  assert.equal(tiles[0].querySelector("a").getAttribute("data-caption"), "First tub");
  assert.equal(tiles[0].querySelector("figcaption").textContent, "First tub");
  assert.equal(tiles[1].querySelector("figcaption").hasAttribute("hidden"), true);
  assert.equal(tiles[1].querySelector("img").getAttribute("alt"), "");
  assert.equal(tiles[0].querySelector("img").hasAttribute("height"), false, "no height on a CSS-sized template image");
  assert.equal(p.gallery.getAttribute("data-lightbox-group"), "tubs");

  // Re-applying with fewer photos still has the template.
  store.galleries.items[0].photos = [];
  applyCmsToDom(store, {}, p.doc);
  assert.equal(p.gallery.children.length, 0);
  store.galleries.items[0].photos = [{ src: "/z.jpg" }];
  applyCmsToDom(store, {}, p.doc);
  assert.equal(p.gallery.children[0].getAttribute("class"), "tile");

  assert.equal(hydrated.length, 1);
  assert.equal(hydrated[0][1], "load");
});

test("applyCmsToDom uses custom gallery renderers and named list renderers", () => {
  const doc = new FakeDocument();
  const g = el(doc, "div", { "data-cms-gallery": "s:photos" });
  const list = el(doc, "ul", { "data-cms-list": "s:faqs", "data-cms-renderer": "faq" });
  doc.body.append(g, list);
  const calls = [];
  applyCmsToDom(
    { s: { photos: [{ src: "/1.jpg" }], faqs: [{ q: "Why?" }] } },
    {
      renderGallery: (node, items) => calls.push(["gallery", items.length]),
      renderers: { faq: (node, value) => calls.push(["faq", value.length]) },
    },
    doc,
  );
  assert.deepEqual(calls, [["gallery", 1], ["faq", 1]]);

  // Default renderer when there is no template.
  const doc2 = new FakeDocument();
  const empty = el(doc2, "div", { "data-cms-gallery": "s:photos" });
  doc2.body.append(empty);
  applyCmsToDom({ s: { photos: [{ src: "/1.jpg", alt: "One" }] } }, {}, doc2);
  const item = empty.children[0];
  assert.equal(item.tagName, "A");
  assert.equal(item.hasAttribute("data-lightbox-item"), true);
  assert.equal(item.getAttribute("href"), "/1.jpg");
  assert.equal(empty.getAttribute("data-lightbox-group"), "s:photos");
});

test("applyCmsToDom can limit patching to some sections", () => {
  const doc = new FakeDocument();
  const a = el(doc, "p", { "data-cms-text": "a:t" }, "A");
  const b = el(doc, "p", { "data-cms-text": "b:t" }, "B");
  doc.body.append(a, b);
  assert.equal(applyCmsToDom({ a: { t: "A2" }, b: { t: "B2" } }, {}, doc, "load", ["a"]), 1);
  assert.equal(a.textContent, "A2");
  assert.equal(b.textContent, "B");
});

test("hydrateCms skips DOM work without overrides and caches the runtime", async () => {
  const sdk = createMockSdk();
  setKitshnSdk(sdk);
  const doc = new FakeDocument();
  const h1 = el(doc, "h1", { "data-cms-text": "home:en.welcomeTitle" }, "Static");
  doc.body.append(h1);
  let hydrated = 0;
  const runtime = await hydrateCms({ defaults, root: doc, onHydrate: () => hydrated++ });
  assert.equal(h1.textContent, "Static", "defaults are already in the HTML");
  assert.equal(hydrated, 0);
  assert.equal(globalThis.__kitshnCms, runtime);

  seed(sdk, MANIFEST_KEY, { version: 1, sections: ["home"] });
  seed(sdk, sectionKey("home"), { en: { welcomeTitle: "Published" } });
  await runtime.refresh();
  assert.equal(h1.textContent, "Published");
  assert.equal(hydrated, 1);
});

test("hydrateCms with live follows manifest changes unless a draft is open", async () => {
  const sdk = createMockSdk();
  seed(sdk, MANIFEST_KEY, { version: 1, sections: [] });
  setKitshnSdk(sdk);
  const doc = new FakeDocument();
  const h1 = el(doc, "h1", { "data-cms-text": "home:en.welcomeTitle" }, "Static");
  doc.body.append(h1);
  const runtime = await hydrateCms({ defaults, root: doc, live: true });
  await new Promise((r) => setImmediate(r));
  assert.ok(sdk.calls.some((c) => c[0] === "kv.subscribe" && c[1] === MANIFEST_KEY));

  const meta = runtime.result;
  const saved = await saveCmsSections([{ sectionId: "home", value: { en: { welcomeTitle: "From another tab" } } }], meta);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(h1.textContent, "From another tab");

  runtime.editing = true;
  await saveCmsSections([{ sectionId: "home", value: { en: { welcomeTitle: "Later" } } }], saved);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(h1.textContent, "From another tab", "a draft is never overwritten");
  assert.equal(runtime.stale, true);
  runtime.stop();
});

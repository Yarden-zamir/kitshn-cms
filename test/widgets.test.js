import assert from "node:assert/strict";
import { test } from "node:test";

import { dirOf, resolveLocale, STRINGS, translate } from "../src/i18n.js";
import { applyCmsToDom } from "../src/hydrate.js";
import { initLightbox, initSlideshow, lightboxEntry, parseYouTubeId, youTubeEmbedUrl, youTubeThumbnailUrl } from "../src/widgets.js";
import { installTestDom } from "./helpers/interactive-dom.js";

test("parseYouTubeId accepts ids and common URL shapes only", () => {
  for (const input of [
    "aqz-KE-bpKQ",
    "https://www.youtube.com/watch?v=aqz-KE-bpKQ&t=10",
    "https://youtu.be/aqz-KE-bpKQ",
    "https://www.youtube.com/embed/aqz-KE-bpKQ",
    "https://www.youtube.com/shorts/aqz-KE-bpKQ",
    "https://m.youtube.com/watch?feature=share&v=aqz-KE-bpKQ",
  ])
    assert.equal(parseYouTubeId(input), "aqz-KE-bpKQ", input);
  assert.equal(parseYouTubeId("https://example.com/video"), null);
  assert.equal(parseYouTubeId("<script>"), null);
  assert.equal(parseYouTubeId(""), null);
  assert.equal(youTubeEmbedUrl("aqz-KE-bpKQ"), "https://www.youtube-nocookie.com/embed/aqz-KE-bpKQ?autoplay=1&rel=0");
  assert.equal(youTubeThumbnailUrl("aqz-KE-bpKQ"), "https://i.ytimg.com/vi/aqz-KE-bpKQ/hqdefault.jpg");
});

test("initSlideshow without a root or slides is a safe no-op", () => {
  const handle = initSlideshow(null);
  assert.equal(handle.index, 0);
  handle.goTo(3);
  handle.destroy();
});

test("initSlideshow promotes deferred data-src only for active and upcoming slides", () => {
  const env = installTestDom();
  try {
    const doc = env.doc;
    const mk = (tag, attrs = {}, children = []) => {
      const node = doc.createElement(tag);
      for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
      for (const c of children) node.appendChild(c);
      return node;
    };
    const img0 = mk("img", { src: "/images/hero-1.webp" });
    const img1 = mk("img", { "data-src": "/images/hero-2.webp" });
    const img2 = mk("img", { "data-src": "/images/hero-3.webp" });
    const root = mk("section", { "data-autoplay": "false" }, [
      mk("figure", { "data-slide": "", class: "is-active" }, [img0]),
      mk("figure", { "data-slide": "" }, [img1]),
      mk("figure", { "data-slide": "" }, [img2]),
    ]);
    doc.body.appendChild(root);
    const handle = initSlideshow(root, { autoplay: false });
    // On initial load, hidden slides stay deferred (no eager network fetch).
    assert.equal(img0.getAttribute("src"), "/images/hero-1.webp");
    assert.equal(img1.getAttribute("src"), null);
    assert.equal(img2.getAttribute("src"), null);
    // Navigating to slide 1 promotes slide 1 and preloads slide 2.
    handle.next();
    assert.equal(img1.getAttribute("src"), "/images/hero-2.webp");
    assert.equal(img1.getAttribute("data-src"), null);
    assert.equal(img2.getAttribute("src"), "/images/hero-3.webp");
    assert.equal(img2.getAttribute("data-src"), null);
    handle.destroy();
  } finally {
    env.restore();
  }
});


/** A slideshow root of figures, one `<img>` each with the given attributes. */
function slideshowDom(doc, imgAttrs) {
  const mk = (tag, attrs = {}, children = []) => {
    const node = doc.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    for (const c of children) node.appendChild(c);
    return node;
  };
  const imgs = imgAttrs.map((attrs) => mk("img", attrs));
  const root = mk(
    "section",
    { "data-autoplay": "false" },
    imgs.map((img, i) => mk("figure", { "data-slide": "", ...(i === 0 ? { class: "is-active" } : {}) }, [img])),
  );
  doc.body.appendChild(root);
  return { root, imgs };
}

test("a deferred data-src never overwrites a src that hydration set, nor brings back a cleared photo", () => {
  const env = installTestDom();
  try {
    const { root, imgs } = slideshowDom(env.doc, [
      { src: "/images/hero-1.webp" },
      { "data-src": "/images/old-2.webp", "data-cms-image": "home:slides[1]" },
      { "data-src": "/images/old-3.webp", "data-cms-image": "home:slides[2]" },
      { src: "/images/hero-4.webp", "data-src": "/images/old-4.webp" },
    ]);
    // Hydration replaces slide 2's photo and deletes slide 3's before the slideshow shows them.
    applyCmsToDom({ home: { slides: [null, { src: "/_kitshn/uploads/new-2" }, { src: "" }] } }, {}, root);
    assert.equal(imgs[1].getAttribute("src"), "/_kitshn/uploads/new-2");
    assert.equal(imgs[1].hasAttribute("data-src"), false, "setting a photo drops the deferred one");
    assert.equal(imgs[2].hasAttribute("src"), false);
    assert.equal(imgs[2].hasAttribute("data-src"), false, "clearing a photo drops the deferred one");

    const handle = initSlideshow(root, { autoplay: false });
    for (let i = 0; i < 4; i++) handle.next();
    assert.equal(imgs[1].getAttribute("src"), "/_kitshn/uploads/new-2", "the hydrated photo stays");
    assert.equal(imgs[2].hasAttribute("src"), false, "the deleted photo stays deleted");
    assert.equal(imgs[3].getAttribute("src"), "/images/hero-4.webp", "an existing src wins over data-src");
    assert.equal(imgs[3].hasAttribute("data-src"), false, "data-src is dropped once handled");
    handle.destroy();
  } finally {
    env.restore();
  }
});

test("hovering or focusing a dot loads that slide's deferred photo before the click", () => {
  const env = installTestDom();
  try {
    const { root, imgs } = slideshowDom(env.doc, [
      { src: "/images/hero-1.webp" },
      { "data-src": "/images/hero-2.webp" },
      { "data-src": "/images/hero-3.webp" },
      { "data-src": "/images/hero-4.webp" },
      { "data-src": "/images/hero-5.webp" },
    ]);
    const handle = initSlideshow(root, { autoplay: false });
    const dots = root.querySelector(".kcms-slideshow-dots").children;
    assert.equal(dots.length, 5);
    dots[2].dispatchEvent({ type: "pointerenter", bubbles: false });
    assert.equal(imgs[2].getAttribute("src"), "/images/hero-3.webp");
    assert.equal(imgs[1].getAttribute("src"), null, "only the hovered dot's slide");
    dots[3].dispatchEvent({ type: "focus", bubbles: false });
    assert.equal(imgs[3].getAttribute("src"), "/images/hero-4.webp");
    assert.equal(imgs[4].getAttribute("src"), null);
    handle.destroy();
  } finally {
    env.restore();
  }
});

test("lightboxEntry opens a deferred slide's photo from data-src", () => {
  const env = installTestDom();
  try {
    const doc = env.doc;
    const img = doc.createElement("img");
    img.setAttribute("data-src", "/images/hero-2.webp");
    img.setAttribute("alt", "Workshop");
    const item = doc.createElement("figure");
    item.setAttribute("data-lightbox-item", "");
    item.appendChild(img);
    const entry = lightboxEntry(item);
    assert.equal(entry.src, "/images/hero-2.webp");
    assert.equal(entry.caption, "Workshop");
    img.setAttribute("src", "/images/hero-2-live.webp");
    assert.equal(lightboxEntry(item).src, "/images/hero-2-live.webp", "a set src still wins");
  } finally {
    env.restore();
  }
});

test("i18n: every English key has Hebrew and Arabic strings, placeholders fill, and custom locales work", () => {
  const keys = (o, prefix = "") => Object.entries(o).flatMap(([k, v]) => (typeof v === "object" ? keys(v, `${prefix}${k}.`) : [`${prefix}${k}`]));
  const enKeys = keys(STRINGS.en);
  const heKeys = keys(STRINGS.he);
  const arKeys = keys(STRINGS.ar);
  assert.deepEqual(enKeys.filter((k) => !heKeys.includes(k)), []);
  assert.deepEqual(heKeys.filter((k) => !enKeys.includes(k)), []);
  assert.deepEqual(enKeys.filter((k) => !arKeys.includes(k)), []);
  assert.deepEqual(arKeys.filter((k) => !enKeys.includes(k)), []);
  assert.equal(translate("he", "ownerLogin"), "כניסת מנהל");
  assert.equal(translate("he-IL", "editSite"), "עריכת אתר");
  assert.equal(translate("ar", "ownerLogin"), "دخول المدير");
  assert.equal(translate("ar-IL", "drafts"), "مسودات");
  assert.equal(translate("en", "unsavedChanges", { n: 3 }), "3 unsaved changes");
  assert.equal(translate("en", "invalid.required"), "Required");
  assert.equal(translate("en", "invalid.expected-list"), "Expected a list of items");
  assert.equal(translate("en", "invalid.invalid-email"), "Enter a valid email address");
  assert.equal(translate("en", "nope"), "nope");
  assert.equal(translate("he", "ownerLogin", undefined, { he: { ownerLogin: "כניסה" } }), "כניסה");
  assert.equal(translate("fr", "ownerLogin", undefined, { fr: { ownerLogin: "Connexion" } }), "Connexion");
  assert.equal(translate("fr-CA", "ownerLogin", undefined, { fr: { ownerLogin: "Connexion" } }), "Connexion");
  assert.equal(resolveLocale("EN-us"), "en");
  assert.equal(resolveLocale("ar-IL"), "ar");
  assert.equal(dirOf("he"), "rtl");
  assert.equal(dirOf("ar"), "rtl");
  assert.equal(dirOf("ar-EG"), "rtl");
  assert.equal(dirOf("en"), "ltr");
});

test("lightbox counter keeps an LTR count on RTL pages, so photo 1 of 4 reads 1 / 4", () => {
  const env = installTestDom();
  try {
    env.doc.documentElement.setAttribute("dir", "rtl");
    env.doc.documentElement.setAttribute("lang", "he");
    const lb = initLightbox({ document: env.doc });
    try {
      lb.open([1, 2, 3, 4].map((n) => ({ src: `/p${n}.jpg`, caption: n === 1 ? "כיתוב" : "" })), 0);
      const counter = env.doc.querySelector(".kcms-lb-counter");
      const count = counter.querySelector(".kcms-lb-count");
      assert.equal(count.tagName, "BDI");
      assert.equal(count.getAttribute("dir"), "ltr");
      assert.equal(count.textContent, "1 / 4");
      assert.equal(env.doc.querySelector(".kcms-lb").getAttribute("dir"), "rtl");
      assert.equal(env.doc.querySelector(".kcms-lb-caption-text").textContent, "כיתוב", "caption text sits in the tappable span");

      lb.open([{ src: "/a.jpg", serial: "#12" }, { src: "/b.jpg", serial: "#13" }], 1);
      assert.equal(counter.textContent, "#13 · 2 / 2");
      assert.equal(counter.querySelector(".kcms-lb-serial").tagName, "BDI", "the serial is isolated from the count");
    } finally {
      lb.destroy();
    }
  } finally {
    env.restore();
  }
});

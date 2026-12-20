import assert from "node:assert/strict";
import { test } from "node:test";

import { dirOf, resolveLocale, STRINGS, translate } from "../src/i18n.js";
import { initSlideshow, parseYouTubeId, youTubeEmbedUrl, youTubeThumbnailUrl } from "../src/widgets.js";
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

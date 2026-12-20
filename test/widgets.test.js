import assert from "node:assert/strict";
import { test } from "node:test";

import { dirOf, resolveLocale, STRINGS, translate } from "../src/i18n.js";
import { initSlideshow, parseYouTubeId, youTubeEmbedUrl, youTubeThumbnailUrl } from "../src/widgets.js";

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

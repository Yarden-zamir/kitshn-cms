import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { duplicateItem, renderField } from "../src/fields.js";
import { translator } from "../src/i18n.js";
import { getByPath, setByPath } from "../src/path.js";
import { installTestDom } from "./helpers/interactive-dom.js";

let env = null;
afterEach(() => {
  env?.restore();
  env = null;
});

function makeCtx(initial, extra = {}) {
  let data = structuredClone(initial);
  const host = env.doc.createElement("div");
  env.doc.body.append(host);
  const ui = new Map();
  const sets = [];
  const ctx = {
    t: translator(extra.locale ?? "en"),
    locale: extra.locale ?? "en",
    config: extra.config ?? { locales: ["en", "he"] },
    sectionId: "sec",
    ui,
    host,
    get(path) {
      return path ? getByPath(data, path) : data;
    },
    getStore() {
      return extra.store ?? { sec: data };
    },
    set(path, value, opts) {
      sets.push({ path, value, opts });
      data = path ? setByPath(data, path, value) : value;
    },
    endTyping() {},
    async upload(file, _field, opts) {
      opts?.onStage?.("preparing");
      opts?.onStage?.("uploading");
      if (extra.uploadImpl) return extra.uploadImpl(file, opts);
      return { id: "u-new", src: "/_kitshn/uploads/u-new", width: 800, height: 600, filename: file.name };
    },
    getData: () => data,
    sets,
  };
  return ctx;
}

test("paragraphs: string-backed value edits cleanly as an array without throwing PathError", () => {
  env = installTestDom();
  const ctx = makeCtx({ intro: "First paragraph\n\nSecond paragraph" });
  const el = renderField(ctx, { key: "intro", type: "paragraphs", label: "Intro" }, "intro");
  const areas = el.querySelectorAll("textarea");
  assert.equal(areas.length, 2);
  assert.equal(areas[0].value, "First paragraph");

  // Typing in paragraph 0 converts string backing to array safely.
  areas[0].value = "Updated first";
  areas[0].dispatchEvent({ type: "input" });
  assert.deepEqual(ctx.getData().intro, ["Updated first", "Second paragraph"]);

  // Subsequent typing writes via path index.
  areas[1].value = "Updated second";
  areas[1].dispatchEvent({ type: "input" });
  assert.deepEqual(ctx.getData().intro, ["Updated first", "Updated second"]);
});

test("image and gallery preserve bilingual alt and caption objects without clobbering sibling locales", () => {
  env = installTestDom();
  const ctx = makeCtx(
    {
      cover: { src: "/a.jpg", alt: { en: "Olive tree", he: "עץ זית" }, width: 1200, height: 800, uploadId: "u1" },
      photos: [{ src: "/b.jpg", alt: { he: "תמונה", ar: "صورة" }, caption: { he: "כיתוב", ar: "تسمية" } }],
    },
    { config: { locales: ["he", "ar"] } },
  );

  const imgField = renderField(ctx, { key: "cover", type: "image", label: "Cover" }, "cover");
  const heAlt = imgField.querySelector('input[lang="he"]');
  assert.ok(heAlt, "renders per-locale alt input");
  assert.equal(heAlt.value, "עץ זית");
  heAlt.value = "עץ זית עתיק";
  heAlt.dispatchEvent({ type: "input" });
  assert.deepEqual(ctx.getData().cover.alt, { en: "Olive tree", he: "עץ זית עתיק" });

  // Remove photo clears src, width, height and uploadId cleanly.
  const removeBtn = imgField.querySelector(".kcms-btn-danger");
  assert.ok(removeBtn, "Remove photo button rendered when image has src");
  removeBtn.click();
  assert.equal(ctx.getData().cover.src, "");
  assert.equal(ctx.getData().cover.width, undefined);
  assert.equal(ctx.getData().cover.height, undefined);
  assert.equal(ctx.getData().cover.uploadId, undefined);

  // Gallery preserves sibling locales on both alt and caption.
  const galField = renderField(ctx, { key: "photos", type: "gallery", label: "Photos" }, "photos");
  const arInputs = galField.querySelectorAll('input[lang="ar"]');
  assert.equal(arInputs.length, 2, "both alt and caption render ar inputs");
  arInputs[0].value = "صورة جديدة";
  arInputs[0].dispatchEvent({ type: "input" });
  arInputs[1].value = "تسمية جديدة";
  arInputs[1].dispatchEvent({ type: "input" });
  assert.deepEqual(ctx.getData().photos[0].alt, { he: "תמונה", ar: "صورة جديدة" });
  assert.deepEqual(ctx.getData().photos[0].caption, { he: "כיתוב", ar: "تسمية جديدة" });
});

test("gallery dragend resets drag state and ignores dragstart originating inside inputs", () => {
  env = installTestDom();
  const ctx = makeCtx({
    photos: [
      { src: "/1.jpg", alt: "One", caption: "" },
      { src: "/2.jpg", alt: "Two", caption: "" },
    ],
  });
  const el = renderField(ctx, { key: "photos", type: "gallery", label: "Photos" }, "photos");
  const cards = el.querySelectorAll(".kcms-gallery-card");
  const altInput = cards[0].querySelector("input");

  // Starting drag inside an input is prevented so text selection works.
  let prevented = false;
  cards[0].dispatchEvent({
    type: "dragstart",
    target: altInput,
    preventDefault() {
      prevented = true;
    },
  });
  assert.equal(prevented, true);

  // Valid card dragstart -> dragover -> cancelled dragend clears .is-drop-target and resets dragFrom so dropzone still accepts files!
  cards[0].dispatchEvent({ type: "dragstart", target: cards[0], dataTransfer: { setData() {} } });
  cards[1].dispatchEvent({ type: "dragover", target: cards[1] });
  assert.equal(cards[1].classList.contains("is-drop-target"), true);
  cards[0].dispatchEvent({ type: "dragend", target: cards[0] });
  assert.equal(cards[1].classList.contains("is-drop-target"), false);

  // Dropzone dragover now works again (dragFrom was reset to null!).
  const dropzone = el.querySelector(".kcms-dropzone");
  dropzone.dispatchEvent({ type: "dragover", target: dropzone });
  assert.equal(dropzone.classList.contains("is-over"), true);
});

test("renderList: persistent search, foldText value-only matching, filterBy, scrollTop, uniqueKey add/duplicate, live title update, and disabled reorder when filtered", () => {
  env = installTestDom();
  const listField = {
    key: "places",
    type: "list",
    label: "Places",
    itemNoun: "place",
    itemLabel: "{locale}.name",
    uniqueKey: "slug",
    filterBy: "category",
    defaultItem: { slug: "new-place", category: "food", en: { name: "New place" }, he: { name: "" }, ar: { name: "" } },
    fields: [
      { key: "slug", type: "text", label: "Slug" },
      {
        key: "category",
        type: "select",
        label: "Category",
        options: [
          { value: "food", label: "Food" },
          { value: "craft", label: "Craft" },
        ],
      },
      {
        type: "bilingual",
        locales: ["en", "he", "ar"],
        fields: [{ key: "name", type: "text", label: "Name" }],
      },
    ],
  };

  const initialItems = [
    { slug: "bakery", category: "food", en: { name: "Olive Bakery" }, he: { name: "מאפיית זית" }, ar: { name: "مخبز الزيتون" } },
    { slug: "pottery", category: "craft", en: { name: "Clay Studio" }, he: { name: "סטודיו קרמיקה" }, ar: { name: "إِبْرَاهِيم" } },
    { slug: "cafe", category: "food", en: { name: "Hill Cafe" }, he: { name: "קפה בגבעה" }, ar: { name: "مقهى" } },
    { slug: "weaver", category: "craft", en: { name: "Loom House" }, he: { name: "בית האריגה" }, ar: { name: "نسيج" } },
    { slug: "honey", category: "food", en: { name: "Wild Honey" }, he: { name: "דבש בר" }, ar: { name: "عسل" } },
    { slug: "olive-mill", category: "food", en: { name: "Stone Mill" }, he: { name: "בית בד" }, ar: { name: "معصرة" } },
  ];
  const ctx = makeCtx({ places: initialItems }, { config: { locales: ["en", "he", "ar"] } });
  const el = renderField(ctx, listField, "places");

  const search = el.querySelector(".kcms-search");
  const itemsBox = el.querySelector(".kcms-list-items");
  const count = el.querySelector(".kcms-list-count");
  assert.ok(search, "search input mounted for >5 items");
  assert.equal(count.textContent, "6 / 6");

  // Search does NOT remount the input element while typing!
  search.focus();
  search.value = "ابراهيم"; // Arabic without hamza/harakat matches "إِبْرَاهِيم"!
  search.dispatchEvent({ type: "input" });
  assert.equal(el.querySelector(".kcms-search"), search, "exact same search DOM node preserved");
  assert.equal(env.doc.activeElement, search, "search input keeps focus while typing");
  assert.equal(count.textContent, "1 / 6");
  assert.equal(el.querySelectorAll(".kcms-list-item").length, 1);

  // Reorder buttons are disabled while search is active!
  const moveDownBtn = el.querySelector('.kcms-list-toolbar button[title*="Clear search"]');
  assert.ok(moveDownBtn, "reorder button explains why it is disabled during filter");
  assert.equal(moveDownBtn.disabled, true);

  // Search matches VALUES only, NOT JSON keys like "category"!
  search.value = "category";
  search.dispatchEvent({ type: "input" });
  assert.equal(el.querySelectorAll(".kcms-list-item").length, 0);

  // Clear search, test filterBy chips.
  search.value = "";
  search.dispatchEvent({ type: "input" });
  assert.equal(el.querySelectorAll(".kcms-list-item").length, 6);
  const craftChip = el.querySelectorAll(".kcms-list-filters .kcms-pill").find((p) => p.textContent.includes("Craft"));
  assert.ok(craftChip, "filterBy renders Craft chip");
  craftChip.click();
  assert.equal(el.querySelectorAll(".kcms-list-item").length, 2);

  // ScrollTop preserved across selection.
  itemsBox.scrollTop = 120;
  el.querySelectorAll(".kcms-list-item")[1].click();
  assert.equal(itemsBox.scrollTop, 120);

  // Live update of .kcms-list-title and master label when editing in detail pane.
  const enNameInput = el.querySelector('.kcms-list-detail .kcms-locale[lang="en"] input');
  enNameInput.value = "Loom House Renamed";
  enNameInput.dispatchEvent({ type: "input" });
  assert.equal(el.querySelector(".kcms-list-title").textContent, "Loom House Renamed");
  assert.ok(el.querySelector(".kcms-list-item.is-selected .kcms-list-label").textContent.includes("Loom House Renamed"));

  // Add clears active filter and deduplicates uniqueKey on repeated adds!
  const addBtn = el.querySelector(".kcms-list-master > .kcms-btn");
  addBtn.click();
  assert.equal(ctx.getData().places.length, 7);
  assert.equal(ctx.getData().places[6].slug, "new-place");
  assert.equal(el.querySelectorAll(".kcms-list-item").length, 7, "filter cleared on Add so new item is visible");
  addBtn.click();
  assert.equal(ctx.getData().places[7].slug, "new-place-2", "uniqueKey deduplicated on Add");

  // duplicateItem handles empty uniqueKey cleanly (never "-copy").
  const dupEmpty = duplicateItem({ uniqueKey: "slug" }, [{ slug: "" }], 0);
  assert.equal(dupEmpty.slug, "item-copy");
});

test("youtube, email, phone, url dir, select fallback, primitive list (of) and invalid bilingual tab dot", () => {
  env = installTestDom();
  const ctx = makeCtx({
    url: "https://example.com",
    email: "bad-email",
    phone: "+972 52-123-4567",
    video: "https://youtu.be/aqz-KE-bpKQ",
    choice: "unlisted",
    tags: ["wood", "olive"],
    titles: { en: "Valid title", he: "" },
  });

  // URL defaults to dir="ltr".
  const urlEl = renderField(ctx, { key: "url", type: "url", label: "Site" }, "url");
  assert.equal(urlEl.querySelector("input").getAttribute("dir"), "ltr");

  // Email renders type="email" + dir="ltr" + validation error on invalid email.
  const emailEl = renderField(ctx, { key: "email", type: "email", label: "Email" }, "email");
  assert.equal(emailEl.querySelector("input").getAttribute("type"), "email");
  assert.equal(emailEl.querySelector("input").getAttribute("dir"), "ltr");
  assert.equal(emailEl.classList.contains("has-error"), true);

  // Phone renders type="tel" + dir="ltr".
  const phoneEl = renderField(ctx, { key: "phone", type: "phone", label: "Phone" }, "phone");
  assert.equal(phoneEl.querySelector("input").getAttribute("type"), "tel");
  assert.equal(phoneEl.querySelector("input").getAttribute("dir"), "ltr");
  assert.equal(phoneEl.classList.contains("has-error"), false);

  // YouTube renders live thumbnail preview.
  const ytEl = renderField(ctx, { key: "video", type: "youtube", label: "Video" }, "video");
  const ytPreview = ytEl.querySelector(".kcms-yt-preview");
  assert.equal(ytPreview.hidden, false);
  assert.equal(ytPreview.querySelector("img").src, "https://i.ytimg.com/vi/aqz-KE-bpKQ/hqdefault.jpg");

  // Select renders fallback option for unlisted values instead of silently displaying option 0.
  const selEl = renderField(ctx, { key: "choice", type: "select", label: "Choice", options: ["a", "b"] }, "choice");
  const opts = selEl.querySelectorAll("option");
  assert.equal(opts.length, 3);
  assert.equal(opts[0].value, "unlisted");
  assert.equal(opts[0].selected, true);

  // Primitive list with `of` supports edit, add, reorder and remove.
  const tagsEl = renderField(ctx, { key: "tags", type: "list", label: "Tags", of: { type: "text" } }, "tags");
  assert.equal(tagsEl.querySelectorAll("input").length, 2);
  tagsEl.querySelectorAll("input")[0].value = "cedar";
  tagsEl.querySelectorAll("input")[0].dispatchEvent({ type: "input" });
  assert.deepEqual(ctx.getData().tags, ["cedar", "olive"]);
  tagsEl.querySelector(".kcms-prim-list > .kcms-btn").click();
  assert.deepEqual(ctx.getData().tags, ["cedar", "olive", ""]);

  // Bilingual marks invalid inactive tab with error dot.
  const biEl = renderField(ctx, { key: "titles", type: "bilingual", required: true, layout: "tabs" }, "titles");
  const heTab = biEl.querySelector('button[role="tab"][data-locale="he"]');
  assert.equal(heTab.classList.contains("has-error"), true);
  assert.equal(heTab.querySelector(".kcms-tab-error-dot").hidden, false);
});

test("optionsFrom dynamic select, multi-word/phone list search, filter pre-populate, >5 scroll strip and gallery Undo toast", () => {
  env = installTestDom();
  const store = {
    categories: {
      items: [
        { id: "food", name: { en: "Food & Dining" } },
        { id: "craft", name: { en: "Artisans" } },
        { id: "tours", name: { en: "Guided Tours" } },
        { id: "stays", name: { en: "Guesthouses" } },
        { id: "music", name: { en: "Music" } },
        { id: "nature", name: { en: "Nature" } },
      ],
    },
  };
  const listField = {
    key: "places",
    type: "list",
    label: "Places",
    itemLabel: "{locale}.name",
    uniqueKey: "slug",
    filterBy: "category",
    fields: [
      { key: "slug", type: "text", label: "Slug" },
      {
        key: "category",
        type: "select",
        label: "Category",
        optionsFrom: { section: "categories", path: "items", valueKey: "id", labelKey: "name.{locale}" },
      },
      { key: "phone", type: "phone", label: "Phone" },
      { type: "bilingual", locales: ["en"], fields: [{ key: "name", type: "text", label: "Name" }] },
      { key: "photos", type: "gallery", label: "Photos" },
    ],
  };
  const ctx = makeCtx(
    {
      places: [
        { slug: "olive", category: "food", phone: "052-111-2222", en: { name: "Olive Kitchen" }, photos: [{ src: "/_kitshn/uploads/secret-token.jpg", alt: "Dish" }] },
        { slug: "clay", category: "craft", phone: "054-333-4444", en: { name: "Clay Studio" }, photos: [] },
        { slug: "a", category: "tours", phone: "", en: { name: "Trail A" }, photos: [] },
        { slug: "b", category: "stays", phone: "", en: { name: "Inn B" }, photos: [] },
        { slug: "c", category: "music", phone: "", en: { name: "Hall C" }, photos: [] },
        { slug: "d", category: "nature", phone: "", en: { name: "Park D" }, photos: [] },
      ],
    },
    { config: { locales: ["en"] }, store },
  );

  const el = renderField(ctx, listField, "places");
  // >5 filter chips -> horizontal scroll strip class!
  const filtersEl = el.querySelector(".kcms-list-filters");
  assert.equal(filtersEl.classList.contains("is-scroll"), true);
  assert.ok(filtersEl.textContent.includes("Food & Dining"), "filterBy chips resolved from optionsFrom");

  // Select dropdown options resolved dynamically from categories section!
  const catSelect = el.querySelector(".kcms-list-detail select");
  assert.ok(catSelect.querySelectorAll("option").some((o) => o.value === "nature" && o.textContent === "Nature"));

  // Search skips photo src URLs, matches digit-stripped phone, and auto-selects first visible item!
  const search = el.querySelector(".kcms-search");
  search.value = "secret-token";
  search.dispatchEvent({ type: "input" });
  assert.equal(el.querySelectorAll(".kcms-list-item").length, 0, "photos[].src is excluded from search");

  search.value = "0543334444";
  search.dispatchEvent({ type: "input" });
  assert.equal(el.querySelectorAll(".kcms-list-item").length, 1, "digit-stripped phone search matches");
  assert.equal(el.querySelector(".kcms-list-title").textContent, "Clay Studio", "auto-selected first visible match");

  // Adding while filtered pre-populates filterBy field with the active filter!
  search.value = "";
  search.dispatchEvent({ type: "input" });
  const craftChip = el.querySelectorAll(".kcms-list-filters .kcms-pill").find((p) => p.textContent.includes("Artisans"));
  craftChip.click();
  const addBtn = el.querySelector(".kcms-list-master > .kcms-btn");
  addBtn.click();
  assert.equal(ctx.getData().places.at(-1).category, "craft", "new item pre-populated with active filterBy category");

  // Gallery delete shows an Undo toast that restores the deleted photo!
  const galCtx = makeCtx({ photos: [{ src: "/a.jpg", alt: "First", caption: "Cap" }] });
  const galEl = renderField(galCtx, { key: "photos", type: "gallery", label: "Photos" }, "photos");
  // Visible field labels for Alt & Caption exist.
  assert.equal(galEl.querySelectorAll(".kcms-gallery-field-label").length, 2);
  galEl.querySelector(".kcms-gallery-card .kcms-btn-danger").click();
  assert.equal(galCtx.getData().photos.length, 0);
  const undoToastBtn = galCtx.host.querySelector(".kcms-toast-action");
  assert.ok(undoToastBtn, "Undo toast action rendered after gallery delete");
  undoToastBtn.click();
  assert.equal(galCtx.getData().photos.length, 1, "Undo toast restored deleted photo");
  assert.equal(galCtx.getData().photos[0].src, "/a.jpg");
});

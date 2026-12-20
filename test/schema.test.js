import assert from "node:assert/strict";
import { test } from "node:test";

import {
  defaultForField,
  defaultItemFor,
  defaultsForFields,
  fieldAtPath,
  FIELD_TYPES,
  humanize,
  itemLabel,
  labelOf,
  validateFields,
  validateSchema,
  validateValue,
} from "../src/schema.js";

const tours = {
  key: "tours",
  type: "list",
  itemLabel: "{locale}.title",
  fields: [
    { key: "slug", type: "text", required: true },
    { type: "bilingual", fields: [{ key: "title", type: "text" }, { key: "body", type: "paragraphs" }] },
    { key: "priceIls", type: "number", min: 0 },
    { key: "photos", type: "gallery" },
  ],
};

const config = {
  sections: [
    {
      id: "pages",
      fields: [
        { key: "home", type: "bilingual", fields: [{ key: "welcomeTitle", type: "text", label: { en: "Welcome title", he: "כותרת" } }] },
        { key: "tagline", type: "bilingual" },
        tours,
        { key: "cover", type: "image" },
        { key: "contact", type: "object", fields: [{ key: "email", type: "text" }, { key: "site", type: "url" }] },
        { key: "layout", type: "select", options: ["grid", { value: "list", label: "List" }] },
      ],
    },
  ],
  collections: [{ name: "inquiries" }],
};

test("every field type is known and the sample schema is valid", () => {
  assert.equal(FIELD_TYPES.length, 15);
  assert.deepEqual(validateSchema(config), []);
});

test("validateSchema reports bad ids, duplicates, unknown types and missing options", () => {
  const problems = validateSchema({
    sections: [
      { id: "bad id!", fields: [] },
      { id: "a", fields: [{ key: "x", type: "text" }, { key: "x", type: "text" }, { key: "y", type: "wat" }, { key: "s", type: "select" }, { type: "text" }, { key: "a.b", type: "text" }] },
      { id: "a", fields: [{ key: "l", type: "list", fields: "nope" }] },
    ],
    collections: [{ name: "c" }, { name: "c" }, {}],
  });
  const text = problems.join("\n");
  for (const needle of ["id must be", "duplicate key", 'unknown type "wat"', "select needs options", "key is required", "plain name", 'duplicate section id "a"', "fields must be an array", 'duplicate collection "c"', "name is required"])
    assert.ok(text.includes(needle), `missing: ${needle}\n${text}`);
});

test("defaults per type, bilingual groups and list items", () => {
  assert.equal(defaultForField({ type: "text" }), "");
  assert.equal(defaultForField({ type: "number" }), null);
  assert.equal(defaultForField({ type: "boolean" }), false);
  assert.deepEqual(defaultForField({ type: "gallery" }), []);
  assert.deepEqual(defaultForField({ type: "image" }), { src: "", alt: "" });
  assert.equal(defaultForField({ type: "image", valueFormat: "src" }), "");
  assert.equal(defaultForField({ type: "select", options: [{ value: "a" }] }), "a");
  assert.deepEqual(defaultForField({ type: "bilingual" }), { en: "", he: "" });
  const item = defaultItemFor(tours);
  assert.deepEqual(item, { slug: "", en: { title: "", body: [] }, he: { title: "", body: [] }, priceIls: null, photos: [] });
  assert.deepEqual(defaultItemFor({ ...tours, defaultItem: { slug: "new" } }), { slug: "new" });
  let n = 0;
  assert.deepEqual(defaultItemFor({ ...tours, defaultItem: () => ({ n: ++n }) }), { n: 1 });
  assert.deepEqual(defaultsForFields([{ key: "a", type: "text", default: "x" }]), { a: "x" });
});

test("validateValue codes", () => {
  assert.deepEqual(validateValue({ key: "t", type: "text", required: true }, ""), [{ path: "t", message: "required" }]);
  assert.deepEqual(validateValue({ type: "text", maxLength: 2 }, "abc", "t"), [{ path: "t", message: "too-long" }]);
  assert.deepEqual(validateValue({ type: "url" }, "javascript:alert(1)", "u"), [{ path: "u", message: "invalid-url" }]);
  assert.deepEqual(validateValue({ type: "url" }, "//evil.com/x", "u"), [{ path: "u", message: "invalid-url" }]);
  assert.deepEqual(validateValue({ type: "url" }, "https:///bad", "u"), [{ path: "u", message: "invalid-url" }]);
  assert.deepEqual(validateValue({ type: "url" }, "/contact", "u"), []);
  assert.deepEqual(validateValue({ type: "url" }, "https://wa.me/972", "u"), []);
  assert.deepEqual(validateValue({ type: "email" }, "not-an-email", "e"), [{ path: "e", message: "invalid-email" }]);
  assert.deepEqual(validateValue({ type: "email" }, "owner@example.com", "e"), []);
  assert.deepEqual(validateValue({ type: "phone" }, "abc", "p"), [{ path: "p", message: "invalid-phone" }]);
  assert.deepEqual(validateValue({ type: "phone" }, "+972 52-123-4567", "p"), []);
  assert.deepEqual(validateValue({ type: "youtube" }, "https://example.com/nope", "y"), [{ path: "y", message: "invalid-youtube" }]);
  assert.deepEqual(validateValue({ type: "youtube" }, "https://youtu.be/aqz-KE-bpKQ", "y"), []);
  assert.deepEqual(validateValue({ type: "youtube" }, "aqz-KE-bpKQ", "y"), []);
  assert.deepEqual(validateValue({ type: "number", min: 0 }, -1, "n"), [{ path: "n", message: "too-small" }]);
  assert.deepEqual(validateValue({ type: "select", options: ["a"] }, "b", "s"), [{ path: "s", message: "invalid-option" }]);
  const primList = { key: "tags", type: "list", of: { type: "email" } };
  assert.deepEqual(validateSchema({ sections: [{ id: "s", fields: [primList] }] }), []);
  assert.equal(defaultItemFor(primList), "");
  assert.deepEqual(validateValue(primList, ["a@b.co", "bad"], "tags"), [{ path: "tags[1]", message: "invalid-email" }]);
  assert.equal(fieldAtPath({ sections: [{ id: "s", fields: [primList] }] }, "s", "tags[0]").type, "email");
  const problems = validateFields(config.sections[0].fields, { tours: [{ slug: "", en: { title: "x" } }], contact: { site: "nope" } });
  assert.deepEqual(problems, [
    { path: "tours[0].slug", message: "required" },
    { path: "contact.site", message: "invalid-url" },
  ]);
});

test("fieldAtPath resolves locales, list items and slug selectors", () => {
  assert.equal(fieldAtPath(config, "pages", "home.he.welcomeTitle").label.he, "כותרת");
  assert.equal(fieldAtPath(config, "pages", "tours[slug=ramadan-nights].en.title").type, "text");
  assert.equal(fieldAtPath(config, "pages", "tours[2].photos").type, "gallery");
  assert.equal(fieldAtPath(config, "pages", "tours[0].en.body").type, "paragraphs");
  assert.equal(fieldAtPath(config, "pages", "tours[0].en.body[1]").type, "textarea");
  assert.equal(fieldAtPath(config, "pages", "tours[0].photos[0]").type, "image");
  assert.equal(fieldAtPath(config, "pages", "tagline.he").type, "text");
  assert.equal(fieldAtPath(config, "pages", "contact.site").type, "url");
  assert.equal(fieldAtPath(config, "pages", "tours[0]").type, "object");
  assert.equal(fieldAtPath(config, "pages", "nope"), null);
  assert.equal(fieldAtPath(config, "missing", "x"), null);
  assert.equal(fieldAtPath(config, "pages", "home.fr.welcomeTitle"), null);
});

test("labels and item names", () => {
  assert.equal(labelOf({ en: "Home", he: "בית" }, "he"), "בית");
  assert.equal(labelOf({ en: "Home" }, "he"), "Home");
  assert.equal(labelOf({ en: "", he: "שלום" }, "en"), "שלום");
  assert.equal(humanize("welcomeTitle"), "Welcome title");
  assert.equal(humanize("price_ils"), "Price ils");
  assert.equal(itemLabel(tours, { en: { title: "Ramadan" }, he: { title: "רמדאן" } }, 0, "he"), "רמדאן");
  assert.equal(itemLabel(tours, { slug: "raw-slug", he: { title: "" }, en: { title: "English Title" } }, 0, "he"), "English Title");
  assert.equal(itemLabel(tours, { slug: "raw-slug", ar: { title: "عنوان عربي" } }, 0, "he"), "عنوان عربي");
  assert.equal(itemLabel({ type: "list", fields: [] }, { slug: "s" }, 0), "s");
  assert.equal(itemLabel({ type: "list", fields: [] }, {}, 4), "#5");
  assert.equal(itemLabel({ type: "list", fields: [], itemLabel: (it) => it.q }, { q: "Q?" }, 0), "Q?");
});

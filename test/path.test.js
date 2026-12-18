import assert from "node:assert/strict";
import { test } from "node:test";

import {
  cloneJson,
  countChanges,
  deepEqual,
  deepMerge,
  deleteByPath,
  formatPath,
  getByPath,
  joinPath,
  parsePath,
  PathError,
  setByPath,
} from "../src/path.js";

const data = () => ({
  home: { en: { welcomeTitle: "Welcome" }, he: { welcomeTitle: "ברוכים הבאים" } },
  galleries: [
    { slug: "wooden-bathtubs", en: { title: "Wooden bathtubs" }, photos: [{ src: "/a.jpg" }] },
    { slug: "tables", en: { title: "Tables" }, photos: [] },
  ],
  tours: [{ slug: "ramadan-nights", photos: [{ src: "/r1.jpg" }, { src: "/r2.jpg" }] }],
  products: [{ priceIls: 120 }, { priceIls: 80 }],
});

test("parsePath handles keys, indexes, selectors and quotes", () => {
  assert.deepEqual(parsePath("home.en.welcomeTitle"), ["home", "en", "welcomeTitle"]);
  assert.deepEqual(parsePath("products[0].priceIls"), ["products", 0, "priceIls"]);
  assert.deepEqual(parsePath("galleries[slug=wooden-bathtubs].en.title"), ["galleries", { key: "slug", value: "wooden-bathtubs" }, "en", "title"]);
  assert.deepEqual(parsePath('items[name="a ] b"]'), ["items", { key: "name", value: "a ] b" }]);
  assert.deepEqual(parsePath('["odd key"].x'), ["odd key", "x"]);
  assert.deepEqual(parsePath(""), []);
  assert.throws(() => parsePath("a[0"), PathError);
  assert.throws(() => parsePath("a.__proto__.b"), PathError);
  assert.throws(() => parsePath("constructor"), PathError);
});

test("formatPath and joinPath round-trip", () => {
  const path = "galleries[slug=wooden-bathtubs].photos[2].alt";
  assert.equal(formatPath(parsePath(path)), path);
  assert.equal(joinPath("", "a"), "a");
  assert.equal(joinPath("a", 3), "a[3]");
  assert.equal(joinPath("a", "b"), "a.b");
  assert.equal(joinPath("a", ""), "a");
  assert.equal(joinPath("a", "[slug=x]"), "a[slug=x]");
});

test("getByPath reads nested keys, indexes and slug selectors", () => {
  const d = data();
  assert.equal(getByPath(d, "home.en.welcomeTitle"), "Welcome");
  assert.equal(getByPath(d, "galleries[slug=wooden-bathtubs].en.title"), "Wooden bathtubs");
  assert.deepEqual(getByPath(d, "tours[slug=ramadan-nights].photos"), [{ src: "/r1.jpg" }, { src: "/r2.jpg" }]);
  assert.equal(getByPath(d, "products[0].priceIls"), 120);
  assert.equal(getByPath(d, "products.1.priceIls"), 80);
  assert.equal(getByPath(d, "galleries[slug=missing].en.title"), undefined);
  assert.equal(getByPath(d, "home.fr.welcomeTitle"), undefined);
  assert.equal(getByPath(d, "home.en.welcomeTitle.length"), undefined, "never reads properties of strings");
  assert.equal(getByPath(null, "a"), undefined);
  assert.equal(getByPath(d, "toString"), undefined, "never reads inherited properties");
});

test("setByPath is immutable and shares untouched branches", () => {
  const d = data();
  const frozen = structuredClone(d);
  const next = setByPath(d, "galleries[slug=wooden-bathtubs].en.title", "Bathtubs");
  assert.deepEqual(d, frozen, "input unchanged");
  assert.equal(next.galleries[0].en.title, "Bathtubs");
  assert.notEqual(next.galleries, d.galleries);
  assert.notEqual(next.galleries[0], d.galleries[0]);
  assert.equal(next.galleries[1], d.galleries[1], "sibling item shared");
  assert.equal(next.home, d.home, "other branch shared");
  assert.equal(next.tours, d.tours);

  const priced = setByPath(d, "products[0].priceIls", 150);
  assert.equal(priced.products[0].priceIls, 150);
  assert.equal(d.products[0].priceIls, 120);

  const photos = setByPath(d, "tours[slug=ramadan-nights].photos", []);
  assert.deepEqual(photos.tours[0].photos, []);
  assert.equal(photos.tours[0].slug, "ramadan-nights");
});

test("setByPath creates missing containers and rejects bad shapes", () => {
  assert.deepEqual(setByPath(undefined, "a.b", 1), { a: { b: 1 } });
  assert.deepEqual(setByPath({}, "list[1].x", 2), { list: [null, { x: 2 }] });
  assert.deepEqual(setByPath({ a: 1 }, "", 5), 5);
  assert.throws(() => setByPath(data(), "galleries[slug=nope].title", "x"), PathError);
  assert.throws(() => setByPath({ a: "text" }, "a.b", 1), PathError);
  assert.throws(() => setByPath({ a: {} }, "a[0]", 1), PathError);
  assert.throws(() => setByPath({}, "__proto__.polluted", 1), PathError);
  assert.equal({}.polluted, undefined);
});

test("deleteByPath removes keys and array items without mutation", () => {
  const d = data();
  const next = deleteByPath(d, "galleries[slug=tables]");
  assert.equal(next.galleries.length, 1);
  assert.equal(d.galleries.length, 2);
  const noKey = deleteByPath(d, "home.he");
  assert.deepEqual(Object.keys(noKey.home), ["en"]);
  assert.equal(deleteByPath(d, "missing.path"), d);
});

test("cloneJson, deepEqual, deepMerge and countChanges", () => {
  const d = data();
  const copy = cloneJson(d);
  assert.notEqual(copy, d);
  assert.ok(deepEqual(copy, d));
  assert.equal(cloneJson(undefined), undefined);
  assert.ok(!deepEqual({ a: [1, 2] }, { a: [2, 1] }));
  assert.ok(deepEqual({ a: 1, b: undefined }, { a: 1 }));

  const merged = deepMerge({ a: { x: 1, y: 2 }, list: [1, 2, 3], keep: true }, { a: { y: 3 }, list: [9] });
  assert.deepEqual(merged, { a: { x: 1, y: 3 }, list: [9], keep: true });
  assert.deepEqual(deepMerge({ a: 1 }, JSON.parse('{"__proto__": {"bad": 1}}')), { a: 1 });
  assert.equal({}.bad, undefined);

  assert.equal(countChanges(d, d), 0);
  const changed = setByPath(setByPath(d, "home.en.welcomeTitle", "Hi"), "products[1].priceIls", 1);
  assert.equal(countChanges(d, changed), 2);
  assert.equal(countChanges([1, 2], [1, 2, 3]), 1);
});

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  contactOf,
  countByStatus,
  filterRows,
  foldText,
  itemsTotal,
  mailtoUrl,
  normalizePhone,
  parseItems,
  rowFields,
  rowStatus,
  whatsappUrl,
} from "../src/inbox.js";

const rows = [
  { id: "1", data: { name: "Dana", email: "dana@example.com", message: "Hello", status: "new" } },
  { id: "2", data: { name: "יוסי", phone: "052-123-4567", message: "שלום", status: "replied" } },
  { id: "3", data: { name: "Old", message: "Archived one", status: "archived" } },
  { id: "4", data: { name: "No status", itemsJson: '[{"name":"Bowl","qty":2,"priceIls":120},{"title":"Spoon","price":"30"}]' } },
];

test("statuses default to new and count per status", () => {
  assert.equal(rowStatus(rows[3]), "new");
  assert.deepEqual(countByStatus(rows), { all: 4, new: 2, replied: 1, archived: 1 });
  assert.equal(rowStatus({ data: { state: "done" } }, { statusField: "state" }), "done");
});

test("filterRows by status and accent/niqqud/harakat-insensitive text values only", () => {
  assert.deepEqual(filterRows(rows, { status: "new" }).map((r) => r.id), ["1", "4"]);
  assert.deepEqual(filterRows(rows, { query: "SHALOM" }).map((r) => r.id), []);
  assert.deepEqual(filterRows(rows, { query: "שָׁלוֹם" }).map((r) => r.id), ["2"]);
  assert.deepEqual(filterRows(rows, { query: "bowl", status: "all" }).map((r) => r.id), ["4"]);
  // Searches values only, not JSON keys like "message", "itemsJson" or "priceIls".
  assert.deepEqual(filterRows(rows, { query: "itemsJson" }).map((r) => r.id), []);
  assert.deepEqual(filterRows(rows, { query: "priceIls" }).map((r) => r.id), []);
  // Multi-word queries require every term to match, and digit-stripped phone search matches formatted phones.
  assert.deepEqual(filterRows(rows, { query: "dana hello" }).map((r) => r.id), ["1"]);
  assert.deepEqual(filterRows(rows, { query: "dana missing" }).map((r) => r.id), []);
  assert.deepEqual(filterRows(rows, { query: "0521234567" }).map((r) => r.id), ["2"]);
  // Arabic harakat, alef, teh marbuta, alef maksura and Hebrew geresh/gershayim normalization.
  assert.equal(foldText("إِبْرَاهِيم"), foldText("ابراهيم"));
  assert.equal(foldText("مَدْرَسَة"), foldText("مدرسه"));
  assert.equal(foldText("مُوسَى"), foldText("موسي"));
  assert.equal(foldText('ת"א'), foldText("תא"));
  assert.equal(foldText("ת״א"), foldText("תא"));
  assert.equal(foldText("ג׳ולי"), foldText("גולי"));
});

test("phone numbers and reply links", () => {
  assert.equal(normalizePhone("052-123-4567"), "972521234567");
  assert.equal(normalizePhone("+972 52 123 4567"), "972521234567");
  assert.equal(normalizePhone("+972 052-123-4567"), "972521234567", "strips trunk 0 after country code");
  assert.equal(normalizePhone("00972 052-123-4567"), "972521234567", "strips trunk 0 after 00-prefixed country code");
  assert.equal(normalizePhone("00972521234567"), "972521234567");
  assert.equal(normalizePhone("+1 (415) 555-0100"), "14155550100");
  assert.equal(normalizePhone("12"), null);
  assert.equal(normalizePhone(null), null);
  assert.equal(whatsappUrl("052-123-4567"), "https://api.whatsapp.com/send?phone=972521234567");
  assert.equal(whatsappUrl("+972 052-123-4567"), "https://api.whatsapp.com/send?phone=972521234567");
  assert.equal(whatsappUrl("052-123-4567", "היי"), "https://api.whatsapp.com/send?phone=972521234567&text=%D7%94%D7%99%D7%99");
  assert.equal(whatsappUrl("abc"), null);
  assert.equal(mailtoUrl("dana@example.com", "Re: Tours"), "mailto:dana@example.com?subject=Re%3A%20Tours");
  assert.equal(mailtoUrl("not an email"), null);
  assert.equal(mailtoUrl("a@b.co?bcc=x@y.z"), null, "no ? header injection");
  assert.equal(mailtoUrl("a@b.co&body=hi"), null, "no & header injection");
  assert.equal(mailtoUrl("a@b.co#frag"), null, "no # fragment injection");
  assert.equal(mailtoUrl('a"b@c.co'), null, "no quote injection");
  assert.equal(mailtoUrl("a@b.co\nBcc:x@y.z"), null, "no control char injection");
});

test("order lines from itemsJson", () => {
  const lines = parseItems(rows[3].data.itemsJson);
  assert.deepEqual(lines.map(({ raw, ...l }) => l), [
    { name: "Bowl", qty: 2, price: 120, total: 240 },
    { name: "Spoon", qty: 1, price: 30, total: 30 },
  ]);
  assert.equal(itemsTotal(lines), 270);
  assert.equal(parseItems("not json"), null);
  assert.equal(parseItems({ a: 1 }), null);
  assert.equal(itemsTotal([{ total: null }]), null);
});

test("rowFields and contactOf", () => {
  assert.deepEqual(rowFields(rows[0]).map((f) => [f.key, f.format]), [
    ["name", "text"],
    ["email", "email"],
    ["message", "text"],
  ]);
  assert.equal(rowFields(rows[3]).find((f) => f.key === "itemsJson").format, "items");
  assert.equal(
    rowFields({ data: { basket: '[{"name":"Cup","qty":1}]' } }, { itemsField: "basket" }).find((f) => f.key === "basket").format,
    "items",
  );
  assert.deepEqual(rowFields(rows[0], { fields: [{ key: "message", format: "multiline" }, { key: "missing" }] }).map((f) => f.key), ["message"]);
  assert.equal(contactOf(rows[1], {}, "phone"), "052-123-4567");
  assert.equal(contactOf(rows[0], {}, "email"), "dana@example.com");
  assert.equal(contactOf(rows[0], { nameField: "message" }, "name"), "Hello");
});

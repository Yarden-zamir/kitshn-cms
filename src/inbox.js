// Pure helpers for the owner inbox: statuses, search, reply links and order lines.

export const DEFAULT_STATUSES = Object.freeze(["new", "replied", "archived"]);

export const statusFieldOf = (col) => col?.statusField ?? "status";
export const statusesOf = (col) => col?.statuses ?? DEFAULT_STATUSES;

/** The status of a row; a row without one is "new". */
export function rowStatus(row, col) {
  const value = row?.data?.[statusFieldOf(col)];
  return typeof value === "string" && value ? value : "new";
}

/** Counts rows per status, plus `all`. */
export function countByStatus(rows, col) {
  const out = { all: rows.length };
  for (const s of statusesOf(col)) out[s] = 0;
  for (const row of rows) {
    const s = rowStatus(row, col);
    out[s] = (out[s] ?? 0) + 1;
  }
  return out;
}

/**
 * Folds text for accent- and diacritic-insensitive search: lowercases, strips Latin marks, Hebrew niqqud,
 * cantillation and quotes/geresh, Arabic harakat and tatweel, and normalizes Arabic alef, alef maksura and teh marbuta.
 */
export function foldText(text) {
  return String(text ?? "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f\u0591-\u05c7\u0610-\u061a\u064b-\u065f\u0670\u06d6-\u06ed\u0640"'׳״]/g, "")
    .replace(/[إأآٱ]/g, "ا")
    .replace(/ى/g, "ي")
    .replace(/ة/g, "ه");
}

function collectValueStrings(node, out) {
  if (typeof node === "string" || typeof node === "number" || typeof node === "boolean") {
    out.push(String(node));
    return;
  }
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) collectValueStrings(item, out);
    return;
  }
  for (const v of Object.values(node)) collectValueStrings(v, out);
}

function isItemsKey(key, col) {
  if (col?.itemsField && key === col.itemsField) return true;
  const k = String(key).toLowerCase();
  return k === "itemsjson" || k === "items" || k === "cart";
}

/** Rows that match a status ("all" for any) and a free-text query over every data value (not keys). */
export function filterRows(rows, { status = "all", query = "" } = {}, col) {
  const q = foldText(query).trim();
  const terms = q ? q.split(/\s+/).filter(Boolean) : [];
  return rows.filter((row) => {
    if (status !== "all" && rowStatus(row, col) !== status) return false;
    if (!terms.length) return true;
    const parts = [];
    const data = row.data && typeof row.data === "object" ? row.data : {};
    for (const [key, val] of Object.entries(data)) {
      if (isItemsKey(key, col)) {
        const lines = parseItems(val);
        if (lines) {
          for (const l of lines) {
            if (l.name) parts.push(l.name);
            if (l.qty !== null && l.qty !== undefined) parts.push(String(l.qty));
            if (l.price !== null) parts.push(String(l.price));
          }
          continue;
        }
      }
      collectValueStrings(val, parts);
    }
    if (row.id !== undefined && row.id !== null) parts.push(String(row.id));
    const joined = parts.join(" ");
    const haystack = foldText(joined);
    const digits = joined.replace(/\D+/g, "");
    return terms.every((term) => {
      if (haystack.includes(term)) return true;
      const td = term.replace(/\D+/g, "");
      return td.length >= 4 && digits.includes(td);
    });
  });
}

/** Digits of an international phone number. Local numbers that start with 0 get `countryCode` (default 972). */
export function normalizePhone(phone, countryCode = "972") {
  if (phone === undefined || phone === null) return null;
  const text = String(phone).trim();
  const plus = text.startsWith("+");
  const cc = String(countryCode ?? "").replace(/\D+/g, "");
  let digits = text.replace(/\D+/g, "");
  if (!digits) return null;
  if (!plus) {
    if (digits.startsWith("00")) digits = digits.slice(2);
    else if (digits.startsWith("0")) digits = cc + digits.slice(1);
  }
  // Strip trunk 0 typed right after the calling code (e.g. "+972 052-123-4567" -> "972521234567").
  if (cc && digits.startsWith(`${cc}0`) && digits.length >= cc.length + 9) {
    digits = cc + digits.slice(cc.length + 1);
  }
  return digits.length >= 8 && digits.length <= 15 ? digits : null;
}

/** A WhatsApp click-to-chat link, or null for an unusable number. */
export function whatsappUrl(phone, text, countryCode) {
  const digits = normalizePhone(phone, countryCode);
  if (!digits) return null;
  return `https://api.whatsapp.com/send?phone=${digits}${text ? `&text=${encodeURIComponent(text)}` : ""}`;
}

const EMAIL_RE = /^[^\s\u0000-\u001F\u007F@<>()[\]\\,;:"'?&#=]+@[^\s\u0000-\u001F\u007F@<>()[\]\\,;:"'?&#=]+\.[^\s\u0000-\u001F\u007F@<>()[\]\\,;:"'?&#=]+$/;

/** A mailto: link, or null for an invalid address. */
export function mailtoUrl(email, subject, body) {
  const address = String(email ?? "").trim();
  if (!EMAIL_RE.test(address)) return null;
  const params = [];
  if (subject) params.push(`subject=${encodeURIComponent(subject)}`);
  if (body) params.push(`body=${encodeURIComponent(body)}`);
  return `mailto:${address}${params.length ? `?${params.join("&")}` : ""}`;
}

const pick = (obj, keys) => {
  for (const k of keys) if (obj[k] !== undefined && obj[k] !== null && obj[k] !== "") return obj[k];
  return undefined;
};

/** Order lines from a JSON string or array: `{ name, qty, price, total }`, or null when not an order. */
export function parseItems(value) {
  let data = value;
  if (typeof value === "string") {
    try {
      data = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(data)) return null;
  const lines = data
    .filter((item) => item && typeof item === "object")
    .map((item) => {
      const name = pick(item, ["name", "title", "product", "label", "slug", "id"]);
      const qty = Number(pick(item, ["qty", "quantity", "count", "amount"]) ?? 1);
      const priceRaw = pick(item, ["price", "priceIls", "unitPrice", "unit_price"]);
      const price = priceRaw === undefined ? null : Number(priceRaw);
      const quantity = Number.isFinite(qty) ? qty : 1;
      return {
        name:
          typeof name === "object" && name !== null
            ? (name.en ?? name.he ?? name.ar ?? Object.values(name).find((v) => typeof v === "string" && v) ?? JSON.stringify(name))
            : String(name ?? ""),
        qty: quantity,
        price: price !== null && Number.isFinite(price) ? price : null,
        total: price !== null && Number.isFinite(price) ? price * quantity : null,
        raw: item,
      };
    });
  return lines;
}

/** The sum of line totals, or null when no line has a price. */
export function itemsTotal(lines) {
  if (!lines || !lines.some((l) => l.total !== null)) return null;
  return lines.reduce((sum, l) => sum + (l.total ?? 0), 0);
}

function guessFormat(key, value, col) {
  if (col?.itemsField && key === col.itemsField) return "items";
  const k = key.toLowerCase();
  if (k.includes("email") || k === "mail") return "email";
  if (k.includes("phone") || k.includes("tel") || k.includes("whatsapp") || k === "mobile") return "phone";
  if (k === "itemsjson" || k === "items" || k === "cart") return "items";
  if (typeof value === "string" && (value.includes("\n") || value.length > 120)) return "multiline";
  return "text";
}

/** The fields of a row in display order, with a display format. */
export function rowFields(row, col) {
  const data = row?.data ?? {};
  const status = statusFieldOf(col);
  if (col?.fields?.length)
    return col.fields
      .filter((f) => data[f.key] !== undefined && data[f.key] !== null && data[f.key] !== "")
      .map((f) => ({ key: f.key, label: f.label, value: data[f.key], format: f.format ?? guessFormat(f.key, data[f.key], col) }));
  return Object.keys(data)
    .filter((key) => key !== status && data[key] !== undefined && data[key] !== null && data[key] !== "")
    .map((key) => ({ key, label: undefined, value: data[key], format: guessFormat(key, data[key], col) }));
}

/** Finds a contact value in a row by configured key or a common name. */
export function contactOf(row, col, kind) {
  const data = row?.data ?? {};
  const configured = kind === "email" ? col?.emailField : kind === "phone" ? col?.phoneField : col?.nameField;
  if (configured) return data[configured] ?? null;
  const names =
    kind === "email"
      ? ["email", "mail", "emailAddress"]
      : kind === "phone"
        ? ["phone", "tel", "whatsapp", "mobile", "phoneNumber"]
        : ["name", "fullName", "full_name", "customerName", "firstName"];
  for (const n of names) if (typeof data[n] === "string" && data[n]) return data[n];
  return null;
}

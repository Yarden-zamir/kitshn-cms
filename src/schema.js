// Content schemas: field types, defaults, validation and lookups from a data path back to its field.

import { getByPath, isPlainObject, parsePath } from "./path.js";
import { parseYouTubeId } from "./widgets.js";

export const FIELD_TYPES = Object.freeze([
  "text",
  "textarea",
  "paragraphs",
  "number",
  "boolean",
  "url",
  "email",
  "phone",
  "youtube",
  "select",
  "image",
  "gallery",
  "object",
  "bilingual",
  "list",
]);

const CONTAINERS = new Set(["object", "bilingual", "list"]);
export const DEFAULT_LOCALES = Object.freeze(["en", "he"]);

const nonEmpty = (v) => (typeof v === "string" && v.trim() ? v : undefined);

/** Picks the text for a locale from a plain string or `{ en, he, ar }`. */
export function labelOf(label, locale = "en") {
  if (label === undefined || label === null) return "";
  if (typeof label === "string") return label;
  if (typeof label === "object") {
    return (
      nonEmpty(label[locale]) ??
      nonEmpty(label.en) ??
      nonEmpty(label.he) ??
      nonEmpty(label.ar) ??
      Object.values(label).find((v) => typeof v === "string" && v.trim()) ??
      label[locale] ??
      label.en ??
      Object.values(label)[0] ??
      ""
    );
  }
  return String(label);
}

/** "welcomeTitle" → "Welcome title", for fields without a label. */
export function humanize(key) {
  const text = String(key ?? "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim()
    .toLowerCase();
  return text ? text[0].toUpperCase() + text.slice(1) : "";
}

export const fieldLabel = (field, locale) => labelOf(field.label, locale) || humanize(field.key);

/** The locales a bilingual field edits. */
export const localesOf = (field, config) => field.locales ?? config?.locales ?? DEFAULT_LOCALES;

/** Resolves static, function, or `optionsFrom` select options into `{ value, label }` pairs. */
export function resolveSelectOptions(field, storeData, config, locale = "en") {
  let raw = [];
  if (typeof field?.options === "function") {
    try {
      const res = field.options(storeData ?? config?.store ?? config?.defaults ?? {}, config);
      if (Array.isArray(res)) raw = res;
    } catch {
      raw = [];
    }
  } else if (isPlainObject(field?.optionsFrom) && field.optionsFrom.section && field.optionsFrom.valueKey) {
    const srcStore = storeData ?? config?.store ?? config?.defaults ?? {};
    const sec = srcStore?.[field.optionsFrom.section] ?? config?.defaults?.[field.optionsFrom.section];
    let arr;
    try {
      arr = field.optionsFrom.path ? getByPath(sec, field.optionsFrom.path) : sec;
    } catch {
      arr = undefined;
    }
    if (Array.isArray(arr)) {
      const fallbacks = [...new Set([locale, "en", "he", "ar"])];
      for (const item of arr) {
        if (!item || typeof item !== "object") continue;
        let val;
        try {
          val = getByPath(item, field.optionsFrom.valueKey);
        } catch {
          val = undefined;
        }
        const value = val === undefined || val === null ? "" : String(val).trim();
        if (!value) continue;
        let lblText = "";
        const lk = field.optionsFrom.labelKey;
        if (typeof lk === "string" && lk) {
          if (lk.includes("{locale}")) {
            for (const loc of fallbacks) {
              try {
                const candidate = getByPath(item, lk.replaceAll("{locale}", loc));
                const text = labelOf(candidate, locale);
                if (typeof text === "string" && text.trim()) {
                  lblText = text.trim();
                  break;
                }
              } catch {
                // Try next locale fallback.
              }
            }
          } else {
            try {
              const candidate = getByPath(item, lk);
              const text = labelOf(candidate, locale);
              if (typeof text === "string" && text.trim()) lblText = text.trim();
            } catch {
              // Fallback to value.
            }
          }
        }
        raw.push({ value, label: lblText || value });
      }
    }
    if (raw.length === 0 && Array.isArray(field.options)) raw = field.options;
  } else if (Array.isArray(field?.options)) {
    raw = field.options;
  }

  const seen = new Set();
  const out = [];
  for (const o of raw) {
    const value = typeof o === "object" && o !== null ? String(o.value ?? "") : String(o ?? "");
    if (seen.has(value)) continue;
    seen.add(value);
    const label = typeof o === "object" && o !== null ? labelOf(o.label, locale) || value : value;
    out.push({ value, label });
  }
  return out;
}

/** The empty value of a field, or its `default`. */
export function defaultForField(field, config) {
  if (field.default !== undefined) return JSON.parse(JSON.stringify(field.default));
  switch (field.type) {
    case "number":
      return null;
    case "boolean":
      return false;
    case "paragraphs":
    case "gallery":
    case "list":
      return [];
    case "image":
      return field.valueFormat === "src" ? "" : { src: "", alt: "" };
    case "select": {
      const first = resolveSelectOptions(field, config?.store ?? config?.defaults, config)[0];
      return first === undefined ? "" : first.value;
    }
    case "object":
      return defaultsForFields(field.fields ?? [], config);
    case "bilingual": {
      const out = {};
      for (const loc of localesOf(field, config))
        out[loc] = field.fields ? defaultsForFields(field.fields, config) : defaultForField(field.of ?? { type: "text" }, config);
      return out;
    }
    default:
      return "";
  }
}

/** An object with the default of every keyed field. A field without a key spreads its value into the object. */
export function defaultsForFields(fields, config) {
  let out = {};
  for (const field of fields) {
    const value = defaultForField(field, config);
    if (field.key) out[field.key] = value;
    else if (isPlainObject(value)) out = { ...out, ...value };
  }
  return out;
}

/** A new item for a list field: `defaultItem` when given, else `of` default or defaults of its fields. */
export function defaultItemFor(field, config) {
  if (field.defaultItem !== undefined) {
    const item = typeof field.defaultItem === "function" ? field.defaultItem() : field.defaultItem;
    return JSON.parse(JSON.stringify(item));
  }
  if (field.of && !field.fields) return defaultForField(field.of, config);
  return defaultsForFields(field.fields ?? [], config);
}

/** The text shown for one item of a list field. Falls back across sibling locales before raw slug/id. */
export function itemLabel(field, item, index, locale = "en") {
  const fallback = `#${index + 1}`;
  if (typeof field.itemLabel === "function") return String(field.itemLabel(item, index, locale) || fallback);
  if (typeof item === "string" && item.trim()) return item.trim();
  if (typeof item === "number") return String(item);
  const fallbacks = [...new Set([locale, "en", "he", "ar"])];
  const candidates = [];
  if (typeof field.itemLabel === "string") {
    if (field.itemLabel.includes("{locale}")) {
      for (const loc of fallbacks) candidates.push(field.itemLabel.replaceAll("{locale}", loc));
    } else {
      candidates.push(field.itemLabel);
    }
  }
  for (const loc of fallbacks) candidates.push(`${loc}.title`);
  candidates.push("title");
  for (const loc of fallbacks) candidates.push(`${loc}.name`);
  candidates.push("name", "label");
  for (const loc of fallbacks) candidates.push(`${loc}.question`);
  candidates.push("question", "slug", "id");
  for (const path of candidates) {
    let value;
    try {
      value = getByPath(item, path);
    } catch {
      value = undefined;
    }
    const text = labelOf(value, locale);
    if (typeof text === "string" && text.trim()) return text.trim();
    if (typeof value === "number") return String(value);
  }
  return fallback;
}

/** Checks a site's section and collection configuration. Returns readable problems; empty when valid. */
export function validateSchema(config) {
  const problems = [];
  const sections = config?.sections ?? [];
  const ids = new Set();
  sections.forEach((section, i) => {
    const where = `sections[${i}]`;
    if (!section || typeof section.id !== "string" || !/^[a-z0-9][a-z0-9_-]{0,62}$/i.test(section.id)) {
      problems.push(`${where}: id must be 1-63 letters, digits, "-" or "_"`);
      return;
    }
    if (ids.has(section.id)) problems.push(`${where}: duplicate section id "${section.id}"`);
    ids.add(section.id);
    checkFields(section.fields, `section "${section.id}"`, problems);
  });
  const names = new Set();
  (config?.collections ?? []).forEach((col, i) => {
    if (!col || typeof col.name !== "string" || !col.name) problems.push(`collections[${i}]: name is required`);
    else if (names.has(col.name)) problems.push(`collections[${i}]: duplicate collection "${col.name}"`);
    else names.add(col.name);
  });
  return problems;
}

function hasSelectOptions(field) {
  return (
    (Array.isArray(field.options) && field.options.length > 0) ||
    typeof field.options === "function" ||
    (isPlainObject(field.optionsFrom) && typeof field.optionsFrom.section === "string" && Boolean(field.optionsFrom.section) && typeof field.optionsFrom.valueKey === "string" && Boolean(field.optionsFrom.valueKey))
  );
}

function checkFields(fields, where, problems) {
  if (!Array.isArray(fields)) {
    problems.push(`${where}: fields must be an array`);
    return;
  }
  const keys = new Set();
  fields.forEach((field, i) => {
    const at = `${where} field ${field && field.key ? `"${field.key}"` : `#${i}`}`;
    if (!field || !FIELD_TYPES.includes(field.type)) {
      problems.push(`${at}: unknown type "${field && field.type}"`);
      return;
    }
    if (field.key !== undefined) {
      if (typeof field.key !== "string" || !field.key || /[.[\]]/.test(field.key))
        problems.push(`${at}: key must be a plain name without ".", "[" or "]"`);
      else if (keys.has(field.key)) problems.push(`${at}: duplicate key`);
      else keys.add(field.key);
    } else if (!(field.type === "bilingual" && field.fields) && field.type !== "object") {
      problems.push(`${at}: key is required`);
    }
    if (field.type === "select" && !hasSelectOptions(field))
      problems.push(`${at}: select needs options`);
    if (typeof field.pattern === "string" && field.pattern) {
      try {
        new RegExp(field.pattern);
      } catch {
        problems.push(`${at}: invalid pattern regex`);
      }
    }
    if (field.type === "object") checkFields(field.fields, at, problems);
    if (field.type === "list") {
      if (field.of && !field.fields) {
        if (!FIELD_TYPES.includes(field.of.type) || CONTAINERS.has(field.of.type))
          problems.push(`${at}: "of" must be a simple field type`);
        else if (field.of.type === "select" && !hasSelectOptions(field.of))
          problems.push(`${at}: select needs options`);
      } else {
        checkFields(field.fields, at, problems);
      }
    }
    if (field.type === "bilingual") {
      if (field.fields) checkFields(field.fields, at, problems);
      else if (field.of && (!FIELD_TYPES.includes(field.of.type) || CONTAINERS.has(field.of.type)))
        problems.push(`${at}: "of" must be a simple field type`);
    }
  });
}

const URL_CONTROLS = /[\u0000-\u001F\u007F-\u009F\u00AD\u200B-\u200F\u2028\u2029\u2060\uFEFF]/;
const EMAIL_RE = /^[^\s\u0000-\u001F\u007F@<>()[\]\\,;:"'?&#=]+@[^\s\u0000-\u001F\u007F@<>()[\]\\,;:"'?&#=]+\.[^\s\u0000-\u001F\u007F@<>()[\]\\,;:"'?&#=]+$/;
const PHONE_RE = /^[\d\s+().\-/*#]+$/;

function isValidUrlValue(raw) {
  if (typeof raw !== "string") return false;
  const url = raw.trim();
  if (!url || URL_CONTROLS.test(url) || url.includes("\\")) return false;
  if (url.startsWith("#")) return true;
  if (url.startsWith("/")) return !url.startsWith("//");
  if (url.startsWith("./") || url.startsWith("../")) return true;
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(url)?.[1].toLowerCase();
  if (scheme === "https" || scheme === "http") return /^https?:\/\/[^/?#@\s]/i.test(url);
  if (scheme === "mailto" || scheme === "tel") return url.length > scheme.length + 1;
  return false;
}

const isEmptyVal = (v) =>
  v === undefined ||
  v === null ||
  (typeof v === "string" && v === "") ||
  (Array.isArray(v) && v.length === 0);

function stripRequired(fields) {
  return (fields ?? []).map((f) => {
    const next = f.required ? { ...f, required: false } : { ...f };
    if (next.fields) next.fields = stripRequired(next.fields);
    return next;
  });
}

function checkRequireOneOf(keys, data, basePath, out) {
  if (!Array.isArray(keys) || keys.length === 0) return;
  const anyFilled = keys.some((k) => {
    try {
      const v = getByPath(data, k);
      return !isEmptyVal(typeof v === "string" ? v.trim() : v);
    } catch {
      return false;
    }
  });
  if (!anyFilled) {
    const first = keys[0];
    out.push({ path: basePath ? `${basePath}.${first}` : first, message: "required" });
  }
}

/** Validates a value against its field. Returns `{ path, message }` problems (message keys are stable codes). */
export function validateValue(field, value, path = field.key ?? "", config) {
  const out = [];
  const empty = isEmptyVal(value);
  if (field.required && empty && field.type !== "bilingual") out.push({ path, message: "required" });
  if (empty) {
    if (field.type === "bilingual" && field.required) out.push({ path, message: "required" });
    return out;
  }
  switch (field.type) {
    case "text":
    case "textarea":
      if (typeof value !== "string") out.push({ path, message: "expected-text" });
      else if (field.maxLength && value.length > field.maxLength) out.push({ path, message: "too-long" });
      else if (typeof field.pattern === "string" && field.pattern) {
        try {
          if (!new RegExp(field.pattern).test(value)) out.push({ path, message: "invalid-pattern" });
        } catch {
          // Ignore invalid schema regex at runtime.
        }
      }
      break;
    case "url":
      if (!isValidUrlValue(value)) out.push({ path, message: "invalid-url" });
      break;
    case "email":
      if (typeof value !== "string" || !EMAIL_RE.test(value.trim())) out.push({ path, message: "invalid-email" });
      break;
    case "phone":
      if (typeof value !== "string" || value.replace(/\D+/g, "").length < 3 || !PHONE_RE.test(value.trim()))
        out.push({ path, message: "invalid-phone" });
      break;
    case "youtube":
      if (typeof value !== "string" || !parseYouTubeId(value)) out.push({ path, message: "invalid-youtube" });
      break;
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value)) out.push({ path, message: "expected-number" });
      else if (field.min !== undefined && value < field.min) out.push({ path, message: "too-small" });
      else if (field.max !== undefined && value > field.max) out.push({ path, message: "too-large" });
      break;
    case "boolean":
      if (typeof value !== "boolean") out.push({ path, message: "expected-boolean" });
      break;
    case "select": {
      const allowed = resolveSelectOptions(field, config?.store, config).map((o) => o.value);
      if (!allowed.includes(value)) out.push({ path, message: "invalid-option" });
      break;
    }
    case "paragraphs":
      if (!Array.isArray(value) || value.some((p) => typeof p !== "string"))
        out.push({ path, message: "expected-paragraphs" });
      break;
    case "image":
      if (typeof value !== "string" && !(isPlainObject(value) && typeof value.src === "string"))
        out.push({ path, message: "expected-image" });
      break;
    case "gallery":
      if (!Array.isArray(value) || value.some((p) => !(isPlainObject(p) && typeof p.src === "string")))
        out.push({ path, message: "expected-gallery" });
      break;
    case "object":
      if (!isPlainObject(value)) out.push({ path, message: "expected-object" });
      else {
        out.push(...validateFields(field.fields ?? [], value, path, config));
        if (field.requireOneOf) checkRequireOneOf(field.requireOneOf, value, path, out);
      }
      break;
    case "bilingual": {
      if (!isPlainObject(value)) {
        out.push({ path, message: "expected-object" });
        break;
      }
      const locales = localesOf(field, config);
      const reqLocales = Array.isArray(field.requiredLocales) ? field.requiredLocales : null;
      const oneOfLocales =
        field.requireOneOf === true
          ? locales
          : Array.isArray(field.requireOneOf) && field.requireOneOf.length > 0
            ? field.requireOneOf
            : null;
      if (field.fields) {
        if (oneOfLocales) {
          for (const inner of field.fields) {
            if (inner.key && inner.required) {
              const anyFilled = oneOfLocales.some((loc) => !isEmptyVal(value[loc]?.[inner.key]));
              if (!anyFilled) {
                const firstLoc = oneOfLocales[0];
                const lp = path ? `${path}.${firstLoc}` : firstLoc;
                out.push({ path: `${lp}.${inner.key}`, message: "required" });
              }
            }
          }
          const relaxed = stripRequired(field.fields);
          for (const loc of locales) {
            const p = path ? `${path}.${loc}` : loc;
            out.push(...validateFields(relaxed, value[loc] ?? {}, p, config));
          }
        } else {
          for (const loc of locales) {
            const p = path ? `${path}.${loc}` : loc;
            const locFields = reqLocales && !reqLocales.includes(loc) ? stripRequired(field.fields) : field.fields;
            out.push(...validateFields(locFields, value[loc] ?? {}, p, config));
          }
        }
      } else {
        const inner = field.of ?? { type: "text" };
        if (oneOfLocales) {
          const anyFilled = oneOfLocales.some((loc) => !isEmptyVal(value[loc]));
          if (!anyFilled && field.required !== false) {
            const firstLoc = oneOfLocales[0];
            out.push({ path: path ? `${path}.${firstLoc}` : firstLoc, message: "required" });
          }
          for (const loc of locales) {
            const p = path ? `${path}.${loc}` : loc;
            out.push(...validateValue({ ...inner, required: false }, value[loc], p, config));
          }
        } else {
          for (const loc of locales) {
            const p = path ? `${path}.${loc}` : loc;
            const locReq = reqLocales ? Boolean(field.required && reqLocales.includes(loc)) : Boolean(field.required);
            out.push(...validateValue({ ...inner, required: locReq }, value[loc], p, config));
          }
        }
      }
      break;
    }
    case "list":
      if (!Array.isArray(value)) out.push({ path, message: "expected-list" });
      else if (field.of && !field.fields)
        value.forEach((item, i) => out.push(...validateValue(field.of, item, `${path}[${i}]`, config)));
      else {
        const seenKeys = new Set();
        const uKey = typeof field.uniqueKey === "string" && field.uniqueKey ? field.uniqueKey : null;
        value.forEach((item, i) => {
          const itemPath = `${path}[${i}]`;
          const obj = item ?? {};
          out.push(...validateFields(field.fields ?? [], obj, itemPath, config));
          if (field.requireOneOf) checkRequireOneOf(field.requireOneOf, obj, itemPath, out);
          if (uKey && isPlainObject(obj) && typeof obj[uKey] === "string") {
            const rawKey = obj[uKey].trim();
            if (rawKey) {
              if (seenKeys.has(rawKey)) out.push({ path: `${itemPath}.${uKey}`, message: "duplicate-key" });
              else seenKeys.add(rawKey);
            }
          }
        });
      }
      break;
  }
  return out;
}

/** Validates an object against a field list. */
export function validateFields(fields, data, basePath = "", config) {
  const out = [];
  for (const field of fields) {
    if (!field.key) {
      out.push(...validateValue(field, data, basePath, config));
      continue;
    }
    const p = basePath ? `${basePath}.${field.key}` : field.key;
    out.push(...validateValue(field, data?.[field.key], p, config));
  }
  return out;
}

/** Validates the data of one section. */
export function validateSection(section, data, config, storeData) {
  const effectiveCfg = storeData !== undefined ? { ...(config ?? {}), store: storeData } : config;
  const out = validateFields(section.fields ?? [], data ?? {}, "", effectiveCfg);
  if (section.requireOneOf) checkRequireOneOf(section.requireOneOf, data ?? {}, "", out);
  return out;
}

function resolveIn(fields, segs, config) {
  if (segs.length === 0) return null;
  const [head, ...rest] = segs;
  for (const field of fields ?? []) {
    if (field.key && field.key === head) return resolveField(field, rest, config);
  }
  // Fields without a key keep their children at this level (a bilingual group or a plain object group).
  for (const field of fields ?? []) {
    if (field.key) continue;
    const found = resolveField(field, segs, config);
    if (found) return found;
  }
  return null;
}

function resolveField(field, segs, config) {
  if (segs.length === 0) return field;
  const [head, ...rest] = segs;
  switch (field.type) {
    case "object":
      return resolveIn(field.fields, segs, config);
    case "list":
      if (typeof head === "string" && !/^\d+$/.test(head)) return null;
      if (field.of && !field.fields) return rest.length === 0 ? { ...field.of, key: String(head), label: field.label } : null;
      return rest.length === 0 ? { ...field, type: "object", key: undefined, fields: field.fields } : resolveIn(field.fields, rest, config);
    case "bilingual": {
      if (typeof head !== "string" || !localesOf(field, config).includes(head)) return null;
      if (field.fields) return rest.length ? resolveIn(field.fields, rest, config) : { type: "object", fields: field.fields };
      const inner = field.of ?? { type: "text" };
      return rest.length ? null : { ...inner, key: head, label: field.label, locale: head };
    }
    case "paragraphs":
      return rest.length === 0 ? { type: "textarea", key: String(head), label: field.label } : null;
    case "gallery":
      return rest.length === 0 ? { type: "image", key: String(head), label: field.label } : null;
    default:
      return null;
  }
}

/** Finds the field that edits `path` inside a section, or null. Locales and list items resolve to their inner fields. */
export function fieldAtPath(config, sectionId, path) {
  const section = (config?.sections ?? []).find((s) => s.id === sectionId);
  if (!section) return null;
  const segs = parsePath(path);
  if (segs.length === 0) return { type: "object", fields: section.fields, label: section.label };
  return resolveIn(section.fields, segs, config);
}

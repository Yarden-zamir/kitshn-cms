// Pure data path and merge helpers. Paths use dots for keys, `[n]` for array indexes and `[key=value]` to pick the
// first array item whose `key` equals `value` (compared as strings): `galleries[slug=wooden-bathtubs].en.title`.
// Every update returns a new value and shares untouched branches, so undo snapshots stay cheap and reliable.

const FORBIDDEN = new Set(["__proto__", "prototype", "constructor"]);

export class PathError extends Error {
  /** @param {string} message @param {string} [path] */
  constructor(message, path) {
    super(path === undefined ? message : `${message} (path: ${path})`);
    this.name = "PathError";
    this.path = path;
  }
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
export function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function checkKey(key, path) {
  if (FORBIDDEN.has(key)) throw new PathError(`The key "${key}" is not allowed`, path);
  return key;
}

function unquote(text) {
  const t = text.trim();
  if (t.length >= 2 && (t[0] === '"' || t[0] === "'") && t[t.length - 1] === t[0]) return t.slice(1, -1);
  return t;
}

/**
 * Splits a path into segments: strings for keys, numbers for `[n]` and `{ key, value }` for `[key=value]`.
 * @param {string | ReadonlyArray<string | number | { key: string; value: string }>} path
 */
export function parsePath(path) {
  if (Array.isArray(path)) return path.map((seg) => (typeof seg === "string" ? checkKey(seg, String(path)) : seg));
  if (path === undefined || path === null) return [];
  const text = String(path);
  /** @type {Array<string | number | { key: string; value: string }>} */
  const out = [];
  let buf = "";
  let i = 0;
  const flush = () => {
    if (buf !== "") out.push(checkKey(buf, text));
    buf = "";
  };
  while (i < text.length) {
    const ch = text[i];
    if (ch === ".") {
      flush();
      i++;
    } else if (ch === "[") {
      flush();
      // A quoted selector value may contain "]".
      let j = i + 1;
      let quote = null;
      while (j < text.length) {
        const c = text[j];
        if (quote) {
          if (c === quote) quote = null;
        } else if (c === '"' || c === "'") quote = c;
        else if (c === "]") break;
        j++;
      }
      if (j >= text.length) throw new PathError("Unclosed [ in path", text);
      const inner = text.slice(i + 1, j).trim();
      const eq = inner.indexOf("=");
      if (eq >= 0) {
        const key = inner.slice(0, eq).trim();
        if (!key) throw new PathError("Empty selector key", text);
        out.push({ key: checkKey(key, text), value: unquote(inner.slice(eq + 1)) });
      } else if (/^\d+$/.test(inner)) {
        out.push(Number(inner));
      } else if (inner) {
        out.push(checkKey(unquote(inner), text));
      } else {
        throw new PathError("Empty [] in path", text);
      }
      i = j + 1;
    } else {
      buf += ch;
      i++;
    }
  }
  flush();
  return out;
}

/** Formats segments back into a path string. */
export function formatPath(segments) {
  let out = "";
  for (const seg of segments) {
    if (typeof seg === "number") out += `[${seg}]`;
    else if (typeof seg === "object" && seg) out += `[${seg.key}=${seg.value}]`;
    else if (/^[A-Za-z_$][\w$-]*$/.test(seg)) out += out ? `.${seg}` : seg;
    else out += `[${JSON.stringify(seg)}]`;
  }
  return out;
}

/** Appends a key or index to a path. An empty key returns the base unchanged. */
export function joinPath(base, key) {
  const b = base === undefined || base === null ? "" : String(base);
  if (key === undefined || key === null || key === "") return b;
  if (typeof key === "number") return `${b}[${key}]`;
  const k = String(key);
  if (!b) return k;
  return k.startsWith("[") ? b + k : `${b}.${k}`;
}

function findMatch(arr, seg) {
  return arr.findIndex((item) => item !== null && typeof item === "object" && String(item[seg.key]) === seg.value);
}

/** Reads a value; returns undefined when any step is missing. */
export function getByPath(obj, path) {
  const segs = parsePath(path);
  let cur = obj;
  for (const seg of segs) {
    if (cur === null || cur === undefined) return undefined;
    if (typeof seg === "number") {
      if (!Array.isArray(cur)) return undefined;
      cur = cur[seg];
    } else if (typeof seg === "object") {
      if (!Array.isArray(cur)) return undefined;
      const idx = findMatch(cur, seg);
      if (idx < 0) return undefined;
      cur = cur[idx];
    } else if (Array.isArray(cur) && /^\d+$/.test(seg)) {
      cur = cur[Number(seg)];
    } else if (typeof cur === "object" && Object.hasOwn(cur, seg)) {
      cur = cur[seg];
    } else {
      return undefined;
    }
  }
  return cur;
}

function setAt(container, segs, i, value, path) {
  if (i === segs.length) return value;
  const seg = segs[i];
  if (typeof seg === "object") {
    if (!Array.isArray(container)) throw new PathError(`Expected an array for [${seg.key}=${seg.value}]`, path);
    const idx = findMatch(container, seg);
    if (idx < 0) throw new PathError(`No item with ${seg.key}=${seg.value}`, path);
    const copy = container.slice();
    copy[idx] = setAt(container[idx], segs, i + 1, value, path);
    return copy;
  }
  if (typeof seg === "number" || (Array.isArray(container) && /^\d+$/.test(seg))) {
    const idx = Number(seg);
    if (container !== undefined && container !== null && !Array.isArray(container))
      throw new PathError(`Expected an array for [${idx}]`, path);
    const copy = Array.isArray(container) ? container.slice() : [];
    copy[idx] = setAt(copy[idx], segs, i + 1, value, path);
    for (let k = 0; k < copy.length; k++) if (!(k in copy)) copy[k] = null;
    return copy;
  }
  if (container !== undefined && container !== null && (typeof container !== "object" || Array.isArray(container)))
    throw new PathError(`Expected an object for "${seg}"`, path);
  const base = container ?? {};
  return { ...base, [seg]: setAt(base[seg], segs, i + 1, value, path) };
}

/** Returns a copy of obj with value at path. Missing objects and arrays are created; a missing [key=value] throws. */
export function setByPath(obj, path, value) {
  const segs = parsePath(path);
  return setAt(obj, segs, 0, value, typeof path === "string" ? path : formatPath(segs));
}

/** Returns a copy of obj without the value at path (array items are spliced out). Missing paths return obj. */
export function deleteByPath(obj, path) {
  const segs = parsePath(path);
  if (segs.length === 0) return undefined;
  const parentSegs = segs.slice(0, -1);
  const parent = getByPath(obj, parentSegs);
  const last = segs[segs.length - 1];
  if (parent === undefined || parent === null) return obj;
  let next;
  if (Array.isArray(parent)) {
    const idx = typeof last === "object" ? findMatch(parent, last) : Number(last);
    if (!Number.isInteger(idx) || idx < 0 || idx >= parent.length) return obj;
    next = parent.slice();
    next.splice(idx, 1);
  } else if (typeof parent === "object" && typeof last === "string" && Object.hasOwn(parent, last)) {
    next = { ...parent };
    delete next[last];
  } else return obj;
  return parentSegs.length ? setByPath(obj, parentSegs, next) : next;
}

/** A deep copy with JSON semantics (undefined and functions drop out). */
export function cloneJson(value) {
  if (value === undefined) return undefined;
  return JSON.parse(JSON.stringify(value));
}

/** Structural equality for JSON values. */
export function deepEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!deepEqual(a[i], b[i])) return false;
    return true;
  }
  const ka = Object.keys(a).filter((k) => a[k] !== undefined);
  const kb = Object.keys(b).filter((k) => b[k] !== undefined);
  if (ka.length !== kb.length) return false;
  for (const k of ka) if (!Object.hasOwn(b, k) || !deepEqual(a[k], b[k])) return false;
  return true;
}

/**
 * Merges override over base: plain objects merge key by key, everything else (arrays included) is replaced.
 * An undefined override keeps base. Neither input is changed.
 */
export function deepMerge(base, override) {
  if (override === undefined) return base;
  if (isPlainObject(base) && isPlainObject(override)) {
    const out = { ...base };
    for (const key of Object.keys(override)) {
      if (FORBIDDEN.has(key)) continue;
      out[key] = deepMerge(base[key], override[key]);
    }
    return out;
  }
  return override;
}

/** Counts the leaf values that differ between a and b (arrays compare item by item). */
export function countChanges(a, b) {
  if (deepEqual(a, b)) return 0;
  if (isPlainObject(a) && isPlainObject(b)) {
    let n = 0;
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) n += countChanges(a[key], b[key]);
    return n;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    let n = 0;
    const len = Math.max(a.length, b.length);
    for (let i = 0; i < len; i++) n += i < a.length && i < b.length ? countChanges(a[i], b[i]) : 1;
    return n;
  }
  return 1;
}

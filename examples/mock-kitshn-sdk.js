// A browser stand-in for `/_kitshn/sdk.js`, for the local demo only. Collections, KV and uploads live in the demo
// server's memory (`examples/serve.mjs`) so anonymous windows, external POSTs (`cms_submissions`) and `kitshn-cms/fetch`
// all share real HTTP state. Add `?anon` to be an anonymous visitor.

const BASE = "/_kitshn/";
const enc = encodeURIComponent;
const anon = new URLSearchParams(location.search).has("anon");

export class KitshnError extends Error {
  constructor(status, body) {
    const err = body && typeof body === "object" ? body.error : null;
    super((err && err.message) || (typeof body === "string" && body) || `HTTP ${status}`);
    this.status = status;
    this.code = (err && err.code) || (status === 409 ? "conflict" : "http");
    this.body = body;
  }
}

function conditionHeader(o) {
  if (!o) return undefined;
  if (typeof o.ifRevision === "string" && o.ifRevision) return `"${o.ifRevision}"`;
  if (typeof o.ifVersion === "number") return `"v${o.ifVersion}"`;
  return undefined;
}

async function call(method, path, body, opts = {}) {
  const headers = { ...(opts.headers ?? {}) };
  if (method !== "GET") headers["x-kitshn-requested"] = "1";
  const match = conditionHeader(opts);
  if (match) headers["if-match"] = match;
  const init = { method, headers, credentials: "same-origin", cache: "no-store" };
  if (body !== undefined) {
    if (!opts.raw) headers["content-type"] = "application/json";
    init.body = opts.raw ? body : JSON.stringify(body);
  }
  const res = await fetch(BASE + path, init);
  if (res.status === 204) return null;
  const isJson = (res.headers.get("content-type") || "").includes("json");
  const data = isJson ? await res.json() : await res.text();
  if (!res.ok) throw new KitshnError(res.status, data);
  return data;
}

const listeners = new Map();

const kitshn = {
  KitshnError,
  async me() {
    return anon
      ? { signedIn: false, canView: true, canUse: false, canControl: false, name: null, principalId: null, level: "view" }
      : { signedIn: true, canView: true, canUse: true, canControl: true, name: "Demo Owner", principalId: "p-demo", level: "control" };
  },
  login() {
    const url = new URL(location.href);
    url.searchParams.delete("anon");
    location.href = url.href;
  },
  // kitshn's logout ignores returnTo; the demo uses it to land where a signed-out owner would.
  logout(returnTo) {
    const url = new URL(returnTo || location.href, location.href);
    url.searchParams.set("anon", "");
    location.href = url.href;
  },
  kv(key) {
    const path = "kv/" + enc(key);
    return {
      get: () => call("GET", path),
      async set(value, o) {
        const entry = await call("PUT", path, value, o);
        for (const cb of listeners.get(key) ?? []) cb({ type: "kv", key, scope: "shared", ...entry });
        return entry;
      },
      delete: (o) => call("DELETE", path, undefined, o),
      subscribe(cb) {
        const set = listeners.get(key) ?? new Set();
        set.add(cb);
        listeners.set(key, set);
        return () => set.delete(cb);
      },
    };
  },
  collection(name) {
    const path = "data/" + enc(name);
    const row = (id) => `${path}/${enc(id)}`;
    return {
      list: () => call("GET", path),
      get: (id) => call("GET", row(id)),
      add: (data, opts) => call("POST", path + (opts?.id ? `?id=${enc(opts.id)}` : ""), data, opts),
      patch: (id, patch, o) => call("PATCH", row(id), patch, o),
      delete: (id, o) => call("DELETE", row(id), undefined, o),
      subscribe() {
        return () => {};
      },
    };
  },
  uploads: {
    list: () => call("GET", "uploads"),
  },
  async upload(file, opts) {
    const filename = (opts && opts.filename) || file.name || "photo";
    return call("POST", "uploads", file, {
      raw: true,
      headers: {
        "content-type": file.type || "application/octet-stream",
        "x-kitshn-filename": enc(filename),
      },
    });
  },
  deleteUpload: (id) => call("DELETE", "uploads/" + enc(id)),
};

export default kitshn;

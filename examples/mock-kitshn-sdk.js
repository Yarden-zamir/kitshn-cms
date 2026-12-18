// A browser stand-in for `/_kitshn/sdk.js`, for the local demo only. KV and rows live in localStorage; uploads go
// to the demo server's memory and come back as `/_kitshn/uploads/<id>`. Add `?anon` to be an anonymous visitor.

const store = (name, fallback) => {
  try {
    return JSON.parse(localStorage.getItem(`mock-kitshn:${name}`)) ?? fallback;
  } catch {
    return fallback;
  }
};
const save = (name, value) => localStorage.setItem(`mock-kitshn:${name}`, JSON.stringify(value));
const rev = () => `r${Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("")}`;
const anon = new URLSearchParams(location.search).has("anon");

export class KitshnError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
    this.code = status === 409 ? "conflict" : "http";
    this.body = { error: { message } };
  }
}

const listeners = new Map();
const check = (cur, o) => {
  if (o?.ifRevision !== undefined && o.ifRevision !== cur?.revision) throw new KitshnError(409, "Stale revision");
  if (o?.ifVersion !== undefined && o.ifVersion !== (cur?.version ?? 0)) throw new KitshnError(409, "Stale version");
};
const delay = (ms = 120) => new Promise((r) => setTimeout(r, ms));

function seedRows() {
  if (store("rows:inquiries", null)) return;
  const now = Date.now();
  save("rows:inquiries", [
    { id: "q1", data: { name: "Dana Levi", email: "dana@example.com", phone: "052-123-4567", message: "Hi! Do you build custom wooden bathtubs?\nWe need one for a small bathroom.", status: "new" }, version: 1, revision: rev(), createdAt: now - 3600e3, updatedAt: now - 3600e3 },
    { id: "q2", data: { name: "יוסי כהן", phone: "054-765-4321", message: "שלום, אשמח לשמוע על סיור רמדאן.", status: "replied" }, version: 1, revision: rev(), createdAt: now - 86400e3, updatedAt: now - 86400e3 },
  ]);
  save("rows:orders", [
    { id: "o1", data: { name: "Ruth", email: "ruth@example.com", itemsJson: '[{"name":"Olive bowl","qty":2,"priceIls":180},{"name":"Spoon set","qty":1,"priceIls":95}]' }, version: 1, revision: rev(), createdAt: now - 7200e3, updatedAt: now - 7200e3 },
  ]);
}
seedRows();

const kitshn = {
  KitshnError,
  async me() {
    await delay(40);
    return anon
      ? { signedIn: false, canView: true, canUse: false, canControl: false, name: null, principalId: null, level: "view" }
      : { signedIn: true, canView: true, canUse: true, canControl: true, name: "Demo Owner", principalId: "p-demo", level: "control" };
  },
  login() {
    location.search = "";
  },
  // kitshn's logout ignores returnTo; the demo uses it to land where a signed-out owner would.
  logout(returnTo) {
    const url = new URL(returnTo || location.href, location.href);
    url.searchParams.set("anon", "");
    location.href = url.href;
  },
  kv(key) {
    return {
      async get() {
        await delay();
        return store(`kv:${key}`, { value: null, version: 0, updatedAt: null, updatedBy: null });
      },
      async set(value, o) {
        await delay();
        const cur = store(`kv:${key}`, null);
        check(cur, o);
        const entry = { value, version: (cur?.version ?? 0) + 1, revision: rev(), updatedAt: Date.now(), updatedBy: "p-demo" };
        save(`kv:${key}`, entry);
        for (const cb of listeners.get(key) ?? []) cb({ type: "kv", key, scope: "shared", ...entry });
        return entry;
      },
      async delete(o) {
        await delay();
        const cur = store(`kv:${key}`, null);
        if (!cur) throw new KitshnError(404, "Missing");
        check(cur, o);
        localStorage.removeItem(`mock-kitshn:kv:${key}`);
        return null;
      },
      subscribe(cb) {
        const set = listeners.get(key) ?? new Set();
        set.add(cb);
        listeners.set(key, set);
        return () => set.delete(cb);
      },
    };
  },
  collection(name) {
    const rows = () => store(`rows:${name}`, []);
    return {
      async list() {
        await delay();
        return { rows: rows().sort((a, b) => b.createdAt - a.createdAt), cursor: null };
      },
      async add(data) {
        await delay();
        const row = { id: `r${Date.now()}`, data, version: 1, revision: rev(), createdAt: Date.now(), updatedAt: Date.now() };
        save(`rows:${name}`, [...rows(), row]);
        return row;
      },
      async patch(id, patch, o) {
        await delay();
        const row = rows().find((r) => r.id === id);
        check(row, o);
        const next = { ...row, data: { ...row.data, ...patch }, version: row.version + 1, revision: rev(), updatedAt: Date.now() };
        save(`rows:${name}`, rows().map((r) => (r.id === id ? next : r)));
        return next;
      },
      async delete(id, o) {
        await delay();
        check(rows().find((r) => r.id === id), o);
        save(`rows:${name}`, rows().filter((r) => r.id !== id));
        return null;
      },
      subscribe() {
        return () => {};
      },
    };
  },
  async upload(file, opts) {
    const res = await fetch("/_mock/upload", { method: "POST", headers: { "content-type": file.type || "application/octet-stream" }, body: file });
    if (!res.ok) throw new KitshnError(res.status, "Upload failed");
    const { id, url } = await res.json();
    return { id, url, filename: opts?.filename ?? file.name, contentType: file.type, sizeBytes: file.size };
  },
  async deleteUpload() {},
};

export default kitshn;

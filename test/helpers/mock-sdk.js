// An in-memory stand-in for `/_kitshn/sdk.js` with kitshn's KV revision rules and collection rows.

import { randomBytes } from "node:crypto";

export class MockKitshnError extends Error {
  constructor(status, message, body) {
    super(message ?? `HTTP ${status}`);
    this.status = status;
    this.code = status === 409 ? "conflict" : "http";
    this.body = body ?? null;
  }
}

const revision = () => `r${randomBytes(16).toString("hex")}`;

export function createMockSdk(options = {}) {
  const kv = new Map();
  const rows = new Map();
  const calls = [];
  const subscribers = new Map();
  let me = options.me ?? { signedIn: true, canView: true, canUse: true, canControl: true, name: "Owner", principalId: "p1" };

  const checkCondition = (current, cond) => {
    if (!cond) return;
    if (cond.ifRevision !== undefined && cond.ifRevision !== current?.revision) throw new MockKitshnError(409, "Stale revision.");
    if (cond.ifVersion !== undefined && cond.ifVersion !== (current?.version ?? 0)) throw new MockKitshnError(409, "Stale version.");
  };

  const sdk = {
    calls,
    kvStore: kv,
    rows,
    setMe(next) {
      me = next;
    },
    async me() {
      calls.push(["me"]);
      if (options.meError) throw options.meError;
      return me;
    },
    login(returnTo) {
      calls.push(["login", returnTo]);
    },
    logout() {
      calls.push(["logout"]);
    },
    kv(key) {
      return {
        async get() {
          calls.push(["kv.get", key]);
          if (options.failKeys?.includes(key)) throw new MockKitshnError(500, "Boom");
          const e = kv.get(key);
          return e ? { ...e } : { value: null, version: 0, updatedAt: null, updatedBy: null };
        },
        async set(value, cond) {
          calls.push(["kv.set", key, cond]);
          if (options.failSetKeys?.includes(key)) throw new MockKitshnError(500, "Write failed");
          const current = kv.get(key);
          checkCondition(current, cond);
          const entry = { value: structuredClone(value), version: (current?.version ?? 0) + 1, revision: revision(), updatedAt: Date.now(), updatedBy: "p1" };
          kv.set(key, entry);
          for (const cb of subscribers.get(key) ?? []) cb({ type: "kv", scope: "shared", key, ...entry });
          return { ...entry };
        },
        async delete(cond) {
          calls.push(["kv.delete", key, cond]);
          const current = kv.get(key);
          if (!current) throw new MockKitshnError(404, "Missing");
          checkCondition(current, cond);
          kv.delete(key);
          return null;
        },
        subscribe(cb) {
          calls.push(["kv.subscribe", key]);
          const set = subscribers.get(key) ?? new Set();
          set.add(cb);
          subscribers.set(key, set);
          return () => set.delete(cb);
        },
      };
    },
    collection(name) {
      const list = () => rows.get(name) ?? [];
      return {
        async list(opts) {
          calls.push(["collection.list", name, opts]);
          return { rows: list().map((r) => ({ ...r })), cursor: null };
        },
        async add(data) {
          calls.push(["collection.add", name, data]);
          if (options.addError) throw options.addError;
          const row = { id: `row${list().length + 1}`, collection: name, data, version: 1, revision: revision(), createdAt: Date.now(), updatedAt: Date.now(), createdBy: null };
          rows.set(name, [...list(), row]);
          return row;
        },
        async patch(id, patch, cond) {
          calls.push(["collection.patch", name, id, patch, cond]);
          const row = list().find((r) => r.id === id);
          if (!row) throw new MockKitshnError(404, "Missing");
          checkCondition(row, cond);
          const next = { ...row, data: { ...row.data, ...patch }, version: row.version + 1, revision: revision(), updatedAt: Date.now() };
          rows.set(name, list().map((r) => (r.id === id ? next : r)));
          return next;
        },
        async delete(id, cond) {
          calls.push(["collection.delete", name, id, cond]);
          const row = list().find((r) => r.id === id);
          if (!row) throw new MockKitshnError(404, "Missing");
          checkCondition(row, cond);
          rows.set(name, list().filter((r) => r.id !== id));
          return null;
        },
        subscribe() {
          return () => {};
        },
      };
    },
    async upload(file, opts) {
      calls.push(["upload", opts?.filename ?? file.name]);
      return { id: "up1", url: "/_kitshn/uploads/up1", filename: opts?.filename ?? file.name, contentType: file.type, sizeBytes: file.size };
    },
    async deleteUpload(id) {
      calls.push(["deleteUpload", id]);
    },
  };
  return sdk;
}

/** Seeds a KV key with a value, as if published earlier. */
export function seed(sdk, key, value) {
  sdk.kvStore.set(key, { value, version: 1, revision: revision(), updatedAt: Date.now(), updatedBy: "p1" });
}

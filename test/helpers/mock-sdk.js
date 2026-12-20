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

/** RFC 7396: null removes a field, objects merge, anything else replaces. */
function mergePatch(target, patch) {
  if (patch === null || typeof patch !== "object" || Array.isArray(patch)) return structuredClone(patch);
  const out = target && typeof target === "object" && !Array.isArray(target) ? { ...target } : {};
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete out[k];
    else out[k] = mergePatch(out[k], v);
  }
  return out;
}

export function createMockSdk(options = {}) {
  const kv = new Map();
  const rows = new Map();
  const uploads = new Map();
  let uploadSeq = 0;
  const calls = [];
  const subscribers = new Map();
  const rowSubscribers = new Map();
  const receipts = new Map();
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
    uploadsStore: uploads,
    receipts,
    setMe(next) {
      me = next;
    },
    async me() {
      calls.push(["me"]);
      if (options.meError) throw options.meError;
      // kitshn offers recovery to signed-in callers and on HTTPS (options.recovery models that answer).
      return options.recovery && !me.recovery ? { ...me, recovery: { version: 1, actions: ["row.create"], serverTime: Date.now() } } : me;
    },
    login(returnTo) {
      calls.push(["login", returnTo]);
    },
    logout(returnTo) {
      calls.push(["logout", returnTo]);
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
          options.intercept?.("kv.set", key, cond);
          const current = kv.get(key);
          checkCondition(current, cond);
          const entry = { value: structuredClone(value), version: (current?.version ?? 0) + 1, revision: revision(), updatedAt: Date.now(), updatedBy: "p1" };
          kv.set(key, entry);
          for (const cb of subscribers.get(key) ?? []) cb({ type: "kv", scope: "shared", key, ...entry });
          return { ...entry };
        },
        async delete(cond) {
          calls.push(["kv.delete", key, cond]);
          options.intercept?.("kv.delete", key, cond);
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
      const emitRow = (id, action, row) => {
        for (const cb of rowSubscribers.get(name) ?? []) cb({ type: "row", collection: name, id, action, row });
      };
      const create = (data, id) => {
        const chosen = id ?? `row${list().length + 1}`;
        if (list().some((r) => r.id === chosen)) throw new MockKitshnError(409, `${name} already holds a row with that id.`);
        const row = { id: chosen, collection: name, data: structuredClone(data), version: 1, revision: revision(), createdAt: Date.now(), updatedAt: Date.now(), createdBy: null };
        rows.set(name, [...list(), row]);
        emitRow(chosen, "create", row);
        return row;
      };
      const col = {
        async list(opts) {
          calls.push(["collection.list", name, opts]);
          return { rows: list().map((r) => ({ ...r })), cursor: null };
        },
        async get(id) {
          calls.push(["collection.get", name, id]);
          options.intercept?.("get", name, id);
          const row = list().find((r) => r.id === id);
          if (!row) throw new MockKitshnError(404, "Missing");
          return structuredClone(row);
        },
        async add(data, opts) {
          calls.push(["collection.add", name, data, opts]);
          if (options.addError) throw options.addError;
          options.intercept?.("add", name, opts?.id);
          return create(data, opts?.id);
        },
        async patch(id, patch, cond) {
          calls.push(["collection.patch", name, id, patch, cond]);
          options.intercept?.("patch", name, id);
          const row = list().find((r) => r.id === id);
          if (!row) throw new MockKitshnError(404, "Missing");
          checkCondition(row, cond);
          const next = { ...row, data: mergePatch(row.data, patch), version: row.version + 1, revision: revision(), updatedAt: Date.now() };
          rows.set(name, list().map((r) => (r.id === id ? next : r)));
          emitRow(id, "update", next);
          return next;
        },
        async delete(id, cond) {
          calls.push(["collection.delete", name, id, cond]);
          options.intercept?.("delete", name, id);
          const row = list().find((r) => r.id === id);
          if (!row) throw new MockKitshnError(404, "Missing");
          checkCondition(row, cond);
          rows.set(name, list().filter((r) => r.id !== id));
          emitRow(id, "delete", null);
          return null;
        },
        subscribe(cb) {
          calls.push(["collection.subscribe", name]);
          const set = rowSubscribers.get(name) ?? new Set();
          set.add(cb);
          rowSubscribers.set(name, set);
          return () => set.delete(cb);
        },
      };
      if (options.recovery) {
        // kitshn's recoverable create: a handle, then a create that records its receipt; a replay answers the same id.
        Object.assign(col, {
          async prepareAdd() {
            calls.push(["collection.prepareAdd", name]);
            if (options.prepareError) throw options.prepareError;
            const id = `a${randomBytes(16).toString("hex")}`;
            receipts.set(id, null);
            return { id };
          },
          async addStatus(id) {
            calls.push(["collection.addStatus", name, id]);
            const r = receipts.get(id);
            return r ? { status: "committed", id: r.rowId } : { status: "unknown" };
          },
          async submit(data, action) {
            calls.push(["collection.submit", name, data, action]);
            if (!action || typeof action.id !== "string") throw new Error("Prepare this submission first.");
            if (!receipts.has(action.id)) throw new MockKitshnError(400, "Initialize a recoverable create before sending it.");
            const prior = receipts.get(action.id);
            if (prior) {
              if (prior.body !== JSON.stringify(data)) throw new MockKitshnError(409, "Changed input.");
              return { status: "committed", id: prior.rowId };
            }
            if (options.submitError) throw options.submitError;
            const row = create(data);
            receipts.set(action.id, { rowId: row.id, body: JSON.stringify(data) });
            // A dropped connection: the row and receipt exist, but the reply never arrives.
            if (options.dropReplies > 0) {
              options.dropReplies--;
              throw new TypeError("Failed to fetch");
            }
            return { status: "committed", id: row.id };
          },
        });
      }
      return col;
    },
    async upload(file, opts) {
      calls.push(["upload", opts?.filename ?? file.name]);
      uploadSeq++;
      const id = `up${uploadSeq}`;
      const record = { id, url: `/_kitshn/uploads/${id}`, filename: opts?.filename ?? file.name, contentType: file.type, sizeBytes: file.size };
      uploads.set(id, record);
      return { ...record };
    },
    uploads: {
      async list() {
        calls.push(["uploads.list"]);
        return { uploads: [...uploads.values()].map((u) => ({ ...u })) };
      },
    },
    async deleteUpload(id) {
      calls.push(["deleteUpload", id]);
      uploads.delete(id);
    },
  };
  return sdk;
}

/** Seeds a KV key with a value, as if published earlier. */
export function seed(sdk, key, value) {
  sdk.kvStore.set(key, { value, version: 1, revision: revision(), updatedAt: Date.now(), updatedBy: "p1" });
}

/** Seeds a collection row, as if published earlier. */
export function seedRow(sdk, collection, id, data) {
  const row = { id, collection, data: structuredClone(data), version: 1, revision: revision(), createdAt: Date.now(), updatedAt: Date.now(), createdBy: "p1" };
  sdk.rows.set(collection, [...(sdk.rows.get(collection) ?? []).filter((r) => r.id !== id), row]);
  return row;
}

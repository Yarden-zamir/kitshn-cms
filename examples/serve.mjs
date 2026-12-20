// Local demo server: serves the repository, an in-memory kitshn Active Site API (`/_kitshn/data/...`,
// `/_kitshn/uploads`, `/_kitshn/kv/...`, `/_kitshn/sdk.js`) on PORT (default 4321), and an isolated cross-origin
// Redesign Preview host on PORT + 1 (default 4322) that trusts the main server via `trustedPreviewOrigins`.
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const port = Number(process.env.PORT) || 4321;
const previewPort = Number(process.env.PREVIEW_PORT) || port + 1;
const host = process.env.HOST || "127.0.0.1";

const types = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".wasm": "application/wasm",
};

const rev = () => `r${randomBytes(16).toString("hex")}`;
const collections = new Map();
const kv = new Map();
const uploads = new Map();
let rowSeq = 0;

function mergePatch(target, patch) {
  if (patch === null || typeof patch !== "object" || Array.isArray(patch)) return structuredClone(patch);
  const out = target && typeof target === "object" && !Array.isArray(target) ? { ...target } : {};
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete out[k];
    else out[k] = mergePatch(out[k], v);
  }
  return out;
}

function seedState() {
  collections.clear();
  kv.clear();
  uploads.clear();
  rowSeq = 0;
  const now = Date.now();
  collections.set("inquiries", [
    {
      id: "q1",
      collection: "inquiries",
      data: {
        name: "Dana Levi",
        email: "dana@example.com",
        phone: "052-123-4567",
        message: "Hi! Do you build custom wooden bathtubs?\nWe need one for a small bathroom.",
        status: "new",
      },
      version: 1,
      revision: rev(),
      createdAt: now - 3600e3,
      updatedAt: now - 3600e3,
    },
    {
      id: "q2",
      collection: "inquiries",
      data: { name: "יוסי כהן", phone: "054-765-4321", message: "שלום, אשמח לשמוע על סיור רמדאן.", status: "replied" },
      version: 1,
      revision: rev(),
      createdAt: now - 86400e3,
      updatedAt: now - 86400e3,
    },
  ]);
  collections.set("orders", [
    {
      id: "o1",
      collection: "orders",
      data: {
        name: "Ruth",
        email: "ruth@example.com",
        itemsJson: '[{"name":"Olive bowl","qty":2,"priceIls":180},{"name":"Spoon set","qty":1,"priceIls":95}]',
      },
      version: 1,
      revision: rev(),
      createdAt: now - 7200e3,
      updatedAt: now - 7200e3,
    },
  ]);
}
seedState();

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
}

function sendJson(res, status, data) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }).end(JSON.stringify(data));
}

function parseIfMatch(header) {
  if (!header) return null;
  const trimmed = header.trim().replace(/^"|"$/g, "");
  if (/^r[0-9a-f]{32}$/.test(trimmed)) return { ifRevision: trimmed };
  const vm = /^v(\d+)$/.exec(trimmed);
  if (vm) return { ifVersion: Number(vm[1]) };
  return null;
}

function checkCond(cur, cond) {
  if (!cond) return true;
  if (cond.ifRevision !== undefined && cond.ifRevision !== cur?.revision) return false;
  if (cond.ifVersion !== undefined && cond.ifVersion !== (cur?.version ?? 0)) return false;
  return true;
}

async function serveStatic(res, reqPath, transform) {
  let path = reqPath;
  if (path.endsWith("/")) path += "index.html";
  const file = normalize(join(root, path));
  if (!file.startsWith(root.endsWith(sep) ? root : root + sep)) return res.writeHead(403).end();
  try {
    let body = await readFile(file);
    if (transform) body = Buffer.from(transform(body.toString("utf8")));
    res.writeHead(200, { "content-type": types[extname(file)] ?? "application/octet-stream", "cache-control": "no-store" }).end(body);
  } catch {
    res.writeHead(404).end("Not found");
  }
}

const mainServer = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${host}:${port}`);
  let path = decodeURIComponent(url.pathname);

  if (req.method === "POST" && path === "/_mock/reset") {
    seedState();
    return sendJson(res, 200, { ok: true });
  }

  // Uploads API: GET /_kitshn/uploads, POST /_kitshn/uploads (or /_mock/upload), GET/DELETE /_kitshn/uploads/<id>
  if ((path === "/_kitshn/uploads" || path === "/_mock/upload") && req.method === "POST") {
    const body = await readBody(req);
    const id = `u${Date.now().toString(36)}${randomBytes(4).toString("hex")}`;
    const rawName = req.headers["x-kitshn-filename"];
    const filename = typeof rawName === "string" && rawName ? decodeURIComponent(rawName) : `${id}.bin`;
    const contentType = req.headers["content-type"] ?? "application/octet-stream";
    const meta = { id, url: `/_kitshn/uploads/${id}`, filename, contentType, sizeBytes: body.length, createdAt: Date.now() };
    uploads.set(id, { ...meta, body });
    return sendJson(res, 201, meta);
  }
  if (path === "/_kitshn/uploads" && req.method === "GET") {
    const list = [...uploads.values()].map(({ body: _b, ...meta }) => meta);
    return sendJson(res, 200, { uploads: list });
  }
  if (path.startsWith("/_kitshn/uploads/")) {
    const id = path.slice("/_kitshn/uploads/".length);
    const upload = uploads.get(id);
    if (req.method === "DELETE") {
      if (!upload) return sendJson(res, 404, { error: { code: "not-found", message: "No such upload." } });
      uploads.delete(id);
      return res.writeHead(204, { "cache-control": "no-store" }).end();
    }
    if (!upload) return res.writeHead(404).end("Not found");
    return res.writeHead(200, { "content-type": upload.contentType, "cache-control": "no-store" }).end(upload.body);
  }

  // Collections API: /_kitshn/data/<collection> and /_kitshn/data/<collection>/<id>
  if (path.startsWith("/_kitshn/data/")) {
    const rest = path.slice("/_kitshn/data/".length);
    const slash = rest.indexOf("/");
    const colName = slash < 0 ? rest : rest.slice(0, slash);
    const rowId = slash < 0 ? null : rest.slice(slash + 1);
    const list = collections.get(colName) ?? [];
    const cond = parseIfMatch(req.headers["if-match"]);

    if (rowId === null) {
      if (req.method === "GET") {
        const sorted = [...list].sort((a, b) => b.createdAt - a.createdAt);
        return sendJson(res, 200, { rows: sorted, cursor: null });
      }
      if (req.method === "POST") {
        const raw = (await readBody(req)).toString("utf8");
        const data = raw ? JSON.parse(raw) : {};
        const chosen = url.searchParams.get("id") || `r${Date.now().toString(36)}${++rowSeq}`;
        if (list.some((r) => r.id === chosen))
          return sendJson(res, 409, { error: { code: "conflict", message: `${colName} already holds a row with id ${chosen}.` } });
        const now = Date.now();
        const row = { id: chosen, collection: colName, data, version: 1, revision: rev(), createdAt: now, updatedAt: now };
        collections.set(colName, [...list, row]);
        return sendJson(res, 201, row);
      }
      return sendJson(res, 405, { error: { code: "invalid", message: "Method not allowed" } });
    }

    const existing = list.find((r) => r.id === rowId);
    if (req.method === "GET") {
      if (!existing) return sendJson(res, 404, { error: { code: "not-found", message: `No row ${rowId} in ${colName}.` } });
      return sendJson(res, 200, existing);
    }
    if (req.method === "PATCH") {
      if (!existing) return sendJson(res, 404, { error: { code: "not-found", message: `No row ${rowId} in ${colName}.` } });
      if (!checkCond(existing, cond)) return sendJson(res, 409, { error: { code: "conflict", message: "Stale revision" } });
      const raw = (await readBody(req)).toString("utf8");
      const patch = raw ? JSON.parse(raw) : {};
      const next = { ...existing, data: mergePatch(existing.data, patch), version: existing.version + 1, revision: rev(), updatedAt: Date.now() };
      collections.set(colName, list.map((r) => (r.id === rowId ? next : r)));
      return sendJson(res, 200, next);
    }
    if (req.method === "DELETE") {
      if (!existing) return sendJson(res, 404, { error: { code: "not-found", message: `No row ${rowId} in ${colName}.` } });
      if (!checkCond(existing, cond)) return sendJson(res, 409, { error: { code: "conflict", message: "Stale revision" } });
      collections.set(colName, list.filter((r) => r.id !== rowId));
      return res.writeHead(204, { "cache-control": "no-store" }).end();
    }
    return sendJson(res, 405, { error: { code: "invalid", message: "Method not allowed" } });
  }

  // KV API: /_kitshn/kv/<key>
  if (path.startsWith("/_kitshn/kv/")) {
    const key = path.slice("/_kitshn/kv/".length);
    const cur = kv.get(key) ?? null;
    const cond = parseIfMatch(req.headers["if-match"]);
    if (req.method === "GET") {
      return sendJson(res, 200, cur ?? { value: null, version: 0, revision: null, updatedAt: null, updatedBy: null });
    }
    if (req.method === "PUT") {
      if (!checkCond(cur, cond)) return sendJson(res, 409, { error: { code: "conflict", message: "Stale revision" } });
      const raw = (await readBody(req)).toString("utf8");
      const value = raw ? JSON.parse(raw) : null;
      const entry = { value, version: (cur?.version ?? 0) + 1, revision: rev(), updatedAt: Date.now(), updatedBy: "p-demo" };
      kv.set(key, entry);
      return sendJson(res, 200, entry);
    }
    if (req.method === "DELETE") {
      if (!cur) return sendJson(res, 404, { error: { code: "not-found", message: "Missing" } });
      if (!checkCond(cur, cond)) return sendJson(res, 409, { error: { code: "conflict", message: "Stale revision" } });
      kv.delete(key);
      return res.writeHead(204, { "cache-control": "no-store" }).end();
    }
    return sendJson(res, 405, { error: { code: "invalid", message: "Method not allowed" } });
  }

  // The demo's sign-out state lives in `?anon`, so the cookie-clearing logout requests only need an answer.
  if (path === "/favicon.ico") return res.writeHead(204, { "cache-control": "no-store" }).end();
  if (path === "/_kitshn/logout" || path === "/cdn-cgi/access/logout") return res.writeHead(204, { "cache-control": "no-store" }).end();
  if (path === "/_kitshn/sdk.js") path = "/examples/mock-kitshn-sdk.js";
  return serveStatic(res, path);
});

// Isolated cross-origin PR Redesign Preview host on `port + 1` (no `/_kitshn/sdk.js`).
const previewServer = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${host}:${previewPort}`);
  const path = decodeURIComponent(url.pathname);
  if (path === "/favicon.ico") return res.writeHead(204, { "cache-control": "no-store" }).end();
  if (path === "/" || path === "/index.html" || path === "/examples/" || path === "/examples/index.html" || path === "/examples/preview.html") {
    return serveStatic(res, "/examples/preview.html", (html) => html.replaceAll("__MAIN_PORT__", String(port)));
  }
  if (path.startsWith("/_kitshn/")) return res.writeHead(404).end("Not found");
  return serveStatic(res, path);
});

mainServer.listen(port, host, () => console.log(`kitshn-cms demo on http://${host}:${port}/examples/`));
previewServer.listen(previewPort, host, () => console.log(`kitshn-cms preview on http://${host}:${previewPort}/`));

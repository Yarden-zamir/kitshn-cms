// Local demo server: serves the repository and a mock `/_kitshn/sdk.js`. Run `npm run demo`, then open
// http://localhost:4321/examples/ (owner) or http://localhost:4321/examples/?anon (visitor).
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const port = Number(process.env.PORT) || 4321;
// Uploads stay in memory, served at /_kitshn/uploads/<id> like kitshn's own upload URLs.
const uploads = new Map();
const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".json": "application/json" };

createServer(async (req, res) => {
  let path = decodeURIComponent(new URL(req.url, "http://x").pathname);
  if (req.method === "POST" && path === "/_mock/upload") {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const id = `u${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    uploads.set(id, { body: Buffer.concat(chunks), type: req.headers["content-type"] ?? "application/octet-stream" });
    return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id, url: `/_kitshn/uploads/${id}` }));
  }
  if (path.startsWith("/_kitshn/uploads/")) {
    const upload = uploads.get(path.slice("/_kitshn/uploads/".length));
    if (!upload) return res.writeHead(404).end("Not found");
    return res.writeHead(200, { "content-type": upload.type, "cache-control": "no-store" }).end(upload.body);
  }
  // The demo's sign-out state lives in `?anon`, so the cookie-clearing logout requests only need an answer.
  if (path === "/_kitshn/logout" || path === "/cdn-cgi/access/logout") return res.writeHead(204, { "cache-control": "no-store" }).end();
  if (path === "/_kitshn/sdk.js") path = "/examples/mock-kitshn-sdk.js";
  if (path.endsWith("/")) path += "index.html";
  const file = normalize(join(root, path));
  if (!file.startsWith(root.endsWith(sep) ? root : root + sep)) return res.writeHead(403).end();
  try {
    const body = await readFile(file);
    res.writeHead(200, { "content-type": types[extname(file)] ?? "application/octet-stream", "cache-control": "no-store" }).end(body);
  } catch {
    res.writeHead(404).end("Not found");
  }
}).listen(port, () => console.log(`kitshn-cms demo on http://localhost:${port}/examples/`));

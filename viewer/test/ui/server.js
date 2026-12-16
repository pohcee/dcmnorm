// Playwright globalSetup: serves viewer/ (the page is app/index.html, which loads ../src/...) on a free loopback port and publishes its origin as DV_UITEST_WEB
// (worker processes inherit it). The returned function is the teardown.
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

// DV_UITEST_SITE=<dir> serves a built site (scripts/build-site.mjs) instead of viewer/; the specs then open index.html.
const APP = process.env.DV_UITEST_SITE ? path.resolve(process.env.DV_UITEST_SITE) : path.resolve(__dirname, "../..");
const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".eot": "application/vnd.ms-fontobject",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json",
};

function handler(req, res) {
  let rel;
  try {
    rel = decodeURIComponent(new URL(req.url, "http://x").pathname);
  } catch {
    res.writeHead(400).end();
    return;
  }
  let file = path.join(APP, rel);
  if (file !== APP && !file.startsWith(APP + path.sep)) {
    res.writeHead(403).end();
    return;
  }
  if (rel.endsWith("/")) file = path.join(file, "index.html");
  fs.readFile(file, (err, body) => {
    if (err) {
      res.writeHead(404, { "content-type": "text/plain" }).end("not found");
      return;
    }
    res.writeHead(200, { "content-type": TYPES[path.extname(file).toLowerCase()] || "application/octet-stream", "cache-control": "no-store" });
    res.end(body);
  });
}

module.exports = async function globalSetup() {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  process.env.DV_UITEST_PAGE = process.env.DV_UITEST_SITE ? "index.html" : "app/index.html";
  // Where the viewer's app/ and src/ are on it: the root, or a built site's app-<hash>/.
  const built = process.env.DV_UITEST_SITE && fs.readdirSync(APP).find((name) => /^app-[0-9a-f]+$/.test(name));
  process.env.DV_UITEST_BASE = built ? `/${built}` : "";
  process.env.DV_UITEST_WEB = `http://127.0.0.1:${server.address().port}`;
  return async () => {
    await new Promise((resolve) => server.close(resolve));
  };
};

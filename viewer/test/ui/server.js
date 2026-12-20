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

// `?pieces=<name>`: the file comes in quarters, one for each GET /pieces/<name>.
const lines = {};
function sendPiece(line) {
  line.quarters += 1;
  for (const { res, body } of line.open) {
    const at = (n) => Math.ceil((body.length * n) / 4);
    res.write(body.subarray(at(line.quarters - 1), at(line.quarters)));
    if (line.quarters === 4) res.end();
  }
}

// A host's store of drafts, /drafts/<name>: GET gives {rev, drafts: [the stored one, then those kept beside it]}. POST ?on=<rev> stores
// the body where that is still the state (409: it isn't), with &last it is kept beside the stored one then. Each answer takes
// a round trip.
const drafts = {};
const ROUND_TRIP_MS = 40;
async function draftStore(req, res, url) {
  const store = (drafts[url.pathname] = drafts[url.pathname] || { rev: 0, drafts: [] });
  const answer = (status, body) => setTimeout(() => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body)), ROUND_TRIP_MS);
  if (req.method === "GET") return answer(200, store);
  let text = "";
  for await (const part of req) text += part;
  const draft = JSON.parse(text);
  const same = url.searchParams.get("on") === String(store.rev);
  if (!same && !url.searchParams.has("last")) return answer(409, { rev: store.rev });
  if (same) store.drafts = draft ? [draft] : [];
  else if (draft) store.drafts.push(draft);
  store.rev += 1;
  return answer(200, { rev: store.rev });
}

function handler(req, res) {
  if (req.url.startsWith("/drafts/")) {
    draftStore(req, res, new URL(req.url, "http://x")).catch(() => res.writeHead(400).end());
    return;
  }
  let rel;
  let pieces;
  try {
    const url = new URL(req.url, "http://x");
    rel = decodeURIComponent(url.pathname);
    pieces = url.searchParams.get("pieces");
  } catch {
    res.writeHead(400).end();
    return;
  }
  if (rel.startsWith("/pieces/")) {
    const line = lines[rel.slice("/pieces/".length)];
    if (line) sendPiece(line);
    res.writeHead(204).end();
    return;
  }
  // A browser with the cookie hold=<name> asks for that file and never gets an answer.
  const hold = /(?:^|; )hold=([^;]+)/.exec(req.headers.cookie || "");
  if (hold && path.basename(rel) === hold[1]) return;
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
    if (pieces) {
      const line = (lines[pieces] = lines[pieces] || { quarters: 0, open: [] });
      res.write(body.subarray(0, Math.ceil((body.length * line.quarters) / 4)));
      if (line.quarters >= 4) res.end();
      line.open.push({ res, body });
      return;
    }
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

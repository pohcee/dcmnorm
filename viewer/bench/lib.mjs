// Shared plumbing for the benchmark runners: paths from the environment, a static server for
// viewer/ (the bench page at /bench/index.html, the vendored wasm at /app/vendor/dcmnorm-wasm/, the
// viewer's modules at /src/...), cache eviction, and the in-page call helper.
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { join, extname, dirname, normalize, sep, resolve, relative, isAbsolute, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

export const HERE = dirname(fileURLToPath(import.meta.url));
export const VIEWER = join(HERE, "..");
export const REPO = join(VIEWER, "..");
export const DATA = process.env.BENCH_DATA || join(HERE, "data");
export const OUT = process.env.BENCH_OUT || join(HERE, "out");
// How a results file names an input: its path relative to BENCH_DATA when it is under it (slides/3DHISTECH-2/4_1,
// tomo/tomo_htj2k.dcm), else its basename. Never absolute: committed results carry no local paths.
export function recordedPath(path, data = DATA) {
  const rel = relative(resolve(data), resolve(path));
  return rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel.split(sep).join("/") : basename(path);
}
export const WASM_DIR = join(VIEWER, "app", "vendor", "dcmnorm-wasm");
export const GPU_ARGS = ["--use-angle=gl", "--enable-gpu", "--ignore-gpu-blocklist"];

const MIME = { ".js": "text/javascript", ".mjs": "text/javascript", ".html": "text/html", ".wasm": "application/wasm", ".json": "application/json", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf" };
// The bench page's path under the server's root (viewer/).
export const PAGE = "/bench/index.html";

// Resolves once the server listens (binding a host makes listen() asynchronous).
export async function serve() {
  const server = createServer((req, res) => {
    try {
      const url = decodeURIComponent(new URL(req.url, "http://x").pathname);
      const p = normalize(join(VIEWER, url));
      if (!p.startsWith(VIEWER + sep)) throw new Error("outside root");
      const body = readFileSync(p);
      res.writeHead(200, { "content-type": MIME[extname(p)] || "application/octet-stream" });
      res.end(body);
    } catch { res.writeHead(404); res.end(); }
  });
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve)); // loopback only: the root is all of viewer/
  return { server, port: server.address().port };
}

// Drop files' pages from the OS page cache (no root needed): the next read is cold.
export function evict(files) {
  if (!files.length) return;
  execFileSync("python3", ["-I", "-c", "import os,sys\nfor p in sys.argv[1:]:\n  fd=os.open(p,os.O_RDONLY); os.posix_fadvise(fd,0,0,os.POSIX_FADV_DONTNEED); os.close(fd)", ...files]);
}

// Calls window.bench[fn](...args) in the page, failing after `timeoutMs`.
export const caller = (page, timeoutMs = 180000, onStart = () => {}) => (fn, ...args) => {
  onStart(fn, args);
  let timer;
  return Promise.race([
    page.evaluate(([fn, args]) => window.bench[fn](...args), [fn, args]),
    new Promise((_, rej) => { timer = setTimeout(() => rej(new Error("timeout " + fn)), timeoutMs); }),
  ]).finally(() => clearTimeout(timer));
};

// The paths of non-finite numbers and of `error` / `skipped` keys in the value (empty: all good).
export function allFinite(v, path = "") {
  const bad = [];
  (function walk(x, p) {
    if (typeof x === "number") { if (!Number.isFinite(x)) bad.push(p); }
    else if (Array.isArray(x)) x.forEach((e, i) => walk(e, `${p}[${i}]`));
    else if (x && typeof x === "object") for (const [k, e] of Object.entries(x)) { if (k === "error" || k === "skipped") bad.push(`${p}.${k}`); walk(e, `${p}.${k}`); }
  })(v, path);
  return bad;
}

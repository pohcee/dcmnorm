// Builds the viewer as a static site: node scripts/build-site.mjs [--out dist/site] [--idc] [--page examples/labeling/index.html]
//
//   dist/site/index.html            the page (app/index.html) with its own refs pointed into app-<hash>/, and its
//                                   <meta name="dv-service-worker"> set to sw.js
//   dist/site/manifest.webmanifest  the app manifest, icons pointed into app-<hash>/
//   dist/site/sw.js                 app/sw.js with __DV_BUILD__ (the hash) and __DV_PRECACHE__ filled in
//   dist/site/version.json          { version }, which a running page compares with its own (src/updates.js); never in the worker's cache
//   dist/site/app-<hash>/{app,src}/ the page's closure (scripts/closure.mjs), keeping the repo's relative layout (code
//                                   computes some URLs from its own file), so a new build is a new folder
//
// <hash> is the content hash (paths and bytes) of the closure, the page, the manifest, the sw.js template and this
// script itself: a change to any input of the build (the page's markup included, though it is not in the closure) is a
// new hash, so a new sw.js, so the browser installs a new worker. The same sources give the same tree, byte for byte.
//
// With --idc, the page also opens studies of the Imaging Data Commons, of public buckets and of open DICOMweb servers (src/sources): its <meta name="dv-idc">
// is set, and its policy lets it ask any https: server, as the reader types the address of one. Without it the page asks nobody but its own server.
//
// With --page, an example's page is built the same way (buildExample): index.html and its closure in app-<hash>/, without a
// manifest and a service worker. The labeling demo is published like that, beside the viewer (docs/releasing.md).
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { collectAppFiles, resolveRef } from "./closure.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PAGE = "app/index.html";
const MANIFEST = "app/manifest.webmanifest";
const SW = "app/sw.js";
const SELF = fileURLToPath(import.meta.url);

// The content hash of a build: its files, and [name, path] of what else it is made from.
function hashOf(root, closure, also, options = "") {
  const h = createHash("sha256");
  h.update(options);
  for (const [name, file] of [...closure.map((f) => [f, join(root, f)]), ...also, ["build:scripts/build-site.mjs", SELF]]) {
    h.update(name + "\0");
    h.update(readFileSync(file));
    h.update("\0");
  }
  return h.digest("hex").slice(0, 12);
}

// The closure, in a new folder of the emptied site.
function copyClosure(root, out, dir, closure) {
  rmSync(out, { recursive: true, force: true });
  for (const f of closure) {
    mkdirSync(dirname(join(out, dir, f)), { recursive: true });
    copyFileSync(join(root, f), join(out, dir, f));
  }
  // Beside the viewer's files, for a page that uses these; the built page asks for the one beside sw.js.
  const [, version] = /VERSION = "([^"]+)"/.exec(readFileSync(join(root, "src/version.js"), "utf8"));
  writeFileSync(join(out, dir, "version.json"), JSON.stringify({ version }) + "\n");
}

// The page: every local src/href that names a closure file moves into app-<hash>/; the manifest link stays (the manifest
// is at the site root). A reference to a file outside the closure is a build error.
function movedPage(root, page, dir, closure) {
  const inClosure = new Set(closure);
  return readFileSync(join(root, page), "utf8").replace(/(<!--[\s\S]*?-->)|(\s(?:src|href)=")([^"]+)(")/g, (all, comment, pre, ref, post) => {
    if (comment) return comment;
    const r = resolveRef(page, ref);
    if (!r || ref.endsWith("/")) return all;
    if (r === MANIFEST) return all;
    if (!inClosure.has(r)) throw new Error(`build-site: ${page} names ${ref}, which is not in the page closure`);
    return `${pre}${dir}/${r}${post}`;
  });
}

/** The page with the studies of other servers turned on. */
export function withIdc(html) {
  const made = html.replace('<meta name="dv-idc" content="" />', '<meta name="dv-idc" content="on" />').replace("connect-src 'self';", "connect-src 'self' https:;");
  if (!made.includes('name="dv-idc" content="on"') || !made.includes("connect-src 'self' https:;")) throw new Error(`build-site: ${PAGE} has no empty <meta name="dv-idc">, or no "connect-src 'self'"`);
  return made;
}

// An example's page as a site of its own. -> { hash, files }, as buildSite.
export function buildExample({ root = ROOT, page, out }) {
  const closure = collectAppFiles(root, page);
  const hash = hashOf(root, closure, [[`build:${page}`, join(root, page)]]);
  const dir = `app-${hash}`;
  copyClosure(root, out, dir, closure);
  writeFileSync(join(out, "index.html"), movedPage(root, page, dir, closure));
  return { hash, files: closure.map((f) => `${dir}/${f}`) };
}

// -> { hash, files }: files are the site-relative paths of the copied closure ("app-<hash>/app/...", "app-<hash>/src/...").
// root: the viewer folder to build from (tests build a modified copy). idc: with the studies of other servers.
export function buildSite({ root = ROOT, out = join(root, "dist", "site"), idc = false } = {}) {
  const closure = collectAppFiles(root, PAGE);
  const hash = hashOf(root, closure, [PAGE, MANIFEST, SW].map((f) => [`build:${f}`, join(root, f)]), idc ? "idc" : "");
  const dir = `app-${hash}`;
  copyClosure(root, out, dir, closure);

  const html = movedPage(root, PAGE, dir, closure)
    .replace(/(<meta name="dv-service-worker" content=")(")/, "$1sw.js$2");
  if (!html.includes('content="sw.js"')) throw new Error(`build-site: ${PAGE} has no empty <meta name="dv-service-worker">`);
  writeFileSync(join(out, "index.html"), idc ? withIdc(html) : html);

  const manifest = JSON.parse(readFileSync(join(root, MANIFEST), "utf8"));
  for (const icon of manifest.icons || []) icon.src = `${dir}/${resolveRef(MANIFEST, icon.src)}`;
  writeFileSync(join(out, "manifest.webmanifest"), JSON.stringify(manifest, null, 2) + "\n");

  // Nothing to fetch past the cache: a new build has new addresses, and the page is asked for again by a reload.
  copyFileSync(join(out, dir, "version.json"), join(out, "version.json"));

  const files = closure.map((f) => `${dir}/${f}`);
  const precache = ["index.html", "manifest.webmanifest", ...files];
  const sw = readFileSync(join(root, SW), "utf8");
  if (!sw.includes("/* __DV_PRECACHE__ */") || !sw.includes("__DV_BUILD__")) throw new Error("build-site: app/sw.js lost its placeholders");
  writeFileSync(
    join(out, "sw.js"),
    sw.replace("__DV_BUILD__", hash).replace("/* __DV_PRECACHE__ */", "\n" + precache.map((p) => `  ${JSON.stringify(p)},\n`).join("")),
  );
  return { hash, files };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const option = (name) => {
    const i = process.argv.indexOf(name);
    return i > 0 ? process.argv[i + 1] : undefined;
  };
  const page = option("--page");
  const out = option("--out") ? resolve(option("--out")) : join(ROOT, "dist", page ? posix.basename(posix.dirname(page)) : "site");
  const { hash, files } = page ? buildExample({ page, out }) : buildSite({ out, idc: process.argv.includes("--idc") });
  console.log(`build-site: ${files.length} files, build ${hash} -> ${out}`);
}

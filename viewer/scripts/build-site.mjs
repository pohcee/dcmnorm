// Builds the viewer as a static site: node scripts/build-site.mjs [--out dist/site]
//
//   dist/site/index.html            the page (app/index.html) with its own refs pointed into app-<hash>/, and its
//                                   <meta name="dv-service-worker"> set to sw.js
//   dist/site/manifest.webmanifest  the app manifest, icons pointed into app-<hash>/
//   dist/site/sw.js                 app/sw.js with __DV_BUILD__ (the hash) and __DV_PRECACHE__ filled in
//   dist/site/app-<hash>/{app,src}/ the page's closure (scripts/closure.mjs), keeping the repo's relative layout (code
//                                   computes some URLs from its own file), so a new build is a new folder
//
// <hash> is the content hash (paths and bytes) of the closure, the page, the manifest, the sw.js template and this
// script itself: a change to any input of the build (the page's markup included, though it is not in the closure) is a
// new hash, so a new sw.js, so the browser installs a new worker. The same sources give the same tree, byte for byte.
// Ported from SafeBridge's scripts/build-local-viewer.mjs at b7e3ed3dd339 (see PORTED_FROM.md), without its
// generated-page note checks.
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { collectAppFiles, resolveRef } from "./closure.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PAGE = "app/index.html";
const MANIFEST = "app/manifest.webmanifest";
const SW = "app/sw.js";
const SELF = fileURLToPath(import.meta.url);

// -> { hash, files }: files are the site-relative paths of the copied closure ("app-<hash>/app/...", "app-<hash>/src/...").
// root: the viewer folder to build from (tests build a modified copy).
export function buildSite({ root = ROOT, out = join(root, "dist", "site") } = {}) {
  const closure = collectAppFiles(root, PAGE);
  const h = createHash("sha256");
  const inputs = [...closure.map((f) => [f, join(root, f)]), ...[PAGE, MANIFEST, SW].map((f) => [`build:${f}`, join(root, f)])];
  inputs.push(["build:scripts/build-site.mjs", SELF]);
  for (const [name, file] of inputs) {
    h.update(name + "\0");
    h.update(readFileSync(file));
    h.update("\0");
  }
  const hash = h.digest("hex").slice(0, 12);
  const dir = `app-${hash}`;
  const inClosure = new Set(closure);

  rmSync(out, { recursive: true, force: true });
  for (const f of closure) {
    mkdirSync(dirname(join(out, dir, f)), { recursive: true });
    copyFileSync(join(root, f), join(out, dir, f));
  }

  // The page: every local src/href that names a closure file moves into app-<hash>/; the manifest link stays (the
  // manifest is at the site root). A reference to a file outside the closure is a build error.
  const html = readFileSync(join(root, PAGE), "utf8")
    .replace(/(<!--[\s\S]*?-->)|(\s(?:src|href)=")([^"]+)(")/g, (all, comment, pre, ref, post) => {
      if (comment) return comment;
      const r = resolveRef(PAGE, ref);
      if (!r || ref.endsWith("/")) return all;
      if (r === MANIFEST) return all;
      if (!inClosure.has(r)) throw new Error(`build-site: ${PAGE} names ${ref}, which is not in the page closure`);
      return `${pre}${dir}/${r}${post}`;
    })
    .replace(/(<meta name="dv-service-worker" content=")(")/, "$1sw.js$2");
  if (!html.includes('content="sw.js"')) throw new Error(`build-site: ${PAGE} has no empty <meta name="dv-service-worker">`);
  writeFileSync(join(out, "index.html"), html);

  const manifest = JSON.parse(readFileSync(join(root, MANIFEST), "utf8"));
  for (const icon of manifest.icons || []) icon.src = `${dir}/${resolveRef(MANIFEST, icon.src)}`;
  writeFileSync(join(out, "manifest.webmanifest"), JSON.stringify(manifest, null, 2) + "\n");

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
  const i = process.argv.indexOf("--out");
  const out = i > 0 && process.argv[i + 1] ? resolve(process.argv[i + 1]) : join(ROOT, "dist", "site");
  const { hash, files } = buildSite({ out });
  console.log(`build-site: ${files.length} files, build ${hash} -> ${out}`);
}

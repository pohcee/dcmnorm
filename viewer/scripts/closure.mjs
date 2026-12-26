// The closure of the viewer page: every file the page loads, found by reading the page, its manifest, and (recursively)
// the JS and CSS it names. The viewer itself is src/index.js and what that names (its scripts: src/shell/load.js). A
// missing file the page or a module names throws.
//
//   collectAppFiles(root = "viewer", page = "app/index.html") -> sorted root-relative paths
//
// What is an app file:
//   - every local <script src> / <link href> of the page (resolved from the page), the manifest's icons;
//   - in a JS file: the relative specifiers of import / export ... from / import("..."), new URL("...", import.meta.url),
//     and any other "./..." or "../..." string literal naming an existing file (wasm-module.js's DCMNORM_WASM_MODULE);
//   - in a CSS file: url(...) and @import (a vendored package's own sheets name font formats it ships without);
//   - a vendored package (app/vendor/<pkg>/) is copied whole once any file of it is reached;
//     pdf-document.js reaches app/vendor/pdfjs-<ver>/ (its PDFJS_VERSION, a computed URL).
import { readFileSync, statSync, readdirSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PAGE = "app/index.html";
const VENDOR = /^(app\/vendor\/[^/]+)\//;

const isFile = (site, rel) => {
  try {
    return statSync(join(site, rel)).isFile();
  } catch {
    return false;
  }
};

// "../src/a.js?v=8#x" seen from "app/index.html" -> "src/a.js"; null for another origin, data:, blob:, "#..." or "".
export function resolveRef(fromFile, ref) {
  const s = String(ref || "").trim();
  if (!s || s.startsWith("#") || s.startsWith("//") || /^[a-z][a-z0-9+.-]*:/i.test(s)) return null;
  const bare = s.replace(/[?#].*$/, "");
  if (!bare || bare.startsWith("/")) return null;
  const out = posix.normalize(posix.join(posix.dirname(fromFile), bare));
  return out.startsWith("../") ? null : out;
}

// Local <script src> / <link href> of a page, in document order (comments ignored): [{ref, rel}] (rel: the link's rel).
export function pageRefs(html) {
  const code = html.replace(/<!--[\s\S]*?-->/g, "");
  const out = [];
  for (const m of code.matchAll(/<(script|link)\b([^>]*)>/gi)) {
    const attr = /\s(?:src|href)="([^"]+)"/i.exec(m[2]);
    if (!attr) continue;
    const rel = /\srel="([^"]+)"/i.exec(m[2]);
    out.push({ ref: attr[1], rel: rel ? rel[1] : "" });
  }
  return out;
}

// Relative URLs a JS file loads. strict: module specifiers (must exist); loose: other path-like literals (kept if they exist).
export function jsRefs(code) {
  const strict = new Set();
  const loose = new Set();
  const add = (set, s) => {
    if (s.startsWith("./") || s.startsWith("../")) set.add(s);
  };
  for (const m of code.matchAll(/\b(?:import|export)\s+(?:[\w*{}\s,$]+?\s+from\s+)?["']([^"'\n]+)["']/g)) add(strict, m[1]);
  for (const m of code.matchAll(/\bimport\(\s*["']([^"'\n]+)["']\s*\)/g)) add(strict, m[1]);
  for (const m of code.matchAll(/new URL\(\s*["']([^"'\n]+)["']\s*,\s*import\.meta\.url\s*\)/g)) {
    strict.add(m[1].startsWith(".") ? m[1] : "./" + m[1]);
  }
  for (const m of code.matchAll(/["'](\.\.?\/[^"'\s]+)["']/g)) if (!strict.has(m[1])) loose.add(m[1]);
  return { strict: [...strict], loose: [...loose] };
}

export function cssRefs(code) {
  const out = [];
  const text = code.replace(/\/\*[\s\S]*?\*\//g, "");
  for (const m of text.matchAll(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g)) out.push(m[2].trim());
  for (const m of text.matchAll(/@import\s+["']([^"']+)["']/g)) out.push(m[1]);
  return out;
}

function listDir(site, dir) {
  const out = [];
  for (const name of readdirSync(join(site, dir)).sort()) {
    const rel = `${dir}/${name}`;
    if (statSync(join(site, rel)).isDirectory()) out.push(...listDir(site, rel));
    else out.push(rel);
  }
  return out;
}

// Every app file of the page (site-relative paths, sorted), and the page's own refs resolved.
export function collectAppFiles(root = DEFAULT_ROOT, page = PAGE) {
  const site = root;
  const MANIFEST = posix.join(posix.dirname(page), "manifest.webmanifest");
  const html = readFileSync(join(site, page), "utf8");
  const files = new Set();
  const queue = [];
  const vendored = new Set();
  const want = (rel, from, strict) => {
    if (!rel) return;
    if (!isFile(site, rel)) {
      if (strict) throw new Error(`closure: ${from} loads ${rel}, which does not exist`);
      return;
    }
    const v = VENDOR.exec(rel);
    if (v) {
      if (!vendored.has(v[1])) {
        vendored.add(v[1]);
        for (const f of listDir(site, v[1])) files.add(f);
      }
      return;
    }
    if (files.has(rel)) return;
    files.add(rel);
    queue.push(rel);
  };

  for (const { ref, rel } of pageRefs(html)) {
    if (rel === "manifest") continue;
    const r = resolveRef(page, ref);
    if (r) want(r, page, true);
  }
  const manifest = isFile(site, MANIFEST) ? JSON.parse(readFileSync(join(site, MANIFEST), "utf8")) : {}; // an example has none
  for (const icon of manifest.icons || []) want(resolveRef(MANIFEST, icon.src), MANIFEST, true);

  while (queue.length) {
    const file = queue.shift();
    const code = readFileSync(join(site, file), "utf8");
    if (/\.m?js$/.test(file)) {
      const { strict, loose } = jsRefs(code);
      for (const s of strict) want(resolveRef(file, s), file, true);
      for (const s of loose) want(resolveRef(file, s), file, false);
      // pdf.js: loaded from "../../app/vendor/pdfjs-" + PDFJS_VERSION + "/" (a computed URL).
      const pdf = /var PDFJS_VERSION = "([^"]+)"/.exec(code);
      if (pdf) want(`app/vendor/pdfjs-${pdf[1]}/pdf.min.js`, file, true);
    } else if (/\.css$/.test(file)) {
      for (const u of cssRefs(code)) {
        const r = resolveRef(file, u);
        want(r, file, !VENDOR.test(r || ""));
      }
    }
  }
  return [...files].sort();
}

"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const cp = require("node:child_process");

const root = path.join(__dirname, "..");
const EXT = /\.(js|mjs|html|css|json|webmanifest|svg)$/;
const SKIP_DIRS = new Set(["vendor", "node_modules", "artifacts"]);
const OLD_NAMES = new RegExp("safe" + "bridge|sb-" + "logo|view\\." + "safe" + "bridge", "i");

function walk(dir, out) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(path.join(dir, e.name), out); }
    else if (EXT.test(e.name)) out.push(path.join(dir, e.name));
  }
  return out;
}

test("no old product names", () => {
  const bad = [];
  const files = [].concat(walk(path.join(root, "app"), []), walk(path.join(root, "src"), []), walk(path.join(root, "test"), []));
  for (const f of files) {
    fs.readFileSync(f, "utf8").split("\n").forEach((line, i) => {
      if (OLD_NAMES.test(line)) bad.push(path.relative(root, f) + ":" + (i + 1) + ": " + line.trim().slice(0, 100));
    });
  }
  assert.deepEqual(bad, []);
});

// The old product's own identifiers too: its label prefix, its private code scheme and its codes. The pattern is built
// from parts, so no line of this file holds one.
test("no old product identifiers in the viewer", () => {
  const P = "S" + "B";
  const IDS = new RegExp(`\\b${P}_[A-Z]|\\b99${P}\\b|\\b${P}-[A-Z]`);
  const bad = [];
  const files = [].concat(walk(path.join(root, "app"), []), walk(path.join(root, "src"), []), walk(path.join(root, "test"), []));
  for (const f of files) {
    fs.readFileSync(f, "utf8").split("\n").forEach((line, i) => {
      if (IDS.test(line)) bad.push(path.relative(root, f) + ":" + (i + 1) + ": " + line.trim().slice(0, 100));
    });
  }
  assert.deepEqual(bad, []);
});

// Every tracked text file of the repository (binary files skipped), not just the viewer.
test("no old product names or identifiers in any tracked text file of the repository", () => {
  const P = "S" + "B";
  const RE_ANY_CASE = new RegExp(
    ["safe" + "bridge", "safe " + "bridge", P + "-api", P + "-website", P + "-st[0-9a-z]", "99" + P, P + "_MEASURE", P + "_DISC"].join("|"),
    "i"
  );
  // Upper-case prefix at a word start only (so "MSB-first" bit order stays fine), and the old lower-case storage prefix.
  const RE_EXACT = new RegExp("\\b" + P + "-[A-Z]|\"" + P.toLowerCase() + "-");
  const repo = path.join(root, "..");
  const names = cp.execFileSync("git", ["ls-files", "-z"], { cwd: repo, maxBuffer: 1 << 28 }).toString("utf8").split("\0").filter(Boolean);
  const bad = [];
  for (const name of names) {
    const file = path.join(repo, name);
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) continue;
    const buf = fs.readFileSync(file);
    if (buf.includes(0)) continue; // binary
    buf.toString("utf8").split("\n").forEach((line, i) => {
      if (RE_ANY_CASE.test(line) || RE_EXACT.test(line)) bad.push(name + ":" + (i + 1) + ": " + line.trim().slice(0, 80));
    });
  }
  assert.deepEqual(bad, []);
});

const { applyBranding, Branding } = require("../src/viewer/branding.js");

function fakeDoc(kinds) {
  const els = {};
  for (const k of kinds) els[k] = { textContent: "", attrs: {}, setAttribute(n, v) { this.attrs[n] = v; } };
  return { els, querySelectorAll(sel) { const m = /\[data-dv-brand=(\w+)\]/.exec(sel); return m && els[m[1]] ? [els[m[1]]] : []; } };
}

test("default Branding", () => {
  assert.equal(Branding.name, "dcmnorm Viewer");
  assert.equal(Branding.notice, "Not for diagnostic use");
  assert.equal(Branding.helpUrl, "https://github.com/pohcee/dcmnorm/blob/main/docs/viewer.md");
  assert.ok(Branding.logoUrl);
  assert.equal(Branding.homeUrl, "https://github.com/pohcee/dcmnorm");
});

test("applyBranding points every home link at homeUrl", () => {
  const doc = fakeDoc(["home"]);
  applyBranding(doc, { homeUrl: "https://x.test/home" });
  assert.equal(doc.els.home.attrs.href, "https://x.test/home");
  applyBranding(doc, {});
  assert.equal(doc.els.home.attrs.href, "https://github.com/pohcee/dcmnorm");
});

test("applyBranding sets name/notice/help/logo", () => {
  const doc = fakeDoc(["name", "notice", "help", "logo"]);
  applyBranding(doc, { name: "Acme View", notice: "Research only", helpUrl: "https://x.test/h", logoUrl: "a.svg" });
  assert.equal(doc.els.name.textContent, "Acme View");
  assert.equal(doc.els.notice.textContent, "Research only");
  assert.equal(doc.els.help.attrs.href, "https://x.test/h");
  assert.equal(doc.els.logo.attrs.src, "a.svg");
});

test("applyBranding falls back to the defaults", () => {
  const doc = fakeDoc(["name", "notice"]);
  applyBranding(doc, {});
  assert.equal(doc.els.name.textContent, "dcmnorm Viewer");
  assert.equal(doc.els.notice.textContent, "Not for diagnostic use");
});

// Tracker numbers of the project this was ported from mean nothing here: none in comments (dcmnorm#NN is fine).
function commentText(file, text) {
  const out = [];
  const isCss = /\.css$/.test(file), isHtml = /\.html$/.test(file);
  const lines = text.split("\n");
  let inBlock = false, inHtml = false;
  lines.forEach((line, i) => {
    let comment = "";
    if (isHtml) {
      if (inHtml) comment = line;
      const open = line.indexOf("<!--");
      if (!inHtml && open >= 0) comment = line.slice(open);
      if (open >= 0) inHtml = true;
      if (line.includes("-->")) inHtml = false;
    } else {
      if (inBlock) comment = line;
      else {
        const b = line.indexOf("/*");
        const s = isCss ? -1 : line.search(/(^|[^:"'])\/\//);
        if (b >= 0 && (s < 0 || b < s)) comment = line.slice(b);
        else if (s >= 0) comment = line.slice(s);
        if (b >= 0 && (s < 0 || b < s)) inBlock = true;
      }
      if (inBlock && line.includes("*/") && !/\/\*(?!.*\*\/)/.test(line.slice(line.indexOf("*/") + 2))) inBlock = false;
    }
    if (comment) out.push([i + 1, comment]);
  });
  return out;
}

test("no tracker numbers in comments", () => {
  const TICKET = /(?<!dcmnorm)#(?!(\d)\1\1\b)\d{3,4}\b/;
  const bad = [];
  for (const f of [].concat(walk(path.join(root, "app"), []), walk(path.join(root, "src"), []), walk(path.join(root, "test"), []))) {
    for (const [n, c] of commentText(f, fs.readFileSync(f, "utf8"))) {
      if (TICKET.test(c)) bad.push(path.relative(root, f) + ":" + n + ": " + c.trim().slice(0, 100));
    }
  }
  assert.deepEqual(bad, []);
});

// The Help link goes to the docs on GitHub (the Pages site stages only the viewer, under /viewer/, not docs/): the
// repository's URL from ../Cargo.toml, and a file that exists in this checkout.
test("the default help URL is a docs file of this repository on GitHub", () => {
  const cargo = fs.readFileSync(path.join(root, "..", "Cargo.toml"), "utf8");
  const repo = /^repository = "([^"]+)"/m.exec(cargo)[1];
  const prefix = `${repo}/blob/main/`;
  assert.ok(Branding.helpUrl.startsWith(prefix), Branding.helpUrl);
  const file = Branding.helpUrl.slice(prefix.length);
  assert.ok(fs.statSync(path.join(root, "..", file)).isFile(), `${file} exists`);
  const html = fs.readFileSync(path.join(root, "src/shell/markup.js"), "utf8");
  assert.ok(html.includes(`href="${Branding.helpUrl}" data-dv-brand="help"`), "the page's markup has the same link");
});

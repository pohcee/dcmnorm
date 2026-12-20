"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const EXT = /\.(js|mjs|html|css|json|webmanifest|svg)$/;
const SKIP_DIRS = new Set(["vendor", "node_modules", "artifacts"]);

function walk(dir, out) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(path.join(dir, e.name), out); }
    else if (EXT.test(e.name)) out.push(path.join(dir, e.name));
  }
  return out;
}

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

// The page and the installed app before any script ran, and the shell's markup: the viewer's own name and icon.
test("the page, the installed app and the shell show the viewer's own name and icon", () => {
  const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
  const page = read("app/index.html");
  assert.equal(/<title>([^<]*)<\/title>/.exec(page)[1], Branding.name);
  assert.equal(/<link rel="icon" href="([^"]+)"/.exec(page)[1], Branding.logoUrl);
  const manifest = JSON.parse(read("app/manifest.webmanifest"));
  assert.equal(manifest.name, Branding.name);
  for (const { src } of [{ src: Branding.logoUrl }, ...manifest.icons]) {
    assert.ok(fs.statSync(path.join(root, "app", src)).isFile(), `${src} exists`);
  }
  const shell = read("src/shell/markup.js");
  assert.match(shell, new RegExp(`data-dv-brand="logo"[^>]* alt="${Branding.name}"`));
  assert.match(shell, new RegExp(`data-dv-brand="name"[^>]*>${Branding.name}<`));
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

// A bare number says nothing about which tracker it is from: none in comments (dcmnorm#NN is fine).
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

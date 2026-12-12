"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const EXT = /\.(js|mjs|html|css|json|webmanifest|svg)$/;
const SKIP_DIRS = new Set(["vendor", "node_modules", "artifacts"]);
// Built from pieces so this file does not trip itself.
const OLD_IDENT = new RegExp("\\bS" + "B[A-Z][A-Za-z]+\\b|\\bS" + "B_[A-Z]|[\"'.#`(\\s-]s" + "b-|\\bs" + "b[A-Z][A-Za-z]*");
const MARK = /compat: Safe[B]ridge/;

function walk(dir, out) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(path.join(dir, e.name), out); }
    else if (EXT.test(e.name) && e.name !== "PORTED_FROM.md") out.push(path.join(dir, e.name));
  }
  return out;
}

test("no SB identifiers outside read-compat lines", () => {
  const bad = [];
  const files = [].concat(walk(path.join(root, "app"), []), walk(path.join(root, "src"), []), walk(path.join(root, "test"), []));
  for (const f of files) {
    fs.readFileSync(f, "utf8").split("\n").forEach((line, i) => {
      if (OLD_IDENT.test(line) && !MARK.test(line)) {
        bad.push(path.relative(root, f) + ":" + (i + 1) + ": " + line.trim().slice(0, 100));
      }
    });
  }
  assert.deepEqual(bad, []);
});

const { migrateLocalStorage } = require("../src/viewer/storage-migrate.js");

function mapStorage(entries) {
  const m = new Map(Object.entries(entries));
  return {
    m,
    get length() { return m.size; },
    key: (i) => [...m.keys()][i] ?? null,
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { m.set(k, String(v)); },
    removeItem: (k) => { m.delete(k); },
  };
}

test("migrateLocalStorage copies once", () => {
  const s = mapStorage({
    "sb-hanging-protocols:local": "x", // compat: SafeBridge
    "dv-hanging-protocols:local": "y",
    "sb-gpu-shared": "0", // compat: SafeBridge
    "unrelated": "u",
  });
  const first = migrateLocalStorage(s);
  assert.deepEqual(first.sort(), ["dv-gpu-shared"]);
  assert.equal(s.getItem("dv-hanging-protocols:local"), "y");
  assert.equal(s.getItem("dv-gpu-shared"), "0");
  assert.equal(s.getItem("dv-migrated-v1"), "1");
  assert.equal(s.getItem("unrelated"), "u");
  assert.deepEqual(migrateLocalStorage(s), []);
});

test("migrateLocalStorage leaves the old keys and tolerates no storage", () => {
  const s = mapStorage({ "sb-viewer-sidebar-tab": "findings" }); // compat: SafeBridge
  assert.deepEqual(migrateLocalStorage(s), ["dv-viewer-sidebar-tab"]);
  assert.equal(s.getItem("sb-viewer-sidebar-tab"), "findings"); // compat: SafeBridge
  assert.deepEqual(migrateLocalStorage(null), []);
  assert.deepEqual(migrateLocalStorage({ get length() { throw new Error("denied"); } }), []);
});

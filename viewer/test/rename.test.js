"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const EXT = /\.(js|mjs|html|css|json|webmanifest|svg)$/;
const SKIP_DIRS = new Set(["vendor", "node_modules", "artifacts"]);
// Built from pieces so this file does not trip itself. SBRT is a kind of radiotherapy.
const OLD_IDENT = new RegExp("\\bS" + "B(?!RT\\b)[A-Z][A-Za-z]+\\b|\\bS" + "B_[A-Z]|[\"'.#`(\\s-]s" + "b-|\\bs" + "b[A-Z][A-Za-z]*");

function walk(dir, out) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(path.join(dir, e.name), out); }
    else if (EXT.test(e.name)) out.push(path.join(dir, e.name));
  }
  return out;
}

test("no old-product identifiers", () => {
  const bad = [];
  const files = [].concat(walk(path.join(root, "app"), []), walk(path.join(root, "src"), []), walk(path.join(root, "test"), []));
  for (const f of files) {
    fs.readFileSync(f, "utf8").split("\n").forEach((line, i) => {
      if (OLD_IDENT.test(line)) {
        bad.push(path.relative(root, f) + ":" + (i + 1) + ": " + line.trim().slice(0, 100));
      }
    });
  }
  assert.deepEqual(bad, []);
});

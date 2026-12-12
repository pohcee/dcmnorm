"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");

function workspaceVersion() {
  const toml = fs.readFileSync(path.join(root, "..", "Cargo.toml"), "utf8");
  const m = toml.match(/^\[workspace\.package\][\s\S]*?^version = "([^"]+)"/m);
  assert.ok(m, "workspace.package version not found in ../Cargo.toml");
  return m[1];
}

test("package version matches workspace", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  assert.equal(pkg.version, workspaceVersion());
});

test("vendored wasm matches workspace", () => {
  const v = fs.readFileSync(path.join(root, "app/vendor/dcmnorm-wasm/VERSION"), "utf8").trim();
  assert.equal(v, workspaceVersion());
});

test("vendored wasm binary reports the VERSION it was stamped with", async () => {
  const dir = path.join(root, "app/vendor/dcmnorm-wasm");
  const glue = await import(require("node:url").pathToFileURL(path.join(dir, "dcmnorm_wasm.js")).href);
  glue.initSync({ module: fs.readFileSync(path.join(dir, "dcmnorm_wasm_bg.wasm")) });
  assert.equal(glue.version(), fs.readFileSync(path.join(dir, "VERSION"), "utf8").trim());
});

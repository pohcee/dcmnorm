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

// Every vendored package is declared in NOTICE with the licence file it ships, and the npm package carries the
// viewer's own LICENSE (the repo's, copied) and NOTICE.
test("NOTICE lists every vendored package and its licence files; the package ships LICENSE", () => {
  const notice = fs.readFileSync(path.join(root, "NOTICE"), "utf8");
  const vendor = path.join(root, "app/vendor");
  for (const pkg of fs.readdirSync(vendor)) {
    assert.ok(notice.includes(`app/vendor/${pkg}/`), `NOTICE names app/vendor/${pkg}/`);
    const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
    const licences = walk(path.join(vendor, pkg)).filter((f) => /licen[cs]e/i.test(path.basename(f)));
    assert.ok(licences.length, `app/vendor/${pkg}/ ships a licence file`);
    for (const f of licences) {
      const rel = path.relative(root, f).split(path.sep).join("/");
      assert.ok(notice.includes(rel), `NOTICE names ${rel}`);
    }
  }
  assert.equal(fs.readFileSync(path.join(root, "LICENSE"), "utf8"), fs.readFileSync(path.join(root, "..", "LICENSE"), "utf8"));
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  for (const f of ["LICENSE", "NOTICE"]) assert.ok(pkg.files.includes(f), `package.json files has ${f}`);
  assert.ok(!notice.includes("../LICENSE"), "NOTICE points inside the package");
});

test("the viewer shows the package's version", () => {
  const html = fs.readFileSync(path.join(__dirname, "..", "src", "shell", "markup.js"), "utf8");
  const shown = /<span class="dv-brand-version"[^>]*>v([^<]+)<\/span>/.exec(html);
  assert.ok(shown, "the top bar has a version");
  assert.equal(shown[1], require("../package.json").version);
});

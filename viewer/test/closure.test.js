const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const APP = path.join(__dirname, "../app");

test("page closure is complete", async () => {
  const { collectAppFiles } = await import("../scripts/closure.mjs");
  const files = collectAppFiles(APP);
  assert.ok(files.length > 100, `closure has ${files.length} files`);
  for (const f of files) assert.ok(fs.statSync(path.join(APP, f)).isFile(), `${f} exists under app/`);
  assert.ok(files.includes("vendor/dcmnorm-wasm/dcmnorm_wasm.js"), "the wasm module is in the closure");
});

test("a missing file the page names throws", async () => {
  const { collectAppFiles } = await import("../scripts/closure.mjs");
  const tmp = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "closure-"));
  try {
    fs.mkdirSync(path.join(tmp, "local"));
    fs.writeFileSync(path.join(tmp, "local/index.html"), '<script src="../js/nope.js"></script>');
    fs.writeFileSync(path.join(tmp, "local/manifest.webmanifest"), "{}");
    assert.throws(() => collectAppFiles(tmp), /does not exist/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

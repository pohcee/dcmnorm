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

// Task 3 (docs/superpowers/specs/2026-12-11-browser-viewer-design.md section 10): SafeBridge's server modules are gone,
// and nothing the page loads (or any other file of the app) names one of them.
const DELETED = [
  "render-socket.js", "render-bulk-http.js", "study-workspace.js", "study-notes.js", "reading-bar.js", "viewer-metrics.js",
  "report-adapter.js", "report-panel.js", "viewer-reporting.js", "reading.js", "reading-station.js", "report-view.js",
  "study-warmer.js", "source-sync.js", "dicomweb.js", "asset-version.js", "reporting/",
];

function listAll(dir, rel = "") {
  const out = [];
  for (const name of fs.readdirSync(path.join(dir, rel))) {
    const r = rel ? `${rel}/${name}` : name;
    if (fs.statSync(path.join(dir, r)).isDirectory()) out.push(...listAll(dir, r));
    else out.push(r);
  }
  return out;
}

// "reading.js" must not match inside "spreading.js"; "reporting/" is the deleted directory.
const mentions = (text, name) => new RegExp(`(^|[^\\w-])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`).test(text);

test("no deleted module is referenced", async () => {
  const { collectAppFiles } = await import("../scripts/closure.mjs");
  const closure = collectAppFiles(APP);
  for (const name of DELETED) {
    assert.deepEqual(closure.filter((f) => mentions(`/${f}`, name)), [], `${name} is in the page closure`);
  }
  const offenders = [];
  for (const f of listAll(APP)) {
    if (/\.(png|ico|wasm|woff2?|ttf|eot|gif|jpe?g)$/i.test(f)) continue;
    const text = fs.readFileSync(path.join(APP, f), "utf8");
    for (const name of DELETED) if (mentions(text, name)) offenders.push(`${f}: ${name}`);
    for (const name of DELETED) if (mentions(`/${f}`, name)) offenders.push(`${f} exists`);
  }
  assert.deepEqual(offenders, []);
});

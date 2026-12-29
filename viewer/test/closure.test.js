const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const APP = path.join(ROOT, "app");

test("page closure is complete", async () => {
  const { collectAppFiles } = await import("../scripts/closure.mjs");
  const files = collectAppFiles(ROOT, "app/index.html");
  assert.ok(files.length > 100, `closure has ${files.length} files`);
  for (const f of files) assert.ok(fs.statSync(path.join(ROOT, f)).isFile(), `${f} exists under viewer/`);
  assert.ok(files.every((f) => f.startsWith("app/") || f.startsWith("src/")), "the page loads only from app/ and src/");
  assert.ok(files.includes("app/vendor/dcmnorm-wasm/dcmnorm_wasm.js"), "the wasm module is in the closure");
  for (const f of ["src/index.js", "src/shell/load.js", "src/shell/viewer.css", "src/viewer/viewer-main.js"]) {
    assert.ok(files.includes(f), `${f} is in the closure`);
  }
  assert.ok(files.includes("src/core/decode/decode-worker.js"), "the decode worker is in the closure");
  assert.ok(files.includes("src/core/decode/registration-worker.js"), "the registration worker is in the closure");
  assert.ok(files.includes("app/vendor/pdfjs-5.7.284/pdf.min.js"), "pdf.js is in the closure");
  assert.deepEqual(collectAppFiles(), files, "the defaults are viewer/ and app/index.html");
});

test("a missing file the page names throws", async () => {
  const { collectAppFiles } = await import("../scripts/closure.mjs");
  const tmp = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "closure-"));
  try {
    fs.mkdirSync(path.join(tmp, "app"));
    fs.writeFileSync(path.join(tmp, "app/index.html"), '<script src="../src/nope.js"></script>');
    fs.writeFileSync(path.join(tmp, "app/manifest.webmanifest"), "{}");
    assert.throws(() => collectAppFiles(tmp), /does not exist/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// the host's server modules are gone,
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
  const closure = collectAppFiles();
  for (const name of DELETED) {
    assert.deepEqual(closure.filter((f) => mentions(`/${f}`, name)), [], `${name} is in the page closure`);
  }
  const offenders = [];
  for (const f of [...listAll(APP).map((f) => `app/${f}`), ...listAll(path.join(ROOT, "src")).map((f) => `src/${f}`)]) {
    if (/\.(png|ico|wasm|woff2?|ttf|eot|gif|jpe?g)$/i.test(f)) continue;
    const text = fs.readFileSync(path.join(ROOT, f), "utf8");
    for (const name of DELETED) if (mentions(text, name)) offenders.push(`${f}: ${name}`);
    for (const name of DELETED) if (mentions(`/${f}`, name)) offenders.push(`${f} exists`);
  }
  assert.deepEqual(offenders, []);
});

// The write path (phase 5): the object builders, the sinks and the save UI are loaded by the page.
test("write path modules are in the page closure", async () => {
  const { collectAppFiles } = await import("../scripts/closure.mjs");
  const closure = new Set(collectAppFiles());
  const want = [
    ...["index", "common", "encode", "gsps", "kos", "sc", "reg", "sr", "pdf", "pdf-writer"].map((n) => `src/core/objects/${n}.js`),
    ...["index", "path", "directory", "download", "zip-writer", "drafts"].map((n) => `src/core/sinks/${n}.js`),
    ...[
      ...["identity", "record-versions", "study-outbox", "draft-merge", "measurement-report-part", "measurement-part", "key-image-part"],
      ...["report-part", "study-save", "report-tab"],
    ].map((n) => `src/viewer/${n}.js`),
  ];
  assert.deepEqual(want.filter((f) => !closure.has(f)), [], "missing from the page closure");
  assert.ok(DELETED.includes("report-panel.js"), "report-panel.js stays deleted");
});

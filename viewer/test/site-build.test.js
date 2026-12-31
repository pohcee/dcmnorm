const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const tree = (dir, rel = "") =>
  fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).flatMap((e) => {
    const r = rel ? `${rel}/${e.name}` : e.name;
    return e.isDirectory() ? tree(dir, r) : [[r, fs.readFileSync(path.join(dir, r)).toString("base64")]];
  });

async function build() {
  const { buildSite } = await import("../scripts/build-site.mjs");
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "dv-site-"));
  return { out, ...buildSite({ out }) };
}

test("build is deterministic", async () => {
  const a = await build();
  const b = await build();
  try {
    assert.equal(a.hash, b.hash);
    assert.match(a.hash, /^[0-9a-f]{12}$/);
    assert.deepEqual(tree(a.out), tree(b.out));
    assert.ok(fs.existsSync(path.join(a.out, `app-${a.hash}`, "app", "vendor", "dcmnorm-wasm", "dcmnorm_wasm_bg.wasm")));
  } finally {
    fs.rmSync(a.out, { recursive: true, force: true });
    fs.rmSync(b.out, { recursive: true, force: true });
  }
});

test("precache lists every app file", async () => {
  const { out, hash, files } = await build();
  try {
    const sw = fs.readFileSync(path.join(out, "sw.js"), "utf8");
    assert.ok(sw.includes(`const BUILD = "${hash}";`));
    const m = /const PRECACHE = (\[[\s\S]*?\]);/.exec(sw);
    assert.deepEqual(JSON.parse(m[1].replace(/,\s*\]$/, "]")), ["index.html", "manifest.webmanifest", ...files]);
    assert.ok(files.some((f) => f.startsWith(`app-${hash}/src/`)), "src/ files are precached too");
    assert.equal(JSON.parse(fs.readFileSync(path.join(out, "version.json"), "utf8")).version, require("../package.json").version, "and version.json is not");
    for (const f of ["index", "worker", "body", "slide", "write", "words"]) assert.ok(files.includes(`app-${hash}/app/samples/${f}.js`), `the samples' ${f}.js`);
    for (const f of ["index", "file-study", "range-files", "idc/index", "idc/panel", "idc/study"]) assert.ok(files.includes(`app-${hash}/src/sources/${f}.js`), `the start screen's source ${f}.js`);
    for (const f of files) assert.ok(fs.statSync(path.join(out, f)).isFile(), f);
    assert.ok(fs.readFileSync(path.join(out, "index.html"), "utf8").includes('<meta name="dv-service-worker" content="sw.js"'));
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test("no absolute URLs", async () => {
  const { out, hash } = await build();
  try {
    const html = fs.readFileSync(path.join(out, "index.html"), "utf8").replace(/<!--[\s\S]*?-->/g, "");
    const refs = [...html.matchAll(/\s(?:src|href)="([^"]+)"/g)].map((m) => m[1])// Links to the project's own pages (GitHub, the dcmnorm site) are navigation, not resources the page loads.
      .filter((r) => !r.includes("github.com/pohcee") && !r.startsWith("https://pohcee.github.io/dcmnorm/"));
    assert.ok(refs.includes(`app-${hash}/app/page.js`), "the page loads its script from the build's folder");
    for (const r of refs) {
      assert.ok(!r.startsWith("/") && !r.startsWith("http"), `absolute ref ${r}`);
      if (r !== "./" && !r.startsWith("#") && r !== "manifest.webmanifest") assert.ok(r.startsWith(`app-${hash}/`), `${r} is under app-${hash}/`);
    }
    const manifest = JSON.parse(fs.readFileSync(path.join(out, "manifest.webmanifest"), "utf8"));
    for (const i of manifest.icons) assert.ok(fs.statSync(path.join(out, i.src)).isFile(), i.src);
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test("only a build with --idc asks another server", async () => {
  const { buildSite, withIdc } = await import("../scripts/build-site.mjs");
  const outs = [];
  const page = (options) => {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), "dv-site-"));
    outs.push(out);
    const { hash } = buildSite({ out, ...options });
    const html = fs.readFileSync(path.join(out, "index.html"), "utf8");
    return { hash, html, asks: /connect-src ([^;]*);/.exec(html)[1].split(" "), meta: /<meta name="dv-idc" content="([^"]*)"/.exec(html)[1] };
  };
  try {
    const plain = page({});
    assert.deepEqual([plain.asks, plain.meta], [["'self'"], ""]);
    const idc = page({ idc: true });
    assert.deepEqual([idc.asks, idc.meta], [["'self'", "https:"], "on"]);
    assert.notEqual(idc.hash, plain.hash, "an installed page is told of the change");
    assert.throws(() => withIdc("<html></html>"), /dv-idc/);
  } finally {
    for (const out of outs) fs.rmSync(out, { recursive: true, force: true });
  }
});

// The labeling demo, published beside the viewer (docs/releasing.md).
test("an example is built as a site of its own, without a service worker", async () => {
  const { buildExample } = await import("../scripts/build-site.mjs");
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "dv-site-"));
  try {
    const { hash, files } = buildExample({ page: "examples/labeling/index.html", out });
    const html = fs.readFileSync(path.join(out, "index.html"), "utf8");
    assert.ok(html.includes(`src="app-${hash}/examples/labeling/host.js"`));
    assert.ok(html.includes(`href="app-${hash}/examples/labeling/host.css"`));
    assert.deepEqual(fs.readdirSync(out).sort(), [`app-${hash}`, "index.html"]);
    for (const f of ["src/labeling/index.js", "src/model/index.js", "src/index.js", "app/vendor/dcmnorm-wasm/dcmnorm_wasm_bg.wasm"]) assert.ok(files.includes(`app-${hash}/${f}`), f);
    for (const f of files) assert.ok(fs.statSync(path.join(out, f)).isFile(), f);
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});

// The page, the manifest and the sw.js template are not in the closure, but a change to any of them is a new build:
// otherwise the old service worker keeps serving the old page (cache-first) and never updates.
test("a change to only index.html, the manifest or the sw.js template changes the build", async () => {
  const { buildSite } = await import("../scripts/build-site.mjs");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dv-root-"));
  const outs = [];
  const buildAt = () => {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), "dv-site-"));
    outs.push(out);
    const r = buildSite({ root, out });
    return { hash: r.hash, sw: fs.readFileSync(path.join(out, "sw.js"), "utf8") };
  };
  try {
    for (const d of ["app", "src"]) fs.cpSync(path.join(__dirname, "..", d), path.join(root, d), { recursive: true });
    const base = buildAt();
    const seen = new Set([base.hash]);
    for (const [file, edit] of [
      ["app/index.html", (s) => s.replace("</body>", "<!-- changed -->\n</body>")],
      ["app/manifest.webmanifest", (s) => s.replace('"name"', '"description": "changed", "name"')],
      ["app/sw.js", (s) => s + "\n// changed\n"],
    ]) {
      const p = path.join(root, file);
      fs.writeFileSync(p, edit(fs.readFileSync(p, "utf8")));
      const next = buildAt();
      assert.ok(!seen.has(next.hash), `${file} changed the build hash`);
      assert.notEqual(next.sw, base.sw, `${file} changed sw.js`);
      seen.add(next.hash);
    }
  } finally {
    for (const d of [root, ...outs]) fs.rmSync(d, { recursive: true, force: true });
  }
});

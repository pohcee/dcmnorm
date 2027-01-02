// The npm package as scripts/build-package.mjs makes it (docs/viewer-host-contract.md section 11). What it does in a
// browser is test/ui/package.spec.js's.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { execFileSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");

const ROOT = path.join(__dirname, "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dv-package-"));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const list = (dir) =>
  fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => path.relative(dir, path.join(e.parentPath, e.name)).split(path.sep).join("/"))
    .sort();

// The package in a folder a host's project would have it in, built once for all tests.
const OUT = path.join(tmp, "host/node_modules/dcmnorm-viewer");
let built = null;
const build = () =>
  (built = built || import("../scripts/build-package.mjs").then(({ buildPackage }) => buildPackage({ out: OUT })));
const read = (file) => fs.readFileSync(path.join(OUT, file), "utf8");
const manifest = () => JSON.parse(read("package.json"));

test("package.json: the repository's version, an address for every entry point, nothing to install", async () => {
  await build();
  const pkg = manifest();
  assert.equal(pkg.name, "dcmnorm-viewer");
  assert.equal(pkg.version, require("../package.json").version);
  for (const key of ["dependencies", "peerDependencies", "devDependencies", "scripts", "private"])
    assert.equal(pkg[key], undefined, `it has no ${key}`);
  assert.deepEqual(Object.keys(pkg.exports), [
    ".",
    "./prepare",
    "./hanging",
    "./hanging/vectors.json",
    "./overlay-rules",
    "./reading",
    "./testing",
    "./labeling",
    "./model",
    "./sources",
    "./surface",
    "./surface/index.html",
    "./package.json",
  ]);
  for (const [name, target] of Object.entries(pkg.exports))
    for (const file of typeof target === "string" ? [target] : Object.values(target))
      assert.ok(fs.existsSync(path.join(OUT, file)), `${name}: ${file}`);
});

test("the same sources give the same bytes, wherever they are", async () => {
  await build();
  const { buildPackage } = await import("../scripts/build-package.mjs");
  const root = path.join(tmp, "elsewhere/viewer");
  for (const name of ["app", "src", "types", "licenses", "package.json", "README.package.md", "LICENSE", "NOTICE"])
    fs.cpSync(path.join(ROOT, name), path.join(root, name), { recursive: true });
  const out = path.join(tmp, "again");
  fs.mkdirSync(out);
  fs.writeFileSync(path.join(out, "left-over.js"), "");
  await buildPackage({ root, out });
  assert.deepEqual(list(out), list(OUT));
  for (const file of list(OUT))
    assert.ok(fs.readFileSync(path.join(out, file)).equals(fs.readFileSync(path.join(OUT, file))), file);
});

test("every address in the package's scripts and styles is of a file in it", async () => {
  await build();
  const { jsRefs, cssRefs, resolveRef } = await import("../scripts/closure.mjs");
  const files = new Set(list(OUT));
  const missing = [];
  for (const file of files) {
    if (/^(classic|app\/vendor\/pdfjs)/.test(file) || file === "src/shell/jquery.js") continue;
    const refs = file.endsWith(".js") ? jsRefs(read(file)).strict : file.endsWith(".css") ? cssRefs(read(file)) : [];
    for (const ref of refs) {
      const target = resolveRef(file, ref);
      // The glue names its own types, which the package leaves out.
      if (target && !files.has(target) && !target.endsWith("/dcmnorm_wasm.d.ts")) missing.push(`${file}: ${ref}`);
    }
  }
  assert.deepEqual(missing, []);
});

test("the licences of everything in it are in it", async () => {
  await build();
  const files = new Set(list(OUT));
  for (const file of ["LICENSE", "NOTICE", "README.md", "classic/LICENSE", "classic/NOTICE"])
    assert.ok(files.has(file), file);
  // NOTICE says where each text is.
  const notice = read("NOTICE");
  const named = [...notice.matchAll(/app\/vendor\/[\w./-]*(?:LICEN[CS]E|NOTICE)[\w.]*|licenses\/[\w.-]+/g)];
  assert.ok(named.length >= 14, `${named.length} texts are named`);
  for (const [file] of named) {
    assert.ok(files.has(file), `${file}, named in NOTICE`);
    assert.ok(files.has(`classic/${file}`), `classic/${file}, named in NOTICE`);
  }
  for (const what of ["jQuery", "Bootstrap", "Font Awesome", "pdf.js", "dcmnorm-wasm", "Foxit", "OpenJPEG"])
    assert.ok(notice.includes(what), what);
  for (const file of files) {
    const [folder] = /^app\/vendor\/[^/]+/.exec(file) || [];
    const licence = (f) => f.startsWith(`${folder}/LICEN`) || f === `${folder}/MIT-LICENSE.txt`;
    if (folder) assert.ok([...files].some(licence), folder);
  }
});

test("the crates whose licences are listed are those of Cargo.lock", () => {
  const lock = fs.readFileSync(path.join(ROOT, "../Cargo.lock"), "utf8");
  const locked = new Set([...lock.matchAll(/^name = "(.+)"\nversion = "(.+)"/gm)].map(([, name, v]) => `${name} ${v}`));
  const text = fs.readFileSync(path.join(ROOT, "licenses/dcmnorm-wasm.txt"), "utf8");
  const listed = [...text.matchAll(/^ {0,2}([a-z][\w-]+ \d+\.[\w.+-]+)(?::.*)?$/gm)].map((m) => m[1]);
  assert.ok(listed.length > 60, `${listed.length} crates`);
  assert.deepEqual(listed.filter((crate) => !locked.has(crate)), [], "run npm run build:licenses");
});

test("Rust's standard library, which Cargo.lock doesn't have, is in the notices", async () => {
  await build();
  assert.ok(read("NOTICE").includes("licenses/rust-std.txt"));
  const text = read("licenses/rust-std.txt");
  for (const part of ["The Rust Project Developers", "Unicode, Inc.", "musl libc", "dlmalloc", "hashbrown", "memchr"])
    assert.ok(text.includes(part), part);
});

test("the hanging entry point answers in Node, by its own test vectors", async () => {
  await build();
  const load = (file) => import(pathToFileURL(path.join(OUT, file)).href);
  const { planOpen, selectPrior } = await load("hanging.js");
  const vectors = JSON.parse(read(manifest().exports["./hanging/vectors.json"]));
  assert.deepEqual(planOpen(vectors.planOpen[0].input), vectors.planOpen[0].output);
  assert.equal(typeof selectPrior, "function");
});

test("the types: a host's code compiles, and they name exactly what each entry point exports", async () => {
  await build();
  const host = path.join(tmp, "host");
  fs.copyFileSync(path.join(__dirname, "types/host.ts"), path.join(host, "host.ts"));
  const { ERROR_CODES } = await import("../src/errors.js");
  const schema = await import("../src/config/schema.js");
  // What the modules export, from their text: ./prepare loads dcmnorm-wasm, which Node can't fetch.
  const esbuild = require("esbuild");
  const exportsOf = async (file) => {
    const entry = { entryPoints: [path.join(ROOT, file)], bundle: true, format: "esm", write: false, outdir: "x" };
    const { metafile } = await esbuild.build({ ...entry, metafile: true, logLevel: "silent" });
    return Object.values(metafile.outputs)[0].exports;
  };
  let text = `import type { ErrorCode } from "dcmnorm-viewer";\n`;
  text += `type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;\n`;
  text += `const codes: Same<ErrorCode, ${ERROR_CODES.map((c) => `"${c}"`).join(" | ")}> = true;\nvoid codes;\n`;
  // Every ID a config takes, as src/config/schema.js has it.
  const lists = {
    ToolId: schema.TOOL_IDS, CommandId: schema.COMMAND_IDS, PanelId: schema.PANEL_IDS, AllowId: schema.ALLOW,
    PatientField: schema.PATIENT_FIELDS, OverlayField: schema.OVERLAY_FIELDS, Corner: schema.CORNERS,
    DateFormat: schema.DATE_FORMATS, ThemeToken: schema.THEME_TOKENS, DragToolId: schema.MOUSE_TOOLS.right,
    MeasureToolId: schema.MEASURE_TOOLS.map((name) => `measure-${name}`),
  };
  for (const [i, [type, ids]] of Object.entries(lists).entries()) {
    text += `import type { ${type} } from "dcmnorm-viewer";\n`;
    text += `const id${i}: Same<${type}, ${ids.map((id) => `"${id}"`).join(" | ")}> = true;\nvoid id${i};\n`;
  }
  const { FEATURES } = await import("../src/features.js");
  text += `import type { Feature } from "dcmnorm-viewer";\n`;
  text += `const features: Same<Feature, ${FEATURES.map((f) => `"${f}"`).join(" | ")}> = true;\nvoid features;\n`;
  text += `import type { ViewerConfig } from "dcmnorm-viewer";\n`;
  text += `const keys: Same<keyof ViewerConfig, ${schema.CONFIG_KEYS.map((k) => `"${k}"`).join(" | ")}> = true;\nvoid keys;\n`;
  const entries = [["", "src/index.js"], ["/prepare", "src/prepare/index.js"], ["/hanging", "src/hanging/index.js"], ["/overlay-rules", "src/overlay-rules/index.js"], ["/testing", "src/testing/index.js"], ["/labeling", "src/labeling/index.js"], ["/model", "src/model/index.js"], ["/sources", "src/sources/index.js"]];
  for (const [i, [name, module]] of entries.entries()) {
    const names = await exportsOf(module);
    assert.ok(names.length > 2, module);
    text += `import * as m${i} from "dcmnorm-viewer${name}";\n`;
    text += `const n${i}: Same<keyof typeof m${i}, ${names.map((n) => `"${n}"`).join(" | ")}> = true;\nvoid n${i};\n`;
  }
  fs.writeFileSync(path.join(host, "names.ts"), text);
  fs.writeFileSync(path.join(host, "package.json"), '{ "type": "module" }');
  const compilerOptions = {
    strict: true, noEmit: true, target: "es2022", module: "nodenext", moduleResolution: "nodenext",
    lib: ["es2022", "dom", "dom.iterable", "dom.asynciterable"], types: [], noUnusedLocals: true,
  };
  const config = { compilerOptions, files: ["host.ts", "names.ts"] };
  fs.writeFileSync(path.join(host, "tsconfig.json"), JSON.stringify(config));
  const tsc = path.join(path.dirname(require.resolve("typescript/package.json")), "bin/tsc");
  try {
    execFileSync(process.execPath, [tsc, "-p", host], { encoding: "utf8", stdio: "pipe" });
  } catch (error) {
    assert.fail(`tsc: ${error.stdout}${error.stderr}`);
  }
});

test("the classic build: plain scripts, with nothing of a module left in them", async () => {
  await build();
  const scripts = list(OUT).filter((file) => /^classic\/[^/]+\.js$/.test(file));
  assert.deepEqual(scripts, ["classic/dcmnorm-viewer.js", "classic/dcmnorm-wasm.js", "classic/pdf.js"]);
  for (const file of scripts) assert.doesNotThrow(() => new vm.Script(read(file)), file);
  assert.doesNotMatch(read("classic/dcmnorm-viewer.js"), /import\.meta/);
  const css = read("classic/dcmnorm-viewer.css");
  assert.deepEqual([...css.matchAll(/url\((?!data:)[^)]*\)/g)].map((m) => m[0]), []);
});

// The viewer's package must not be able to hold up the other packages of a release, or the site.
test("the release workflow: only the viewer's own publishing waits for the viewer's package", () => {
  const workflow = (name) => fs.readFileSync(path.join(ROOT, "../.github/workflows", name), "utf8");
  const text = workflow("release.yml");
  const jobs = {};
  for (const part of text.slice(text.indexOf("\njobs:\n")).split(/\n(?=  [a-z][\w-]*:\n)/).slice(1)) {
    const [, name] = /^ {2}([\w-]+):/.exec(part);
    const needs = (/^ {4}needs: \[(.*)\]$/m.exec(part) || ["", ""])[1].split(", ").filter(Boolean);
    jobs[name] = { needs, text: part };
  }
  const all = (name) => jobs[name].needs.flatMap((need) => [need, ...all(need)]);
  const viewer = ["build-viewer", "npm-viewer"];
  for (const need of ["npm", "build-viewer"]) assert.ok(all("npm-viewer").includes(need), need);
  for (const [name, job] of Object.entries(jobs)) {
    if (viewer.includes(name)) continue;
    assert.deepEqual(all(name).filter((need) => viewer.includes(need)), [], `${name} waits for the viewer's package`);
    assert.doesNotMatch(job.text, /build:package|package-build|build:licenses|viewer-pkg/, name);
  }
  const when = /^ {4}if: (.*)$/m.exec(jobs["npm-viewer"].text)[1];
  for (const what of ["refs/tags/", "vars.NPM_PUBLISH == 'true'", "vars.VIEWER_PUBLISH == 'true'"])
    assert.ok(when.includes(what), what);
  // A crate without its licence is found by the pull request that brings it, not at the tag.
  assert.match(workflow("lint.yml"), /npm run build:licenses -- --check/);
});

// Builds the npm package: node scripts/build-package.mjs [--out dist/package]   (npm run build:package)
//
//   dist/package/{index,prepare,hanging,reading,testing,labeling,model,sources,surface}.js   the entry points (ENTRIES), one line each, with their
//                                             types beside them
//   dist/package/{src,app}/                   the files they load, as they are in the repository and where they are to
//                                             each other: every address is relative to the module it's in. Of a
//                                             vendored package only what is loaded, and its licence texts
//   dist/package/classic/                     the viewer without ES modules or fetch, for a page opened from disk: one
//                                             script and one stylesheet to start from, two scripts that it loads itself
//                                             and the catalog of each language (messages/), loaded only for that one
//   dist/package/{package.json,README.md,LICENSE,NOTICE,licenses/}
//
// The same sources give the same files, byte for byte (the same Node version too, for classic/dcmnorm-wasm.js and pdf.js: zlib).
// `npm publish` is the release workflow's, in that folder.
import { copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateRawSync } from "node:zlib";
import { build } from "esbuild";
import { cssRefs, jsRefs, resolveRef } from "./closure.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// The package's entry points, in the order of `exports`. A new one is a line here, and its types in types/<name>.d.ts.
const ENTRIES = [
  { name: "index", module: "src/index.js" },
  { name: "prepare", module: "src/prepare/index.js" },
  { name: "hanging", module: "src/hanging/index.js", data: ["src/hanging/vectors.json"] },
  { name: "overlay-rules", module: "src/overlay-rules/index.js" },
  { name: "reading", module: "src/reading/index.js" },
  { name: "testing", module: "src/testing/index.js" },
  { name: "labeling", module: "src/labeling/index.js" },
  { name: "model", module: "src/model/index.js" },
  { name: "sources", module: "src/sources/index.js" },
  { name: "surface", module: "src/surface/index.js", data: ["src/surface/index.html"] },
];

// What can't be read from the code. Of pdf.js: the folders it loads by name (its QuickJS is for a PDF's scripts, which
// the viewer doesn't run, and the *_nowasm_fallback.js are for browsers the viewer doesn't run in).
const WASM = "app/vendor/dcmnorm-wasm";
const PDFJS =
  /^(pdf(\.worker)?\.min\.js|standard_fonts\/.*\.(pfb|ttf)|iccs\/.*\.icc|wasm\/(jbig2|openjpeg|qcms_bg)\.wasm)$/;
// Those of them that it asks a page opened from disk for: every other standard font is the computer's own there as
// on a web server, and it reads ICC profiles only with a request of its own.
const PDFJS_PACKED = [
  "standard_fonts/FoxitDingbats.pfb",
  "standard_fonts/FoxitSymbol.pfb",
  "wasm/jbig2.wasm",
  "wasm/openjpeg.wasm",
];
// Their code is in files made from them (src/shell/jquery.js, src/shell/viewer.css): only their licences are added.
const MADE_FROM = ["app/vendor/jquery-2.1.3", "app/vendor/bootstrap-3.3.6", "app/vendor/fontawesome-free-5.0.6"];
const MADE = new Set(["src/shell/jquery.js"]);
const LICENCE = /(^|\/)(MIT-)?(LICEN[CS]E|NOTICE)[^/]*$/i;

// The folder of the pdf.js that `text` (pdf-document.js) loads.
const pdfjsDir = (text) => {
  const version = /var PDFJS_VERSION = "([^"]+)"/.exec(text);
  return version && `app/vendor/pdfjs-${version[1]}`;
};
const vendorOf = (file) => (/^app\/vendor\/[^/]+/.exec(file) || [])[0];

function filesIn(root, dir) {
  return readdirSync(join(root, dir), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(root, join(entry.parentPath, entry.name)).split(sep).join("/"))
    .sort();
}

/** An @font-face names its files in every format there ever was: WOFF2 is what every browser with WebGL 2 takes. */
function woff2Only(css) {
  return css.replace(/@font-face\s*\{[^}]*\}/g, (rule) => {
    const woff2 = /url\([^)]*\.woff2\)\s*format\([^)]*\)/.exec(rule);
    if (!woff2) throw new Error(`build-package: a font without WOFF2: ${rule.slice(0, 120)}`);
    return rule.replace(/\s*src:[^;}]*;?/g, "").replace(/\s*\}$/, `; src: ${woff2[0]}; }`).replace(/;\s*;/g, ";");
  });
}

// The file as it goes into the package.
const textOf = (root, file) => {
  const text = readFileSync(join(root, file), "utf8");
  return file.endsWith(".css") ? woff2Only(text) : text;
};

/** Every file the modules load, found by reading them (closure.mjs), and the licences of the vendored ones. */
function closureOf(root, modules) {
  const files = new Set();
  const queue = [...modules];
  const vendors = new Set([...MADE_FROM]);
  while (queue.length) {
    const file = queue.shift();
    if (files.has(file)) continue;
    files.add(file);
    const vendor = vendorOf(file);
    if (vendor) vendors.add(vendor);
    if (MADE.has(file) || (vendor && vendor !== WASM) || !/\.(js|css)$/.test(file)) continue;
    const text = textOf(root, file);
    const dir = pdfjsDir(text);
    if (dir) {
      queue.push(...filesIn(root, dir).filter((name) => PDFJS.test(name.slice(dir.length + 1))));
    }
    const { strict, loose } = file.endsWith(".css") ? { strict: cssRefs(text), loose: [] } : jsRefs(text);
    // A name in a string, which may be something else's. Types (dcmnorm_wasm.d.ts) are not loaded.
    const there = new Set(loose.map((ref) => resolveRef(file, ref)).filter((name) => name && isFile(root, name)));
    const named = strict.map((ref) => resolveRef(file, ref)).filter(Boolean);
    queue.push(...[...named, ...there].filter((name) => !name.endsWith(".d.ts")));
  }
  for (const vendor of vendors) for (const file of filesIn(root, vendor)) if (LICENCE.test(file)) files.add(file);
  return [...files].sort();
}

const isFile = (root, file) => {
  try {
    readFileSync(join(root, file));
    return true;
  } catch {
    return false;
  }
};

function manifestOf(root) {
  const { name, version, description, license, author, homepage, repository, bugs, keywords } = JSON.parse(
    readFileSync(join(root, "package.json"), "utf8"),
  );
  const exports = {};
  for (const entry of ENTRIES) {
    const path = entry.name === "index" ? "." : `./${entry.name}`;
    exports[path] = { types: `./${entry.name}.d.ts`, default: `./${entry.name}.js` };
    for (const file of entry.data || []) exports[`${path}/${basename(file)}`] = `./${file}`;
  }
  exports["./package.json"] = "./package.json";
  return {
    name, version, description, license, author, homepage, repository, bugs, keywords,
    type: "module", main: "./index.js", types: "./index.d.ts", exports, publishConfig: { access: "public" },
  };
}

// ---- the build without ES modules -----------------------------------------------------------------------------------

// What a page opened from disk can't do, and what it does instead (src/classic/): [file, the expression, its
// replacement, the function of src/classic/wasm.js that it calls]. Each has to be there exactly once.
const CLASSIC_EDITS = [
  ["src/index.js", `new URL("./shell/viewer.css", import.meta.url).href`, `dvClassic.addressOf("styles", "dcmnorm-viewer.css")`],
  ["src/shell/markup.js", `new URL("../../app/img/dcmnorm-icon.png", import.meta.url).href`, "dvClassic.logo"],
  [
    "src/viewer/branding.js",
    `script && script.src ? new URL("../../app/img/dcmnorm-icon.png", script.src).href : "img/dcmnorm-icon.png"`,
    "dvClassic.logo",
  ],
  // version.json beside the script; from disk there is none to ask.
  ["src/updates.js", "const HERE = import.meta.url;", `const HERE = dvClassic.addressOf("version", "src/updates.js");`],
  // Its workers are classic ones.
  ["src/start.js", `else if (!moduleWorkers(win)) missing.push("module workers");`, ""],
  ["src/core/decode/wasm-module.js", "import(DCMNORM_WASM_MODULE)", "importWasm()", "importWasm"],
  ["src/core/decode/wasm-module.js", "new URL(url || DCMNORM_WASM_MODULE, import.meta.url).href", `"dcmnorm-wasm"`],
  [
    "src/core/decode/wasm-module.js",
    `fetchModule(new URL("dcmnorm_wasm_bg.wasm", url).href, file)`,
    "compiledWasm()",
    "compiledWasm",
  ],
  [
    "src/core/decode/decode-worker.js",
    "import(new URL(msg.wasmModuleUrl || DCMNORM_WASM_MODULE, import.meta.url).href)",
    "importWasm()",
    "importWasm",
  ],
  [
    "src/core/movie/movie-worker.js",
    "import(new URL(DCMNORM_WASM_MODULE, import.meta.url).href)",
    "importWasm()",
    "importWasm",
  ],
  [
    "src/core/decode/module-worker.js",
    `new Worker(freeAddress(new URL("./worker-start.js", import.meta.url)), { type: "module", name })`,
    `startWorker(name || "decode-worker")`,
    "startWorker",
  ],
  [
    "src/core/movie/movie-encoder.js",
    `new Worker(new URL("./movie-worker.js", import.meta.url), { type: "module" })`,
    `startWorker("movie-worker")`,
    "startWorker",
  ],
  [`${WASM}/dcmnorm_wasm.js`, "new URL('dcmnorm_wasm_bg.wasm', import.meta.url)", "null"],
  // The catalogs of the languages are in classic/messages/, or where the script's data-messages says.
  ["src/shell/language.js", "new URL(file, import.meta.url).href", "dvClassic.messagesOf(file)"],
];
const WORKERS = {
  "decode-worker": "src/core/decode/decode-worker.js",
  "movie-worker": "src/core/movie/movie-worker.js",
  "registration-worker": "src/core/decode/registration-worker.js",
};
const LOADER = "src/shell/load.js";

async function buildClassic(root, version) {
  const edited = new Set();
  const edit = (file) => {
    let text = readFileSync(join(root, file), "utf8");
    for (const [of, from, to, uses] of CLASSIC_EDITS) {
      if (of !== file) continue;
      if (text.split(from).length !== 2) throw new Error(`build-package: ${file} has no single "${from}"`);
      text = text.replace(from, () => to);
      const classic = posix.relative(posix.dirname(file), "src/classic");
      if (uses) text = `import { ${uses} } from "${classic}/wasm.js";\n${text}`;
      edited.add(of);
    }
    return text;
  };

  // The loader: the same modules, then the scripts it lists, in its order, from the function around the bundle.
  const loader = readFileSync(join(root, LOADER), "utf8");
  const imports = (loader.match(/^import .*$/gm) || []).join("\n");
  const list = /^const SCRIPTS = (\[[\s\S]*?\]);/m.exec(loader);
  if (!list) throw new Error(`build-package: ${LOADER} has no SCRIPTS`);
  const scripts = JSON.parse(list[1].replace(/,\s*\]$/, "]")).map((ref) => resolveRef(LOADER, ref));

  const plugin = {
    name: "classic",
    setup: ({ onLoad }) =>
      onLoad({ filter: /\.js$/ }, ({ path }) => {
        const file = relative(root, path).split(sep).join("/");
        if (file === LOADER) return { contents: `${imports}\nexport { loadScripts } from "../classic/load.js";\n` };
        return { contents: edit(file) };
      }),
  };
  // -> the module `entry` and all it imports, as one classic script.
  const bundle = async (entry, options = {}) => {
    const { outputFiles, warnings } = await build({
      entryPoints: [join(root, entry)], absWorkingDir: root, bundle: true, write: false, format: "iife",
      target: "es2022", charset: "utf8", legalComments: "inline", logLevel: "silent", plugins: [plugin], ...options,
    });
    if (warnings.length && !options.logOverride) throw new Error(`build-package: ${entry}: ${warnings[0].text}`);
    return outputFiles[0].text;
  };

  const page = await bundle("src/classic/index.js");
  const workers = {};
  for (const [name, file] of Object.entries(WORKERS)) workers[name] = await bundle(file);
  const run = scripts.map((file) => `// ${file}\n(function () {\n${edit(file)}\n}).call(globalThis);\n`).join("");
  for (const [file] of CLASSIC_EDITS) if (!edited.has(file)) throw new Error(`build-package: ${file} is not loaded`);

  const dataUrl = (type, file) => `data:${type};base64,${readFileSync(join(root, file)).toString("base64")}`;
  const licence = `/*! dcmnorm-viewer ${version}, Apache-2.0. Its other parts: NOTICE and licenses/, beside it. */\n`;
  const logo = dataUrl("image/png", "app/img/dcmnorm-icon.png");
  const main = `${licence}(function () {
const dvScript = document.currentScript;
const dvClassic = {
  // A file of the viewer's: the one that the page names in the script's data-<part>, else \`name\`; from where the script is.
  addressOf: (part, name) => new URL(dvScript.dataset[part] || name, dvScript.src || document.baseURI).href,
  // A language's catalog, "../messages/<tag>.js" from src/shell/language.js: in the folder data-messages names, else in
  // messages/ beside the script.
  messagesOf: (file) => {
    const name = file.split("/").pop();
    const folder = dvScript.dataset.messages;
    return new URL((folder ? folder.replace(/\\/?$/, "/") : "messages/") + name, dvScript.src || document.baseURI).href;
  },
  urls: {},
  logo: ${JSON.stringify(logo)},
  workers: ${JSON.stringify(workers)},
  scripts: function () {
${run}  },
};
${page}})();
`;

  const pdfjs = pdfjsDir(readFileSync(join(root, "src/viewer/pdf-document.js"), "utf8"));
  // pdf.js's own import.meta is in what it does for Node.
  const quiet = { logOverride: { "empty-import-meta": "silent" } };
  const library = await bundle(`${pdfjs}/pdf.min.js`, { globalName: "pdfjs", ...quiet });
  const worker = await bundle(`${pdfjs}/pdf.worker.min.js`, quiet);
  const packed = (file) => deflateRawSync(readFileSync(join(root, file)), { level: 9 }).toString("base64");
  const pdfFiles = Object.fromEntries(PDFJS_PACKED.map((file) => [basename(file), packed(`${pdfjs}/${file}`)]));
  const pdf = `${licence}globalThis.DV.classicParts.pdf = {
library: function () {
${library}return pdfjs;
},
worker: ${JSON.stringify(worker)},
files: ${JSON.stringify(pdfFiles)},
};
`;

  const css = woff2Only(readFileSync(join(root, "src/shell/viewer.css"), "utf8")).replace(
    /url\(([^)]+\.woff2)\)/g,
    (all, ref) => `url(${dataUrl("font/woff2", resolveRef("src/shell/viewer.css", ref))})`,
  );
  const wasm = packed(`${WASM}/dcmnorm_wasm_bg.wasm`);
  const catalogs = Object.fromEntries(
    readdirSync(join(root, "src/messages"))
      .filter((name) => name.endsWith(".js"))
      .map((name) => [`messages/${name}`, readFileSync(join(root, "src/messages", name), "utf8")]),
  );
  return {
    ...catalogs,
    "dcmnorm-viewer.js": main,
    "dcmnorm-viewer.css": css,
    "dcmnorm-wasm.js": `${licence}globalThis.DV.classicParts["dcmnorm-wasm"] = "${wasm}";\n`,
    "pdf.js": pdf,
  };
}

// ---------------------------------------------------------------------------------------------------------------------

/** Builds the package of the viewer folder `root` in `out`, which is emptied first. -> its files, sorted. */
export async function buildPackage({ root = ROOT, out = join(root, "dist", "package") } = {}) {
  const manifest = manifestOf(root);
  const classic = await buildClassic(root, manifest.version);
  rmSync(out, { recursive: true, force: true });
  const write = (file, content) => {
    mkdirSync(dirname(join(out, file)), { recursive: true });
    writeFileSync(join(out, file), content);
  };
  const copy = (file, to = file) => {
    mkdirSync(dirname(join(out, to)), { recursive: true });
    copyFileSync(join(root, file), join(out, to));
  };

  const files = closureOf(root, ENTRIES.flatMap(({ module, data = [] }) => [module, ...data]));
  for (const file of files) {
    if (file.endsWith(".css")) write(file, textOf(root, file));
    else copy(file);
  }
  // The viewer's plain scripts: the hanging module loads two of them, in Node too.
  write("src/viewer/package.json", '{ "type": "commonjs" }\n');
  for (const { name, module } of ENTRIES) write(`${name}.js`, `export * from "./${module}";\n`);
  for (const file of filesIn(root, "types")) copy(file, file.slice("types/".length));
  write("package.json", JSON.stringify(manifest, null, 2) + "\n");
  copy("README.package.md", "README.md");
  const licences = [...files.filter((file) => LICENCE.test(file)), ...filesIn(root, "licenses"), "LICENSE", "NOTICE"];
  for (const file of licences) {
    copy(file);
    copy(file, `classic/${file}`);
  }
  for (const [file, text] of Object.entries(classic)) write(`classic/${file}`, text);
  // What a running viewer asks for (src/updates.js): the version, and the files to fetch past the browser's cache.
  const LOADED = /\.(js|css|wasm)$/;
  const versionOf = (names) => `${JSON.stringify({ version: manifest.version, files: names.filter((name) => LOADED.test(name)) })}\n`;
  write("version.json", versionOf([...ENTRIES.map(({ name }) => `${name}.js`), ...files]));
  write("classic/version.json", versionOf(Object.keys(classic)));
  return filesIn(out, ".");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const i = process.argv.indexOf("--out");
  const out = i > 0 && process.argv[i + 1] ? resolve(process.argv[i + 1]) : join(ROOT, "dist", "package");
  const files = await buildPackage({ out });
  console.log(`build-package: ${files.length} files -> ${out}`);
}

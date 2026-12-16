// Copies the built dcmnorm-wasm package (bindings/wasm/pkg/) into app/vendor/dcmnorm-wasm/
// and records the version reported by the built wasm itself (exported version()) in VERSION.
// Fails if pkg/ is missing or that version differs from the workspace version.
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const viewer = join(dirname(fileURLToPath(import.meta.url)), "..");
const repo = join(viewer, "..");
const pkg = join(repo, "bindings", "wasm", "pkg");
const dest = join(viewer, "app", "vendor", "dcmnorm-wasm");

const fail = (msg) => { console.error(`sync-wasm: ${msg}`); process.exit(1); };

if (!existsSync(pkg)) fail("bindings/wasm/pkg/ is missing; run bindings/wasm/build.sh first");

const toml = readFileSync(join(repo, "Cargo.toml"), "utf8");
const m = toml.match(/^\[workspace\.package\][\s\S]*?^version = "([^"]+)"/m);
if (!m) fail("workspace version not found in Cargo.toml");
const workspace = m[1];

// Read the version from the built artifact itself (its exported version()), not from a manifest,
// so a stale pkg/ built from an older checkout is rejected.
const files = ["dcmnorm_wasm.js", "dcmnorm_wasm_bg.wasm", "dcmnorm_wasm.d.ts"];
for (const f of files) if (!existsSync(join(pkg, f))) fail(`${f} missing from bindings/wasm/pkg/`);
const glue = await import(pathToFileURL(join(pkg, "dcmnorm_wasm.js")).href);
glue.initSync({ module: readFileSync(join(pkg, "dcmnorm_wasm_bg.wasm")) });
const version = glue.version();
if (version !== workspace) fail(`built wasm version ${version} != workspace version ${workspace}; rebuild with bindings/wasm/build.sh`);

rmSync(dest, { recursive: true, force: true });
mkdirSync(dest, { recursive: true });
for (const f of files) copyFileSync(join(pkg, f), join(dest, f));
for (const f of ["LICENSE", "NOTICE"]) copyFileSync(existsSync(join(pkg, f)) ? join(pkg, f) : join(repo, f), join(dest, f));
// The viewer package is commonjs; mark the vendored ES module glue as such for Node.
writeFileSync(join(dest, "package.json"), JSON.stringify({ type: "module" }) + "\n");
writeFileSync(join(dest, "VERSION"), version + "\n");
console.log(`sync-wasm: dcmnorm-wasm ${version} -> app/vendor/dcmnorm-wasm/`);

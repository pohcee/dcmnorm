// Copies the built dcmnorm-wasm package (bindings/wasm/pkg/) into app/vendor/dcmnorm-wasm/
// and records its version in VERSION. Fails if pkg/ is missing or its version differs from
// the workspace version.
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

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

// build.sh does not emit a package.json into pkg/; bindings/wasm/package.json describes it.
const manifest = [join(pkg, "package.json"), join(pkg, "..", "package.json")].find(existsSync);
if (!manifest) fail("no package.json found for the wasm package");
const version = JSON.parse(readFileSync(manifest, "utf8")).version;
if (version !== workspace) fail(`wasm package version ${version} != workspace version ${workspace}; rebuild it`);

const files = ["dcmnorm_wasm.js", "dcmnorm_wasm_bg.wasm", "dcmnorm_wasm.d.ts"];
for (const f of files) if (!existsSync(join(pkg, f))) fail(`${f} missing from bindings/wasm/pkg/`);

rmSync(dest, { recursive: true, force: true });
mkdirSync(dest, { recursive: true });
for (const f of files) copyFileSync(join(pkg, f), join(dest, f));
copyFileSync(existsSync(join(pkg, "LICENSE")) ? join(pkg, "LICENSE") : join(repo, "LICENSE"), join(dest, "LICENSE"));
writeFileSync(join(dest, "VERSION"), version + "\n");
console.log(`sync-wasm: dcmnorm-wasm ${version} -> app/vendor/dcmnorm-wasm/`);

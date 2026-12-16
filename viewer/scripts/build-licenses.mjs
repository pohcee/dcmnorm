// Writes licenses/dcmnorm-wasm.txt: the licence texts of the Rust crates compiled into dcmnorm-wasm (its decoders
// above all), as each crate ships them. The viewer's npm package carries it.
//
//   node scripts/build-licenses.mjs            write it (npm run build:licenses), after a change of Cargo.lock
//   node scripts/build-licenses.mjs --check    exit 1 when it is not what Cargo.lock gives
//
// It needs cargo and the crates' sources (cargo fetch). Crates that run only while compiling (proc macros) aren't in
// the module. Where a crate offers a choice, the text is the MIT licence's if it ships that, else BSD's, else all it
// has. Equal texts are written once, under all their crates.
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO = resolve(ROOT, "..");
export const OUT = "licenses/dcmnorm-wasm.txt";
const TARGET = "wasm32-unknown-unknown";
const RULE = "=".repeat(80);
// Terms that a crate has in a source file only: the comment that file begins with.
const IN_SOURCE = { "jpeg-encoder": "src/fdct.rs" };

const cargo = (...args) =>
  execFileSync("cargo", [...args, "--locked"], { cwd: REPO, encoding: "utf8", maxBuffer: 1 << 28 });

// The licence files of a crate's folder that have to go with its binary.
function licenceFiles(dir, licence) {
  const all = readdirSync(dir).filter((name) => /^(licen[cs]e|copying|unlicense|notice)/i.test(name)).sort();
  if (/ AND /.test(licence)) return all;
  const preferred = [/mit/i, /bsd/i].map((re) => all.filter((name) => re.test(name))).find((list) => list.length);
  // dcmnorm-video's and the like: LICENSE-<project>-MIT beside its own.
  return preferred || all.filter((name) => !/apache/i.test(name) || all.length === 1);
}

export function buildLicenses() {
  const { packages } = JSON.parse(cargo("metadata", "--format-version", "1", "--filter-platform", TARGET));
  const byId = new Map(packages.map((p) => [`${p.name} ${p.version}`, p]));
  const tree = cargo(
    "tree", "-p", "dcmnorm-wasm", "--target", TARGET, "-e", "normal,no-proc-macro", "--prefix", "none", "-f", "{p}",
  );
  const ids = new Set(tree.split("\n").filter(Boolean).map((line) => line.replace(/^(\S+) v(\S+).*/, "$1 $2")));
  const texts = new Map(); // text -> crates
  const bare = [];
  for (const id of [...ids].sort()) {
    const { manifest_path: manifest, license, authors } = byId.get(id);
    const dir = dirname(manifest);
    if (dir === REPO) continue; // LICENSE and NOTICE
    const own = dir.startsWith(REPO);
    const name = own ? id.split(" ")[0] : id; // a release doesn't change the file
    const files = licenceFiles(dir, license || "");
    const by = authors.length ? ` (${authors.join(", ")})` : "";
    if (!files.length && !own) bare.push(`${id}: ${license}${by}`);
    const source = IN_SOURCE[id.split(" ")[0]];
    for (const file of source ? [...files, source] : files) {
      const whole = readFileSync(join(dir, file), "utf8");
      const terms = file === source ? /\/\*([\s\S]*?)\*\//.exec(whole)[1].replace(/^ \* ?/gm, "") : whole;
      const text = terms.replace(/\r\n/g, "\n").replace(/[ \t]+$/gm, "").trim();
      texts.set(text, (texts.get(text) || new Set()).add(name));
    }
  }
  const head = `The crates compiled into dcmnorm-wasm (app/vendor/dcmnorm-wasm/dcmnorm_wasm_bg.wasm), with their licences.
dcmnorm's own code is under the Apache License 2.0 (LICENSE). This software is based in part on the work of the
Independent JPEG Group. Made by viewer/scripts/build-licenses.mjs.
`;
  const why = "These ship no licence text. Each is offered under the licence its manifest names:";
  const none = bare.length ? `\n${RULE}\n${why}\n\n${bare.map((b) => `  ${b}\n`).join("")}` : "";
  return head + [...texts].map(([text, of]) => `\n${RULE}\n${[...of].join("\n")}\n\n${text}\n`).join("") + none;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const text = buildLicenses();
  const out = join(ROOT, OUT);
  if (process.argv.includes("--check")) {
    if (readFileSync(out, "utf8") !== text) {
      console.error(`build-licenses: ${OUT} is not what Cargo.lock gives: run \`npm run build:licenses\``);
      process.exit(1);
    }
  } else {
    writeFileSync(out, text);
    console.log(`build-licenses: ${OUT}, ${text.length} bytes`);
  }
}

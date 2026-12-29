// The wasm findMatches against the Node binding's: the same matches, pruned the same way, for the
// same worklist Identifiers and options, and the same refusals. The Node addon is the one
// texture-parity.mjs uses (target/release, or DCMNORM_NODE_ADDON).
import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import init, { findMatches } from "../pkg/dcmnorm_wasm.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.join(__dirname, "..", "..", "..");
const wasmPath = path.join(__dirname, "..", "pkg", "dcmnorm_wasm_bg.wasm");

function loadNodeAddon() {
  const candidates = process.env.DCMNORM_NODE_ADDON
    ? [process.env.DCMNORM_NODE_ADDON]
    : ["libdcmnorm_node.so", "libdcmnorm_node.dylib", "dcmnorm_node.dll"].map((name) =>
        path.join(repoRoot, "target", "release", name),
      );
  const found = candidates.find((candidate) => fs.existsSync(candidate));
  if (!found) {
    throw new Error(`Node addon not found (tried ${candidates.join(", ")}); see texture-parity.mjs`);
  }
  const module = { exports: {} };
  process.dlopen(module, found);
  return module.exports;
}

function errorOf(fn) {
  try {
    fn();
  } catch (e) {
    return e;
  }
  return null;
}

const pn = (name) => ({ vr: "PN", Value: [{ Alphabetic: name }] });
const str = (vr, value) => ({ vr, Value: [value] });
const empty = (vr) => ({ vr });

function item(name, patientId, modality, station, date, description) {
  return {
    "00080005": str("CS", "ISO_IR 192"),
    "00080050": str("SH", `ACC-${patientId}`),
    "00100010": pn(name),
    "00100020": str("LO", patientId),
    "00321060": str("LO", description),
    "0020000D": str("UI", `1.2.826.0.1.3680043.10.9.${patientId.length}`),
    "00400100": {
      vr: "SQ",
      Value: [
        {
          "00080060": str("CS", modality),
          "00400001": str("AE", station),
          "00400002": str("DA", date),
          "00400003": str("TM", "093000"),
          "00400009": str("SH", "SPS-1"),
        },
      ],
    },
  };
}

function query({ name, modality, date, time, description } = {}) {
  const step = {
    "00080060": modality ? str("CS", modality) : empty("CS"),
    "00400002": date ? str("DA", date) : empty("DA"),
    "00400001": empty("AE"),
  };
  if (time) step["00400003"] = str("TM", time);
  return {
    "00100010": name ? pn(name) : empty("PN"),
    "00100020": empty("LO"),
    "00321060": description ? str("LO", description) : empty("LO"),
    "00400100": { vr: "SQ", Value: [step] },
  };
}

await init({ module_or_path: fs.readFileSync(wasmPath) });
const node = loadNodeAddon();

const items = [
  item("DOE^JANE", "P1", "CT", "CT1", "20261114", "CT HEAD"),
  item("ROE^RICHARD", "P22", "MR", "MR1", "20261114", "MR KNEE"),
  item("POE^ÉMILE", "P333", "CT", "CT2", "20261120", "ct chest"),
].map((entry) => JSON.stringify(entry));

const cases = [
  { what: "every item", identifier: query() },
  { what: "modality", identifier: query({ modality: "CT" }) },
  { what: "date range", identifier: query({ modality: "CT", date: "20261114-20261115" }) },
  { what: "open date range", identifier: query({ date: "20261115-" }) },
  { what: "date-time range", identifier: query({ date: "20261114", time: "0900-1000" }) },
  { what: "PN wildcard", identifier: query({ name: "*OE^J*" }) },
  { what: "PN case", identifier: query({ name: "doe^jane" }) },
  { what: "PN case, sensitive", identifier: query({ name: "doe^jane" }), options: { caseInsensitivePersonNames: false } },
  { what: "text case", identifier: query({ description: "CT CHEST" }) },
  { what: "text case, insensitive", identifier: query({ description: "CT CHEST" }), options: { caseInsensitiveText: true } },
  { what: "non-ASCII PN", identifier: query({ name: "POE^ÉMILE" }) },
  { what: "no match", identifier: query({ modality: "US" }) },
];

// Study date and time ranges are matched separately unless asked otherwise; the other options likewise.
const study = (date, time, modalities) => ({
  "00080020": str("DA", date),
  "00080030": time ? str("TM", time) : empty("TM"),
  "00080061": { vr: "CS", Value: modalities },
});
const studies = [study("20261202", "0900", ["CT", "PT"]), study("20261203", null, ["CT"])].map((s) => JSON.stringify(s));
const ranges = study("20261201-20261203", "1000-1800", ["CT", "PT"]);
const noTime = study("20261201-", '""', ["CT"]);
for (const [identifier, options, count] of [
  [ranges, undefined, 0],
  [ranges, { combinedDateTime: true }, 1],
  [ranges, { matchMissingValues: true }, 1],
  [study("20261201-", null, ["CT", "PT"]), undefined, 2],
  [study("20261201-", null, ["CT", "PT"]), { multipleValue: true }, 1],
  [noTime, { emptyValue: true }, 1],
]) {
  const json = JSON.stringify(identifier);
  const matches = findMatches(json, studies, options);
  assert.strictEqual(matches.length, count, `${json} with ${JSON.stringify(options)}`);
  assert.deepStrictEqual(matches, node.findMatches(json, studies, options));
}

for (const { what, identifier, options } of cases) {
  const json = JSON.stringify(identifier);
  const wasm = findMatches(json, items, options);
  const expected = node.findMatches(json, items, options);
  assert.deepStrictEqual(wasm, expected, `${what}: wasm and Node differ`);
}
assert.strictEqual(findMatches(JSON.stringify(query({ modality: "CT" })), items).length, 2);
assert.strictEqual(findMatches(JSON.stringify(query({ modality: "CT" })), items, null).length, 2, "null options");
assert.strictEqual(findMatches(JSON.stringify(query({ name: "doe^jane" })), items, { caseInsensitivePersonNames: false }).length, 0);
assert.deepStrictEqual(findMatches(JSON.stringify(query()), []), [], "no candidates");
const pruned = JSON.parse(findMatches(JSON.stringify(query({ name: "DOE^JANE" })), items)[0]);
assert.strictEqual(pruned["00080050"], undefined, "keys not asked for are pruned");

// The same refusals: an invalid key (named), a candidate that isn't DICOM JSON (its index).
const refusals = [
  { what: "invalid key", identifier: JSON.stringify(query({ date: "2026-11-14" })), candidates: items, pattern: /ScheduledProcedureStepStartDate/ },
  { what: "identifier not JSON", identifier: "{", candidates: items, pattern: /./ },
  { what: "candidate not JSON", identifier: JSON.stringify(query()), candidates: [items[0], "not json"], pattern: /./ },
];
for (const { what, identifier, candidates, pattern } of refusals) {
  const wasmError = errorOf(() => findMatches(identifier, candidates));
  const nodeError = errorOf(() => node.findMatches(identifier, candidates));
  assert.ok(wasmError, `${what}: wasm should throw`);
  assert.ok(nodeError, `${what}: Node should throw`);
  assert.ok(pattern.test(wasmError.message), `${what}: unexpected wasm error ${wasmError.message}`);
  assert.strictEqual(wasmError.message, nodeError.message, `${what}: wasm and Node messages differ`);
}

console.log("findMatches parity passed");

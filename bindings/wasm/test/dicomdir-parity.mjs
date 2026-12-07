// The wasm DICOMDIR API (buildDicomdir, assignFileIds) against the Node binding's: the same File
// IDs and the same DICOMDIR bytes for the same inputs, and the same refusals. The Node addon is
// the one texture-parity.mjs uses (target/release, or DCMNORM_NODE_ADDON).
import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import init, { assignFileIds, buildDicomdir, readJson, readTags } from "../pkg/dcmnorm_wasm.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.join(__dirname, "..", "..", "..");
const fixturesDir = path.join(repoRoot, "test", "files");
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

function throwsLike(fn, pattern, what) {
  let error;
  try {
    fn();
  } catch (e) {
    error = e;
  }
  assert.ok(error, `${what}: expected an error`);
  assert.ok(pattern.test(error.message), `${what}: unexpected error ${error.message}`);
}

await init({ module_or_path: fs.readFileSync(wasmPath) });
const node = loadNodeAddon();

const names = ["ct.dcm", "mr.dcm", "pdf.dcm", "dx.dcm", "us.dcm", "sc.dcm"];
const files = names.map((name) => {
  const file = path.join(fixturesDir, name);
  const bytes = new Uint8Array(fs.readFileSync(file));
  return { name, file, bytes, json: readJson(bytes) };
});

// File IDs: wasm from bytes, wasm from JSON, Node from paths
const wasmIds = assignFileIds(files.map((f) => ({ data: f.bytes })));
assert.deepStrictEqual(assignFileIds(files.map((f) => ({ json: f.json }))), wasmIds);
assert.deepStrictEqual(assignFileIds(files.map((f) => ({ json: JSON.parse(f.json) }))), wasmIds, "json as an object");
assert.deepStrictEqual(node.assignFileIds(files.map((f) => ({ path: f.file }))), wasmIds);
const uids = [
  { patientKey: "A", studyInstanceUid: "1.1", seriesInstanceUid: "1.1.1", sopInstanceUid: "1.1.1.1" },
  { patientKey: "B", studyInstanceUid: "2.1", seriesInstanceUid: "2.1.1", sopInstanceUid: "2.1.1.1" },
];
for (const options of [undefined, { patientFolders: "never" }, { root: ["MEDIA", "DICOM"], patientFolders: "always" }]) {
  assert.deepStrictEqual(assignFileIds(uids, options), node.assignFileIds(uids, options), JSON.stringify(options));
}
throwsLike(() => assignFileIds([uids[0], { ...uids[1], sopInstanceUid: "1.1.1.1" }]), /two files/, "duplicate SOP");
throwsLike(() => assignFileIds(uids, { patientFolders: "maybe" }), /patientFolders/, "bad patientFolders");
throwsLike(() => assignFileIds([{ data: new Uint8Array(10) }]), /./, "not DICOM");

// DICOMDIR bytes: wasm (bytes and JSON) == Node (paths and JSON)
const fixed = { fileSetId: "PARITY", sopInstanceUid: "2.25.99", creationDate: "20260102" };
const fromBytes = buildDicomdir(files.map((f, i) => ({ fileId: wasmIds[i], data: f.bytes })), fixed);
const fromJson = buildDicomdir(files.map((f, i) => ({ fileId: wasmIds[i], json: f.json })), fixed);
const nodePath = await node.buildDicomdir(files.map((f, i) => ({ fileId: wasmIds[i], path: f.file })), fixed);
const nodeJson = await node.buildDicomdir(files.map((f, i) => ({ fileId: wasmIds[i], json: f.json })), fixed);
assert.ok(fromBytes.data instanceof Uint8Array);
assert.ok(Buffer.from(fromBytes.data).equals(nodePath.data), "wasm data == Node path");
assert.ok(Buffer.from(fromJson.data).equals(nodeJson.data), "wasm json == Node json");
for (const key of ["records", "recordTypes", "synthesized", "warnings"]) {
  assert.deepStrictEqual(fromBytes[key], JSON.parse(JSON.stringify(nodePath[key])), key);
}
const tags = JSON.parse(readTags(fromBytes.data, ["FileSetID"]));
assert.strictEqual(tags["00020002"], "1.2.840.10008.1.3.10");
assert.strictEqual(tags["00041130"], "PARITY");

// defaults: a fresh 2.25 UID per call, today's date
const a = buildDicomdir([{ fileId: ["IM1"], data: files[0].bytes }]);
const b = buildDicomdir([{ fileId: ["IM1"], data: files[0].bytes }]);
const uidA = JSON.parse(readTags(a.data, ["SOPInstanceUID"]))["00020003"];
const uidB = JSON.parse(readTags(b.data, ["SOPInstanceUID"]))["00020003"];
assert.match(uidA, /^2\.25\.\d+$/);
assert.notStrictEqual(uidA, uidB);

// the same refusals
throwsLike(() => buildDicomdir([{ fileId: ["dicom", "im1.dcm"], data: files[0].bytes }], fixed), /File ID/, "bad File ID");
throwsLike(() => buildDicomdir([], fixed), /at least one/, "no entries");
throwsLike(() => buildDicomdir([{ fileId: ["IM1"] }], fixed), /exactly one of/, "no header");
throwsLike(() => buildDicomdir([{ fileId: ["IM1"], data: files[0].bytes }], { ...fixed, creationDate: "2026" }), /YYYYMMDD/, "bad date");
throwsLike(() => buildDicomdir([{ fileId: ["IM1"], data: files[0].bytes }], { fileSetId: "x y" }), /File-set ID/, "bad File-set ID");

console.log(`ok DICOMDIR parity: ${files.length} files, wasm == Node (File IDs, bytes, report, errors)`);

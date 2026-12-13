// describeWsiLayout (wasm, from headers) against test/wsi_layout/expected.json, and against the Node binding (from paths)
// when its addon is built. DCMNORM_UPDATE_WSI_LAYOUT_EXPECTED=1 rewrites the snapshot from the wasm result.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import init, * as wasm from "../pkg/dcmnorm_wasm.js";
import { loadNodeAddon } from "./node-addon.mjs";
const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..", "..");
await init({ module_or_path: readFileSync(join(here, "..", "pkg", "dcmnorm_wasm_bg.wasm")) });
const files = (names) => names.map((n) => join(root, "test/files", n));
export const CASES = [
  { name: "pyramid", files: ["wsi_synth/pyramid_l2_native.dcm", "wsi_synth/pyramid_l0_jpeg.dcm", "wsi_synth/pyramid_l1_jpeg.dcm"] },
  { name: "sparse", files: ["wsi_synth/sparse_native.dcm"] },
  { name: "mono-2-planes", files: ["wsi_synth/full_mono_2planes.dcm"] },
  { name: "wsi", files: ["wsi.dcm"] },
  { name: "wsi-ybr", files: ["wsi_ybr.dcm"] },
];
const header = (path) => { const bytes = readFileSync(path); const index = wasm.indexFrames(bytes); return bytes.subarray(0, index.pixelDataOffset); };
const actual = CASES.map((c) => ({ name: c.name, files: c.files, layout: wasm.describeWsiLayout(files(c.files).map(header)) }));
const expectedPath = join(root, "test/wsi_layout/expected.json");
if (process.env.DCMNORM_UPDATE_WSI_LAYOUT_EXPECTED === "1") {
  writeFileSync(expectedPath, JSON.stringify({ comment: "describeWsiLayout of each case; regenerate with DCMNORM_UPDATE_WSI_LAYOUT_EXPECTED=1 node bindings/wasm/test/wsi-layout-parity.mjs", cases: actual }, null, 2) + "\n");
}
const expected = JSON.parse(readFileSync(expectedPath, "utf8")).cases;
assert.deepEqual(JSON.parse(JSON.stringify(actual)), expected);
const pyramid = expected.find((c) => c.name === "pyramid").layout;
assert.deepEqual(pyramid.levels.map((l) => l.level.totalColumns), [1000, 500, 250]);
assert.equal(pyramid.levels[0].tiles.kind, "full");
assert.equal(expected.find((c) => c.name === "sparse").layout.levels[0].tiles.frames.length, 13);
const node = loadNodeAddon({ optional: true });
if (node && typeof node.describeWsiLayout === "function") {
  for (const c of CASES) assert.deepEqual(JSON.parse(JSON.stringify(await node.describeWsiLayout(files(c.files)))), expected.find((e) => e.name === c.name).layout, c.name);
} else console.log("wsi-layout-parity: no Node addon with describeWsiLayout; wasm checked only");
console.log("wsi-layout-parity: ok");

// describeWsiLayout (wasm, from headers) against test/wsi_layout/expected.json, and against the Node binding (from paths)
// when its addon is built. DCMNORM_UPDATE_WSI_LAYOUT_EXPECTED=1 rewrites the snapshot from the wasm result.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import init, * as wasm from "../pkg/dcmnorm_wasm.js";
import { loadNodeAddon } from "./node-addon.mjs";
import { CASES } from "./wsi-layout-cases.mjs";
const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..", "..");
await init({ module_or_path: readFileSync(join(here, "..", "pkg", "dcmnorm_wasm_bg.wasm")) });
const files = (names) => names.map((n) => join(root, "test/files", n));
// The bytes before Pixel Data, as the viewer passes them. The small layout_* fixtures carry a
// few bytes of pixel data that indexFrames rejects (DV_FRAMES_IMPOSSIBLE); they are passed whole.
const header = (path) => {
  const bytes = readFileSync(path);
  try { return bytes.subarray(0, wasm.indexFrames(bytes).pixelDataOffset); } catch (e) { if (e?.code === "DV_FRAMES_IMPOSSIBLE") return bytes; throw e; }
};
const actual = CASES.map((c) => ({ name: c.name, files: c.files, layout: wasm.describeWsiLayout(files(c.files).map(header)) }));
const expectedPath = join(root, "test/wsi_layout/expected.json");
if (process.env.DCMNORM_UPDATE_WSI_LAYOUT_EXPECTED === "1") {
  writeFileSync(expectedPath, JSON.stringify({ comment: "describeWsiLayout of each case (compare parsed JSON, not text; cases in bindings/wasm/test/wsi-layout-cases.mjs); regenerate with DCMNORM_UPDATE_WSI_LAYOUT_EXPECTED=1 node bindings/wasm/test/wsi-layout-parity.mjs", cases: actual }, null, 2) + "\n");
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

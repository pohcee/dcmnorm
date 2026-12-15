// describeWsiLayout (wasm, from headers) against test/wsi_layout/expected.json, and against the Node binding (from paths)
// when its addon is built. DCMNORM_UPDATE_WSI_LAYOUT_EXPECTED=1 rewrites the snapshot from the wasm result.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { basename, join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import init, * as wasm from "../pkg/dcmnorm_wasm.js";
import { loadNodeAddon } from "./node-addon.mjs";
import { CASES } from "./wsi-layout-cases.mjs";
const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..", "..");
await init({ module_or_path: readFileSync(join(here, "..", "pkg", "dcmnorm_wasm_bg.wasm")) });
const files = (names) => names.map((n) => join(root, "test/files", n));
// The bytes before Pixel Data, as the viewer passes them. The small layout_* fixtures carry a
// few bytes of pixel data that indexFrames rejects (DV_FRAMES_IMPOSSIBLE); they are passed whole,
// and only they may be: every fallback is checked against their names.
const wholeFiles = [];
const header = (path) => {
  const bytes = readFileSync(path);
  try { return bytes.subarray(0, wasm.indexFrames(bytes).pixelDataOffset); } catch (e) { if (e?.code === "DV_FRAMES_IMPOSSIBLE") { wholeFiles.push(path); return bytes; } throw e; }
};
// Plain objects and arrays all the way down (no Map, no class instance, no undefined value): a
// JSON round trip of the result is deep-equal to it, prototypes included.
const assertPlain = (value, name) => assert.deepEqual(value, JSON.parse(JSON.stringify(value)), `${name}: not plain JSON data`);
const actual = CASES.map((c) => {
  const layout = wasm.describeWsiLayout(files(c.files).map(header));
  assertPlain(layout, `wasm ${c.name}`);
  return { name: c.name, files: c.files, layout };
});
assert.ok(wholeFiles.length > 0, "the small layout_* fixtures are passed whole");
for (const path of wholeFiles) assert.match(basename(path), /^layout_.*_small\.dcm$/, "only the small layout_* fixtures are passed whole");
const expectedPath = join(root, "test/wsi_layout/expected.json");
if (process.env.DCMNORM_UPDATE_WSI_LAYOUT_EXPECTED === "1") {
  writeFileSync(expectedPath, JSON.stringify({ comment: "describeWsiLayout of each case (compare parsed JSON, not text; cases in bindings/wasm/test/wsi-layout-cases.mjs); regenerate with DCMNORM_UPDATE_WSI_LAYOUT_EXPECTED=1 node bindings/wasm/test/wsi-layout-parity.mjs", cases: actual }, null, 2) + "\n");
}
const expected = JSON.parse(readFileSync(expectedPath, "utf8")).cases;
assert.deepEqual(actual, expected);
const pyramid = expected.find((c) => c.name === "pyramid").layout;
assert.deepEqual(pyramid.levels.map((l) => l.level.totalColumns), [1000, 500, 250]);
assert.equal(pyramid.levels[0].tiles.kind, "full");
assert.equal(expected.find((c) => c.name === "sparse").layout.levels[0].tiles.frames.length, 13);
const node = loadNodeAddon({ optional: true });
if (node && typeof node.describeWsiLayout === "function") {
  for (const c of CASES) {
    const layout = await node.describeWsiLayout(files(c.files));
    assertPlain(layout, `node ${c.name}`);
    assert.deepEqual(layout, expected.find((e) => e.name === c.name).layout, c.name);
  }
} else console.log("wsi-layout-parity: no Node addon with describeWsiLayout; wasm checked only");
console.log("wsi-layout-parity: ok");

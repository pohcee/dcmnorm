// The overlay planes of an image, read apart from its picture. Run after build.sh:
//   node bindings/wasm/test/overlays.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import init, { indexFrames, readOverlays, renderFrame, singleFrameObject } from "../pkg/dcmnorm_wasm.js";

const here = dirname(fileURLToPath(import.meta.url));
await init({ module_or_path: readFileSync(join(here, "..", "pkg", "dcmnorm_wasm_bg.wasm")) });
const file = (name) => new Uint8Array(readFileSync(join(here, "..", "..", "..", "test", "files", name)));
const diagonal = [1, 2, 4, 8, 16, 32, 64, 128];

const bytes = file("overlay_multi.dcm");
const { pixelDataOffset } = indexFrames({ size: bytes.length, read: (at, length) => bytes.subarray(at, at + length) });
const [first, second, ...rest] = readOverlays(bytes.subarray(0, pixelDataOffset));
assert.equal(rest.length, 0);
assert.deepEqual({ ...first, frames: first.frames.map((bits) => [...bits]) }, {
  group: 0x6000, rows: 8, columns: 8, type: "G", label: "Diagonal", origin: [1, 1], isEmbedded: false, frames: [diagonal],
});
assert.equal(second.label, "Anti-diagonal");
assert.deepEqual([...second.frames[0]], [...diagonal].reverse());

const old = file("overlay_embedded.dcm");
const index = indexFrames({ size: old.length, read: (at, length) => old.subarray(at, at + length) });
const header = old.subarray(0, index.pixelDataOffset);
assert.deepEqual(readOverlays(header).map((plane) => [plane.isEmbedded, plane.frames]), [[true, [null]]]);
const single = singleFrameObject(header, 0, old.subarray(index.spans[0], index.spans[0] + index.spans[1]), index.pixel);
assert.deepEqual([...readOverlays(single, Uint32Array.of(0))[0].frames[0]], diagonal);
assert.deepEqual(readOverlays(file("ct.dcm")), []);

const png = (options) => [...renderFrame(bytes, { format: "png", ...options }).data].join();
assert.notEqual(png({}), png({ showOverlays: false }));
assert.notEqual(png({}), png({ overlayIndex: 1 }));
console.log("overlays: ok");

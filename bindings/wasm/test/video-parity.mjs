// Video parity: renderFrame of an MPEG-2 or H.264 DICOM file returns the same bytes from the wasm
// build and from the Node addon, for the first, middle and last frame of every clip in
// test/files/video/manifest.json. The damaged clips are included: a good frame gives identical
// bytes, and a damaged frame gives an error in both builds, with the same text.
//
// Needs the built wasm package (../pkg, ./build.sh) and a Node addon built with `video-codec`
// and `video-h264` and without the FFmpeg features, as the wasm-parity job does:
//   cargo build --release -p dcmnorm-node --no-default-features \
//     --features jpeg-ls-codec,jpeg-xl-codec,jpeg2000-openjpeg-encode,video-codec,video-h264
// The addon is DCMNORM_NODE_ADDON if set, else that build's output under target/release.
//
// What this proves: the built-in decoders give the same pixels on wasm32 and on the host. Which
// pixels are right is checked against FFmpeg by scripts/video-reference.py (the video-reference
// job) and in Rust by the crate's tests.

import assert from "node:assert";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadNodeAddon } from "./node-addon.mjs";
import init, { renderFrame as wasmRenderFrame } from "../pkg/dcmnorm_wasm.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.join(__dirname, "..", "..", "..");
const videoDir = path.join(repoRoot, "test", "files", "video");
const wasmPath = path.join(__dirname, "..", "pkg", "dcmnorm_wasm_bg.wasm");

const node = loadNodeAddon();
await init({ module_or_path: fs.readFileSync(wasmPath) });

const sha256 = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");

/** The frame's PNG bytes, or the error's text. */
async function render(build, file, bytes, frameIndex) {
  const options = { format: "png", frameIndex };
  try {
    const out = build === "wasm" ? wasmRenderFrame(bytes, options) : await node.renderFrame(file, options);
    return { ok: Buffer.from(out.data) };
  } catch (error) {
    return { error: String(error?.message ?? error) };
  }
}

const manifest = JSON.parse(fs.readFileSync(path.join(videoDir, "manifest.json"), "utf8"));
const clips = manifest.filter((clip) => ["mpeg2", "h264"].includes(clip.codec) && clip.dicom);
const count = (codec) => clips.filter((clip) => clip.codec === codec).length;
assert.ok(count("mpeg2") > 0 && count("h264") > 0, "no MPEG-2 or no H.264 clips in the manifest");

let good = 0;
let damaged = 0;
for (const clip of clips) {
  const file = path.join(videoDir, clip.dicom);
  const bytes = new Uint8Array(fs.readFileSync(file));
  const bad = new Set(clip.damaged_frames);
  const frames = [...new Set([0, Math.floor(clip.frames / 2), clip.frames - 1, ...bad])].sort((a, b) => a - b);
  for (const frame of frames) {
    const label = `${clip.dicom} frame ${frame}`;
    const wasm = await render("wasm", file, bytes, frame);
    const native = await render("node", file, bytes, frame);
    assert.deepStrictEqual(
      native.error === undefined ? { ok: sha256(native.ok) } : native,
      wasm.error === undefined ? { ok: sha256(wasm.ok) } : wasm,
      `${label}: wasm and Node differ`,
    );
    if (bad.has(frame)) {
      assert.ok(wasm.error, `${label}: a damaged frame must give an error`);
      damaged += 1;
    } else {
      // Not listed as damaged: it must decode, also in a clip that has damaged frames.
      assert.ok(!wasm.error, `${label}: ${wasm.error}`);
      assert.ok(wasm.ok.length > 8 && wasm.ok.subarray(1, 4).toString() === "PNG", `${label}: not a PNG`);
      good += 1;
    }
  }
}

console.log(
  `video parity: ${count("mpeg2")} MPEG-2 and ${count("h264")} H.264 clips, ${good} frames identical, ${damaged} damaged frames fail alike, wasm == Node`,
);

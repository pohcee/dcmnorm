// Synthetic huge whole slide image for the bench smoke (and for trying the viewer on a slide the size of a real one).
//   node bench/make_slide.mjs OUT_DIR [--size 100000] [--tile 256]
// Writes slide_l0.dcm (size x size, JPEG baseline, TILED_FULL, ceil(size/tile)^2 frames: 152,881 for 100000 and 256, with a
// Basic Offset Table and an Extended Offset Table) and slide_l1.dcm .. slide_l4.dcm (downsamples 4, 16, 64, 256). A frame is
// one of four real JPEG tiles (about 2 KB each), repeated, so the base level is about 350 MB, not the tens of GB of
// a slide of that size. Every UID is synthetic (under 2.25). The headers are written by the vendored wasm
// (datasetWrite); the pixel data is streamed with fs.createWriteStream, never held as one buffer.
//
// The files are large: write them outside the repository (run.mjs uses BENCH_OUT, else the OS temp directory) and
// delete them afterwards.
import { createWriteStream, mkdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { WASM_DIR } from "./lib.mjs";

const JPEG_BASELINE = "1.2.840.10008.1.2.4.50";
const WSI_SOP_CLASS = "1.2.840.10008.5.1.4.1.1.77.1.6";
const SC_SOP_CLASS = "1.2.840.10008.5.1.4.1.1.7";
const STUDY = "2.25.314159265358979323846264338327950288";
const SERIES = `${STUDY}.1`;
const LEVEL_FACTORS = [1, 4, 16, 64, 256];
const VARIANTS = 4;
const el = (tag, vr, value, type) => (type ? { tag, vr, value, type } : { tag, vr, value });

let wasmModule;
async function loadWasm() {
  if (wasmModule) return wasmModule;
  const wasm = await import(join(WASM_DIR, "dcmnorm_wasm.js"));
  wasm.initSync({ module: readFileSync(join(WASM_DIR, "dcmnorm_wasm_bg.wasm")) });
  return (wasmModule = wasm);
}

/** The JPEG baseline codestreams (`VARIANTS` of them) of a `tile` x `tile` RGB tile, made by the wasm's own transcoder. */
function jpegTiles(wasm, tile) {
  const palette = [[200, 60, 90], [60, 160, 90], [70, 90, 200], [220, 200, 80]];
  return palette.map((colour, variant) => {
    const rgb = new Uint8Array(tile * tile * 3);
    for (let y = 0; y < tile; y += 1) {
      for (let x = 0; x < tile; x += 1) {
        const at = (y * tile + x) * 3;
        // A flat colour split by one diagonal edge: a real codestream, about 2 KB (a slide's tiles are far larger).
        const shade = x + y > tile ? 24 : 0;
        for (let c = 0; c < 3; c += 1) rgb[at + c] = Math.min(255, colour[c] + shade);
      }
    }
    const doc = {
      transferSyntaxUid: "1.2.840.10008.1.2.1", pixelDataElementOffset: null, fileMeta: [],
      dataset: [
        el(0x00080016, "UI", SC_SOP_CLASS), el(0x00080018, "UI", `${STUDY}.9.${variant}`),
        el(0x00280002, "US", 3), el(0x00280004, "CS", "RGB"), el(0x00280006, "US", 0),
        el(0x00280010, "US", tile), el(0x00280011, "US", tile),
        el(0x00280100, "US", 8), el(0x00280101, "US", 8), el(0x00280102, "US", 7), el(0x00280103, "US", 0),
        el(0x7fe00010, "OB", rgb),
      ],
    };
    const out = wasm.transcode(wasm.datasetWrite(doc, {}), JPEG_BASELINE);
    const index = wasm.indexFrames(out);
    if (!index.spans || index.spans.length !== 2) throw new Error("the transcoded tile has no single frame");
    // A span is the frame's item, header included; the codestream is what follows the 8-byte item header.
    return out.slice(index.spans[0] + 8, index.spans[0] + index.spans[1]);
  });
}

const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return b; };
// An OV value (the Extended Offset Table) is given as its little-endian bytes.
const u64s = (values) => { const b = Buffer.alloc(values.length * 8); values.forEach((v, i) => b.writeBigUInt64LE(BigInt(v), i * 8)); return new Uint8Array(b.buffer, b.byteOffset, b.length); };
const item = (tag, length) => Buffer.concat([Buffer.from([0xfe, 0xff, tag & 255, tag >> 8]), u32(length)]);

/** One level's file: header from datasetWrite, then Pixel Data streamed to `file`. -> bytes written. */
async function writeLevel(wasm, file, { n, columns, rows, tile, spacingMm, base }, tiles) {
  const across = Math.ceil(columns / tile);
  const down = Math.ceil(rows / tile);
  const frames = across * down;
  const items = tiles.map((jpeg) => {
    const padded = jpeg.length % 2 ? Buffer.concat([Buffer.from(jpeg), Buffer.from([0])]) : Buffer.from(jpeg);
    return { bytes: Buffer.concat([item(0xe000, padded.length), padded]) };
  });
  const variantOf = (f) => ((f % across) + Math.floor(f / across)) % VARIANTS;
  // The offsets run from the first frame's item header, as the Basic and Extended Offset Tables define them.
  const offsets = new Array(frames);
  const lengths = new Array(frames);
  let at = 0;
  for (let f = 0; f < frames; f += 1) {
    const it = items[variantOf(f)].bytes;
    offsets[f] = at;
    lengths[f] = it.length - 8;
    at += it.length;
  }
  const framesBytes = at;
  if (framesBytes >= 2 ** 32) throw new Error("the level is too large for a Basic Offset Table");
  const sop = `${SERIES}.${n}`;
  const doc = {
    transferSyntaxUid: JPEG_BASELINE, pixelDataElementOffset: null, fileMeta: [],
    dataset: [
      el(0x00080008, "CS", base ? ["ORIGINAL", "PRIMARY", "VOLUME", "NONE"] : ["DERIVED", "PRIMARY", "VOLUME", "RESAMPLED"]),
      el(0x00080016, "UI", WSI_SOP_CLASS), el(0x00080018, "UI", sop), el(0x00080020, "DA", "20261201"),
      el(0x00080060, "CS", "SM"), el(0x00081030, "LO", "SLIDE SYNTHETIC"),
      el(0x00100010, "PN", "SYNTHETIC^BENCH"), el(0x00100020, "LO", "SYN-BENCH"),
      el(0x0020000d, "UI", STUDY), el(0x0020000e, "UI", SERIES), el(0x00200011, "IS", "1"), el(0x00200013, "IS", String(n)),
      el(0x00209311, "CS", "TILED_FULL"),
      el(0x00280002, "US", 3), el(0x00280004, "CS", "YBR_FULL_422"), el(0x00280006, "US", 0),
      el(0x00280008, "IS", String(frames)), el(0x00280010, "US", tile), el(0x00280011, "US", tile),
      el(0x00280100, "US", 8), el(0x00280101, "US", 8), el(0x00280102, "US", 7), el(0x00280103, "US", 0),
      el(0x00480006, "UL", columns), el(0x00480007, "UL", rows),
      el(0x00480105, "SQ", [[el(0x00480106, "SH", "1")]]),
      el(0x00480302, "UL", 1), el(0x00480303, "UL", 1),
      el(0x52009229, "SQ", [[el(0x00289110, "SQ", [[el(0x00280030, "DS", spacingMm)]])]]),
      el(0x7fe00001, "OV", u64s(offsets)), el(0x7fe00002, "OV", u64s(lengths)),
    ].sort((a, b) => a.tag - b.tag),
  };
  const header = Buffer.from(wasm.datasetWrite(doc, {}));
  const out = createWriteStream(file);
  const write = async (buf) => { if (!out.write(buf)) await once(out, "drain"); };
  let written = 0;
  const put = async (buf) => { written += buf.length; await write(buf); };
  await put(header);
  await put(Buffer.from([0xe0, 0x7f, 0x10, 0x00, 0x4f, 0x42, 0, 0, 0xff, 0xff, 0xff, 0xff]));
  await put(Buffer.concat([item(0xe000, frames * 4), ...offsets.map(u32)]));
  const BATCH = 4096;
  for (let from = 0; from < frames; from += BATCH) {
    const parts = [];
    for (let f = from; f < Math.min(frames, from + BATCH); f += 1) parts.push(items[variantOf(f)].bytes);
    await put(Buffer.concat(parts));
  }
  await put(item(0xe0dd, 0));
  out.end();
  await once(out, "close");
  return written;
}

/**
 * Writes the slide's five levels into `outDir` (made if needed). -> [{ file, columns, rows, frames, bytes }], base level first.
 * `size`: the base level's width and height; `tile`: the tile side.
 */
export async function makeSlide(outDir, { size = 100000, tile = 256 } = {}) {
  const wasm = await loadWasm();
  mkdirSync(outDir, { recursive: true });
  const tiles = jpegTiles(wasm, tile);
  const result = [];
  for (const [level, factor] of LEVEL_FACTORS.entries()) {
    const side = Math.max(1, Math.round(size / factor));
    const file = join(outDir, `slide_l${level}.dcm`);
    // Pixel spacing grows with the downsample: 0.5 um at the base.
    const spacingMm = [0.0005 * (size / side), 0.0005 * (size / side)].map((v) => String(Number(v.toPrecision(10))));
    await writeLevel(wasm, file, { n: level + 1, columns: side, rows: side, tile, spacingMm, base: level === 0 }, tiles);
    result.push({ file, columns: side, rows: side, frames: Math.ceil(side / tile) ** 2, bytes: statSync(file).size });
  }
  return result;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const flag = (name, fallback) => { const i = args.indexOf(name); if (i < 0) return fallback; const [v] = args.splice(i, 2).slice(1); return Number(v); };
  const size = flag("--size", 100000);
  const tile = flag("--tile", 256);
  const [outDir] = args;
  if (!outDir || !(size > 0) || !(tile > 0)) { console.error("usage: make_slide.mjs OUT_DIR [--size 100000] [--tile 256]"); process.exit(2); }
  for (const r of await makeSlide(outDir, { size, tile })) console.log(`${r.file}: ${r.columns}x${r.rows}, ${r.frames} frames, ${(r.bytes / 1e6).toFixed(1)} MB`);
}

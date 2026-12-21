// A synthetic CT series for the MPR bench (bench/mpr.mjs): `slices` axial slices of `size` x `size`, 16-bit signed with a
// CT rescale, a phantom of ellipsoids whose cross-sections differ along every axis (so an axial, a coronal and a sagittal
// plane each show something of their own). Written uncompressed (`native/`) and as HTJ2K lossless (`htj2k/`), with
// `manifest.json` beside each: [{name, header}], the header as DICOM JSON without File Meta and Pixel Data (what a
// storage's headers() gives). Every UID is synthetic (under 2.25).
//   node bench/make_ct.mjs OUT_DIR [--slices 400] [--size 512]
// Reuses OUT_DIR/<syntax> while its manifest has as many entries as asked for.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { WASM_DIR } from "./lib.mjs";

const STUDY = "2.25.271828182845904523536028747135266249";
const SERIES = `${STUDY}.1`;
const CT_IMAGE = "1.2.840.10008.5.1.4.1.1.2";
export const SYNTAXES = { native: "1.2.840.10008.1.2.1", htj2k: "1.2.840.10008.1.2.4.201" };
const el = (tag, vr, value) => ({ tag, vr, value });

let wasmModule;
async function loadWasm() {
  if (wasmModule) return wasmModule;
  const wasm = await import(join(WASM_DIR, "dcmnorm_wasm.js"));
  wasm.initSync({ module: readFileSync(join(WASM_DIR, "dcmnorm_wasm_bg.wasm")) });
  return (wasmModule = wasm);
}

// Stored values (HU + 1024) of slice k: air, a body, two "organs" and a "spine" whose sizes change with depth.
function slicePixels(size, slices, k) {
  const out = new Int16Array(size * size);
  const z = (k / Math.max(1, slices - 1)) * 2 - 1; // -1 .. 1
  const body = 0.8 * Math.sqrt(Math.max(0, 1 - 0.6 * z * z));
  const organ = 0.25 * Math.sqrt(Math.max(0, 1 - (z - 0.2) * (z - 0.2) * 2));
  for (let y = 0; y < size; y += 1) {
    const v = (y / (size - 1)) * 2 - 1;
    for (let x = 0; x < size; x += 1) {
      const u = (x / (size - 1)) * 2 - 1;
      let hu = -1000;
      if ((u * u) / (body * body + 1e-9) + (v * v) / (0.7 * body * body + 1e-9) < 1) hu = 40 + ((x * 7 + y * 13 + k * 3) % 17);
      if (((u - 0.3) ** 2 + (v + 0.1) ** 2) < organ * organ) hu = 120;
      if (((u + 0.3) ** 2 + (v + 0.1) ** 2) < (organ * 0.7) ** 2) hu = -600;
      if (u * u + (v - 0.45) ** 2 < 0.01) hu = 700 + 100 * Math.sin(k / 6);
      out[y * size + x] = hu + 1024;
    }
  }
  return new Uint8Array(out.buffer);
}

function sliceDocument(size, slices, k) {
  const sop = `${SERIES}.${k + 1}`;
  return {
    transferSyntaxUid: SYNTAXES.native,
    pixelDataElementOffset: null,
    fileMeta: [],
    dataset: [
      el(0x00080016, "UI", CT_IMAGE), el(0x00080018, "UI", sop), el(0x00080020, "DA", "20261201"), el(0x00080030, "TM", "101500"),
      el(0x00080050, "SH", "SYNACC1"), el(0x00080060, "CS", "CT"), el(0x00081030, "LO", "CT CHEST SYNTHETIC"),
      el(0x0008103e, "LO", "AXIAL SYNTHETIC"), el(0x00100010, "PN", "SYNTHETIC^MPR"), el(0x00100020, "LO", "SYN-MPR"),
      el(0x00180050, "DS", "1"), el(0x0020000d, "UI", STUDY), el(0x0020000e, "UI", SERIES), el(0x00200011, "IS", "1"),
      el(0x00200013, "IS", String(k + 1)), el(0x00200032, "DS", ["-200", "-200", String(k)]),
      el(0x00200037, "DS", ["1", "0", "0", "0", "1", "0"]), el(0x00200052, "UI", `${STUDY}.9`),
      el(0x00280002, "US", 1), el(0x00280004, "CS", "MONOCHROME2"), el(0x00280010, "US", size), el(0x00280011, "US", size),
      el(0x00280030, "DS", [String(400 / size), String(400 / size)]), el(0x00280100, "US", 16), el(0x00280101, "US", 16),
      el(0x00280102, "US", 15), el(0x00280103, "US", 1), el(0x00281050, "DS", "40"), el(0x00281051, "DS", "400"),
      el(0x00281052, "DS", "-1024"), el(0x00281053, "DS", "1"),
      el(0x7fe00010, "OW", slicePixels(size, slices, k)),
    ].sort((a, b) => a.tag - b.tag),
  };
}

// The header a storage gives of a file: its DICOM JSON without File Meta and Pixel Data.
function headerOf(wasm, bytes) {
  const header = JSON.parse(wasm.readJson(bytes, { format: "standard", keyStyle: "hex" }));
  for (const [tag, element] of Object.entries(header)) {
    if (tag.startsWith("0002") || tag === "7FE00010") delete header[tag];
    else if (element.BulkDataURI) header[tag] = { vr: element.vr };
  }
  return header;
}

/** Writes (or reuses) the series as `syntax` under `out` -> {dir, manifest}. */
export async function makeCt(out, { syntax, slices = 400, size = 512 }) {
  const dir = join(out, syntax);
  const manifestPath = join(dir, "manifest.json");
  if (existsSync(manifestPath)) {
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    if (manifest.slices === slices && manifest.size === size && manifest.files.length === slices) return { dir, manifest };
  }
  mkdirSync(dir, { recursive: true });
  const wasm = await loadWasm();
  const files = [];
  for (let k = 0; k < slices; k += 1) {
    let bytes = wasm.datasetWrite(sliceDocument(size, slices, k), {});
    if (syntax !== "native") bytes = wasm.transcode(bytes, SYNTAXES[syntax]);
    const name = `CT${String(k + 1).padStart(4, "0")}.dcm`;
    writeFileSync(join(dir, name), bytes);
    files.push({ name, size: bytes.length, header: headerOf(wasm, bytes) });
  }
  const manifest = { syntax, transferSyntax: SYNTAXES[syntax], slices, size, study: STUDY, series: SERIES, files };
  writeFileSync(manifestPath, JSON.stringify(manifest));
  return { dir, manifest };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const option = (name, otherwise) => {
    const at = args.indexOf(name);
    return at < 0 ? otherwise : Number(args.splice(at, 2)[1]);
  };
  const slices = option("--slices", 400);
  const size = option("--size", 512);
  const out = args[0];
  if (!out) throw new Error("usage: node bench/make_ct.mjs OUT_DIR [--slices 400] [--size 512]");
  for (const syntax of Object.keys(SYNTAXES)) {
    const { dir, manifest } = await makeCt(resolve(out), { syntax, slices, size });
    console.log(`${dir}: ${manifest.files.length} files, ${manifest.files.reduce((n, f) => n + f.size, 0)} bytes`);
  }
}

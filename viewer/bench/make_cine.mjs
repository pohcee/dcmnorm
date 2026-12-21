// A synthetic colour cine like an ultrasound loop, for bench/cine.mjs: speckle, a moving bright arc and a colour box, 8-bit RGB
// written native and transcoded to JPEG baseline (1.2.840.10008.1.2.4.50) with dcmnorm-wasm, so its frames are as costly to
// decode as a real loop of that size.
//   node bench/make_cine.mjs <out.dcm> [--frames 150] [--rows 600] [--cols 800] [--fps 30] [--ts 1.2.840.10008.1.2.4.50]
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const option = (name, otherwise) => {
  const at = args.indexOf(name);
  return at < 0 ? otherwise : args.splice(at, 2)[1];
};
const frames = Number(option("--frames", 150));
const rows = Number(option("--rows", 600));
const cols = Number(option("--cols", 800));
const fps = Number(option("--fps", 30));
const ts = option("--ts", "1.2.840.10008.1.2.4.50");
const out = args[0];
if (!out) throw new Error("usage: node bench/make_cine.mjs <out.dcm> [--frames n] [--rows n] [--cols n] [--fps n] [--ts uid]");

const vendor = join(dirname(fileURLToPath(import.meta.url)), "..", "app", "vendor", "dcmnorm-wasm");
const wasm = await import(join(vendor, "dcmnorm_wasm.js"));
wasm.initSync({ module: readFileSync(join(vendor, "dcmnorm_wasm_bg.wasm")) });

const el = (tag, vr, value) => ({ tag, vr, value });
const study = "1.2.826.0.1.3680043.10.1512.90";
const series = `${study}.1`;
const sop = `${series}.1`;

let seed = 12345;
const random = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 4294967296);
const speckle = new Uint8Array(rows * cols);
for (let i = 0; i < speckle.length; i += 1) speckle[i] = Math.floor(random() * 90);

const px = new Uint8Array(frames * rows * cols * 3);
let at = 0;
for (let k = 0; k < frames; k += 1) {
  const phase = (2 * Math.PI * k) / frames;
  const arc = rows * (0.45 + 0.15 * Math.sin(phase));
  const boxX = Math.floor(cols * (0.55 + 0.2 * Math.cos(phase)));
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      const dx = c - cols / 2;
      const dy = r;
      const radius = Math.sqrt(dx * dx + dy * dy);
      const inFan = Math.abs(dx) < dy * 0.9;
      let grey = inFan ? speckle[(r * cols + c + k * 7) % speckle.length] + 20 : 0;
      if (inFan && Math.abs(radius - arc) < 6) grey = Math.min(255, grey + 140);
      let red = grey;
      let green = grey;
      let blue = grey;
      if (inFan && c >= boxX && c < boxX + cols / 10 && r > rows * 0.3 && r < rows * 0.42) {
        red = 200;
        blue = 40 + ((k * 5) % 160);
      }
      px[at++] = red;
      px[at++] = green;
      px[at++] = blue;
    }
  }
}

const dataset = [
  el(0x00080016, "UI", "1.2.840.10008.5.1.4.1.1.3.1"),
  el(0x00080018, "UI", sop),
  el(0x00080020, "DA", "20261201"),
  el(0x00080030, "TM", "101500"),
  el(0x00080060, "CS", "US"),
  el(0x00081030, "LO", "CINE SYNTHETIC"),
  el(0x00100010, "PN", "SYNTHETIC^CINE"),
  el(0x00100020, "LO", "SYN-CINE"),
  el(0x00181063, "DS", String(1000 / fps)),
  el(0x00182002, "SH", "FRAME TIME"),
  el(0x0020000d, "UI", study),
  el(0x0020000e, "UI", series),
  el(0x00200011, "IS", "1"),
  el(0x00200013, "IS", "1"),
  el(0x00280002, "US", 3),
  el(0x00280004, "CS", "RGB"),
  el(0x00280006, "US", 0),
  el(0x00280008, "IS", String(frames)),
  el(0x00280009, "AT", [0x00181063]),
  el(0x00280010, "US", rows),
  el(0x00280011, "US", cols),
  el(0x00280100, "US", 8),
  el(0x00280101, "US", 8),
  el(0x00280102, "US", 7),
  el(0x00280103, "US", 0),
  el(0x7fe00010, "OB", px),
].sort((a, b) => a.tag - b.tag);
const native = wasm.datasetWrite({ transferSyntaxUid: "1.2.840.10008.1.2.1", pixelDataElementOffset: null, fileMeta: [], dataset }, {});
const bytes = ts === "1.2.840.10008.1.2.1" ? native : wasm.transcode(native, ts);
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, bytes);
console.log(JSON.stringify({ out, frames, rows, cols, fps, ts, bytes: bytes.length }));

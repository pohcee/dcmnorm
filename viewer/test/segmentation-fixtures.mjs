// The images that the segmentations of test/files/seg were made from (make.py there gives them the UIDs and places below), with
// the segments in them: a pixel of the Liver is 200, of the Spleen 120, any other 20. So a test can tell from the picture
// alone where a mask has to be.
import { repoFile } from "./fixtures.mjs";

const ROOT = "1.2.826.0.1.3680043.10.1561";
export const SIZE = Object.freeze({ rows: 33, columns: 35, slices: 5 });
export const STUDIES = Object.freeze({ ct: `${ROOT}.1`, dx: `${ROOT}.30`, us: `${ROOT}.37`, color: `${ROOT}.60` });
const SERIES = { ct: `${ROOT}.2`, dx: `${ROOT}.31`, us: `${ROOT}.38`, color: `${ROOT}.61` };
export const SEGS = Object.freeze(["binary", "binary_deflated", "overlap", "fractional", "labelmap", "labelmap_rle", "labelmap16", "xray", "cine"]);

/** Which segment a pixel of slice `k` is of: 0, 1 (Liver) or 2 (Spleen), as make.py's `labels`. */
export function labelAt(k, x, y) {
  if (k >= 1 && k <= 2 && y >= 22 && y < 33 && x >= 3 && x < 33) return 2;
  if (k <= 1 && y >= 5 && y < 20 && x >= 7 && x < 18) return 1;
  if (k === 4 && y >= 6 && y < 9 && x === 34) return 1;
  return 0;
}
const GREY = [20, 200, 120];

const el = (tag, vr, value) => ({ tag, vr, value });

function image({ kind, sop, number, slices, frames = 0, pixels }) {
  const sopClass = { ct: "1.2.840.10008.5.1.4.1.1.2", dx: "1.2.840.10008.5.1.4.1.1.1.1", us: "1.2.840.10008.5.1.4.1.1.3.1", color: "1.2.840.10008.5.1.4.1.1.77.1.4" }[kind];
  const isColor = kind === "color";
  const { rows, columns } = SIZE;
  const grey = pixels || new Uint8Array(rows * columns * slices.length + ((rows * columns * slices.length) % 2));
  if (!pixels) slices.forEach((k, f) => {
    for (let y = 0; y < rows; y++) for (let x = 0; x < columns; x++) grey[(f * rows + y) * columns + x] = GREY[labelAt(k, x, y)];
  });
  const px = isColor ? new Uint8Array(rows * columns * 3 + 1).map((_, i) => (i % 3 === 2 ? 60 : grey[Math.floor(i / 3)])) : grey;
  return {
    transferSyntaxUid: "1.2.840.10008.1.2.1", pixelDataElementOffset: null, fileMeta: [],
    dataset: [
      el(0x00080016, "UI", sopClass), el(0x00080018, "UI", sop), el(0x00080020, "DA", "20261201"), el(0x00080030, "TM", "101500"),
      el(0x00080060, "CS", isColor ? "XC" : kind.toUpperCase()), el(0x00081030, "LO", "SEGMENTED SYNTHETIC"), el(0x0008103e, "LO", "Source images"),
      el(0x00100010, "PN", "SYNTHETIC^SEG"), el(0x00100020, "LO", "SYN-SEG"), el(0x00100040, "CS", "O"),
      el(0x0020000d, "UI", STUDIES[kind]), el(0x0020000e, "UI", SERIES[kind]), el(0x00200011, "IS", "1"), el(0x00200013, "IS", String(number)),
      ...(kind === "ct" ? [
        el(0x00180050, "DS", "2.5"), el(0x00200032, "DS", ["-10.5", "20.25", String(100 + (number - 1) * 2.5)]),
        el(0x00200037, "DS", ["1", "0", "0", "0", "1", "0"]), el(0x00200052, "UI", `${ROOT}.3`), el(0x00280030, "DS", ["0.8", "0.7"]),
      ] : []),
      el(0x00280002, "US", isColor ? 3 : 1), el(0x00280004, "CS", isColor ? "RGB" : "MONOCHROME2"), ...(isColor ? [el(0x00280006, "US", 0)] : []),
      ...(frames ? [el(0x00280008, "IS", String(frames))] : []),
      el(0x00280010, "US", rows), el(0x00280011, "US", columns), el(0x00280100, "US", 8), el(0x00280101, "US", 8), el(0x00280102, "US", 7),
      el(0x00280103, "US", 0), ...(isColor ? [] : [el(0x00281050, "DS", "110"), el(0x00281051, "DS", "220")]), el(0x7fe00010, "OW", px),
    ].sort((a, b) => a.tag - b.tag),
  };
}

/** kind "ct": the five slices; "dx": the X-ray (slice 1's segments); "us": the cine, a frame for each slice; "color": a photograph. -> [{name, bytes, sop}] */
export function sourceImages(wasm, kind) {
  const all = Array.from({ length: SIZE.slices }, (_, k) => k);
  const made = {
    ct: () => all.map((k) => ({ sop: `${ROOT}.${4 + k}`, number: k + 1, slices: [k] })),
    dx: () => [{ sop: `${ROOT}.33`, number: 1, slices: [1] }],
    color: () => [{ sop: `${ROOT}.63`, number: 1, slices: [1] }],
    us: () => [{ sop: `${ROOT}.40`, number: 1, slices: all, frames: all.length }],
  }[kind]();
  return made.map((given) => ({ name: `${kind}${given.number}.dcm`, sop: given.sop, bytes: wasm.datasetWrite(image({ kind, ...given }), {}) }));
}

export const segFile = (name) => repoFile(`seg/${name}.dcm`);

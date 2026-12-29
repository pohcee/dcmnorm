// Synthetic scans that take the same slices again and again: over time, or for another reason (diffusion b-values, echoes).
// No real person. Written with src/testing/synthetic.js's part10.
//
//   timeScan({points, slices, ...}) -> [{name, bytes, sop, t, k}], one image a file
//     order     "time": all slices of a time point, then those of the next; "slice": all time points of a slice, then the next slice
//     tags      (t, k) -> DICOM JSON elements of that image, over the scan's own
//     series    (t) -> the number of the series that the images of time point t are in (one series for all by default)
//     value     (t, k, x, y) -> stored value
//     at        (t, k) -> Image Position (Patient): slices `step` mm apart by default
//   enhancedTimeScan({points, slices, frameItem}) -> one enhanced multi-frame file: frameItem(t, k) -> more of its functional group
//   CURVE     what the bright square (columns and rows 8 to 15) has at each time point, by default; elsewhere it is 100 + slice
import { part10, uid } from "../src/testing/synthetic.js";

export const TIME_STUDY = uid(230);
export const SIZE = 32;
export const CURVE = Object.freeze([100, 300, 700, 500, 400, 350, 320, 310, 305, 300]);
export const curveValue = (t, k, x, y) => (x >= 8 && x < 16 && y >= 8 && y < 16 ? CURVE[t % CURVE.length] : 100 + k);
const text = (vr, ...Value) => ({ vr, Value: Value.map(String) });
const us = (...Value) => ({ vr: "US", Value });
const sq = (...items) => ({ vr: "SQ", Value: items });
export const clock = (seconds) => {
  const two = (n) => String(Math.floor(n)).padStart(2, "0");
  return `${two(seconds / 3600)}${two((seconds % 3600) / 60)}${two(seconds % 60)}.${String(Math.round((seconds % 1) * 1000)).padStart(3, "0")}000`;
};

const head = (modality, sopClass, sop, series, seriesNumber, number, description) => ({
  "00080016": text("UI", sopClass), "00080018": text("UI", sop), "00080020": text("DA", "20261201"), "00080060": text("CS", modality),
  "0008103E": text("LO", description), "00100010": text("PN", "SYNTHETIC^TIME"), "00100020": text("LO", "SYN-TIME"),
  "0020000D": text("UI", TIME_STUDY), "0020000E": text("UI", series), "00200011": text("IS", seriesNumber), "00200013": text("IS", number),
  "00200052": text("UI", uid(230, 99)), "00280002": us(1), "00280004": text("CS", "MONOCHROME2"), "00280010": us(SIZE), "00280011": us(SIZE),
  "00280100": us(16), "00280101": us(16), "00280102": us(15), "00280103": us(1),
});

function pixelsOf(value, places) {
  const pixels = new Int16Array(SIZE * SIZE * places.length);
  places.forEach(([t, k], f) => {
    for (let y = 0; y < SIZE; y += 1) for (let x = 0; x < SIZE; x += 1) pixels[(f * SIZE + y) * SIZE + x] = value(t, k, x, y);
  });
  return new Uint8Array(pixels.buffer);
}

/** By default a CT that says when each image was taken: a time point every 2 s, all its slices at once. */
export function timeScan({ points = 5, slices = 6, order = "time", tags = (t) => ({ "00080032": text("TM", clock(36000 + 2 * t)) }), series = () => 1, value = curveValue, modality = "CT", description = "PERFUSION", step = 5, at = (t, k) => [0, 0, step * k], skip = () => false } = {}) {
  const places = [];
  if (order === "time") for (let t = 0; t < points; t += 1) for (let k = 0; k < slices; k += 1) places.push([t, k]);
  else for (let k = 0; k < slices; k += 1) for (let t = 0; t < points; t += 1) places.push([t, k]);
  const count = {};
  return places.filter(([t, k]) => !skip(t, k)).map(([t, k]) => {
    const seriesNumber = series(t);
    const number = (count[seriesNumber] = (count[seriesNumber] || 0) + 1);
    const seriesUid = uid(230, seriesNumber);
    const sop = `${seriesUid}.${number}`;
    const bytes = part10({
      ...head(modality, modality === "MR" ? "1.2.840.10008.5.1.4.1.1.4" : "1.2.840.10008.5.1.4.1.1.2", sop, seriesUid, seriesNumber, number, typeof description === "function" ? description(t) : description),
      "00200032": text("DS", ...at(t, k)), "00200037": text("DS", 1, 0, 0, 0, 1, 0), "00280030": text("DS", 2, 2),
      "00281050": text("DS", 400), "00281051": text("DS", 800), "00281052": text("DS", 0), "00281053": text("DS", 1),
      ...(modality === "CT" ? { "00281054": text("LO", "HU") } : {}),
      ...tags(t, k),
      "7FE00010": { vr: "OW", bytes: pixelsOf(value, [[t, k]]) },
    });
    return { name: `T${seriesNumber}-${String(number).padStart(4, "0")}.dcm`, bytes, sop, series: seriesUid, t, k };
  });
}

/** An enhanced CT or MR of all the time points, whose frames say their temporal position and time (2 s apart) by default. */
export function enhancedTimeScan({ points = 5, slices = 6, order = "time", value = curveValue, modality = "CT", frameItem = (t) => ({ "00209111": sq({ "00209128": { vr: "UL", Value: [t + 1] } }), "00209310": sq({ "0020930D": { vr: "FD", bytes: new Uint8Array(Float64Array.of(2 * t).buffer) } }) }), step = 5, more = {} } = {}) {
  const places = [];
  if (order === "time") for (let t = 0; t < points; t += 1) for (let k = 0; k < slices; k += 1) places.push([t, k]);
  else for (let k = 0; k < slices; k += 1) for (let t = 0; t < points; t += 1) places.push([t, k]);
  const seriesUid = uid(230, 50);
  const sop = `${seriesUid}.1`;
  const clean = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
  const bytes = part10({
    ...head(modality, modality === "MR" ? "1.2.840.10008.5.1.4.1.1.4.1" : "1.2.840.10008.5.1.4.1.1.2.1", sop, seriesUid, 50, 1, "ENHANCED PERFUSION"),
    "00280008": text("IS", places.length),
    "52009229": sq({ "00209116": sq({ "00200037": text("DS", 1, 0, 0, 0, 1, 0) }), "00289110": sq({ "00180050": text("DS", step), "00280030": text("DS", 2, 2) }), "00289145": sq({ "00281052": text("DS", 0), "00281053": text("DS", 1), "00281054": text("LO", "HU") }), "00289132": sq({ "00281050": text("DS", 400), "00281051": text("DS", 800) }) }),
    "52009230": sq(...places.map(([t, k]) => clean({ "00209113": sq({ "00200032": text("DS", 0, 0, step * k) }), ...frameItem(t, k) }))),
    ...more,
    "7FE00010": { vr: "OW", bytes: pixelsOf(value, places) },
  });
  return [{ name: "ENHANCED.dcm", bytes, sop, series: seriesUid, places }];
}
export { sq, text, us };

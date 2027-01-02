// Where the marks of a reading protocol are in the study that is open: a structure that someone has outlined, the middle of the scan,
// or what the reader points out. Places are in the patient, in mm, as [x, y, z].
//
//   centerOf(contours, slots, planes) -> the middle of the volume of outlined structures, or null
//   findMark(mark, { DV, study }) -> Promise<{ at, from: "structure", name, segments, along, farthest, rangeMm } | null>
//     segments  the structure in each segmentation that has it, by time point: [{ segmentation, segment }]
//     along     [[x, y, z] | null] by time point, of a scan over time that has the structure outlined at more than one
//     rangeMm   the largest distance between two of them
//     farthest  the time point at which it is farthest from where it is at the first; null: not known
import { fitsName } from "./check.js";

// A line of pixels counted from the corner of the plane: [area, x and y of its middle].
function middleOfLine(points) {
  let [twice, x, y] = [0, 0, 0];
  for (let i = 0, j = points.length - 2; i < points.length; j = i, i += 2) {
    const part = points[j] * points[i + 1] - points[i] * points[j + 1];
    twice += part;
    x += (points[j] + points[i]) * part;
    y += (points[j + 1] + points[i + 1]) * part;
  }
  return Math.abs(twice) < 1e-9 ? null : { area: Math.abs(twice) / 2, x: x / (3 * twice), y: y / (3 * twice) };
}

const inPatient = ({ position, row, column, spacing }, x, y) => position.map((p, a) => p + row[a] * (x - 0.5) * spacing[1] + column[a] * (y - 0.5) * spacing[0]);

// slots: of one structure or several, as a Set.
export function centerOf(contours, slots, planes) {
  let whole = 0;
  const sum = [0, 0, 0];
  for (const [plane, lines] of contours) {
    const geometry = planes[plane] && planes[plane].geometry;
    if (!geometry) continue;
    for (const line of lines) {
      const middle = slots.has(line.slot) ? middleOfLine(line.points) : null;
      if (!middle) continue;
      whole += middle.area;
      inPatient(geometry, middle.x, middle.y).forEach((v, a) => { sum[a] += v * middle.area; });
    }
  }
  return whole ? sum.map((v) => v / whole) : null;
}

// The middle of several places.
const meanOf = (points) => (points.length ? points[0].map((_, a) => points.reduce((sum, p) => sum + p[a], 0) / points.length) : null);

export const distance = (a, b) => Math.hypot(...a.map((v, i) => v - b[i]));

export async function findMark({ structure, all = false }, { DV, study }) {
  const store = DV.segmentations;
  if (!structure || !store) return null;
  const found = [];
  for (const record of store.records(study)) {
    await store.describe(record);
    const { model } = record;
    if (record.state !== "ready" || !model || model.isShapes || record.slide) continue;
    const matching = model.segments.filter((one) => fitsName(structure, one.name));
    if (!matching.length) continue;
    const segments = all ? matching : matching.slice(0, 1); // both lungs are one place, two lesions are not
    const [segment] = segments;
    const { planes } = model.grid || {};
    let at = record.contours && planes ? centerOf(record.contours, new Set(segments.map(({ slot }) => slot)), planes) : null;
    if (!at) {
      if (!model.isSurfaces) await store.whole(record); // a mask that isn't read has no middle
      const middles = [];
      for (const one of segments) {
        const plane = model.isSurfaces ? 0 : await store._middleOf(record, one);
        const middle = plane == null ? null : model.middleOf(plane, one.slot);
        if (middle) middles.push([...middle]);
      }
      at = meanOf(middles);
    }
    if (!at) continue;
    found.push({ at: [...at], name: segment.name, segments: segments.map(({ uid }) => ({ segmentation: record.id, segment: uid })), time: timeOf(DV, store, record) });
  }
  if (!found.length) return null;
  found.sort((a, b) => (a.time ? a.time.t : 0) - (b.time ? b.time.t : 0));
  const [{ at, name, time }] = found;
  const mark = { at, name, from: "structure", segments: found.flatMap((one) => one.segments), along: null, farthest: null, rangeMm: null };
  if (!time || found.length < 2) return mark;
  mark.along = Array.from({ length: time.count }, (_, t) => (found.find((one) => one.time && one.time.t === t) || { at: null }).at);
  // Said only when every time point is known: a missing one could be the farthest.
  if (mark.along.every(Boolean)) {
    mark.farthest = mark.along.reduce((best, p, t) => (distance(p, at) > distance(mark.along[best], at) ? t : best), 0);
    mark.rangeMm = Math.max(...mark.along.flatMap((p) => mark.along.map((q) => distance(p, q))));
  }
  return mark;
}

// The time point that a segmentation was made at: { t, count }, or null. One of several is of none of them.
function timeOf(DV, store, record) {
  const { planes } = record.model.grid || {};
  if (!planes || !DV.timeScanOf) return null;
  const on = record.contours ? [...record.contours.keys()] : planes.map((_, plane) => plane);
  const seen = new Set();
  let count = 0;
  for (const plane of [on[0], on[on.length >> 1], on[on.length - 1]]) {
    const image = planes[plane] && (planes[plane].sources || []).length ? store.imageOfPlane(record, plane) : null;
    const scan = image && DV.timeScanOf(image.entry, image.series);
    const at = scan && scan.at(image.instance.sopInstanceUID, image.frame || 0);
    if (!at) return null;
    seen.add(at.t);
    count = scan.points.length;
  }
  return seen.size === 1 ? { t: [...seen][0], count } : null;
}

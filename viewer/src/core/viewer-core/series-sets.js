// A series that holds the same slices several times, in sets that differ in something other than the time: diffusion b-values,
// echoes, inversion times, flip angles, tube voltages, kernels, magnitude and phase. Each set is listed as a part of the series
// (series-parts.js), with an MPR and a 3D view of its own. Pure functions, for the viewer and the headless preparer.
//
//   setFields(metadata)  what of an image's flat metadata tells its place and its set, or null: it can't be in one
//   splitSets(images)    [{name, value, images}] in order, of image records with `setFields` (null or what the above gave), or null
//
// Only where the headers leave no doubt: every image is a single frame of one size and orientation, every set has every position
// exactly once, and a value names each set. Everything else stays one series: a scan over time (src/viewer/time-points.js), many
// diffusion directions, a few slices taken twice, localizers. Gaps, uneven spacing and a tilted scan are no reason to split.

import { dicomText, getFrameCountForInstance, parseDicomNumeric } from "./dicom-values.js";

const MODALITIES = new Set(["CT", "MR"]);
const SAME_PLACE_MM = 0.05; // images nearer than this along the normal are at one position (time-points.js)
const SAME_PLACE_PX = 0.5; // and in the plane
const MIN_SLICES = 3;
const MAX_SETS = 64;

const list = (value) => {
  const raw = value != null && typeof value === "object" && !Array.isArray(value) ? value.Value : value;
  return Array.isArray(raw) ? raw : raw == null || raw === "" ? [] : String(raw).split("\\");
};
const numbers = (value, count) => {
  const out = list(value).map(Number);
  return out.length >= count && out.every(Number.isFinite) ? out : null;
};
const numberOf = (value, digits = 3) => {
  if (dicomText(value) === "") return null;
  const n = parseDicomNumeric(value);
  return n === null ? null : Number(n.toFixed(digits));
};
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

// "ep_b1000t": the b-value of scanners that have it nowhere else.
const bInName = (metadata) => {
  const found = /(?:^|[_*])b(\d+)(?!\d)/i.exec(dicomText(metadata.SequenceName));
  return found ? Number(found[1]) : null;
};

// What can tell sets apart, in the order in which it names them. A number sorts them, a word doesn't.
const NAMES = Object.freeze({
  b: (m) => numberOf(m.DiffusionBValue, 0) ?? bInName(m),
  te: (m) => numberOf(m.EchoTime, 2),
  ti: (m) => numberOf(m.InversionTime, 1),
  fa: (m) => numberOf(m.FlipAngle, 1),
  kv: (m) => numberOf(m.KVP, 0),
  kernel: (m) => list(m.ConvolutionKernel).map((v) => String(v).trim()).filter(Boolean).join(" ") || null,
  // Without the numbers that some scanners put there.
  type: (m) => list(m.ImageType).map((v) => String(v).trim().toUpperCase()).filter((v) => v && !/\d{2,}/.test(v)).join("\\") || null,
});

export function setFields(metadata) {
  if (!MODALITIES.has(dicomText(metadata.Modality).toUpperCase()) || getFrameCountForInstance({ numberOfFrames: metadata.NumberOfFrames }) > 1) return null;
  const iop = numbers(metadata.ImageOrientationPatient, 6);
  const ipp = numbers(metadata.ImagePositionPatient, 3);
  const spacing = numbers(metadata.PixelSpacing, 2);
  const [rows, columns] = [Number(metadata.Rows), Number(metadata.Columns)];
  if (!iop || !ipp || !spacing || !(spacing[0] > 0) || !(spacing[1] > 0) || !(rows > 0) || !(columns > 0)) return null;
  const values = {};
  for (const [name, read] of Object.entries(NAMES)) values[name] = read(metadata);
  return { iop, ipp, spacing, rows, columns, frameOfReference: dicomText(metadata.FrameOfReferenceUID), values };
}

const isSameShape = (a, b) => a.rows === b.rows && a.columns === b.columns && a.frameOfReference === b.frameOfReference
  && a.iop.every((v, i) => Math.abs(v - b.iop[i]) <= 1e-3) && a.spacing.every((v, i) => Math.abs(v - b.spacing[i]) <= 1e-3 * v);

// The images by position, or null where those at one height are beside each other.
function positionsOf(images) {
  const { iop, spacing } = images[0].setFields;
  const normal = cross(iop, iop.slice(3));
  const placed = images.map((image) => {
    const { ipp } = image.setFields;
    return { image, along: dot(ipp, normal), across: [dot(ipp, iop) / spacing[1], dot(ipp, iop.slice(3)) / spacing[0]] };
  }).sort((a, b) => a.along - b.along);
  const positions = [];
  for (const one of placed) {
    const last = positions[positions.length - 1];
    if (last && one.along - last[0].along <= SAME_PLACE_MM) {
      if (one.across.some((v, i) => Math.abs(v - last[0].across[i]) > SAME_PLACE_PX)) return null;
      last.push(one);
    } else positions.push([one]);
  }
  return positions.map((all) => all.map(({ image }) => image));
}

export function splitSets(images) {
  if (images.length < 2 * MIN_SLICES || !images.every((image) => image.setFields)) return null;
  const { values: of, ...shape } = images[0].setFields;
  const varying = Object.keys(of).filter((name) => images.some((image) => image.setFields.values[name] !== of[name]));
  if (!varying.length || !images.every((image) => isSameShape(shape, image.setFields))) return null;
  const positions = positionsOf(images);
  const count = positions ? positions[0].length : 0;
  if (count < 2 || count > MAX_SETS || positions.length < MIN_SLICES || positions.some((all) => all.length !== count)) return null;
  // The fewest things that tell every set from the others: one, else two. Each image has to have a value of them.
  const pairs = varying.flatMap((a, i) => varying.slice(i + 1).map((b) => [a, b]));
  for (const names of [...varying.map((name) => [name]), ...pairs]) {
    const keyOf = (image) => JSON.stringify(names.map((name) => image.setFields.values[name]));
    if (!images.every((image) => names.every((name) => image.setFields.values[name] !== null))) continue;
    if (!positions.every((all) => new Set(all.map(keyOf)).size === count) || new Set(images.map(keyOf)).size !== count) continue;
    const sets = new Map();
    for (const image of images) {
      const key = keyOf(image);
      if (!sets.has(key)) sets.set(key, { names, values: names.map((name) => image.setFields.values[name]), images: [] });
      sets.get(key).images.push(image);
    }
    // By the numbers, and where they are words as they come.
    return [...sets.values()].map((set, order) => ({ ...set, order })).sort((a, b) => {
      for (const i of names.keys()) if (typeof a.values[i] === "number" && a.values[i] !== b.values[i]) return a.values[i] - b.values[i];
      return a.order - b.order;
    }).map(({ order: _order, ...set }) => set);
  }
  return null;
}

const WORDS = Object.freeze({ M: "Magnitude", P: "Phase", R: "Real", I: "Imaginary", W: "Water", F: "Fat", IP: "In phase", OP: "Out of phase", IN_PHASE: "In phase", OUT_PHASE: "Out of phase", OPP_PHASE: "Out of phase" });

/** What each set is called, [{name, value}...] by set: `name` one of b, te, ti, fa, kv, kernel, type; a type is the words that
 * not all of them have. */
export function setLabels(sets) {
  const typeAt = sets[0].names.indexOf("type");
  const words = sets.map((set) => (typeAt < 0 ? [] : [...new Set(set.values[typeAt].split("\\"))]));
  const shared = new Set(words[0].filter((word) => words.every((all) => all.includes(word))));
  return sets.map((set, i) => set.names.map((name, n) => {
    if (n !== typeAt) return { name, value: set.values[n] };
    const own = words[i].filter((word) => !shared.has(word));
    return { name, value: (own.length ? own : words[i].slice(2)).map((word) => WORDS[word] || word).join(" ") };
  }));
}

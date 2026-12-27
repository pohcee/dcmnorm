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

// ---- a ball in a stack that is neither upright nor even ----

const BALL_ROOT = `${ROOT}.90`;
export const BALL = Object.freeze({
  study: `${BALL_ROOT}.1`, series: `${BALL_ROOT}.2`, rows: 72, columns: 80, spacing: [1.5, 1.25], radius: 22, centre: [4, -6, 31],
  // The slices are 15 degrees off, and go along z all the same, as those of a tilted gantry; their steps aren't one.
  row: [1, 0, 0], column: [0, Math.cos(Math.PI / 12), Math.sin(Math.PI / 12)],
  z: [0, 2, 4, 6.5, 9, 11, 13, 16, 19, 21, 23, 25, 27.5, 30, 32, 34, 37, 40, 42, 44, 46, 48.5, 51, 53, 55, 58, 61, 63, 65, 67],
});

/** The patient position of a pixel's centre. */
export const ballPoint = (k, x, y, isEven = false) => {
  const { row, column, spacing, z } = BALL;
  const origin = [-48, -62, (isEven ? k * 2.3 : z[k]) - 14]; // even: what can be fused
  return origin.map((o, i) => o + x * spacing[1] * row[i] + y * spacing[0] * column[i]);
};
export const inBall = (p) => Math.hypot(...p.map((v, i) => v - BALL.centre[i])) <= BALL.radius;

/** The slices: 1000 in the ball, -200 around it. `every`: only every so many of them; `shift`: mm that they lie elsewhere, as in a `frame` of their own; `first`: the number of the first. -> [{name, bytes, sop}] */
export function ballImages(wasm, { first = 1, series = BALL.series, frame = `${BALL_ROOT}.3`, name = "ball", every = 1, modality = "CT", shift = [0, 0, 0], isEven = false, across = BALL.spacing[1] } = {}) {
  const { rows, columns, z, row, column } = BALL;
  const spacing = [BALL.spacing[0], across]; // how wide a pixel is said to be
  const text = (v) => v.map((n) => String(Number(n.toFixed(6))));
  return z.map((_, k) => k).filter((k) => k % every === 0).map((k) => {
    const px = new Int16Array(rows * columns);
    for (let y = 0; y < rows; y++) for (let x = 0; x < columns; x++) px[y * columns + x] = inBall(ballPoint(k, x, y, isEven)) ? 1000 : -200;
    const sop = `${series}.${k + first}`;
    const bytes = wasm.datasetWrite({
      transferSyntaxUid: "1.2.840.10008.1.2.1", pixelDataElementOffset: null, fileMeta: [],
      dataset: [
        el(0x00080016, "UI", modality === "PT" ? "1.2.840.10008.5.1.4.1.1.128" : "1.2.840.10008.5.1.4.1.1.2"), el(0x00080018, "UI", sop), el(0x00080020, "DA", "20261202"), el(0x00080030, "TM", "101500"),
        el(0x00080060, "CS", modality), el(0x00081030, "LO", "BALL"), el(0x0008103e, "LO", name), el(0x00100010, "PN", "SYNTHETIC^BALL"), el(0x00100020, "LO", "SYN-BALL"),
        el(0x00100040, "CS", "O"), el(0x00180050, "DS", "2"), el(0x0020000d, "UI", BALL.study), el(0x0020000e, "UI", series), el(0x00200011, "IS", modality === "PT" ? "2" : "1"),
        el(0x00200013, "IS", String(k + first)), el(0x00200032, "DS", text(ballPoint(k, 0, 0, isEven).map((v, i) => v + shift[i]))), el(0x00200037, "DS", text([...row, ...column])), el(0x00200052, "UI", frame),
        el(0x00280002, "US", 1), el(0x00280004, "CS", "MONOCHROME2"), el(0x00280010, "US", rows), el(0x00280011, "US", columns), el(0x00280030, "DS", text(spacing)),
        el(0x00280100, "US", 16), el(0x00280101, "US", 16), el(0x00280102, "US", 15), el(0x00280103, "US", 1), el(0x00281050, "DS", "400"), el(0x00281051, "DS", "1200"),
        el(0x00281052, "DS", "0"), el(0x00281053, "DS", "1"), el(0x7fe00010, "OW", new Uint8Array(px.buffer)),
      ].sort((a, b) => a.tag - b.tag),
    }, {});
    return { name: `${name}${String(k + first - 1).padStart(2, "0")}.dcm`, sop, bytes };
  });
}

/**
 * A parametric map on the images of ballImages, on every `every`th of them. `value(k, x, y, point)`: what it is at a pixel of slice k; NaN: nothing.
 * `maps`: how many, the next one a million higher than the one before. `moments`: for each map the moment, 0 or 1, whose images its frames name, when ballImages is there
 * twice; `named`: of how many moments the file names the images. `size`: {rows, columns, spacing} of its own. -> bytes
 */
export function ballMap(wasm, value, { series = BALL.series, frame = `${BALL_ROOT}.3`, every = 1, isEven = false, shift = [0, 0, 0], maps = 1, moments = null, named = 1, unit = UCUM("mm2/s"), sop = `${BALL_ROOT}.23.1`, size = BALL, more = {} } = {}) {
  const { z } = BALL;
  const { rows, columns, spacing } = size;
  const slices = z.map((_, k) => k).filter((k) => k % every === 0);
  const frames = Array.from({ length: maps }, (_, map) => slices.map((k, i) => ({ map, k, plane: (moments ? map * slices.length : 0) + i }))).flat();
  const places = moments ? frames.map(({ map, k }) => ({ k, source: moments[map] * slices.length + slices.indexOf(k) })) : slices.map((k, source) => ({ k, source }));
  const sources = Array.from({ length: named }, (_, moment) => slices.map((k) => k + 1 + moment * z.length)).flat().map((number) => ({ SOPClassUID: "1.2.840.10008.5.1.4.1.1.2", SOPInstanceUID: `${series}.${number}`, StudyInstanceUID: BALL.study, SeriesInstanceUID: series, Rows: BALL.rows, Columns: BALL.columns, PatientID: "SYN-BALL", PatientName: "SYNTHETIC^BALL" }));
  return wasm.writeParametricMap({
    layout: "planes", rows, columns, studyInstanceUid: BALL.study, seriesInstanceUid: sop.slice(0, sop.lastIndexOf(".")), sopInstanceUid: sop, seriesNumber: 15, seriesDescription: "Ball map",
    maps: Array.from({ length: maps }, (_, m) => ({ name: ["Diffusion", "Perfusion"][m] || `Map ${m + 1}`, unit, frames: frames.flatMap((f, i) => (f.map === m ? [i] : [])) })),
    planes: places.map(({ k, source }) => ({ position: ballPoint(k, 0, 0, isEven).map((v, j) => v + shift[j]), orientation: [...BALL.row, ...BALL.column], source })),
    frameOfReferenceUid: frame, pixelSpacing: spacing, sliceThickness: 2, frames: { plane: frames.map((f) => f.plane) }, ...more,
  }, sources, (i) => {
    const { map, k } = frames[i];
    return Float32Array.from({ length: rows * columns }, (_, p) => value(k, p % columns, Math.floor(p / columns), ballPoint(k, p % columns, Math.floor(p / columns), isEven)) + 1e6 * map);
  });
}

/** What ballPart has something on: slices 14 to 16, in the part of the images that its frames are. */
export const PART = Object.freeze({ slices: [14, 15, 16], x: 30, y: 25, columns: 24, rows: 20 });
export const inPart = (k, x, y) => PART.slices.includes(k) && x >= PART.x + 5 && x < PART.x + 15 && y >= PART.y + 4 && y < PART.y + 10 + k - 14;

/**
 * As files from elsewhere are: "Part" in frames that are only as large as it needs, which name no image, and with 0 and 1 for probabilities up to 255.
 * `names`: the number of an image that all the frames name, wherever they lie. -> bytes
 */
export function ballPart(wasm, { names = null } = {}) {
  const { rows, columns, slices } = PART;
  const data = new Uint8Array(slices.length * rows * columns);
  slices.forEach((k, i) => {
    for (let y = 0; y < rows; y++) for (let x = 0; x < columns; x++) if (inPart(k, PART.x + x, PART.y + y)) data[(i * rows + y) * columns + x] = 1;
  });
  const source = { SOPClassUID: "1.2.840.10008.5.1.4.1.1.2", SOPInstanceUID: `${BALL.series}.${(names || 0) + 1}`, StudyInstanceUID: BALL.study, SeriesInstanceUID: BALL.series, Rows: BALL.rows, Columns: BALL.columns, PatientID: "SYN-BALL", PatientName: "SYNTHETIC^BALL" };
  return wasm.writeSegmentation({
    type: "fractional", layout: "planes", rows, columns, maxFractionalValue: 255, studyInstanceUid: BALL.study, seriesInstanceUid: `${BALL_ROOT}.22`, sopInstanceUid: `${BALL_ROOT}.22.1`, seriesNumber: 4, seriesDescription: "Part",
    segments: [{ number: 1, label: "Part", color: "#ff0000" }], planes: slices.map((k) => ({ position: ballPoint(k, PART.x, PART.y), orientation: [...BALL.row, ...BALL.column], ...(names === null ? {} : { source: 0 }) })),
    frameOfReferenceUid: `${BALL_ROOT}.3`, pixelSpacing: BALL.spacing, sliceThickness: 2, frames: { segment: slices.map(() => 1), plane: slices.map((_, i) => i) },
  }, [source], data);
}

/** Of ballMoments: whether a pixel of slice k is of the segment in a moment, 0 or 1, that is on `slices`. */
export const inMoment = (moment, k, x, y, slices = [14, 15, 16]) => slices.includes(k) && y >= 20 && y < 40 && x >= (moment ? 50 : 10) && x < (moment ? 65 : 30);

/**
 * One segment on both moments of a 4D scan (ballImages, and again with `first` behind them), at another place in each. type "labelmap": also with pixels of a value, 5, that
 * the file describes no segment for. coarse: how many of the images' pixels one of its own is wide and high.
 * hasStep: whether the file says how far apart its slices are. hasLost: the last moment's frames name no image, only their place. -> bytes
 */
export function ballMoments(wasm, { type = "binary", moments = [0, 1], thickness = 2, slices = [14, 15, 16], coarse = 1, hasStep = true, hasLost = false } = {}) {
  const [rows, columns] = [BALL.rows / coarse, BALL.columns / coarse];
  const middle = (coarse - 1) / 2;
  const isLost = (moment) => hasLost && moment === moments[moments.length - 1];
  const at = moments.flatMap((moment) => slices.map((k) => ({ moment, k })));
  const data = new Uint8Array(at.length * rows * columns);
  at.forEach(({ moment, k }, i) => {
    for (let y = 0; y < rows; y++) for (let x = 0; x < columns; x++) data[(i * rows + y) * columns + x] = inMoment(moment, k, x * coarse, y * coarse, slices) ? 1 : type === "labelmap" && y === 0 && x < 3 ? 5 : 0;
  });
  const sources = at.map(({ moment, k }) => ({
    SOPClassUID: "1.2.840.10008.5.1.4.1.1.2", SOPInstanceUID: `${BALL.series}.${k + 1 + moment * BALL.z.length}`, StudyInstanceUID: BALL.study, SeriesInstanceUID: BALL.series, Rows: BALL.rows, Columns: BALL.columns,
    PatientID: "SYN-BALL", PatientName: "SYNTHETIC^BALL", FrameOfReferenceUID: `${BALL_ROOT}.3`, PixelSpacing: BALL.spacing, ImagePositionPatient: ballPoint(k, 0, 0), ImageOrientationPatient: [...BALL.row, ...BALL.column],
  }));
  const bytes = wasm.writeSegmentation({
    type, layout: "planes", rows, columns, studyInstanceUid: BALL.study, seriesInstanceUid: `${BALL_ROOT}.23`, sopInstanceUid: `${BALL_ROOT}.23.1`, seriesNumber: 5, seriesDescription: "Beating",
    segments: [{ number: 1, label: "Heart", color: "#ff0000" }, ...(type === "labelmap" ? [{ number: 5, label: "Vessel" }] : [])], planes: at.map(({ moment, k }, i) => ({ ...(isLost(moment) ? {} : { source: i }), ...(coarse > 1 || isLost(moment) ? { position: ballPoint(k, middle, middle), orientation: [...BALL.row, ...BALL.column] } : {}) })),
    frameOfReferenceUid: `${BALL_ROOT}.3`, pixelSpacing: BALL.spacing.map((v) => v * coarse), sliceThickness: thickness, frames: { plane: at.map((_, i) => i), ...(type === "labelmap" ? {} : { segment: at.map(() => 1) }) },
  }, sources, data);
  // The writer always says it: Spacing Between Slices (0018,0088) becomes Magnetic Field Strength (0018,0087).
  const step = [0x18, 0, 0x88, 0, 0x44, 0x53];
  for (let i = 0; !hasStep && i + step.length <= bytes.length; i++) if (step.every((v, k) => bytes[i + k] === v)) bytes[i + 2] = 0x87;
  // Segment Number 5 becomes 9: the writer takes no value without a segment.
  const number = [0x62, 0, 4, 0, 0x55, 0x53, 2, 0, 5, 0];
  const found = type === "labelmap" ? bytes.findIndex((_, i) => number.every((v, k) => bytes[i + k] === v)) : -1;
  if (found >= 0) bytes[found + 8] = 9;
  return bytes;
}

/**
 * The ball as an RT Structure Set on the images of ballImages: "Ball", the circle that it is on each slice, and "Core", a ring (a hole of its own on each slice) as
 * two lines; and on slice 15 an open line and a point. The lines are where the ball is, not where pixels are. -> {bytes, circle(k): {middle, radius}, lines}
 */
export function ballStructures(wasm, { series = BALL.series, frame = `${BALL_ROOT}.3`, sop = `${BALL_ROOT}.20.1`, more = {}, only = null } = {}) {
  const { row, column, z, centre, radius, rows, columns } = BALL;
  const normal = [row[1] * column[2] - row[2] * column[1], row[2] * column[0] - row[0] * column[2], row[0] * column[1] - row[1] * column[0]];
  const dot = (a, b) => a.reduce((n, v, i) => n + v * b[i], 0);
  const circle = (k) => {
    const away = dot(centre.map((v, i) => v - ballPoint(k, 0, 0)[i]), normal);
    return Math.abs(away) < radius ? { middle: centre.map((v, i) => v - away * normal[i]), radius: Math.sqrt(radius ** 2 - away ** 2) } : null;
  };
  const lines = [];
  const round = (k, number, r, n = 180) => {
    const { middle } = circle(k);
    lines.push({ k, number, type: "CLOSED_PLANAR", points: Array.from({ length: n }, (_, i) => middle.map((v, j) => v + r * (Math.cos((2 * Math.PI * i) / n) * row[j] + Math.sin((2 * Math.PI * i) / n) * column[j]))) });
  };
  z.forEach((_, k) => {
    const at = circle(k);
    if (!at) return;
    round(k, 1, at.radius);
    if (at.radius < 14) return;
    round(k, 4, 12);
    round(k, 4, 6);
  });
  lines.push({ k: 15, number: 7, type: "OPEN_PLANAR", points: [ballPoint(15, 5, 5), ballPoint(15, 20, 5), ballPoint(15, 20, 12)] });
  lines.push({ k: 15, number: 7, type: "POINT", points: [ballPoint(15, 8, 60)] });
  if (only) lines.splice(0, lines.length, ...lines.filter(only));
  const offsets = new Uint32Array(lines.length + 1);
  lines.forEach((l, i) => (offsets[i + 1] = offsets[i] + l.points.length));
  const flat = Float64Array.from(lines.flatMap((l) => l.points.flat()));
  const sources = z.map((_, k) => ({ SOPClassUID: "1.2.840.10008.5.1.4.1.1.2", SOPInstanceUID: `${series}.${k + 1}`, StudyInstanceUID: BALL.study, SeriesInstanceUID: series, Rows: rows, Columns: columns, PatientID: "SYN-BALL", PatientName: "SYNTHETIC^BALL" }));
  const bytes = wasm.writeStructureSet({
    sopInstanceUid: sop, seriesInstanceUid: `${BALL_ROOT}.20`, studyInstanceUid: BALL.study, seriesNumber: 3, seriesDescription: "Plan contours", contentCreator: "PLANNER^PAT", contentDate: "20261203", frameOfReferenceUid: frame,
    rois: [{ number: 1, label: "Ball", color: "#ff0000", interpretedType: "GTV" }, { number: 4, label: "Ring", color: "#0000ff", algorithmType: "AUTOMATIC", algorithmName: "Ringer" }, { number: 7, label: "Marks", color: "#00ff00" }],
    contours: { roi: lines.map((l) => l.number), type: lines.map((l) => l.type), source: lines.map((l) => l.k) }, ...more,
  }, sources, flat, offsets);
  return { bytes, circle, lines };
}

/** A ball of triangles around `centre`, as seen from outside anticlockwise: {points, triangles}. */
export function sphere(centre, radius, times = 4) {
  const g = (1 + Math.sqrt(5)) / 2;
  const at = [[-1, g, 0], [1, g, 0], [-1, -g, 0], [1, -g, 0], [0, -1, g], [0, 1, g], [0, -1, -g], [0, 1, -g], [g, 0, -1], [g, 0, 1], [-g, 0, -1], [-g, 0, 1]].map((p) => p.map((v) => v / Math.hypot(1, g)));
  let faces = [[0, 11, 5], [0, 5, 1], [0, 1, 7], [0, 7, 10], [0, 10, 11], [1, 5, 9], [5, 11, 4], [11, 10, 2], [10, 7, 6], [7, 1, 8], [3, 9, 4], [3, 4, 2], [3, 2, 6], [3, 6, 8], [3, 8, 9], [4, 9, 5], [2, 4, 11], [6, 2, 10], [8, 6, 7], [9, 8, 1]];
  const between = new Map();
  const middle = (a, b) => {
    const key = a < b ? `${a}/${b}` : `${b}/${a}`;
    if (!between.has(key)) {
      const m = at[a].map((v, i) => v + at[b][i]);
      between.set(key, at.push(m.map((v) => v / Math.hypot(...m))) - 1);
    }
    return between.get(key);
  };
  for (let i = 0; i < times; i++) faces = faces.flatMap(([a, b, c]) => [[a, middle(a, b), middle(c, a)], [b, middle(b, c), middle(a, b)], [c, middle(c, a), middle(b, c)], [middle(a, b), middle(b, c), middle(c, a)]]);
  return { points: Float32Array.from(at.flatMap((p) => p.map((v, i) => centre[i] + v * radius))), triangles: Uint32Array.from(faces.flat()) };
}

/** The ball of ballImages as a Surface Segmentation: "Ball" red, "Core" blue, half as wide, in the middle of it, and "Marks", three green points. */
export function ballSurfaces(wasm, { series = BALL.series, frame = `${BALL_ROOT}.3`, sop = `${BALL_ROOT}.21.1`, radius = BALL.radius } = {}) {
  const { centre, rows, columns } = BALL;
  const parts = [sphere(centre, radius), sphere(centre, radius / 2, 3), { points: Float32Array.from([30, 20, 40, 30, 26, 40, 30, 20, 46]), triangles: new Uint32Array(0) }];
  let from = 0;
  const triangles = Uint32Array.from(parts.flatMap((p) => {
    const own = [...p.triangles].map((i) => i + from);
    from += p.points.length / 3;
    return own;
  }));
  const words = [["Ball", "#ff0000", "Marcher"], ["Core", "#0000ff"], ["Marks", "#00ff00"]];
  return wasm.writeSurfaceSegmentation({
    sopInstanceUid: sop, seriesInstanceUid: `${BALL_ROOT}.21`, studyInstanceUid: BALL.study, seriesNumber: 4, seriesDescription: "Model", contentCreator: "MESHER^SAM", contentDate: "20261203", frameOfReferenceUid: frame,
    segments: words.map(([label, color, name], i) => ({ number: i + 1, label, color, ...(name ? { algorithmType: "AUTOMATIC", algorithmName: name } : {}) })),
    surfaces: parts.map((p, i) => ({ segment: i + 1, points: p.points.length / 3, triangles: p.triangles.length / 3 })),
  }, BALL.z.map((_, k) => ({ SOPClassUID: "1.2.840.10008.5.1.4.1.1.2", SOPInstanceUID: `${series}.${k + 1}`, StudyInstanceUID: BALL.study, SeriesInstanceUID: series, Rows: rows, Columns: columns, PatientID: "SYN-BALL", PatientName: "SYNTHETIC^BALL" })),
  Float32Array.from(parts.flatMap((p) => [...p.points])), triangles);
}

// ---- masks on a slide ----

/** What is on the slide of slideMask, by the point of the base level (4100 x 3070): "Tumor" 1, a disc; "Nuclei" 2, dots; "Speck" 3, 4 x 4 pixels. */
export const SLIDE = Object.freeze({ columns: 4100, rows: 3070, place: Object.freeze({ frameOfReference: `${ROOT}.95`, corner: Object.freeze([12, 40]), orientation: Object.freeze([0, -1, 0, -1, 0, 0]) }), pixelSpacingMm: 0.0005 });
export function onSlideAt(x, y) {
  if (Math.hypot(x - 1500, y - 1100) < 700) return 1;
  if (x >= 2600 && x < 3600 && y >= 1800 && y < 2600 && Math.hypot((x % 50) - 25, (y % 50) - 25) < 11) return 2;
  if (x >= 3900 && x < 3904 && y >= 200 && y < 204) return 3;
  return 0;
}

/**
 * Those as a segmentation of a slide (fixtures.mjs syntheticSlide with SLIDE), of a matrix of `columns` x `rows` for the whole slide, or for the part of it that starts at
 * the base level's point `from` and has pixels of `step` of the base's. Tiles that hold nothing are left out. isEmpty: one tile, with nothing in it. slide: its files, to be named as references; null: none.
 */
export function slideMask(wasm, { columns, rows, tile = 256, slide = null, type = "binary", from = null, step = null, isEmpty = false, sop = `${ROOT}.96.1`, series = `${ROOT}.96`, number = 9, study }) {
  const [sx, sy] = from ? [step, step] : [SLIDE.columns / columns, SLIDE.rows / rows];
  const [x0, y0] = from || [0, 0];
  const frames = [];
  if (isEmpty) frames.push({ segment: 1, column: 0, row: 0, data: new Uint8Array(tile * tile) });
  for (let ty = 0; !isEmpty && ty * tile < rows; ty++) {
    for (let tx = 0; tx * tile < columns; tx++) {
      const labels = new Uint8Array(tile * tile);
      for (let y = 0; y < tile; y++) for (let x = 0; x < tile; x++) {
        if (tx * tile + x < columns && ty * tile + y < rows) labels[y * tile + x] = onSlideAt(x0 + (tx * tile + x + 0.5) * sx, y0 + (ty * tile + y + 0.5) * sy);
      }
      for (const segment of [1, 2, 3]) {
        const isLabels = type === "labelmap";
        if (isLabels ? segment > 1 || !labels.some(Boolean) : !labels.includes(segment)) continue;
        frames.push({ segment, column: tx * tile, row: ty * tile, data: isLabels ? labels : labels.map((v) => (v === segment ? 1 : 0)) });
      }
    }
  }
  const { corner, orientation: o, frameOfReference } = SLIDE.place;
  const mm = SLIDE.pixelSpacingMm;
  const at = (i) => corner[i] + (x0 + 0.5 * sx) * mm * o[i] + (y0 + 0.5 * sy) * mm * o[3 + i];
  const header = { StudyInstanceUID: study, PatientID: "SYN-SLIDE", PatientName: "SYNTHETIC^SLIDE" };
  const sources = (slide || [{ sop: "2.25.1" }]).map((f) => ({ ...header, SOPClassUID: "1.2.840.10008.5.1.4.1.1.77.1.6", SOPInstanceUID: f.sop, SeriesInstanceUID: `${study}.1` }));
  const data = new Uint8Array(frames.length * tile * tile);
  frames.forEach((f, i) => data.set(f.data, i * tile * tile));
  const names = [["Tumor", "#ff0000"], ["Nuclei", "#0000ff"], ["Speck", "#00ff00"]];
  return wasm.writeSegmentation({
    type, layout: "slide", rows: tile, columns: tile, studyInstanceUid: study, seriesInstanceUid: series, sopInstanceUid: sop, seriesNumber: number, instanceNumber: Number(sop.split(".").pop()), seriesDescription: "Slide mask",
    segments: names.map(([label, color], i) => ({ number: i + 1, label, color })), planes: [{ zOffset: 0 }], frameOfReferenceUid: frameOfReference, pixelSpacing: [mm * sy, mm * sx],
    totalPixelMatrix: { columns, rows, origin: [at(0), at(1)], orientation: o },
    frames: { ...(type === "labelmap" ? {} : { segment: frames.map((f) => f.segment) }), plane: frames.map(() => 0), column: frames.map((f) => f.column), row: frames.map((f) => f.row) },
  }, sources, data);
}

// ---- parametric maps ----

const UCUM = (codeValue, codeMeaning = codeValue) => ({ codeValue, codingSchemeDesignator: "UCUM", codeMeaning });

/** The value of slideMap at a point of the base level; NaN: none. It goes up evenly, so the mean of a few pixels is the value in their middle. */
export const slideValueAt = (x, y) => (x < 600 && y < 500 ? NaN : (x + 2 * y) / 1000);

/** That as a parametric map of the slide of slideMask, of a matrix as there; or, isOne, in one frame. `maps`: how many, the next one 10 higher than the one before. */
export function slideMap(wasm, { columns, rows, tile = 256, slide = null, from = null, step = null, isOne = false, maps = 1, sop = `${ROOT}.98.1`, series = `${ROOT}.98`, study, more = {} }) {
  const [sx, sy] = from ? [step, step] : [SLIDE.columns / columns, SLIDE.rows / rows];
  const [x0, y0] = from || [0, 0];
  const [wide, high] = isOne ? [columns, rows] : [tile, tile];
  const frames = [];
  for (let map = 0; map < maps; map++) for (let row = 0; row < rows; row += high) for (let column = 0; column < columns; column += wide) frames.push({ map, row, column });
  const { corner, orientation: o, frameOfReference } = SLIDE.place;
  const mm = SLIDE.pixelSpacingMm;
  const at = (i) => corner[i] + (x0 + 0.5 * sx) * mm * o[i] + (y0 + 0.5 * sy) * mm * o[3 + i];
  const header = { StudyInstanceUID: study, PatientID: "SYN-SLIDE", PatientName: "SYNTHETIC^SLIDE" };
  const sources = (slide || [{ sop: "2.25.1" }]).map((f) => ({ ...header, SOPClassUID: "1.2.840.10008.5.1.4.1.1.77.1.6", SOPInstanceUID: f.sop, SeriesInstanceUID: `${study}.1` }));
  return wasm.writeParametricMap({
    layout: "slide", rows: high, columns: wide, studyInstanceUid: study, seriesInstanceUid: series, sopInstanceUid: sop, seriesNumber: 14, seriesDescription: "Slide map",
    maps: Array.from({ length: maps }, (_, m) => ({ name: ["Attention", "Stiffness"][m] || `Map ${m + 1}`, unit: m ? UCUM("kPa") : null, range: [0, 10], frames: frames.flatMap((f, i) => (f.map === m ? [i] : [])) })),
    planes: [{ zOffset: 0 }], frameOfReferenceUid: frameOfReference, pixelSpacing: [mm * sy, mm * sx], totalPixelMatrix: { columns, rows, origin: [at(0), at(1)], orientation: o },
    frames: { plane: frames.map(() => 0), column: frames.map((f) => f.column), row: frames.map((f) => f.row) }, ...more,
  }, sources, (i) => {
    const { map, row, column } = frames[i];
    const values = new Float32Array(wide * high).fill(NaN);
    for (let y = 0; y < high; y++) for (let x = 0; x < wide; x++) {
      if (column + x < columns && row + y < rows) values[y * wide + x] = slideValueAt(x0 + (column + x + 0.5) * sx, y0 + (row + y + 0.5) * sy) + 10 * map;
    }
    return values;
  });
}

/**
 * Slide annotations on the slide of slideMask, in the pixels of `level` (one of the slide's files; its base by default), or in mm on the glass (inMm): "Nuclei", a ring of 12 points
 * around each dot, with its area; "Marks", points; "Edge", a line; "Glands", an ellipse that is turned; "Fields", a rectangle. -> {bytes, dots: [[x, y]], groups}, in pixels of the base level
 */
export function slideAnnotations(wasm, { slide, study, level = { columns: SLIDE.columns, rows: SLIDE.rows, sop: slide[0].sop }, inMm = false, sop = `${ROOT}.97.1`, series = `${ROOT}.97`, more = {} }) {
  const dots = [];
  for (let y = 1825; y < 2600; y += 50) for (let x = 2625; x < 3600; x += 50) dots.push([x, y]);
  const ring = ([x, y]) => Array.from({ length: 12 }, (_, i) => [x + 11 * Math.cos((i * Math.PI) / 6), y + 11 * Math.sin((i * Math.PI) / 6)]);
  const code = (codeValue, codeMeaning, codingSchemeDesignator = "SCT") => ({ codeValue, codingSchemeDesignator, codeMeaning });
  const [u, v] = [[240, 180], [-60, 80]];
  const groups = [
    {
      label: "Nuclei", graphicType: "POLYGON", all: dots.map(ring), color: "#0000ff", algorithmType: "AUTOMATIC", algorithmName: "Stars", algorithmVersion: "3.1", type: code("84640000", "Nucleus"),
      measurements: [{ type: code("42798000", "Area"), unit: code("um2", "square micrometer", "UCUM"), values: dots.map((_, i) => (i === 1 ? null : 90 + i)), shapes: null }],
    },
    { label: "Marks", graphicType: "POINT", all: [[[400, 300]], [[500, 420]]], color: "#ff0000" },
    { label: "Edge", graphicType: "POLYLINE", all: [[[300, 2000], [700, 2100], [900, 2600]]], color: "#00ff00" },
    { label: "Glands", graphicType: "ELLIPSE", all: [[[1500 - u[0], 1100 - u[1]], [1500 + u[0], 1100 + u[1]], [1500 - v[0], 1100 - v[1]], [1500 + v[0], 1100 + v[1]]]], color: "#ff00ff" },
    { label: "Fields", graphicType: "RECTANGLE", all: [[[3000, 300], [3600, 300], [3600, 700], [3000, 700]]], color: "#00ffff" },
  ];
  const shapes = groups.flatMap((g) => g.all);
  const offsets = new Uint32Array(shapes.length + 1);
  shapes.forEach((s, i) => (offsets[i + 1] = offsets[i] + s.length));
  const { corner, orientation: o, frameOfReference } = SLIDE.place;
  const mm = SLIDE.pixelSpacingMm;
  // The corner is the middle of the first pixel.
  const place = inMm
    ? ([x, y]) => [...[0, 1].map((k) => corner[k] + (x - 0.5) * mm * o[k] + (y - 0.5) * mm * o[3 + k]), 0]
    : ([x, y]) => [(x * level.columns) / SLIDE.columns, (y * level.rows) / SLIDE.rows];
  const points = shapes.flat().flatMap(place);
  const source = { StudyInstanceUID: study, PatientID: "SYN-SLIDE", PatientName: "SYNTHETIC^SLIDE", SOPClassUID: "1.2.840.10008.5.1.4.1.1.77.1.6", SOPInstanceUID: level.sop, SeriesInstanceUID: `${study}.1`, FrameOfReferenceUID: frameOfReference, TotalPixelMatrixColumns: level.columns, TotalPixelMatrixRows: level.rows };
  const bytes = wasm.writeAnnotations({
    sopInstanceUid: sop, seriesInstanceUid: series, studyInstanceUid: study, seriesNumber: 12, seriesDescription: "Cells", contentCreator: "MODEL^A", contentDate: "20261203", dimensions: inMm ? 3 : 2,
    ...(inMm ? { frameOfReferenceUid: frameOfReference } : {}), groups: groups.map(({ all, ...g }) => ({ ...g, shapes: all.length })), ...more,
  }, [source], inMm ? Float64Array.from(points) : Float32Array.from(points), offsets);
  return { bytes, dots, groups };
}

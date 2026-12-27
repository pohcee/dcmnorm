// The made-up body of three samples: a trunk of ellipsoids in slices, written as DICOM. Nobody was scanned. "organs" has six organs
// and a mass as a segmentation, "plan" the targets and organs of a radiotherapy plan as a structure set, "flow" the blood flow and the transit time
// as a parametric map. The same comes out each time.
import { ROOT, dice, element as el, file } from "./write.js";

const SIZE = 256;
const COUNT = 80;
const PIXEL = 1.5; // mm
const STEP = 4; // mm
const HALF = (SIZE * PIXEL) / 2;
const DATE = "20261226";

// Middle and half axes in mm: x to the patient's left, y to the back, z to the head. A later one lies over those before it.
const TUMOR = { at: [82, -22, 236], r: [15, 14, 16] };
const PARTS = {
  body: { at: [0, 0, 160], r: [165, 112, 1e6], hu: -95 },
  muscle: { at: [0, 2, 160], r: [150, 97, 1e6], hu: 48 },
  belly: { at: [0, -8, 60], r: [128, 74, 150], hu: -85 },
  lungRight: { at: [-76, -4, 226], r: [56, 78, 92], hu: -820 },
  lungLeft: { at: [76, -4, 226], r: [56, 78, 92], hu: -820 },
  heart: { at: [18, -28, 206], r: [52, 44, 46], hu: 130 },
  esophagus: { at: [2, 42, 160], r: [8, 7, 1e6], hu: 30, from: 130 },
  liver: { at: [-58, -10, 112], r: [88, 72, 62], hu: 108 },
  stomach: { at: [48, -38, 112], r: [40, 30, 42], hu: 18 },
  spleen: { at: [106, 32, 118], r: [26, 36, 44], hu: 124 },
  kidneyRight: { at: [-62, 52, 62], r: [25, 21, 46], hu: 168 },
  kidneyLeft: { at: [62, 52, 68], r: [25, 21, 46], hu: 168 },
  aorta: { at: [12, 46, 160], r: [11, 11, 1e6], hu: 210 },
  spine: { at: [0, 76, 160], r: [22, 17, 1e6], hu: 320 },
  cord: { at: [0, 84, 160], r: [7, 6, 1e6], hu: 35 },
  mass: { at: [-88, -22, 122], r: [19, 17, 18], hu: 52 },
};

// Below 1: inside.
const far = ({ at, r, from = -Infinity }, x, y, z) => {
  if (z < from) return Infinity;
  const [u, v, w] = [(x - at[0]) / r[0], (y - at[1]) / r[1], (z - at[2]) / r[2]];
  return Math.sqrt(u * u + v * v + w * w); // Math.hypot takes five times as long
};
// How much of a pixel it fills: its edge is as wide as a pixel.
const share = (part, x, y, z) => Math.min(1, Math.max(0, 0.5 + ((1 - far(part, x, y, z)) * Math.min(part.r[0], part.r[1], part.r[2])) / PIXEL));

// Ribs: bands that go down to the front, in the wall.
function isRib(x, y, z) {
  if (z < 95) return false;
  const wall = Math.sqrt((x / 152) ** 2 + (y / 99) ** 2);
  if (wall < 0.92 || wall > 0.985 || Math.abs(x) < 14) return false;
  return ((z - y * 0.35 + 400) % 26) < 9;
}

const place = (n) => (n + 0.5) * PIXEL - HALF;
const heightOf = (k) => k * STEP;

function slice(k, hasTumor) {
  const random = dice(11 + k);
  const z = heightOf(k);
  const px = new Int16Array(SIZE * SIZE);
  const parts = [...Object.entries(PARTS).filter(([name]) => name !== "mass" || !hasTumor).map(([, part]) => part), ...(hasTumor ? [{ ...TUMOR, hu: 45 }] : [])]
    .filter((part) => Math.abs(z - part.at[2]) < part.r[2] + 2);
  for (let row = 0; row < SIZE; row += 1) {
    for (let column = 0; column < SIZE; column += 1) {
      const [x, y] = [place(column), place(row)];
      let hu = -1000;
      if (far(PARTS.body, x, y, 160) < 1.02) {
        for (const part of parts) {
          if (Math.abs(x - part.at[0]) > part.r[0] + 2 || Math.abs(y - part.at[1]) > part.r[1] + 2) continue;
          const filled = share(part, x, y, z);
          if (filled) hu += (part.hu - hu) * filled;
        }
        if (isRib(x, y, z)) hu = 380;
        hu += (random() + random() - 1) * 28;
      }
      px[row * SIZE + column] = Math.round(hu);
    }
  }
  return new Uint8Array(px.buffer);
}

const NAMES = { organs: "Made-up organs", plan: "Made-up treatment plan", flow: "Made-up perfusion" };
const STUDIES = { organs: 1, plan: 2, flow: 4 }; // 3 is the slide
const uids = (kind) => {
  const study = `${ROOT}.${STUDIES[kind]}`;
  return { study, series: `${study}.1`, frame: `${study}.2`, sop: (k) => `${study}.1.${k + 1}` };
};

function image(wasm, kind, k) {
  const uid = uids(kind);
  const corner = place(0);
  return file(wasm, `CT/${String(k + 1).padStart(3, "0")}.dcm`, [
    el(0x00080008, "CS", ["ORIGINAL", "PRIMARY", "AXIAL"]), el(0x00080016, "UI", "1.2.840.10008.5.1.4.1.1.2"), el(0x00080018, "UI", uid.sop(k)),
    el(0x00080020, "DA", DATE), el(0x00080030, "TM", "100000"), el(0x00080060, "CS", "CT"), el(0x00081030, "LO", NAMES[kind]), el(0x0008103e, "LO", "Made-up slices"),
    el(0x00100010, "PN", "DEMO^NOBODY"), el(0x00100020, "LO", "DEMO-1"), el(0x00180050, "DS", String(STEP)), el(0x00180060, "DS", null), el(0x00185100, "CS", "HFS"),
    el(0x0020000d, "UI", uid.study), el(0x0020000e, "UI", uid.series), el(0x00200011, "IS", "1"), el(0x00200013, "IS", String(k + 1)),
    el(0x00200032, "DS", [corner, corner, heightOf(k)].map(String)), el(0x00200037, "DS", ["1", "0", "0", "0", "1", "0"]), el(0x00200052, "UI", uid.frame),
    el(0x00280002, "US", 1), el(0x00280004, "CS", "MONOCHROME2"), el(0x00280010, "US", SIZE), el(0x00280011, "US", SIZE), el(0x00280030, "DS", [String(PIXEL), String(PIXEL)]),
    el(0x00280100, "US", 16), el(0x00280101, "US", 16), el(0x00280102, "US", 15), el(0x00280103, "US", 1), el(0x00280301, "CS", "NO"),
    el(0x00281050, "DS", "50"), el(0x00281051, "DS", "400"), el(0x00281052, "DS", "0"), el(0x00281053, "DS", "1"), el(0x7fe00010, "OW", slice(k, kind === "plan")),
  ]);
}

const sources = (kind) => Array.from({ length: COUNT }, (_, k) => ({
  SOPClassUID: "1.2.840.10008.5.1.4.1.1.2", SOPInstanceUID: uids(kind).sop(k), StudyInstanceUID: uids(kind).study, SeriesInstanceUID: uids(kind).series, FrameOfReferenceUID: uids(kind).frame,
  Rows: SIZE, Columns: SIZE, PatientID: "DEMO-1", PatientName: "DEMO^NOBODY", StudyDate: DATE, StudyDescription: NAMES[kind],
  ImagePositionPatient: [place(0), place(0), heightOf(k)], ImageOrientationPatient: [1, 0, 0, 0, 1, 0], PixelSpacing: [PIXEL, PIXEL], SliceThickness: STEP,
}));

const code = (codeValue, codeMeaning) => ({ codeValue, codingSchemeDesignator: "SCT", codeMeaning });
const ORGAN = code("91723000", "Anatomical Structure");
const { lungRight, lungLeft, heart, liver, spleen, kidneyRight, kidneyLeft, mass, esophagus, cord, stomach } = PARTS;
const inside = (part, ...p) => far(part, ...p) < 1;
// What a segment is of a point: the parts, less what lies over them.
const SEGMENTS = [
  { label: "Liver", color: "#d98a5b", category: ORGAN, type: code("10200004", "Liver"), parts: [liver], has: (...p) => inside(liver, ...p) && ![stomach, kidneyRight].some((part) => inside(part, ...p)) },
  { label: "Spleen", color: "#9d6bd1", category: ORGAN, type: code("78961009", "Spleen"), parts: [spleen], has: (...p) => inside(spleen, ...p) && !inside(kidneyLeft, ...p) },
  { label: "Kidneys", color: "#f2c14e", category: ORGAN, type: code("64033007", "Kidney"), laterality: "B", parts: [kidneyRight, kidneyLeft], has: (...p) => inside(kidneyRight, ...p) || inside(kidneyLeft, ...p) },
  { label: "Lungs", color: "#5db7de", category: ORGAN, type: code("39607008", "Lung"), laterality: "B", parts: [lungRight, lungLeft], has: (...p) => (inside(lungRight, ...p) || inside(lungLeft, ...p)) && ![heart, liver, stomach, spleen].some((part) => inside(part, ...p)) },
  { label: "Heart", color: "#e4572e", category: ORGAN, type: code("80891009", "Heart"), parts: [heart], has: (...p) => inside(heart, ...p) && ![liver, stomach].some((part) => inside(part, ...p)) },
  { label: "Mass", color: "#3ddc84", category: code("49755003", "Morphologically Abnormal Structure"), type: code("4147007", "Mass"), parts: [mass], has: (...p) => inside(mass, ...p) },
];

function organs(wasm) {
  const uid = uids("organs");
  const frames = [];
  SEGMENTS.forEach(({ has, parts }, i) => {
    const near = (n, axis) => parts.some(({ at, r }) => Math.abs(n - at[axis]) <= r[axis]);
    for (let k = 0; k < COUNT; k += 1) {
      const z = heightOf(k);
      if (!near(z, 2)) continue;
      const data = new Uint8Array(SIZE * SIZE);
      for (let row = 0; row < SIZE; row += 1) {
        const y = place(row);
        if (!near(y, 1)) continue;
        for (let column = 0; column < SIZE; column += 1) if (has(place(column), y, z)) data[row * SIZE + column] = 1;
      }
      if (data.includes(1)) frames.push({ segment: i + 1, plane: k, data });
    }
  });
  const data = new Uint8Array(frames.length * SIZE * SIZE);
  frames.forEach((frame, i) => data.set(frame.data, i * SIZE * SIZE));
  return wasm.writeSegmentation({
    type: "binary", layout: "planes", studyInstanceUid: uid.study, seriesInstanceUid: `${uid.study}.3`, sopInstanceUid: `${uid.study}.3.1`, seriesNumber: 2, seriesDescription: "Organs", contentLabel: "ORGANS",
    contentCreator: "DEMO^NOBODY", contentDate: DATE, contentTime: "110000", frameOfReferenceUid: uid.frame,
    segments: SEGMENTS.map(({ has, parts, ...segment }, i) => ({ ...segment, number: i + 1 })), planes: Array.from({ length: COUNT }, (_, source) => ({ source })),
    frames: { segment: frames.map((frame) => frame.segment), plane: frames.map((frame) => frame.plane) },
  }, sources("organs"), data);
}

const grown = (part, mm) => ({ ...part, r: part.r.map((r) => r + mm) });
const ROIS = [
  { label: "GTV", color: "#ff3b30", interpretedType: "GTV", part: TUMOR },
  { label: "CTV", color: "#ff9f0a", interpretedType: "CTV", part: grown(TUMOR, 6) },
  { label: "PTV", color: "#30d5f2", interpretedType: "PTV", part: grown(TUMOR, 12) },
  { label: "Heart", color: "#ff7ab6", interpretedType: "ORGAN", part: heart, under: [liver, stomach] },
  { label: "Lung L", color: "#7ddc6f", interpretedType: "ORGAN", part: lungLeft, under: [heart, spleen, stomach, liver] },
  { label: "Esophagus", color: "#c7a0ff", interpretedType: "ORGAN", part: esophagus },
  { label: "Spinal cord", color: "#ffe066", interpretedType: "ORGAN", part: cord },
];

// The line around a part on a slice: its ellipse, drawn in to where something else lies over it.
function line({ part, under = [] }, z) {
  const [cx, cy] = part.at;
  if (far(part, cx, cy, z) >= 1) return null;
  const isIn = (x, y) => inside(part, x, y, z) && !under.some((other) => inside(other, x, y, z));
  if (!isIn(cx, cy)) return null;
  return Array.from({ length: 120 }, (_, i) => {
    const [dx, dy] = [Math.cos((i * Math.PI) / 60), Math.sin((i * Math.PI) / 60)];
    let long = 0;
    while (isIn(cx + (long + 0.25) * dx, cy + (long + 0.25) * dy)) long += 0.25;
    return [cx + long * dx, cy + long * dy, z];
  });
}

function plan(wasm) {
  const uid = uids("plan");
  const lines = ROIS.flatMap((roi, i) => Array.from({ length: COUNT }, (_, k) => ({ roi: i + 1, source: k, points: line(roi, heightOf(k)) }))).filter((l) => l.points);
  const offsets = new Uint32Array(lines.length + 1);
  lines.forEach((l, i) => (offsets[i + 1] = offsets[i] + l.points.length));
  return wasm.writeStructureSet({
    studyInstanceUid: uid.study, seriesInstanceUid: `${uid.study}.3`, sopInstanceUid: `${uid.study}.3.1`, seriesNumber: 2, seriesDescription: "Plan contours", contentLabel: "PLAN", structureSetName: "Plan",
    contentCreator: "DEMO^NOBODY", contentDate: DATE, contentTime: "110000", frameOfReferenceUid: uid.frame,
    rois: ROIS.map(({ part, under, ...roi }, i) => ({ ...roi, number: i + 1 })), contours: { roi: lines.map((l) => l.roi), source: lines.map((l) => l.source) },
  }, sources("plan"), Float64Array.from(lines.flatMap((l) => l.points.flat())), offsets);
}

// Blood flow and mean transit time of the organs, those that lie over others first. What is none of them has no value.
const FLOWS = [
  { part: mass, flow: (d) => 25 + 95 * d ** 3, time: 11 }, // hardly any in its middle
  { part: kidneyRight, flow: () => 260, time: 4 }, { part: kidneyLeft, flow: () => 260, time: 4 },
  { part: stomach, flow: () => 38, time: 8 }, { part: spleen, flow: () => 160, time: 5 }, { part: liver, flow: () => 95, time: 9 },
];
const COARSE = 2; // pixels of the image in one of the map, each way

function flow(wasm) {
  const uid = uids("flow");
  const size = SIZE / COARSE;
  const random = dice(5);
  const planes = Array.from({ length: COUNT }, (_, k) => k).filter((k) => FLOWS.some(({ part: { at, r } }) => Math.abs(heightOf(k) - at[2]) < r[2]));
  const values = new Float32Array(planes.length * size * size * 2).fill(NaN);
  planes.forEach((k, plane) => {
    for (let i = 0; i < size * size; i += 1) {
      const at = [((i % size) + 0.5) * COARSE * PIXEL - HALF, (Math.floor(i / size) + 0.5) * COARSE * PIXEL - HALF, heightOf(k)];
      const organ = FLOWS.find(({ part }) => inside(part, ...at));
      if (!organ) continue;
      const noise = 1 + (random() + random() - 1) * 0.12;
      values[plane * size * size + i] = organ.flow(far(organ.part, ...at)) * noise;
      values[(planes.length + plane) * size * size + i] = organ.time / noise;
    }
  });
  const corner = 0.5 * COARSE * PIXEL - HALF;
  const each = (from) => planes.map((_, i) => from + i);
  const unit = (codeValue, codeMeaning) => ({ codeValue, codingSchemeDesignator: "UCUM", codeMeaning });
  return wasm.writeParametricMap({
    layout: "planes", rows: size, columns: size, pixelSpacing: [PIXEL * COARSE, PIXEL * COARSE], sliceThickness: STEP, studyInstanceUid: uid.study, seriesInstanceUid: `${uid.study}.3`,
    sopInstanceUid: `${uid.study}.3.1`, seriesNumber: 2, seriesDescription: "Perfusion maps", contentLabel: "PERFUSION", contentCreator: "DEMO^NOBODY", contentDate: DATE, contentTime: "110000",
    frameOfReferenceUid: uid.frame,
    maps: [
      { name: "Blood flow", unit: unit("mL/min/(100.g)", "mL/min/100 g"), range: [0, 300], frames: each(0) },
      { name: "Mean transit time", unit: unit("s", "s"), range: [0, 12], frames: each(planes.length) },
    ],
    planes: planes.map((k) => ({ position: [corner, corner, heightOf(k)], orientation: [1, 0, 0, 0, 1, 0] })),
    frames: { plane: [...each(0), ...each(0)], source: [...planes, ...planes] },
  }, sources("flow"), values);
}

const OBJECTS = { organs, plan, flow };

/** kind: "organs" | "plan" | "flow" -> [{name, bytes}] */
export function makeBody(wasm, kind) {
  return [
    ...Array.from({ length: COUNT }, (_, k) => image(wasm, kind, k)),
    { name: `${kind}.dcm`, bytes: OBJECTS[kind](wasm) },
  ];
}

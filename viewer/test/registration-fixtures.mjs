// Synthetic current and prior studies for the registration tests: a body along the patient's axis (legs, abdomen, chest,
// head) as a CT, MR or PET would show it, seen through a known rigid transform. No real person, no real anatomy.
//
//   bodyVolume(modality, grid, transform?) -> {samples, width, height, depth, ...}: a RegistrationVolume
//   kneeVolume(grid, {side, even, mixed, size, noisy, coil, spot, modality}, transform?) -> the same of one knee about its own middle
//   bodyFiles(wasm, {volume, patientId, study, series, date, ...}) -> [{path, bytes, sop}]: the same as DICOM, a file a slice
//   transform(degrees, mm, centre?), errorMm(a, b, at)
//   matchUntimed(wasm, fixed, moving, opts) -> matchVolumes' answer, however slow the machine is
//   untimedHandler(createRegistrationHandler(env)) -> the same for the registration worker's handler
import { matchVolumes } from "../src/core/decode/registration-match.js";

export const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

/** Rotation by Euler angles (degrees, Rz * Ry * Rx) about `c`, then a translation by `t`: row-major. */
export function transform([a, b, g], t, c = [0, 0, 0]) {
  const [x, y, z] = [a, b, g].map((d) => (d * Math.PI) / 180);
  const [sx, cx, sy, cy, sz, cz] = [Math.sin(x), Math.cos(x), Math.sin(y), Math.cos(y), Math.sin(z), Math.cos(z)];
  const r = [
    [cz * cy, cz * sy * sx - sz * cx, cz * sy * cx + sz * sx],
    [sz * cy, sz * sy * sx + cz * cx, sz * sy * cx - cz * sx],
    [-sy, cy * sx, cy * cx],
  ];
  return [...r.flatMap((row, i) => [...row, c[i] - (row[0] * c[0] + row[1] * c[1] + row[2] * c[2]) + t[i]]), 0, 0, 0, 1];
}

// What the product does when its 20 s run out is right (poor, not aligned), and it would fail a test of a pair that matches and
// pass one of a pair that doesn't. So a test that judges an answer gives the registration an hour.
const UNTIMED = { timeLimitMs: 3600000 };

export const matchUntimed = (wasm, fixed, moving, opts) => matchVolumes(wasm, fixed, moving, { ...UNTIMED, ...opts });

export const untimedHandler = (handler) => ({ ...handler, handle: (op, msg) => handler.handle(op, op === "register" ? { ...msg, ...UNTIMED } : msg) });

const apply = (m, [x, y, z]) => [0, 1, 2].map((i) => m[i * 4] * x + m[i * 4 + 1] * y + m[i * 4 + 2] * z + m[i * 4 + 3]);

/** How far apart two transforms put the points around `at`, mm (the largest). */
export function errorMm(a, b, at = [0, 0, 60]) {
  const corners = [-1, 1].flatMap((i) => [-1, 1].flatMap((j) => [-1, 1].map((k) => [at[0] + 80 * i, at[1] + 60 * j, at[2] + 60 * k])));
  return Math.max(...corners.map((p) => Math.hypot(...apply(a, p).map((v, i) => v - apply(b, p)[i]))));
}

const soft = (q, scale) => Math.min(1, Math.max(0, 0.5 - ((Math.sqrt(q) - 1) * scale) / 2));
const ball = (p, c, r) => soft(p.reduce((s, v, i) => s + ((v - c[i]) / r[i]) ** 2, 0), Math.min(...r));

function noise(index) {
  let x = Math.imul(index ^ (index >>> 15), 0x2c1b3c6d);
  x = Math.imul(x ^ (x >>> 12), 0x297a2d39);
  return ((x ^ (x >>> 15)) >>> 0) / 0x7fffffff - 1;
}

// What is at a patient point (mm): legs below -260, then abdomen, chest, and the head above 250.
function tissues(p) {
  const [x, y, z] = p;
  if (z > 250) {
    const body = ball(p, [0, 10, 330], [75, 95, 120]);
    return { body, lung: 0, bone: Math.max(0, ball(p, [0, 10, 330], [73, 93, 118]) - ball(p, [0, 10, 330], [66, 86, 110])), organ: -ball(p, [12, 0, 340], [12, 30, 20]) };
  }
  if (z <= -260) {
    const a = 62 + (z + 260) * 0.06;
    const leg = (at) => soft(((x - at) / a) ** 2 + (y / a) ** 2, a);
    const femur = (at) => soft(((x - at) / 17) ** 2 + (y / 17) ** 2, 17);
    return { body: leg(80) + leg(-80), lung: 0, bone: femur(80) + femur(-80), organ: 0 };
  }
  const w = 165 + 15 * Math.sin(z / 60);
  const h = 105 + 8 * Math.cos(z / 45);
  const rim = Math.hypot(x / w, y / h);
  const rib = z > -20 && rim > 0.88 && rim < 0.95 && Math.cos((z + 20 * Math.sin(Math.atan2(y, x))) / 4.2) > 0.4 ? 1 : 0;
  return {
    body: soft((x / w) ** 2 + (y / h) ** 2, h),
    lung: Math.min(1, ball(p, [78, 0, 110], [48, 60, 105]) + ball(p, [-74, -4, 105], [54, 64, 112])),
    bone: Math.min(1, soft((x / 17) ** 2 + ((y - 72) / 15) ** 2, 15) * (0.55 + 0.45 * Math.cos(z / 4.6)) + rib),
    organ: ball(p, [-65, 0, -20], [75, 60, 55]) + ball(p, [80, 40, -60], [28, 28, 50]) + ball(p, [10, -30, 60], [50, 40, 55]),
  };
}

const VALUE = {
  // HU, with a table under the patient.
  CT(p, i) {
    const t = tissues(p);
    if (t.body < 0.5 && Math.abs(p[0]) < 200 && p[1] > 118 && p[1] < 130) return 300;
    return -1000 + t.body * 1040 - t.lung * 850 + t.bone * 700 + t.organ * 35 + 12 * noise(i);
  },
  MR(p, i) {
    const t = tissues(p);
    return Math.max(0, (t.body * 400 - t.lung * 350 - t.bone * 250 + t.organ * 130) * (1 + 0.2 * Math.sin(p[0] / 150)) + 10 * noise(i));
  },
  PT(p, i) {
    const t = tissues(p);
    return Math.max(0, t.body * 1000 - t.lung * 600 + t.organ * 900 + 30 * noise(i));
  },
};

const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

/**
 * One series as a page holds it. grid: {cols, rows, slices, spacing (mm, in plane), rowSpacing? (mm, from row to row, when
 * it isn't `spacing`), step (mm, slice to slice), centre [x, y, z], rowDir?, colDir?, tilt? (mm along the columns from slice
 * to slice: a gantry tilt)}; `seen` is the patient's own movement: the moving -> fixed transform of what is made with it.
 */
export function bodyVolume(modality, grid, seen = IDENTITY) {
  const { cols, rows, slices, spacing, step, centre, rowSpacing = spacing, rowDir = [1, 0, 0], colDir = [0, 1, 0], tilt = 0 } = grid;
  const normal = cross(rowDir, colDir);
  const along = normal.map((n, i) => n * step + colDir[i] * tilt);
  const origin = centre.map((c, i) => c - ((cols - 1) * spacing * rowDir[i] + (rows - 1) * rowSpacing * colDir[i] + (slices - 1) * along[i]) / 2);
  const value = grid.value || VALUE[modality];
  const samples = new Int16Array(cols * rows * slices);
  const positions = [];
  let i = 0;
  for (let k = 0; k < slices; k += 1) {
    const o = origin.map((v, a) => v + k * along[a]);
    positions.push(...o);
    for (let r = 0; r < rows; r += 1) {
      for (let c = 0; c < cols; c += 1) {
        samples[i] = Math.round(value(apply(seen, o.map((v, a) => v + c * spacing * rowDir[a] + r * rowSpacing * colDir[a])), i));
        i += 1;
      }
    }
  }
  return { samples, width: cols, height: rows, depth: slices, rowSpacingMm: rowSpacing, colSpacingMm: spacing, rowDir, colDir, positions, rescaleSlope: 1, rescaleIntercept: 0, modality, showsSide: modality === "CT" || modality === "PT" };
}

// One knee about its own middle, y to the back: the inner condyle and the inner half of the calf are the bigger ones, the fibula
// is outside. `side` 1 or -1; `even`: the two halves are alike.
function knee([px, y, z], side, even) {
  const x = px * side;
  const inner = even ? [22, 21] : [25, 25];
  const outer = even ? [22, 21] : [20, 17];
  const rod = (at, r, low, high) => soft(((x - at[0]) / r) ** 2 + ((y - at[1]) / r) ** 2, r) * Math.min(1, Math.max(0, (z - low) / 4)) * Math.min(1, Math.max(0, (high - z) / 4));
  const bones = [
    rod([0, 0], 14, 15, 400), ball([x, y, z], [inner[0], 4, 12], [inner[1], 28, 22]), ball([x, y, z], [-outer[0], 2, 14], [outer[1], 24, 19]),
    ball([x, y, z], [0, 2, -22], [41, 25, 13]), rod([0, 0], 13, -400, -28), ball([x, y, z], [even ? 0 : -7, -42, 16], [17, 9, 19]), even ? 0 : rod([-33, 18], 7, -400, -30),
  ];
  const calf = (at, r) => ball([x, y, z], [at, 34, -75], [r, 18, 50]);
  return {
    body: soft((x / (60 + 0.06 * z)) ** 2 + (y / (62 + 0.06 * z)) ** 2, 60),
    bone: Math.min(1, bones.reduce((a, b) => a + b, 0)),
    muscle: even ? calf(20, 20) + calf(-20, 20) : calf(21, 25) + 0.6 * calf(-22, 17),
  };
}

/**
 * even: the knee's halves are alike. mixed: the knee averaged with its mirror image, that much of it (0.5: alike). size: how many
 * times as large (1.7: about a hip). noisy: the noise's standard deviation over the soft tissue's value, in the air too, as a
 * magnitude image has it. coil: how much brighter it is 60 mm to the left, and darker to the right, whichever knee it is. spot: that much brighter at x = 60 mm, which falls off over 25 mm. modality: MR or CT.
 */
export function kneeVolume(grid, { side, even = false, mixed = 0, size = 1, noisy = 0, coil = 0, spot = 0, modality = "MR" }, seen = IDENTITY) {
  const clean = (p, at) => {
    const t = knee(p.map((v) => v / size), at, even);
    return modality === "CT" ? t.body * 950 + t.bone * 900 + t.muscle * 110 : t.body * 350 + t.bone * 300 - t.muscle * 150;
  };
  const value = (p, i) => {
    const shown = ((1 - mixed) * clean(p, side) + (mixed ? mixed * clean(p, -side) : 0)) * (1 + (coil * p[0]) / 60) * (1 + spot * Math.exp(-((p[0] - 60) ** 2 + p[1] ** 2 + p[2] ** 2) / (2 * 25 ** 2)));
    if (modality === "CT") return shown - 1000 + 12 * noise(i);
    if (!noisy) return Math.max(0, shown + 10 * noise(i));
    // Three evenly spread numbers make about a normal one.
    const some = (from) => 350 * noisy * (noise(from) + noise(from + 1e8) + noise(from + 2e8));
    return Math.hypot(shown + some(i + 1), some(i + 3e8));
  };
  return bodyVolume(modality, { ...grid, value }, seen);
}

/** The volume with its scanner's coordinates moved by `offset` mm: where the table's zero is says nothing of the patient. */
export function placed(volume, offset) {
  return { ...volume, positions: volume.positions.map((v, i) => v + offset[i % 3]) };
}

const el = (tag, vr, value) => ({ tag, vr, value });
const SOP_CLASS = { CT: "1.2.840.10008.5.1.4.1.1.2", MR: "1.2.840.10008.5.1.4.1.1.4", PT: "1.2.840.10008.5.1.4.1.1.128" };

/**
 * A volume as DICOM files, one a slice. `stored(k)`: {slope, intercept} of slice k (default 1 and -1024 for CT, else 0).
 * `more`: elements added to (or put in place of) each file's.
 */
export function bodyFiles(wasm, { volume, study, series, frame = `${study}.99`, patientId = "SYN-R", patientName = "SYNTHETIC^REGISTERED", date = "20261101", seriesNumber = 1, stored, more = [] }) {
  const { width, height, depth, positions, modality } = volume;
  const plane = width * height;
  const values = stored || (() => ({ slope: 1, intercept: modality === "CT" ? -1024 : 0 }));
  return Array.from({ length: depth }, (_, k) => {
    const { slope, intercept } = values(k);
    const pixels = Int16Array.from(volume.samples.subarray(k * plane, (k + 1) * plane), (v) => Math.round((v - intercept) / slope));
    const sop = `${series}.${k + 1}`;
    const ds = (list) => list.map((v) => String(Math.round(v * 1e6) / 1e6));
    const elements = [
      el(0x00080016, "UI", SOP_CLASS[modality]), el(0x00080018, "UI", sop), el(0x00080020, "DA", date), el(0x00080030, "TM", "101500"),
      el(0x00080060, "CS", modality), el(0x00081030, "LO", `${modality} SYNTHETIC ${date}`), el(0x0008103e, "LO", `Body ${modality}`),
      el(0x00100010, "PN", patientName), el(0x00100020, "LO", patientId), el(0x00100030, "DA", "19700101"), el(0x00100040, "CS", "O"),
      el(0x0020000d, "UI", study), el(0x0020000e, "UI", series), el(0x00200011, "IS", String(seriesNumber)), el(0x00200013, "IS", String(k + 1)),
      el(0x00200032, "DS", ds(positions.slice(3 * k, 3 * k + 3))), el(0x00200037, "DS", ds([...volume.rowDir, ...volume.colDir])), el(0x00200052, "UI", frame),
      el(0x00280002, "US", 1), el(0x00280004, "CS", "MONOCHROME2"), el(0x00280010, "US", height), el(0x00280011, "US", width),
      el(0x00280030, "DS", ds([volume.rowSpacingMm, volume.colSpacingMm])), el(0x00280100, "US", 16), el(0x00280101, "US", 16), el(0x00280102, "US", 15),
      el(0x00280103, "US", 1), el(0x00281050, "DS", "40"), el(0x00281051, "DS", "400"), el(0x00281052, "DS", String(intercept)), el(0x00281053, "DS", String(slope)),
      el(0x7fe00010, "OW", new Uint8Array(pixels.buffer)),
    ].filter((e) => !more.some((m) => m.tag === e.tag)).concat(more).filter((e) => e.value !== undefined);
    const dataset = elements.sort((a, b) => a.tag - b.tag);
    const document = { transferSyntaxUid: "1.2.840.10008.1.2.1", pixelDataElementOffset: null, fileMeta: [], dataset };
    return { path: `${series}/I${String(k + 1).padStart(4, "0")}`, bytes: wasm.datasetWrite(document, {}), sop };
  });
}

/** A volume as one Enhanced CT file, a frame a slice, with its geometry in the functional groups. */
export function bodyEnhancedFile(wasm, { volume, ...study }) {
  const { width, height, depth } = volume;
  const ds = (list) => list.map((v) => String(Math.round(v * 1e6) / 1e6));
  const shared = [
    el(0x00209116, "SQ", [[el(0x00200037, "DS", ds([...volume.rowDir, ...volume.colDir]))]]),
    el(0x00289110, "SQ", [[el(0x00280030, "DS", ds([volume.rowSpacingMm, volume.colSpacingMm]))]]),
    el(0x00289145, "SQ", [[el(0x00281052, "DS", "0"), el(0x00281053, "DS", "1"), el(0x00281054, "LO", "HU")]]),
  ];
  const perFrame = Array.from({ length: depth }, (_, k) => [el(0x00209113, "SQ", [[el(0x00200032, "DS", ds(volume.positions.slice(3 * k, 3 * k + 3)))]])]);
  const gone = [0x00200032, 0x00200037, 0x00280030, 0x00281052, 0x00281053].map((tag) => el(tag, "DS", undefined));
  const more = [
    el(0x00080016, "UI", "1.2.840.10008.5.1.4.1.1.2.1"), el(0x00280008, "IS", String(depth)), ...gone,
    el(0x52009229, "SQ", [shared]), el(0x52009230, "SQ", perFrame), el(0x7fe00010, "OW", new Uint8Array(volume.samples.slice(0, width * height * depth).buffer)),
  ];
  return bodyFiles(wasm, { ...study, volume: { ...volume, depth: 1 }, more })[0];
}

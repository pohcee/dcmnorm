// What registration.mjs and registration-parity.mjs share: synthetic series seen through known
// rigid transforms, as samples and as DICOM files, and the checks on them. Matrices are
// row-major, moving -> fixed.

import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import init, { writeJson } from "../pkg/dcmnorm_wasm.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** The instance's exports (its memory). */
export const wasm = await init({ module_or_path: fs.readFileSync(path.join(__dirname, "..", "pkg", "dcmnorm_wasm_bg.wasm")) });

export const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
// No time limit that a loaded machine could reach: it would make the results differ.
export const UNTIMED = { timeLimitMs: 3600000 };

// ---------------------------------------------------------------------------------------------
// Geometry
// ---------------------------------------------------------------------------------------------

/** Rotation by Euler angles (degrees, Rz * Ry * Rx) about `c`, then a translation by `t`. */
export function rigid(degrees, t, c) {
  const [a, b, g] = degrees.map((d) => (d * Math.PI) / 180);
  const [sx, cx, sy, cy, sz, cz] = [Math.sin(a), Math.cos(a), Math.sin(b), Math.cos(b), Math.sin(g), Math.cos(g)];
  const r = [
    cz * cy, cz * sy * sx - sz * cx, cz * sy * cx + sz * sx,
    sz * cy, sz * sy * sx + cz * cx, sz * sy * cx - cz * sx,
    -sy, cy * sx, cy * cx,
  ];
  const m = [...IDENTITY];
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) m[i * 4 + j] = r[i * 3 + j];
    m[i * 4 + 3] = c[i] - (r[i * 3] * c[0] + r[i * 3 + 1] * c[1] + r[i * 3 + 2] * c[2]) + t[i];
  }
  return m;
}

function apply(m, x, y, z) {
  return [0, 1, 2].map((i) => m[i * 4] * x + m[i * 4 + 1] * y + m[i * 4 + 2] * z + m[i * 4 + 3]);
}

/** How far apart two transforms put the torso's landmarks (mm, the largest), and their rotations (degrees). */
export function difference(a, b) {
  const landmarks = [[0, 0, 0], [75, 0, 40], [-70, -5, 50], [-60, 5, -50], [0, 70, 20], [120, -40, -30]];
  const mm = Math.max(...landmarks.map((p) => {
    const [u, v] = [apply(a, ...p), apply(b, ...p)];
    return Math.hypot(u[0] - v[0], u[1] - v[1], u[2] - v[2]);
  }));
  // |Ra - Rb| (Frobenius) = 2 sqrt(2) sin(angle / 2): exact, and precise near 0 where acos isn't.
  let sum = 0;
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) sum += (a[i * 4 + j] - b[i * 4 + j]) ** 2;
  return { mm, degrees: (2 * Math.asin(Math.min(1, Math.sqrt(sum / 8))) * 180) / Math.PI };
}

// ---------------------------------------------------------------------------------------------
// Anatomy
// ---------------------------------------------------------------------------------------------

const soft = (q, scale) => Math.min(1, Math.max(0, 0.5 - ((Math.sqrt(q) - 1) * scale) / 2));

/** Deterministic noise in [-1, 1]. */
function noise(index) {
  let x = Math.imul(index ^ (index >>> 15), 0x2c1b3c6d);
  x = Math.imul(x ^ (x >>> 12), 0x297a2d39);
  return ((x ^ (x >>> 15)) >>> 0) / 0x7fffffff - 1;
}

/** Body ellipse, two unequal lungs, spine, liver; where each of them is at a fixed patient point (mm). */
function tissues(x, y, z) {
  const body = soft((x / 150) ** 2 + (y / 100) ** 2, 100);
  const lungL = soft(((x - 75) / 45) ** 2 + (y / 55) ** 2 + ((z - 40) / 80) ** 2, 45);
  const lungR = soft(((x + 70) / 52) ** 2 + ((y + 5) / 60) ** 2 + ((z - 50) / 90) ** 2, 52);
  return {
    body,
    lung: Math.min(1, lungL + lungR) * body,
    spine: soft((x / 16) ** 2 + ((y - 70) / 14) ** 2, 14) * (0.6 + 0.4 * Math.cos(z / 4.5)),
    liver: soft(((x + 60) / 70) ** 2 + ((y - 5) / 55) ** 2 + ((z + 50) / 50) ** 2, 50) * (1 - lungR),
  };
}

const CONTRAST = {
  // HU, with a table under the patient.
  CT(x, y, z, index) {
    const t = tissues(x, y, z);
    if (t.body < 0.5 && Math.abs(x) < 200 && y > 115 && y < 127) return 300;
    return -1000 + t.body * 1040 - t.lung * 880 + t.spine * 700 + t.liver * 25 + 8 * noise(index);
  },
  // Arbitrary units, a bias field, air at 0.
  MR(x, y, z, index) {
    const t = tissues(x, y, z);
    const v = t.body * 380 - t.lung * 340 + t.liver * 160 + t.spine * 250;
    return Math.max(0, v * (1 + 0.2 * Math.sin(x / 150) + 0.1 * (y / 120)) + 10 * noise(index));
  },
  // Three balls that are no torso.
  BALLS(x, y, z, index) {
    const ball = (cx, cy, cz, r) => soft(((x - cx) / r) ** 2 + ((y - cy) / r) ** 2 + ((z - cz) / r) ** 2, r);
    const inside = Math.min(1, ball(-60, 30, -60, 45) + ball(20, -30, 10, 60) + ball(50, 40, 80, 30));
    return -1000 + inside * 1040 + 8 * noise(index);
  },
  AIR: () => -1000,
};

/**
 * One series: `volume` as a page holds it (samples and geometry), `files()` the same as DICOM.
 * `grid`: cols, rows, slices, spacing [row, col], sliceSpacing, center, orientation; `step`
 * overrides the slice to slice step (a sheared stack).
 */
export function series(contrast, modality, grid, transform = IDENTITY) {
  const { cols, rows, slices, spacing, sliceSpacing, center, orientation = [1, 0, 0, 0, 1, 0], signed = true, slope = 1, intercept = 0 } = grid;
  const [rowDir, colDir] = [orientation.slice(0, 3), orientation.slice(3)];
  const normal = [
    rowDir[1] * colDir[2] - rowDir[2] * colDir[1],
    rowDir[2] * colDir[0] - rowDir[0] * colDir[2],
    rowDir[0] * colDir[1] - rowDir[1] * colDir[0],
  ];
  const step = grid.step ?? normal.map((n) => n * sliceSpacing);
  const origin = [0, 1, 2].map((a) =>
    center[a] - (rowDir[a] * (cols - 1) * spacing[1] + colDir[a] * (rows - 1) * spacing[0] + step[a] * (slices - 1)) / 2);
  const samples = new (signed ? Int16Array : Uint16Array)(cols * rows * slices);
  const value = CONTRAST[contrast];
  const positions = [];
  let i = 0;
  for (let k = 0; k < slices; k++) {
    const o = origin.map((v, a) => v + k * step[a]);
    positions.push(o);
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const [u, v] = [c * spacing[1], r * spacing[0]];
        const x = o[0] + rowDir[0] * u + colDir[0] * v;
        const y = o[1] + rowDir[1] * u + colDir[1] * v;
        const z = o[2] + rowDir[2] * u + colDir[2] * v;
        const p = transform === IDENTITY ? [x, y, z] : apply(transform, x, y, z);
        samples[i] = Math.round((value(p[0], p[1], p[2], i) - intercept) / slope);
        i++;
      }
    }
  }
  const volume = {
    samples, width: cols, height: rows, depth: slices, rowSpacingMm: spacing[0], colSpacingMm: spacing[1],
    sliceSpacingMm: sliceSpacing, origin, rowDir, colDir, normalDir: normal, rescaleSlope: slope, rescaleIntercept: intercept, modality,
  };
  if (grid.step) volume.positions = positions.flat();
  const plane = cols * rows;
  const files = () => positions.map((position, k) => {
    const pixels = Buffer.from(samples.buffer, k * plane * 2, plane * 2);
    return writeJson(JSON.stringify({
      "00080016": { vr: "UI", Value: ["1.2.840.10008.5.1.4.1.1.2"] },
      "00080018": { vr: "UI", Value: [`2.25.9001.${k + 1}`] },
      "00080060": { vr: "CS", Value: [modality] },
      "0020000D": { vr: "UI", Value: ["2.25.9002"] },
      "0020000E": { vr: "UI", Value: ["2.25.9001"] },
      "00200032": { vr: "DS", Value: position },
      "00200037": { vr: "DS", Value: orientation },
      "00280002": { vr: "US", Value: [1] },
      "00280004": { vr: "CS", Value: ["MONOCHROME2"] },
      "00280010": { vr: "US", Value: [rows] },
      "00280011": { vr: "US", Value: [cols] },
      "00280030": { vr: "DS", Value: spacing },
      "00280100": { vr: "US", Value: [16] },
      "00280101": { vr: "US", Value: [16] },
      "00280102": { vr: "US", Value: [15] },
      "00280103": { vr: "US", Value: [signed ? 1 : 0] },
      "00281052": { vr: "DS", Value: [intercept] },
      "00281053": { vr: "DS", Value: [slope] },
      "7FE00010": { vr: "OW", InlineBinary: pixels.toString("base64") },
    }), { format: "standard" });
  });
  return { volume, files };
}

export const CT_FIXED = { cols: 128, rows: 112, slices: 60, spacing: [3, 3], sliceSpacing: 4, center: [0, 10, 0], intercept: -1024 };
export const CT_MOVING = { cols: 120, rows: 120, slices: 70, spacing: [3.2, 3.2], sliceSpacing: 3.5, center: [5, 20, 15], intercept: -1024 };
export const MR_FIXED = { cols: 120, rows: 100, slices: 48, spacing: [3, 3], sliceSpacing: 5, center: [0, 0, 0], signed: false, slope: 0.25 };
// Coronal, head first.
export const MR_MOVING = { cols: 110, rows: 90, slices: 60, spacing: [3, 3.4], sliceSpacing: 4, center: [5, 5, 10], orientation: [1, 0, 0, 0, 0, -1], signed: false, slope: 0.5 };
export const TRUTH = rigid([2.3, -1.7, 5.2], [11, -9, 27], [5, 15, 0]);

// ---------------------------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------------------------

/** What a call threw; fails when it returned. */
export function thrown(call, what) {
  try {
    call();
  } catch (error) {
    return error;
  }
  return assert.fail(`${what}: nothing was thrown`);
}

export function caught(promise, what) {
  return promise.then(() => assert.fail(`${what}: did not reject`), (error) => error);
}

/** `error` is an Error with this code and, where the native library has one, its message. */
export function assertCoded(error, code, message, what) {
  assert.ok(error instanceof Error, `${what}: ${error}`);
  assert.strictEqual(error.code, code, `${what}: ${error.message}`);
  if (message !== undefined) assert.strictEqual(error.message, message, what);
}

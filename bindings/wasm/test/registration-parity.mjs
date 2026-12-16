// Registration parity: estimateTranslation and registerVolumes over samples the page already
// holds (pkg) must give what the Node binding gives for the same slices as files: the same
// transform within 0.1 mm and 0.1 degrees, the same verdict, the same refusals. The slices are
// synthetic, seen through known rigid transforms. Matrices are row-major, moving -> fixed.
//
// Needs the built wasm package (../pkg, ./build.sh) and the Node addon (see node-addon.mjs).
// DCMNORM_REGISTRATION_BENCH=1 runs only the timing of a 512x512x300 pair against another, with
// the peak wasm memory.

import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import init, { estimateTranslation, finishVolume, planVolume, registerVolumes, writeJson } from "../pkg/dcmnorm_wasm.js";
import { loadNodeAddon } from "./node-addon.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const wasm = await init({ module_or_path: fs.readFileSync(path.join(__dirname, "..", "pkg", "dcmnorm_wasm_bg.wasm")) });

const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
// No time limit that a loaded machine could reach: it would make the results differ.
const UNTIMED = { timeLimitMs: 3600000 };

// ---------------------------------------------------------------------------------------------
// Geometry
// ---------------------------------------------------------------------------------------------

/** Rotation by Euler angles (degrees, Rz * Ry * Rx) about `c`, then a translation by `t`. */
function rigid(degrees, t, c) {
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
function difference(a, b) {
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
function series(contrast, modality, grid, transform = IDENTITY) {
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

const CT_FIXED = { cols: 128, rows: 112, slices: 60, spacing: [3, 3], sliceSpacing: 4, center: [0, 10, 0], intercept: -1024 };
const CT_MOVING = { cols: 120, rows: 120, slices: 70, spacing: [3.2, 3.2], sliceSpacing: 3.5, center: [5, 20, 15], intercept: -1024 };
const MR_FIXED = { cols: 120, rows: 100, slices: 48, spacing: [3, 3], sliceSpacing: 5, center: [0, 0, 0], signed: false, slope: 0.25 };
// Coronal, head first.
const MR_MOVING = { cols: 110, rows: 90, slices: 60, spacing: [3, 3.4], sliceSpacing: 4, center: [5, 5, 10], orientation: [1, 0, 0, 0, 0, -1], signed: false, slope: 0.5 };
const TRUTH = rigid([2.3, -1.7, 5.2], [11, -9, 27], [5, 15, 0]);

// ---------------------------------------------------------------------------------------------
// The two bindings
// ---------------------------------------------------------------------------------------------

/** What a call threw; fails when it returned. */
function thrown(call, what) {
  try {
    call();
  } catch (error) {
    return error;
  }
  return assert.fail(`${what}: nothing was thrown`);
}

function caught(promise, what) {
  return promise.then(() => assert.fail(`${what}: did not reject`), (error) => error);
}

/** `error` is an Error with this code and, where the native library has one, its message. */
function assertCoded(error, code, message, what) {
  assert.ok(error instanceof Error, `${what}: ${error}`);
  assert.strictEqual(error.code, code, `${what}: ${error.message}`);
  if (message !== undefined) assert.strictEqual(error.message, message, what);
}

if (process.env.DCMNORM_REGISTRATION_BENCH) {
  bench();
} else {
  await main();
}

function bench() {
  const grid = { cols: 512, rows: 512, slices: 300, spacing: [0.78, 0.78], sliceSpacing: 1.25, center: [0, 10, 0], intercept: -1024 };
  const fixed = series("CT", "CT", grid).volume;
  const moving = series("CT", "CT", { ...grid, center: [5, 25, 20] }, TRUTH).volume;
  const before = wasm.memory.buffer.byteLength;
  const peak = () => `${((wasm.memory.buffer.byteLength - before) / 2 ** 20).toFixed(0)} MiB more wasm memory`;
  let started = performance.now();
  const estimate = estimateTranslation(fixed, moving);
  console.log(`estimateTranslation 512x512x300: ${(performance.now() - started).toFixed(0)} ms, confidence ${estimate.confidence.toFixed(2)}, ${peak()}`);
  started = performance.now();
  let calls = 0;
  const result = registerVolumes(fixed, moving, UNTIMED, () => { calls += 1; });
  const off = difference(result.matrix, TRUTH);
  console.log(`registerVolumes 512x512x300: ${(performance.now() - started).toFixed(0)} ms (${result.timingMs.toFixed(0)} without the copy), `
    + `${result.metricEvaluations} evaluations, ${calls} progress calls, off by ${off.mm.toFixed(2)} mm ${off.degrees.toFixed(3)} degrees, ${result.qualityLabel}, ${peak()}`);
}

async function main() {
  const node = loadNodeAddon();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dcmnorm-registration-parity-"));
  let made = 0;
  const write = (files) => files.map((bytes) => {
    const file = path.join(root, `${made++}.dcm`);
    fs.writeFileSync(file, bytes);
    return file;
  });
  const native = ({ files }) => node.buildVolume(write(files()));

  /** Both bindings' result for a pair, after checking that they are the same one. */
  async function compare(name, fixed, moving, options = {}) {
    const [f, m] = [await native(fixed), await native(moving)];
    const expected = await node.registerVolumes(f, m, { ...UNTIMED, ...options });
    const actual = registerVolumes(fixed.volume, moving.volume, { ...UNTIMED, ...options });
    f.release();
    m.release();
    const off = difference(actual.matrix, expected.matrix);
    const truth = difference(expected.matrix, TRUTH);
    console.log(`${name}: ${off.mm.toExponential(1)} mm ${off.degrees.toExponential(1)} degrees from native, `
      + `native ${truth.mm.toFixed(2)} mm ${truth.degrees.toFixed(2)} degrees from the truth, ${actual.metric} ${actual.qualityLabel}, `
      + `${actual.timingMs.toFixed(0)} ms (native ${expected.timingMs.toFixed(0)})`);
    assert.ok(off.mm < 0.1 && off.degrees < 0.1, `${name}: ${JSON.stringify(off)}`);
    assert.deepStrictEqual(Object.keys(actual).sort(), Object.keys(expected).sort(), name);
    for (const key of ["metric", "qualityLabel", "initialization", "converged", "stopReason", "plausible", "workingBytes"]) {
      assert.strictEqual(actual[key], expected[key], `${name}: ${key}`);
    }
    for (const key of ["quality", "normalizedMetric", "overlapFraction", "bodyMetric", "bodyOverlapFraction", "rotationAngleDeg"]) {
      assert.ok(Math.abs(actual[key] - expected[key]) < 0.02, `${name}: ${key} ${actual[key]} != ${expected[key]}`);
    }
    for (const key of ["matrix", "rotationDeg", "translationMm", "centerMm"]) {
      assert.ok(Array.isArray(actual[key]) && actual[key].length === expected[key].length, `${name}: ${key}`);
    }
    assert.deepStrictEqual(actual.levels.map((l) => [l.spacingMm, Object.keys(l)]), expected.levels.map((l) => [l.spacingMm, Object.keys(l)]), name);
    return { actual, expected, truth };
  }

  async function compareEstimate(name, fixed, moving, options) {
    const [f, m] = [await native(fixed), await native(moving)];
    const expected = await node.estimateTranslation(f, m, options);
    const actual = estimateTranslation(fixed.volume, moving.volume, options);
    f.release();
    m.release();
    assert.ok(actual.timingMs > 0, `${name}: timingMs ${actual.timingMs}`);
    assert.deepStrictEqual(Object.keys(actual).sort(), Object.keys(expected).sort(), name);
    assert.deepStrictEqual(actual.profiles, expected.profiles, name);
    for (const key of ["matrix", "translationMm"]) {
      actual[key].forEach((v, i) => assert.ok(Math.abs(v - expected[key][i]) < 0.1, `${name}: ${key}[${i}] ${v} != ${expected[key][i]}`));
    }
    for (const key of ["confidence", "peakCorrelation", "secondPeakCorrelation", "overlapMm", "channelAgreement", "xyCorrelation", "minOverlapMm"]) {
      assert.ok(Math.abs(actual[key] - expected[key]) < 1e-3, `${name}: ${key} ${actual[key]} != ${expected[key]}`);
    }
    return actual;
  }

  try {
    const ct = [series("CT", "CT", CT_FIXED), series("CT", "CT", CT_MOVING, TRUTH)];
    const mr = [series("MR", "MR", MR_FIXED), series("MR", "MR", MR_MOVING, TRUTH)];
    const [fixed, moving] = ct.map((s) => s.volume);

    // -- The same transform ---------------------------------------------------------------------
    for (const [name, pair] of [["CT-CT", ct], ["MR-MR", mr]]) {
      const { actual, truth } = await compare(name, ...pair);
      if (truth.mm < 0.1 && truth.degrees < 0.1) {
        const off = difference(actual.matrix, TRUTH);
        assert.ok(off.mm < 0.1 && off.degrees < 0.1, `${name}: ${JSON.stringify(off)} from the truth`);
      }
      assert.ok(truth.mm < 2.5, `${name}: the pair is not a fair test, native is ${truth.mm} mm off`);
      assert.notStrictEqual(actual.qualityLabel, "poor", name);
      const estimate = await compareEstimate(`${name} estimate`, ...pair);
      assert.ok(Math.abs(estimate.translationMm[2] - TRUTH[11]) < 10, `${name}: estimate ${estimate.translationMm}`);
    }
    // Across modalities (mutual information), and several starts with a wrong one among them.
    const across = await compare("MR-CT", ct[0], mr[1], { levelsMm: [8, 4] });
    assert.strictEqual(across.actual.metric, "mattes-mi");
    const wrong = [...TRUTH];
    wrong[11] += 150;
    const multi = await compare("CT-CT multi-start", ...ct, { initialize: "multi", initialMatrix: wrong, levelsMm: [8, 4] });
    assert.strictEqual(multi.actual.consistent, true);
    assert.deepStrictEqual(multi.actual.starts.map((s) => [s.start, s.agrees, s.refined, Object.keys(s)]),
      multi.expected.starts.map((s) => [s.start, s.agrees, s.refined, Object.keys(s)]));
    await compareEstimate("explicit overlap", ...ct, { minOverlapMm: 30, maxShiftMm: 60 });
    await compareEstimate("overlap fraction", ...ct, { minOverlapFraction: 0.2, fixedModality: "MR", movingModality: "MR" });

    // -- Slices in another order, and a rescale of each slice -------------------------------------
    const reversed = reverseSlices(fixed);
    const options = { ...UNTIMED, levelsMm: [8] };
    const once = registerVolumes(fixed, moving, options);
    assert.deepStrictEqual(registerVolumes(reversed, moving, options).matrix, once.matrix, "slice order");

    // -- A sheared stack (gantry tilt): resampled onto a straight grid, as the native build does --
    const tilted = series("CT", "CT", { ...CT_FIXED, step: [0, 1.2, 4] });
    await compare("tilted", tilted, ct[1], { levelsMm: [8, 4] });

    // -- A pair that can't match --------------------------------------------------------------------
    const balls = series("BALLS", "CT", CT_MOVING);
    const bad = await compare("torso-balls", ct[0], balls, { levelsMm: [8, 4] });
    assert.strictEqual(bad.actual.qualityLabel, "poor");
    assert.ok((await compareEstimate("torso-balls estimate", ct[0], balls)).confidence < 0.3);
    for (const [what, pair, options, code] of [
      ["nothing but air", [ct[0], series("AIR", "CT", CT_MOVING)], {}, "DV_REGISTRATION_EMPTY"],
      ["apart", [ct[0], series("CT", "CT", { ...CT_MOVING, center: [900, 0, 0] }, rigid([0, 0, 0], [-900, 0, 0], [0, 0, 0]))],
        { initialize: "none", initialMatrix: IDENTITY }, "DV_REGISTRATION_NO_OVERLAP"],
      ["no levels", ct, { levelsMm: [] }, "DV_REGISTRATION_ARGUMENT"],
      ["two bins", ct, { histogramBins: 2 }, "DV_REGISTRATION_ARGUMENT"],
      ["flat start", ct, { initialMatrix: new Array(16).fill(0) }, "DV_REGISTRATION_ARGUMENT"],
    ]) {
      const [f, m] = [await native(pair[0]), await native(pair[1])];
      const expected = await caught(node.registerVolumes(f, m, options), what);
      assertCoded(thrown(() => registerVolumes(pair[0].volume, pair[1].volume, options), what), code, expected.message, what);
      f.release();
      m.release();
    }

    // -- Options the native binding refuses itself ----------------------------------------------------
    const [f, m] = [await native(ct[0]), await native(ct[1])];
    for (const options of [
      { metric: "nope" }, { initialize: "sideways" }, { mask: "skin" }, { initialMatrix: [1, 2, 3] }, { starts: [[1, 2, 3]] },
      { roiMinMm: [0, 0, 0] }, { roiMinMm: [0, 0], roiMaxMm: [1, 1, 1] }, { timeLimitMs: 0 }, { initialMatrix: new Array(16).fill(NaN) },
    ]) {
      const what = JSON.stringify(options);
      const expected = thrown(() => node.registerVolumes(f, m, options), what);
      assertCoded(thrown(() => registerVolumes(fixed, moving, options), what), "DV_REGISTRATION_ARGUMENT", expected.message, what);
    }
    for (const options of [{ minOverlapMm: -1 }, { minOverlapFraction: 2 }]) {
      const what = JSON.stringify(options);
      const expected = await caught(node.estimateTranslation(f, m, options), what);
      assertCoded(thrown(() => estimateTranslation(fixed, moving, options), what), "DV_REGISTRATION_ARGUMENT", expected.message, what);
    }

    // -- Cancelling, progress and the time limit --------------------------------------------------------
    const token = new node.RegistrationCancelToken();
    token.cancel();
    const cancelled = (await caught(node.registerVolumes(f, m, {}, token), "a cancelled token")).message;
    let calls = 0;
    const stopAt = (n) => () => { calls += 1; return calls < n; };
    for (const n of [1, 2, 5]) {
      calls = 0;
      assertCoded(thrown(() => registerVolumes(fixed, moving, UNTIMED, stopAt(n)), `cancel ${n}`), "DV_REGISTRATION_CANCELLED", cancelled, `cancel ${n}`);
      assert.strictEqual(calls, n, "nothing is called after it said to stop");
    }
    // Also while a second start, or the second metric of an MR pair, is running.
    const all = [];
    registerVolumes(fixed, moving, { ...options, levelsMm: [8, 4], initialize: "multi", initialMatrix: wrong }, (p) => { all.push(p); });
    for (const n of [Math.floor(all.length / 2), all.length - 1, all.length]) {
      calls = 0;
      const what = `multi-start, cancel ${n} of ${all.length}`;
      assertCoded(thrown(() => registerVolumes(fixed, moving, { ...options, levelsMm: [8, 4], initialize: "multi", initialMatrix: wrong }, stopAt(n)), what),
        "DV_REGISTRATION_CANCELLED", cancelled, what);
    }
    const progress = [];
    const followed = registerVolumes(fixed, moving, UNTIMED, (p) => { progress.push(p); });
    assert.deepStrictEqual([...new Set(progress.map((p) => p.level))], [0, 1, 2, 3]);
    assert.deepStrictEqual([...new Set(progress.map((p) => p.spacingMm))], [0, 8, 4, 2]);
    assert.ok(progress.every((p, i) => p.levels === 3 && p.elapsedMs >= 0 && (i === 0 || (p.evaluations >= progress[i - 1].evaluations && p.elapsedMs >= progress[i - 1].elapsedMs))));
    assert.ok(progress.at(-1).evaluations <= followed.metricEvaluations);
    assert.deepStrictEqual(followed.matrix, registerVolumes(fixed, moving, UNTIMED).matrix, "watching changes nothing");
    const failure = new TypeError("the page's own");
    assert.strictEqual(thrown(() => registerVolumes(fixed, moving, UNTIMED, () => { throw failure; }), "a callback that throws"), failure);
    assertCoded(thrown(() => registerVolumes(fixed, moving, UNTIMED, 5), "no function"), "DV_REGISTRATION_ARGUMENT");

    const limit = { timeLimitMs: 1, initialize: "none", initialMatrix: IDENTITY };
    const limited = registerVolumes(fixed, moving, limit);
    const nativeLimited = await node.registerVolumes(f, m, limit);
    assert.deepStrictEqual([limited.stopReason, limited.qualityLabel, limited.converged], [nativeLimited.stopReason, nativeLimited.qualityLabel, false]);
    assert.strictEqual(limited.stopReason, "time-limit");
    f.release();
    m.release();

    // -- Volumes the native build refuses -------------------------------------------------------------
    const files = (grid) => write(series("CT", "CT", grid).files());
    const tiny = { cols: 16, rows: 16, slices: 4, spacing: [3, 3], sliceSpacing: 4, center: [0, 0, 0] };
    for (const [what, grid] of [
      ["one slice", { ...tiny, slices: 1 }],
      ["sheared beyond any tilt", { ...tiny, step: [60, 0, 4] }],
      ["every slice in one place", { ...tiny, step: [0, 0, 0] }],
    ]) {
      const refused = series("CT", "CT", grid).volume;
      // planVolume reads the files' headers in this build, as buildVolume does in the native one.
      const expected = await caught(node.buildVolume(files(grid)), what);
      const planned = thrown(() => planVolume(series("CT", "CT", grid).files()), what);
      for (const call of [() => registerVolumes(refused, moving), () => registerVolumes(moving, refused), () => estimateTranslation(refused, moving)]) {
        assertCoded(thrown(call, what), "DV_REGISTRATION_GEOMETRY", planned.message, what);
      }
      assert.strictEqual(planned.message.replace("frames", "slices"), expected.message.replace("frames", "slices"), what);
    }
    const missing = (attribute) => `missing or unparseable ${attribute} - MPR requires full slice geometry`;
    for (const [what, change, message] of [
      ["NaN origin", { origin: [0, NaN, 0] }, missing("ImagePositionPatient")],
      ["endless origin", { origin: [0, 0, Infinity] }, missing("ImagePositionPatient")],
      ["NaN position", { positions: new Float64Array(fixed.depth * 3).fill(NaN) }, missing("ImagePositionPatient")],
      ["NaN slice spacing", { sliceSpacingMm: NaN }, missing("ImagePositionPatient")],
      ["NaN row spacing", { rowSpacingMm: NaN }, missing("PixelSpacing")],
      ["no column spacing", { colSpacingMm: 0 }, missing("PixelSpacing")],
      ["negative spacing", { colSpacingMm: -1 }, missing("PixelSpacing")],
      ["NaN orientation", { rowDir: [NaN, 0, 0] }, missing("ImageOrientationPatient")],
      ["no orientation", { colDir: [0, 0, 0] }, missing("ImageOrientationPatient")],
      ["skewed axes", { colDir: [0.5, 0.8, 0] }, undefined],
      ["a kilometre long", { sliceSpacingMm: 1e6 }, undefined],
    ]) {
      const error = thrown(() => registerVolumes({ ...fixed, ...change }, moving), what);
      assertCoded(error, "DV_REGISTRATION_GEOMETRY", message, what);
    }
    for (const [what, change] of [
      ["no samples", { samples: undefined }],
      ["bytes", { samples: new Uint8Array(fixed.samples.length) }],
      ["too few samples", { samples: fixed.samples.subarray(1) }],
      ["no width", { width: undefined }],
      ["half a row", { height: 1.5 }],
      ["more than the memory", { width: 65535, height: 65535, depth: 65535 }],
      ["two numbers of an origin", { origin: [0, 0] }],
      ["too few positions", { positions: [0, 0, 0] }],
      ["NaN slope", { rescaleSlope: NaN }],
      ["a slope for one slice", { rescaleSlope: [1] }],
    ]) {
      assertCoded(thrown(() => registerVolumes({ ...fixed, ...change }, moving), what), "DV_REGISTRATION_ARGUMENT", undefined, what);
    }
    assertCoded(thrown(() => registerVolumes(null, moving), "null"), "DV_REGISTRATION_ARGUMENT");
    assertCoded(thrown(() => registerVolumes(fixed, undefined), "undefined"), "DV_REGISTRATION_ARGUMENT");

    // -- The geometry planVolume and the texture exports give goes in as it is -----------------------
    const plan = planVolume(ct[0].files());
    const bytes = new Uint8Array(fixed.samples.buffer);
    const depth = fixed.depth;
    const { data, ...meta } = finishVolume(bytes, plan, {
      width: plan.width, height: plan.height, depth, signed: true, slopes: new Array(depth).fill(1), intercepts: new Array(depth).fill(-1024),
    }, {});
    assert.strictEqual(meta.sampleFormat, "int16");
    for (const [what, volume] of [
      ["a plan", { ...plan, samples: fixed.samples, modality: "CT", rescaleIntercept: new Float64Array(depth).fill(-1024) }],
      ["a texture", { ...meta, modality: "CT", samples: new Int16Array(data.buffer, data.byteOffset, data.byteLength / 2) }],
    ]) {
      assert.deepStrictEqual(registerVolumes(volume, moving, options).matrix, once.matrix, what);
    }

    // The instance still works after every refusal above.
    assert.deepStrictEqual(registerVolumes(fixed, moving, options).matrix, once.matrix);
    console.log("registration parity passed");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/** The same volume with its slices given last to first, each with a rescale of its own. */
function reverseSlices(volume) {
  const { width, height, depth, origin, sliceSpacingMm, samples } = volume;
  const plane = width * height;
  const out = new Int16Array(samples.length);
  const [positions, slopes, intercepts] = [[], [], []];
  for (let k = 0; k < depth; k++) {
    const source = depth - 1 - k;
    const shift = k % 3;
    for (let i = 0; i < plane; i++) out[k * plane + i] = samples[source * plane + i] + shift;
    positions.push(origin[0], origin[1], origin[2] + source * sliceSpacingMm);
    slopes.push(1);
    intercepts.push(volume.rescaleIntercept - shift);
  }
  return { ...volume, samples: out, positions, rescaleSlope: slopes, rescaleIntercept: intercepts };
}

// Registration parity: estimateTranslation and registerVolumes over samples the page already
// holds must give what the Node binding gives for the same slices as files: the same transform
// within 0.1 mm and 0.1 degrees, the same verdict, the same messages. registration.mjs has the
// checks that need no addon.
//
// Needs the built wasm package (../pkg, ./build.sh) and the Node addon (see node-addon.mjs).

import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { estimateTranslation, planVolume, registerVolumes } from "../pkg/dcmnorm_wasm.js";
import { loadNodeAddon } from "./node-addon.mjs";
import {
  CT_FIXED, CT_MOVING, IDENTITY, MR_FIXED, MR_MOVING, TRUTH, UNTIMED, assertCoded, caught, difference, rigid, series, thrown,
} from "./registration-cases.mjs";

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

  // -- The same transform -----------------------------------------------------------------------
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

  // A sheared stack (gantry tilt) is resampled onto a straight grid, as the native build does.
  await compare("tilted", series("CT", "CT", { ...CT_FIXED, step: [0, 1.2, 4] }), ct[1], { levelsMm: [8, 4] });

  // -- A pair that can't match -------------------------------------------------------------------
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

  // -- Options the native binding refuses itself ---------------------------------------------------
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

  // -- Cancelled, out of time ----------------------------------------------------------------------
  const token = new node.RegistrationCancelToken();
  token.cancel();
  const cancelled = await caught(node.registerVolumes(f, m, {}, token), "a cancelled token");
  assertCoded(thrown(() => registerVolumes(fixed, moving, {}, () => false), "cancelled"), "DV_REGISTRATION_CANCELLED", cancelled.message, "cancelled");
  const limit = { timeLimitMs: 1, initialize: "none", initialMatrix: IDENTITY };
  const limited = registerVolumes(fixed, moving, limit);
  const nativeLimited = await node.registerVolumes(f, m, limit);
  assert.deepStrictEqual([limited.stopReason, limited.qualityLabel, limited.converged], [nativeLimited.stopReason, nativeLimited.qualityLabel, false]);
  f.release();
  m.release();

  // -- Slices the native build refuses ---------------------------------------------------------------
  const tiny = { cols: 16, rows: 16, slices: 4, spacing: [3, 3], sliceSpacing: 4, center: [0, 0, 0] };
  for (const [what, grid] of [
    ["one slice", { ...tiny, slices: 1 }],
    ["sheared beyond any tilt", { ...tiny, step: [60, 0, 4] }],
    ["every slice in one place", { ...tiny, step: [0, 0, 0] }],
  ]) {
    const refused = series("CT", "CT", grid);
    const expected = await caught(node.buildVolume(write(refused.files())), what);
    // planVolume reads the files' headers in this build, as buildVolume does in the native one.
    const planned = thrown(() => planVolume(refused.files()), what);
    assertCoded(thrown(() => registerVolumes(refused.volume, moving), what), "DV_REGISTRATION_GEOMETRY", planned.message, what);
    assert.strictEqual(planned.message.replace("frames", "slices"), expected.message.replace("frames", "slices"), what);
  }
  console.log("registration parity passed");
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

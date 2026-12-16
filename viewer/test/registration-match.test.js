"use strict";
// What a registration is made of and what is believed of it: registration-volume.js (a series no finer than the
// registration uses) and registration-match.js (the answer of studies.register, and when it says "not aligned").
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const DECODE = path.join(__dirname, "../src/core/decode");
let V, M, R, wasm;

test.before(async () => {
  V = await import(path.join(DECODE, "registration-volume.js"));
  M = await import(path.join(DECODE, "registration-match.js"));
  R = await import("./registration-fixtures.mjs");
  wasm = await (await import("./fixtures.mjs")).loadWasm();
});

const planOf = (over = {}) => ({
  width: 512, height: 512, depth: 300, rowSpacingMm: 0.7, colSpacingMm: 0.7, sliceSpacingMm: 1, rowDir: [1, 0, 0], colDir: [0, 1, 0],
  origin: [-180, -180, 0], positions: Array.from({ length: 300 }, (_, k) => [-180, -180, k]).flat(), needsDeshear: false, irregularSpacing: false, ...over,
});

// ---- the volume -----------------------------------------------------------------------------------------------------

test("a series is taken at 2 mm, the finest the registration looks at: never finer, never coarser than it was", () => {
  const thin = V.reductionOf(planOf());
  assert.deepEqual(thin, { columns: 3, rows: 3, slices: 2, width: 171, height: 171, depth: 150 });
  const thick = planOf({ width: 200, height: 200, depth: 80, rowSpacingMm: 4, colSpacingMm: 4, sliceSpacingMm: 5 });
  assert.deepEqual(V.reductionOf(thick), { columns: 1, rows: 1, slices: 1, width: 200, height: 200, depth: 80 });
  // Slices that aren't evenly spaced stay as they are.
  assert.equal(V.reductionOf(planOf({ irregularSpacing: true })).slices, 1);
});

test("a series over the memory limit is coarsened, and refused when it would be too coarse", () => {
  const big = planOf({ depth: 4000, sliceSpacingMm: 0.5 });
  const free = V.reductionOf(big);
  const held = V.reductionOf(big, { maxVoxels: 4e6 });
  assert.ok(held.width * held.height * held.depth <= 4e6);
  assert.ok(held.columns > free.columns && held.slices > free.slices);
  assert.throws(() => V.reductionOf(big, { maxVoxels: 1000 }), { code: "DV_REGISTRATION_MEMORY" });
});

test("blocks are the means of their samples, at the blocks' middles; a block cut by the edge is the mean of what there is", () => {
  const plan = planOf({ width: 5, height: 4, depth: 4, rowSpacingMm: 1, colSpacingMm: 1, positions: [0, 1, 2, 3].flatMap((k) => [10, 20, k]) });
  const volume = V.createVolumeBuilder(plan, V.reductionOf(plan), "CT");
  const rescale = { signed: true, slope: 2, intercept: -5 };
  for (let k = 0; k < 4; k += 1) volume.add(Int16Array.from({ length: 20 }, (_, i) => i * 10 + k * 100), rescale);
  const out = volume.finish();
  assert.deepEqual([out.width, out.height, out.depth], [3, 2, 2]);
  // Columns 0-1 of rows 0-1 of slices 0-1: (0 + 10 + 50 + 60) / 4 = 30, and 50 for the slices' mean.
  assert.deepEqual([...out.samples.subarray(0, 6)], [80, 100, 115, 180, 200, 215]);
  assert.deepEqual([out.rowSpacingMm, out.colSpacingMm], [2, 2]);
  assert.deepEqual(Array.from(out.positions), [10.5, 20.5, 0.5, 10.5, 20.5, 2.5]);
  assert.deepEqual([Array.from(out.rescaleSlope), Array.from(out.rescaleIntercept)], [[2, 2], [-5, -5]]);
  assert.equal(out.modality, "CT");
});

test("slices with another rescale aren't averaged together", () => {
  const plan = planOf({ width: 2, height: 2, depth: 4, rowSpacingMm: 2, colSpacingMm: 2, positions: [0, 1, 2, 3].flatMap((k) => [0, 0, k]) });
  const volume = V.createVolumeBuilder(plan, V.reductionOf(plan), "PT");
  [1, 2, 2, 2].forEach((slope, k) => volume.add(new Uint16Array(4).fill(10 * k), { signed: false, slope, intercept: 0 }));
  const out = volume.finish();
  assert.equal(out.depth, 3);
  assert.deepEqual(Array.from(out.rescaleSlope), [1, 2, 2]);
  assert.deepEqual([out.samples[0], out.samples[4], out.samples[8]], [0, 15, 30]);
  assert.deepEqual([out.positions[2], out.positions[5], out.positions[8]], [0, 1.5, 3]);
  assert.ok(out.samples instanceof Uint16Array);
});

test("signed and unsigned slices in one series are refused", () => {
  const plan = planOf({ width: 2, height: 2, depth: 2, rowSpacingMm: 2, colSpacingMm: 2, positions: [0, 0, 0, 0, 0, 5] });
  const volume = V.createVolumeBuilder(plan, V.reductionOf(plan), "CT");
  volume.add(new Int16Array(4), { signed: true, slope: 1, intercept: 0 });
  volume.add(new Uint16Array(4), { signed: false, slope: 1, intercept: 0 });
  assert.throws(() => volume.finish(), { code: "VOLUME_UNSUPPORTED" });
});

test("a fine CT pair registers as well from the 2 mm volumes as from all of it", () => {
  const truth = R.transform([1.5, -1, 3], [8, -6, 22]);
  const grid = { cols: 300, rows: 220, slices: 90, spacing: 1.2, step: 1, centre: [0, 5, 60] };
  const full = [R.bodyVolume("CT", grid), R.bodyVolume("CT", { ...grid, centre: [0, 5, 45] }, truth)];
  const small = full.map((v) => {
    const plan = planOf({ ...v, sliceSpacingMm: 1 });
    const builder = V.createVolumeBuilder(plan, V.reductionOf(plan), "CT");
    for (let k = 0; k < v.depth; k += 1) builder.add(v.samples.subarray(k * v.width * v.height, (k + 1) * v.width * v.height), { signed: true, slope: 1, intercept: 0 });
    return builder.finish();
  });
  assert.ok(small[0].samples.length * 7 < full[0].samples.length, `${small[0].samples.length} of ${full[0].samples.length}`);
  const result = M.matchVolumes(wasm, ...small, { mode: "estimate" });
  assert.equal(result.type, "rigid");
  assert.ok(R.errorMm(result.matrix, truth) < 2, `${R.errorMm(result.matrix, truth)} mm off`);
});

// ---- the answer -----------------------------------------------------------------------------------------------------

const GRID = { cols: 110, rows: 80, slices: 70, spacing: 3.6, step: 4, centre: [0, 5, 60] };
const at = (z, slices = 60) => ({ ...GRID, slices, centre: [0, 5, z] });
const TRUTH = () => R.transform([2, -2, 4], [12, -8, 25]);
const body = (...args) => R.bodyVolume(...args);

for (const [fixed, moving] of [["CT", "CT"], ["MR", "MR"], ["PT", "PT"], ["CT", "MR"], ["CT", "PT"]]) {
  test(`${fixed} and ${moving} of one body: the answer is a rigid transform with its quality`, () => {
    const truth = TRUTH();
    const pair = [body(fixed, GRID), body(moving, at(40), truth)];
    const auto = M.matchVolumes(wasm, ...pair, { mode: "estimate" });
    assert.equal(auto.type, "rigid");
    assert.ok(auto.confidence >= 0.5 && auto.confidence <= 1);
    assert.ok(["good", "fair"].includes(auto.qualityLabel));
    assert.equal(auto.consistent, true);
    assert.equal(auto.engine, "dcmnorm");
    assert.ok(Array.isArray(auto.profiles));
    assert.ok(R.errorMm(auto.matrix, truth) < 4, `${R.errorMm(auto.matrix, truth)} mm off`);
    const rigid = M.matchVolumes(wasm, ...pair, { mode: "rigid" });
    assert.deepEqual(rigid.matrix, auto.matrix);
    assert.ok(rigid.quality > 0.4 && rigid.metric && Number.isFinite(rigid.normalizedMetric));
    assert.equal(rigid.qualityNote, null);
  });
}

test("anatomy that isn't in both: not aligned, whatever the modality", () => {
  const regions = [[60, -420], [60, 350], [-100, -420], [350, -420], [130, -130]];
  for (const modality of ["CT", "MR", "PT"]) {
    for (const [a, b] of regions) {
      const pair = [body(modality, at(a, 40)), body(modality, at(b, 40))];
      let auto = null;
      try {
        auto = M.matchVolumes(wasm, ...pair, { mode: "estimate" });
      } catch (error) {
        assert.equal(error.code, "REGISTRATION_NO_OVERLAP", error.message);
        continue;
      }
      assert.ok(auto.confidence < 0.3, `${modality} at ${a} and ${b}: confidence ${auto.confidence}`);
      const rigid = M.matchVolumes(wasm, ...pair, { mode: "rigid" });
      assert.equal(rigid.qualityLabel, "poor", `${modality} at ${a} and ${b}`);
    }
  }
});

test("the estimate alone is never believed: one that is sure of itself and wrong is not aligned", () => {
  // The chest against the abdomen, as PET: dcmnorm's estimate alone answers with a confidence over the viewer's limit.
  const answers = { estimateTranslation: () => ({ matrix: R.transform([0, 0, 0], [48, 48, 288]), translationMm: [48, 48, 288], confidence: 0.9, profiles: ["body"], overlapMm: 60 }) };
  const slab = { modality: "PT", depth: 20, positions: Array.from({ length: 20 }, (_, k) => [0, 0, 4 * k]).flat() };
  const rigidFails = { ...answers, registerVolumes: () => { throw Object.assign(new Error("registration: no body"), { code: "DV_REGISTRATION_MEMORY" }); } };
  assert.ok(M.matchVolumes(rigidFails, slab, slab, { mode: "estimate" }).confidence < 0.3);
  const poor = { ...answers, registerVolumes: () => ({ matrix: R.IDENTITY, centerMm: [0, 0, 0], quality: 0.1, qualityLabel: "poor", starts: [], plausible: true }) };
  const answer = M.matchVolumes(poor, slab, slab, { mode: "estimate" });
  assert.ok(answer.confidence < 0.3);
  assert.equal(answer.type, "translation");
  assert.equal(answer.estimateConfidence, 0.9);
});

test("what makes a good-looking rigid result poor", () => {
  const starts = [{ start: "translation", agrees: true }, { start: "centroid", agrees: true }, { start: "none", agrees: false }];
  const good = { matrix: R.IDENTITY, centerMm: [0, 0, 0], quality: 0.9, qualityLabel: "good", plausible: true, consistent: true, metric: "ncc", bodyOverlapFraction: 0.8, starts, stopReason: "converged", rotationAngleDeg: 2 };
  const judge = (over, opts = { sameModality: true }) => M.judgeRigid({ ...good, ...over }, opts);
  assert.deepEqual(judge({}), { qualityLabel: "good", qualityNote: null });
  const poor = (over, note, opts) => {
    const got = judge(over, opts);
    assert.equal(got.qualityLabel, "poor");
    assert.match(got.qualityNote, note);
  };
  poor({ plausible: false, rotationAngleDeg: 41.2 }, /41.2 degrees/);
  poor({ consistent: false }, /starts disagree/);
  poor({ bodyOverlapFraction: 0.2 }, /little anatomy in common/);
  poor({ metric: "mattes-mi" }, /don't correlate/);
  assert.equal(judge({ metric: "mattes-mi" }, { sameModality: false }).qualityLabel, "good");
  poor({ matrix: R.transform([0, 0, 0], [160, 0, 0]) }, /160 mm sideways/);
  assert.equal(judge({ matrix: R.transform([0, 0, 0], [0, 0, 400]) }).qualityLabel, "good", "a table can be anywhere along the patient");
  // One start only: they were all the same place. Enough for a good one, unless the time ran out before the others.
  const one = { consistent: false, starts: starts.slice(0, 1) };
  assert.equal(judge(one).qualityLabel, "good");
  poor({ ...one, qualityLabel: "fair" }, /no other start/);
  poor({ ...one, stopReason: "time-limit" }, /no other start/);
  // The reader's own transform confirms what comes out beside it.
  const beside = { consistent: false, matrix: R.transform([0, 0, 0], [0, 0, 5]) };
  assert.equal(judge(beside, { sameModality: true, initialMatrix: R.IDENTITY }).qualityLabel, "good");
  poor({ ...beside, matrix: R.transform([0, 0, 0], [0, 0, 50]) }, /starts disagree/, { sameModality: true, initialMatrix: R.IDENTITY });
});

test("too few slices are refused before anything is matched", () => {
  const whole = body("CT", GRID);
  for (const few of [body("CT", at(60, 4)), body("CT", { ...at(60, 12), step: 1 })]) {
    for (const pair of [[whole, few], [few, whole]]) {
      assert.throws(() => M.matchVolumes(wasm, ...pair, { mode: "estimate" }), { code: "REGISTRATION_TOO_FEW_SLICES" });
    }
  }
});

test("air, and no overlap: the code the viewer knows", () => {
  const air = { ...body("CT", at(60, 20)) };
  air.samples = new Int16Array(air.samples.length).fill(-1000);
  for (const mode of ["estimate", "rigid"]) assert.throws(() => M.matchVolumes(wasm, body("CT", GRID), air, { mode }), { code: "REGISTRATION_NO_OVERLAP" });
});

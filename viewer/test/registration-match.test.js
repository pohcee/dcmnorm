"use strict";
// What a registration is made of and what is believed of it: registration-volume.js (a series no finer than the
// registration uses) and registration-match.js (the answer of studies.register, and when it says "not aligned").
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const DECODE = path.join(__dirname, "../src/core/decode");
let V, M, S, R, wasm;

test.before(async () => {
  V = await import(path.join(DECODE, "registration-volume.js"));
  M = await import(path.join(DECODE, "registration-match.js"));
  S = await import(path.join(DECODE, "registration-side.js"));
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

test("rows and columns that aren't equally far apart", () => {
  const truth = TRUTH();
  const pair = [body("CT", { ...GRID, rows: 48, rowSpacing: 6 }), body("CT", { ...at(40), cols: 66, spacing: 6, rowSpacing: 3.6 }, truth)];
  const answer = M.matchVolumes(wasm, ...pair, { mode: "estimate" });
  assert.equal(answer.type, "rigid");
  assert.ok(R.errorMm(answer.matrix, truth) < 4, `${R.errorMm(answer.matrix, truth)} mm off`);
});

// Not aligned: no overlap, or an estimate under the viewer's limit and a poor rigid answer.
function notAligned(pair, name) {
  let auto = null;
  try {
    auto = M.matchVolumes(wasm, ...pair, { mode: "estimate" });
  } catch (error) {
    assert.equal(error.code, "REGISTRATION_NO_OVERLAP", error.message);
    return;
  }
  assert.ok(auto.confidence < 0.3, `${name}: confidence ${auto.confidence}`);
  assert.equal(M.matchVolumes(wasm, ...pair, { mode: "rigid" }).qualityLabel, "poor", name);
}

test("anatomy that isn't in both: not aligned, whatever the modality", () => {
  const regions = [[60, -420], [60, 350], [-100, -420], [350, -420], [130, -130]];
  for (const modality of ["CT", "MR", "PT"]) {
    for (const [a, b] of regions) notAligned([body(modality, at(a, 40)), body(modality, at(b, 40))], `${modality} at ${a} and ${b}`);
  }
});

// Where a scan's middle is at the scanner's zero, dcmnorm's starts at the two middles and at the scanner's own position are a
// few mm apart, and end in one wrong place together.
test("anatomy that isn't in both, in the same place of the scanner, thin slabs too: not aligned", () => {
  const small = (modality, z, slices) => R.placed(body(modality, { cols: 80, rows: 64, spacing: 5, step: 4, slices, centre: [0, 5, z] }), [0, 0, -z]);
  const regions = [
    // dcmnorm calls these two pairs good and fair, and its starts agree.
    ["CT", 50, 8, 200, 40, [2, -3, -8]],
    ["MR", -60, 9, 240, 51, [2, -3, 2]],
    ["PT", 60, 7, 200, 40, [2, -3, 8]],
    ["PT", -40, 12, 160, 40, [2, -3, 4]],
    ["CT", 60, 40, -420, 40, [0, 0, 6]],
    ["MR", 130, 30, -130, 30, [0, 0, 6]],
    ["PT", 60, 40, 350, 40, [0, 0, 6]],
  ];
  for (const [modality, a, thin, b, slices, offset] of regions) {
    notAligned([small(modality, a, thin), R.placed(small(modality, b, slices), offset)], `${modality} at ${a} and ${b}`);
  }
});
test("the estimate alone is never believed: one that is sure of itself and wrong is not aligned", () => {
  // The chest against the abdomen, as PET: dcmnorm's estimate alone answers with a confidence over the viewer's limit.
  const answers = { estimateTranslation: () => ({ matrix: R.transform([0, 0, 0], [48, 48, 288]), translationMm: [48, 48, 288], confidence: 0.9, profiles: ["body"], overlapMm: 60 }) };
  const slab = boxed({ more: { modality: "PT" } });
  const rigidFails = { ...answers, registerVolumes: () => { throw Object.assign(new Error("registration: no body"), { code: "DV_REGISTRATION_MEMORY" }); } };
  assert.ok(M.matchVolumes(rigidFails, slab, slab, { mode: "estimate" }).confidence < 0.3);
  const poor = { ...answers, registerVolumes: () => ({ matrix: R.IDENTITY, centerMm: [0, 0, 0], quality: 0.1, qualityLabel: "poor", starts: [], plausible: true }) };
  const answer = M.matchVolumes(poor, slab, slab, { mode: "estimate" });
  assert.ok(answer.confidence < 0.3);
  assert.equal(answer.type, "translation");
  assert.equal(answer.estimateConfidence, 0.9);
});

test("what makes a good-looking rigid result poor", () => {
  const good = { matrix: R.IDENTITY, centerMm: [0, 0, 0], quality: 0.9, qualityLabel: "good", plausible: true, metric: "ncc", normalizedMetric: 0.9, bodyOverlapFraction: 0.8, stopReason: "converged", rotationAngleDeg: 2 };
  const judge = (over, opts = {}) => M.judgeRigid({ ...good, ...over }, { sameModality: true, shared: 100, ...opts });
  assert.deepEqual(judge({}), { qualityLabel: "good", qualityNote: null });
  const poor = (over, note, opts) => {
    const got = judge(over, opts);
    assert.equal(got.qualityLabel, "poor");
    assert.match(got.qualityNote, note);
  };
  poor({ plausible: false, rotationAngleDeg: 41.2 }, /41.2 degrees/);
  poor({ quality: 0.49, qualityLabel: "fair" }, /match too little/);
  assert.equal(judge({ quality: 0.5, qualityLabel: "fair" }).qualityLabel, "fair");
  poor({ bodyOverlapFraction: 0.2 }, /little anatomy in common/);
  poor({}, /little anatomy in common \(39 mm\)/, { shared: 39 });
  assert.equal(judge({}, { shared: 40 }).qualityLabel, "good");
  poor({ metric: "mattes-mi" }, /don't correlate/);
  // A spine that is one vertebra off still correlates somewhat.
  poor({ normalizedMetric: 0.74 }, /don't correlate/);
  for (const normalizedMetric of [0.74, undefined]) assert.equal(judge({ metric: "mattes-mi", normalizedMetric }, { sameModality: false }).qualityLabel, "good");
  for (const mm of [[0, 0, 400], [160, 90, 0]]) assert.equal(judge({ matrix: R.transform([0, 0, 0], mm) }).qualityLabel, "good", "a table can be anywhere");
});

// What both volumes show under a transform, along the stacks.
const boxed = (over = {}) => {
  const { depth = 26, step = 4, colDir = [0, 1, 0], rowDir = [1, 0, 0], origin = [-100, -100, 0], normal = [0, 0, 1] } = over;
  return { width: 51, height: 41, depth, rowSpacingMm: 5, colSpacingMm: 4, rowDir, colDir, modality: "CT", rescaleSlope: 1, rescaleIntercept: 0, samples: new Int16Array(51 * 41 * depth), ...over.more, positions: Array.from({ length: depth }, (_, k) => origin.map((v, i) => v + k * step * normal[i])).flat() };
};

test("the mm that two series have in common under a transform", () => {
  const near = (got, want, why) => assert.ok(Math.abs(got - want) <= 5, `${why}: ${got}, not ${want}`);
  const a = boxed();
  const sharedMm = (...args) => (M.sharedPart(...args) || { mm: 0 }).mm;
  near(sharedMm(a, a, R.IDENTITY), 102, "one place");
  near(sharedMm(a, a, R.transform([0, 0, 0], [0, 0, 70])), 32, "70 mm up");
  assert.equal(sharedMm(a, a, R.transform([0, 0, 0], [0, 0, 120])), 0);
  assert.equal(sharedMm(a, a, R.transform([0, 0, 0], [300, 0, 0])), 0);
  near(sharedMm(a, boxed({ depth: 8 }), R.transform([0, 0, 0], [0, 0, 40])), 32, "a slab inside");
  // Slices that go down, and a stack that leans over.
  near(sharedMm(a, boxed({ origin: [-100, -100, 100], normal: [0, 0, -1] }), R.IDENTITY), 102, "the other way round");
  near(sharedMm(a, boxed({ normal: [0, 0.3, 1] }), R.IDENTITY), 102, "tilted");
  // Sagittal, 40 mm from side to side, against axial: what they share is narrow along the sagittal stack only.
  const sagittal = boxed({ depth: 10, rowDir: [0, 1, 0], colDir: [0, 0, 1], origin: [-20, -100, -50], normal: [1, 0, 0] });
  near(sharedMm(a, sagittal, R.IDENTITY), 39, "across");
  near(sharedMm(sagittal, a, R.IDENTITY), 39, "across, the other way");
  // Where that is, in the fixed patient's mm.
  const { from, to } = M.sharedPart(a, boxed({ depth: 8 }), R.transform([0, 0, 0], [30, 0, 40]));
  [-70, -100, 40].forEach((v, i) => near(from[i], v, `from, ${i}`));
  [100, 100, 68].forEach((v, i) => near(to[i], v, `to, ${i}`));
  assert.equal(M.sharedPart(a, a, R.transform([0, 0, 0], [300, 0, 0])), null);
});

// dcmnorm's answers by where a run starts: `multi` of the run from several starts, `from(shift)` of one that starts `shift`
// mm from its result, `swapped` of one that registers
// the fixed volume to the moving one.
function answering({ multi = {}, from = () => ({}), swapped = () => ({}), burnMs = 0 }) {
  const result = { matrix: R.IDENTITY, centerMm: [0, 0, 50], quality: 0.9, qualityLabel: "good", plausible: true, consistent: true, metric: "ncc", normalizedMetric: 0.9, bodyOverlapFraction: 0.8, starts: [], stopReason: "converged", rotationAngleDeg: 0 };
  const calls = [];
  return {
    calls,
    registerVolumes(fixed, moving, options) {
      calls.push({ ...options, volumes: [fixed, moving] });
      for (const until = performance.now() + burnMs; performance.now() < until; );
      if (options.initialize === "multi") return { ...result, ...multi };
      if (fixed === calls[0].volumes[1]) return { ...result, ...swapped(options) };
      return { ...result, ...from([3, 7, 11].map((i) => options.initialMatrix[i] - (multi.matrix || R.IDENTITY)[i]), options) };
    },
  };
}
const ask = (mock, more = {}) => M.matchVolumes(mock, boxed(), boxed(), { mode: "rigid", ...more });

test("a result is believed when runs that begin clearly apart from it come back to it", () => {
  const mock = answering({});
  const answer = ask(mock);
  assert.deepEqual([answer.qualityLabel, answer.qualityNote, answer.consistent], ["good", null, true]);
  assert.equal(answer.sharedMm, M.sharedPart(boxed(), boxed(), R.IDENTITY).mm);
  assert.deepEqual(answer.checkedPart.to.map(Math.sign), [1, 1, 1]);
  const probes = mock.calls.slice(1).filter((o) => o.volumes[0] === mock.calls[0].volumes[0]);
  const shifts = probes.map((o) => o.initialMatrix[11]);
  for (const mm of [-40, 40]) assert.ok(shifts.includes(mm), `${mm} of ${shifts}`);
  for (const o of probes) {
    assert.deepEqual([o.initialize, o.metric, o.starts], ["none", "ncc", undefined], "one start, with the metric of the result");
    assert.ok(Math.abs(o.initialMatrix[11]) >= 40);
  }
});

test("dcmnorm's starts that agree don't confirm a result: they may have begun in one place", () => {
  for (const side of [-1, 1]) {
    const answer = ask(answering({ multi: { consistent: true }, from: ([, , z]) => (z * side === 40 ? { matrix: R.transform([0, 0, 0], [0, 0, 37]), normalizedMetric: 0.3 } : {}) }));
    assert.deepEqual([answer.qualityLabel, answer.consistent], ["poor", false]);
    assert.match(answer.qualityNote, /other starts disagree/);
  }
  // One that ends at the same centre, but turned.
  const turned = ask(answering({ from: () => ({ matrix: R.transform([0, 0, 12], [0, 0, 0], [0, 0, 50]) }) }));
  assert.equal(turned.qualityLabel, "poor");
  // Nowhere to go at all.
  const lost = ask(answering({ from: () => { throw Object.assign(new Error("registration: no overlap"), { code: "DV_REGISTRATION_NO_OVERLAP" }); } }));
  assert.equal(lost.qualityLabel, "poor");
});

test("a result that doesn't hold the other way round is poor", () => {
  const matrix = R.transform([2, 0, 5], [10, 0, 30], [0, 0, 50]);
  const back = R.transform([0, 0, 0], [0, 0, 0]);
  for (let i = 0; i < 3; i += 1) {
    for (let j = 0; j < 3; j += 1) back[4 * i + j] = matrix[4 * j + i];
    back[4 * i + 3] = -(matrix[i] * matrix[3] + matrix[4 + i] * matrix[7] + matrix[8 + i] * matrix[11]);
  }
  const close = (a, b) => a.every((v, i) => Math.abs(v - b[i]) < 1e-9);
  const run = (over) => {
    const mock = answering({ multi: { matrix }, from: () => ({ matrix }), swapped: () => ({ matrix: back, ...over }) });
    const answer = M.matchVolumes(mock, boxed(), boxed({ more: { modality: "PT" } }), { mode: "rigid" });
    return { answer, calls: mock.calls.filter((o) => o.volumes[0] === mock.calls[0].volumes[1]) };
  };
  const { answer, calls } = run({});
  assert.equal(answer.qualityLabel, "good");
  assert.equal(calls.length, 2);
  for (const [i, mm] of [20, -20].entries()) {
    const start = back.map((v, at) => (at % 4 === 3 && at < 12 ? v - mm * matrix[8 + (at - 3) / 4] : v));
    assert.ok(close(calls[i].initialMatrix, start), `it starts ${mm} mm from the result`);
    assert.deepEqual([calls[i].initialize, calls[i].metric, calls[i].fixedModality, calls[i].movingModality], ["none", "ncc", "PT", "CT"]);
  }
  const other = run({ matrix: back.map((v, i) => (i === 11 ? v + 4 : v)) }).answer;
  assert.equal(other.qualityLabel, "poor");
  assert.match(other.qualityNote, /other starts disagree/);
});

test("another place that fits nearly as well: not aligned", () => {
  const elsewhere = (over) => ask(answering({ from: ([, , z]) => (z === 120 ? { matrix: R.transform([0, 0, 0], [0, 0, 110]), ...over } : {}) }));
  const rival = elsewhere({ normalizedMetric: 0.85 });
  assert.equal(rival.qualityLabel, "poor");
  assert.match(rival.qualityNote, /another place fits/);
  assert.equal(elsewhere({ normalizedMetric: 0.5 }).qualityLabel, "good");
  assert.equal(elsewhere({ matrix: R.transform([0, 0, 0], [0, 0, 11]), normalizedMetric: 0.85 }).qualityLabel, "poor", "11 mm is another place");
  // One of dcmnorm's own starts found it: refused without another run.
  const found = (over) => answering({ multi: { starts: [{ matrix: R.IDENTITY, normalizedMetric: 0.9 }, { matrix: R.transform([0, 0, 0], [0, 0, 60]), ...over }] } });
  const own = found({ normalizedMetric: 0.85 });
  assert.match(ask(own).qualityNote, /another place fits/);
  assert.equal(own.calls.length, 1);
  assert.equal(ask(found({ normalizedMetric: 0.5 })).qualityLabel, "good");
  assert.equal(elsewhere({ normalizedMetric: 0.95, bodyOverlapFraction: 0.02 }).qualityLabel, "good", "next to nothing matches anything");
});

test("the reader's own transform is one more start: it confirms nothing", () => {
  const mock = answering({ multi: { consistent: false }, from: () => ({ matrix: R.transform([0, 0, 0], [0, 0, 60]), normalizedMetric: 0.2 }) });
  const answer = ask(mock, { initialMatrix: R.IDENTITY });
  assert.deepEqual(mock.calls[0].initialMatrix, R.IDENTITY);
  assert.equal(answer.qualityLabel, "poor");
});

test("the time limit is for all the runs together; what isn't confirmed in time is poor", () => {
  const within = answering({ burnMs: 20 });
  assert.equal(ask(within, { timeLimitMs: 5000 }).qualityLabel, "good");
  const limits = within.calls.map((o) => o.timeLimitMs);
  limits.forEach((ms, i) => assert.ok(i === 0 ? ms === 5000 : ms <= limits[i - 1] - 19, `${limits}`));
  const late = answering({ burnMs: 30 });
  const answer = ask(late, { timeLimitMs: 45 });
  assert.deepEqual([answer.qualityLabel, answer.stopReason], ["poor", "time-limit"]);
  assert.match(answer.qualityNote, /no time/);
  assert.equal(late.calls.length, 2);
  const cut = ask(answering({ from: () => ({ stopReason: "time-limit" }) }));
  assert.deepEqual([cut.qualityLabel, cut.stopReason], ["poor", "time-limit"]);
});

// ---- left and right ----------------------------------------------------------------------------------------------------

test("a volume as its mirror image: the same samples, x turned about a place", () => {
  const a = boxed({ rowDir: [0.8, 0.6, 0], colDir: [-0.6, 0.8, 0] });
  const b = S.mirrored(a, 10);
  assert.equal(b.samples, a.samples);
  const at = (v, k, r, c) => [0, 1, 2].map((i) => v.positions[3 * k + i] + r * v.rowSpacingMm * v.colDir[i] + c * v.colSpacingMm * v.rowDir[i]);
  for (const where of [[0, 0, 0], [3, 7, 20], [25, 40, 50]]) {
    const [x, y, z] = at(a, ...where);
    at(b, ...where).forEach((v, i) => assert.ok(Math.abs(v - [20 - x, y, z][i]) < 1e-9));
  }
});

// Cylinders (x, y, radius in mm) along the patient, as a CT shows them.
const cylinders = (list, { size = 200, tilt = 0, table = false } = {}) => {
  const grid = { cols: size / 5, rows: size / 5, slices: 20, spacing: 5, step: 5, centre: [0, 0, 0], tilt };
  return R.bodyVolume("CT", { ...grid, value: ([x, y]) => (list.some(([cx, cy, r]) => Math.hypot(x - cx, y - cy) < r) || (table && y > 75 && y < 90) ? 40 : -1000) });
};

test("what a series shows, by its cross-section", () => {
  assert.equal(S.bodyPart(cylinders([[0, 0, 60]])), "side", "a limb, air around it");
  assert.equal(S.bodyPart(cylinders([[0, 0, 60]], { tilt: 1 })), "side", "with the gantry tilted");
  assert.equal(S.bodyPart(cylinders([[0, 45, 60]])), "side", "cut off behind");
  assert.equal(S.bodyPart(cylinders([[0, 0, 60]], { size: 110 })), "part", "a small field inside: a limb or a spine");
  assert.equal(S.bodyPart(cylinders([[0, 0, 90]])), "part", "a head");
  assert.equal(S.bodyPart(cylinders([[90, 0, 130]])), "side", "a shoulder: air on one side");
  assert.equal(S.bodyPart(cylinders([[0, 0, 160]], { size: 400 })), "whole");
  const legs = cylinders([[-80, 0, 60], [80, 0, 60]], { size: 400 });
  assert.equal(S.bodyPart(legs), "part");
  assert.equal(S.bodyPart(legs, [-200, 10]), "side", "one of two legs");
  assert.equal(S.bodyPart(legs, [-500, 500]), "part");
  assert.equal(S.bodyPart(legs, [500, 501]), "side", "nothing there: refused unless something speaks for it");
});

test("a limb has to fit better than its mirror image; a head mustn't fit worse; a trunk isn't asked", () => {
  const limb = cylinders([[0, 0, 60]]);
  const head = cylinders([[0, 0, 90]]);
  const trunk = cylinders([[0, 0, 160]], { size: 400 });
  const run = (normalizedMetric, bodyOverlapFraction = 0.8) => ({ normalizedMetric, bodyOverlapFraction });
  const judge = (a, b, runs, opts) => S.otherSide(a, b, () => runs, opts);
  const alike = [run(0.9), run(0.89), run(0.4)];
  const other = [run(0.9), run(0.5), run(0.93)];
  const right = [run(0.9), run(0.8), null];
  for (const pair of [[limb, limb], [limb, trunk], [trunk, limb]]) {
    assert.equal(judge(...pair, right), null);
    assert.match(judge(...pair, other), /other side fits better/);
    assert.match(judge(...pair, alike), /can't be told apart/);
    assert.match(judge(...pair, [run(0.9), run(0.5), null]), /can't be told apart/, "its mirror image wasn't found");
    assert.match(judge(...pair, [run(0.9), run(0.8, 0.3)]), /can't be told apart/, "nor there, with little in common");
    // The files say that it is one side: only images that say otherwise refuse it.
    assert.equal(judge(...pair, alike, { stated: true }), null);
    assert.match(judge(...pair, other, { stated: true }), /other side fits better/);
  }
  assert.equal(judge(head, head, alike), null);
  assert.match(judge(head, head, other), /other side fits better/);
  assert.equal(S.otherSide(trunk, trunk, () => assert.fail("asked")), null);
  // Two legs in both fields, but one of the one on the other of the other.
  const legs = cylinders([[-80, 0, 60], [80, 0, 60]], { size: 400 });
  assert.equal(judge(legs, legs, alike, { shared: [[-200, 200], [-200, 200]] }), null);
  assert.match(judge(legs, legs, alike, { shared: [[-200, 40], [-40, 200]] }), /can't be told apart/);
  // PET shows little of a limb's fat: the other one's size counts.
  assert.equal(S.otherSide({ ...limb, modality: "PT" }, trunk, () => assert.fail("asked")), null);
});

test("one knee against the same and against the other, each in the middle of the magnet", () => {
  const grid = { cols: 56, rows: 56, slices: 44, spacing: 2.5, step: 3, centre: [0, 0, 5] };
  const truth = R.transform([0, 5, -4], [5, -4, 12]);
  const pair = (other, even = false) => [R.kneeVolume(grid, { side: 1, even }), R.kneeVolume({ ...grid, centre: [3, 2, 20] }, { side: other ? -1 : 1, even }, truth)];
  const match = (volumes, more = {}) => M.matchVolumes(wasm, ...volumes, { mode: "rigid", ...more });
  const same = match(pair(false));
  assert.notEqual(same.qualityLabel, "poor", same.qualityNote);
  assert.ok(R.errorMm(same.matrix, truth, [0, 0, 0]) < 3, `${R.errorMm(same.matrix, truth, [0, 0, 0])} mm off`);
  const other = match(pair(true));
  assert.equal(other.nativeQualityLabel, "good");
  assert.equal(other.qualityLabel, "poor");
  assert.match(other.qualityNote, /other side fits better/);
  assert.ok(M.matchVolumes(wasm, ...pair(true), { mode: "estimate" }).confidence < 0.3);
  // Knees whose halves are alike: only the files can tell.
  assert.match(match(pair(false, true)).qualityNote, /can't be told apart/);
  assert.equal(match(pair(false, true), { sameSide: true }).qualityLabel, "good");
});

test("one leg on the other, with both in the two fields: not aligned, wherever the tables were", () => {
  const legs = cylinders([[-80, 0, 60], [80, 0, 60]], { size: 400 });
  const moved = (mm) => R.transform([0, 0, 0], [mm, 0, 0]);
  const answer = (mm) => M.matchVolumes(answering({ multi: { matrix: moved(mm) }, from: () => ({ matrix: moved(mm) }), swapped: () => ({ matrix: moved(-mm) }) }), legs, { ...legs }, { mode: "rigid" });
  assert.equal(answer(5).qualityLabel, "good");
  for (const mm of [160, -160]) assert.match(answer(mm).qualityNote, /can't be told apart/);
});

test("two legs of which one fits: not aligned", () => {
  const legs = cylinders([[-80, 0, 60], [80, 0, 60]], { size: 400 });
  assert.equal(S.legsApart(legs), true);
  assert.equal(S.legsApart(legs, [-200, 20]), false, "one of them");
  assert.equal(S.legsApart(cylinders([[0, 0, 120], [-160, 0, 25], [160, 0, 25]], { size: 400 })), false, "arms beside a chest");
  assert.equal(S.legsApart(cylinders([[0, 0, 160]], { size: 400 })), false);
  // Turned about the one leg, the other goes sideways.
  const about = (degrees) => R.transform([0, 0, degrees], [0, 0, 0], [-80, 0, 0]);
  const answer = (degrees, moving = { ...legs }) => M.matchVolumes(answering({ multi: { matrix: about(degrees) }, from: () => ({ matrix: about(degrees) }), swapped: () => ({ matrix: about(-degrees) }) }), legs, moving, { mode: "rigid" });
  assert.equal(answer(1).qualityLabel, "good");
  assert.match(answer(7).qualityNote, /one leg fits/);
  assert.equal(answer(1, cylinders([[-80, 0, 60], [80, 0, 60]], { size: 400, table: true })).qualityLabel, "good", "a table isn't a leg");
});

test("a head, alike on both sides, is registered", () => {
  const grid = { cols: 76, rows: 84, slices: 50, spacing: 3, step: 3, centre: [0, 10, 330] };
  const truth = R.transform([3, -2, 5], [6, -4, 9], [0, 10, 330]);
  const pair = [body("CT", grid), body("CT", { ...grid, centre: [2, 8, 322] }, truth)];
  assert.deepEqual(pair.map((volume) => S.bodyPart(volume)), ["part", "part"]);
  const answer = M.matchVolumes(wasm, ...pair, { mode: "estimate" });
  assert.equal(answer.type, "rigid", answer.qualityNote);
  assert.ok(R.errorMm(answer.matrix, truth, [0, 10, 330]) < 4);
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

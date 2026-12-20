"use strict";
// What a registration is made of and what is believed of it: registration-volume.js (a series no finer than the
// registration uses) and registration-match.js (the answer of studies.register, and when it says "not aligned").
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const DECODE = path.join(__dirname, "../src/core/decode");
let V, M, S, B, R, wasm;

test.before(async () => {
  V = await import(path.join(DECODE, "registration-volume.js"));
  M = await import(path.join(DECODE, "registration-match.js"));
  S = await import(path.join(DECODE, "registration-side.js"));
  B = await import(path.join(DECODE, "registration-body.js"));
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
    return { ...builder.finish(), showsSide: true };
  });
  assert.ok(small[0].samples.length * 7 < full[0].samples.length, `${small[0].samples.length} of ${full[0].samples.length}`);
  const result = R.matchUntimed(wasm, ...small, { mode: "estimate" });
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
    const files = { sameSide: fixed === "MR" || moving === "MR" };
    const auto = R.matchUntimed(wasm, ...pair, { mode: "estimate", ...files });
    assert.equal(auto.type, "rigid");
    assert.ok(auto.confidence >= 0.5 && auto.confidence <= 1);
    assert.ok(["good", "fair"].includes(auto.qualityLabel));
    assert.equal(auto.consistent, true);
    assert.equal(auto.engine, "dcmnorm");
    assert.ok(Array.isArray(auto.profiles));
    assert.ok(R.errorMm(auto.matrix, truth) < 4, `${R.errorMm(auto.matrix, truth)} mm off`);
    const rigid = R.matchUntimed(wasm, ...pair, { mode: "rigid", ...files });
    assert.deepEqual(rigid.matrix, auto.matrix);
    assert.ok(rigid.quality > 0.4 && rigid.metric && Number.isFinite(rigid.normalizedMetric));
    assert.equal(rigid.qualityNote, null);
  });
}

test("rows and columns that aren't equally far apart", () => {
  const truth = TRUTH();
  const pair = [body("CT", { ...GRID, rows: 48, rowSpacing: 6 }), body("CT", { ...at(40), cols: 66, spacing: 6, rowSpacing: 3.6 }, truth)];
  const answer = R.matchUntimed(wasm, ...pair, { mode: "estimate" });
  assert.equal(answer.type, "rigid");
  assert.ok(R.errorMm(answer.matrix, truth) < 4, `${R.errorMm(answer.matrix, truth)} mm off`);
});

// Not aligned: no overlap, or an estimate under the viewer's limit and a poor rigid answer, also when the files state one side.
function notAligned(pair, name) {
  let auto = null;
  try {
    auto = R.matchUntimed(wasm, ...pair, { mode: "estimate", sameSide: true });
  } catch (error) {
    assert.equal(error.code, "REGISTRATION_NO_OVERLAP", error.message);
    return;
  }
  assert.ok(auto.confidence < 0.3, `${name}: confidence ${auto.confidence}`);
  assert.equal(R.matchUntimed(wasm, ...pair, { mode: "rigid", sameSide: true }).qualityLabel, "poor", name);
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

// What both volumes show under a transform, along the stacks. Dark in the third to the right, which a mirror image isn't.
const boxed = (over = {}) => {
  const { depth = 26, step = 4, colDir = [0, 1, 0], rowDir = [1, 0, 0], origin = [-100, -100, 0], normal = [0, 0, 1] } = over;
  return { width: 51, height: 41, depth, rowSpacingMm: 5, colSpacingMm: 4, rowDir, colDir, modality: "CT", showsSide: true, rescaleSlope: 1, rescaleIntercept: 0, samples: Int16Array.from({ length: 51 * 41 * depth }, (_, i) => (i % 51 < 17 ? 0 : 500)), ...over.more, positions: Array.from({ length: depth }, (_, k) => origin.map((v, i) => v + k * step * normal[i])).flat() };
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
// mm from its result, `swapped` of one that registers the fixed volume to the moving one, `mirror(n)` of the n-th with the moving
// one's mirror image, which fits worse unless it says otherwise. `ran` is called in every run.
function answering({ multi = {}, from = () => ({}), swapped = () => ({}), mirror = () => ({}), ran = () => {} }) {
  const result = { matrix: R.IDENTITY, centerMm: [0, 0, 50], quality: 0.9, qualityLabel: "good", plausible: true, consistent: true, metric: "ncc", normalizedMetric: 0.9, bodyOverlapFraction: 0.8, starts: [], stopReason: "converged", rotationAngleDeg: 0 };
  const calls = [];
  return {
    calls,
    registerVolumes(fixed, moving, options) {
      calls.push({ ...options, volumes: [fixed, moving] });
      ran();
      const other = calls.filter(({ volumes }) => volumes[1].rowDir[0] === -calls[0].volumes[1].rowDir[0]).length;
      if (moving.rowDir[0] === -calls[0].volumes[1].rowDir[0]) return { ...result, normalizedMetric: 0.6, ...mirror(other - 1) };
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
  const probes = mock.calls.slice(1, 9).filter((o) => o.volumes[0] === mock.calls[0].volumes[0]);
  assert.equal(probes.length, 6);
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

test("the time limit is for all the runs together; what isn't confirmed in time is poor", (t) => {
  // A clock that only the runs move.
  let now = 1000;
  t.mock.method(performance, "now", () => now);
  const taking = (ms) => answering({ ran: () => (now += ms) });
  const within = taking(20);
  assert.equal(ask(within, { timeLimitMs: 5000 }).qualityLabel, "good");
  assert.deepEqual(within.calls.map((o) => o.timeLimitMs), within.calls.map((_, i) => 5000 - 20 * i));
  const late = taking(30);
  const answer = ask(late, { timeLimitMs: 45 });
  assert.deepEqual([answer.qualityLabel, answer.stopReason], ["poor", "time-limit"]);
  assert.match(answer.qualityNote, /no time/);
  assert.equal(late.calls.length, 2);
  const cut = ask(answering({ from: () => ({ stopReason: "time-limit" }) }));
  assert.deepEqual([cut.qualityLabel, cut.stopReason], ["poor", "time-limit"]);
  // 20 s when nobody says otherwise, for both modes.
  for (const mode of ["estimate", "rigid"]) {
    const usual = { ...taking(0), estimateTranslation: () => ({ matrix: R.IDENTITY, translationMm: [0, 0, 0], confidence: 0.9, overlapMm: 60 }) };
    ask(usual, { mode });
    assert.equal(usual.calls[0].timeLimitMs, 20000, mode);
  }
});

// The first pair of "of one body" above, which is rigid with the time it takes.
test("a pair that matches, and no time at all: the estimate's translation, not aligned, and a poor rigid answer", () => {
  const pair = [body("CT", GRID), body("CT", at(40), TRUTH())];
  const auto = M.matchVolumes(wasm, ...pair, { mode: "estimate", timeLimitMs: 0.001 });
  assert.equal(auto.type, "translation");
  assert.ok(auto.confidence < 0.3, `confidence ${auto.confidence}`);
  assert.ok(auto.estimateConfidence > 0.3, "the estimate itself was sure");
  const rigid = M.matchVolumes(wasm, ...pair, { mode: "rigid", timeLimitMs: 0.001 });
  assert.deepEqual([rigid.qualityLabel, rigid.stopReason], ["poor", "time-limit"]);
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

test("what of a volume is body and what is air, with noise in the air too", () => {
  const grid = { cols: 64, rows: 64, slices: 20, spacing: 2.5, step: 3, centre: [0, 0, 5] };
  for (const noisy of [0, 0.08, 0.16]) {
    const map = B.bodyMap(R.kneeVolume(grid, { side: 1, noisy }));
    assert.deepEqual([map.width, map.height, map.depth, map.colSpacingMm], [32, 32, 10, 5]);
    let [inside, outside, wrong] = [0, 0, 0];
    map.body.forEach((body, i) => {
      const [x, y] = [i % 32, Math.floor(i / 32) % 32].map((v, axis) => map.positions[axis] + v * 5);
      const mm = Math.hypot(x, y);
      if (mm < 55) { inside += 1; wrong += body ? 0 : 1; }
      if (mm > 70) { outside += 1; wrong += body ? 1 : 0; }
    });
    assert.ok(inside > 2000 && outside > 2000);
    assert.ok(wrong < 0.03 * (inside + outside), `${wrong} of ${inside + outside} at ${noisy}`);
  }
  // Stored values with their slices' rescale: a PET's differ from slice to slice.
  const two = { ...R.bodyVolume("PT", { ...grid, slices: 2, step: 5, value: ([x]) => (x < 0 ? 1000 : 0) }), rescaleSlope: [1, 0.001] };
  assert.deepEqual([...B.bodyMap(two).body.subarray(0, 32)], Array.from({ length: 32 }, (_, i) => (i < 16 ? 1 : 0)));
  assert.equal(B.bodyMap(two).body.subarray(32 * 32).some(Boolean), false);
});

test("a result stands when the mirror image fits clearly worse at its best place, found twice", () => {
  const at = (mm) => R.transform([0, 0, 0], [0, 0, mm]);
  const run = (normalizedMetric, mm = 0, bodyOverlapFraction = 0.8) => ({ normalizedMetric, bodyOverlapFraction, matrix: at(mm) });
  const apartMm = (a, b) => Math.abs(a[11] - b[11]);
  // In the part that both show, the fits differ as they do in all of it, unless told otherwise.
  const judge = (mirrors, settled = false, { images = true, ...common } = {}) => S.otherSide(run(0.9), mirrors, { settled, images, apartMm, compare: (own, mirror) => ({ own: 0.9, mirror: mirrors.find((m) => m && m.matrix === mirror).normalizedMetric, share: 0.9, ...common }) });
  const none = /can't be told apart/;
  assert.equal(judge([run(0.8), run(0.8, 3), null]), null);
  assert.match(judge([run(0.88), run(0.88)]), none, "not clearly");
  assert.match(judge([run(0.92), run(0.92)]), none);
  assert.match(judge([run(0.94), run(0.4)]), /other side fits better/);
  // Runs that were lost say nothing.
  assert.match(judge([null, null]), none);
  assert.match(judge([run(0.5), null]), none, "one alone");
  assert.match(judge([run(0.5), run(0.8, 40)]), none, "two places");
  assert.match(judge([run(0.8), run(0.8, 40)]), none, "as good, but elsewhere");
  assert.match(judge([run(0.8, 0, 0.3), run(0.8, 0, 0.3)]), none, "little in common");
  // It fits worse only because it covers another part, or they have next to nothing to be compared in.
  assert.match(judge([run(0.8), run(0.8)], false, { mirror: 0.88 }), none);
  assert.match(judge([run(0.8), run(0.8)], false, { share: 0.4 }), none);
  // Images that can't say it, however much worse the mirror image fits. They can still say no.
  for (const mirrors of [[run(0.5), run(0.5)], [null, null]]) assert.match(judge(mirrors, false, { images: false }), /the files don't say which side/);
  assert.equal(judge([run(0.8), run(0.8)], true, { images: false }), null);
  for (const settled of [true, false]) assert.match(judge([run(0.94), run(0.4)], settled, { images: false }), /other side fits better/);
  // The files say which side it is, or that it is in the midline: only images that say otherwise refuse it.
  for (const mirrors of [[null, null], [run(0.5), null], [run(0.92), run(0.92)]]) assert.equal(judge(mirrors, true), null);
  assert.match(judge([run(0.94), null], true), /other side fits better/);
  assert.match(S.otherSide(null, [run(0.5), run(0.5)], { settled: true, apartMm }), /other starts disagree/);
});

test("a run of the mirror image that was lost doesn't count as one that fits worse", () => {
  const lost = { mirror: (n) => ({ normalizedMetric: 0.52 - 0.02 * n, matrix: R.transform([0, 0, 0], [0, 0, 30 * n]) }) };
  assert.match(ask(answering(lost)).qualityNote, /can't be told apart/);
  assert.equal(ask(answering(lost), { sameSide: true }).qualityLabel, "good");
  assert.equal(ask(answering(lost), { midline: true }).qualityLabel, "good");
  assert.equal(ask(answering({})).qualityLabel, "good", "found by all of them");
});

// Whatever the field shows of them: nothing but the joint, air with noise in it, a whole cross-section.
for (const [name, joint, fov, spacing] of [
  ["a knee that fills its field", { mixed: 0.4 }, 120, 2.5],
  ["a knee that fills its field, with noise", { mixed: 0.4, noisy: 0.12 }, 120, 2.5],
  ["a knee with noise in the air around it", { mixed: 0.4, noisy: 0.12 }, 160, 2.5],
  ["a hip as large as a cross-section", { mixed: 0.4, size: 1.7 }, 204, 4.25],
]) {
  test(`${name}, much the same on both sides: not aligned to the other side, nor to its own without a word of the files`, () => {
    const cols = fov / spacing;
    const grid = { cols, rows: cols, slices: 44, spacing, step: 3, centre: [0, 0, 5] };
    const truth = R.transform([4, 3, 5], [5, -4, 12]);
    const match = (side, more) => R.matchUntimed(wasm, R.kneeVolume(grid, { side: 1, ...joint }), R.kneeVolume({ ...grid, centre: [3, 2, 12] }, { side, ...joint }, truth), { mode: "rigid", ...more });
    const other = match(-1);
    assert.equal(other.nativeQualityLabel, "good");
    assert.equal(other.qualityLabel, "poor");
    assert.match(other.qualityNote, /other side fits better|the files don't say which side/);
    assert.match(match(1).qualityNote, /the files don't say which side/);
    const said = match(1, { sameSide: true });
    assert.equal(said.qualityLabel, "good");
    assert.ok(R.errorMm(said.matrix, truth, [0, 0, 0]) < 3);
  });
}

// A coil beside the knee makes the one side bright, in both scans the same one: the mirror image is dark where it is bright, so it
// fits clearly worse for the other knee too.
test("an MR's images never settle left and right: not aligned without a word of the files, whatever fits", () => {
  const joint = { mixed: 0.35, spot: 1 };
  const grid = { cols: 64, rows: 64, slices: 44, spacing: 2.2, step: 2.5, centre: [0, 0, 0] };
  const truth = R.transform([2, -2, 3], [5, -4, 6]);
  const knee = (side, over, ...seen) => ({ ...R.kneeVolume(grid, { side, ...joint }, ...seen), ...over });
  const pair = (side, over) => [knee(1, over), knee(side, over, truth)];
  for (const side of [1, -1]) {
    assert.throws(() => R.matchUntimed(wasm, ...pair(side), { mode: "estimate" }), { code: "REGISTRATION_SIDE_UNKNOWN" });
    const asked = R.matchUntimed(wasm, ...pair(side), { mode: "rigid" });
    assert.equal(asked.nativeQualityLabel, "good");
    assert.deepEqual([asked.qualityLabel, asked.qualityNote, asked.sideNote], ["poor", "the files don't say which side", "the files don't say which side"]);
  }
  assert.equal(R.matchUntimed(wasm, ...pair(1), { mode: "estimate", sameSide: true }).type, "rigid");
  // Which images may: those whose headers say so (showsSide), when both are.
  const [ct, pet] = [{ modality: "CT" }, { modality: "PT" }];
  const answers = { estimateTranslation: () => ({ matrix: R.IDENTITY, translationMm: [0, 0, 0], confidence: 0.9, overlapMm: 60 }) };
  const type = (a, b, more) => M.matchVolumes({ ...answering({}), ...answers }, boxed({ more: a }), boxed({ more: b }), { mode: "estimate", ...more }).type;
  for (const pairOf of [[ct, ct], [ct, pet], [pet, pet]]) assert.equal(type(...pairOf), "rigid");
  for (const other of [{ modality: "MR", showsSide: false }, { modality: "CT", showsSide: false }, { modality: "PT", showsSide: false }, { modality: "CT", showsSide: undefined }, { modality: "", showsSide: false }]) {
    for (const pairOf of [[ct, other], [other, pet], [other, other]]) {
      assert.throws(() => type(...pairOf), { code: "REGISTRATION_SIDE_UNKNOWN" }, JSON.stringify(pairOf));
      assert.equal(type(...pairOf, { sameSide: true }), "rigid");
      assert.equal(type(...pairOf, { midline: true }), "rigid");
    }
  }
});

// Both fits are measured on the same blocks: those that all three series show, under their own matrices.
test("which series' images may say the side: every image a CT in HU, or a PET with its attenuation corrected for", () => {
  const CT = { Modality: "CT", SOPClassUID: "1.2.840.10008.5.1.4.1.1.2", ImageType: ["ORIGINAL", "PRIMARY", "AXIAL"] };
  const PT = { Modality: "PT", SOPClassUID: "1.2.840.10008.5.1.4.1.1.128", CorrectedImage: ["DECY", "ATTN"] };
  const group = (RescaleType) => [{ PixelValueTransformationSequence: [{ RescaleType }] }];
  for (const image of [CT, { ...CT, RescaleType: "HU" }, { ...CT, RescaleType: " hu " }, { ...CT, Modality: " ct " }, { ...CT, RescaleType: "" },
    { ...CT, SOPClassUID: "1.2.840.10008.5.1.4.1.1.2.1", SharedFunctionalGroupsSequence: group("HU"), AcquisitionType: "SPIRAL" }, { ...CT, AcquisitionType: "STATIONARY", SeriesDescription: "CB COLLIMATED BEAM" },
    PT, { ...PT, AttenuationCorrected: "YES" }, { ...PT, CorrectedImage: undefined, AttenuationCorrected: "YES" }]) {
    assert.equal(S.showsSide([image, image]), true, JSON.stringify(image));
  }
  for (const image of [{ ...CT, RescaleType: "US" }, { ...CT, RescaleType: "HU_MOD" }, { ...CT, SharedFunctionalGroupsSequence: group("US") }, { ...CT, PerFrameFunctionalGroupsSequence: [...group("HU"), ...group("US")] },
    // X-Ray 3D Craniofacial, Secondary Capture, and one that says it in words.
    { ...CT, SOPClassUID: "1.2.840.10008.5.1.4.1.1.13.1.2" }, { ...CT, SOPClassUID: "1.2.840.10008.5.1.4.1.1.7.3" }, { ...CT, SOPClassUID: undefined },
    { ...CT, AcquisitionType: "CONE_BEAM" }, { ...CT, ImageType: ["ORIGINAL", "PRIMARY", "AXIAL", "CBCT"] }, { ...CT, SeriesDescription: "Knee_CBCT_0.3" }, { ...CT, ScanOptions: "CONE-BEAM" }, { ...CT, ProtocolName: "Conebeam ankle" },
    { ...PT, AttenuationCorrected: "NO" }, { ...PT, CorrectedImage: ["DECY"] }, { ...PT, CorrectedImage: undefined }, { ...PT, Modality: "NM" }, { ...CT, Modality: "MR" }, { ...CT, Modality: undefined }, { ...CT, Modality: ["CT", "MR"] }]) {
    assert.equal(S.showsSide([image, image]), false, JSON.stringify(image));
    // One image that doesn't say it is enough, wherever it is in the series.
    const other = image.Modality === "PT" ? PT : CT;
    for (const series of [[image, other, other], [other, other, image]]) assert.equal(S.showsSide(series), false, JSON.stringify(image));
  }
  assert.equal(S.modalityOfSeries([CT, { ...CT, Modality: "ct" }]), "CT");
  assert.equal(S.modalityOfSeries([CT, { ...CT, Modality: "MR" }]), "");
});

test("a result says that its side isn't settled, also when something else is wrong first", () => {
  const asked = (over, more = {}) => {
    const { qualityLabel, qualityNote, sideNote } = M.matchVolumes(answering({ multi: { quality: 0.3 } }), boxed({ more: over }), boxed({ more: over }), { mode: "rigid", ...more });
    return [qualityLabel, qualityNote, sideNote];
  };
  for (const over of [{ modality: "MR", showsSide: false }, {}]) {
    assert.deepEqual(asked(over), ["poor", "the two series match too little", "the files don't say which side"]);
    assert.deepEqual(asked(over, { sameSide: true }), ["poor", "the two series match too little", null]);
    assert.deepEqual(asked(over, { midline: true }), ["poor", "the two series match too little", null]);
  }
  assert.equal(M.matchVolumes(answering({}), boxed(), boxed(), { mode: "rigid" }).sideNote, null);
});

test("the series and its mirror image are compared in the part that both show", () => {
  const grid = { cols: 40, rows: 40, slices: 30, spacing: 4, step: 4, centre: [0, 0, 0] };
  const truth = R.transform([5, 3, 8], [6, -4, 10]);
  const map = (side, from = grid) => B.bodyMap(R.kneeVolume(from, { side }));
  // Evenly rising values are the same between the blocks' middles, in oblique and leaning slices too.
  const rising = { ...grid, centre: [10, 0, 5], tilt: 1.5, rowDir: [0.8, 0.6, 0], colDir: [0, 0, -1], value: ([x, y, z]) => 900 + 3 * x + 2 * y + z };
  const at = B.valuesUnder(B.bodyMap(R.bodyVolume("MR", rising, truth)), truth);
  for (const p of [[0, 0, 0], [20, -10, 15], [-12, 9, -20]]) assert.ok(Math.abs(at(...p) - rising.value(p)) < 1, `${p}: ${at(...p)}, not ${rising.value(p)}`);
  assert.equal(at(500, 0, 0), NaN);
  // The other knee as its mirror image is the one knee.
  const fixed = map(1);
  const alike = S.compared(fixed, map(-1), S.mirrored(map(-1), 0), R.IDENTITY, R.IDENTITY);
  assert.ok(alike.mirror > 0.97 && alike.own < alike.mirror - 0.05 && alike.share > 0.9, JSON.stringify(alike));
  // Another modality says the same in other numbers.
  const pet = S.compared(fixed, { ...map(-1), modality: "PT" }, { ...S.mirrored(map(-1), 0), modality: "PT" }, R.IDENTITY, R.IDENTITY);
  assert.ok(pet.mirror > pet.own + 0.05, JSON.stringify(pet));
  // A mirror image that lies beside it leaves next to nothing to compare.
  assert.ok(S.compared(fixed, fixed, S.mirrored(fixed, 0), R.IDENTITY, R.transform([0, 0, 0], [130, 0, 0])).share < 0.3);
});

test("one knee against the same and against the other, each in the middle of the magnet", () => {
  const grid = { cols: 56, rows: 56, slices: 44, spacing: 2.5, step: 3, centre: [0, 0, 5] };
  const truth = R.transform([0, 5, -4], [5, -4, 12]);
  const pair = (other, even = false) => [R.kneeVolume(grid, { side: 1, even, modality: "CT" }), R.kneeVolume({ ...grid, centre: [3, 2, 20] }, { side: other ? -1 : 1, even, modality: "CT" }, truth)];
  const match = (volumes, more = {}) => R.matchUntimed(wasm, ...volumes, { mode: "rigid", ...more });
  const same = match(pair(false));
  assert.notEqual(same.qualityLabel, "poor", same.qualityNote);
  assert.ok(R.errorMm(same.matrix, truth, [0, 0, 0]) < 3, `${R.errorMm(same.matrix, truth, [0, 0, 0])} mm off`);
  const other = match(pair(true));
  assert.equal(other.nativeQualityLabel, "good");
  assert.equal(other.qualityLabel, "poor");
  assert.match(other.qualityNote, /other side/);
  assert.ok(R.matchUntimed(wasm, ...pair(true), { mode: "estimate" }).confidence < 0.3);
  // Knees whose halves are alike: only the files can tell.
  assert.match(match(pair(false, true)).qualityNote, /can't be told apart/);
  assert.equal(match(pair(false, true), { sameSide: true }).qualityLabel, "good");
});

test("one leg on the other, with both in the two fields: not aligned, wherever the tables were", () => {
  const legs = cylinders([[-80, 0, 60], [80, 0, 60]], { size: 400 });
  const moved = (mm) => R.transform([0, 0, 0], [mm, 0, 0]);
  const answer = (mm) => M.matchVolumes(answering({ multi: { matrix: moved(mm) }, from: () => ({ matrix: moved(mm) }), swapped: () => ({ matrix: moved(-mm) }), mirror: () => ({ normalizedMetric: mm === 5 ? 0.6 : 0.9 }) }), legs, { ...legs }, { mode: "rigid" });
  assert.equal(answer(5).qualityLabel, "good");
  for (const mm of [160, -160]) assert.match(answer(mm).qualityNote, /can't be told apart/);
});

test("two legs of which one fits: not aligned", () => {
  const legs = cylinders([[-80, 0, 60], [80, 0, 60]], { size: 400 });
  assert.equal(B.legsApart(B.bodyMap(legs)), true);
  assert.equal(B.legsApart(B.bodyMap(legs), [-200, 20]), false, "one of them");
  assert.equal(B.legsApart(B.bodyMap(cylinders([[0, 0, 120], [-160, 0, 25], [160, 0, 25]], { size: 400 }))), false, "arms beside a chest");
  assert.equal(B.legsApart(B.bodyMap(cylinders([[0, 0, 160]], { size: 400 }))), false);
  // Turned about the one leg, the other goes sideways.
  const about = (degrees) => R.transform([0, 0, degrees], [0, 0, 0], [-80, 0, 0]);
  const answer = (degrees, moving = { ...legs }) => M.matchVolumes(answering({ multi: { matrix: about(degrees) }, from: () => ({ matrix: about(degrees) }), swapped: () => ({ matrix: about(-degrees) }), mirror: () => ({ matrix: R.transform([0, 0, 0], [60, 0, 0]) }) }), legs, moving, { mode: "rigid", sameSide: true });
  assert.equal(answer(1).qualityLabel, "good");
  assert.match(answer(7).qualityNote, /one part fits/);
  assert.equal(answer(1, cylinders([[-80, 0, 60], [80, 0, 60]], { size: 400, table: true })).qualityLabel, "good", "a table isn't a leg");
});

test("a head, alike on both sides, is registered when the files say that it is one", () => {
  const grid = { cols: 76, rows: 84, slices: 50, spacing: 3, step: 3, centre: [0, 10, 330] };
  const truth = R.transform([3, -2, 5], [6, -4, 9], [0, 10, 330]);
  const pair = [body("CT", grid), body("CT", { ...grid, centre: [2, 8, 322] }, truth)];
  assert.equal(R.matchUntimed(wasm, ...pair, { mode: "estimate" }).type, "translation");
  const answer = R.matchUntimed(wasm, ...pair, { mode: "estimate", midline: true });
  assert.equal(answer.type, "rigid", answer.qualityNote);
  assert.ok(R.errorMm(answer.matrix, truth, [0, 10, 330]) < 4);
});

test("too few slices are refused before anything is matched", () => {
  const whole = body("CT", GRID);
  for (const few of [body("CT", at(60, 4)), body("CT", { ...at(60, 12), step: 1 })]) {
    for (const pair of [[whole, few], [few, whole]]) {
      assert.throws(() => R.matchUntimed(wasm, ...pair, { mode: "estimate" }), { code: "REGISTRATION_TOO_FEW_SLICES" });
    }
  }
});

test("air, and no overlap: the code the viewer knows", () => {
  const air = { ...body("CT", at(60, 20)) };
  air.samples = new Int16Array(air.samples.length).fill(-1000);
  for (const mode of ["estimate", "rigid"]) assert.throws(() => R.matchUntimed(wasm, body("CT", GRID), air, { mode }), { code: "REGISTRATION_NO_OVERLAP" });
});

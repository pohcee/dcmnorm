// estimateTranslation and registerVolumes on their own: known transforms are found, the ways to
// hand in a volume agree, and what can't be registered is refused with a code and leaves the
// instance working. registration-parity.mjs compares them with the Node binding.
//
// Needs the built wasm package (../pkg, ./build.sh). DCMNORM_REGISTRATION_BENCH=1 runs only the
// timing of a 512x512x300 pair against another, with the peak wasm memory.

import assert from "node:assert";

import { estimateTranslation, finishVolume, planVolume, registerVolumes } from "../pkg/dcmnorm_wasm.js";
import { CT_FIXED, CT_MOVING, IDENTITY, TRUTH, UNTIMED, assertCoded, difference, series, thrown, wasm } from "./registration-cases.mjs";

if (process.env.DCMNORM_REGISTRATION_BENCH) {
  bench();
} else {
  main();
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
  const calls = [started];
  const result = registerVolumes(fixed, moving, UNTIMED, () => { calls.push(performance.now()); });
  calls.push(performance.now());
  const gaps = calls.slice(1).map((t, i) => t - calls[i]);
  const off = difference(result.matrix, TRUTH);
  console.log(`registerVolumes 512x512x300: ${(calls.at(-1) - started).toFixed(0)} ms (${result.timingMs.toFixed(0)} without the copy), `
    + `${result.metricEvaluations} evaluations, ${calls.length - 2} progress calls, ${gaps[0].toFixed(0)} ms before the first and at most `
    + `${Math.max(...gaps.slice(1)).toFixed(0)} ms between two, off by ${off.mm.toFixed(2)} mm ${off.degrees.toFixed(3)} degrees, ${result.qualityLabel}, ${peak()}`);
}

function main() {
  const ct = [series("CT", "CT", CT_FIXED), series("CT", "CT", CT_MOVING, TRUTH)];
  const [fixed, moving] = ct.map((s) => s.volume);
  const options = { ...UNTIMED, levelsMm: [8] };

  // -- The known transform ------------------------------------------------------------------------
  const found = registerVolumes(fixed, moving, UNTIMED);
  const off = difference(found.matrix, TRUTH);
  assert.ok(off.mm < 0.5 && off.degrees < 0.1, JSON.stringify(off));
  assert.deepStrictEqual([found.qualityLabel, found.stopReason, found.plausible], ["good", "converged", true]);
  assert.ok(Math.abs(estimateTranslation(fixed, moving).translationMm[2] - TRUTH[11]) < 10);
  const once = registerVolumes(fixed, moving, options);

  // -- The ways to say where the slices are ----------------------------------------------------------
  const { normalDir, ...noNormal } = fixed;
  const headFirst = reverseSlices(fixed);
  const { positions } = headFirst;
  for (const [what, volume] of [
    ["no normalDir", noNormal],
    ["last slice first, by positions", headFirst],
    ["last slice first, by positions and normalDir", { ...headFirst, normalDir: normalDir.map((v) => -v) }],
    ["last slice first, by origin and normalDir", { ...headFirst, positions: undefined, origin: positions.slice(0, 3), normalDir: normalDir.map((v) => -v) }],
    ["shuffled", shuffleSlices(fixed)],
  ]) {
    assert.deepStrictEqual(registerVolumes(volume, moving, options).matrix, once.matrix, what);
  }
  // Directions as a DS rounds them: normalized, not taken as a scale.
  const rounded = registerVolumes({ ...fixed, rowDir: [1.0005, 0, 0], colDir: [0, 0.9995, 0], normalDir: [0, 0, 1.0005] }, moving, options);
  assert.deepStrictEqual(rounded.matrix, once.matrix, "rounded directions");
  // Rows and columns a little off a right angle are made exactly square: no shear is left.
  const skewed = (by) => [by, Math.sqrt(1 - by * by), 0];
  for (const by of [0.0015, -0.0015]) {
    for (const change of [{ colDir: skewed(by) }, { colDir: skewed(by), normalDir: undefined }]) {
      const result = registerVolumes({ ...fixed, ...change }, moving, UNTIMED);
      const error = difference(result.matrix, TRUTH);
      assert.ok(error.mm < 0.3, `a skew of ${by}: ${error.mm} mm from the truth`);
    }
  }
  // An oblique stack as scanners that write three decimals give it.
  const [a, b] = [0.31, 0.22];
  const oblique = series("CT", "CT", {
    ...CT_FIXED, orientation: [Math.cos(a), Math.sin(a), 0, -Math.sin(a) * Math.cos(b), Math.cos(a) * Math.cos(b), Math.sin(b)],
  }).volume;
  const three = (v) => v.map((x) => Math.round(x * 1000) / 1000);
  const exact = registerVolumes(oblique, moving, UNTIMED);
  assert.ok(difference(exact.matrix, TRUTH).mm < 0.5, "oblique");
  for (const [what, change] of [
    ["without a normal", { normalDir: undefined }],
    ["with its normal", { normalDir: three(oblique.normalDir) }],
  ]) {
    const result = registerVolumes({ ...oblique, rowDir: three(oblique.rowDir), colDir: three(oblique.colDir), ...change }, moving, UNTIMED);
    const error = difference(result.matrix, exact.matrix);
    assert.ok(error.mm < 0.3, `three decimals, ${what}: ${error.mm} mm`);
  }

  // -- The geometry planVolume and the texture exports give goes in as it is -----------------------------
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

  // -- Cancelling, progress and the time limit -------------------------------------------------------------
  let calls = 0;
  const stopAt = (n) => () => { calls += 1; return calls < n; };
  const cancelled = (what, options, n) => {
    calls = 0;
    assertCoded(thrown(() => registerVolumes(fixed, moving, options, stopAt(n)), what), "DV_REGISTRATION_CANCELLED", "registration cancelled", what);
    assert.strictEqual(calls, n, `${what}: called again after it said to stop`);
  };
  for (const n of [1, 2, 5]) cancelled(`cancel ${n}`, UNTIMED, n);
  // Also while a later start is running.
  const wrong = [...TRUTH];
  wrong[11] += 150;
  const several = { ...UNTIMED, levelsMm: [8, 4], initialize: "multi", initialMatrix: wrong };
  let all = 0;
  registerVolumes(fixed, moving, several, () => { all += 1; });
  for (const n of [Math.floor(all / 2), all - 1, all]) cancelled(`several starts, cancel ${n} of ${all}`, several, n);

  const progress = [];
  const followed = registerVolumes(fixed, moving, UNTIMED, (p) => { progress.push(p); });
  assert.deepStrictEqual([...new Set(progress.map((p) => p.level))], [0, 1, 2, 3]);
  assert.deepStrictEqual([...new Set(progress.map((p) => p.spacingMm))], [0, 8, 4, 2]);
  assert.ok(progress.every((p, i) => p.levels === 3 && p.elapsedMs >= 0
    && (i === 0 || (p.evaluations >= progress[i - 1].evaluations && p.elapsedMs >= progress[i - 1].elapsedMs))));
  assert.ok(progress.at(-1).evaluations <= followed.metricEvaluations);
  assert.deepStrictEqual(followed.matrix, found.matrix, "watching changes nothing");
  const failure = new TypeError("the page's own");
  assert.strictEqual(thrown(() => registerVolumes(fixed, moving, UNTIMED, () => { throw failure; }), "a callback that throws"), failure);
  assertCoded(thrown(() => registerVolumes(fixed, moving, UNTIMED, 5), "no function"), "DV_REGISTRATION_ARGUMENT");

  const limited = registerVolumes(fixed, moving, { timeLimitMs: 1, initialize: "none", initialMatrix: IDENTITY });
  assert.deepStrictEqual([limited.stopReason, limited.qualityLabel, limited.converged], ["time-limit", "poor", false]);

  // -- Slices that make no volume ------------------------------------------------------------------------------
  const refused = (what, change, message) => {
    const volume = { ...fixed, ...change };
    for (const call of [() => registerVolumes(volume, moving), () => registerVolumes(moving, volume), () => estimateTranslation(volume, moving)]) {
      const error = thrown(call, what);
      assertCoded(error, "DV_REGISTRATION_GEOMETRY", typeof message === "string" ? message : undefined, what);
      if (message instanceof RegExp) assert.match(error.message, message, what);
    }
  };
  const missing = (attribute) => `missing or unparseable ${attribute} - MPR requires full slice geometry`;
  const along = (step) => Array.from({ length: depth }, (_, k) => fixed.origin.map((v, a) => v + k * step[a])).flat();
  const scaled = (v, by) => v.map((x) => x * by);
  for (const [what, change, message] of [
    ["one slice", { depth: 1, samples: fixed.samples.subarray(0, fixed.width * fixed.height) }, "not enough slices to build a volume: found 1, need at least 2"],
    ["sheared beyond any tilt", { positions: along([60, 0, 4]) }, /too far for one tilted acquisition/],
    ["every slice in one place", { positions: along([0, 0, 0]) }, /the same spatial position/],
    ["no slice spacing", { sliceSpacingMm: 0 }, /the same spatial position/],
    ["NaN origin", { origin: [0, NaN, 0] }, missing("ImagePositionPatient")],
    ["endless origin", { origin: [0, 0, Infinity] }, missing("ImagePositionPatient")],
    ["NaN position", { positions: new Float64Array(depth * 3).fill(NaN) }, missing("ImagePositionPatient")],
    ["NaN slice spacing", { sliceSpacingMm: NaN }, missing("ImagePositionPatient")],
    ["NaN row spacing", { rowSpacingMm: NaN }, missing("PixelSpacing")],
    ["no column spacing", { colSpacingMm: 0 }, missing("PixelSpacing")],
    ["negative spacing", { colSpacingMm: -1 }, missing("PixelSpacing")],
    ["NaN orientation", { rowDir: [NaN, 0, 0] }, missing("ImageOrientationPatient")],
    ["no orientation", { colDir: [0, 0, 0] }, missing("ImageOrientationPatient")],
    ["skewed axes", { colDir: [0.6, 0.8, 0] }, /rowDir and colDir are not at right angles/],
    ["axes skewed by 0.005", { colDir: skewed(0.005) }, /rowDir and colDir are not at right angles/],
    ["axes skewed by 0.0099, with positions", { colDir: skewed(0.0099), positions: along([0, 0, 4]) }, /rowDir and colDir are not at right angles/],
    ["a kilometre long", { sliceSpacingMm: 1e6 }, /mm from the origin/],
    // A direction's length is no scale: it would move the slices and still look like a good match.
    ["rowDir x1.2", { rowDir: scaled(fixed.rowDir, 1.2) }, /rowDir must be a unit vector/],
    ["rowDir x1.2, no normalDir", { rowDir: scaled(fixed.rowDir, 1.2), normalDir: undefined }, /rowDir must be a unit vector/],
    ["rowDir x0.997", { rowDir: scaled(fixed.rowDir, 0.997) }, /rowDir must be a unit vector/],
    ["colDir x1.2", { colDir: scaled(fixed.colDir, 1.2) }, /colDir must be a unit vector/],
    ["colDir x1.2, with positions", { colDir: scaled(fixed.colDir, 1.2), positions: along([0, 0, 4]) }, /colDir must be a unit vector/],
    ["normalDir x1.2", { normalDir: scaled(normalDir, 1.2) }, /normalDir must be a unit vector/],
    ["normalDir x1.2, with positions", { normalDir: scaled(normalDir, 1.2), positions: along([0, 0, 4]) }, /normalDir must be a unit vector/],
    ["no length of normalDir", { normalDir: [0, 0, 0] }, /normalDir must be a unit vector/],
    ["NaN normalDir", { normalDir: [0, 0, NaN] }, /normalDir must be a unit vector/],
    ["a normalDir leaning by 0.003", { normalDir: [0, 0.003, 1] }, /normalDir is not at right angles/],
    ["a leaning normalDir", { normalDir: [0, 0.6, 0.8] }, /normalDir is not at right angles/],
    ["a leaning normalDir, with positions", { normalDir: [0.6, 0, 0.8], positions: along([0, 0, 4]) }, /normalDir is not at right angles/],
    ["normalDir against the positions", { normalDir: scaled(normalDir, -1), positions: along([0, 0, 4]) }, /normalDir points the other way/],
    ["a negative slice spacing", { sliceSpacingMm: -4 }, /normalDir points the other way/],
  ]) {
    refused(what, change, message);
  }

  // -- Arguments ---------------------------------------------------------------------------------------------------
  for (const [what, change] of [
    ["no samples", { samples: undefined }],
    ["bytes", { samples: new Uint8Array(fixed.samples.length) }],
    ["too few samples", { samples: fixed.samples.subarray(1) }],
    ["no width", { width: undefined }],
    ["half a row", { height: 1.5 }],
    ["sizes the samples don't have", { width: 65535, height: 65535, depth: 65535 }],
    ["two numbers of an origin", { origin: [0, 0] }],
    ["too few positions", { positions: [0, 0, 0] }],
    ["NaN slope", { rescaleSlope: NaN }],
    ["a slope for one slice", { rescaleSlope: [1] }],
  ]) {
    assertCoded(thrown(() => registerVolumes({ ...fixed, ...change }, moving), what), "DV_REGISTRATION_ARGUMENT", undefined, what);
  }
  assertCoded(thrown(() => registerVolumes(null, moving), "null"), "DV_REGISTRATION_ARGUMENT");
  assertCoded(thrown(() => registerVolumes(fixed, undefined), "undefined"), "DV_REGISTRATION_ARGUMENT");

  // -- Memory --------------------------------------------------------------------------------------------------------
  // maxMemoryBytes is a cap: a pair that needs little isn't refused for a large one.
  for (const maxMemoryBytes of [4e9, 1e300, Infinity]) {
    assert.deepStrictEqual(registerVolumes(fixed, moving, { ...options, maxMemoryBytes }).matrix, once.matrix, `maxMemoryBytes ${maxMemoryBytes}`);
  }
  for (const maxMemoryBytes of [NaN, 0, -1, -Infinity]) {
    assertCoded(thrown(() => registerVolumes(fixed, moving, { ...options, maxMemoryBytes }), `maxMemoryBytes ${maxMemoryBytes}`),
      "DV_REGISTRATION_ARGUMENT", "maxMemoryBytes must be a positive number");
  }
  // Too small for working images that could register: at 1e5 they would be so coarse that a result
  // 7 mm off looked good. A cap that is only tight works, and a volume with no body says so.
  const air = { ...fixed, samples: new Int16Array(fixed.samples.length) };
  for (const maxMemoryBytes of [0.5, 1, 1000, 1e5, 5e5]) {
    const what = `maxMemoryBytes ${maxMemoryBytes}`;
    assertCoded(thrown(() => registerVolumes(fixed, moving, { ...options, maxMemoryBytes }), what),
      "DV_REGISTRATION_MEMORY", "registration: maxMemoryBytes is too small for these volumes", what);
  }
  const tight = registerVolumes(fixed, moving, { ...options, maxMemoryBytes: 1e6 });
  assert.ok(tight.levels[0].spacingMm > 8 && difference(tight.matrix, TRUTH).mm < 2, JSON.stringify(tight.levels));
  assertCoded(thrown(() => registerVolumes(air, moving, { ...options, maxMemoryBytes: 1e6 }), "air"), "DV_REGISTRATION_EMPTY");
  // Never copied, so the zeros cost nothing.
  const large = (slices, tilt) => ({
    samples: new Int16Array(512 * 512 * slices), width: 512, height: 512, depth: slices, rowSpacingMm: 0.8, colSpacingMm: 0.8,
    rowDir: [1, 0, 0], colDir: [0, 1, 0], modality: "CT", positions: Array.from({ length: slices }, (_, k) => [-200, -200 + k * tilt, k * 0.6]).flat(),
  });
  const before = wasm.memory.buffer.byteLength;
  for (const [what, volume, options] of [
    ["2500 slices", large(2500, 0), {}],
    // A straight stack of this size fits: its straightened copy does not.
    ["1300 tilted slices", large(1300, 0.1), {}],
    ["full resolution without a cap", large(900, 0), { levelsMm: [0.5], maxMemoryBytes: Infinity }],
  ]) {
    assertCoded(thrown(() => registerVolumes(volume, volume, options), what), "DV_REGISTRATION_MEMORY", undefined, what);
  }
  assertCoded(thrown(() => { const v = large(1300, 0.1); estimateTranslation(v, v); }, "estimate"), "DV_REGISTRATION_MEMORY", undefined, "estimate");
  assert.strictEqual(wasm.memory.buffer.byteLength, before, "refused before anything was copied");

  // The instance still works after every refusal above.
  assert.deepStrictEqual(registerVolumes(fixed, moving, options).matrix, once.matrix);
  console.log("registration tests passed");
}

/** The same volume with its slices in the order `order` gives, each with a rescale of its own. */
function reorderSlices(volume, order) {
  const { width, height, origin, sliceSpacingMm, samples } = volume;
  const plane = width * height;
  const out = new Int16Array(samples.length);
  const [positions, slopes, intercepts] = [[], [], []];
  order.forEach((source, k) => {
    const shift = k % 3;
    for (let i = 0; i < plane; i++) out[k * plane + i] = samples[source * plane + i] + shift;
    positions.push(origin[0], origin[1], origin[2] + source * sliceSpacingMm);
    slopes.push(1);
    intercepts.push(volume.rescaleIntercept - shift);
  });
  return { ...volume, samples: out, positions, normalDir: undefined, rescaleSlope: slopes, rescaleIntercept: intercepts };
}

function reverseSlices(volume) {
  return reorderSlices(volume, Array.from({ length: volume.depth }, (_, k) => volume.depth - 1 - k));
}

function shuffleSlices(volume) {
  // A stride with no factor in common with the depth visits every slice once.
  return reorderSlices(volume, Array.from({ length: volume.depth }, (_, k) => (k * 7 + 3) % volume.depth));
}

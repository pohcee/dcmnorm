// What studies.register answers of two volumes, and how much of it is believed. dcmnorm-wasm does the registration;
// this file decides when its result isn't one. An alignment that is wrong and looks right is worse than none: the linked
// panes then show other anatomy than the reader thinks. So what isn't confirmed is "poor", and the panes say "Not
// aligned".
//
//   estimate  the automatic registration: dcmnorm's translation estimate, then a rigid registration from several starts
//             of its own. Only the rigid one is ever the answer (type "rigid", confidence 0.5 or more). Otherwise it is
//             the estimate with its confidence held under the viewer's limit (0.3), however sure of itself it was:
//             alone it can be several centimetres off with a confidence of 0.8 (synthetic CT, MR and PT pairs).
//   rigid     the rigid registration the reader asked for, from their present transform too (initialMatrix), which is one
//             more start and confirms nothing.
//
// A rigid result is believed when it passes the limits on its own (judgeRigid) and runs from places clearly apart from it
// neither contradict it nor find another place that fits nearly as well (contradiction). That dcmnorm's own starts agree
// isn't used: where a scan's middle is at the scanner's zero, as is usual in MR, two of them begin a few mm apart.
//
// Matrices: 16 numbers, row-major, moving -> fixed patient LPS mm.
//
// The limits come from synthetic pairs (any two of CT, MR and PT, other regions, thin slabs, partial overlaps, the scanners'
// zeros anywhere), and were then checked on 6,000 others: dcmnorm's own label let through 324 results over 15 mm wrong.
// These rules took 1,046 of the 6,000, all of them within 4 mm in the anatomy that both series show. Far outside it a
// small rotation adds up: 11 were over 5 mm wrong at the middle of the fixed series, the worst 19 mm. The price: of the
// results that were right and had 40 mm in common, 4 in 10 are refused.

import { coded } from "./frame-jobs.js";

const ENGINE = "dcmnorm";
const TIME_LIMIT_MS = 20000;
const MAX_MEMORY_BYTES = 256 * 1024 * 1024;
const MAX_ROTATION_DEG = 30;
// A slab thinner than this fits in many places.
const MIN_SLICES = 5;
const MIN_SLAB_MM = 25;
// The least of the fixed body that the moving one has to cover.
const MIN_SHARE = 0.25;
// Patients lie in the middle of the scanner: a match this far to the side is another part (the other leg).
const MAX_SIDEWAYS_MM = 100;
// The least anatomy that both series have to show, along the stacks. Slices of less than this fit in many places.
const MIN_SHARED_MM = 40;
// dcmnorm calls 0.4 fair; between modalities that is still too little.
const MIN_QUALITY = 0.5;
// Runs of our own confirm a result. The two that start RETURN_MM above and below it, clearly in another place, have to come
// back to it, and so have the two that register the fixed series to the moving one, from SWAPPED_MM.
const RETURN_MM = [40, -40];
const SWAPPED_MM = [20, -20];
const FURTHER_MM = [80, -80, 120, -120];
const PROBE_LEVELS_MM = [8, 4];
const RETURNED_MM = 3;
// A run, dcmnorm's own starts too, that ends this far from the result found another place. The result is refused when that
// one fits nearly as well (normalizedMetric), however the result itself looks.
const RIVAL_MM = 10;
const RIVAL_MARGIN = 0.12;
const RIVAL_SHARE = 0.1;
// Under the viewer's limit for an automatic registration (registration-controller.js FR_AUTO_MIN_CONFIDENCE).
const UNCONFIRMED = 0.25;

const round = (value, digits) => Math.round(value * 10 ** digits) / 10 ** digits;
const modalityOf = (volume) => (volume.modality === "NM" ? "PT" : volume.modality);
const row = (m, i, p) => m[i * 4] * p[0] + m[i * 4 + 1] * p[1] + m[i * 4 + 2] * p[2] + m[i * 4 + 3];
const apply = (m, p) => [0, 1, 2].map((i) => row(m, i, p));

// The point a rigid transform brings to `p`.
function comesFrom(m, p) {
  const d = [0, 1, 2].map((i) => p[i] - m[i * 4 + 3]);
  return [0, 1, 2].map((i) => m[i] * d[0] + m[4 + i] * d[1] + m[8 + i] * d[2]);
}

/** The rigid transform that undoes `m`. */
function inverse(m) {
  const origin = comesFrom(m, [0, 0, 0]);
  return [...[0, 1, 2].flatMap((i) => [m[i], m[4 + i], m[8 + i], origin[i]]), 0, 0, 0, 1];
}

const distance = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

/** The farthest that `a` and `b` (moving -> fixed) put one point of the body around `at` (fixed) from each other, mm. */
function apartMm(a, b, at) {
  const corners = [-60, 60].flatMap((x) => [-60, 60].flatMap((y) => [-30, 30].map((z) => [at[0] + x, at[1] + y, at[2] + z])));
  return Math.max(...corners.map((p) => distance(apply(a, comesFrom(b, p)), p)));
}

/**
 * {qualityLabel, qualityNote} of a RegistrationResult by itself: dcmnorm's own label, or "poor" and why. Not poor isn't
 * believed yet: contradiction(). opts: {sameModality, shared: sharedMm()}.
 */
export function judgeRigid(result, { sameModality, shared }) {
  const poor = (qualityNote) => ({ qualityLabel: "poor", qualityNote });
  if (result.plausible === false) return poor(`implausible rotation (${round(result.rotationAngleDeg, 1)} degrees)`);
  if (result.qualityLabel === "poor") return poor(null);
  if (!(result.quality >= MIN_QUALITY)) return poor("the two series match too little");
  // The second metric is tried when two scans of one modality don't correlate; it also finds a fit where there is none.
  if (sameModality && result.metric !== "ncc") return poor("the two series don't correlate");
  if (!(result.bodyOverlapFraction >= MIN_SHARE)) return poor("little anatomy in common");
  if (!(shared >= MIN_SHARED_MM)) return poor(`little anatomy in common (${Math.round(shared)} mm)`);
  const from = comesFrom(result.matrix, result.centerMm);
  const sideways = Math.hypot(from[0] - result.centerMm[0], from[1] - result.centerMm[1]);
  if (!(sideways <= MAX_SIDEWAYS_MM)) return poor(`implausible shift (${Math.round(sideways)} mm sideways)`);
  return { qualityLabel: result.qualityLabel, qualityNote: null };
}

/**
 * Why a result isn't believed after runs of our own, or null. dcmnorm's own `consistent` doesn't say this: two of its starts
 * may have begun a few mm apart, and then end in one wrong place together.
 * run(matrix, {swapped?}) -> {matrix, normalizedMetric, bodyOverlapFraction} of one start there, or null (nothing in common
 * there); all moving -> fixed, swapped (the fixed series registered to the moving one) too.
 */
function contradiction(result, run) {
  const above = (mm) => result.matrix.map((v, i) => (i === 11 ? v + mm : v));
  const apart = (probe) => apartMm(result.matrix, probe.matrix, result.centerMm);
  const elsewhere = (end) => apart(end) > RIVAL_MM && end.normalizedMetric >= result.normalizedMetric - RIVAL_MARGIN;
  const rival = (probe) => probe !== null && probe.bodyOverlapFraction >= RIVAL_SHARE && elsewhere(probe);
  if (result.starts.some(elsewhere)) return "another place fits as well";
  const returned = (probe) => probe !== null && apart(probe) <= RETURNED_MM;
  for (const mm of RETURN_MM) {
    const probe = run(above(mm));
    if (!returned(probe)) return rival(probe) ? "another place fits as well" : "other starts disagree";
  }
  if (!SWAPPED_MM.every((mm) => returned(run(above(mm), { swapped: true })))) return "other starts disagree";
  return FURTHER_MM.some((mm) => rival(run(above(mm)))) ? "another place fits as well" : null;
}

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const along = (p, d, t) => [p[0] + t * d[0], p[1] + t * d[1], p[2] + t * d[2]];

// The space that a volume's voxels fill: its stack direction, and whether a patient point is in it.
function boxOf({ rowDir, colDir, positions, width, height, depth, colSpacingMm, rowSpacingMm }) {
  const [r, c] = [Array.from(rowDir), Array.from(colDir)];
  const normal = [0, 1, 2].map((i) => r[(i + 1) % 3] * c[(i + 2) % 3] - r[(i + 2) % 3] * c[(i + 1) % 3]);
  const origins = Array.from({ length: depth }, (_, k) => Array.from(positions.slice(3 * k, 3 * k + 3)));
  origins.sort((a, b) => dot(a, normal) - dot(b, normal));
  const [first, last] = [origins[0], origins[depth - 1]];
  const length = dot(last, normal) - dot(first, normal);
  const half = length / Math.max(1, depth - 1) / 2;
  // Where the stack's slices begin at height `t` of it: straight above the first one, or aside when it is tilted.
  const originAt = (t) => [0, 1, 2].map((i) => first[i] + (last[i] - first[i]) * (length > 0 ? t / length : 0));
  return {
    normal,
    length,
    point: (x, y, t) => along(along(originAt(t), r, x * (width - 1) * colSpacingMm), c, y * (height - 1) * rowSpacingMm),
    has(p) {
      const t = dot(p, normal) - dot(first, normal);
      if (t < -half || t > length + half) return false;
      const d = originAt(t).map((v, i) => p[i] - v);
      const [x, y] = [dot(d, r) / colSpacingMm, dot(d, c) / rowSpacingMm];
      return x >= -0.5 && x <= width - 0.5 && y >= -0.5 && y <= height - 0.5;
    },
  };
}

/**
 * How many mm of the patient both volumes show when `matrix` (moving -> fixed) is right: how far the space they share goes
 * along the one stack and along the other, through its middle, the smaller of the two.
 */
export function sharedMm(fixed, moving, matrix) {
  const [f, m] = [boxOf(fixed), boxOf(moving)];
  const both = (p) => f.has(p) && m.has(comesFrom(matrix, p));
  const middle = [0, 0, 0];
  let found = 0;
  for (let k = 0; k <= 48; k += 1) {
    for (let y = 1; y < 8; y += 1) {
      for (let x = 1; x < 8; x += 1) {
        const p = f.point(x / 8, y / 8, (k / 48) * f.length);
        if (!both(p)) continue;
        for (let i = 0; i < 3; i += 1) middle[i] += p[i];
        found += 1;
      }
    }
  }
  if (!found) return 0;
  const start = middle.map((v) => v / found);
  const reach = (direction) => {
    let mm = 0;
    while (mm < 2000 && both(along(start, direction, mm + 1))) mm += 1;
    return mm;
  };
  const extent = (direction) => reach(direction) + reach(direction.map((v) => -v));
  const turned = [0, 1, 2].map((i) => dot(matrix.slice(4 * i, 4 * i + 3), m.normal));
  return Math.min(extent(f.normal), extent(turned));
}

// dcmnorm's error with the code the viewer knows for it.
function known(error) {
  const none = error && (error.code === "DV_REGISTRATION_NO_OVERLAP" || error.code === "DV_REGISTRATION_EMPTY");
  if (none) error.code = "REGISTRATION_NO_OVERLAP";
  return error;
}

// How many mm of the patient a volume's slices take.
function slabMm({ positions, depth }) {
  const last = 3 * (depth - 1);
  const between = distance(positions.slice(0, 3), positions.slice(last, last + 3));
  return (between * depth) / Math.max(1, depth - 1);
}

function checkSlab(volume) {
  if (volume.depth >= MIN_SLICES && slabMm(volume) >= MIN_SLAB_MM) return;
  const slab = `${volume.depth} of them, ${Math.round(slabMm(volume))} mm`;
  throw coded("REGISTRATION_TOO_FEW_SLICES", `a series with too few slices to register (${slab})`);
}

function rigid(wasm, fixed, moving, { initialMatrix, timeLimitMs = TIME_LIMIT_MS, modalities }) {
  const end = performance.now() + timeLimitMs;
  const limits = { maxRotationDeg: MAX_ROTATION_DEG, maxMemoryBytes: MAX_MEMORY_BYTES, ...modalities };
  const options = { initialize: "multi", timeLimitMs, ...limits };
  if (initialMatrix) options.initialMatrix = initialMatrix;
  const result = wasm.registerVolumes(fixed, moving, options);
  let timedOut = result.stopReason === "time-limit";
  const run = (start, { swapped = false } = {}) => {
    const left = end - performance.now();
    if (timedOut || left < 1) throw coded("REGISTRATION_TIMEOUT", "no time left");
    const from = { initialize: "none", metric: result.metric, levelsMm: PROBE_LEVELS_MM, ...limits, timeLimitMs: left };
    const exchanged = { fixedModality: modalities.movingModality, movingModality: modalities.fixedModality };
    const register = () => (swapped
      ? wasm.registerVolumes(moving, fixed, { ...from, ...exchanged, initialMatrix: inverse(start) })
      : wasm.registerVolumes(fixed, moving, { ...from, initialMatrix: start }));
    const { value, error } = attempt(register);
    if (error && known(error).code !== "REGISTRATION_NO_OVERLAP") throw error;
    if (error) return null;
    if (value.stopReason === "time-limit") throw coded("REGISTRATION_TIMEOUT", "no time left");
    return swapped ? { ...value, matrix: inverse(value.matrix) } : value;
  };
  const sameModality = modalities.fixedModality === modalities.movingModality;
  let verdict = judgeRigid(result, { sameModality, shared: sharedMm(fixed, moving, result.matrix) });
  if (verdict.qualityLabel !== "poor") {
    const { value: why, error } = attempt(() => contradiction(result, run));
    if (error && error.code !== "REGISTRATION_TIMEOUT") throw error;
    if (error) timedOut = true;
    if (error || why) verdict = { qualityLabel: "poor", qualityNote: error ? "no time to confirm it" : why };
  }
  return {
    engine: ENGINE,
    type: "rigid",
    matrix: result.matrix,
    rotationDeg: result.rotationDeg,
    translationMm: result.translationMm,
    centerMm: result.centerMm,
    metric: result.metric,
    metricValue: result.metricValue,
    normalizedMetric: result.normalizedMetric,
    bodyMetric: result.bodyMetric,
    bodyOverlapFraction: result.bodyOverlapFraction,
    quality: result.quality,
    ...verdict,
    nativeQualityLabel: result.qualityLabel,
    consistent: verdict.qualityLabel !== "poor",
    rotationAngleDeg: result.rotationAngleDeg,
    converged: result.converged,
    stopReason: timedOut ? "time-limit" : result.stopReason,
    iterations: result.iterations,
    initialization: result.initialization,
    starts: result.starts,
    timingMs: result.timingMs,
  };
}

/** {value} or {error} of `fn()`. A trap isn't an answer (an error with no code): the wasm instance is gone. */
function attempt(fn) {
  try {
    return { value: fn() };
  } catch (error) {
    if (!error || !error.code) throw error;
    return { error };
  }
}

function estimate(wasm, fixed, moving, opts) {
  const guess = attempt(() => wasm.estimateTranslation(fixed, moving, opts.modalities));
  const { value: result } = attempt(() => rigid(wasm, fixed, moving, opts));
  const profiles = guess.value ? guess.value.profiles : null;
  if (result && result.qualityLabel !== "poor") {
    return { ...result, confidence: Math.max(result.quality, result.qualityLabel === "good" ? 0.7 : 0.5), profiles };
  }
  if (guess.error) throw guess.error;
  const { matrix, translationMm, confidence, overlapMm } = guess.value;
  return {
    engine: ENGINE,
    type: "translation",
    matrix,
    translationMm,
    confidence: Math.min(confidence, UNCONFIRMED),
    estimateConfidence: confidence,
    overlapMm,
    profiles,
    qualityNote: result ? result.qualityNote : null,
    stopReason: result ? result.stopReason : null,
  };
}

/**
 * Registers two RegistrationVolumes (registration-volume.js). opts: {mode: "estimate" | "rigid", initialMatrix?
 * (rigid), timeLimitMs? (20 s)}. Throws REGISTRATION_NO_OVERLAP (no body, or none in common), REGISTRATION_TOO_FEW_SLICES, and
 * dcmnorm-wasm's own DV_REGISTRATION_* for the rest.
 */
export function matchVolumes(wasm, fixed, moving, { mode, initialMatrix, timeLimitMs } = {}) {
  checkSlab(fixed);
  checkSlab(moving);
  const modalities = { fixedModality: modalityOf(fixed), movingModality: modalityOf(moving) };
  try {
    if (mode === "rigid") return rigid(wasm, fixed, moving, { initialMatrix, timeLimitMs, modalities });
    return estimate(wasm, fixed, moving, { timeLimitMs, modalities });
  } catch (error) {
    throw known(error);
  }
}

// What studies.register answers of two volumes, and how much of it is believed. dcmnorm-wasm does the registration;
// this file decides when its result isn't one. An alignment that is wrong and looks right is worse than none: the linked
// panes then show other anatomy than the reader thinks. So what isn't confirmed is "poor", and the panes say "Not
// aligned".
//
//   estimate  the automatic registration: dcmnorm's translation estimate, then a rigid registration from several starts
//             of its own. Only the rigid one is ever the answer (type "rigid", confidence 0.5 or more). Otherwise it is
//             the estimate with its confidence held under the viewer's limit (0.3), however sure of itself it was:
//             alone it can be several centimetres off with a confidence of 0.8 (synthetic CT, MR and PT pairs).
//   rigid     the rigid registration the reader asked for, from their present transform too (initialMatrix).
//
// Matrices: 16 numbers, row-major, moving -> fixed patient LPS mm.
//
// judgeRigid's limits come from 1,084 synthetic pairs (partial overlaps, other regions, thin slabs): dcmnorm's own
// label took 89 wrong alignments for good or fair ones, these rules 2 of them (20 and 36 mm off), at the price of one
// right one in three.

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
// How far from the reader's own transform a result is still the same alignment.
const NEAR_SEED_MM = 20;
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

const distance = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

/**
 * {qualityLabel, qualityNote} of a RegistrationResult of several starts: dcmnorm's own label, or "poor" and why.
 * opts: {sameModality, initialMatrix? (the reader's transform, one of the starts)}.
 */
export function judgeRigid(result, { sameModality, initialMatrix }) {
  const poor = (qualityNote) => ({ qualityLabel: "poor", qualityNote });
  if (result.plausible === false) return poor(`implausible rotation (${round(result.rotationAngleDeg, 1)} degrees)`);
  if (result.qualityLabel === "poor") return poor(null);
  // The second metric is tried when two scans of one modality don't correlate; it also finds a fit where there is none.
  if (sameModality && result.metric !== "ncc") return poor("the two series don't correlate");
  if (!(result.bodyOverlapFraction >= MIN_SHARE)) return poor("little anatomy in common");
  const from = comesFrom(result.matrix, result.centerMm);
  const sideways = Math.hypot(from[0] - result.centerMm[0], from[1] - result.centerMm[1]);
  if (!(sideways <= MAX_SIDEWAYS_MM)) return poor(`implausible shift (${Math.round(sideways)} mm sideways)`);
  const nearSeed = initialMatrix && distance(apply(initialMatrix, from), result.centerMm) <= NEAR_SEED_MM;
  if (!result.consistent && !nearSeed) {
    if (result.starts.length > 1) return poor("other starts disagree");
    // All starts in one place are one start, which nothing contradicts and nothing confirms.
    if (result.qualityLabel !== "good" || result.stopReason === "time-limit") return poor("no other start confirms it");
  }
  return { qualityLabel: result.qualityLabel, qualityNote: null };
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
  const limits = { maxRotationDeg: MAX_ROTATION_DEG, timeLimitMs, maxMemoryBytes: MAX_MEMORY_BYTES };
  const options = { initialize: "multi", ...limits, ...modalities };
  if (initialMatrix) options.initialMatrix = initialMatrix;
  const result = wasm.registerVolumes(fixed, moving, options);
  const sameModality = modalities.fixedModality === modalities.movingModality;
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
    ...judgeRigid(result, { sameModality, initialMatrix }),
    nativeQualityLabel: result.qualityLabel,
    consistent: result.consistent === true,
    rotationAngleDeg: result.rotationAngleDeg,
    converged: result.converged,
    stopReason: result.stopReason,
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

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
// isn't used: where a scan's middle is at the scanner's zero, as is usual in MR, two of them begin a few mm apart. Nor is
// how far the scanner's tables were apart. The other knee is a good fit too: registration-side.js.
//
// Matrices: 16 numbers, row-major, moving -> fixed patient LPS mm.
//
// The limits come from synthetic pairs (any two of CT, MR and PT, other regions, thin slabs, partial overlaps, the scanners'
// zeros anywhere), and were then checked on 3,000 others: dcmnorm's own label let through 159 results over 15 mm wrong.
// These rules took 525 of the 3,000, all of them within 6 mm in the anatomy that both series show. Far outside it a small
// rotation adds up: 3 were over 5 mm wrong at the middle of the fixed series, the worst 13 mm. The price: of the results that
// are right and have 40 mm in common, more than half are refused, and more again where the files don't say which side it is
// (registration-side.js; docs/viewer.md "Registering a prior" has the numbers of the last measurement).

import { coded } from "./frame-jobs.js";
import { along, bodiesAgree, bodyMap, boxOf, comesFrom, dot, legsApart } from "./registration-body.js";
import { DISAGREE, UNSAID, checkSide, compared, imagesSettle, mirrored, otherSide } from "./registration-side.js";

const ENGINE = "dcmnorm";
const TIME_LIMIT_MS = 20000;
const MAX_MEMORY_BYTES = 256 * 1024 * 1024;
const MAX_ROTATION_DEG = 30;
// A slab thinner than this fits in many places.
const MIN_SLICES = 5;
const MIN_SLAB_MM = 25;
// The least of the fixed body that the moving one has to cover.
const MIN_SHARE = 0.25;
// The least anatomy that both series have to show, along the stacks. Slices of less than this fit in many places.
const MIN_SHARED_MM = 40;
// dcmnorm calls 0.4 fair; between modalities that is still too little.
const MIN_QUALITY = 0.5;
// Two scans of one modality correlate more than this; a spine that is one vertebra off doesn't.
const MIN_NCC = 0.75;
// Runs of our own confirm a result. The two that start RETURN_MM above and below it, clearly in another place, have to come
// back to it, and so have the two that register the fixed series to the moving one, from SWAPPED_MM.
const RETURN_MM = [40, -40];
const SWAPPED_MM = [20, -20];
const FURTHER_MM = [80, -80, 120, -120];
const MIRROR_STARTS_MM = [[0, 0, 20], [0, 0, -20]];
const PROBE_LEVELS_MM = [8, 4];
const RETURNED_MM = 3;
// A run, dcmnorm's own starts too, that ends this far from the result found another place. The result is refused when that
// one fits nearly as well (normalizedMetric), however the result itself looks.
const RIVAL_MM = 10;
const RIVAL_MARGIN = 0.12;
const RIVAL_SHARE = 0.1;
// How much of two legs has to lie on the other series' two legs: twice what is body in both, of what is in the one and in the
// other. With one of them 15 mm off it is 0.92 at most, where both are right 0.95 or more, rarely less.
const MIN_LEGS = 0.94;
// Under the viewer's limit for an automatic registration (registration-controller.js FR_AUTO_MIN_CONFIDENCE).
const UNCONFIRMED = 0.25;

const round = (value, digits) => Math.round(value * 10 ** digits) / 10 ** digits;
const modalityOf = (volume) => (volume.modality === "NM" ? "PT" : volume.modality);
const row = (m, i, p) => m[i * 4] * p[0] + m[i * 4 + 1] * p[1] + m[i * 4 + 2] * p[2] + m[i * 4 + 3];
const apply = (m, p) => [0, 1, 2].map((i) => row(m, i, p));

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
 * believed yet: contradiction() and otherSide(). opts: {sameModality, shared: what sharedPart() gives as mm}.
 */
export function judgeRigid(result, { sameModality, shared }) {
  const poor = (qualityNote) => ({ qualityLabel: "poor", qualityNote });
  if (result.plausible === false) return poor(`implausible rotation (${round(result.rotationAngleDeg, 1)} degrees)`);
  if (result.qualityLabel === "poor") return poor(null);
  if (!(result.quality >= MIN_QUALITY)) return poor("the two series match too little");
  // The second metric is tried when two scans of one modality don't correlate; it also finds a fit where there is none.
  const correlate = result.metric === "ncc" && result.normalizedMetric >= MIN_NCC;
  if (sameModality && !correlate) return poor("the two series don't correlate");
  if (!(result.bodyOverlapFraction >= MIN_SHARE)) return poor("little anatomy in common");
  if (!(shared >= MIN_SHARED_MM)) return poor(`little anatomy in common (${Math.round(shared)} mm)`);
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
    if (!returned(probe)) return rival(probe) ? "another place fits as well" : DISAGREE;
  }
  if (!SWAPPED_MM.every((mm) => returned(run(above(mm), { swapped: true })))) return DISAGREE;
  return FURTHER_MM.some((mm) => rival(run(above(mm)))) ? "another place fits as well" : null;
}

/**
 * What both volumes show of the patient when `matrix` (moving -> fixed) is right, or null: {mm, from, to}. mm is how far the
 * space they share goes along the one stack and along the other, through its middle, the smaller of the two; from and to are
 * the corners of a box in the fixed series' patient mm: how far it goes along x, y and z.
 */
export function sharedPart(fixed, moving, matrix) {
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
  if (!found) return null;
  const start = middle.map((v) => v / found);
  const reach = (direction) => {
    let mm = 0;
    while (mm < 2000 && both(along(start, direction, mm + 1))) mm += 1;
    return mm;
  };
  const extent = (direction) => reach(direction) + reach(direction.map((v) => -v));
  const turned = [0, 1, 2].map((i) => dot(matrix.slice(4 * i, 4 * i + 3), m.normal));
  const axes = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  return {
    mm: Math.min(extent(f.normal), extent(turned)),
    from: axes.map((axis, i) => Math.round(start[i] - reach(axis.map((v) => -v)))),
    to: axes.map((axis, i) => Math.round(start[i] + reach(axis))),
  };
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

// The runs that otherSide judges: from the result, and those with the moving series mirrored about the middle of the body that
// dcmnorm matched, which is one leg of two. These begin as the result turns the series, as its mirror image does, that one some
// way up and down, and where dcmnorm's own starts lead.
function sides(moving, { matrix, centerMm }, run) {
  const from = comesFrom(matrix, centerMm);
  const other = mirrored(moving, from[0]);
  const turned = matrix.map((v, i) => ([1, 2, 4, 8].includes(i) ? -v : v));
  apply(turned, from).forEach((v, i) => {
    turned[4 * i + 3] += centerMm[i] - v;
  });
  const aside = (mm) => turned.map((v, i) => (i % 4 === 3 && i < 12 ? v + mm[(i - 3) / 4] : v));
  const starts = [matrix, turned, ...MIRROR_STARTS_MM.map(aside), null];
  return [run(matrix), starts.map((start) => run(start, { other }))];
}

function rigid(wasm, fixed, moving, { initialMatrix, timeLimitMs = TIME_LIMIT_MS, modalities, sameSide = false, midline = false }) {
  const end = performance.now() + timeLimitMs;
  const limits = { maxRotationDeg: MAX_ROTATION_DEG, maxMemoryBytes: MAX_MEMORY_BYTES, ...modalities };
  const options = { initialize: "multi", timeLimitMs, ...limits };
  if (initialMatrix) options.initialMatrix = initialMatrix;
  const result = wasm.registerVolumes(fixed, moving, options);
  let timedOut = result.stopReason === "time-limit";
  const run = (start, { swapped = false, other = moving } = {}) => {
    const left = end - performance.now();
    if (timedOut || left < 1) throw coded("REGISTRATION_TIMEOUT", "no time left");
    const from = { initialize: start ? "none" : "multi", metric: result.metric, levelsMm: PROBE_LEVELS_MM, ...limits, timeLimitMs: left };
    if (start) from.initialMatrix = swapped ? inverse(start) : start;
    const exchanged = { fixedModality: modalities.movingModality, movingModality: modalities.fixedModality };
    const register = () => (swapped
      ? wasm.registerVolumes(other, fixed, { ...from, ...exchanged })
      : wasm.registerVolumes(fixed, other, from));
    const { value, error } = attempt(register);
    if (error && known(error).code !== "REGISTRATION_NO_OVERLAP") throw error;
    if (error) return null;
    if (value.stopReason === "time-limit") throw coded("REGISTRATION_TIMEOUT", "no time left");
    return swapped ? { ...value, matrix: inverse(value.matrix) } : value;
  };
  const sameModality = modalities.fixedModality === modalities.movingModality;
  const shared = sharedPart(fixed, moving, result.matrix);
  // Why nothing says that the two are of one side, or null. It stays when something else is found wrong first.
  let sideNote = sameSide || midline ? null : UNSAID;
  const wrongLimb = () => {
    // From x to x in the one's mm and in the other's.
    const across = [shared, sharedPart(moving, fixed, inverse(result.matrix))].map((part) => part && [part.from[0], part.to[0]]);
    const [f, m] = [fixed, moving].map(bodyMap);
    const legs = legsApart(f, across[0]) || legsApart(m, across[1]);
    if (legs && bodiesAgree(f, m, result.matrix) < MIN_LEGS) return "one part fits, the one beside it doesn't";
    const [itself, mirrors] = sides(moving, result, run);
    const reflected = mirrored(m, comesFrom(result.matrix, result.centerMm)[0]);
    const why = otherSide(itself, mirrors, {
      settled: sameSide || midline,
      images: imagesSettle(fixed, moving),
      apartMm: (a, b) => apartMm(a, b, result.centerMm),
      compare: (a, b) => compared(f, m, reflected, a, b),
    });
    if (why !== DISAGREE) sideNote = why;
    return why;
  };
  let verdict = judgeRigid(result, { sameModality, shared: shared ? shared.mm : 0 });
  if (verdict.qualityLabel !== "poor") {
    const { value: why, error } = attempt(() => contradiction(result, run) || wrongLimb());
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
    sideNote,
    sharedMm: shared ? shared.mm : 0,
    checkedPart: shared && { from: shared.from, to: shared.to },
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
 * (rigid), timeLimitMs? (20 s), sameSide? (the files of both series state the same side of the body),
 * midline? (they name a part in the midline)}. A rigid answer has sharedMm, the least anatomy that both show along their slices,
 * and checkedPart {from, to}, where that is (fixed patient mm). Throws
 * REGISTRATION_NO_OVERLAP (no body, or none in common), REGISTRATION_TOO_FEW_SLICES, REGISTRATION_SIDE_UNKNOWN (an estimate of
 * two series of which nothing says that they show one side: registration-side.js), and dcmnorm-wasm's own
 * DV_REGISTRATION_* for the rest.
 */
export function matchVolumes(wasm, fixed, moving, { mode, initialMatrix, timeLimitMs, sameSide, midline } = {}) {
  checkSlab(fixed);
  checkSlab(moving);
  checkSide(fixed, moving, { mode, sameSide, midline });
  const modalities = { fixedModality: modalityOf(fixed), movingModality: modalityOf(moving) };
  try {
    if (mode === "rigid") return rigid(wasm, fixed, moving, { initialMatrix, timeLimitMs, modalities, sameSide, midline });
    return estimate(wasm, fixed, moving, { timeLimitMs, modalities, sameSide, midline });
  } catch (error) {
    throw known(error);
  }
}

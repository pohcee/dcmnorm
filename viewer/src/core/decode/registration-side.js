// Left or right. A registration of one knee to the other is a good fit of other anatomy, and the scanner's coordinates
// don't say which knee was in the magnet. So the images are asked: the moving series is registered once more as its mirror
// image. Of the other side that fits at least as well as the series itself does, whatever part of the body it is and however
// much of it the field shows. So a result stands only when the mirror image fits clearly worse.
//
// Parts that are alike on both sides can't be told apart this way: a head, a neck, a spine in a small field, two knees that
// look alike. They are refused, unless the files say that both series show a part in the midline, or one and the same side
// (`settled`). Then only a mirror image that fits clearly better refuses them.
//
// The limits come from synthetic limbs, heads and trunks; the numbers are in docs/viewer.md "Registering a prior".

import { boxOf, eachBlock, valuesUnder } from "./registration-body.js";

// How much worse the mirror image has to fit. Of 233 results that were of the other side, of limbs mixed 30 to 45 % with their
// mirror image and in uneven coils, it was 0.023 worse at most, and 0.006 in all but two.
const CLEARLY = 0.03;
// The least of the body that the mirror image has to cover, of what the series itself covers, and the least of that which both
// are compared in.
const MIN_OVERLAP = 0.75;
const MIN_COMMON = 0.5;
// A single run may end short of the best place, or be lost. The best place counts as found when two runs that began apart end
// there.
const SAME_FIT = 0.01;
const SAME_MM = 5;
// A coil on one side of the body can make it many times brighter there. Then what is left after unshaded(), and the noise in the
// dark part, still speak for the wrong side: the most shading at which the images are believed about left and right. (Results of
// the other side were wrongly kept from 0.44 on.)
const MAX_SHADING = 0.35;
const BINS = 24;
const UNKNOWN = "left and right can't be told apart";

/** The volume as a mirror shows it, left and right exchanged about x = `at` (patient mm). Its samples are the same. */
export function mirrored(volume, at) {
  const flip = (d) => [-d[0], d[1], d[2]];
  const positions = Array.from(volume.positions, (v, i) => (i % 3 ? v : 2 * at - v));
  return { ...volume, positions, rowDir: flip(volume.rowDir), colDir: flip(volume.colDir) };
}

const monomials = ([x, y, z]) => [1, x, y, z, x * x, y * y, z * z, x * y, y * z, x * z];

// Solves the symmetric `a` (rows) * x = `b`, where there is little to go by with little.
function solve(a, b) {
  const rows = a.map((row, i) => [...row.map((v, j) => (i === j ? v * (1 + 1e-6) + 1e-9 : v)), b[i]]);
  for (let i = 0; i < rows.length; i += 1) {
    for (let j = i + 1; j < rows.length; j += 1) {
      const by = rows[j][i] / rows[i][i];
      for (let k = i; k <= rows.length; k += 1) rows[j][k] -= by * rows[i][k];
    }
  }
  const x = [];
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    x[i] = (rows[i][rows.length] - rows[i].reduce((total, v, k) => (k > i && k < rows.length ? total + v * x[k] : total), 0)) / rows[i][i];
  }
  return x;
}

/**
 * An MR volume without what is brighter on one side of the field because the coil is nearer to it; another modality's as it is:
 * {volume, shading}. Left and right are scanned in one coil: its shading is the same in both and would speak for the wrong side
 * against the mirror image. It is a quadratic, fitted to the logarithm of what the volume's bodyMap says is body; shading is its
 * standard deviation there.
 */
export function unshaded(volume, map) {
  if (volume.modality !== "MR") return { volume, shading: 0 };
  const box = boxOf(map);
  const middle = box.point(0.5, 0.5, box.length / 2);
  const a = Array.from({ length: 10 }, () => new Array(10).fill(0));
  const b = new Array(10).fill(0);
  const termsAt = (x, y, z) => monomials([(x - middle[0]) / 100, (y - middle[1]) / 100, (z - middle[2]) / 100]);
  eachBlock(map, (i, x, y, z) => {
    if (!map.body[i]) return;
    const terms = termsAt(x, y, z);
    const value = Math.log(map.means[i]);
    const weight = map.means[i] ** 2; // what is half air says little
    for (let m = 0; m < 10; m += 1) {
      b[m] += weight * terms[m] * value;
      for (let n = 0; n < 10; n += 1) a[m][n] += weight * terms[m] * terms[n];
    }
  });
  const fitted = solve(a, b);
  const shadeOf = (terms) => terms.reduce((total, v, m) => total + v * fitted[m], 0);
  const level = b[0] / Math.max(1, a[0][0]);
  let [count, sum, squares] = [0, 0, 0];
  eachBlock(map, (i, x, y, z) => {
    if (!map.body[i]) return;
    const shade = shadeOf(termsAt(x, y, z)) - level;
    count += 1;
    sum += shade;
    squares += shade * shade;
  });
  const shading = count ? Math.sqrt(Math.max(0, squares / count - (sum / count) ** 2)) : 0;
  const { positions, rowDir, colDir, rowSpacingMm, colSpacingMm } = volume;
  const at = (k, r, c) => termsAt(...[0, 1, 2].map((axis) => positions[3 * k + axis] + r * rowSpacingMm * colDir[axis] + c * colSpacingMm * rowDir[axis]));
  const samples = new Int16Array(volume.samples.length);
  const last = Math.max(1, volume.width - 1);
  const limit = Math.log(4); // where there is no body it isn't known: never more than four times
  const fit = Math.min(1, 32767 / 4 / volume.samples.reduce((most, v) => Math.max(most, Math.abs(v)), 1));
  for (let k = 0, i = 0; k < volume.depth; k += 1) {
    for (let r = 0; r < volume.height; r += 1) {
      // Along a row it is a quadratic of the column: three of them say it all.
      const [from, half, to] = [0, 0.5, 1].map((t) => shadeOf(at(k, r, t * last)) - level);
      const bend = 2 * (from + to - 2 * half);
      const slope = to - from - bend;
      for (let c = 0; c < volume.width; c += 1, i += 1) {
        const t = c / last;
        samples[i] = volume.samples[i] * fit * Math.exp(-Math.min(limit, Math.max(-limit, from + t * (slope + t * bend))));
      }
    }
  }
  return { volume: { ...volume, samples }, shading };
}

// How alike two lists of values are: their correlation for one modality, else how much of the one the other one tells (mutual
// information over the first one's entropy).
function alike(f, m, sameModality) {
  if (sameModality) {
    const [mf, mm] = [f, m].map((list) => list.reduce((a, b) => a + b, 0) / list.length);
    let [ff, gg, fg] = [0, 0, 0];
    for (let i = 0; i < f.length; i += 1) {
      const [x, y] = [f[i] - mf, m[i] - mm];
      ff += x * x;
      gg += y * y;
      fg += x * y;
    }
    return fg / Math.sqrt(Math.max(1e-9, ff * gg));
  }
  const binned = (list) => {
    const sorted = Float32Array.from(list).sort();
    const [low, high] = [0.01, 0.99].map((q) => sorted[Math.floor(q * (sorted.length - 1))]);
    return list.map((v) => Math.min(BINS - 1, Math.max(0, Math.floor(((v - low) / Math.max(1e-9, high - low)) * BINS))));
  };
  const [x, y] = [binned(f), binned(m)];
  const [joint, one, other] = [BINS * BINS, BINS, BINS].map((n) => new Float64Array(n));
  x.forEach((v, i) => {
    joint[v * BINS + y[i]] += 1 / x.length;
    one[v] += 1 / x.length;
    other[y[i]] += 1 / x.length;
  });
  const entropy = (p) => -p.reduce((total, v) => (v > 0 ? total + v * Math.log(v) : total), 0);
  return (entropy(one) + entropy(other) - entropy(joint)) / Math.max(1e-9, entropy(one));
}

/**
 * How well the moving series fits where `own` puts it and how well its mirror image where `mirror` does, both in one and the same
 * part of the body, the one that all of them show: {own, mirror, share}. share: how much of what the series itself has in common
 * with the fixed one that part is. All three are bodyMaps.
 */
export function compared(fixed, moving, reflected, own, mirror) {
  const [a, b] = [valuesUnder(moving, own), valuesUnder(reflected, mirror)];
  const [f, m, n] = [[], [], []];
  let shown = 0;
  eachBlock(fixed, (i, x, y, z) => {
    const [itself, other] = [a(x, y, z), b(x, y, z)];
    if (Number.isNaN(itself)) return;
    const isBody = fixed.body[i] || itself > moving.level;
    shown += isBody ? 1 : 0;
    if (Number.isNaN(other) || !(isBody || other > reflected.level)) return;
    f.push(fixed.means[i]);
    m.push(itself);
    n.push(other);
  });
  if (!f.length) return { own: 0, mirror: 0, share: 0 };
  const same = fixed.modality === moving.modality;
  return { own: alike(f, m, same), mirror: alike(f, n, same), share: f.length / shown };
}

/**
 * Why a result may be of the other side, or null. itself: the run from the result; mirrors: those with the mirrored moving
 * series, {normalizedMetric, bodyOverlapFraction, matrix} or null (nothing in common). settled: the files say that the two are of
 * one side, or of a part in the midline. shading: the larger one of unshaded()'s. apartMm(a, b): how far two matrices put the anatomy apart. compare(own, mirror): what
 * compared() says of the two matrices.
 */
export function otherSide(itself, mirrors, { settled = false, shading = 0, apartMm, compare }) {
  if (!itself) return "other starts disagree";
  const fits = mirrors.filter((run) => run && run.bodyOverlapFraction >= MIN_OVERLAP * itself.bodyOverlapFraction);
  fits.sort((a, b) => b.normalizedMetric - a.normalizedMetric);
  const [best, ...others] = fits;
  if (!best) return settled ? null : UNKNOWN;
  const common = compare(itself.matrix, best.matrix);
  // Each of the two measures is misled by something: the one by what only one of the runs covers, the other by a shading that
  // isn't quite taken out. So both have to say it.
  const worse = Math.min(itself.normalizedMetric - best.normalizedMetric, common.own - common.mirror);
  if (worse < -CLEARLY) return "the other side fits better";
  if (settled) return null;
  if (shading > MAX_SHADING) return UNKNOWN;
  const found = others.some((run) => best.normalizedMetric - run.normalizedMetric <= SAME_FIT && apartMm(best.matrix, run.matrix) <= SAME_MM);
  return found && common.share >= MIN_COMMON && worse > CLEARLY ? null : UNKNOWN;
}

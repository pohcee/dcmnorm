// Left or right. A registration of one knee to the other is a good fit of other anatomy, and the scanner's coordinates
// don't say which knee was in the magnet. So the images are asked: the moving series is registered once more as its mirror
// image, which the other side's anatomy fits better than the series itself does. What that has to say depends on what the
// series show, by the images alone (bodyPart):
//
//   side    a limb, or a part off the body's middle: the mirror image has to fit clearly worse than the series itself.
//   part    a head, a spine in a small field: alike on both sides, so both fit. The mirror image must not fit clearly
//           better (a hip that fills the field).
//   whole   cross-sections of the trunk show both sides at once. Nothing is asked.
//
// Two legs in the field are more than one, but a result can put one on the other: what they have in common is then a limb.
//
// Two knees that look alike both ways can't be told apart, and a neck scanned in a small field looks like a limb: both are
// refused, unless the files say that the two are of one side. The limits come from synthetic heads, trunks and limbs.

// A difference in normalizedMetric under this says nothing: at parts that are alike on both sides it stays within 0.013.
const CLEARLY = 0.02;
// A mirror image that fits this much worse than the limb itself was never brought to it, and says nothing either.
const NOT_FOUND = 0.3;
// The least of the body that the mirror image has to cover, of what the series itself covers.
const MIN_OVERLAP = 0.75;
// The largest axial cross-section of a limb, and how deep it is from front to back; and that of a part of the trunk.
const LIMB_CM2 = 175;
const LIMB_DEPTH_MM = 165;
const PART_CM2 = 350;
const BIN_MM = 10;

/** The volume as a mirror shows it, left and right exchanged about x = `at` (patient mm). Its samples are the same. */
export function mirrored(volume, at) {
  const flip = (d) => [-d[0], d[1], d[2]];
  const positions = Array.from(volume.positions, (v, i) => (i % 3 ? v : 2 * at - v));
  return { ...volume, positions, rowDir: flip(volume.rowDir), colDir: flip(volume.colDir) };
}

/** What is body and not air: (k) -> the least stored value of it in slice k. */
export function bodyLevel({ modality, samples, rescaleSlope, rescaleIntercept }) {
  const of = (values, k) => (typeof values === "number" ? values : values[k]);
  if (modality === "CT") return (k) => (-300 - of(rescaleIntercept, k)) / of(rescaleSlope, k);
  const some = [];
  for (let i = 0; i < samples.length; i += 97) some.push(samples[i]);
  some.sort((a, b) => a - b);
  const level = 0.1 * some[Math.floor(some.length * 0.95)];
  return () => level;
}

const sum = (counts) => counts.reduce((a, b) => a + b, 0);

// The volume in axial slabs of 10 mm: [{cm2, across, deep}], the area of body in each, and how many samples of body are in each
// 10 mm from the right to the left and from the front to the back of what the volume covers, or of it between the x of `within`.
function slabs(volume, within) {
  const { samples, width, height, depth, positions, rowDir, colDir, rowSpacingMm, colSpacingMm } = volume;
  const at = (axis, k, r, c) => positions[3 * k + axis] + r * rowSpacingMm * colDir[axis] + c * colSpacingMm * rowDir[axis];
  const [xs, ys, zs] = [0, 1, 2].map((axis) => {
    const corners = [0, depth - 1].flatMap((k) => [0, height - 1].flatMap((r) => [0, width - 1].map((c) => at(axis, k, r, c))));
    const from = Math.min(...corners);
    return { from, count: Math.floor((Math.max(...corners) - from) / BIN_MM + 1e-6) + 1 };
  });
  if (within) {
    const to = Math.min(within[1], xs.from + xs.count * BIN_MM);
    xs.from = Math.max(within[0], xs.from);
    xs.count = Math.max(1, Math.floor((to - xs.from) / BIN_MM));
  }
  const voxels = new Uint32Array(zs.count);
  const acrossOf = new Uint32Array(zs.count * xs.count);
  const deepOf = new Uint32Array(zs.count * ys.count);
  const level = bodyLevel(volume);
  const [dx, dy, dz] = rowDir.map((d) => (d * colSpacingMm) / BIN_MM);
  for (let k = 0, i = 0; k < depth; k += 1) {
    const above = level(k);
    for (let r = 0; r < height; r += 1) {
      const [x, y, z] = [xs, ys, zs].map(({ from }, axis) => (at(axis, k, r, 0) - from) / BIN_MM + 1e-6);
      for (let c = 0; c < width; c += 1, i += 1) {
        const bin = Math.floor(z + c * dz);
        const across = Math.floor(x + c * dx);
        if (across < 0 || across >= xs.count) continue;
        voxels[bin] += 1;
        if (!(samples[i] > above)) continue;
        acrossOf[bin * xs.count + across] += 1;
        deepOf[bin * ys.count + Math.floor(y + c * dy)] += 1;
      }
    }
  }
  const gap = Math.hypot(...[0, 1, 2].map((i) => positions[3 * (depth - 1) + i] - positions[i])) / Math.max(1, depth - 1);
  const cm2 = (rowSpacingMm * colSpacingMm * gap) / BIN_MM / 100;
  // Bins that a tilted field or its end cuts off show less than there is.
  const full = Math.max(...voxels);
  const slab = (counts, { count }, bin) => Array.from(counts.subarray(bin * count, (bin + 1) * count));
  return Array.from(voxels, (_, bin) => bin).filter((bin) => voxels[bin] > 0.7 * full).map((bin) => {
    const across = slab(acrossOf, xs, bin);
    return { cm2: sum(across) * cm2, across, deep: slab(deepOf, ys, bin) };
  });
}

/**
 * Whether a volume shows two legs with air between them, between these two x (patient mm): somewhere along the patient there is
 * next to nothing from front to back in one place, and a quarter of the body or more on each side of it.
 */
export function legsApart(volume, within = null) {
  return slabs(volume, within).some(({ across }) => {
    const all = sum(across);
    const most = Math.max(...across);
    let before = 0;
    return across.some((count, i) => {
      const least = Math.min(before, all - before - count);
      before += count;
      return i > 0 && count < 0.1 * most && least > 0.25 * all;
    });
  });
}

/**
 * What a volume shows, by its largest axial cross-section: "side" (a limb: small, with air in front and behind or on
 * both sides; or a part with air on its left or its right only), "part" (another part of a cross-section, a head) or "whole". within: only what is
 * between these two x (patient mm).
 */
export function bodyPart(volume, within = null) {
  const none = { cm2: 0, across: [], deep: [] };
  const { cm2, across, deep } = slabs(volume, within).reduce((a, b) => (b.cm2 > a.cm2 ? b : a), none);
  const body = (counts) => counts.map((count) => count > 0.1 * Math.max(...counts));
  const ends = (shown) => [shown[0], shown[shown.length - 1]];
  const inDepth = body(deep);
  const deepMm = (inDepth.lastIndexOf(true) - inDepth.indexOf(true) + 1) * BIN_MM;
  const [left, right] = ends(body(across));
  const airAround = !ends(inDepth).includes(true) || !(left || right);
  const limb = cm2 < LIMB_CM2 && deepMm <= LIMB_DEPTH_MM && airAround;
  if (limb || (cm2 < PART_CM2 && left !== right)) return "side";
  return cm2 < PART_CM2 ? "part" : "whole";
}

/**
 * Why a result may be of the other side, or null. runs() -> the {normalizedMetric, bodyOverlapFraction} of a run from the
 * result, then of those with the mirrored moving series (null: nothing in common); asked for only where they decide.
 * stated: the files say that both series are of one side, so that they may look alike both ways. shared: what the two have in
 * common under the result, from x to x, in the one's mm and in the other's: of two legs in the field it can be one.
 */
export function otherSide(fixed, moving, runs, { stated = false, shared = [null, null] } = {}) {
  // PET shows little of fat and muscle: the other one's size counts, where there is one.
  const both = [[fixed, shared[0]], [moving, shared[1]]];
  const sized = both.filter(([volume]) => volume.modality !== "PT");
  const parts = (sized.length ? sized : both).flatMap(([volume, within]) => [bodyPart(volume), bodyPart(volume, within)]);
  const oneSide = parts.includes("side");
  if (!oneSide && !parts.includes("part")) return null;
  const [itself, ...mirrors] = runs();
  if (!itself) return "other starts disagree";
  const fits = mirrors.filter((run) => run && run.bodyOverlapFraction >= MIN_OVERLAP * itself.bodyOverlapFraction);
  const better = Math.max(-Infinity, ...fits.map((run) => run.normalizedMetric - itself.normalizedMetric));
  if (better > CLEARLY) return "the other side fits better";
  if (stated || !oneSide || (better < -CLEARLY && better > -NOT_FOUND)) return null;
  return "left and right can't be told apart";
}

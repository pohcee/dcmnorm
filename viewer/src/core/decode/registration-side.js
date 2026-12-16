// Left or right. A registration of one knee to the other is a good fit of other anatomy, and the scanner's coordinates
// don't say which knee was in the magnet. The files may (`settled`): both series state one and the same side, or show a part in
// the midline. Where they don't, the images are asked, if they can tell (imagesSettle): the moving series is registered once more
// as its mirror image. Of the other side that fits at least as well as the series itself does, whatever part of the body it is
// and however much of it the field shows. So a result stands only when the mirror image fits clearly worse.
//
// A mirror image that fits clearly better refuses a result whatever the files say.
//
// Parts that are alike on both sides can't be told apart this way: a head, a neck, a spine in a small field, two knees that
// look alike. They are refused, unless the files settle it.
//
// The limits come from synthetic limbs, heads and trunks; the numbers are in docs/viewer.md "Registering a prior".

import { coded } from "./frame-jobs.js";
import { eachBlock, valuesUnder } from "./registration-body.js";

// How much worse the mirror image has to fit. With this none of 260 pairs of two sides (CT and PT, knees and other limbs, also
// half alike) was believed.
const CLEARLY = 0.03;
// The least of the body that the mirror image has to cover, of what the series itself covers, and the least of that which both
// are compared in.
const MIN_OVERLAP = 0.75;
const MIN_COMMON = 0.5;
// A single run may end short of the best place, or be lost. The best place counts as found when two runs that began apart end
// there.
const SAME_FIT = 0.01;
const SAME_MM = 5;
const BINS = 24;
const UNKNOWN = "left and right can't be told apart";
export const UNSAID = "the files don't say which side";
export const DISAGREE = "other starts disagree";

/** The volume as a mirror shows it, left and right exchanged about x = `at` (patient mm). Its samples are the same. */
export function mirrored(volume, at) {
  const flip = (d) => [-d[0], d[1], d[2]];
  const positions = Array.from(volume.positions, (v, i) => (i % 3 ? v : 2 * at - v));
  return { ...volume, positions, rowDir: flip(volume.rowDir), colDir: flip(volume.colDir) };
}

// CT Image, Enhanced CT Image and Legacy Converted Enhanced CT Image. Not the X-Ray 3D objects of cone beam units.
const CT_SOP_CLASSES = ["1.2.840.10008.5.1.4.1.1.2", "1.2.840.10008.5.1.4.1.1.2.1", "1.2.840.10008.5.1.4.1.1.2.2"];
const CONE_BEAM = /\bcone ?beam|\bcb ?ct\b/i;

const list = (value) => (value == null ? [] : [].concat(value));
const words = (value) => list(value).join("\\").toUpperCase().split("\\").map((word) => word.trim()).filter(Boolean);

// A CT whose values are absorption on the fixed scale, as far as its headers say. A CT Image has to have a Rescale Type only where it
// isn't HU. DICOM has no attribute for a cone beam in a CT Image: some say it in their own words.
function onCtScale(image) {
  const groups = [...list(image.SharedFunctionalGroupsSequence), ...list(image.PerFrameFunctionalGroupsSequence)];
  const rescaled = [image, ...groups.flatMap((group) => list(group && group.PixelValueTransformationSequence))];
  const said = [image.ImageType, image.AcquisitionType, image.ScanOptions, image.SeriesDescription, image.ProtocolName, image.ManufacturerModelName];
  return CT_SOP_CLASSES.includes(words(image.SOPClassUID).join())
    && rescaled.flatMap((item) => words(item.RescaleType)).every((unit) => unit === "HU")
    && !said.some((text) => CONE_BEAM.test(words(text).join(" ").replace(/[_^-]+/g, " ")));
}

const attenuationCorrected = (image) => (words(image.CorrectedImage).includes("ATTN") || words(image.AttenuationCorrected).includes("YES"))
  && !words(image.AttenuationCorrected).includes("NO");

/** The modality that every one of a series' images (their headers) states, or "" when they differ: then nothing is believed of it. */
export function modalityOfSeries(images) {
  const stated = new Set(images.map((image) => words(image.Modality).join("\\")));
  return stated.size === 1 ? [...stated][0] : "";
}

/**
 * Whether a series' brightness says what is there, and not where in the scanner it is, so that its images may settle left and
 * right. A CT's values are absorption on a fixed scale, and what absorbs more on one side is there on that side. A cone beam's
 * are not: they can be darker towards one side. A PET's are activity once the attenuation is corrected for. An MR's depend on the
 * coil: what is nearer to it is brighter, left and right knee are scanned in the same one, and a knee's own left and right differ by
 * as much as two knees do. Without the correction a PET or NM series is darker the deeper it lies, so by where the patient lay.
 * Nothing is known of any other modality. Every image has to say it.
 */
export function showsSide(images) {
  const says = { CT: onCtScale, PT: attenuationCorrected }[modalityOfSeries(images)];
  return !!says && images.every(says);
}

/** Whether the images of both series (volumes, or what registrationSeries gives) may settle left and right by themselves. */
export const imagesSettle = (fixed, moving) => fixed.showsSide === true && moving.showsSide === true;

/**
 * Throws REGISTRATION_SIDE_UNKNOWN for two series that aren't registered by themselves, as neither the files nor the images can
 * say that they are of one side. It needs none of their pixels. A run that a reader asked for (mode "rigid") is done all the same.
 */
export function checkSide(fixed, moving, { mode, sameSide, midline }) {
  if (mode === "rigid" || sameSide || midline || imagesSettle(fixed, moving)) return;
  throw coded("REGISTRATION_SIDE_UNKNOWN", UNSAID);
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
 * one side, or of a part in the midline. images: the images may say it (imagesSettle). apartMm(a, b): how far two matrices put the
 * anatomy apart. compare(own, mirror): what compared() says of the two matrices.
 */
export function otherSide(itself, mirrors, { settled, images, apartMm, compare }) {
  if (!itself) return DISAGREE;
  const unknown = images ? UNKNOWN : UNSAID;
  const fits = mirrors.filter((run) => run && run.bodyOverlapFraction >= MIN_OVERLAP * itself.bodyOverlapFraction);
  fits.sort((a, b) => b.normalizedMetric - a.normalizedMetric);
  const [best, ...others] = fits;
  if (!best) return settled ? null : unknown;
  const common = compare(itself.matrix, best.matrix);
  // The first of the two is misled by what only one of the runs covers, so both have to say it.
  const worse = Math.min(itself.normalizedMetric - best.normalizedMetric, common.own - common.mirror);
  if (worse < -CLEARLY) return "the other side fits better";
  if (settled) return null;
  if (!images) return unknown;
  const found = others.some((run) => best.normalizedMetric - run.normalizedMetric <= SAME_FIT && apartMm(best.matrix, run.matrix) <= SAME_MM);
  return found && common.share >= MIN_COMMON && worse > CLEARLY ? null : unknown;
}

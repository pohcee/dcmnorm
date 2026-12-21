// What the preparer makes of a series and what the viewer looks for in a store, by the same rules: which frames are worth
// storing, at which size a volume is, and what is in an index. Nothing here loads dcmnorm-wasm.

import viewerCore from "../core/viewer-core/index.js";
import { WSI_SOP_CLASS_UID } from "../core/viewer-core/series-parts.js";
import { VIDEO_TRANSFER_SYNTAXES } from "../core/decode/video-ops.js";
import { bySopFile, headerFiles } from "../core/decode/frame-jobs.js";
import { checkVolumeImages } from "../core/decode/volume-texture.js";
import { VOLUME_MAX_DIM, slabsOf } from "./formats.js";

const VC = viewerCore;

// Milliseconds dcmnorm-wasm takes to decode a MiB of samples, measured on one desktop core (CT, MR and DX sized 16-bit
// frames; 8-bit ones are within a factor of two). Reading a stored copy takes about 1: what isn't in this list decodes
// about as fast as that.
export const DECODE_MS_PER_MB = new Map([
  ...[90, 91, 92, 93].map((n) => [n, 30]), // JPEG 2000
  ...[201, 202, 203].map((n) => [n, 6]), // HTJ2K
  ...[80, 81].map((n) => [n, 8]), // JPEG-LS
  ...[57, 70].map((n) => [n, 6]), // JPEG lossless
  ...[110, 111, 112].map((n) => [n, 30]), // JPEG XL
].map(([n, ms]) => [`1.2.840.10008.1.2.4.${n}`, ms]));

// The frames of an 8-bit colour JPEG baseline or extended cine (an ultrasound loop: a multi-frame instance), as RGBA8, the
// frame stack's layers. Their decode is cheap beside the others' (4.3 ms for an 800x600 frame, 1.8 MiB of RGBA, on one
// desktop core: about 2.5 ms a MiB), so a host that ranks by savesMs for each byte stores them last; one that has them plays
// the cine from its first frame without a decode. A colour JPEG still and 8-bit grey JPEG are not stored: one decode of a
// still at opening is cheap, and grey decodes about as fast as a stored copy of twice its size reads.
const COLOUR_JPEG_TS = new Set(["1.2.840.10008.1.2.4.50", "1.2.840.10008.1.2.4.51"]);
const COLOUR_JPEG_MS_PER_MB = 2.5;
// 12-bit grey JPEG extended (the CT and MR of older devices), stills too: as u16, at about 3.5 ms a MiB (a 512x512 CT frame
// takes 1.5-1.8 ms on one desktop core, 0.5 MiB of samples), well above the 1 a copy takes to read.
const JPEG_EXTENDED_TS = "1.2.840.10008.1.2.4.51";
const GREY_12_BIT_JPEG_MS_PER_MB = 3.5;

/**
 * What a MiB of an instance's decoded frames takes to decode, or undefined: they are not stored. DECODE_MS_PER_MB, an 8-bit
 * colour JPEG cine and 12-bit grey JPEG extended. `frames`: how many the instance has (its NumberOfFrames).
 */
export function frameDecodeMsPerMb(metadata, frames = Number(metadata && metadata.NumberOfFrames) || 1) {
  const ts = metadata && metadata.TransferSyntaxUID;
  if (DECODE_MS_PER_MB.has(ts)) return DECODE_MS_PER_MB.get(ts);
  const isColourJpegCine = COLOUR_JPEG_TS.has(ts) && frames > 1 && Number(metadata.SamplesPerPixel) === 3 && Number(metadata.BitsAllocated) === 8;
  if (isColourJpegCine) return COLOUR_JPEG_MS_PER_MB;
  const isGrey12BitJpeg = ts === JPEG_EXTENDED_TS && (Number(metadata.SamplesPerPixel) || 1) === 1 && Number(metadata.BitsAllocated) === 16;
  return isGrey12BitJpeg ? GREY_12_BIT_JPEG_MS_PER_MB : undefined;
}

export const isVideo = (metadata) => VIDEO_TRANSFER_SYNTAXES.has(metadata && metadata.TransferSyntaxUID);

/**
 * The slabs that an instance's decoded frames are stored in: [{first, count, bytes}], none for frames that aren't
 * stored. `metadata`: its flat metadata, with TransferSyntaxUID and SOPClassUID. A colour JPEG cine is stored too: only a
 * source that draws the stored image reads prepared frames, and it has no passthrough.
 */
export function frameSlabs(metadata, frames) {
  if (frameDecodeMsPerMb(metadata, frames) === undefined || metadata.SOPClassUID === WSI_SOP_CLASS_UID) return [];
  if (VC.hasOverlayPlane(metadata)) return [];
  const frameBytes = Number(metadata.Rows) * Number(metadata.Columns) * (VC.isColorInstance(metadata) ? 4 : 2);
  return slabsOf(frames, frameBytes).map(([first, count]) => ({ first, count, bytes: count * frameBytes }));
}

/**
 * The volume that is stored for a series with this plan (withFinishedSize), or null: one that is its slices in order is its
 * frames, unless `ordinary` (the host asked for the series' MPR volume, or the viewer looks for one): then it is that
 * volume, as it is. {targetMaxDim (undefined: as large as it is), whole, size: [width, height, depth] of it as it is and as
 * stored, ordinary: whether it is its slices in order}.
 */
export function storedVolume(plan, { ordinary = false } = {}) {
  const isSize = (size) => Array.isArray(size) && size.length === 3 && size.every((n) => Number.isInteger(n) && n > 0);
  const { whole, limited } = plan.finished || {};
  if (![whole, limited].every(isSize)) {
    const size = [plan.width, plan.height, plan.depth];
    // A plan without `finished` that would need one is one whose finished size couldn't be worked out: never as it is.
    const isInOrder = !plan.finished && !plan.needsDeshear && !plan.irregularSpacing && Math.max(...size) <= VOLUME_MAX_DIM;
    return ordinary && isInOrder && isSize(size) ? { targetMaxDim: undefined, whole: size, size, ordinary: true } : null;
  }
  const isLarge = Math.max(...whole) > VOLUME_MAX_DIM;
  return isLarge ? { targetMaxDim: VOLUME_MAX_DIM, whole, size: limited, ordinary: false } : { targetMaxDim: undefined, whole, size: whole, ordinary: false };
}

/**
 * Which series a host asks the MPR volume of (plan's `volumes`): "mpr", every series that makes one; a list (any
 * iterable) of Series Instance UIDs, those; anything else, none. -> (seriesUid) -> whether it is asked for.
 */
export function volumesAskedFor(volumes) {
  if (volumes === "mpr") return () => true;
  if (volumes && typeof volumes !== "string" && typeof volumes[Symbol.iterator] === "function") {
    const uids = new Set(Array.from(volumes, String));
    return (uid) => uids.has(String(uid));
  }
  return () => false;
}

const isNear = (a, b) => Math.abs(a - b) <= 1e-6 * Math.max(1, Math.abs(b));
const areNear = (a, b) => a.every((value, i) => isNear(value, b[i]));
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/**
 * Whether a stored volume's TextureMeta is what `plan` gives at `stored` (storedVolume): its size, whether that is less than
 * the whole, its place, its directions and its spacing. Its rescale can't be told from the plan (contract 5.3). `window` ({windowCenter, windowWidth}): the files' own, where they have one.
 */
export function isVolumeOfPlan(texture, plan, stored, window) {
  const { whole, size } = stored;
  const { width, height, depth, rowDir, colDir, normalDir, origin } = texture;
  if (!areNear([width, height, depth], size) || texture.invert) return false;
  if (texture.downsampled !== size.some((n, i) => n < whole[i])) return false;
  if (![[rowDir, plan.rowDir], [colDir, plan.colDir], [normalDir, plan.normalDir]].every(([a, b]) => areNear(a, b))) return false;
  // The first and the last sample of each side stay where they are when there are fewer between them.
  const scale = (i) => (whole[i] > 1 && size[i] > 1 ? (whole[i] - 1) / (size[i] - 1) : whole[i] / size[i]);
  const spacing = [plan.colSpacingMm * scale(0), plan.rowSpacingMm * scale(1), plan.sliceSpacingMm * scale(2)];
  if (!areNear([texture.colSpacingMm, texture.rowSpacingMm, texture.sliceSpacingMm], spacing)) return false;
  const { windowCenter, windowWidth } = window || {};
  if (windowCenter != null && windowWidth != null && !areNear([texture.defaultWindowCenter, texture.defaultWindowWidth], [windowCenter, windowWidth])) return false;
  if (!plan.needsDeshear) return areNear(origin, plan.origin);
  // A tilted one begins at the corner, in whole samples of its first slice, of the box around all its slices.
  const isStart = [[plan.rowDir, plan.colSpacingMm], [plan.colDir, plan.rowSpacingMm]].every(([direction, mm]) => {
    const along = (point) => dot(point, direction) - dot(plan.origin, direction);
    let least = 0;
    for (let i = 0; i < plan.positions.length; i += 3) least = Math.min(least, along(plan.positions.slice(i, i + 3)));
    const start = least / mm;
    return along(origin) / mm <= start + 1e-3 && along(origin) / mm > start - 1 - 1e-3;
  });
  return isStart && Math.abs(dot(origin, plan.normalDir) - dot(plan.origin, plan.normalDir)) <= 1e-3;
}

/**
 * The series `uid` as the viewer's source has it: buildStudyMetadata over its rows, its images in that order. `records`:
 * [{id: the SOP Instance UID, metadata}]. The series is the host's: the files of one whose UID was corrected may still
 * name another, or several.
 */
export function seriesOf(records, uid) {
  const sorted = [...records].sort((a, b) => bySopFile(a.id, b.id));
  const rows = sorted.map((r) => ({ filePath: r.id, metadata: { ...r.metadata, SeriesInstanceUID: uid } }));
  const [series] = VC.buildStudyMetadata("", rows).series;
  const byId = new Map(records.map((r) => [r.id, r]));
  const recordOfRow = (metadata) => byId.get(metadata.filePath);
  const images = series.instances.filter((metadata) => VC.isRenderableImageInstance({ metadata }));
  return { series, images, records: images.map(recordOfRow), members: series.instances.map(recordOfRow) };
}

// What dcmnorm refuses for good is an answer: the series makes no volume, or isn't a slide it can describe.
const unlessRefused = (promise) =>
  promise.catch((error) => {
    if (error && /^(VOLUME_UNSUPPORTED|WSI_LAYOUT_INVALID)$/.test(error.code || "")) return null;
    throw error;
  });

/**
 * {volumePlan, slide} of an index (assets.js encodeIndex) over the readable `records` of series `uid`. opts:
 * maxVolumeBytes, planVolume(records) and describeSlide(message): the worker's volumePlan and wsiLayout.
 */
export async function indexParts(uid, records, { maxVolumeBytes, planVolume, describeSlide }) {
  const none = { images: [], records: [], members: [] };
  const { images, records: slices, members } = records.length ? seriesOf(records, uid) : none;
  let volumePlan = null;
  let makesVolume = true;
  try {
    checkVolumeImages(images, { isVideo, maxBytes: maxVolumeBytes });
  } catch {
    makesVolume = false;
  }
  if (makesVolume) {
    const plan = await unlessRefused(planVolume(slices));
    if (plan) volumePlan = { sops: slices.map((r) => r.id), plan };
  }
  let slide = null;
  if (images.length && images.every((m) => m.SOPClassUID === WSI_SOP_CLASS_UID)) {
    const layout = await unlessRefused(describeSlide({ files: headerFiles(members), seriesInstanceUid: uid }));
    if (layout) slide = { layout, sopByInputIndex: members.map((h) => h.id) };
  }
  return { volumePlan, slide };
}

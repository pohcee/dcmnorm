// What the preparer makes of a series and what the viewer looks for in a store, by the same rules: which frames are worth
// storing, at which size a volume is, and what is in an index. Nothing here loads dcmnorm-wasm.

import viewerCore from "../core/viewer-core/index.js";
import { WSI_SOP_CLASS_UID } from "../core/viewer-core/series-parts.js";
import { VIDEO_TRANSFER_SYNTAXES } from "../core/decode/video-ops.js";
import { bySopFile, headerFiles } from "../core/decode/frame-jobs.js";
import { checkVolumeImages, needsResample } from "../core/decode/volume-texture.js";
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

export const isVideo = (metadata) => VIDEO_TRANSFER_SYNTAXES.has(metadata && metadata.TransferSyntaxUID);

/**
 * The slabs that an instance's decoded frames are stored in: [{first, count, bytes}], none for frames that aren't
 * stored. `metadata`: its flat metadata, with TransferSyntaxUID and SOPClassUID.
 */
export function frameSlabs(metadata, frames) {
  if (!DECODE_MS_PER_MB.has(metadata.TransferSyntaxUID) || metadata.SOPClassUID === WSI_SOP_CLASS_UID) return [];
  if (VC.hasOverlayPlane(metadata) || VC.isColorPassthroughEligible(metadata)) return [];
  const frameBytes = Number(metadata.Rows) * Number(metadata.Columns) * (VC.isColorInstance(metadata) ? 4 : 2);
  return slabsOf(frames, frameBytes).map(([first, count]) => ({ first, count, bytes: count * frameBytes }));
}

/**
 * {targetMaxDim} of the volume that is stored for a series with this plan, or null: one that is its slices in order is
 * its frames.
 */
export function storedVolume(plan) {
  const targetMaxDim = Math.max(plan.width, plan.height, plan.depth) > VOLUME_MAX_DIM ? VOLUME_MAX_DIM : undefined;
  return needsResample(plan, targetMaxDim) ? { targetMaxDim } : null;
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

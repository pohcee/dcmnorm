// A series' volume texture out of its decoded slices, the same for the viewer's source (wasm-source.js) and for the
// headless preparer (src/prepare/). The slice order and geometry are dcmnorm-wasm's (planVolume), and so is every
// sample that isn't simply a slice's own: mixed rescales (stackPack), a deshear, an irregular spacing or a downsample
// (volumeFinish).

import viewerCore from "../viewer-core/index.js";
import { assembleInTurns, volumeMeta, warningsOf, withPlanGeometry } from "./frame-texture.js";
import { coded, frameCountOf, layerValues, sharedStored, storedLayerOf, storedLayers } from "./frame-jobs.js";

const VC = viewerCore;

export const DEFAULT_MAX_VOLUME_BYTES = 1024 ** 3;

const refused = (why) => coded("VOLUME_UNSUPPORTED", why);
const ONLY_GREY = "(only MONOCHROME1/MONOCHROME2 are supported)";

/** Throws VOLUME_UNSUPPORTED for a volume of `voxels` at `bytesPerVoxel` (2 stored, 4 as f32) over `maxBytes`. */
export function checkVolumeBytes(voxels, bytesPerVoxel, maxBytes) {
  if (voxels * bytesPerVoxel > maxBytes) {
    const mb = (bytes) => `${Math.round(bytes / 1048576)} MB`;
    throw refused(`volume too large to open here: ${mb(voxels * bytesPerVoxel)} of voxels (limit ${mb(maxBytes)})`);
  }
}

/** Throws VOLUME_UNSUPPORTED when a series' images (flat metadata) can make no volume; `isVideo(metadata)`. */
export function checkVolumeImages(images, { isVideo, maxBytes }) {
  const sliceCount = images.reduce((sum, instance) => sum + frameCountOf(instance), 0);
  if (images.length < 1 || sliceCount < 2) {
    const why = "the series has fewer than 2 image instances or frames";
    throw refused(`not enough slices to build a volume: ${why}`);
  }
  if (images.some((instance) => isVideo(instance))) throw refused("unsupported for volume building: a video");
  if (images.some((instance) => VC.isColorInstance(instance))) {
    throw refused(`unsupported PhotometricInterpretation for volume building: a colour series ${ONLY_GREY}`);
  }
  checkVolumeBytes((Number(images[0].Rows) || 0) * (Number(images[0].Columns) || 0) * sliceCount, 2, maxBytes);
}

/** Whether the volume is more than its slices in order: tilted, irregularly spaced or over `targetMaxDim`. */
export function needsResample(plan, targetMaxDim) {
  if (plan.needsDeshear || plan.irregularSpacing) return true;
  return targetMaxDim != null && Math.max(plan.width, plan.height, plan.depth) > Math.max(1, targetMaxDim);
}

/**
 * {texture, dataBytes} or {texture, dataParts} (the slices in order) of `plan`'s slices: `layers` ({record,
 * frameIndex}) with their `frame` results (output "pixels"), both in plan order. opts: {window, targetMaxDim?,
 * maxBytes, job(op, msg, {transfer}) -> Promise (a worker job)}. The texture says what is wrong with slices that were
 * decoded nevertheless: `warning`, the worst, and `sliceWarnings`, each one's or null in plan order.
 */
export async function volumeTexture(plan, layers, results, opts) {
  const volume = await volumeOf(plan, layers, results, opts);
  const wrong = warningsOf(results);
  return wrong ? { ...volume, texture: { ...volume.texture, warning: wrong.warning, sliceWarnings: wrong.warnings } } : volume;
}

async function volumeOf(plan, layers, results, { window, targetMaxDim, maxBytes, job }) {
  const bad = results.find((r) => r.sampleFormat !== "uint16" && r.sampleFormat !== "int16");
  if (bad) {
    const slice = `a ${bad.sampleFormat} slice ${ONLY_GREY}`;
    throw refused(`unsupported PhotometricInterpretation for volume building: ${slice}`);
  }
  if (results.some((r) => r.width !== plan.width || r.height !== plan.height)) {
    throw refused("slices in this series do not all share the same Rows/Columns");
  }
  const values = layerValues(layers, results);
  const stored = results.map((r, i) => storedLayerOf(r, values[i]));
  const shared = sharedStored(stored);
  const resample = needsResample(plan, targetMaxDim);
  if (shared && !resample) {
    const texture = volumeMeta(results, { plan, rescale: shared, window });
    return { texture, dataParts: results.map((r) => r.dataBytes) };
  }
  const samples = await assembleInTurns(results.map((r) => r.dataBytes));
  const layersMsg = storedLayers(stored, plan.width, plan.height);
  const transfer = [samples.buffer];
  if (!resample) {
    const pack = { samples, layers: layersMsg, contentKind: "volume", window };
    const packed = await job("stackPack", pack, { transfer });
    return { texture: withPlanGeometry(packed.texture, plan), dataBytes: packed.dataBytes };
  }
  checkVolumeBytes(plan.width * plan.height * plan.depth, 4, maxBytes);
  const finish = { samples, plan, layers: layersMsg, targetMaxDim, window };
  const finished = await job("volumeFinish", finish, { transfer });
  return { texture: finished.texture, dataBytes: finished.dataBytes };
}

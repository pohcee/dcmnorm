// A series' volume texture out of its decoded slices, the same for the viewer's source (wasm-source.js) and for the
// headless preparer (src/prepare/). The slice order and geometry are dcmnorm-wasm's (planVolume), and so is every sample
// that isn't simply a slice's own: mixed rescales (stackPack), a deshear, an irregular spacing or a downsample
// (volumeFinish).

import viewerCore from "../viewer-core/index.js";
import { assembleStack, volumeMeta, withPlanGeometry } from "./frame-texture.js";
import { coded, frameCountOf, layerValues, sharedStored, storedLayerOf, storedLayers } from "./frame-jobs.js";

const VC = viewerCore;

export const DEFAULT_MAX_VOLUME_BYTES = 1024 ** 3;

/** Throws VOLUME_UNSUPPORTED for a volume of `voxels` at `bytesPerVoxel` (2 stored, 4 finished as f32) over `maxBytes`. */
export function checkVolumeBytes(voxels, bytesPerVoxel, maxBytes) {
  if (voxels * bytesPerVoxel > maxBytes) {
    throw coded("VOLUME_UNSUPPORTED", `volume too large to open here: ${Math.round((voxels * bytesPerVoxel) / 1048576)} MB of voxels (limit ${Math.round(maxBytes / 1048576)} MB)`);
  }
}

/** Throws VOLUME_UNSUPPORTED when a series' images (flat metadata) can make no volume; `isVideo(metadata)`. */
export function checkVolumeImages(images, { isVideo, maxBytes }) {
  const sliceCount = images.reduce((sum, instance) => sum + frameCountOf(instance), 0);
  if (images.length < 1 || sliceCount < 2) throw coded("VOLUME_UNSUPPORTED", "not enough slices to build a volume: the series has fewer than 2 image instances or frames");
  if (images.some((instance) => isVideo(instance))) throw coded("VOLUME_UNSUPPORTED", "unsupported for volume building: a video");
  if (images.some((instance) => VC.isColorInstance(instance))) throw coded("VOLUME_UNSUPPORTED", "unsupported PhotometricInterpretation for volume building: a colour series (only MONOCHROME1/MONOCHROME2 are supported)");
  checkVolumeBytes((Number(images[0].Rows) || 0) * (Number(images[0].Columns) || 0) * sliceCount, 2, maxBytes);
}

/** Whether the volume is more than its slices in order: tilted, irregularly spaced or over `targetMaxDim`. */
export function needsResample(plan, targetMaxDim) {
  return plan.needsDeshear || plan.irregularSpacing || (targetMaxDim != null && Math.max(plan.width, plan.height, plan.depth) > Math.max(1, targetMaxDim));
}

/**
 * {texture, dataBytes} or {texture, dataParts} (the slices in order) of `plan`'s slices: `layers` ({record, frameIndex})
 * with their `frame` results (output "pixels"), both in plan order. opts: {window, targetMaxDim?, maxBytes,
 * job(op, msg, {transfer}) -> Promise (a worker job)}.
 */
export async function volumeTexture(plan, layers, results, { window, targetMaxDim, maxBytes, job }) {
  const bad = results.find((r) => r.sampleFormat !== "uint16" && r.sampleFormat !== "int16");
  if (bad) throw coded("VOLUME_UNSUPPORTED", `unsupported PhotometricInterpretation for volume building: a ${bad.sampleFormat} slice (only MONOCHROME1/MONOCHROME2 are supported)`);
  if (results.some((r) => r.width !== plan.width || r.height !== plan.height)) throw coded("VOLUME_UNSUPPORTED", "slices in this series do not all share the same Rows/Columns");
  const values = layerValues(layers, results);
  const stored = results.map((r, i) => storedLayerOf(r, values[i]));
  const shared = sharedStored(stored);
  const resample = needsResample(plan, targetMaxDim);
  if (shared && !resample) return { texture: volumeMeta(results, { plan, rescale: shared, window }), dataParts: results.map((r) => r.dataBytes) };
  const samples = assembleStack(results);
  const layersMsg = storedLayers(stored, plan.width, plan.height);
  if (!resample) {
    const packed = await job("stackPack", { samples, layers: layersMsg, contentKind: "volume", window }, { transfer: [samples.buffer] });
    return { texture: withPlanGeometry(packed.texture, plan), dataBytes: packed.dataBytes };
  }
  checkVolumeBytes(plan.width * plan.height * plan.depth, 4, maxBytes);
  const finished = await job("volumeFinish", { samples, plan, layers: layersMsg, targetMaxDim, window }, { transfer: [samples.buffer] });
  return { texture: finished.texture, dataBytes: finished.dataBytes };
}

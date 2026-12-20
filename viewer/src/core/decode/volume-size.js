import { VOLUME_MAX_DIM } from "../../prepare/formats.js";

/**
 * `plan` (dcmnorm-wasm planVolume's) with `finished`: the [width, height, depth] of the volume that comes of it where that
 * isn't its slices in order, as it is (`whole`) and with no side over VOLUME_MAX_DIM (`limited`). A tilted one is larger
 * than its slices.
 */
export function withFinishedSize(wasm, plan) {
  const isLarge = Math.max(plan.width, plan.height, plan.depth) > VOLUME_MAX_DIM;
  if (!plan.needsDeshear && !plan.irregularSpacing && !isLarge) return plan;
  const sizeOf = (targetMaxDim) => {
    const { width, height, depth } = wasm.finishedVolumeSize(plan, targetMaxDim);
    return [width, height, depth];
  };
  try {
    return { ...plan, finished: { whole: sizeOf(undefined), limited: sizeOf(VOLUME_MAX_DIM) } };
  } catch {
    return plan; // it can't be made: who asks for it is told why
  }
}

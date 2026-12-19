// A series as the registration takes it (dcmnorm-wasm RegistrationVolume): its stored samples at about 2 mm, the finest
// that dcmnorm's registration looks at. It averages every volume down to that by itself; done here, slice by slice as
// they are decoded, two series of 512x512x300 take 18 MB instead of 300, and dcmnorm-wasm 137 MB instead of 707. Samples
// stay stored values with their slices' rescale: the mean of stored samples is the stored mean.

import { coded } from "./frame-jobs.js";

const PITCH_MM = 2;
// A series over this many voxels is taken coarser: 64 MB of samples, 128 MB as the f32 dcmnorm-wasm works on. A body
// from head to foot fits at 2 mm (250 x 250 x 500).
const MAX_VOXELS = 32 * 1024 * 1024;
// Coarser than this and what is left doesn't say where anatomy is.
const MAX_PITCH_MM = 8;

const blocks = (pitch, spacing, round) => Math.max(1, round(pitch / spacing + 1e-6));

/**
 * How much of a planned volume (dcmnorm-wasm VolumePlan) becomes one voxel: {columns, rows, slices} and the size that
 * gives, {width, height, depth}. In plane the block is the one dcmnorm takes for its 2 mm level. Slices with uneven
 * gaps are never put together. Throws DV_REGISTRATION_MEMORY for a series too large even at 8 mm.
 */
export function reductionOf(plan, { maxVoxels = MAX_VOXELS } = {}) {
  for (let pitch = PITCH_MM; pitch <= MAX_PITCH_MM; pitch *= 1.25) {
    const columns = blocks(pitch, plan.colSpacingMm, Math.round);
    const rows = blocks(pitch, plan.rowSpacingMm, Math.round);
    const slices = plan.irregularSpacing ? 1 : blocks(pitch, plan.sliceSpacingMm, Math.floor);
    const width = Math.ceil(plan.width / columns);
    const height = Math.ceil(plan.height / rows);
    const depth = Math.ceil(plan.depth / slices);
    if (width * height * depth <= maxVoxels) return { columns, rows, slices, width, height, depth };
  }
  const size = `${plan.width} x ${plan.height} x ${plan.depth}`;
  throw coded("DV_REGISTRATION_MEMORY", `a series of ${size} is too large to register here`);
}

/**
 * Takes the plan's slices one after the other: add(samples (Int16Array | Uint16Array), {signed, slope, intercept}),
 * then finish() -> the RegistrationVolume. A slice with another rescale than the one before starts a new voxel layer.
 */
export function createVolumeBuilder(plan, reduction, modality) {
  const { columns, rows, slices, width, height } = reduction;
  const layers = []; // {samples, position, slope, intercept, signed}
  const sums = new Float64Array(width * height);
  let open = null; // the layer being added up: {count, position, rescale}
  let next = 0;

  // The middle of a block, from its first voxel.
  const right = ((columns - 1) / 2) * plan.colSpacingMm;
  const down = ((rows - 1) / 2) * plan.rowSpacingMm;
  const offset = [0, 1, 2].map((a) => right * plan.rowDir[a] + down * plan.colDir[a]);
  const samplesIn = new Uint16Array(width * height); // of one slice, in each block: fewer where the edge cuts it
  for (let r = 0; r < plan.height; r += 1) {
    const row = Math.floor(r / rows) * width;
    for (let c = 0; c < plan.width; c += 1) samplesIn[row + Math.floor(c / columns)] += 1;
  }

  function close() {
    if (!open) return;
    const { count, position, rescale } = open;
    const samples = rescale.signed ? new Int16Array(sums.length) : new Uint16Array(sums.length);
    for (let i = 0; i < sums.length; i += 1) samples[i] = Math.round(sums[i] / (samplesIn[i] * count));
    layers.push({ ...rescale, samples, position: position.map((v, a) => v / count + offset[a]) });
    sums.fill(0);
    open = null;
  }

  return {
    add(samples, rescale) {
      const same = open && ["signed", "slope", "intercept"].every((name) => open.rescale[name] === rescale[name]);
      if (open && (!same || open.count === slices)) close();
      if (!open) open = { count: 0, position: [0, 0, 0], rescale };
      for (let r = 0, i = 0; r < plan.height; r += 1) {
        const row = Math.floor(r / rows) * width;
        for (let x = 0; x < width; x += 1) {
          const end = Math.min(i + columns, (r + 1) * plan.width);
          let sum = 0;
          for (; i < end; i += 1) sum += samples[i];
          sums[row + x] += sum;
        }
      }
      for (let a = 0; a < 3; a += 1) open.position[a] += plan.positions[3 * next + a];
      open.count += 1;
      next += 1;
    },
    finish() {
      close();
      const { signed } = layers[0];
      if (layers.some((l) => l.signed !== signed)) {
        throw coded("VOLUME_UNSUPPORTED", "a series with both signed and unsigned samples can't be registered");
      }
      const samples = new (signed ? Int16Array : Uint16Array)(width * height * layers.length);
      layers.forEach((l, k) => samples.set(l.samples, k * width * height));
      return {
        samples,
        width,
        height,
        depth: layers.length,
        rowSpacingMm: plan.rowSpacingMm * rows,
        colSpacingMm: plan.colSpacingMm * columns,
        rowDir: plan.rowDir,
        colDir: plan.colDir,
        positions: Float64Array.from(layers.flatMap((l) => l.position)),
        rescaleSlope: Float64Array.from(layers, (l) => l.slope),
        rescaleIntercept: Float64Array.from(layers, (l) => l.intercept),
        modality,
      };
    },
  };
}

// What the preparer makes (docs/viewer-host-contract.md 5): the kinds and their formats, the keys of the assets, and the
// sizes that the preparer and the viewer have to agree on. assets.js has the layouts.

/** The formats made and read. One changes whenever its layout or meaning does: an asset of another one is never used. */
export const FORMATS = Object.freeze({ index: "index/1", thumb: "thumb/1", frames: "frames/1", volume: "volume/1" });

/** The viewport the viewer's series list asks a thumbnail for. */
export const THUMB_VIEWPORT = Object.freeze({ width: 220, height: 120 });
// A thumbnail is padded to a byte a pixel (and no less than this), so that its size is known before it is made.
const THUMB_MIN_BYTES = 4096;

/** Frames are stored in slabs of at most this much (and at least one frame). */
export const FRAMES_SLAB_BYTES = 16 * 1024 * 1024;

/**
 * The largest side of a prepared volume: what WebGL's 3D textures hold on most machines (a viewer that asks for another
 * size makes its own).
 */
export const VOLUME_MAX_DIM = 2048;

export const indexKey = (series) => ({ kind: "index", uid: series });
/** A series has one thumbnail for each of the parts the viewer shows it as: `sop` is the picture that stands for it. */
export const thumbKey = (series, sop) => ({ kind: "thumb", uid: series, params: sop });
export const framesKey = (sop, first, count) => ({ kind: "frames", uid: sop, params: `${first}+${count}` });
/** `targetMaxDim`: the size asked for, where the volume is larger than that; else none. */
export const volumeKey = (series, targetMaxDim) => ({
  kind: "volume",
  uid: series,
  ...(targetMaxDim == null ? {} : { params: String(targetMaxDim) }),
});

export const thumbBytes = (width, height) => Math.max(THUMB_MIN_BYTES, width * height);

/** The [first, count] of each slab of `frames` frames of `frameBytes`. */
export function slabsOf(frames, frameBytes) {
  const size = Math.max(1, Math.floor(FRAMES_SLAB_BYTES / Math.max(1, frameBytes)));
  const out = [];
  for (let first = 0; first < frames; first += size) out.push([first, Math.min(size, frames - first)]);
  return out;
}

/** The [first, count] a frames key names. */
export function slabOf(key) {
  const match = /^(\d+)\+(\d+)$/.exec(key.params || "");
  if (!match || !(Number(match[2]) > 0)) throw new Error("a frames key has \"<first frame>+<count>\" for params");
  return [Number(match[1]), Number(match[2])];
}

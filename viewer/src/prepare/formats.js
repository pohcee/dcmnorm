// What the preparer makes (docs/viewer-host-contract.md 5): the kinds and their formats, the keys of the assets, and
// the sizes that the preparer and the viewer have to agree on. assets.js has the layouts.

/**
 * The formats made and read. One changes whenever its layout or meaning does: another one's asset is never used. The
 * index's meaning is also indexFrames' output: what bumps frame-index-cache.js's KEY_VERSION bumps it.
 *
 * All are 2 since 0.64.0. An index/1 may say that a file with VRs that DICOM doesn't have can't be read, and it lacks
 * overlayInPixels. The others may have JPEG Lossless or JPEG-LS samples that were cut off to BitsStored.
 */
export const FORMATS = Object.freeze({ index: "index/2", thumb: "thumb/2", frames: "frames/2", volume: "volume/2" });

/** The viewport the viewer's series list asks a thumbnail for. */
export const THUMB_VIEWPORT = Object.freeze({ width: 220, height: 120 });

/** Frames are stored in slabs of at most this much (and at least one frame). */
export const FRAMES_SLAB_BYTES = 16 * 1024 * 1024;

/** The most frames of one instance that are stored: more than this is taken for a header that is wrong. */
export const MAX_FRAMES = 100000;

/**
 * The largest side of a prepared volume: what WebGL's 3D textures hold on most machines (a viewer that asks for another
 * size makes its own).
 */
export const VOLUME_MAX_DIM = 2048;

export const indexKey = (series) => ({ kind: "index", uid: series });
/** A series has one thumbnail for each of the parts it is listed as: `sop` is the picture that stands for it. */
export const thumbKey = (series, sop) => ({ kind: "thumb", uid: series, params: sop });
export const framesKey = (sop, first, count) => ({ kind: "frames", uid: sop, params: `${first}+${count}` });
/** `targetMaxDim`: the size asked for, where the volume is larger than that; else none. */
export const volumeKey = (series, targetMaxDim) => ({
  kind: "volume",
  uid: series,
  ...(targetMaxDim == null ? {} : { params: String(targetMaxDim) }),
});

/**
 * What a thumbnail is padded to, so that its size is known before it is made: room for a JPEG of noise, the worst there
 * is (2.35 bytes a pixel in colour and 0.98 in grey, at the renderer's quality).
 */
export const thumbBytes = (width, height, colour) => 4096 + Math.ceil(width * height * (colour ? 2.5 : 1.1));

/** The [first, count] of each slab of `frames` frames of `frameBytes`; none for more than MAX_FRAMES. */
export function slabsOf(frames, frameBytes) {
  const size = Math.max(1, Math.floor(FRAMES_SLAB_BYTES / Math.max(1, frameBytes)));
  const out = [];
  if (!(frames <= MAX_FRAMES)) return out;
  for (let first = 0; first < frames; first += size) out.push([first, Math.min(size, frames - first)]);
  return out;
}

/** The [first, count] a frames key names. */
export function slabOf(key) {
  const match = /^(\d+)\+(\d+)$/.exec(key.params || "");
  if (!match || !(Number(match[2]) > 0)) throw new Error('a frames key has "<first frame>+<count>" for params');
  return [Number(match[1]), Number(match[2])];
}

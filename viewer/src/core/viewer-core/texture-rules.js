// viewer-core: the source of truth (spec section 10), first ported from the generated ES module copy (see PORTED_FROM.md).
// A host's server may load it back.

const module = { exports: {} };
const require = (name) => {
  throw new Error(`viewer-core: ${name} is not available in the browser copy`);
};

(function (module, exports, require) {
// viewer-core: the texture and window rules of the GPU texture path - which instances are color, which take
// the JPEG Baseline passthrough, the default window, the target max dimension, frame stack limits and slabs. Isomorphic
// and pure: no Node built-ins, no environment variables, no dcmnorm; it requires only its viewer-core siblings. What
// a server reads from its environment (its slab size) it passes in (`opts`). It is the viewer's own
// (src/core/viewer-core/), an ES module wrapping a CommonJS body so a Node server can share it. The pixels themselves
// come from dcmnorm (Node or wasm), never from here.

// The one lossy transfer syntax a browser can decode natively (single JPEG fragment per frame, no
// temporal/inter-frame prediction) - mirrors src/viewer/lib/utils.js's JPEG_BASELINE_TRANSFER_SYNTAX_UID on
// the client (the portal's classic scripts keep their own copy).
const JPEG_BASELINE_TRANSFER_SYNTAX_UID = "1.2.840.10008.1.2.4.50";

function isColorInstance(metadata) {
  const samplesPerPixel = Number(metadata && metadata.SamplesPerPixel);
  if (Number.isFinite(samplesPerPixel) && samplesPerPixel > 1) return true;
  return String((metadata && metadata.PhotometricInterpretation) || "").toUpperCase() === "PALETTE COLOR";
}

// Server-side mirror of the client's vcHasOverlayPlane (viewport-controller.js) - a metadata-only
// check for a burned-in DICOM overlay plane (group 6000-601E, even groups only per PS3.3 C.9.2),
// used here to decide passthrough eligibility (overlay compositing needs decoded pixels, so an
// overlay-bearing instance must never take the byte-for-byte passthrough path).
function hasOverlayPlane(metadata) {
  if (!metadata) return false;
  if (metadata.OverlayRows != null) return true;
  for (let group = 0x6002; group <= 0x601e; group += 2) {
    const key = group.toString(16).padStart(4, "0").toUpperCase() + "0010";
    if (metadata[key] != null) return true;
  }
  return false;
}

// DS elements with more than one value (e.g. WindowCenter/WindowWidth VOI presets) come back
// from the metadata reader as a single backslash-delimited string - take the first value, which
// is the one dcmnorm's own render fallback applies when no explicit window/level is given.
function parseOptionalFiniteNumber(value) {
  if (value == null) return null;
  const firstToken = String(value).split("\\")[0];
  const numeric = Number(firstToken);
  return Number.isFinite(numeric) ? numeric : null;
}

// Floor/ceiling for a texture export's target-max-dimension (whichever of width/height/depth is
// longest, post-downsample) - mirrors render-server's clampDimension ceiling for consistency, but with a much
// lower floor: a "progressive" first-pass texture (see resolveTextureMaxDim) is deliberately tiny
// (tens of voxels/px) to transfer and decode near-instantly, nowhere near a 2D viewport's own
// 64px floor.
const MIN_TEXTURE_MAX_DIM = 8;
const MAX_TEXTURE_MAX_DIM = 4096;

// Size ceiling for a frame stack's TOTAL uploaded byte size (uint16 worst case, pre-compression).
// Unlike pack_volume_texture/pack_frame_texture's target_max_dim (shrink to fit), a frame stack
// is NEVER resampled (see dcmnorm's pack_frame_stack_texture doc - a resampled frame could
// visibly differ from what per-tick server JPEG rendering already showed during the mid-playback
// swap), so an oversized stack is rejected outright instead of downsampled. ~768MB comfortably
// covers a full-resolution tomosynthesis instance (e.g. 81 frames at ~2000x2048, ~630MB) while
// still leaving room for a handful of such stacks to coexist in a modest GPU's VRAM budget; the
// client falls back to a per-frame lossless texture fallback (see viewport-controller.js's
// _performGpuUpgrade "instance" branch and study-store.js's
// _enqueuePerFrameLosslessFallbackForInstance) on rejection, never staying stuck on the lossy
// per-tick JPEG path.
//
// This is only the DEFAULT, for a client that sends no `maxStackBytes` (every viewer
// before it): a viewer sends its own workstation's limit (study-store.js's gpuMaxStackBytes - 2 GiB
// on a discrete-class GPU, this default otherwise), so a capable workstation gets a whole MAMMOMAT
// tomosynthesis series (0.8-1 GB) as one stack (~9.5 s to build here) instead of ~90 per-slice
// textures (~3x slower end to end). MAX_FRAME_STACK_BYTES_CEILING caps whatever the client asks
// for: memory here (the export buffer, its gzip and the byte-bounded texture cache) and a sane
// upper bound on one WebGL texture array. study-store.js's FRAME_STACK_CEILING_BYTES mirrors the
// ceiling (a portal unit test reads this file to keep them equal).
const DEFAULT_MAX_FRAME_STACK_BYTES = 768 * 1024 * 1024;
const MAX_FRAME_STACK_BYTES_CEILING = 2 * 1024 * 1024 * 1024;

// The stack limit for one request: the client's positive `maxStackBytes`, capped at the ceiling,
// else the default.
function resolveMaxStackBytes(payload) {
  const requested = Number(payload && payload.maxStackBytes);
  if (Number.isFinite(requested) && requested > 0) return Math.min(Math.floor(requested), MAX_FRAME_STACK_BYTES_CEILING);
  return DEFAULT_MAX_FRAME_STACK_BYTES;
}

// The server's size estimate for a stack request, from metadata alone: the first listed (or the
// one) instance's Rows x Columns x frames (one per listed instance, every frame of a single
// instance) x 2 bytes, or 3 for color. null when it can't tell (instance or dimensions unknown).
function estimateFrameStackSize(bySop, payload) {
  if (!bySop || typeof bySop.get !== "function") return null;
  const list = Array.isArray(payload.sopInstanceUIDs) && payload.sopInstanceUIDs.length > 0 ? payload.sopInstanceUIDs.map(String) : null;
  const instance = bySop.get(list ? list[0] : String(payload.sopInstanceUID || "").trim());
  const metadata = instance && instance.metadata;
  const rows = Number(metadata && metadata.Rows) || 0;
  const cols = Number(metadata && metadata.Columns) || 0;
  if (!(rows > 0) || !(cols > 0)) return null;
  const frameCount = list ? list.length : Math.max(1, Math.floor(Number(metadata.NumberOfFrames) || 1));
  return { frameCount, rows, cols, bytes: rows * cols * frameCount * (isColorInstance(metadata) ? 3 : 2) };
}

function metadataText(value) {
  if (Array.isArray(value)) return value.length > 0 ? metadataText(value[0]) : "";
  if (value != null && typeof value === "object") return metadataText(value.Value);
  return value == null ? "" : String(value).trim().toUpperCase();
}

// study-store.js's getImageViewLabel: "R CC", "L MLO", "" with neither value.
function imageViewLabel(instance) {
  return [metadataText(instance.ImageLaterality) || metadataText(instance.Laterality), metadataText(instance.ViewPosition)].filter(Boolean).join(" ");
}

// The single-frame images of one non-volume series the viewer fetches one texture each for
// (studies.imageTexture), mirroring study-store.js's enqueueSeriesForLosslessPrefetch: the series is
// split into the viewer's parts (splitIntoVirtualSeries' view rule: >= 2 distinct laterality/view
// pairs -> one part per pair, unlabelled images in the remainder; multiframes are their own parts),
// and a part's stills are single textures when the part is one image or can't be one frame stack
// (isFrameStackEligible: mixed sizes or color, an overlay or passthrough image, over the default
// stack limit - a 2 GiB workstation asks for a stack up to its own limit instead). Overlay and
// JPEG-Baseline color images are never fetched as textures. Returns [first image of each part,
// the rest], so a pass with a cap covers every part before the second image of any.
function singleImageTargetsForSeries(images) {
  const stills = images.filter((instance) => (Number(instance.NumberOfFrames) || 1) <= 1);
  if (stills.length === 0) return [[], []];
  const splitViews = new Set(images.map(imageViewLabel).filter(Boolean)).size >= 2;
  const parts = new Map();
  for (const instance of stills) {
    const part = splitViews ? imageViewLabel(instance) : "";
    if (!parts.has(part)) parts.set(part, []);
    parts.get(part).push(instance);
  }
  const first = [];
  const rest = [];
  for (const part of parts.values()) {
    if (part.length > 1 && isFrameStackEligibleSeries(part)) continue;
    const textures = part.filter((instance) => !hasOverlayPlane(instance) && !isColorPassthroughEligible(instance));
    if (textures.length === 0) continue;
    first.push(textures[0]);
    rest.push(...textures.slice(1));
  }
  return [first, rest];
}

function isFrameStackEligibleSeries(stills) {
  const rows = Number(stills[0].Rows) || 0;
  const cols = Number(stills[0].Columns) || 0;
  const color = isColorInstance(stills[0]);
  for (const instance of stills) {
    if ((Number(instance.Rows) || 0) !== rows || (Number(instance.Columns) || 0) !== cols) return false;
    if (hasOverlayPlane(instance) || isColorPassthroughEligible(instance) || isColorInstance(instance) !== color) return false;
  }
  return !(rows > 0 && cols > 0 && rows * cols * stills.length * (color ? 3 : 2) > DEFAULT_MAX_FRAME_STACK_BYTES);
}

function frameStackTooLargeError(frameCount, cols, rows, limit) {
  return createGpuVolumeTooLargeError(`Frame stack (${frameCount} frames at ${cols}x${rows}) exceeds the ${limit}-byte size limit`);
}

// Slab-addressable frame stacks: see render-server's study-service.js for the protocol. The slab size to aim for
// is the server's slab size setting (default 48 MiB), passed in as `opts.slabTargetBytes`; without it, the default.
const DEFAULT_STACK_SLAB_TARGET_BYTES = 48 * 1024 * 1024;
const STACK_SLAB_MAX_FACTOR = 2;

function slabTargetBytes(opts) {
  return opts && opts.slabTargetBytes != null ? opts.slabTargetBytes : DEFAULT_STACK_SLAB_TARGET_BYTES;
}

// Frames per slab for frames of `frameBytes` (the viewer computes the same from the ready frame).
function slabFramesFor(frameBytes, opts) {
  if (!(frameBytes > 0)) return 1;
  return Math.max(1, Math.floor(slabTargetBytes(opts) / frameBytes));
}

function createSlabRequestError(message) {
  const error = new Error(message);
  error.code = "STACK_SLAB_INVALID";
  error.statusCode = 400;
  return error;
}

// The requested slab {start, count}, or null for a whole-stack request. Both fields or neither.
function resolveSlabRange(payload) {
  const hasStart = payload && payload.frameStart != null;
  const hasCount = payload && payload.frameCount != null;
  if (!hasStart && !hasCount) return null;
  const start = Number(payload.frameStart);
  const count = Number(payload.frameCount);
  if (!Number.isInteger(start) || start < 0 || !Number.isInteger(count) || count < 1) {
    throw createSlabRequestError(`Invalid frame stack slab (frameStart ${payload.frameStart}, frameCount ${payload.frameCount})`);
  }
  return { start, count };
}

// A slab's checks against the stack it is cut from: inside it, and no larger than a slab may be.
function checkSlabRange(slab, totalFrames, frameBytes, limit, opts) {
  if (slab.start + slab.count > totalFrames) {
    throw createSlabRequestError(`Frame stack slab ${slab.start}+${slab.count} is outside the stack's ${totalFrames} frames`);
  }
  if (!(frameBytes > 0)) return;
  const bytes = slab.count * frameBytes;
  const slabLimit = Math.min(limit, Math.max(STACK_SLAB_MAX_FACTOR * slabTargetBytes(opts), frameBytes));
  if (bytes > slabLimit) {
    throw createGpuVolumeTooLargeError(`Frame stack slab (${slab.count} frames, ${bytes} bytes) exceeds the ${slabLimit}-byte slab limit`);
  }
}

function createGpuVolumeTooLargeError(message) {
  const error = new Error(message);
  // A distinct, machine-readable string the client branches on (see server.js's sendError
  // errorCode) - `code` alone (the numeric HTTP-style status) can't carry this.
  error.code = "GPU_VOLUME_TOO_LARGE";
  error.statusCode = 422;
  return error;
}

function isColorPassthroughEligible(metadata) {
  return isColorInstance(metadata)
    && String((metadata && metadata.TransferSyntaxUID) || "").trim() === JPEG_BASELINE_TRANSFER_SYNTAX_UID
    && !hasOverlayPlane(metadata);
}

// Resolves the effective target-max-dimension for a texture export. An explicit
// `payload.targetMaxDim` always wins over a capability-derived clamp - this is what lets a
// caller request a small "progressive" first-pass texture regardless of the client's real
// capability ceiling (see the GPU-texture pipeline plan's Phase 7), so an explicit value is
// never floor-rejected, only capped from above. A capability-derived value IS floor-rejected
// (GPU_VOLUME_TOO_LARGE) when the client's own reported max3DTextureSize is too small to
// produce anything usable - a defensive backstop, since the client is expected to gate this
// itself (see the viewer's capability probe) before ever calling this action. `undefined` means
// no cap requested at all - ship the volume/frame at full native resolution.
function resolveTextureMaxDim(payload) {
  const explicit = Number(payload.targetMaxDim);
  if (Number.isFinite(explicit) && explicit > 0) {
    return Math.round(Math.min(explicit, MAX_TEXTURE_MAX_DIM));
  }

  if (payload.clientCapabilities != null) {
    const capabilityMax = Number(payload.clientCapabilities.max3DTextureSize);
    if (Number.isFinite(capabilityMax)) {
      if (capabilityMax < MIN_TEXTURE_MAX_DIM) {
        throw createGpuVolumeTooLargeError(
          `Client-reported max3DTextureSize (${capabilityMax}) is too small to render a usable GPU texture`
        );
      }
      return Math.round(Math.min(capabilityMax, MAX_TEXTURE_MAX_DIM));
    }
  }

  return undefined;
}

// Mirrors the autoLevel fallback renderInstance/reformatPlane already use for the JPEG path: if
// the client hasn't set an explicit window, prefer the instance's own WindowCenter/WindowWidth
// DICOM tags (the clinically-intended default) over dcmnorm's own last-resort min/max span (see
// texture_export.rs's min_max_window - still applied server-independently whenever this returns
// {}, so the GPU path always ends up with SOME sane window either way).
function resolveDefaultWindowOptions(payload, instanceMetadata) {
  const windowCenter = parseOptionalFiniteNumber(payload.windowCenter);
  const windowWidth = parseOptionalFiniteNumber(payload.windowWidth);
  if (windowCenter != null && windowWidth != null) {
    return { windowCenter, windowWidth };
  }
  const autoLevel = payload.autoLevel !== false;
  if (autoLevel && instanceMetadata) {
    const metaWindowCenter = parseOptionalFiniteNumber(instanceMetadata.WindowCenter);
    const metaWindowWidth = parseOptionalFiniteNumber(instanceMetadata.WindowWidth);
    if (metaWindowCenter != null && metaWindowWidth != null) {
      return { windowCenter: metaWindowCenter, windowWidth: metaWindowWidth };
    }
  }
  return {};
}

module.exports = {
  JPEG_BASELINE_TRANSFER_SYNTAX_UID,
  MIN_TEXTURE_MAX_DIM,
  MAX_TEXTURE_MAX_DIM,
  DEFAULT_MAX_FRAME_STACK_BYTES,
  MAX_FRAME_STACK_BYTES_CEILING,
  DEFAULT_STACK_SLAB_TARGET_BYTES,
  STACK_SLAB_MAX_FACTOR,
  isColorInstance,
  hasOverlayPlane,
  isColorPassthroughEligible,
  parseOptionalFiniteNumber,
  resolveTextureMaxDim,
  resolveDefaultWindowOptions,
  resolveMaxStackBytes,
  estimateFrameStackSize,
  imageViewLabel,
  singleImageTargetsForSeries,
  isFrameStackEligibleSeries,
  resolveSlabRange,
  checkSlabRange,
  slabFramesFor,
  createGpuVolumeTooLargeError,
  createSlabRequestError,
  frameStackTooLargeError,
};
})(module, module.exports, require);

export default module.exports;
export const { JPEG_BASELINE_TRANSFER_SYNTAX_UID, MIN_TEXTURE_MAX_DIM, MAX_TEXTURE_MAX_DIM, DEFAULT_MAX_FRAME_STACK_BYTES, MAX_FRAME_STACK_BYTES_CEILING, DEFAULT_STACK_SLAB_TARGET_BYTES, STACK_SLAB_MAX_FACTOR, isColorInstance, hasOverlayPlane, isColorPassthroughEligible, parseOptionalFiniteNumber, resolveTextureMaxDim, resolveDefaultWindowOptions, resolveMaxStackBytes, estimateFrameStackSize, imageViewLabel, singleImageTargetsForSeries, isFrameStackEligibleSeries, resolveSlabRange, checkSlabRange, slabFramesFor, createGpuVolumeTooLargeError, createSlabRequestError, frameStackTooLargeError } = module.exports;

// What the decode worker's jobs are asked with and what their results become, the same for the viewer's source
// (wasm-source.js) and for the headless preparer (src/prepare/): what is prepared is decoded as the viewer decodes it.
// Pure functions over instance records ({id, readable, size, frames, metadata, frameIndex}); nothing is registered.

import { frameValuesAt } from "./frame-texture.js";

/** An Error with a `code` (and what `more` adds). */
export function coded(code, message, more) {
  const error = new Error(message);
  error.code = code;
  return Object.assign(error, more);
}

export const frameCountOf = (metadata) => Math.max(1, Math.floor(Number(metadata && metadata.NumberOfFrames) || 1));

/** The order of a study's rows, by SOP Instance UID: as files named `<sop>.dcm` sort, which is not how the UIDs do. */
export function bySopFile(a, b) {
  const [x, y] = [`${a}.dcm`, `${b}.dcm`];
  if (x === y) return 0;
  return x < y ? -1 : 1;
}

export function fitDimensionsToViewport(sourceWidth, sourceHeight, viewportWidth, viewportHeight) {
  const sw = Math.max(1, Math.round(Number(sourceWidth) || 0));
  const sh = Math.max(1, Math.round(Number(sourceHeight) || 0));
  const vw = Math.max(64, Math.round(Number(viewportWidth) || 0));
  const vh = Math.max(64, Math.round(Number(viewportHeight) || 0));
  const scale = Math.min(vw / sw, vh / sh);
  const side = (source, most) => Math.max(64, Math.min(most, Math.round(source * scale)));
  return { width: side(sw, vw), height: side(sh, vh) };
}

/** A file as a worker job carries it. */
export const wireFile = (i) => ({ id: i.id, readable: i.readable, size: i.size, frames: i.frames });

// Whether the header says colour (true), grey (false) or neither (null): the no-span path's `color` hint.
function colorHint(metadata) {
  const photometric = String((metadata && metadata.PhotometricInterpretation) || "").trim().toUpperCase();
  if (photometric.startsWith("MONOCHROME")) return false;
  if (photometric === "PALETTE COLOR" || photometric === "RGB" || photometric.startsWith("YBR")) return true;
  if (Number(metadata && metadata.SamplesPerPixel) === 3) return true;
  return null;
}

// The frame's span and pixel facts out of a frame index, or null (no index, or frames it couldn't locate).
function spanOf(frameIndex, k) {
  if (!frameIndex || !frameIndex.pixel || !frameIndex.spans || 2 * k + 1 >= frameIndex.spans.length) return null;
  return [frameIndex.spans[2 * k], frameIndex.spans[2 * k + 1]];
}

const pixelDataOffsetOf = (index) => (index && Number.isFinite(index.pixelDataOffset) ? index.pixelDataOffset : -1);

/** The `frame` op's message for frame k of an instance record. */
export function frameMessage(record, k, { output, targetMaxDim, icc, wholeReadMaxBytes }) {
  const index = record.frameIndex;
  const span = spanOf(index, k);
  const msg = {
    file: wireFile(record),
    frameIndex: k,
    span,
    pixel: span ? index.pixel : null,
    values: span ? frameValuesAt(index.values, k) : null,
    output,
    icc,
    pixelDataOffset: pixelDataOffsetOf(index),
    wholeReadMaxBytes,
  };
  if (targetMaxDim != null) msg.targetMaxDim = targetMaxDim;
  if (!span) {
    const color = colorHint(record.metadata);
    if (color != null) msg.color = color;
  }
  return msg;
}

/** The `render` op's message for frame k of an instance record; `options`: dcmnorm-wasm renderFrame's. */
export function renderMessage(record, k, options, wholeReadMaxBytes) {
  const index = record.frameIndex;
  const span = spanOf(index, k);
  return {
    file: wireFile(record),
    frameIndex: k,
    span,
    pixel: span ? index.pixel : null,
    pixelDataOffset: pixelDataOffsetOf(index),
    options,
    wholeReadMaxBytes,
  };
}

/** Whether an overlay plane of the image may be kept in unused bits of Pixel Data: its own bits allocated are then the image's. */
export function hasEmbeddedOverlay(metadata) {
  const isIn = (value) => Number(Array.isArray(value) ? value[0] : value) > 1;
  if (isIn(metadata && metadata.OverlayBitsAllocated)) return true;
  for (let group = 0x6002; metadata && group <= 0x601e; group += 2) if (isIn(metadata[`${group.toString(16).toUpperCase()}0100`])) return true;
  return false;
}

/** The `overlays` op's message for `frames` of an instance record. */
export function overlaysMessage(record, frames, wholeReadMaxBytes) {
  const index = record.frameIndex;
  const spans = frames.map((k) => spanOf(index, k));
  return { file: wireFile(record), frames, spans, pixel: spans.some(Boolean) ? index.pixel : null, pixelDataOffset: pixelDataOffsetOf(index), wholeReadMaxBytes };
}

/**
 * The renderFrame options of a picture fitted to a viewport, with `window` when it has both numbers. showOverlays, overlayIndex: whether
 * an overlay plane is drawn into it, and which; without them the first.
 */
export function renderOptions({ format, width, height, windowCenter, windowWidth, showOverlays, overlayIndex }) {
  const window = windowCenter != null && windowWidth != null ? { windowCenter, windowWidth } : {};
  const plane = { ...(typeof showOverlays === "boolean" ? { showOverlays } : {}), ...(Number.isInteger(overlayIndex) && overlayIndex >= 0 ? { overlayIndex } : {}) };
  return { format, outputWidth: width, outputHeight: height, ...window, ...plane };
}

/**
 * The `files` of a volumePlan or wsiLayout job: a record's header bytes end at its Pixel Data (null: read whole).
 * frames: for each record the frames that a volume is made of, null for all.
 */
export function headerFiles(records, frames = null) {
  return records.map((r, i) => {
    const offset = r.frameIndex && Number(r.frameIndex.pixelDataOffset);
    return { id: r.id, readable: r.readable, pixelDataOffset: offset > 0 ? offset : null, ...(frames && frames[i] ? { frames: frames[i] } : {}) };
  });
}

/** A legacy colour result's RGB8 as RGBA8 (alpha 255), so a stack's colour layers share the frame op's format. */
export function asRgba(result) {
  if (result.sampleFormat !== "rgb8") return result;
  const rgb = result.dataBytes;
  const out = new Uint8Array((rgb.length / 3) * 4).fill(255);
  for (let i = 0, p = 0; i < rgb.length; i += 3, p += 4) {
    out[p] = rgb[i];
    out[p + 1] = rgb[i + 1];
    out[p + 2] = rgb[i + 2];
  }
  return { ...result, sampleFormat: "rgba8", dataBytes: out };
}

// ---- layers ({record, frameIndex}) of a stack or a volume -----------------------------------------------------------

/**
 * Each layer's values as the frame was decoded (a re-index may have replaced an index): one frame's numbers. A legacy
 * layer with no frame values (no frame index) takes its export's default window and invert.
 */
export function layerValues(layers, results) {
  return layers.map((l, i) => {
    const own = frameValuesAt(l.record.frameIndex && l.record.frameIndex.values, l.frameIndex);
    const texture = results[i] && results[i].route === "legacy" ? results[i].texture : null;
    if (own || !texture) return own;
    return {
      slope: texture.rescaleSlope,
      intercept: texture.rescaleIntercept,
      windowCenter: texture.defaultWindowCenter,
      windowWidth: texture.defaultWindowWidth,
      windowFromRange: texture.defaultWindowFromRange,
      invert: !!texture.invert,
    };
  });
}

/**
 * A frame result's stored-layer description: {signed, slope, intercept}. A legacy result's samples are its export's,
 * with the export's rescale; else the frame's own values (NaN: 1 / 0).
 */
export function storedLayerOf(result, values) {
  const signed = result.sampleFormat === "int16";
  if (result.route === "legacy" && result.texture) {
    return { signed, slope: result.texture.rescaleSlope, intercept: result.texture.rescaleIntercept };
  }
  const v = values || {};
  const finite = (value, fallback) => (Number.isFinite(value) ? value : fallback);
  return { signed, slope: finite(v.slope, 1), intercept: finite(v.intercept, 0) };
}

/** {slope, intercept} every layer shares with one sample format, or null. */
export function sharedStored(layers) {
  const [first] = layers;
  const same = (l) => l.signed === first.signed && l.slope === first.slope && l.intercept === first.intercept;
  return layers.every(same) ? { slope: first.slope, intercept: first.intercept } : null;
}

/** StoredLayers (for packStoredLayers and finishVolume) of width x height `layers`: {signed, slope, intercept}. */
export function storedLayers(layers, width, height) {
  const signed = layers.map((l) => l.signed);
  return {
    width,
    height,
    depth: layers.length,
    signed: signed.every((x) => x === signed[0]) ? signed[0] : signed,
    slopes: Float64Array.from(layers, (l) => l.slope),
    intercepts: Float64Array.from(layers, (l) => l.intercept),
  };
}

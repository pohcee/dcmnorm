// TextureMeta for raw frames (FrameDecoder's or the browser's JPEG decode), in the shape dcmnorm's texture export gives
// (texture_export.rs pack_frame_texture / pack_dicom_frame_stack_texture), so the renderer takes either. Samples stay
// stored values: the frame's own slope/intercept travel as rescaleSlope/rescaleIntercept, VOI and invert as the default
// window, and the shaders apply them. Uncompressed, lossless, no geometry (as the export's image2d/framestack).
//
// `values` is a frame index's FrameValues ({slope, intercept, windowCenter, windowWidth: Float64Array, invert}, NaN =
// absent), indexed by frame, or one frame's values as plain numbers; null for colour.

const finite = (n) => typeof n === "number" && Number.isFinite(n);

// One frame's slope/intercept/VOI/invert out of FrameValues (arrays) or a frame's own values (numbers).
function frameValues(values, frameIndex) {
  if (!values) return { slope: 1, intercept: 0, windowCenter: NaN, windowWidth: NaN, invert: false };
  const at = (v) => (v != null && typeof v === "object" && "length" in v ? v[frameIndex] : v);
  const slope = at(values.slope);
  const intercept = at(values.intercept);
  return {
    slope: finite(slope) ? slope : 1,
    intercept: finite(intercept) ? intercept : 0,
    windowCenter: at(values.windowCenter),
    windowWidth: at(values.windowWidth),
    windowFromRange: values.windowFromRange === true, // a legacy layer's: its export's window, which may be its range
    invert: !!values.invert,
  };
}

const askedWindow = (window) => (window && finite(window.windowCenter) && finite(window.windowWidth) ? [window.windowCenter, window.windowWidth] : null);
// The file's window, if it is one (as render.rs resolve_default_window: not with a width of 0 or less).
const voiWindow = (v) => (finite(v.windowCenter) && finite(v.windowWidth) && v.windowWidth > 0 ? [v.windowCenter, v.windowWidth] : null);

const LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

/**
 * Min/max of stored 16-bit samples (little-endian u16, or i16 when `signed`): {min, max}, {Infinity, -Infinity} when
 * empty. The decode worker runs it once per grey frame and sends the answer with the frame (storedMin/storedMax), so
 * the page never scans a frame's samples itself.
 */
export function scanStoredRange(bytes, signed) {
  const n = bytes.byteLength >> 1;
  let min = Infinity;
  let max = -Infinity;
  if (LITTLE_ENDIAN && bytes.byteOffset % 2 === 0) {
    const samples = signed ? new Int16Array(bytes.buffer, bytes.byteOffset, n) : new Uint16Array(bytes.buffer, bytes.byteOffset, n);
    for (let i = 0; i < n; i += 1) {
      const s = samples[i];
      if (s < min) min = s;
      if (s > max) max = s;
    }
    return { min, max };
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < n; i += 1) {
    const s = signed ? view.getInt16(2 * i, true) : view.getUint16(2 * i, true);
    if (s < min) min = s;
    if (s > max) max = s;
  }
  return { min, max };
}

const isStoredGrey = (sampleFormat) => sampleFormat === "uint16" || sampleFormat === "int16";

// One frame's values out of a frame index's FrameValues (arrays indexed by frame; NaN = absent).
export function frameValuesAt(values, k) {
  if (!values) return null;
  // A video may hold more frames than the header says, which is as many as there are values.
  const at = (v) => (v != null && typeof v === "object" && "length" in v ? v[Math.min(k, v.length - 1)] : v);
  return { slope: at(values.slope), intercept: at(values.intercept), windowCenter: at(values.windowCenter), windowWidth: at(values.windowWidth), invert: !!values.invert };
}

// How many samples of a frame are `max` when all of them are `min` or `max`, else undefined: at the first other one, which
// any picture of a scan has at once.
function countAtMax(bytes, signed, { min, max }) {
  const n = bytes.byteLength >> 1;
  if (min === max) return n;
  if (!LITTLE_ENDIAN || bytes.byteOffset % 2 !== 0) return undefined;
  const samples = signed ? new Int16Array(bytes.buffer, bytes.byteOffset, n) : new Uint16Array(bytes.buffer, bytes.byteOffset, n);
  let atMax = 0;
  for (let i = 0; i < n; i += 1) {
    if (samples[i] === max) atMax += 1;
    else if (samples[i] !== min) return undefined;
  }
  return atMax;
}

/**
 * `result` (a grey frame result) with storedMin/storedMax added from its samples, and storedAtMax (how many are storedMax)
 * where it has no other values than those two; colour results unchanged.
 */
export function withStoredRange(result) {
  if (!isStoredGrey(result.sampleFormat) || !result.dataBytes) return result;
  const isSigned = result.sampleFormat === "int16";
  const { min, max } = scanStoredRange(result.dataBytes, isSigned);
  result.storedMin = min;
  result.storedMax = max;
  const atMax = min <= max ? countAtMax(result.dataBytes, isSigned, { min, max }) : undefined;
  if (atMax !== undefined) result.storedAtMax = atMax;
  return result;
}

// Min/max of one frame's stored samples: the worker's storedMin/storedMax when the result carries them, else a scan.
function storedRange(result) {
  if (typeof result.storedMin === "number" && typeof result.storedMax === "number") return { min: result.storedMin, max: result.storedMax };
  return scanStoredRange(result.dataBytes, result.sampleFormat === "int16");
}

// The modality-value span of stored [min, max] under one slope/intercept, as the export sees it: each value is
// `stored * slope + intercept` rounded to f32 (decode_frame_grayscale_values' values `as f32`); f32 rounding is
// monotonic, so the span's ends are the rounded ends.
function modalitySpan({ min, max }, slope, intercept) {
  if (!(min <= max)) return { min: Infinity, max: -Infinity };
  const a = Math.fround(min * slope + intercept);
  const b = Math.fround(max * slope + intercept);
  return { min: Math.min(a, b), max: Math.max(a, b) };
}

// texture_export.rs window_from_stats: the linear window whose ends are min and max; a constant image is below its window
// (black); a range below 1 has no linear window, and keeps its middle and its width (defaultWindowFromRange).
function windowFromStats({ min, max }) {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return [0, 1];
  const middle = (min + max) / 2;
  const range = max - min;
  if (range <= 0) return [max + 1, 1];
  return range < 1 ? [middle, range] : [middle + 0.5, range + 1];
}

const isColour = (sampleFormat) => sampleFormat === "rgba8" || sampleFormat === "rgb8";

function baseMeta(contentKind, { sampleFormat, width, height, depth, bytes }) {
  return {
    contentKind,
    sampleFormat,
    compression: "none",
    lossless: true,
    width,
    height,
    depth,
    rescaleSlope: 1,
    rescaleIntercept: 0,
    rowSpacingMm: 1,
    colSpacingMm: 1,
    sliceSpacingMm: 0,
    origin: [0, 0, 0],
    rowDir: [1, 0, 0],
    colDir: [0, 1, 0],
    normalDir: [0, 0, 1],
    defaultWindowFromRange: false,
    invert: false,
    layerWindowCenters: [],
    layerWindowWidths: [],
    layerWindowFromRange: [],
    layerInvert: [],
    layerWarnings: [],
    nativeWidth: width,
    nativeHeight: height,
    nativeDepth: depth,
    downsampled: false,
    payloadBytesRaw: bytes,
    payloadBytesStored: bytes,
  };
}

// FrameDecoder.warning's values, the worst last.
const WARNINGS = ["end_marker_missing", "bit_depth_uncertain", "color_order_uncertain", "completeness_unknown", "image_data_missing"];

/**
 * What is wrong with the frames that `results` are of, which were decoded nevertheless: {warning: the worst, warnings: each
 * one's or null}, or null when nothing is wrong with any.
 */
export function warningsOf(results) {
  const warnings = results.map((r) => r.warning || null);
  const worst = warnings.reduce((a, b) => (WARNINGS.indexOf(b) > WARNINGS.indexOf(a) ? b : a), null);
  return worst && { warning: worst, warnings };
}

// Key order as the export's (defaultWindow* after normalDir), so a meta prints like the export's.
function withWindow(meta, window) {
  const out = {};
  for (const [key, value] of Object.entries(meta)) {
    if (key === "defaultWindowFromRange" && window) {
      out.defaultWindowCenter = window[0];
      out.defaultWindowWidth = window[1];
    }
    out[key] = value;
  }
  return out;
}

/**
 * TextureMeta (contentKind "image2d") for one raw frame result {width, height, sampleFormat, dataBytes}. Grey: the
 * frame's slope/intercept; window: `window` if asked, else the frame's VOI, else window_from_stats over the frame's
 * modality values (so the meta always carries one, as the export's does). defaultWindowFromRange: the frame has no
 * window, also with one that was asked for (a window below 1 drawn on it is exact, whether it came before the texture or
 * after). Colour: no window, no rescale.
 */
export function image2dMeta(result, { values, frameIndex = 0, window } = {}) {
  const meta = baseMeta("image2d", { sampleFormat: result.sampleFormat, width: result.width, height: result.height, depth: 1, bytes: result.dataBytes.byteLength });
  if (result.warning) meta.warning = result.warning;
  if (isColour(result.sampleFormat)) return meta;
  const v = frameValues(values, frameIndex);
  meta.rescaleSlope = v.slope;
  meta.rescaleIntercept = v.intercept;
  meta.invert = v.invert;
  const own = voiWindow(v);
  const asked = askedWindow(window);
  if (own) return withWindow(meta, asked || own);
  meta.defaultWindowFromRange = true;
  return withWindow(meta, asked || windowFromStats(modalitySpan(storedRange(result), v.slope, v.intercept)));
}

/**
 * `meta` (a grey image2d TextureMeta) with its default window replaced by `window` when both its numbers are finite;
 * else `meta` unchanged. Colour metas have no window.
 */
export function withAskedWindow(meta, window) {
  const asked = askedWindow(window);
  if (!asked || isColour(meta.sampleFormat)) return meta;
  if ("defaultWindowCenter" in meta) return { ...meta, defaultWindowCenter: asked[0], defaultWindowWidth: asked[1] };
  return withWindow(meta, asked);
}

// `values` for layer i: an array of per-layer values (layers of several instances), or one FrameValues for all.
const layerValues = (values, i) => (Array.isArray(values) ? values[i] : values);

/** {slope, intercept} every layer shares, or null when the layers' rescale differs (those go to stackPack). */
export function sharedRescale(values, frameIndices) {
  let shared = null;
  for (let i = 0; i < frameIndices.length; i += 1) {
    const v = frameValues(layerValues(values, i), frameIndices[i]);
    if (!shared) shared = { slope: v.slope, intercept: v.intercept };
    else if (shared.slope !== v.slope || shared.intercept !== v.intercept) return null;
  }
  return shared || { slope: 1, intercept: 0 };
}

/** The layers' samples in order, one buffer. */
export function assembleStack(results) {
  const total = results.reduce((n, r) => n + r.dataBytes.byteLength, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const r of results) {
    out.set(r.dataBytes, at);
    at += r.dataBytes.byteLength;
  }
  return out;
}

// How much assembleInTurns copies in one task (bytes): a whole volume is hundreds of MB, and one copy of it would hold the
// page for tens of milliseconds.
export const ASSEMBLE_TURN_BYTES = 16 * 1024 * 1024;

/**
 * assembleStack's buffer of `parts` (Uint8Arrays), copied ASSEMBLE_TURN_BYTES at a time with the page's turn between two
 * copies (a task each). Small ones are copied at once.
 */
export async function assembleInTurns(parts, { turnBytes = ASSEMBLE_TURN_BYTES } = {}) {
  const total = parts.reduce((n, part) => n + part.byteLength, 0);
  const out = new Uint8Array(total);
  let at = 0;
  let inTurn = 0;
  for (const part of parts) {
    for (let from = 0; from < part.byteLength;) {
      if (inTurn >= turnBytes) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        inTurn = 0;
      }
      const length = Math.min(part.byteLength - from, turnBytes - inTurn);
      out.set(from === 0 && length === part.byteLength ? part : part.subarray(from, from + length), at);
      at += length;
      from += length;
      inTurn += length;
    }
  }
  return out;
}

/**
 * TextureMeta (contentKind "framestack") for same-sized layers (assembleStack's buffer), as
 * pack_dicom_frame_stack_texture gives it: the stack's window is `window`, else the first layer's VOI, else the span
 * of every layer; each layer's own window is its VOI, else its own span, as image2dMeta gives it: the layers packed with
 * it are whatever was asked for (a slab, the whole stack), and the same frame must look the same from each. opts:
 *   values, frameIndices: each layer's FrameValues (one for all, or one per layer) and frame;
 *   rescales: each layer's own {slope, intercept} in place of its values' (a legacy layer's: its export's);
 *   packed: {sampleFormat, rescaleSlope, rescaleIntercept, lossless} of stackPack's samples, for layers whose rescale
 *     or sample format differs. Without it the layers must share one rescale and one sample format; throws otherwise.
 */
export function stackMeta(results, { values, frameIndices, window, rescales, packed } = {}) {
  const first = results[0];
  if (!first) throw new Error("stackMeta: no layers");
  for (const r of results) {
    if (r.width !== first.width || r.height !== first.height) throw new Error("stackMeta: layers differ in size");
    if (r.sampleFormat !== first.sampleFormat && !(packed && !isColour(r.sampleFormat) && !isColour(first.sampleFormat))) throw new Error("stackMeta: layers differ in sample format");
  }
  const indices = frameIndices || results.map((r) => r.frameIndex);
  const bytes = packed ? results.length * first.width * first.height * 2 : results.reduce((n, r) => n + r.dataBytes.byteLength, 0);
  const meta = baseMeta("framestack", { sampleFormat: packed ? packed.sampleFormat : first.sampleFormat, width: first.width, height: first.height, depth: results.length, bytes });
  const wrong = warningsOf(results);
  if (wrong) Object.assign(meta, { warning: wrong.warning, layerWarnings: wrong.warnings });
  if (isColour(first.sampleFormat)) return meta;
  const perLayer = indices.map((frameIndex, i) => {
    const v = frameValues(layerValues(values, i), frameIndex);
    if (rescales && rescales[i]) return { ...v, slope: rescales[i].slope, intercept: rescales[i].intercept };
    return v;
  });
  const shared = perLayer.every((v) => v.slope === perLayer[0].slope && v.intercept === perLayer[0].intercept) ? perLayer[0] : null;
  if (packed) {
    meta.rescaleSlope = packed.rescaleSlope;
    meta.rescaleIntercept = packed.rescaleIntercept;
    meta.lossless = packed.lossless;
  } else {
    if (!shared) throw new Error("stackMeta: the layers' rescale differs (pack them with stackPack)");
    meta.rescaleSlope = shared.slope;
    meta.rescaleIntercept = shared.intercept;
  }
  // Each layer's modality span, worked out only for the windows that need it (layers without their own VOI).
  const spans = new Array(results.length);
  const spanAt = (i) => spans[i] || (spans[i] = modalitySpan(storedRange(results[i]), perLayer[i].slope, perLayer[i].intercept));
  const own = perLayer.map(voiWindow);
  const layerWindows = own.map((w, i) => w || windowFromStats(spanAt(i)));
  meta.invert = perLayer[0].invert;
  meta.layerWindowCenters = layerWindows.map((w) => w[0]);
  meta.layerWindowWidths = layerWindows.map((w) => w[1]);
  meta.layerWindowFromRange = own.map((w, i) => !w || perLayer[i].windowFromRange);
  meta.layerInvert = perLayer.map((v) => v.invert);
  const wholeSpan = () => results.map((_, i) => spanAt(i)).reduce((a, b) => ({ min: Math.min(a.min, b.min), max: Math.max(a.max, b.max) }));
  const asked = askedWindow(window);
  const given = asked || own[0];
  meta.defaultWindowFromRange = !asked && meta.layerWindowFromRange[0];
  return withWindow(meta, given || windowFromStats(wholeSpan()));
}

/** `meta` with a VolumePlan's (dcmnorm-wasm planVolume) geometry: spacing, origin and directions. */
export function withPlanGeometry(meta, plan) {
  return {
    ...meta,
    rowSpacingMm: plan.rowSpacingMm,
    colSpacingMm: plan.colSpacingMm,
    sliceSpacingMm: plan.sliceSpacingMm,
    origin: plan.origin.slice(),
    rowDir: plan.rowDir.slice(),
    colDir: plan.colDir.slice(),
    normalDir: plan.normalDir.slice(),
  };
}

/**
 * TextureMeta (contentKind "volume") for a volume's stored layers that share one rescale and one sample format, in plan
 * order (the fast path: no deshear, no resample, no downsample), as pack_volume_texture gives it over their modality
 * values: the plan's geometry, the shared slope/intercept, window `window` else window_from_stats over every layer.
 */
export function volumeMeta(results, { plan, rescale, window } = {}) {
  const first = results[0];
  if (!first) throw new Error("volumeMeta: no layers");
  const bytes = results.reduce((n, r) => n + r.dataBytes.byteLength, 0);
  const meta = withPlanGeometry(baseMeta("volume", { sampleFormat: first.sampleFormat, width: first.width, height: first.height, depth: results.length, bytes }), plan);
  meta.rescaleSlope = rescale.slope;
  meta.rescaleIntercept = rescale.intercept;
  const asked = askedWindow(window);
  if (asked) return withWindow(meta, asked);
  const span = results.reduce((acc, r) => {
    const s = modalitySpan(storedRange(r), rescale.slope, rescale.intercept);
    return { min: Math.min(acc.min, s.min), max: Math.max(acc.max, s.max) };
  }, { min: Infinity, max: -Infinity });
  meta.defaultWindowFromRange = true;
  return withWindow(meta, windowFromStats(span));
}

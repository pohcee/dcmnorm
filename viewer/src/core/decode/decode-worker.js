// The local viewer's decode worker (docs/viewer.md; spec section 5.2): a module worker with its own
// dcmnorm-wasm, started by wasm-source.js through decode-pool.js. It runs dcmnorm over local files and nothing else: which
// instance, which tier, which window and every size check are decided on the page (wasm-source.js, with viewer-core's rules),
// so this file holds no rendering rule. A frame's pixels come from FrameDecoder or the browser's JPEG decoder (raw stored
// values / RGBA8, frame-texture.js builds their TextureMeta), else from dcmnorm's texture export over that one frame.
//
// Protocol (decode-pool.js): {op: "loading"}, where the init takes time: until it comes the worker says that it is there
// (no answer). {op: "init", wasmModuleUrl?, wasmModule? (compiled; else the worker loads it) | error
// ({message, isSilent?}: why the page has none)} once (no answer; a failure fails every job, the pool's "hello" first),
// and {id, op, ...} -> {id, ok, result | error: {code, message, needBytes?, needRange?}}. Between them {alive: true | "reading",
// bytes?}: the worker is there (with so many bytes of the wasm file, which it loads itself), and before a read that may
// block it, that it's at one. A file is {id, readable, size, frames}, `readable` a WorkerReadable (spec section 5.1,
// src/core/providers/worker-readable.js). A job that needs bytes of a file that is still arriving fails with
// DV_DATA_PENDING and needBytes, one whose storage fails with DV_STORAGE_FAILED. In the header op that is the item's
// result, not the job's: {id, path, kind: "pending", needBytes} or {id, path, kind: "unreadable", reason: "storage"}.
//   header        {items: [{id, path, readable, size, lastModified, cachedIndex?, dicom? (the host's header, DICOM JSON,
//                 merged into the file's), resume? (of a file that is still arriving: the last result's)}
//                 | {id, path, dicom, known?, transferSyntax?, size?} (no file: the host's header alone, or merged into `known`,
//                 the metadata that the file gave before)], window?, useOffsetTables? (true), ignoreCache?,
//                 wholeReadMaxBytes? (maxInMemoryBytes: its alias; wholeReadMaxBytes wins)}
//                                                                      -> file-index.js readFileHeader results (with frameIndex)
//   version       {}                                                   -> {wasmVersion} (the frame-index cache's key)
//   frame         {file, frameIndex, span: [offset, length] | null, pixel | null, values, window?, output, icc,
//                 targetMaxDim?, pixelDataOffset, wholeReadMaxBytes?, color? (no-span hint)}
//                                                                      -> FrameResult (see frameOp below)
//   volumePlan    {files: [{id, readable, pixelDataOffset: number | null, frames?: [indices]}], wholeReadMaxBytes?}
//                                                                      -> VolumePlan (dcmnorm-wasm planVolume), wholeRead?,
//                                                                         wholeReads? (each file's header bytes only;
//                                                                         pixelDataOffset null: that file read whole,
//                                                                         bounded by wholeReadMaxBytes)
//                                                                         with `finished` (volume-size.js)
//   wsiLayout     {files: [{id, readable, pixelDataOffset: number | null}], wholeReadMaxBytes?}
//                                                                      -> WsiSlideLayoutJs (dcmnorm-wasm describeWsiLayout over the same
//                                                                         header bytes as volumePlan), wholeRead?, wholeReads?
//   stackPack     {samples (transferred), layers: StoredLayers, contentKind? ("framestack"), window?}
//                                                                      -> {texture, dataBytes}  (mixed-rescale layers)
//   volumeFinish  {samples (transferred), plan, layers, targetMaxDim?, window?} -> {texture, dataBytes}
//                 (deshear and/or downsample: dcmnorm-wasm finishVolume)
//   render        {file, frameIndex, span: [offset, length] | null, pixel | null, pixelDataOffset, options,
//                 wholeReadMaxBytes?}                                  -> {mimeType, width, height, dataBytes, wholeRead?}
//                 (with a span: the frame as its own 1-frame object, frame 0 of it; without: the file read whole,
//                 bounded by wholeReadMaxBytes)
//   slideFrame    {file, slide: {key, name, tile: {level, column, row, opticalPath} | {extra}, columns, rows,
//                 samplesPerPixel, photometricInterpretation}, frameIndex, output, icc, targetMaxDim?}
//                                                                      -> FrameResult: one tile (or label, overview,
//                                                                         thumbnail) of a vendor slide file, read from the
//                                                                         file (slideOpen's handle, kept per `key`) and
//                                                                         decoded as `frame` decodes a frame of that
//                                                                         transfer syntax (slide-file.js slideFrameObject)
//   slideRender   {file, slide, options}                               -> render's result, of that one tile or extra
//   capabilities, videoIndex, videoFrames, videoRender                   -> see video-ops.js
//   segmentation, segmentationFrames                                     -> see segmentation-ops.js
//   parametricMap, parametricMapFrames                                   -> see parametric-map-ops.js
//   palette                                                              -> see palette-ops.js
//   shape                                                                -> see shape-ops.js
//   overlays                                                             -> see overlay-ops.js
// Every op's result may carry wholeRead: true (a file was read whole; volumePlan also says how many, wholeReads); the
// page sums them into stats.wholeReads.
//   dispose       {}  (no answer) frees what the handler holds in wasm memory (its FrameDecoders). Nothing sends it today:
//                 the pool's terminate() drops the module worker's whole wasm heap, and the in-process worker disposes its
//                 handler on terminate(). It is kept for a host that ends a worker's work without terminating it.
//
// createDecodeHandler is also what the Node tests run in-process (createInProcessWorker), over the same code.

import { readFileHeader, wholeReadLimit, withHostHeader } from "../index/file-index.js";
import { flatFromDicomJson, mergeHeader } from "../index/dicom-json.js";
import { headerResult } from "../index/header-result.js";
import {
  onReading, toSyncSource, readAll, openReadable, closeReadable, openFiles, readFailure,
} from "../providers/worker-readable.js";
import { BROWSER_JPEG_TS, chooseRoute, codestreamOf } from "./frame-route.js";
import { browserJpegAvailable, decodeJpegRgba } from "./browser-jpeg.js";
import { frameValuesAt, image2dMeta, withStoredRange } from "./frame-texture.js";
import { readAtOf, slideFrameObject } from "../index/slide-file.js";
import { createSegmentationOps } from "./segmentation-ops.js";
import { createParametricMapOps } from "./parametric-map-ops.js";
import { createPaletteOps } from "./palette-ops.js";
import { createOverlayOps } from "./overlay-ops.js";
import { createShapeOps } from "./shape-ops.js";
import { createVideoOps } from "./video-ops.js";
import { withFinishedSize } from "./volume-size.js";
import { DCMNORM_WASM_MODULE, REGISTRATION_WORKER, glueUrl, wasmFile } from "./wasm-module.js";

export { DCMNORM_WASM_MODULE };

// dcmnorm's RGB decode refusing a frame that isn't colour: it is then decoded as grayscale.
export const GRAYSCALE_IN_COLOR_PATH_RE = /unsupported SamplesPerPixel value for rendering: 1\b/;
// dcmnorm's volume errors that are for good, trying again won't help: VOLUME_UNSUPPORTED.
export const PERMANENT_VOLUME_ERROR_RE = /^(no files given to build a volume|not enough slices to build a volume|missing or unparseable .* MPR requires full slice geometry|inconsistent slice geometry|slices in this series do not all share the same Rows\/Columns|unsupported PhotometricInterpretation for volume building)/i;

// FrameDecoders kept per worker, keyed by their pixel facts; the oldest is freed past this many.
export const FRAME_DECODER_CACHE_MAX = 32;

// Files of finished items that a job keeps open for its next ones (instances that share a file).
const IDLE_FILES = 4;

// Vendor slide files a worker keeps open (slideOpen's handles: their directories), the oldest freed past this many.
export const SLIDE_HANDLE_CACHE_MAX = 4;

const now = () => (typeof performance !== "undefined" && performance.now ? performance.now() : Date.now());
const isUnsupported = (error) => /^unsupported:/.test(String((error && error.code) || ""));

function coded(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/** The texture export's result as a source answers a texture action with it: {texture (TextureMeta), dataBytes}. */
export function toTextureResponse(exported) {
  const { payload, data, ...texture } = exported;
  return { texture, dataBytes: payload || data };
}

/**
 * The worker's logic. env: {wasm (loaded dcmnorm-wasm), syncSource(readable) -> {size, read}, readWhole(readable) ->
 * Uint8Array}.
 * Returns {handle(op, msg, using?) -> Promise<{result, transfer?}>, cachedBytes}. The readables of msg.file and msg.stream are
 * open; `using(readable, ranges | null, fn)` opens one of msg.items or msg.files for fn(opened) (runJob's).
 */
export function createDecodeHandler(env) {
  const { wasm } = env;
  // env.decodeJpeg(codestream, {width, height}) -> {rgba, route}: the browser's JPEG decoder (browser-jpeg.js) where
  // this scope has one; null sends every frame to wasm.
  const decodeJpeg = "decodeJpeg" in env ? env.decodeJpeg : browserJpegAvailable() ? decodeJpegRgba : null;
  const decoders = new Map(); // JSON.stringify(pixel) -> FrameDecoder, oldest first

  const freeDecoder = (decoder) => {
    try {
      decoder.free();
    } catch {
      // already freed
    }
  };

  // Throws FrameDecoder's own errors (unsupported:<reason>, codec).
  function decoderFor(pixel) {
    const key = JSON.stringify(pixel);
    const hit = decoders.get(key);
    if (hit) {
      decoders.delete(key);
      decoders.set(key, hit);
      return hit;
    }
    const decoder = new wasm.FrameDecoder(pixel);
    decoders.set(key, decoder);
    while (decoders.size > FRAME_DECODER_CACHE_MAX) {
      const [oldest, old] = decoders.entries().next().value;
      decoders.delete(oldest);
      freeDecoder(old);
    }
    return decoder;
  }

  // The texture export of one frame of `source` (a frame's own 1-frame object, or a file's counted source).
  function exportFrame({ source, frameIndex, color, targetMaxDim, window, compression }) {
    const gray = () => wasm.exportFrameTexture(source, { frameIndex, ...(targetMaxDim != null ? { targetMaxDim } : {}), compression, ...window });
    if (!color) return gray();
    try {
      return wasm.exportFrameTextureRgb(source, { frameIndex, ...(targetMaxDim != null ? { targetMaxDim } : {}), compression });
    } catch (error) {
      // Header says colour, the pixels decode as one grayscale sample: shown as the grayscale image it is.
      if (!GRAYSCALE_IN_COLOR_PATH_RE.test(String((error && error.message) || ""))) throw error;
      return gray();
    }
  }

  const transferOf = (bytes) => (bytes && bytes.buffer && bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength ? [bytes.buffer] : []);
  const textureResult = (exported) => {
    const result = toTextureResponse(exported);
    return { result, transfer: transferOf(result.dataBytes) };
  };
  // A volume error dcmnorm throws for good: VOLUME_UNSUPPORTED.
  const volumeError = (error) => {
    if (error && typeof error === "object" && !error.code && PERMANENT_VOLUME_ERROR_RE.test(String(error.message || ""))) error.code = "VOLUME_UNSUPPORTED";
    return error;
  };
  const windowOpts = (window) => (window && Number.isFinite(window.windowCenter) && Number.isFinite(window.windowWidth) ? { windowCenter: window.windowCenter, windowWidth: window.windowWidth } : {});

  // dcmnorm's "bad frame span" (code bad_span, from decodeInto or singleFrameObject): the page re-indexes once.
  const spanInvalid = (error) => (error && error.code === "bad_span" ? coded("FRAME_SPAN_INVALID", error.message) : error);

  // The legacy route: the texture export over the frame as its own 1-frame object (only its header and span read).
  // -> {exported, readMs}: readMs is the header read's time.
  function legacyExport(msg, source, span) {
    const { pixel } = msg;
    const readAt = now();
    const header = source.read(0, msg.pixelDataOffset);
    const readMs = now() - readAt;
    let one;
    try {
      one = wasm.singleFrameObject(header, msg.frameIndex || 0, span, pixel);
    } catch (error) {
      throw spanInvalid(error);
    }
    const color = pixel.samplesPerPixel === 3 || /^PALETTE/i.test(pixel.photometricInterpretation || "");
    return { exported: exportFrame({ source: one, frameIndex: 0, color, targetMaxDim: msg.targetMaxDim, window: msg.window || {}, compression: "none" }), readMs };
  }

  // A file without a frame index: the texture export over its source, as before. Such a file is one a whole read is
  // left for (no File Meta, deflated, frames indexFrames can't locate), so it is bounded by wholeReadMaxBytes.
  function noSpanExport(msg) {
    const limit = wholeReadLimit(msg);
    const inner = env.syncSource(msg.file.readable);
    if (inner.size > limit) throw coded("LOCAL_FILE_TOO_LARGE", `a ${inner.size}-byte file is too large to open here (limit ${limit} bytes)`);
    const ranges = [];
    let readMs = 0; // the export's reads, timed here: they happen inside it
    const source = {
      size: inner.size,
      read(offset, length) {
        const at = now();
        const out = inner.read(offset, length);
        readMs += now() - at;
        ranges.push([offset, offset + out.length]);
        return out;
      },
    };
    const opts = { source, frameIndex: msg.frameIndex || 0, targetMaxDim: msg.targetMaxDim, window: msg.window || {}, compression: "none" };
    // No facts to say colour or grey (the protocol sends none): colour first, since the grey export would take a PALETTE
    // COLOR image's indices for grey values; exportFrame falls back to grey when the colour export refuses one sample.
    // A `color` hint, when given, decides it.
    const exported = exportFrame({ ...opts, color: msg.color == null ? true : !!msg.color });
    // Whether the reads covered the whole file.
    ranges.sort((a, b) => a[0] - b[0]);
    let covered = 0;
    let end = 0;
    for (const [from, to] of ranges) {
      if (to <= end) continue;
      covered += to - Math.max(from, end);
      end = to;
    }
    return { exported, readMs, wholeRead: inner.size > 0 && covered >= inner.size };
  }

  // FrameResult: {frameIndex, route, width, height, sampleFormat, dataBytes (transferred), storedMin?, storedMax? (grey:
  // the min/max of the stored samples, so the page's stack/volume metas never rescan them), storedAtMax? (two-values.js), readMs, decodeMs,
  // texture? (output "texture", and always on the legacy route), warning? (FrameDecoder's: what is wrong with a frame that
  // was decoded nevertheless), wholeRead?: true}. readMs is the time in the file's reads
  // (on the no-span path, the reads the export makes, timed one by one); decodeMs is the rest (with the min/max scan).
  async function frameOp(msg) {
    const frameIndex = msg.frameIndex || 0;
    const wantTexture = msg.output !== "pixels";
    const startedAt = now();
    const legacyResult = (exported, readMs, decodeStartedAt, extra = {}) => {
      const { texture, dataBytes } = toTextureResponse(exported);
      const result = withStoredRange({ frameIndex, route: "legacy", width: texture.width, height: texture.height, sampleFormat: texture.sampleFormat, dataBytes, readMs });
      Object.assign(result, { decodeMs: now() - decodeStartedAt, texture, ...(texture.warning ? { warning: texture.warning } : {}), ...extra });
      return { result, transfer: transferOf(dataBytes) };
    };

    if (!msg.span || !msg.pixel) {
      const { exported, readMs, wholeRead } = noSpanExport(msg);
      // The reads happen inside the export: its decode time is the rest.
      return legacyResult(exported, readMs, startedAt + readMs, wholeRead ? { wholeRead: true } : {});
    }

    const { pixel } = msg;
    const source = env.syncSource(msg.file.readable);
    const [offset, length] = msg.span;
    const span = source.read(offset, length);
    if (span.length !== length) throw coded("FRAME_SPAN_INVALID", `bad frame span: ${span.length} of ${length} bytes at ${offset} (the file is shorter)`);
    const readMs = now() - startedAt;
    const decodeStartedAt = now();

    const codestream = pixel.encapsulated && BROWSER_JPEG_TS.has(pixel.transferSyntaxUid) ? codestreamOf(span, true) : null;
    let route = chooseRoute(pixel, { icc: msg.icc || "apply", targetMaxDim: msg.targetMaxDim, codestream, support: wasm.frameDecoderSupport(pixel) });
    if (route === "browser-jpeg" && !decodeJpeg) route = "wasm";

    const width = pixel.columns;
    const height = pixel.rows;
    let raw = null; // {route, sampleFormat, dataBytes}

    if (route === "browser-jpeg") {
      try {
        const decoded = await decodeJpeg(codestream, { width, height });
        const rgba = decoded && decoded.rgba;
        if (!(rgba instanceof Uint8Array) || rgba.length !== width * height * 4) throw new Error("browser JPEG decode: wrong size");
        if (pixel.samplesPerPixel === 1) {
          const out = new Uint8Array(width * height * 2);
          for (let i = 0, p = 0; p < out.length; i += 4, p += 2) out[p] = rgba[i];
          raw = { route: decoded.route, sampleFormat: "uint16", dataBytes: out };
        } else {
          const whole = rgba.byteOffset === 0 && rgba.byteLength === rgba.buffer.byteLength;
          raw = { route: decoded.route, sampleFormat: "rgba8", dataBytes: whole ? rgba : rgba.slice() };
        }
      } catch {
        route = "wasm"; // the browser could not: FrameDecoder decodes it
      }
    }

    if (route === "wasm") {
      let decoder = null;
      try {
        decoder = decoderFor(pixel);
      } catch (error) {
        if (!isUnsupported(error)) throw error;
        route = "legacy";
      }
      if (decoder) {
        const out = new Uint8Array(decoder.frameBytes);
        try {
          decoder.decodeInto(span, out);
          raw = { route: "wasm", sampleFormat: decoder.sampleFormat, dataBytes: out, warning: decoder.warning };
        } catch (error) {
          // `out` is undefined after a throw: never read. A J2K codestream the facts don't describe: legacy.
          if (error && error.code === "unsupported:codestream_mismatch") route = "legacy";
          else throw spanInvalid(error);
        }
      }
    }

    if (route === "legacy") {
      // The header read happens inside the route: readMs gains it, decodeMs is the rest.
      const legacy = legacyExport(msg, source, span);
      return legacyResult(legacy.exported, readMs + legacy.readMs, decodeStartedAt + legacy.readMs);
    }

    const result = withStoredRange({ frameIndex, route: raw.route, width, height, sampleFormat: raw.sampleFormat, dataBytes: raw.dataBytes, readMs });
    result.decodeMs = now() - decodeStartedAt;
    if (raw.warning) result.warning = raw.warning;
    if (wantTexture) result.texture = image2dMeta(result, { values: msg.values, frameIndex, window: msg.window });
    return { result, transfer: [raw.dataBytes.buffer] };
  }

  // The header bytes of msg.files (volumePlan, wsiLayout): the bytes before Pixel Data of a file with a frame index; a file
  // with none (pixelDataOffset null) is read whole, bounded by wholeReadMaxBytes.
  async function headersOf(msg, using) {
    const limit = wholeReadLimit(msg);
    let wholeReads = 0;
    const headerOf = (offset) => (readable) => {
      const source = env.syncSource(readable);
      if (offset) {
        const header = source.read(0, offset);
        if (header.length !== offset) throw coded("FRAME_SPAN_INVALID", `bad header: ${header.length} of ${offset} bytes (the file is shorter)`);
        return header;
      }
      if (source.size > limit) throw coded("LOCAL_FILE_TOO_LARGE", `a ${source.size}-byte file is too large to open here (limit ${limit} bytes)`);
      wholeReads += 1;
      return env.readWhole(readable);
    };
    const headers = [];
    for (const file of msg.files || []) {
      const offset = Number.isFinite(file.pixelDataOffset) && file.pixelDataOffset > 0 ? file.pixelDataOffset : null;
      headers.push(await using(file.readable, offset && [[0, offset]], headerOf(offset)));
    }
    return { headers, wholeReads };
  }

  const video = createVideoOps({ wasm, syncSource: env.syncSource, exportFrame });
  const segmentations = createSegmentationOps({ wasm, syncSource: env.syncSource });
  const parametricMaps = createParametricMapOps({ wasm, syncSource: env.syncSource });

  // Vendor slide files open in this worker: key -> {handle, holder}, oldest first. The handle reads through `holder.source`,
  // the job's own source of the file (a job's access handles close when it ends): set before each read.
  const slides = new Map();
  const freeSlide = (open) => {
    try {
      open.handle.free();
    } catch {
      // already freed
    }
  };
  function slideHandle(msg) {
    const { key, name } = msg.slide;
    const source = env.syncSource(msg.file.readable);
    let open = slides.get(key);
    if (open) slides.delete(key);
    else {
      const holder = { source };
      open = { handle: wasm.slideOpen(readAtOf(() => holder.source), source.size, name), holder };
    }
    slides.set(key, open);
    while (slides.size > SLIDE_HANDLE_CACHE_MAX) {
      const [oldest, old] = slides.entries().next().value;
      slides.delete(oldest);
      freeSlide(old);
    }
    open.holder.source = source;
    return open.handle;
  }
  // The tile or extra as one frame: {data, transferSyntax, columns, rows, samplesPerPixel, photometricInterpretation}.
  function slideImage(msg) {
    const handle = slideHandle(msg);
    const { tile } = msg.slide;
    if (tile.extra != null) return handle.readExtra(tile.extra);
    const { data, transferSyntax } = handle.readTile(tile.level, tile.column, tile.row, tile.opticalPath || 0);
    const { columns, rows, samplesPerPixel, photometricInterpretation } = msg.slide;
    return { data, transferSyntax, columns, rows, samplesPerPixel, photometricInterpretation };
  }
  // The tile as a one-frame object, and the frame op's facts of it.
  function slideObject(msg) {
    const bytes = slideFrameObject(wasm, slideImage(msg));
    const index = wasm.indexFrames({ size: bytes.length, read: (offset, length) => bytes.subarray(offset, offset + length) }, { useOffsetTables: true });
    if (!index || !index.pixel || !index.spans || index.spans.length < 2) throw coded("LOCAL_SLIDE_TILE_UNREADABLE", "the slide's tile could not be read as a frame");
    return { bytes, index };
  }

  const ops = {
    ...video.ops,
    ...segmentations.ops,
    ...parametricMaps.ops,
    ...createPaletteOps({ wasm, syncSource: env.syncSource }).ops,
    ...createShapeOps({ wasm }),
    ...createOverlayOps({ wasm, syncSource: env.syncSource, readWhole: env.readWhole }),
    frame: frameOp,
    async header(msg, using) {
      const opts = { wholeReadMaxBytes: wholeReadLimit(msg), window: msg.window, useOffsetTables: msg.useOffsetTables !== false };
      // ignoreCache: the page sent no cachedIndex (and replaces its cache entry with this scan).
      const result = [];
      for (const item of msg.items || []) {
        const { id, path, dicom, known, ...file } = item;
        if (dicom && !item.readable) {
          const { flat, omittedKeys } = flatFromDicomJson(wasm, dicom);
          result.push(headerResult(item, mergeHeader(wasm, flat, known || null, omittedKeys), item.transferSyntax));
          continue;
        }
        const read = (readable) => {
          const header = readFileHeader({ ...file, id, path, readable, ...(msg.ignoreCache ? { cachedIndex: undefined } : {}) }, env, opts);
          return dicom ? withHostHeader(header, dicom, wasm) : header;
        };
        try {
          result.push(await using(item.readable, null, read));
        } catch (error) {
          const failure = readFailure(error);
          if (!failure) throw error;
          result.push(failure.code === "DV_DATA_PENDING" ? { id, path, kind: "pending", needBytes: failure.needBytes, ...(failure.needRange ? { needRange: failure.needRange } : {}) } : { id, path, kind: "unreadable", reason: "storage" });
        }
      }
      return { result };
    },
    version() {
      return { result: { wasmVersion: wasm.version() } };
    },
    // A volume's slice order and geometry from each file's compact header (the bytes before Pixel Data); a file with no
    // frame index (pixelDataOffset null) is read whole for it, bounded by wholeReadMaxBytes.
    async volumePlan(msg, using) {
      const { headers, wholeReads } = await headersOf(msg, using);
      let plan;
      try {
        plan = withFinishedSize(wasm, wasm.planVolume(headers, msg.files.some((file) => file.frames) ? msg.files.map((file) => file.frames || null) : undefined));
      } catch (error) {
        throw volumeError(error);
      }
      return { result: wholeReads ? { ...plan, wholeRead: true, wholeReads } : plan };
    },
    // A slide's levels, tile layouts, LABEL/OVERVIEW images and optical paths from each file's compact header (the same
    // `files` as volumePlan; wasm.describeWsiLayout). The layout's inputIndex is the file's place in `files`.
    // `seriesInstanceUid`: the series they are all of, whatever a file that a correction hasn't reached says.
    async wsiLayout(msg, using) {
      const { headers, wholeReads } = await headersOf(msg, using);
      let layout;
      try {
        layout = wasm.describeWsiLayout(headers, msg.seriesInstanceUid);
      } catch (error) {
        // dcmnorm refuses a series it can't describe (several series, no instances): permanent for these files. A
        // thrown value that isn't an object can't carry a code: it becomes an Error with its text.
        if (!error || typeof error !== "object") throw coded("WSI_LAYOUT_INVALID", String(error));
        if (!error.code) error.code = "WSI_LAYOUT_INVALID";
        throw error;
      }
      return { result: wholeReads ? { ...layout, wholeRead: true, wholeReads } : layout };
    },
    // Stored layers with their own rescale, as one texture (packStoredLayers: the export's quantization).
    stackPack(msg) {
      try {
        return textureResult(wasm.packStoredLayers(msg.samples, msg.layers, { contentKind: msg.contentKind || "framestack", ...windowOpts(msg.window) }));
      } catch (error) {
        throw volumeError(error);
      }
    },
    // A volume that needs a deshear and/or a downsample, from its stored layers in plan order (finishVolume).
    volumeFinish(msg) {
      try {
        return textureResult(wasm.finishVolume(msg.samples, msg.plan, msg.layers, { ...(msg.targetMaxDim != null ? { targetMaxDim: msg.targetMaxDim } : {}), ...windowOpts(msg.window) }));
      } catch (error) {
        throw volumeError(error);
      }
    },
    // One tile of a vendor slide file, decoded as a frame of its transfer syntax: the frame op over the tile as its own
    // one-frame object. The result is the tile's frame (msg.frameIndex), whatever frame it is of that object.
    async slideFrame(msg) {
      const { bytes, index } = slideObject(msg);
      const frameMsg = {
        ...msg,
        file: { id: msg.file.id, readable: { kind: "bytes", bytes }, size: bytes.length },
        frameIndex: 0,
        span: [index.spans[0], index.spans[1]],
        pixel: index.pixel,
        values: frameValuesAt(index.values, 0),
        pixelDataOffset: index.pixelDataOffset,
      };
      const out = await frameOp(frameMsg);
      out.result.frameIndex = msg.frameIndex || 0;
      return out;
    },
    // The classic tier's render of one tile or extra of a vendor slide file (the LABEL / OVERVIEW pop-over, a thumbnail).
    slideRender(msg) {
      const { bytes } = slideObject(msg);
      const rendered = wasm.renderFrame(bytes, { ...msg.options, frameIndex: 0 });
      return { result: { mimeType: rendered.mimeType, width: rendered.width, height: rendered.height, dataBytes: rendered.data }, transfer: transferOf(rendered.data) };
    },
    // The classic tier's render of one frame: with a span, that frame as its own 1-frame object (only the header and the
    // span read); without one (no frame index), the file read whole, bounded by wholeReadMaxBytes.
    render(msg) {
      const frameIndex = msg.frameIndex || 0;
      const source = env.syncSource(msg.file.readable);
      let bytes;
      let wholeRead = false;
      if (msg.span && msg.pixel) {
        const [offset, length] = msg.span;
        const span = source.read(offset, length);
        if (span.length !== length) throw coded("FRAME_SPAN_INVALID", `bad frame span: ${span.length} of ${length} bytes at ${offset} (the file is shorter)`);
        try {
          bytes = wasm.singleFrameObject(source.read(0, msg.pixelDataOffset), frameIndex, span, msg.pixel);
        } catch (error) {
          throw spanInvalid(error);
        }
      } else {
        const limit = wholeReadLimit(msg);
        if (source.size > limit) throw coded("LOCAL_FILE_TOO_LARGE", `a ${source.size}-byte file is too large to open here (limit ${limit} bytes)`);
        bytes = env.readWhole(msg.file.readable);
        wholeRead = true;
      }
      const rendered = wasm.renderFrame(bytes, { ...msg.options, frameIndex: msg.span && msg.pixel ? 0 : frameIndex });
      const result = { mimeType: rendered.mimeType, width: rendered.width, height: rendered.height, dataBytes: rendered.data };
      if (rendered.warning) result.warning = rendered.warning;
      if (wholeRead) result.wholeRead = true;
      return { result, transfer: transferOf(rendered.data) };
    },
  };

  return {
    get frameDecoders() {
      return decoders.size;
    },
    // Frees the FrameDecoders this handler holds (wasm memory) before its worker goes; the handler is not used after.
    dispose() {
      for (const decoder of decoders.values()) freeDecoder(decoder);
      decoders.clear();
      for (const open of slides.values()) freeSlide(open);
      slides.clear();
      video.dispose();
      segmentations.dispose();
      parametricMaps.dispose();
    },
    async handle(op, msg, using = (readable, ranges, fn) => fn(readable)) {
      if (op === "hello") return { result: {} }; // of a message loop that doesn't answer it
      const fn = ops[op];
      if (!fn) throw coded("LOCAL_UNSUPPORTED_ACTION", `decode worker: unknown op ${op}`);
      return fn(msg, using);
    },
  };
}

// What a job reads of msg.file, where its message says so: a frame's or a video segment's spans, and the header. null: any of it.
function fileRanges(msg) {
  const header = [0, msg.pixelDataOffset || 0];
  if (msg.segment) {
    const { spans } = msg.segment;
    return [header, ...(msg.stream ? [] : Array.from({ length: spans.length / 2 }, (_, i) => [spans[2 * i], spans[2 * i + 1]]))];
  }
  return msg.span && msg.pixel ? [header, msg.span] : null;
}

/**
 * One job of a worker: handler.handle(msg.op, msg) with the access handles that its readables need. The file and stream of
 * the job are open all through it, its items and files one at a time. Every handle is closed when it ends.
 */
export async function runJob(handler, msg) {
  const shared = openFiles(IDLE_FILES);
  const using = async (readable, ranges, fn) => {
    const opened = await openReadable(readable, { ranges, shared });
    try {
      return await fn(opened);
    } finally {
      closeReadable(opened);
    }
  };
  const open = async (file, ranges) => (file && file.readable ? { ...file, readable: await openReadable(file.readable, { ranges, shared }) } : file);
  try {
    const job = { ...msg };
    if (msg.file) job.file = await open(msg.file, fileRanges(msg));
    if (msg.stream) job.stream = await open(msg.stream, null);
    return await handler.handle(msg.op, job, using);
  } finally {
    shared.close();
  }
}

// An error as the protocol sends it.
function wireError(error) {
  const failure = readFailure(error);
  if (failure) return { code: failure.code, message: failure.message, ...(failure.needBytes !== undefined ? { needBytes: failure.needBytes } : {}), ...(failure.needRange ? { needRange: failure.needRange } : {}) };
  const silent = error && error.isSilent ? { isSilent: true } : {};
  const file = error && error.fileId !== undefined ? { fileId: error.fileId } : {};
  return { code: (error && error.code) || null, message: String((error && error.message) || error), ...silent, ...file };
}

/** A worker in this thread over a handler (the tests; same protocol as the module worker). */
export function createInProcessWorker(handler) {
  const listeners = { message: [], error: [] };
  let closed = false;
  return {
    postMessage(msg) {
      setTimeout(async () => {
        if (closed) return;
        let data;
        try {
          const out = msg.op === "hello" ? {} : await runJob(handler, msg);
          data = { id: msg.id, ok: true, result: out.result };
        } catch (error) {
          data = { id: msg.id, ok: false, error: wireError(error) };
        }
        if (!closed) listeners.message.forEach((fn) => fn({ data }));
      }, 0);
    },
    addEventListener(type, fn) {
      if (listeners[type]) listeners[type].push(fn);
    },
    terminate() {
      if (closed) return;
      closed = true;
      if (typeof handler.dispose === "function") handler.dispose();
    },
  };
}

// ---- the module worker ----------------------------------------------------------------------------------------------

/** Whether this is a module worker of the viewer's own, by the name it was started with ("" for a decode worker). */
export function isModuleWorker(name) {
  const inWorker = typeof WorkerGlobalScope !== "undefined" && typeof self !== "undefined" && self instanceof WorkerGlobalScope; // eslint-disable-line no-undef
  // The patient disc's classic blob worker (disc-worker.js) bundles this file for createDecodeHandler and runs its own
  // message loop: its bundle sets self.DV_DISC_WORKER first, so no module worker's loop is started there.
  return inWorker && !self.DV_DISC_WORKER && (self.name === REGISTRATION_WORKER ? REGISTRATION_WORKER : "") === name;
}

// How often a worker that waits for its first message says that it is there.
const ALIVE_MS = 5000;

/**
 * The message loop of a module worker over createHandler(env) (createDecodeHandler's env, with this worker's
 * dcmnorm-wasm): the protocol at the top of this file.
 */
export function serveWorker(createHandler) {
  const post = (data, transfer) => self.postMessage(data, transfer || []);
  const isAlive = () => post({ alive: true });
  let take;
  const init = new Promise((resolve) => {
    take = resolve;
  });
  // Since the page has said that it is loading dcmnorm-wasm, for which it has a limit. Without that word, or an init,
  // this worker is silent.
  let waiting = null;
  const ready = init.then(async (msg) => {
    clearInterval(waiting);
    if (msg.error) throw Object.assign(new Error(msg.error.message), msg.error);
    const url = glueUrl(msg.wasmModuleUrl);
    const [wasm, module] = await Promise.all([
      import(new URL(msg.wasmModuleUrl || DCMNORM_WASM_MODULE, import.meta.url).href),
      msg.wasmModule || wasmFile(url, { onProgress: (bytes) => post({ alive: true, bytes }) }),
    ]);
    wasm.initSync({ module });
    return createHandler({ wasm, syncSource: toSyncSource, readWhole: readAll });
  }).catch((error) => {
    // Every job of this worker fails with this: it is the worker that is no good, not a file.
    const why = (error && error.message) || error;
    const failure = coded("LOCAL_WORKER_FAILED", `the decode worker could not start: ${why}`);
    throw Object.assign(failure, { isSilent: Boolean(error && error.isSilent) });
  });
  ready.catch(() => {}); // the first job says it
  onReading((isReading) => post({ alive: isReading ? "reading" : true }));
  self.addEventListener("messageerror", () => {
    throw new Error("a message to the decode worker could not be read"); // the page hears it as the worker's error
  });
  self.addEventListener("message", async (event) => {
    const msg = event.data || {};
    if (msg.op === "loading") {
      waiting = waiting || setInterval(isAlive, ALIVE_MS);
      return undefined;
    }
    if (msg.op === "init") return take(msg);
    if (msg.op === "dispose") return ready.then((handler) => handler.dispose(), () => {});
    try {
      const handler = await ready;
      if (msg.op === "hello") return post({ id: msg.id, ok: true });
      const out = await runJob(handler, msg);
      return post({ id: msg.id, ok: true, result: out.result }, out.transfer);
    } catch (error) {
      return post({ id: msg.id, ok: false, error: wireError(error) });
    }
  });
}

if (isModuleWorker("")) serveWorker(createDecodeHandler);

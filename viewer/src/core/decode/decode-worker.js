// The local viewer's decode worker (docs/local-viewer.md section 2 "Worker pool"): a module worker with its own
// dcmnorm-wasm, started by wasm-source.js through decode-pool.js. It runs dcmnorm over local files and nothing else: which
// instance, which tier, which window and every size check are decided on the page (wasm-source.js, with viewer-core's rules),
// so this file holds no rendering rule. Pixels come from dcmnorm's texture export only (no JS texture packing).
//
// Protocol (decode-pool.js): {op: "init", wasmModuleUrl?, wasmModule?} first (no answer; a failure fails every later job), then
// {id, op, ...} -> {id, ok, result | error: {code, message}}. A file is {id, readable, size, frames}, `readable` a
// WorkerReadable (spec section 5.1, src/core/providers/worker-readable.js).
//   header        {items: [{id, path, readable, size, lastModified, cachedIndex?}], window?, useOffsetTables? (true),
//                 ignoreCache?, wholeReadMaxBytes? (maxInMemoryBytes: its alias; wholeReadMaxBytes wins)}
//                                                                      -> file-index.js readFileHeader results (with frameIndex)
//   version       {}                                                   -> {wasmVersion} (the frame-index cache's key)
//   frame         {file, frameIndex, span: [offset, length] | null, pixel | null, values, window?, output, icc,
//                 targetMaxDim?, pixelDataOffset, wholeReadMaxBytes?, color? (no-span hint)}
//                                                                      -> FrameResult (see frameOp below)
//   frameTexture  {file, frameIndex, color, targetMaxDim?, window, compression} -> {texture, dataBytes}
//   stackTexture  {sources: [{file, frameIndices?}], color, window, compression} -> {texture, dataBytes}
//   volumeTexture {files, targetMaxDim?, window, compression}          -> {texture, dataBytes}
//   render        {file, options}                                      -> {mimeType, width, height, dataBytes}
//   histogram     {file, frameIndices, color, binCount, minValue?, maxValue?} -> {histograms}
//   dispose       {}  (no answer) frees what the handler holds in wasm memory (its FrameDecoders). Nothing sends it today:
//                 the pool's terminate() drops the module worker's whole wasm heap, and the in-process worker disposes its
//                 handler on terminate(). It is kept for a host that ends a worker's work without terminating it.
//
// createDecodeHandler is also what the Node tests run in-process (createInProcessWorker), over the same code.

import { readFileHeader, wholeReadLimit } from "../index/file-index.js";
import { toSyncSource, readAll, openReadable, closeReadable } from "../providers/worker-readable.js";
import { BROWSER_JPEG_TS, chooseRoute, codestreamOf } from "./frame-route.js";
import { browserJpegAvailable, decodeJpegRgba } from "./browser-jpeg.js";
import { image2dMeta } from "./frame-texture.js";

// The one place the worker's dcmnorm-wasm is named: a bump is this line (or `wasmModuleUrl` in the init message).
export const DCMNORM_WASM_MODULE = "../../../app/vendor/dcmnorm-wasm/dcmnorm_wasm.js";

// dcmnorm's RGB decode refusing a frame that isn't colour (render-server study-service.js GRAYSCALE_IN_COLOR_PATH_RE).
export const GRAYSCALE_IN_COLOR_PATH_RE = /unsupported SamplesPerPixel value for rendering: 1\b/;
// dcmnorm's volume errors that are for good (render-server study-service.js PERMANENT_VOLUME_ERROR_RE): VOLUME_UNSUPPORTED.
const PERMANENT_VOLUME_ERROR_RE = /^(no files given to build a volume|not enough slices to build a volume|missing or unparseable .* MPR requires full slice geometry|inconsistent slice geometry|slices in this series do not all share the same Rows\/Columns|unsupported PhotometricInterpretation for volume building)/i;

// A multi-frame file's bytes stay in its worker (the pool sends its jobs to one worker) for the next frame's export.
const FILE_CACHE_MAX_BYTES = 512 * 1024 * 1024;
const FILE_CACHE_FILE_MAX_BYTES = 256 * 1024 * 1024;
// FrameDecoders kept per worker, keyed by their pixel facts; the oldest is freed past this many.
export const FRAME_DECODER_CACHE_MAX = 32;

const now = () => (typeof performance !== "undefined" && performance.now ? performance.now() : Date.now());
const isUnsupported = (error) => /^unsupported:/.test(String((error && error.code) || ""));

function coded(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/** The texture export's result as render-server's toTextureResponsePayload shapes it: {texture (TextureMeta), dataBytes}. */
export function toTextureResponse(exported) {
  const { payload, data, ...texture } = exported;
  return { texture, dataBytes: payload || data };
}

// render-server's dcmnorm histogram (histogram.rs histogram_from_values), over the values one frame's lossless texture
// export holds: modality values for grayscale, 0-255 per channel for colour.
function histogramFromValues(frameIndex, channel, values, { binCount, minValue, maxValue }) {
  const bins = Math.max(1, Math.floor(binCount) || 256);
  const n = values.length;
  let min = Infinity;
  let max = -Infinity;
  let sum = 0;
  for (let i = 0; i < n; i += 1) {
    const v = values[i];
    if (v < min) min = v;
    if (v > max) max = v;
    sum += v;
  }
  if (n === 0) min = max = 0;
  const mean = n === 0 ? 0 : sum / n;
  let sq = 0;
  for (let i = 0; i < n; i += 1) sq += (values[i] - mean) ** 2;
  const rangeMin = minValue ?? min;
  let rangeMax = maxValue ?? max;
  if (rangeMax <= rangeMin) rangeMax = rangeMin + 1;
  const binWidth = (rangeMax - rangeMin) / bins;
  const counts = new Array(bins).fill(0);
  for (let i = 0; i < n; i += 1) counts[Math.min(bins - 1, Math.max(0, Math.trunc((values[i] - rangeMin) / binWidth)))] += 1;
  return { frameIndex, channel, binCount: bins, rangeMin, rangeMax, binWidth, counts, pixelCount: n, minValue: min, maxValue: max, mean, stdDev: n === 0 ? 0 : Math.sqrt(sq / n) };
}

function textureValues(exported) {
  const bytes = exported.payload || exported.data;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = bytes.byteLength / 2;
  const out = new Float64Array(count);
  const signed = exported.sampleFormat === "int16";
  const slope = exported.rescaleSlope;
  const intercept = exported.rescaleIntercept;
  for (let i = 0; i < count; i += 1) out[i] = (signed ? view.getInt16(i * 2, true) : view.getUint16(i * 2, true)) * slope + intercept;
  return out;
}

/**
 * The worker's logic. env: {wasm (loaded dcmnorm-wasm), syncSource(readable) -> {size, read}, readWhole(readable) ->
 * Uint8Array}.
 * Returns {handle(op, msg) -> Promise<{result, transfer?}>, cachedBytes}.
 */
export function createDecodeHandler(env) {
  const { wasm } = env;
  const cache = new Map(); // file id -> bytes (multi-frame files), oldest first
  let cachedBytes = 0;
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

  function wholeBytes(file) {
    const hit = cache.get(file.id);
    if (hit) {
      cache.delete(file.id);
      cache.set(file.id, hit);
      return hit;
    }
    const bytes = env.readWhole(file.readable);
    if ((file.frames || 1) > 1 && bytes.length <= FILE_CACHE_FILE_MAX_BYTES) {
      cache.set(file.id, bytes);
      cachedBytes += bytes.length;
      for (const [id, old] of cache) {
        if (cachedBytes <= FILE_CACHE_MAX_BYTES) break;
        cache.delete(id);
        cachedBytes -= old.length;
      }
    }
    return bytes;
  }

  // exportFrameTexture takes a random-access source (only the header and the frame are read): a file's bytes when this
  // worker holds them, else its source.
  const frameSource = (file) => cache.get(file.id) || ((file.frames || 1) > 1 && file.size <= FILE_CACHE_FILE_MAX_BYTES ? wholeBytes(file) : env.syncSource(file.readable));

  // `source` (a frame's own 1-frame object, or a counted source) instead of the file's when given.
  function exportFrame(file, { source: given, frameIndex, color, targetMaxDim, window, compression }) {
    const source = given || frameSource(file);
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

  // dcmnorm's "bad frame span" (code bad_span, from decodeInto or singleFrameObject): the page re-indexes once.
  const spanInvalid = (error) => (error && error.code === "bad_span" ? coded("FRAME_SPAN_INVALID", error.message) : error);

  // The legacy route: the texture export over the frame as its own 1-frame object (only its header and span read).
  function legacyExport(msg, source, span) {
    const { pixel } = msg;
    let one;
    try {
      one = wasm.singleFrameObject(source.read(0, msg.pixelDataOffset), msg.frameIndex || 0, span, pixel);
    } catch (error) {
      throw spanInvalid(error);
    }
    const color = pixel.samplesPerPixel === 3 || /^PALETTE/i.test(pixel.photometricInterpretation || "");
    return exportFrame(null, { source: one, frameIndex: 0, color, targetMaxDim: msg.targetMaxDim, window: msg.window || {}, compression: "none" });
  }

  // A file without a frame index: the texture export over its source, as before. Such a file is one a whole read is
  // left for (no File Meta, deflated, frames indexFrames can't locate), so it is bounded by wholeReadMaxBytes.
  function noSpanExport(msg) {
    const limit = wholeReadLimit(msg);
    const inner = env.syncSource(msg.file.readable);
    if (inner.size > limit) throw coded("LOCAL_FILE_TOO_LARGE", `a ${inner.size}-byte file is too large to open here (limit ${limit} bytes)`);
    const ranges = [];
    const source = {
      size: inner.size,
      read(offset, length) {
        const out = inner.read(offset, length);
        ranges.push([offset, offset + out.length]);
        return out;
      },
    };
    const opts = { source, frameIndex: msg.frameIndex || 0, targetMaxDim: msg.targetMaxDim, window: msg.window || {}, compression: "none" };
    // No facts to say colour or grey (the protocol sends none): colour first, since the grey export would take a PALETTE
    // COLOR image's indices for grey values; exportFrame falls back to grey when the colour export refuses one sample.
    // A `color` hint, when given, decides it.
    const exported = exportFrame(null, { ...opts, color: msg.color == null ? true : !!msg.color });
    // Whether the reads covered the whole file.
    ranges.sort((a, b) => a[0] - b[0]);
    let covered = 0;
    let end = 0;
    for (const [from, to] of ranges) {
      if (to <= end) continue;
      covered += to - Math.max(from, end);
      end = to;
    }
    return { exported, wholeRead: inner.size > 0 && covered >= inner.size };
  }

  // FrameResult: {frameIndex, route, width, height, sampleFormat, dataBytes (transferred), readMs, decodeMs,
  // texture? (output "texture", and always on the legacy route), wholeRead?: true}.
  async function frameOp(msg) {
    const frameIndex = msg.frameIndex || 0;
    const wantTexture = msg.output !== "pixels";
    const startedAt = now();
    const legacyResult = (exported, readMs, decodeStartedAt, extra = {}) => {
      const { texture, dataBytes } = toTextureResponse(exported);
      const result = { frameIndex, route: "legacy", width: texture.width, height: texture.height, sampleFormat: texture.sampleFormat, dataBytes, readMs, decodeMs: now() - decodeStartedAt, texture, ...extra };
      return { result, transfer: transferOf(dataBytes) };
    };

    if (!msg.span || !msg.pixel) {
      const { exported, wholeRead } = noSpanExport(msg);
      return legacyResult(exported, 0, startedAt, wholeRead ? { wholeRead: true } : {});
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
          raw = { route: "wasm", sampleFormat: decoder.sampleFormat, dataBytes: out };
        } catch (error) {
          // `out` is undefined after a throw: never read. A J2K codestream the facts don't describe: legacy.
          if (error && error.code === "unsupported:codestream_mismatch") route = "legacy";
          else throw spanInvalid(error);
        }
      }
    }

    if (route === "legacy") return legacyResult(legacyExport(msg, source, span), readMs, decodeStartedAt);

    const result = { frameIndex, route: raw.route, width, height, sampleFormat: raw.sampleFormat, dataBytes: raw.dataBytes, readMs, decodeMs: now() - decodeStartedAt };
    if (wantTexture) result.texture = image2dMeta(result, { values: msg.values, frameIndex, window: msg.window });
    return { result, transfer: [raw.dataBytes.buffer] };
  }

  const ops = {
    frame: frameOp,
    header(msg) {
      const opts = { wholeReadMaxBytes: wholeReadLimit(msg), window: msg.window, useOffsetTables: msg.useOffsetTables !== false };
      // ignoreCache: the page sent no cachedIndex (and replaces its cache entry with this scan).
      return { result: (msg.items || []).map((item) => readFileHeader(msg.ignoreCache ? { ...item, cachedIndex: undefined } : item, env, opts)) };
    },
    version() {
      return { result: { wasmVersion: wasm.version() } };
    },
    frameTexture(msg) {
      return textureResult(exportFrame(msg.file, msg));
    },
    stackTexture(msg) {
      const sources = msg.sources.map((s) => ({ source: wholeBytes(s.file), ...(s.frameIndices ? { frameIndices: s.frameIndices } : {}) }));
      try {
        return textureResult(
          msg.color
            ? wasm.exportFrameStackTextureRgb(sources, { compression: msg.compression })
            : wasm.exportFrameStackTexture(sources, { compression: msg.compression, ...msg.window })
        );
      } catch (error) {
        if (msg.color && GRAYSCALE_IN_COLOR_PATH_RE.test(String((error && error.message) || ""))) {
          throw coded("FRAME_STACK_MIXED", `Frame stack classified as color has a frame that decodes as grayscale (${error.message}) - cannot build a shared RGB frame-stack texture`);
        }
        throw error;
      }
    },
    volumeTexture(msg) {
      const files = msg.files.map((file) => env.readWhole(file.readable));
      const startedAt = Date.now();
      try {
        const exported = wasm.exportVolumeTexture(files, { ...(msg.targetMaxDim != null ? { targetMaxDim: msg.targetMaxDim } : {}), compression: msg.compression, ...msg.window });
        const out = textureResult(exported);
        out.result.volumeBuildMs = Date.now() - startedAt;
        return out;
      } catch (error) {
        if (error && !error.code && PERMANENT_VOLUME_ERROR_RE.test(String(error.message || ""))) error.code = "VOLUME_UNSUPPORTED";
        throw error;
      }
    },
    render(msg) {
      const rendered = wasm.renderFrame(env.readWhole(msg.file.readable), msg.options);
      return { result: { mimeType: rendered.mimeType, width: rendered.width, height: rendered.height, dataBytes: rendered.data }, transfer: transferOf(rendered.data) };
    },
    histogram(msg) {
      const histograms = [];
      for (const frameIndex of msg.frameIndices) {
        const exported = exportFrame(msg.file, { frameIndex, color: msg.color, window: {}, compression: "none" });
        if (exported.sampleFormat === "rgb8") {
          const bytes = exported.payload || exported.data;
          const channels = [new Float64Array(bytes.length / 3), new Float64Array(bytes.length / 3), new Float64Array(bytes.length / 3)];
          for (let i = 0, p = 0; i + 2 < bytes.length; i += 3, p += 1) {
            channels[0][p] = bytes[i];
            channels[1][p] = bytes[i + 1];
            channels[2][p] = bytes[i + 2];
          }
          // Colour channels bin over their full 0-255 domain unless a range is asked for (histogram.rs rgb_channel_histograms).
          const range = { binCount: msg.binCount, minValue: msg.minValue ?? 0, maxValue: msg.maxValue ?? 255 };
          ["red", "green", "blue"].forEach((name, c) => histograms.push(histogramFromValues(frameIndex, name, channels[c], range)));
        } else {
          histograms.push(histogramFromValues(frameIndex, null, textureValues(exported), msg));
        }
      }
      return { result: { histograms } };
    },
  };

  return {
    get cachedBytes() {
      return cachedBytes;
    },
    get frameDecoders() {
      return decoders.size;
    },
    // Frees the FrameDecoders this handler holds (wasm memory) before its worker goes; the handler is not used after.
    dispose() {
      for (const decoder of decoders.values()) freeDecoder(decoder);
      decoders.clear();
      cache.clear();
      cachedBytes = 0;
    },
    async handle(op, msg) {
      const fn = ops[op];
      if (!fn) throw coded("LOCAL_UNSUPPORTED_ACTION", `decode worker: unknown op ${op}`);
      return fn(msg);
    },
  };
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
          const out = await handler.handle(msg.op, msg);
          data = { id: msg.id, ok: true, result: out.result };
        } catch (error) {
          data = { id: msg.id, ok: false, error: { code: (error && error.code) || null, message: String((error && error.message) || error) } };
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

// Every WorkerReadable a job names: header items, a file, a stack's sources' files, a volume's files.
function readablesOf(msg) {
  const files = [...(msg.items || []), ...(msg.file ? [msg.file] : []), ...(msg.files || []), ...((msg.sources || []).map((s) => s.file))];
  return files.filter((f) => f && f.readable);
}

// An "opfs" readable needs its access handle opened before the (synchronous) job, and closed after it.
async function withOpenReadables(msg, run) {
  const holders = readablesOf(msg).filter((f) => f.readable.kind === "opfs");
  const opened = [];
  try {
    for (const holder of holders) {
      holder.readable = await openReadable(holder.readable);
      opened.push(holder.readable);
    }
    return await run();
  } finally {
    opened.forEach(closeReadable);
  }
}

const inWorker = typeof WorkerGlobalScope !== "undefined" && typeof self !== "undefined" && self instanceof WorkerGlobalScope; // eslint-disable-line no-undef
// The patient disc's classic blob worker (disc-worker.js) bundles this file for createDecodeHandler and runs its own
// message loop: its bundle sets self.DV_DISC_WORKER first, so this module worker's loop is not started there.
if (inWorker && !self.DV_DISC_WORKER) {
  let ready = null;
  const post = (data, transfer) => self.postMessage(data, transfer || []);
  self.addEventListener("message", async (event) => {
    const msg = event.data || {};
    if (msg.op === "dispose") {
      if (ready) ready.then((handler) => handler.dispose(), () => {});
      return;
    }
    if (msg.op === "init") {
      ready = (async () => {
        const wasm = await import(new URL(msg.wasmModuleUrl || DCMNORM_WASM_MODULE, import.meta.url).href);
        if (msg.wasmModule) wasm.initSync({ module: msg.wasmModule });
        else await wasm.default();
        return createDecodeHandler({ wasm, syncSource: toSyncSource, readWhole: readAll });
      })();
      return;
    }
    try {
      if (!ready) throw coded("LOCAL_WORKER_FAILED", "decode worker not initialised");
      const handler = await ready;
      const out = await withOpenReadables(msg, () => handler.handle(msg.op, msg));
      post({ id: msg.id, ok: true, result: out.result }, out.transfer);
    } catch (error) {
      post({ id: msg.id, ok: false, error: { code: (error && error.code) || null, message: String((error && error.message) || error) } });
    }
  });
}

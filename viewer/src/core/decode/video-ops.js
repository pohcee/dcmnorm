// The decode worker's video ops (decode-worker.js runs them; video-source.js sends them). A video is one stream with no
// place of its own per frame, so a file is indexed once (videoIndex) and then decoded in segments, which need nothing but
// their own bytes: any worker can take any of them.
//
//   capabilities {}                     -> {videoSyntaxes: [uid]}: what this dcmnorm-wasm can do
//   videoIndex   {file}                 -> VideoIndex (dcmnorm-wasm indexVideo); `stream` transferred
//   videoFrames  {file, stream?, segment, shape, first, count, keep?, icc?, pixelDataOffset?}
//                                       -> {frames: [{frameIndex, damage, sampleFormat, dataBytes, storedMin?, storedMax?}],
//                                           readMs, decodeMs}
//   videoRender  {..., first, options}  -> {mimeType, width, height, dataBytes}
// `file` is the DICOM file, `stream` {readable} the bare stream where the file wraps it in a container; a segment's spans
// are places in the one or the other. `keep` names a segment too long to be decoded at once: its decoder is kept, because
// the next part starts where this one ends and would otherwise be decoded from the segment's keyframe again.

import { withStoredRange } from "./frame-texture.js";

// MPEG-2, H.264 and HEVC in DICOM, with their fragmentable variants. Which of them open here is the module's answer
// (capabilities); this list only tells video from images.
export const VIDEO_TRANSFER_SYNTAXES = Object.freeze(
  new Set([
    "1.2.840.10008.1.2.4.100", "1.2.840.10008.1.2.4.100.1", "1.2.840.10008.1.2.4.101", "1.2.840.10008.1.2.4.101.1",
    "1.2.840.10008.1.2.4.102", "1.2.840.10008.1.2.4.102.1", "1.2.840.10008.1.2.4.103", "1.2.840.10008.1.2.4.103.1",
    "1.2.840.10008.1.2.4.104", "1.2.840.10008.1.2.4.104.1", "1.2.840.10008.1.2.4.105", "1.2.840.10008.1.2.4.105.1",
    "1.2.840.10008.1.2.4.106", "1.2.840.10008.1.2.4.106.1", "1.2.840.10008.1.2.4.107", "1.2.840.10008.1.2.4.108",
  ])
);

// Decoders kept for runs of frames, and for single frames, which would otherwise take a run's decoder past its place.
const KEPT_RUNS = 2;
const KEPT_SINGLES = 1;

const now = () => (typeof performance !== "undefined" && performance.now ? performance.now() : Date.now());

function coded(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

// A damaged frame is shown black, with its reason next to it: wrong pixels that look right are worse than none.
function blank(bytes, samplesPerPixel) {
  bytes.fill(0);
  if (samplesPerPixel !== 1) for (let i = 3; i < bytes.length; i += 4) bytes[i] = 255;
}

/** {ops, dispose()} over env {wasm, syncSource} and decode-worker.js's exportFrame. */
export function createVideoOps({ wasm, syncSource, exportFrame }) {
  let kept = []; // {key, single, next, end, decoder}, the latest used last

  const free = (decoder) => {
    try {
      decoder.free();
    } catch {
      // already freed
    }
  };

  function readSegment(msg) {
    const source = syncSource((msg.stream || msg.file).readable);
    const { spans } = msg.segment;
    let total = 0;
    for (let i = 1; i < spans.length; i += 2) total += spans[i];
    const out = new Uint8Array(total);
    let at = 0;
    for (let i = 0; i < spans.length; i += 2) {
      const part = source.read(spans[i], spans[i + 1]);
      if (part.length !== spans[i + 1]) throw coded("LOCAL_VIDEO_UNREADABLE", `the file has changed: ${part.length} of ${spans[i + 1]} bytes of video at ${spans[i]}`);
      out.set(part, at);
      at += part.length;
    }
    return out;
  }

  // Frames first .. first+count-1 of the segment, each as `take(frame)` gets it from dcmnorm-wasm.
  function decode(msg, take) {
    const { segment, shape, first, count, keep } = msg;
    const single = count === 1;
    const startedAt = now();
    let held = null;
    if (keep) {
      for (const k of kept) if (k.key === keep && k.single === single && k.next <= first && k.end >= first + count && (!held || k.next > held.next)) held = k;
      if (held) kept = kept.filter((k) => k !== held);
    }
    let readMs = 0;
    if (!held) {
      const bytes = readSegment(msg);
      readMs = now() - startedAt;
      const end = keep ? segment.firstFrame + segment.frameCount : first + count;
      held = { key: keep, single, next: first, end, decoder: new wasm.VideoSegmentDecoder(bytes, segment.index, shape, first, end - first) };
    }
    try {
      while (held.next < first + count) {
        const frame = held.decoder.next();
        if (!frame) throw coded("LOCAL_VIDEO_UNREADABLE", `frame ${held.next + 1} did not decode`);
        held.next = frame.frame + 1;
        if (frame.frame >= first) take(frame);
      }
    } catch (error) {
      free(held.decoder);
      throw error;
    }
    if (keep && held.next < held.end) {
      kept.push(held);
      const mine = kept.filter((k) => k.single === single);
      if (mine.length > (single ? KEPT_SINGLES : KEPT_RUNS)) {
        kept.splice(kept.indexOf(mine[0]), 1);
        free(mine[0].decoder);
      }
    } else free(held.decoder);
    return { readMs, decodeMs: now() - startedAt - readMs };
  }

  // A decoded frame as a native 1-frame file with the header of its video, for what only dcmnorm does with a whole object
  // (an ICC profile, the render to JPEG).
  function nativeObject(msg, { frame, data }) {
    const { rows, columns, samplesPerPixel } = msg.shape;
    const header = syncSource(msg.file.readable).read(0, msg.pixelDataOffset);
    const doc = wasm.datasetRead(header, { untilPixelData: true, loadBulkData: true });
    const own = new Map([[0x00280008, ["IS", "1"]], [0x00280100, ["US", 8]], [0x00280101, ["US", 8]], [0x00280102, ["US", 7]], [0x00280103, ["US", 0]]]);
    let pixels = data;
    if (samplesPerPixel !== 1) {
      pixels = new Uint8Array(rows * columns * 3);
      for (let i = 0, p = 0; p < pixels.length; i += 4, p += 3) {
        pixels[p] = data[i];
        pixels[p + 1] = data[i + 1];
        pixels[p + 2] = data[i + 2];
      }
      own.set(0x00280004, ["CS", "RGB"]).set(0x00280006, ["US", 0]);
    }
    own.set(0x7fe00010, ["OB", pixels.length % 2 ? Uint8Array.from([...pixels, 0]) : pixels]);
    // The frame is the file's only one, so its item of the Per-Frame Functional Groups (its window, its rescale) is too. Past
    // the last one, as the stack: the last.
    const dataset = doc.dataset.filter((e) => !own.has(e.tag)).map((e) => (e.tag === 0x52009230 && e.value.length ? { ...e, value: [e.value[Math.min(frame, e.value.length - 1)]] } : e));
    for (const [tag, [vr, value]] of own) dataset.push({ tag, vr, value });
    dataset.sort((a, b) => a.tag - b.tag);
    return wasm.datasetWrite({ ...doc, transferSyntaxUid: "1.2.840.10008.1.2.1", fileMeta: [], pixelDataElementOffset: null, dataset }, {});
  }

  function layerOf(msg, frame) {
    const grey = msg.shape.samplesPerPixel === 1;
    let { data } = frame;
    if (frame.damage) blank(data, msg.shape.samplesPerPixel);
    else if (msg.icc && !grey) {
      const out = exportFrame({ source: nativeObject(msg, frame), frameIndex: 0, color: true, window: {}, compression: "none" });
      const rgb = out.payload || out.data;
      for (let i = 0, p = 0; p < rgb.length; i += 4, p += 3) {
        data[i] = rgb[p];
        data[i + 1] = rgb[p + 1];
        data[i + 2] = rgb[p + 2];
      }
    }
    // The renderer's grey is 16 bits a sample.
    if (grey) {
      const wide = new Uint8Array(data.length * 2);
      for (let i = 0; i < data.length; i += 1) wide[2 * i] = data[i];
      data = wide;
    }
    return withStoredRange({ frameIndex: frame.frame, damage: frame.damage, sampleFormat: grey ? "uint16" : "rgba8", dataBytes: data });
  }

  const ops = {
    capabilities() {
      const all = wasm.listTransferSyntaxes();
      const videoSyntaxes = typeof wasm.indexVideo === "function" ? all.filter((ts) => VIDEO_TRANSFER_SYNTAXES.has(ts.uid) && ts.canDecodePixelData).map((ts) => ts.uid) : [];
      return { result: { videoSyntaxes } };
    },
    videoIndex(msg) {
      const index = wasm.indexVideo(syncSource(msg.file.readable));
      return { result: index, transfer: index.stream ? [index.stream.buffer] : [] };
    },
    videoFrames(msg) {
      const frames = [];
      const times = decode(msg, (frame) => frames.push(layerOf(msg, frame)));
      return { result: { frames, ...times }, transfer: frames.map((f) => f.dataBytes.buffer) };
    },
    videoRender(msg) {
      let rendered = null;
      decode({ ...msg, count: 1 }, (frame) => {
        if (frame.damage) throw coded("LOCAL_VIDEO_FRAME_DAMAGED", `frame ${frame.frame + 1} is damaged: ${frame.damage}`);
        rendered = wasm.renderFrame(nativeObject(msg, frame), { ...msg.options, frameIndex: 0 });
      });
      return { result: { mimeType: rendered.mimeType, width: rendered.width, height: rendered.height, dataBytes: rendered.data }, transfer: [] };
    },
  };

  return {
    ops,
    dispose() {
      for (const k of kept) free(k.decoder);
      kept = [];
    },
  };
}

// Videos in the local source (src/core/decode/video-source.js and video-ops.js), with the clips of test/files/video:
// indexed once, decoded in segments by the decode workers, and handed out as the textures and stacks that images are.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const LOCAL = path.join(__dirname, "../src/core/decode");
const CLIPS = path.join(__dirname, "../../test/files/video");
let wasm, F, W, V, Worker;

test.before(async () => {
  F = await import("./fixtures.mjs");
  W = await import(path.join(LOCAL, "wasm-source.js"));
  V = await import(path.join(LOCAL, "video-source.js"));
  Worker = await import(path.join(LOCAL, "decode-worker.js"));
  wasm = await F.loadWasm();
});

const clip = (name) => new Uint8Array(fs.readFileSync(path.join(CLIPS, /^(h264|hevc)_/.exec(name)?.[1] || "mpeg2", `${name}.dcm`)));

// A source over one clip. `jobs` has every job its workers got, in order.
async function open(bytes, opts = {}) {
  const jobs = [];
  const createWorker = () => {
    const worker = Worker.createInProcessWorker(Worker.createDecodeHandler(F.memEnv(opts.wasm || wasm)));
    const post = worker.postMessage;
    worker.postMessage = (msg) => {
      jobs.push(msg);
      post(msg);
    };
    return worker;
  };
  const source = W.createWasmSource({ files: [new F.MemFile(bytes, "clip.dcm")], workers: 2, createWorker, blobOf: (b) => new F.MemBlob(b), frameIndexCache: false, ...opts });
  await source.ready;
  const [study] = source.studies();
  const { metadata } = await source.wsRequest("studies.metadata", { studyInstanceUID: study.studyUid });
  const instance = metadata.series[0].instances[0];
  const ids = { studyInstanceUID: study.studyUid, sopInstanceUID: instance.SOPInstanceUID };
  return { source, jobs, instance, ids, ask: (action, payload = {}) => source.wsRequest(action, { ...ids, ...payload }), videoJobs: () => jobs.filter((j) => j.op === "videoFrames") };
}

// Frame k as dcmnorm renders it from the whole file, as RGBA or 16-bit grey.
function expected(bytes, k, grey) {
  const exported = grey ? wasm.exportFrameTexture(bytes, { frameIndex: k, compression: "none" }) : wasm.exportFrameTextureRgb(bytes, { frameIndex: k, compression: "none" });
  const raw = exported.payload || exported.data;
  if (grey) return raw;
  const out = new Uint8Array((raw.length / 3) * 4).fill(255);
  for (let i = 0, p = 0; p < raw.length; i += 4, p += 3) out.set(raw.subarray(p, p + 3), i);
  return out;
}

test("a video is a frame stack like any other: every frame, in order, decoded by segments, indexed once", async () => {
  const clips = [["ipb_open", false], ["grey", true], ["ipb_closed_ts", false], ["h264_open_gop", false], ["h264_grey", true], ["h264_open_gop_mp4", false], ["h264_422_10bit", false], ["hevc_open_gop", false], ["hevc_main10", false]];
  for (const [name, grey] of clips) {
    const bytes = clip(name);
    const { source, jobs, ask, videoJobs } = await open(bytes);
    const stack = await ask("studies.imageStackTexture", { frameIndex: 20 });
    assert.equal(stack.frameCount, 36, name);
    assert.equal(stack.texture.sampleFormat, grey ? "uint16" : "rgba8");
    assert.equal(stack.texture.depth, 36);
    const layer = stack.dataBytes.length / 36;
    for (const k of [0, 11, 12, 13, 24, 35]) F.assertBytesEqual(Buffer.from(stack.dataBytes.subarray(k * layer, (k + 1) * layer)), Buffer.from(expected(bytes, k, grey)), `${name} frame ${k}`);
    const order = videoJobs().map((j) => [j.first, j.count]);
    assert.ok(order[0][0] <= 20 && 20 < order[0][0] + order[0][1], `the shown frame's segment first: ${JSON.stringify(order)}`);
    assert.equal(order.reduce((n, [, count]) => n + count, 0), 36, "each frame once");
    assert.ok(order.length > 1, "several jobs");
    const one = await ask("studies.imageTexture", { frameIndex: 13 });
    F.assertBytesEqual(Buffer.from(one.dataBytes), Buffer.from(stack.dataBytes.subarray(13 * layer, 14 * layer)), `${name}: one frame is the stack's`);
    assert.equal(jobs.filter((j) => j.op === "videoIndex").length, 1);
    source.close();
  }
});

test("a frame of a video has its own window and rescale, on every path, as dcmnorm has it from the whole file", async () => {
  const { bytes } = F.perFrameWindows(wasm, { ts: F.MPEG2 });
  const { source, ask } = await open(bytes);
  const stack = (await ask("studies.imageStackTexture", {})).texture;
  for (const k of [0, 1, 20, 39]) {
    const whole = wasm.exportFrameTexture(bytes, { frameIndex: k, compression: "none" });
    const { texture } = await ask("studies.imageTexture", { frameIndex: k });
    const numbers = (t) => [t.rescaleSlope, t.rescaleIntercept, t.defaultWindowCenter, t.defaultWindowWidth];
    assert.deepEqual(numbers(texture), [1, 0 - k, 60 + 3 * k, 80]);
    assert.deepEqual([whole.defaultWindowCenter, whole.defaultWindowWidth], [60 + 3 * k, 80]);
    assert.deepEqual([stack.layerWindowCenters[k], stack.layerWindowWidths[k]], [60 + 3 * k, 80]);
    const rendered = await ask("studies.render", { frameIndex: k, format: "png", viewportWidth: 128, viewportHeight: 64 });
    F.assertBytesEqual(Buffer.from(rendered.dataBytes), Buffer.from(wasm.renderFrame(bytes, { format: "png", frameIndex: k, outputWidth: 128, outputHeight: 64 }).data), `render of frame ${k}`);
  }
  source.close();
});

test("a grey video without a window: each frame in its own range, alone, in the stack and as dcmnorm renders it", async () => {
  const { bytes } = F.perFrameWindows(wasm, { ts: F.MPEG2, windows: false });
  const { source, ask } = await open(bytes);
  const stack = (await ask("studies.imageStackTexture", {})).texture;
  for (const k of [0, 1, 20, 39]) {
    const whole = wasm.exportFrameTexture(bytes, { frameIndex: k, compression: "none" });
    const { texture } = await ask("studies.imageTexture", { frameIndex: k });
    const numbers = (t) => [t.defaultWindowCenter, t.defaultWindowWidth, t.defaultWindowFromRange];
    assert.deepEqual(numbers(texture), numbers(whole));
    assert.ok(Math.abs(texture.defaultWindowWidth - (256 - 4 * k)) <= 6, `frame ${k}: ${texture.defaultWindowWidth}`);
    assert.deepEqual([stack.layerWindowCenters[k], stack.layerWindowWidths[k], stack.layerWindowFromRange[k]], numbers(texture));
    const rendered = await ask("studies.render", { frameIndex: k, format: "png", viewportWidth: 128, viewportHeight: 64 });
    F.assertBytesEqual(Buffer.from(rendered.dataBytes), Buffer.from(wasm.renderFrame(bytes, { format: "png", frameIndex: k, outputWidth: 128, outputHeight: 64 }).data), `render of frame ${k}`);
  }
  source.close();
});

test("studies.render at the image's own size, however small or narrow", async () => {
  for (const [rows, cols] of [[32, 48], [16, 4200]]) {
    const { bytes } = F.perFrameWindows(wasm, { frames: 2, rows, cols });
    const { source, ask } = await open(bytes);
    const own = await ask("studies.render", { frameIndex: 1, format: "png", ownSize: true });
    assert.deepEqual([own.width, own.height], [cols, rows]);
    F.assertBytesEqual(Buffer.from(own.dataBytes), Buffer.from(wasm.renderFrame(bytes, { format: "png", frameIndex: 1 }).data), `${cols}x${rows}`);
    source.close();
  }
});

test("a video's decoded frames are not kept: the pane's window of them is on the GPU, and a long one would fill the cache", async () => {
  const { source, ask } = await open(clip("ipb_closed"));
  await ask("studies.imageStackTexture", {});
  await ask("studies.imageStackTexture", { frameStart: 10, frameCount: 2 });
  await ask("studies.imageTexture", { frameIndex: 3 });
  assert.equal(source._lru.bytes, 0);
  source.close();
});

test("slabs, renders and histograms of a video", async () => {
  const bytes = clip("ipb_closed");
  const { source, ask, videoJobs } = await open(bytes);
  source.stackSlabBytes = 1024 * 1024;
  const slab = await ask("studies.imageStackTexture", { frameStart: 10, frameCount: 2 });
  assert.deepEqual([slab.frameStart, slab.frameCount, slab.totalFrames], [10, 2, 36]);
  assert.equal(videoJobs().reduce((n, j) => n + j.count, 0), 2, "no more than the slab");
  const rendered = await ask("studies.render", { frameIndex: 7, format: "png", viewportWidth: 320, viewportHeight: 240 });
  assert.equal(rendered.mimeType, "image/png");
  assert.equal(rendered.numberOfFrames, 36);
  assert.ok(rendered.dataBytes.length > 1000);
  const { histograms } = await ask("studies.histogram", { frameIndex: 3 });
  assert.deepEqual(histograms.map((h) => [h.channel, h.frameIndex]), [["red", 3], ["green", 3], ["blue", 3]]);
  assert.equal((await ask("studies.histogram")).histograms.length, 36 * 3);
  source.close();
});

test("the stream's frame count replaces NumberOfFrames, in the metadata the viewer holds too", async () => {
  for (const claimed of ["999", "2"]) {
    const { source, instance, ask } = await open(wasm.editTags(clip("ipb_closed"), { set: { NumberOfFrames: claimed } }));
    assert.equal(Number(instance.NumberOfFrames), Number(claimed), "before the video is opened");
    const info = await ask("studies.videoInfo");
    assert.deepEqual([info.frames, info.declaredFrames, info.frameRate, info.codec, info.incomplete, info.damagedFrames], [36, Number(claimed), 25, "MPEG-2", null, []]);
    assert.equal(instance.NumberOfFrames, 36);
    assert.equal((await ask("studies.imageStackTexture")).frameCount, 36);
    assert.equal((await ask("studies.imageTexture", { frameIndex: 35 })).frameIndex, 35);
    source.close();
  }
});

test("a damaged frame is black and named with its reason; the others are good", async () => {
  for (const [name, damaged] of [["flipped", 11], ["h264_flipped", 13]]) {
    const bytes = clip(name);
    const { source, ids, ask } = await open(bytes);
    assert.deepEqual((await ask("studies.videoInfo")).damagedFrames, []);
    const stack = await ask("studies.imageStackTexture");
    const layer = stack.dataBytes.length / 36;
    const at = (k) => stack.dataBytes.subarray(k * layer, (k + 1) * layer);
    assert.deepEqual([...new Set(at(damaged))].sort((a, b) => a - b), [0, 255], "black, opaque");
    F.assertBytesEqual(Buffer.from(at(damaged - 1)), Buffer.from(expected(bytes, damaged - 1, false)), "the frame before");
    F.assertBytesEqual(Buffer.from(at(damaged + 1)), Buffer.from(expected(bytes, damaged + 1, false)), "the frame after");
    const { damagedFrames } = source.videoStatus(ids.studyInstanceUID, ids.sopInstanceUID);
    assert.deepEqual(damagedFrames.map((d) => d.frameIndex), [damaged]);
    assert.ok(damagedFrames[0].reason.length > 5);
    await assert.rejects(ask("studies.render", { frameIndex: damaged }), { code: "LOCAL_VIDEO_FRAME_DAMAGED" });
    source.close();
  }
});

test("the frame that a reason names is a damaged one, in the pane's numbers too, for every codec", async () => {
  const { damageOf } = require("../src/viewer/pane-video.js");
  const flipped = (name, at) => {
    const bytes = clip(name);
    bytes[at] ^= 0xff;
    return bytes;
  };
  for (const [codec, bytes] of [["MPEG-2", flipped("ipb_closed", 8000)], ["H.264", flipped("h264_open_gop", 8000)], ["HEVC", clip("hevc_lost_reference")]]) {
    const { source, ids, ask } = await open(bytes);
    await ask("studies.imageStackTexture");
    const status = source.videoStatus(ids.studyInstanceUID, ids.sopInstanceUID);
    const numbers = status.damagedFrames.map((f) => f.frameIndex + 1);
    const named = numbers.map((n) => /from frame (\d+)/.exec(damageOf(status, n - 1))).filter(Boolean).map((m) => Number(m[1]));
    assert.ok(named.length > 0, codec);
    for (const n of named) assert.ok(numbers.includes(n), `${codec}: ${n} of ${numbers}`);
    // And the one that the damage comes from. Counted from 0 it would be another.
    const own = status.damagedFrames.filter((f) => !/from frame/.test(f.reason)).map((f) => f.frameIndex + 1);
    assert.ok(named.some((n) => own.includes(n)), `${codec}: ${named}, from ${own}`);
    source.close();
  }
});

test("a keyframe that promised too much: its segment is decoded with the ones before it, and stays so", async () => {
  const bytes = F.h264File(clip("h264_open_gop"), F.brokenPromise(), 16, 4);
  for (const first of ["studies.imageStackTexture", "studies.render"]) {
    const { source, ask, videoJobs } = await open(bytes);
    if (first === "studies.render") assert.ok((await ask(first, { frameIndex: 3 })).dataBytes.length > 0);
    const stack = await ask("studies.imageStackTexture");
    const layer = stack.dataBytes.length / 4;
    assert.equal(layer, 16 * 16 * 4);
    for (let k = 0; k < 4; k++) F.assertBytesEqual(Buffer.from(stack.dataBytes.subarray(k * layer, (k + 1) * layer)), Buffer.from(expected(bytes, k, false)), `frame ${k}`);
    const jobs = videoJobs().length;
    await ask("studies.imageTexture", { frameIndex: 3 });
    assert.equal(videoJobs().length, jobs + 1, "not found out again");
    source.close();
  }
});

test("a video that is refused says why", async () => {
  for (const [from, name, why] of [
    ["h264_open_gop", "h264/upstream/unsupported_444.h264", /4:4:4/],
    ["h264_open_gop", "h264/upstream/unsupported_lossless.h264", /lossless/],
    ["h264_open_gop", "h264/upstream/unsupported_420_9bit.h264", /bit depth/],
    ["hevc_main", "hevc/upstream/unsupported_422_x265_64x64.h265", /4:2:2/],
  ]) {
    const { source, ask } = await open(F.h264File(clip(from), fs.readFileSync(path.join(CLIPS, name)), 64, 1));
    for (const action of ["studies.imageStackTexture", "studies.render", "studies.videoInfo"]) {
      await assert.rejects(ask(action), (error) => error.code === "LOCAL_UNSUPPORTED_VIDEO" && why.test(error.reason) && why.test(error.message), name);
    }
    source.close();
  }
});

test("a video cut short plays what is there and says so", async () => {
  const whole = clip("ipb_closed");
  const { source, ask } = await open(whole.slice(0, Math.floor(whole.length * 0.7)));
  const info = await ask("studies.videoInfo");
  assert.match(info.incomplete, /the file ends/);
  assert.ok(info.frames > 15 && info.frames < 36, `${info.frames} frames`);
  assert.equal(info.declaredFrames, 36);
  const stack = await ask("studies.imageStackTexture");
  assert.equal(stack.frameCount, info.frames);
  const layer = stack.dataBytes.length / stack.frameCount;
  F.assertBytesEqual(Buffer.from(stack.dataBytes.subarray(5 * layer, 6 * layer)), Buffer.from(expected(whole, 5, false)), "a frame before the end");
  source.close();
});

test("a long segment is decoded about once: in parts, on from the shown frame, by one worker that keeps its decoder", async () => {
  const bytes = clip("long_gop");
  let made = 0;
  const counted = { ...wasm, VideoSegmentDecoder: class extends wasm.VideoSegmentDecoder { constructor(...args) { super(...args); made += 1; } } };
  const { source, ask, videoJobs } = await open(bytes, { wasm: counted });
  const stack = await ask("studies.imageStackTexture", { frameIndex: 300 });
  assert.equal(stack.frameCount, 600);
  const jobs = videoJobs();
  assert.equal(jobs[0].first, 300);
  assert.ok(jobs.every((j) => j.count <= 24));
  assert.equal(jobs.reduce((n, j) => n + j.count, 0), 600);
  assert.ok(made <= 2 * new Set(jobs.map((j) => j.segment.firstFrame)).size, `${made} decoders`);
  // A frame from the middle of it does not start over for each next one.
  made = 0;
  for (let k = 400; k < 410; k += 1) await source._videos.frame({ id: "t", priority: "interactive", jobs: [], cancelled: false }, source._recordOf(source._loaded.values().next().value.files.values().next().value.id), k);
  assert.equal(made, 1, "single frames in order share a decoder");
  source.close();
});

test("cancelled requests drop their segment jobs, but not those another request wants", async () => {
  const { source, ask, videoJobs } = await open(clip("ipb_closed"), { workers: 1 });
  await ask("studies.videoInfo");
  const stack = ask("studies.imageStackTexture");
  const frame = ask("studies.imageTexture", { frameIndex: 30 });
  await new Promise((resolve) => setImmediate(resolve));
  source.cancel([stack.requestId]);
  await assert.rejects(stack, { code: "CANCELLED" });
  assert.equal((await frame).frameIndex, 30);
  assert.ok(videoJobs().length < 4, `${videoJobs().length} jobs ran`);
  assert.equal(source._videos._frames.size, 0);
  assert.equal(source._videos._jobs.size, 0);
  source.close();
});

test("segmentJobs: the first wanted frame's job first, no gaps, long segments in parts", () => {
  const segment = { firstFrame: 10, frameCount: 12 };
  assert.deepEqual(V.segmentJobs(segment, [15, 16, 14, 13]), { jobs: [[13, 14, 15, 16]], long: false });
  assert.deepEqual(V.segmentJobs(segment, [20, 11, 12]).jobs, [[20], [11, 12]]);
  const long = { firstFrame: 0, frameCount: 100 };
  const { jobs } = V.segmentJobs(long, [50, 51, 49, ...Array.from({ length: 49 }, (_, i) => i), ...Array.from({ length: 48 }, (_, i) => 52 + i)]);
  assert.deepEqual(jobs.map((j) => [j[0], j.length]), [[50, 24], [74, 24], [98, 2], [0, 24], [24, 24], [48, 2]]);
});

test("which videos open is what the module says it decodes", async () => {
  const { source } = await open(clip("grey"));
  const { videoSyntaxes } = await source._videos.capabilities();
  const says = new Set(wasm.listTransferSyntaxes().filter((ts) => ts.canDecodePixelData).map((ts) => ts.uid));
  assert.deepEqual([...videoSyntaxes].sort(), [...V.VIDEO_TRANSFER_SYNTAXES].filter((uid) => says.has(uid)).sort());
  assert.ok(videoSyntaxes.has("1.2.840.10008.1.2.4.100"));
  source.close();
});

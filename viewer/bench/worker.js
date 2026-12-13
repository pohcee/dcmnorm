// Benchmark worker: index / read / decode stages for large DICOM (WSI tiles, tomo frames).
// Served from viewer/ (lib.mjs): the vendored wasm and the viewer's own modules are imported from there.
import init, * as W from "../app/vendor/dcmnorm-wasm/dcmnorm_wasm.js";
import { codestreamOf } from "../src/core/decode/frame-route.js";

const ready = init({ module_or_path: new URL("../app/vendor/dcmnorm-wasm/dcmnorm_wasm_bg.wasm", import.meta.url) });
// id -> { file, info, frames: Float64Array [off,len,...] (fragment values), header: Uint8Array,
//         fx?: {pixel, spans} (indexFrames: one span per frame), decoder?: FrameDecoder }
const files = new Map();
const opfs = new Map(); // id -> { handle (sync), file (async File from OPFS) }
const frs = new FileReaderSync();

const syncSource = (file) => ({ size: file.size, read: (o, n) => new Uint8Array(frs.readAsArrayBuffer(file.slice(o, Math.min(file.size, o + n)))) });
const el = (doc, tag) => doc.dataset.find((e) => e.tag === tag);
const num = (e) => (e == null ? undefined : Number(Array.isArray(e.value) ? e.value[0] : e.value));
const str = (e) => (e == null ? undefined : String(Array.isArray(e.value) ? e.value[0] : e.value).trim());
const u32 = (b, i) => (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0;
const u16 = (b, i) => b[i] | (b[i + 1] << 8);

function index(id, file) {
  const src = syncSource(file);
  let reads = 0;
  const counted = { size: src.size, read: (o, n) => { reads++; return src.read(o, n); } };
  const t0 = performance.now();
  const doc = W.datasetRead(counted, { untilPixelData: true });
  const t1 = performance.now();
  const headerReads = reads;
  const info = {
    rows: num(el(doc, 0x00280010)), cols: num(el(doc, 0x00280011)), nFrames: num(el(doc, 0x00280008)) || 1,
    spp: num(el(doc, 0x00280002)), photometric: str(el(doc, 0x00280004)), bitsAllocated: num(el(doc, 0x00280100)),
    ts: doc.transferSyntaxUid, totalCols: num(el(doc, 0x00480006)), totalRows: num(el(doc, 0x00480007)),
    pixelDataOffset: doc.pixelDataElementOffset, size: file.size,
  };
  let p = doc.pixelDataElementOffset;
  const h = src.read(p, 12);
  const len = u32(h, 8);
  const frames = [];
  let botEntries = 0;
  if (len !== 0xffffffff) {
    info.encapsulated = false;
    const fb = (info.rows * info.cols * info.spp * info.bitsAllocated) / 8;
    for (let i = 0; i < info.nFrames; i++) frames.push(p + 12 + i * fb, fb);
  } else {
    info.encapsulated = true;
    p += 12;
    const bot = src.read(p, 8); reads++;
    const botLen = u32(bot, 4);
    botEntries = botLen / 4;
    p += 8 + botLen;
    for (;;) {
      const it = src.read(p, 8); reads++;
      if (it.length < 8) break;
      if (u16(it, 2) === 0xe0dd) break;
      const l = u32(it, 4);
      frames.push(p + 8, l);
      p += 8 + l;
    }
  }
  const t2 = performance.now();
  info.fragments = frames.length / 2;
  info.botEntries = botEntries;
  // A small single-frame header for wrapping one frame (the "decode one frame" API stand-in).
  const slim = {
    ...doc,
    dataset: doc.dataset
      .filter((e) => e.tag !== 0x52009230 && e.tag !== 0x52009229 && e.tag < 0x7fe00010)
      .map((e) => (e.tag === 0x00280008 ? { ...e, value: ["1"], type: "strings" } : e)),
  };
  const header = W.datasetWriteHeader(slim, { bulkDataSource: src });
  files.set(id, { file, info, frames: Float64Array.from(frames), header });
  return { info, headerMs: t1 - t0, headerReads, scanMs: t2 - t1, scanReads: reads - headerReads, headerBytesSlim: header.length };
}

function wrapFrame(entry, bytes) {
  const { header, info } = entry;
  if (!info.encapsulated) {
    const out = new Uint8Array(header.length + 12 + bytes.length);
    out.set(header);
    const dv = new DataView(out.buffer, header.length, 12);
    dv.setUint16(0, 0x7fe0, true); dv.setUint16(2, 0x0010, true);
    out[header.length + 4] = 0x4f; out[header.length + 5] = info.bitsAllocated > 8 ? 0x57 : 0x42; // OW / OB
    dv.setUint32(8, bytes.length, true);
    out.set(bytes, header.length + 12);
    return out;
  }
  const pad = bytes.length & 1;
  const out = new Uint8Array(header.length + 12 + 8 + 8 + bytes.length + pad + 8);
  out.set(header);
  const dv = new DataView(out.buffer);
  let q = header.length;
  dv.setUint16(q, 0x7fe0, true); dv.setUint16(q + 2, 0x0010, true); out[q + 4] = 0x4f; out[q + 5] = 0x42; dv.setUint32(q + 8, 0xffffffff, true); q += 12;
  dv.setUint16(q, 0xfffe, true); dv.setUint16(q + 2, 0xe000, true); dv.setUint32(q + 4, 0, true); q += 8;
  dv.setUint16(q, 0xfffe, true); dv.setUint16(q + 2, 0xe000, true); dv.setUint32(q + 4, bytes.length + pad, true); q += 8;
  out.set(bytes, q); q += bytes.length + pad;
  dv.setUint16(q, 0xfffe, true); dv.setUint16(q + 2, 0xe0dd, true);
  return out;
}

// The frame-API methods read indexFrames' spans (one per frame, item headers included); the others the fragments.
const SPAN_METHODS = new Set(["framedecoder", "framedecoder-copy"]);
const rangesFor = (entry, method) => {
  if (!SPAN_METHODS.has(method)) return entry.frames;
  if (!entry.fx) throw new Error("no frame index: run indexFrames first");
  return entry.fx.spans;
};

async function readFrame(entry, idx, method, id, ranges = entry.frames) {
  const off = ranges[2 * idx], n = ranges[2 * idx + 1];
  if (method === "frs") return new Uint8Array(frs.readAsArrayBuffer(entry.file.slice(off, off + n)));
  if (method === "async") return new Uint8Array(await entry.file.slice(off, off + n).arrayBuffer());
  if (method === "opfs") { const b = new Uint8Array(n); opfs.get(id).handle.read(b, { at: off }); return b; }
  if (method === "opfs-async") return new Uint8Array(await opfs.get(id).file.slice(off, off + n).arrayBuffer());
  throw new Error("method " + method);
}

const stats = (arr) => {
  const s = [...arr].sort((a, b) => a - b);
  const q = (f) => s[Math.min(s.length - 1, Math.floor(f * s.length))];
  return { n: s.length, mean: s.reduce((a, b) => a + b, 0) / s.length, p50: q(0.5), p95: q(0.95), max: s[s.length - 1] };
};

async function decode(entry, bytes, method) {
  if (method === "bitmap") return createImageBitmap(new Blob([bytes], { type: "image/jpeg" }), { colorSpaceConversion: "none", premultiplyAlpha: "none" });
  if (method === "imagedecoder") { const d = new ImageDecoder({ data: bytes, type: "image/jpeg", colorSpaceConversion: "none" }); const r = await d.decode(); d.close(); return r.image; }
  if (method === "imagedecoder-copy") {
    const d = new ImageDecoder({ data: bytes, type: "image/jpeg", colorSpaceConversion: "none" });
    const { image } = await d.decode(); d.close();
    const w = image.displayWidth, h = image.displayHeight;
    const payload = new Uint8Array(w * h * 4);
    await image.copyTo(payload, { format: "RGBA" });
    image.close();
    return { width: w, height: h, payload };
  }
  if (method === "bitmap-copy") {
    const bmp = await createImageBitmap(new Blob([bytes], { type: "image/jpeg" }), { colorSpaceConversion: "none", premultiplyAlpha: "none" });
    const c = new OffscreenCanvas(bmp.width, bmp.height); const g = c.getContext("2d"); g.drawImage(bmp, 0, 0);
    const payload = new Uint8Array(g.getImageData(0, 0, bmp.width, bmp.height).data.buffer); bmp.close();
    return { width: c.width, height: c.height, payload };
  }
  if (method === "wasm-rgb") return W.exportFrameTextureRgb(wrapFrame(entry, bytes), { compression: "none" });
  if (method === "wasm-gray") return W.exportFrameTexture(wrapFrame(entry, bytes), { compression: "none" });
  if (method === "raw") return { payload: bytes };
  if (method === "framedecoder") {
    const d = decoderOf(entry);
    const payload = new Uint8Array(d.frameBytes);
    d.decodeInto(bytes, payload);
    return { width: d.width, height: d.height, payload };
  }
  // The browser's JPEG decoder over the span's codestream, copied out as RGBA (what the viewer's worker does).
  if (method === "framedecoder-copy") return decode(entry, codestreamOf(bytes, entry.fx.pixel.encapsulated), "imagedecoder-copy");
  throw new Error("decode " + method);
}

function decoderOf(entry) {
  if (!entry.decoder) entry.decoder = new W.FrameDecoder(entry.fx.pixel);
  return entry.decoder;
}

// indexFrames over a counting source with `win`-byte windows; the index is kept for the frame-API stages.
function indexFramesStage(id, win) {
  const e = files.get(id);
  const src = syncSource(e.file);
  let reads = 0;
  const counted = { size: src.size, read: (o, n) => { reads++; return src.read(o, n); } };
  const t0 = performance.now();
  const ix = W.indexFrames(counted, { window: win });
  const ms = performance.now() - t0;
  setFx(e, { pixel: ix.pixel, spans: ix.spans });
  const out = { window: win, ms, reads, fragments: ix.fragments, method: ix.method, frames: ix.spans ? ix.spans.length / 2 : 0, unsupported: ix.unsupported };
  try {
    const d = decoderOf(e);
    out.decoder = { sampleFormat: d.sampleFormat, width: d.width, height: d.height };
  } catch (err) {
    out.decoder = { unsupported: String(err && err.message || err) };
  }
  return out;
}

function setFx(e, fx) {
  if (e.decoder) { try { e.decoder.free(); } catch {} }
  e.decoder = null;
  e.fx = fx;
}

// The packStoredLayers / finishVolume cost over a synthetic stored-u16 volume with a per-slice rescale that differs
// slice to slice (the mixed-rescale case the frame-by-frame volume path hands the worker).
function volumeWasm({ w = 512, h = 512, d = 400, targetMaxDim = 256 }) {
  const vol = new Uint16Array(w * h * d);
  for (let i = 0; i < vol.length; i++) vol[i] = (i * 2654435761) >>> 20 & 4095;
  const samples = new Uint8Array(vol.buffer);
  const slopes = Float64Array.from({ length: d }, (_, z) => 1 + (z % 2) * 0.5);
  const intercepts = Float64Array.from({ length: d }, (_, z) => -1024 + (z % 3));
  const layers = { width: w, height: h, depth: d, signed: false, slopes, intercepts };
  const positions = [];
  for (let z = 0; z < d; z++) positions.push(0, 0, z);
  const plan = {
    slices: Array.from({ length: d }, (_, z) => ({ file: 0, frame: z })), width: w, height: h, depth: d,
    rowSpacingMm: 0.5, colSpacingMm: 0.5, sliceSpacingMm: 1, origin: [0, 0, 0], rowDir: [1, 0, 0], colDir: [0, 1, 0], normalDir: [0, 0, 1],
    needsDeshear: false, irregularSpacing: false, positions,
  };
  let t = performance.now();
  const packed = W.packStoredLayers(samples, layers, { contentKind: "volume" });
  const packStoredLayersMs = performance.now() - t;
  t = performance.now();
  const finished = W.finishVolume(samples, plan, layers, { targetMaxDim });
  const finishVolumeMs = performance.now() - t;
  const dims = (r) => `${r.width}x${r.height}x${r.depth}`;
  return { voxels: `${w}x${h}x${d}`, packStoredLayersMs, packedMB: packed.payload.length / 1048576, finishVolumeMs, finishTargetMaxDim: targetMaxDim, finished: dims(finished), finishedMB: finished.payload.length / 1048576 };
}

const handlers = {
  async index({ id, file }) { return index(id, file); },
  async indexFrames({ id, win }) { return indexFramesStage(id, win); },
  async exportFx({ id }) { return files.get(id).fx; },
  async attachFx({ id, fx }) { setFx(files.get(id), fx); return true; },
  async volumeWasm(msg) { return volumeWasm(msg); },
  async scanChunked({ id, win = 1 << 20 }) {
    const e = files.get(id); const file = e.file;
    let wOff = -1, wBuf = null, reads = 0;
    const get8 = (p) => { if (p < wOff || p + 8 > wOff + wBuf.length) { wBuf = new Uint8Array(frs.readAsArrayBuffer(file.slice(p, Math.min(file.size, p + win)))); wOff = p; reads++; } return wBuf.subarray(p - wOff, p - wOff + 8); };
    const t0 = performance.now();
    let p = e.info.pixelDataOffset + 12; wOff = -1; wBuf = new Uint8Array(0);
    const bot = get8(p); p += 8 + u32(bot, 4);
    let n = 0;
    for (;;) { if (p + 8 > file.size) break; const it = get8(p); if (u16(it, 2) === 0xe0dd) break; p += 8 + u32(it, 4); n++; }
    return { win, ms: performance.now() - t0, reads, fragments: n };
  },
  async attach({ id, file, info, frames, header }) { files.set(id, { file, info, frames, header }); return true; },
  async exportIndex({ id }) { const e = files.get(id); return { info: e.info, frames: e.frames, header: e.header }; },
  async readBench({ id, idxs, method, concurrency = 1 }) {
    const e = files.get(id);
    const lat = [];
    let bytes = 0;
    const t0 = performance.now();
    if (concurrency === 1) {
      for (const i of idxs) { const t = performance.now(); const b = await readFrame(e, i, method, id); lat.push(performance.now() - t); bytes += b.length; }
    } else {
      let k = 0;
      await Promise.all(Array.from({ length: concurrency }, async () => { while (k < idxs.length) { const i = idxs[k++]; const t = performance.now(); const b = await readFrame(e, i, method, id); lat.push(performance.now() - t); bytes += b.length; } }));
    }
    const total = performance.now() - t0;
    return { method, concurrency, ...stats(lat), totalMs: total, MBps: bytes / 1048576 / (total / 1000), avgKB: bytes / idxs.length / 1024 };
  },
  async opfsCopy({ id, name }) {
    const e = files.get(id);
    const root = await navigator.storage.getDirectory();
    const fh = await root.getFileHandle(name, { create: true });
    const old = opfs.get(id); if (old) old.handle.close();
    const handle = await fh.createSyncAccessHandle();
    handle.truncate(0);
    const t0 = performance.now();
    const CH = 16 * 1048576;
    for (let o = 0; o < e.file.size; o += CH) handle.write(new Uint8Array(frs.readAsArrayBuffer(e.file.slice(o, o + CH))), { at: o });
    handle.flush();
    const ms = performance.now() - t0;
    handle.close();
    opfs.delete(id);
    const est = await navigator.storage.estimate();
    return { ms, MBps: e.file.size / 1048576 / (ms / 1000), quotaGB: est.quota / 1e9, usageGB: est.usage / 1e9 };
  },
  async opfsReopen({ id, name }) {
    const root = await navigator.storage.getDirectory();
    const fh = await root.getFileHandle(name);
    const old = opfs.get(id); if (old && old.handle) old.handle.close();
    opfs.set(id, { handle: await fh.createSyncAccessHandle({ mode: "read-only" }), file: await fh.getFile() });
    return true;
  },
  async opfsClose() { for (const v of opfs.values()) v.handle && v.handle.close(); opfs.clear(); return true; },
  async opfsClear() { for (const v of opfs.values()) v.handle && v.handle.close(); opfs.clear(); const root = await navigator.storage.getDirectory(); for await (const [n] of root.entries()) await root.removeEntry(n); return true; },
  async decodeBench({ id, idxs, method }) {
    const e = files.get(id);
    const ranges = rangesFor(e, method);
    const bufs = idxs.map((i) => new Uint8Array(frs.readAsArrayBuffer(e.file.slice(ranges[2 * i], ranges[2 * i] + ranges[2 * i + 1]))));
    const lat = [];
    let outBytes = 0;
    for (const b of bufs) {
      const t = performance.now();
      const r = await decode(e, b, method);
      lat.push(performance.now() - t);
      if (r.close) { outBytes += (r.width || r.displayWidth) * (r.height || r.displayHeight) * 4; r.close(); } else outBytes += r.payload.length;
    }
    return { method, ...stats(lat), outMBperTile: outBytes / bufs.length / 1048576 };
  },
  // One tile/frame through read + decode, result transferred to the page.
  async job({ id, idx, read, method }) {
    const e = files.get(id);
    const t0 = performance.now();
    const b = await readFrame(e, idx, read, id, rangesFor(e, method));
    const t1 = performance.now();
    const r = await decode(e, b, method);
    const t2 = performance.now();
    if (r instanceof ImageBitmap || (typeof VideoFrame !== "undefined" && r instanceof VideoFrame)) return { value: { idx, image: r, readMs: t1 - t0, decodeMs: t2 - t1 }, transfer: [r] };
    const payload = r.payload;
    return { value: { idx, width: r.width, height: r.height, payload, readMs: t1 - t0, decodeMs: t2 - t1 }, transfer: [payload.buffer] };
  },
};

self.onmessage = async ({ data }) => {
  await ready;
  try {
    const r = await handlers[data.op](data);
    if (r && r.transfer) self.postMessage({ seq: data.seq, ok: true, value: r.value }, r.transfer);
    else self.postMessage({ seq: data.seq, ok: true, value: r });
  } catch (err) {
    self.postMessage({ seq: data.seq, ok: false, error: String(err && err.stack || err) });
  }
};

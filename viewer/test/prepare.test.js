// The headless preparer (src/prepare/; docs/viewer-host-contract.md 5 and 12) over in-memory files and in-process
// decode workers: what it plans, that run() gives exactly that, and that every asset holds, byte for byte, what the
// viewer's own source makes of the file. Real workers and OPFS: test/browser/prepare.spec.js.
// Run: cd viewer && node --test test/prepare.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const CORE = path.join(__dirname, "../src/core");
const HTJ2K = "1.2.840.10008.1.2.4.201";
const J2K = "1.2.840.10008.1.2.4.90";
const JPEG_LS = "1.2.840.10008.1.2.4.80";
const HEVC = "1.2.840.10008.1.2.4.107";
const JPIP = "1.2.840.10008.1.2.4.94"; // its pixels are behind a URL: no decoder
const DEFLATED = "1.2.840.10008.1.2.1.99";

let F, P, W, WR, Worker, X, J, wasm, local, withFinishedSize;

test.before(async () => {
  F = await import("./fixtures.mjs");
  wasm = await F.loadWasm();
  P = await import(path.join(__dirname, "../src/prepare/index.js"));
  W = await import(path.join(CORE, "decode/wasm-source.js"));
  WR = await import(path.join(CORE, "providers/worker-readable.js"));
  Worker = await import(path.join(CORE, "decode/decode-worker.js"));
  X = await import(path.join(CORE, "index/file-index.js"));
  J = await import(path.join(CORE, "index/dicom-json.js"));
  ({ withFinishedSize } = await import("../src/core/decode/volume-size.js"));
  local = F.makeLocalFixtures(wasm);
});

const LISTED = "complete";

// ---- a host ---------------------------------------------------------------------------------------------------------

const handlerOf = () => Worker.createDecodeHandler({ wasm, syncSource: WR.toSyncSource, readWhole: WR.readAll });
const workerOf = () => Worker.createInProcessWorker(handlerOf());

// The header a host gives: no File Meta, no Pixel Data, binary values over 32 bytes left out.
function headerOf(bytes) {
  const dicom = JSON.parse(wasm.readJson(bytes, { format: "standard", keyStyle: "hex" }));
  for (const [tag, element] of Object.entries(dicom)) {
    if (tag.startsWith("0002") || tag === "7FE00010") delete dicom[tag];
    else if (element.BulkDataURI) dicom[tag] = { vr: element.vr };
  }
  return dicom;
}

// A content for every file there is: no two of a test are the same one.
const contents = new Map();
const contentOf = (bytes) => contents.get(bytes) || contents.set(bytes, `c${contents.size}`).get(bytes);

// A study of `files` ({bytes, readable?, dicom?, state?}): its handle and what was asked of it.
function studyOf(files) {
  const entries = files.map((f, i) => {
    const flat = JSON.parse(wasm.readJson(f.bytes));
    const state = {
      sop: flat.SOPInstanceUID,
      series: flat.SeriesInstanceUID,
      sopClass: flat.SOPClassUID,
      transferSyntax: flat.TransferSyntaxUID,
      frames: Number(flat.NumberOfFrames) || 1,
      size: f.bytes.length,
      header: "ready",
      bytes: "complete",
      content: contentOf(f.bytes),
      headerContent: `h${i}`,
      ...f.state,
    };
    const readable = f.readable || { kind: "bytes", bytes: f.bytes };
    return { state, dicom: f.dicom || headerOf(f.bytes), readable, bytes: f.bytes };
  });
  const bySop = new Map(entries.map((e) => [e.state.sop, e]));
  const asked = { readable: [], headers: [], snapshots: 0 };
  const handle = {
    async snapshot() {
      asked.snapshots += 1;
      return { revision: 1, listing: "complete", instances: entries.map((e) => e.state) };
    },
    async *headers(sops) {
      asked.headers.push(...sops);
      for (const sop of sops) if (bySop.get(sop).dicom) yield { sop, dicom: bySop.get(sop).dicom };
    },
    async readable(sop) {
      asked.readable.push(sop);
      return bySop.get(sop).readable;
    },
  };
  const headers = entries.map((e) => ({ sop: e.state.sop, dicom: e.dicom }));
  return { entries, bySop, handle, asked, instances: entries.map((e) => e.state), headers };
}

const preparerOf = (t, opts = {}) => {
  const preparer = P.createPreparer({ workers: 2, createWorker: workerOf, ...opts });
  t.after(() => preparer.close());
  return preparer;
};

const planOf = (preparer, study) => preparer.plan(study.instances, study.headers, LISTED);
const byKind = (items, kind) => items.filter((i) => i.produces[0].key.kind === kind);
const keysOf = (items) => items.flatMap((i) => i.produces.map((p) => p.key));

// run() gives exactly what the item says: the keys in order, the sizes, the format; transferable, sharing nothing.
async function runs(preparer, item, study, opts = {}) {
  const assets = await preparer.run(item, { handle: study.handle, ...opts });
  assert.deepEqual(assets.map((a) => ({ key: a.key, bytes: a.bytes.byteLength })), item.produces);
  for (const asset of assets) {
    assert.equal(asset.format, preparer.formats()[asset.key.kind]);
    assert.ok(asset.bytes instanceof ArrayBuffer);
    assert.deepEqual(structuredClone(asset.meta), asset.meta);
    assert.deepEqual(JSON.parse(JSON.stringify(asset.meta)), asset.meta, "meta is JSON");
    assert.deepEqual(asset.from.map((f) => f.sop), item.needs);
    for (const f of asset.from) assert.equal(f.content, study.bySop.get(f.sop).state.content);
  }
  return assets;
}

async function sourceOf(t, files) {
  const source = W.createWasmSource({
    files: files.map((f, i) => new F.MemFile(f.bytes, f.path || f.name || `f${i}`)),
    workers: 2,
    createWorker: () => Worker.createInProcessWorker(Worker.createDecodeHandler(F.memEnv(wasm))),
    frameIndexCache: false,
  });
  t.after(() => source.close());
  const { patients } = await source.ready;
  source.selectPatient(patients[0].patientKey);
  return source;
}

const fileOf = (n) => local.find((f) => f.sop === `${F.STUDY_A1}.${n}`);
const transcoded = (file, ts) => ({ ...file, bytes: wasm.transcode(file.bytes, ts) });
const same = (a, b, what) => F.assertBytesEqual(new Uint8Array(a), new Uint8Array(b), what);

// ---- plan -----------------------------------------------------------------------------------------------------------

test("formats: a format by kind; a video is in none", (t) => {
  const formats = preparerOf(t).formats();
  assert.deepEqual(formats, { index: "index/1", thumb: "thumb/1", frames: "frames/1", volume: "volume/1" });
});

test("uncompressed frames are not planned, nor what decodes as fast as it reads", (t) => {
  const preparer = preparerOf(t);
  const planned = (...files) => {
    const study = studyOf(files);
    return byKind(planOf(preparer, study), "frames").length;
  };
  const multi = fileOf("2.1");
  assert.equal(planned(...local.filter((f) => f.study === F.STUDY_A1 && f.kind === "dicom")), 0);
  for (const ts of ["1.2.840.10008.1.2", "1.2.840.10008.1.2.1.98", DEFLATED, "1.2.840.10008.1.2.8.1"]) {
    assert.equal(planned(transcoded(multi, ts)), 0, ts);
  }
  for (const name of ["mr_rle.dcm", "sc_jpeg_baseline.dcm"]) {
    assert.equal(planned({ bytes: F.repoFile(name) }), 0, name);
  }
  for (const ts of [HTJ2K, J2K, JPEG_LS]) assert.equal(planned(transcoded(multi, ts)), 1, ts);
  assert.equal(planned({ bytes: F.repoFile("sc_jpeg_lossless.dcm") }), 1);
  // 12-bit grey JPEG extended, a still and a multi-frame (encoded by another toolkit: dcmnorm doesn't encode it).
  assert.equal(planned({ bytes: F.repoFile("jpeg_extended_12bit.dcm") }), 1);
  assert.equal(planned({ bytes: F.repoFile("ct_jpeg_extended_12bit_3f.dcm") }), 1);
  // An 8-bit colour JPEG cine (an ultrasound loop): its frames as the stack's RGBA8 layers. A still (sc_jpeg_baseline above)
  // and grey 8-bit JPEG are not stored.
  for (const ts of ["1.2.840.10008.1.2.4.50"]) {
    assert.equal(planned(F.colourClip(wasm, { frames: 4, rows: 32, cols: 48, ts })), 1, `colour cine ${ts}`);
    assert.equal(planned(transcoded(multi, ts)), 0, `grey ${ts}`);
  }
  // What the viewer doesn't draw from a texture, or not all at once.
  const overlaid = F.colourClip(wasm, { frames: 3, rows: 16, cols: 16, overlay: true, ts: HTJ2K });
  assert.equal(planned(overlaid), 0, "an overlay plane");
  const slide = F.syntheticSlide(wasm, { columns: 64, rows: 48, tile: 16, levels: [1, 2] });
  assert.equal(planned(...slide.map((f) => transcoded(f, HTJ2K))), 0, "a slide's tiles");
  assert.equal(planned({ ...multi, state: { transferSyntax: JPIP } }), 0, "no decoder");
  assert.equal(planned({ ...multi, state: { transferSyntax: HEVC } }), 0, "a video");
});

test("plan: what is left out and what is said of the rest", (t) => {
  const preparer = preparerOf(t);
  const multi = transcoded(fileOf("2.1"), HTJ2K);
  const study = studyOf([multi]);
  const items = planOf(preparer, study);
  assert.deepEqual(keysOf(items), [
    { kind: "index", uid: multi.series },
    { kind: "thumb", uid: multi.series, params: multi.sop },
    { kind: "frames", uid: multi.sop, params: "0+3" },
  ]);
  for (const item of items) {
    assert.deepEqual(item.needs, [multi.sop]);
    assert.ok(item.savesMs > 0);
  }
  assert.equal(byKind(items, "frames")[0].produces[0].bytes, 3 * 20 * 24 * 2);
  // The same of an iterable of {sop, dicom}, of a Map and of an object, and whatever the bytes' state is.
  const { sop } = study.instances[0];
  const { dicom } = study.headers[0];
  for (const headers of [new Map([[sop, dicom]]), { [sop]: dicom }, study.headers.values()]) {
    assert.deepEqual(preparer.plan(study.instances, headers, LISTED), items);
  }
  assert.deepEqual(preparer.plan([{ ...study.instances[0], bytes: "none" }], study.headers, LISTED), items);
  for (const bytes of ["removed", "failed"]) {
    assert.deepEqual(preparer.plan([{ ...study.instances[0], bytes }], study.headers, LISTED), []);
  }
  // Nothing is planned of an instance without its header, and no index of a series with one like that.
  assert.deepEqual(preparer.plan(study.instances, [], LISTED), []);
  const two = studyOf([multi, fileOf("1.1"), fileOf("1.2")]);
  const part = preparer.plan(two.instances, two.headers.slice(0, 2), LISTED);
  assert.deepEqual(keysOf(byKind(part, "index")), [{ kind: "index", uid: multi.series }]);
  // Nor one that couldn't say which header it was made of.
  const unnamed = [{ ...study.instances[0], headerContent: undefined }];
  assert.deepEqual(byKind(preparer.plan(unnamed, study.headers, LISTED), "index"), []);
});

test("plan: a structured report inside a Secondary Capture has no thumbnail, its picture alone has", (t) => {
  const preparer = preparerOf(t);
  const file = fileOf("1.1");
  const study = studyOf([file]);
  const [state] = study.instances;
  const [{ dicom }] = study.headers;
  const thumbs = (more) => byKind(preparer.plan([{ ...state, sopClass: "1.2.840.10008.5.1.4.1.1.7" }], { [state.sop]: { ...dicom, ...more } }, LISTED), "thumb").length;
  const content = { "0040A730": { vr: "SQ", Value: [{ "0040A040": { vr: "CS", Value: ["TEXT"] } }] } };
  assert.equal(thumbs({}), 1);
  assert.equal(thumbs({ "0040A040": { vr: "CS", Value: ["CONTAINER"] }, ...content }), 0);
  assert.equal(thumbs({ "0040A040": { vr: "CS", Value: ["CONTAINER"] } }), 1);
});

test("plan: the pictures of the series list are the ones its thumbnails are asked for", async (t) => {
  const S = require("../src/viewer/study-store.js");
  const preparer = preparerOf(t);
  const base = fileOf("1.1");
  // Images of one series: [InstanceNumber, what else].
  const seriesOf = (list) => list.map(([number, more = {}], i) => {
    const read = wasm.datasetRead(base.bytes);
    const doc = { ...read };
    const set = (tag, vr, value) => {
      doc.dataset = [...doc.dataset.filter((e) => e.tag !== tag), { tag, vr, value }].sort((a, b) => a.tag - b.tag);
    };
    set(0x00080018, "UI", `${base.series}.${50 + i}`);
    set(0x00200013, "IS", String(number));
    if (more.view) set(0x00185101, "CS", more.view);
    if (more.side) set(0x00200062, "CS", more.side);
    if (more.frames) {
      set(0x00280008, "IS", String(more.frames));
      set(0x7fe00010, "OW", new Uint8Array(32 * 32 * 2 * more.frames));
    }
    return { bytes: wasm.datasetWrite(doc, { bulkDataSource: base.bytes }), path: `T/${i}`, kind: "dicom" };
  });
  const slide = { columns: 64, rows: 48, tile: 16, levels: [1, 2] };
  const [rightCC, leftCC] = ["R", "L"].map((side) => ({ side, view: "CC" }));
  const macro = { columns: 256, rows: 192, tile: 64, levels: [1], extras: ["LABEL", "OVERVIEW"] };
  const cases = {
    stack: seriesOf([[3], [1], [2]]),
    clips: seriesOf([[2, { frames: 2 }], [1], [3, { frames: 3 }]]),
    views: seriesOf([[1, rightCC], [4, leftCC], [2, leftCC], [3]]),
    "views and clips": seriesOf([[1, { ...rightCC, frames: 2 }], [2, leftCC], [3, rightCC]]),
    "one clip": seriesOf([[1, { frames: 2 }]]),
    slide: F.syntheticSlide(wasm, { ...slide, extras: ["LABEL", "OVERVIEW"] }),
    "slide whose overview is the smallest": F.syntheticSlide(wasm, macro),
    "slide with a thumbnail": F.syntheticSlide(wasm, { ...slide, thumbnail: true, extras: ["OVERVIEW"] }),
  };
  for (const [name, files] of Object.entries(cases)) {
    const study = studyOf(files);
    const source = await sourceOf(t, files);
    const { metadata } = await source.wsRequest("studies.metadata", { studyInstanceUID: source.studies()[0].studyUid });
    const asked = S.buildSeriesList(metadata).map((s) => s.representative.sopInstanceUID).sort();
    const thumbs = byKind(planOf(preparer, study), "thumb").map((i) => i.produces[0].key.params).sort();
    assert.deepEqual(thumbs, asked, name);
  }
});

// ---- frames ---------------------------------------------------------------------------------------------------------

// Every way a frame decodes, as the worker does it: [name, bytes].
function frameFiles() {
  const multi = fileOf("2.1").bytes;
  const colour = F.colourClip(wasm, { frames: 3, rows: 32, cols: 40 }).bytes;
  const enhanced = { frames: 4, rows: 24, cols: 20 };
  const out = [];
  for (const { uid, canEncodePixelData } of wasm.listTransferSyntaxes()) {
    if (!canEncodePixelData || uid.startsWith("1.2.840.10008.1.2.4.10")) continue;
    for (const [what, bytes] of [["grey", multi], ["colour", colour]]) {
      try {
        out.push([`${what} ${uid}`, wasm.transcode(bytes, uid)]);
      } catch {
        // This build doesn't encode it: the repo's own files have it.
      }
    }
  }
  out.push(["per-frame rescale", F.enhancedVolume(wasm, { ...enhanced, ts: HTJ2K, slopes: [1, 2] }).bytes]);
  out.push(["per-frame window", F.perFrameWindows(wasm, { frames: 5, rows: 8, cols: 16, ts: HTJ2K }).bytes]);
  out.push(["no window", F.perFrameWindows(wasm, { frames: 5, rows: 8, cols: 16, ts: HTJ2K, windows: false }).bytes]);
  const names = ["sc_jpeg_lossless", "dx2", "wsi_ybr", "mr_jpegls_lossless", "modality_lut_sequence", "ct", "jpeg_extended_12bit", "ct_jpeg_extended_12bit_3f"];
  for (const name of names) out.push([name, F.repoFile(`${name}.dcm`)]);
  return out;
}

test("frames: the samples and the texture of the file's own decode, byte for byte, for every syntax", async (t) => {
  const preparer = preparerOf(t);
  const direct = Worker.createDecodeHandler(F.memEnv(wasm));
  const Jobs = await import(path.join(CORE, "decode/frame-jobs.js"));
  const seen = new Set();
  const routes = new Set();
  for (const [name, bytes] of frameFiles()) {
    const study = studyOf([{ bytes }]);
    const [state] = study.instances;
    const readable = { kind: "bytes", bytes };
    const { result: [record] } = await direct.handle("header", { items: [{ id: "0", path: "p", readable }] });
    for (const item of byKind(planOf(preparer, study), "frames")) {
      for (const asset of await runs(preparer, item, study)) {
        for (let k = asset.meta.first; k < asset.meta.first + asset.meta.count; k += 1) {
          const message = Jobs.frameMessage({ ...record, readable }, k, { output: "texture", icc: "apply" });
          const { result } = await direct.handle("frame", message);
          const [offset, length] = P.frameRange(asset.meta, k);
          const { values } = record.frameIndex;
          const read = P.decodeFrame(asset.meta, k, asset.bytes.slice(offset, offset + length), { values });
          const expected = Jobs.asRgba(result);
          same(read.dataBytes, expected.dataBytes, `${name}, frame ${k}`);
          const size = expected.dataBytes.length;
          const payload = { sampleFormat: expected.sampleFormat, payloadBytesRaw: size, payloadBytesStored: size };
          assert.deepEqual(read.texture, { ...expected.texture, ...payload }, name);
          for (const key of ["frameIndex", "width", "height", "sampleFormat", "storedMin", "storedMax"]) {
            assert.deepEqual(read[key], expected[key], `${name}: ${key}`);
          }
          routes.add(read.route);
          seen.add(state.transferSyntax);
        }
      }
    }
  }
  assert.deepEqual([...routes].sort(), ["legacy", "prepared"]);
  for (const n of [201, 90, 80, 203, 91, 81, 70, 50, 51]) assert.ok(seen.has(`1.2.840.10008.1.2.4.${n}`), String(n));
});

// An instance of `frames` HTJ2K frames of 1024x1024 (2 MiB each: 8 to a slab), and a worker that gives blank ones.
function longInstance(frames) {
  const bytes = F.enhancedVolume(wasm, { frames: 2, rows: 16, cols: 16, ts: HTJ2K }).bytes;
  const study = studyOf([{ bytes, state: { frames } }]);
  const dicom = study.headers[0].dicom;
  dicom["00280008"] = { vr: "IS", Value: [frames] };
  dicom["00280010"] = dicom["00280011"] = { vr: "US", Value: [1024] };
  return study;
}

const blank = (rows, cols, value) => new Uint8Array(new Uint16Array(rows * cols).fill(value).buffer);

// A worker over `answer(op, msg)`: a result, an Error to fail with, or nothing: it hangs. `start()` is the same for
// what it is asked first, whether it is there.
function scripted(answer, log = [], start = () => ({ videoSyntaxes: [] })) {
  return () => {
    const listeners = { message: [], error: [], messageerror: [] };
    const worker = {
      ended: false,
      ops: [],
      postMessage(msg) {
        const isStart = msg.op === "hello";
        if (!isStart) worker.ops.push(msg.op);
        Promise.resolve(isStart ? start(worker) : answer(msg.op, msg, worker)).then((result) => {
          if (worker.ended || result === undefined) return;
          const failed = result instanceof Error && { code: result.code || null, message: result.message };
          const data = failed ? { id: msg.id, ok: false, error: failed } : { id: msg.id, ok: true, result };
          listeners.message.forEach((fn) => fn({ data }));
        });
      },
      addEventListener: (type, fn) => listeners[type].push(fn),
      terminate: () => (worker.ended = true),
      breaks: (message) => listeners.error.forEach((fn) => fn({ message })),
    };
    log.push(worker);
    return worker;
  };
}

const framesAnswer = (more = {}) => (op, msg) => {
  if (op === "header") return [{ id: msg.items[0].id, kind: "dicom", metadata: {}, frameIndex: null }];
  const { frameIndex } = msg;
  const dataBytes = blank(1024, 1024, frameIndex);
  const shape = { width: 1024, height: 1024, sampleFormat: "uint16", storedMin: 0, storedMax: 0 };
  return { frameIndex, route: "wasm", ...shape, dataBytes, ...more };
};

test("frames: slabs of a fixed stride; one frame is read by itself; part of an item finishes it", async (t) => {
  const preparer = preparerOf(t, { createWorker: scripted(framesAnswer()) });
  const study = longInstance(44);
  const items = byKind(planOf(preparer, study), "frames");
  const params = items.map((i) => i.produces.map((p) => p.key.params));
  assert.deepEqual(params, [["0+8", "8+8", "16+8", "24+8"], ["32+8", "40+4"]]);
  assert.deepEqual(P.slabsOf(44, 2 << 20).map((s) => s.join("+")), params.flat(), "what the viewer asks for");
  for (const item of items) for (const p of item.produces) assert.ok(p.bytes <= P.FRAMES_SLAB_BYTES);
  // The run of before left two of the four: the rest is asked for by itself.
  const left = { ...items[0], produces: items[0].produces.slice(2) };
  const [, last] = await runs(preparer, left, study);
  assert.deepEqual(P.slabOf(last.key), [24, 8]);
  const [offset, length] = P.frameRange(last.meta, 29);
  assert.deepEqual([offset, length], [5 * (2 << 20), 2 << 20]);
  const values = { slope: 1, intercept: 0 };
  const frame = P.decodeFrame(last.meta, 29, last.bytes.slice(offset, offset + length), { values });
  same(frame.dataBytes, blank(1024, 1024, 29), "frame 29 alone");
  assert.throws(() => P.frameRange(last.meta, 32), /not in this slab/);
  assert.throws(() => P.decodeFrame(last.meta, 29, last.bytes), /has 2097152 bytes/);
});

// ---- thumb, volume, index -------------------------------------------------------------------------------------------

test("thumb: the JPEG the viewer's series list gets for the same picture", async (t) => {
  const preparer = preparerOf(t);
  const overlaid = F.colourClip(wasm, { frames: 2, rows: 40, cols: 90, overlay: true });
  const files = [fileOf("1.1"), transcoded(fileOf("2.1"), J2K), fileOf("3.1"), overlaid];
  for (const file of files) {
    const study = studyOf([file]);
    const source = await sourceOf(t, [file]);
    const [item] = byKind(planOf(preparer, study), "thumb");
    const [asset] = await runs(preparer, item, study);
    const asked = await source.wsRequest("studies.render", {
      studyInstanceUID: file.study,
      sopInstanceUID: file.sop,
      frameIndex: 0,
      format: "jpeg",
      viewportWidth: 220,
      viewportHeight: 120,
    });
    const thumb = P.decodeThumb(asset.meta, asset.bytes);
    assert.deepEqual([thumb.mimeType, thumb.width, thumb.height], [asked.mimeType, asked.width, asked.height]);
    same(thumb.dataBytes, asked.dataBytes, file.sop);
  }
});

// Single-image files of one tilted stack; `uidOf(i)`: the Series Instance UID in file i, `more(i)`: other elements.
function tiltedSlices(count, { uidOf = () => fileOf("1.1").series, more = () => ({}) } = {}) {
  const { bytes } = fileOf("1.1");
  const base = wasm.datasetRead(bytes);
  return Array.from({ length: count }, (_, i) => {
    const document = { ...base, dataset: base.dataset.map((e) => ({ ...e })) };
    const values = {
      [0x00080018]: `${fileOf("1.1").series}.${20 + i}`,
      [0x0020000e]: uidOf(i),
      [0x00200013]: String(i + 1),
      [0x00200032]: ["-40", String(-40 + i), String(2.5 * i)],
      ...more(i),
    };
    for (const element of document.dataset) if (element.tag in values) element.value = values[element.tag];
    const written = wasm.datasetWrite(document, { bulkDataSource: bytes });
    return { bytes: written, path: `S/${i}`, study: F.STUDY_A1, series: uidOf(i) };
  });
}

test("volume: only one that isn't its frames in order, with the viewer's own bytes", async (t) => {
  const preparer = preparerOf(t);
  const shape = { frames: 10, rows: 24, cols: 20 };
  const plain = [{ ts: HTJ2K }, { slopes: [1, 2] }, { rgb: true, tilt: 20 }]
    .map((more) => F.enhancedVolume(wasm, { ...shape, ...more }));
  for (const file of plain) {
    const study = studyOf([file]);
    assert.deepEqual(byKind(planOf(preparer, study), "volume"), []);
  }
  const zs = [0, 1, 2, 3, 4.5, 5.5, 6.5, 8, 9, 10];
  const cases = {
    tilted: { ...shape, tilt: 20 },
    "tilted, compressed, mixed rescale": { ...shape, tilt: 20, ts: HTJ2K, slopes: [1, 2] },
    irregular: { ...shape, zs, ts: J2K },
    downsampled: { frames: 3, rows: 8, cols: 2100 },
    "tilted and downsampled": { frames: 3, rows: 8, cols: 2100, tilt: 20 },
  };
  for (const [name, opts] of Object.entries(cases)) {
    const file = F.enhancedVolume(wasm, opts);
    const study = studyOf([file]);
    const items = byKind(planOf(preparer, study), "volume");
    assert.equal(items.length, 1, name);
    const [asset] = await runs(preparer, items[0], study);
    const downsampled = name.includes("downsampled");
    assert.deepEqual(asset.key, { kind: "volume", uid: file.series, ...(downsampled ? { params: "2048" } : {}) });
    const source = await sourceOf(t, [file]);
    const of = { studyInstanceUID: file.study, seriesInstanceUID: file.series };
    const asked = await source.wsRequest("studies.mprVolumeTexture", { ...of, targetMaxDim: 2048 });
    const volume = P.decodeVolume(asset.meta, asset.bytes);
    assert.deepEqual(volume.texture, JSON.parse(JSON.stringify(asked.texture)), name);
    same(volume.dataBytes, asked.dataBytes, name);
  }
  // Single images, one file each: the tilt is in their positions.
  const slices = tiltedSlices(5);
  const study = studyOf(slices);
  const [item] = byKind(planOf(preparer, study), "volume");
  const [asset] = await runs(preparer, item, study);
  const source = await sourceOf(t, slices);
  const of = { studyInstanceUID: F.STUDY_A1, seriesInstanceUID: slices[0].series };
  const asked = await source.wsRequest("studies.mprVolumeTexture", { ...of, targetMaxDim: 2048 });
  same(asset.bytes, asked.dataBytes, "single images");
  // Over the viewer's limit there is none to prepare.
  const small = preparerOf(t, { maxVolumeBytes: 1000 });
  assert.deepEqual(byKind(small.plan(study.instances, study.headers, LISTED), "volume"), []);
});

test("volume asked for MPR (`volumes`): also one that is its frames in order, with the viewer's own bytes", async (t) => {
  const preparer = preparerOf(t);
  const shape = { frames: 10, rows: 24, cols: 20 };
  const cases = {
    "a multi-frame object": [F.enhancedVolume(wasm, { ...shape, ts: HTJ2K })],
    "a rescale for each frame": [F.enhancedVolume(wasm, { ...shape, slopes: [1, 2] })],
    "single images, uncompressed": F.gridStack(wasm, {}),
    "single images, JPEG 2000": F.gridStack(wasm, {}).map((f) => ({ ...f, bytes: wasm.transcode(f.bytes, J2K) })),
  };
  for (const [name, files] of Object.entries(cases)) {
    const study = studyOf(files);
    const series = study.instances[0].series;
    assert.deepEqual(byKind(planOf(preparer, study), "volume"), [], `${name}: not unless asked`);
    assert.deepEqual(byKind(preparer.plan(study.instances, study.headers, LISTED, { volumes: ["another"] }), "volume"), [], name);
    assert.deepEqual(byKind(preparer.plan(study.instances, study.headers, LISTED, { volumes: "all" }), "volume"), [], name);
    for (const volumes of ["mpr", [series], new Set([series])]) {
      const items = byKind(preparer.plan(study.instances, study.headers, LISTED, { volumes }), "volume");
      assert.equal(items.length, 1, `${name}: ${JSON.stringify([...[].concat(volumes)])}`);
    }
    // Not from a partial listing, as any volume.
    assert.deepEqual(byKind(preparer.plan(study.instances, study.headers, "partial", { volumes: "mpr" }), "volume"), [], name);
    const [item] = byKind(preparer.plan(study.instances, study.headers, LISTED, { volumes: "mpr" }), "volume");
    const [asset] = await runs(preparer, item, study);
    assert.deepEqual(asset.key, { kind: "volume", uid: series }, name);
    assert.equal(asset.format, "volume/1");
    assert.ok(item.memoryBytes >= 2 * item.produces[0].bytes && item.memoryBytes < 4 * item.produces[0].bytes + 64 * 1024 * 1024, name);
    const source = await sourceOf(t, files);
    const of = { studyInstanceUID: JSON.parse(wasm.readJson(files[0].bytes)).StudyInstanceUID, seriesInstanceUID: series };
    const asked = await source.wsRequest("studies.mprVolumeTexture", { ...of, targetMaxDim: 2048 });
    const volume = P.decodeVolume(asset.meta, asset.bytes);
    assert.deepEqual(volume.texture, JSON.parse(JSON.stringify(asked.texture)), name);
    const askedBytes = asked.dataParts ? Buffer.concat(asked.dataParts.map((p) => Buffer.from(p.buffer, p.byteOffset, p.byteLength))) : asked.dataBytes;
    same(volume.dataBytes, askedBytes, name);
    assert.deepEqual([volume.texture.width, volume.texture.height, volume.texture.depth], [item.size.width, item.size.height, item.size.depth], name);
  }
  // A tilted one is planned as before, asked for or not: one asset, the same.
  const tilted = studyOf([F.enhancedVolume(wasm, { ...shape, tilt: 20 })]);
  assert.deepEqual(byKind(preparer.plan(tilted.instances, tilted.headers, LISTED, { volumes: "mpr" }), "volume"), byKind(planOf(preparer, tilted), "volume"));
  // An inverted one (MONOCHROME1): the viewer never takes it, so none is planned for MPR.
  const inverted = studyOf(F.gridStack(wasm, {}).map((f) => {
    const dicom = headerOf(f.bytes);
    return { ...f, dicom: { ...dicom, "00280004": { vr: "CS", Value: ["MONOCHROME1"] } } };
  }));
  assert.deepEqual(byKind(preparer.plan(inverted.instances, inverted.headers, LISTED, { volumes: "mpr" }), "volume"), []);
  // Over the viewer's limit there is none, asked for or not.
  const small = preparerOf(t, { maxVolumeBytes: 1000 });
  const grid = studyOf(F.gridStack(wasm, {}));
  assert.deepEqual(byKind(small.plan(grid.instances, grid.headers, LISTED, { volumes: "mpr" }), "volume"), []);
});

test("index: the header pass's answer with the host's header, the volume's plan, the slide's layout", async (t) => {
  const preparer = preparerOf(t);
  const direct = Worker.createDecodeHandler(F.memEnv(wasm));
  const tiles = { columns: 64, rows: 48, tile: 16, levels: [1, 2] };
  const groups = [
    [fileOf("1.1"), fileOf("1.2"), fileOf("1.3")],
    [transcoded(fileOf("2.1"), HTJ2K)],
    [fileOf("4.1")],
    [fileOf("5.1")],
    [F.enhancedVolume(wasm, { frames: 10, rows: 24, cols: 20, tilt: 20, ts: HTJ2K, slopes: [1, 2] })],
    F.syntheticSlide(wasm, { ...tiles, extras: ["LABEL"], sparseHoles: [[0, 0]] }),
    [{ bytes: F.repoFile("ct.dcm") }],
    [{ bytes: F.repoFile("deflated.dcm") }],
  ];
  for (const files of groups) {
    const study = studyOf(files);
    study.entries[0].dicom["00100010"] = { vr: "PN", Value: [{ Alphabetic: "SYNTHETIC^CORRECTED" }] };
    const [item] = byKind(planOf(preparer, study), "index");
    const [asset] = await runs(preparer, item, study);
    for (const f of asset.from) assert.equal(f.headerContent, study.bySop.get(f.sop).state.headerContent);
    const index = P.decodeIndex(asset.meta, asset.bytes);
    assert.equal(index.series, study.instances[0].series);
    const sorted = [...study.entries].sort((a, b) => (`${a.state.sop}.dcm` < `${b.state.sop}.dcm` ? -1 : 1));
    const items = sorted.map(({ state: { sop }, dicom, bytes }) =>
      ({ id: sop, path: sop, readable: { kind: "bytes", bytes }, dicom }));
    const { result } = await direct.handle("header", { items });
    const asJson = (r) => JSON.parse(JSON.stringify({ ...r, frameIndexFrom: null, frameIndex: null }));
    assert.deepEqual(
      index.instances.map((i) => ({ ...i, frameIndexFrom: null })),
      result.map((r) => ({ ...asJson(r), frameIndex: r.frameIndex }))
    );
    const first = index.instances.find((i) => i.id === study.entries[0].state.sop);
    assert.equal(first.metadata.PatientName, "SYNTHETIC^CORRECTED");
    const headers = result.map((r, i) =>
      (r.frameIndex ? sorted[i].bytes.subarray(0, r.frameIndex.pixelDataOffset) : sorted[i].bytes));
    let plan = null;
    const isGrey = ({ metadata }) => Number(metadata.SamplesPerPixel) === 1 && Number(metadata.Rows) > 0;
    if (result.every(isGrey) && result.reduce((n, r) => n + r.facts.frames, 0) > 1) {
      try {
        plan = withFinishedSize(wasm, wasm.planVolume(headers));
      } catch {
        // No volume.
      }
    }
    assert.deepEqual(index.volumePlan, plan && { sops: sorted.map((e) => e.state.sop), plan });
    const slide = study.instances[0].sopClass === "1.2.840.10008.5.1.4.1.1.77.1.6";
    const sopByInputIndex = sorted.map((e) => e.state.sop);
    assert.deepEqual(index.slide, slide ? { layout: wasm.describeWsiLayout(headers), sopByInputIndex } : null);
    // The padding is there for the size to be known, not to be stored for nothing.
    const used = asset.meta.json + 8 * asset.meta.numbers;
    assert.ok(asset.bytes.byteLength < 2 * used + 16384, `${asset.bytes.byteLength} bytes for ${used}`);
  }
});

test("index: a damaged file is named in it and the others are there", async (t) => {
  const preparer = preparerOf(t);
  const [good, bad] = [fileOf("1.1"), fileOf("1.2")];
  const study = studyOf([good, { ...bad, dicom: headerOf(bad.bytes) }]);
  study.bySop.get(bad.sop).readable = { kind: "bytes", bytes: bad.bytes.subarray(0, bad.bytes.length - 600) };
  const [item] = byKind(planOf(preparer, study), "index");
  const [asset] = await runs(preparer, item, study);
  const { instances } = P.decodeIndex(asset.meta, asset.bytes);
  const kinds = instances.map((i) => [i.id, i.kind, i.reason]);
  assert.deepEqual(kinds, [[good.sop, "dicom", undefined], [bad.sop, "unreadable", "truncated"]]);
});

// ---- privacy --------------------------------------------------------------------------------------------------------

test("patient, study and series attributes are in no asset but the index, which names their header", async (t) => {
  const preparer = preparerOf(t);
  const tilted = F.enhancedVolume(wasm, { frames: 10, rows: 24, cols: 20, tilt: 20, ts: HTJ2K });
  const files = [tilted, transcoded(fileOf("2.1"), HTJ2K), { bytes: F.repoFile("dx2.dcm") }];
  const seen = new Set();
  for (const file of files) {
    const study = studyOf([file]);
    const { flat } = J.flatFromDicomJson(wasm, study.headers[0].dicom);
    const secrets = [
      "PatientName", "PatientID", "PatientBirthDate", "StudyDate", "StudyDescription", "SeriesDescription",
      "AccessionNumber", "StudyInstanceUID", "Manufacturer", "InstitutionName",
    ]
      .map((key) => flat[key]).filter((value) => typeof value === "string" && value.length > 4);
    assert.ok(secrets.length >= 2);
    for (const item of planOf(preparer, study)) {
      const { kind, uid } = item.produces[0].key;
      for (const asset of await runs(preparer, item, study)) {
        seen.add(kind);
        // A series' own UID is in the key of what is of a series, and starts with its study's here.
        const names = JSON.stringify({ meta: asset.meta, from: asset.from });
        const text = `${names}${Buffer.from(asset.bytes).toString("latin1")}`.replaceAll(uid, "");
        const found = secrets.filter((secret) => text.replaceAll(/"sop":"[^"]*"/g, "").includes(secret));
        if (kind === "index") assert.deepEqual(found, secrets);
        else assert.deepEqual(found, [], kind);
        assert.deepEqual(asset.from.map((f) => "headerContent" in f), asset.from.map(() => kind === "index"), kind);
      }
    }
  }
  assert.deepEqual([...seen].sort(), ["frames", "index", "thumb", "volume"]);
});

// ---- running --------------------------------------------------------------------------------------------------------

test("an asset names the content it was made of: the plan's, or the snapshot's if the plan had none", async (t) => {
  const preparer = preparerOf(t);
  const file = transcoded(fileOf("2.1"), HTJ2K);
  const study = studyOf([file]);
  const early = study.instances.map((i) => ({ ...i, content: undefined, bytes: "none" }));
  const items = preparer.plan(early, study.headers, LISTED);
  for (const item of items) await runs(preparer, item, study);
  assert.equal(study.asked.snapshots, items.length);
  // Planned, then the file changed: the asset says the old content, and the host drops it.
  const [item] = byKind(planOf(preparer, study), "frames");
  study.instances[0].content = "other";
  const [asset] = await preparer.run(item, { handle: study.handle });
  assert.deepEqual(asset.from, [{ sop: file.sop, content: contentOf(file.bytes) }]);
});

test("a file's header is read once for all the items that need it", async (t) => {
  const log = [];
  const preparer = preparerOf(t, { workers: 4, createWorker: scripted(framesAnswer(), log) });
  const study = longInstance(44);
  const items = byKind(planOf(preparer, study), "frames");
  await Promise.all(items.map((item) => preparer.run(item, { handle: study.handle })));
  assert.equal(log.flatMap((w) => w.ops).filter((op) => op === "header").length, 1);
});

test("a header read that is abandoned doesn't take the next one's place from it", async (t) => {
  // Between the abort and the end of the first read there are some microtasks: the next one may begin in any of them.
  for (let wait = 0; wait < 30; wait += 1) {
    const log = [];
    const preparer = preparerOf(t, { workers: 4, createWorker: scripted(() => undefined, log) });
    const study = longInstance(16);
    const [item] = byKind(planOf(preparer, study), "frames");
    const readable = study.handle.readable.bind(study.handle);
    const run = (opts) => preparer.run(item, { handle: study.handle, ...opts }).catch((error) => error.message);
    const headers = () => log.flatMap((w) => w.ops).length;
    const controller = new AbortController();
    const first = run({ signal: controller.signal });
    await turns();
    let release;
    study.handle.readable = (sop) => new Promise((resolve) => (release = () => resolve(readable(sop))));
    const second = run();
    await turns();
    controller.abort(new Error("stopped"));
    for (let i = 0; i < wait; i += 1) await null;
    release();
    await turns();
    assert.equal(await first, "stopped");
    const asked = headers();
    study.handle.readable = readable;
    const third = run();
    await turns();
    assert.equal(headers(), asked, `the third waits for the second's, begun ${wait} microtasks after the abort`);
    preparer.close();
    await Promise.all([second, third]);
  }
});

test("pending, failed storage and a damaged file each keep their code", async (t) => {
  const preparer = preparerOf(t);
  const file = F.enhancedVolume(wasm, { frames: 6, rows: 24, cols: 20, tilt: 20, ts: HTJ2K });
  const handleTo = (entry) => ({
    name: "f", isSameEntry: async () => false,
    createSyncAccessHandle: async () => {
      if (entry.fails) throw new Error("locked");
      const read = (out, { at }) => {
        const part = entry.bytes.subarray(at, at + out.length);
        out.set(part);
        return part.length;
      };
      return { getSize: () => entry.bytes.length, close() {}, read };
    },
  });
  const fileSize = file.bytes.length;
  const parts = (entry, length = fileSize) =>
    ({ kind: "parts", size: fileSize, parts: [{ at: 0, handle: handleTo(entry), offset: 0, length }] });
  const isDamaged = (e) => e.code === "DV_DATA_DAMAGED";
  const isPending = (e) => e.code === "DV_DATA_PENDING" && e.needBytes > 700;
  const holed = file.bytes.slice();
  holed.fill(0x55, file.bytes.length - 200, file.bytes.length - 20);
  const cases = [
    ["pending", parts({ bytes: file.bytes.subarray(0, 700) }, 700), isPending],
    ["storage", parts({ bytes: file.bytes, fails: true }), (e) => e.code === "DV_STORAGE_FAILED"],
    ["cut short", { kind: "bytes", bytes: file.bytes.subarray(0, fileSize - 300) }, isDamaged],
    ["not DICOM", { kind: "bytes", bytes: new Uint8Array(2000).fill(7) }, isDamaged],
  ];
  for (const [name, readable, ok] of cases) {
    const study = studyOf([file]);
    study.entries[0].readable = readable;
    for (const item of planOf(preparer, study)) {
      const { kind } = item.produces[0].key;
      const run = preparer.run(item, { handle: study.handle });
      if (kind === "index" && /cut|not/.test(name)) {
        const [asset] = await run;
        assert.equal(P.decodeIndex(asset.meta, asset.bytes).instances[0].kind, "unreadable");
      } else await assert.rejects(run, ok, `${name}: ${kind}`);
    }
  }
  // Where it ends in the middle of the frames, those that are there are no use to a slab; the rest arrives: it's made.
  const study = studyOf([file]);
  const items = planOf(preparer, study);
  study.entries[0].readable = parts({ bytes: file.bytes }, file.bytes.length - 400);
  await assert.rejects(preparer.run(byKind(items, "frames")[0], { handle: study.handle }), { code: "DV_DATA_PENDING" });
  study.entries[0].readable = parts({ bytes: file.bytes });
  for (const item of items) await runs(preparer, item, study);
});

test("a frame that isn't where the index says: the file is scanned once, then it is damaged", async (t) => {
  const spanInvalid = () => Object.assign(new Error("bad frame span"), { code: "FRAME_SPAN_INVALID" });
  for (const heals of [true, false]) {
    let scans = 0;
    const answer = framesAnswer();
    const preparer = preparerOf(t, {
      createWorker: scripted((op, msg) => {
        if (op === "header" && msg.useOffsetTables === false) scans += 1;
        return op === "frame" && (!heals || !scans) ? spanInvalid() : answer(op, msg);
      }),
    });
    const study = longInstance(8);
    const [item] = byKind(planOf(preparer, study), "frames");
    if (heals) await runs(preparer, item, study);
    else await assert.rejects(preparer.run(item, { handle: study.handle }), { code: "DV_DATA_DAMAGED" });
    assert.equal(scans, 1);
  }
});

// ---- abandoned, stuck, limits ---------------------------------------------------------------------------------------

const turns = async (n = 5) => {
  for (let i = 0; i < n; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

test("a run is abandoned at any point, at once, with the signal's reason; the next one is not held up", async (t) => {
  const answer = framesAnswer();
  for (const stop of ["before", "readable", "header", "frame 0", "frame 9", "headers"]) {
    const controller = new AbortController();
    const reason = new Error(`stopped at ${stop}`);
    let hang = true;
    const at = (point) => {
      if (!hang || point !== stop) return false;
      hang = false;
      setImmediate(() => controller.abort(reason));
      return true;
    };
    const log = [];
    const late = (op, msg) => new Promise((resolve) => setTimeout(resolve, 30, answer(op, msg)));
    const reply = (op, msg) => (at(op === "frame" ? `frame ${msg.frameIndex}` : op) ? late : answer)(op, msg);
    const preparer = preparerOf(t, { workers: 2, createWorker: scripted(reply, log) });
    const study = longInstance(16);
    const items = planOf(preparer, study);
    const item = byKind(items, stop === "headers" ? "index" : "frames")[0];
    const { readable, headers } = study.handle;
    const never = new Promise(() => {});
    const silent = { [Symbol.asyncIterator]: () => ({ next: () => never }) };
    study.handle.readable = (sop) => (at("readable") ? never : readable(sop));
    study.handle.headers = (sops) => (at("headers") ? silent : headers(sops));
    if (stop === "before") {
      controller.abort(reason);
      await assert.rejects(preparer.run(item, { handle: study.handle, signal: controller.signal }), reason);
      assert.equal(log.length, 0);
      continue;
    }
    await assert.rejects(preparer.run(item, { handle: study.handle, signal: controller.signal }), reason);
    const asked = log.flatMap((w) => w.ops).length;
    await turns();
    assert.equal(log.flatMap((w) => w.ops).length, asked, `${stop}: nothing more is started`);
    await runs(preparer, byKind(items, "frames")[0], study);
  }
});

test("a volume that is abandoned while it is resampled ends that worker: it would go on for long", async (t) => {
  const log = [];
  let hang = true;
  let reached;
  const atFinish = new Promise((resolve) => (reached = resolve));
  const preparer = preparerOf(t, {
    workers: 1,
    createWorker() {
      const worker = workerOf();
      const { postMessage, terminate } = worker;
      log.push({ ended: false });
      const entry = log[log.length - 1];
      worker.postMessage = (msg, transfer) => {
        if (msg.op === "volumeFinish" && hang) reached();
        else postMessage.call(worker, msg, transfer);
      };
      worker.terminate = () => ((entry.ended = true), terminate.call(worker));
      return worker;
    },
  });
  const study = studyOf([F.enhancedVolume(wasm, { frames: 10, rows: 24, cols: 20, tilt: 20 })]);
  const [item] = byKind(planOf(preparer, study), "volume");
  const controller = new AbortController();
  const { signal } = controller;
  const run = assert.rejects(preparer.run(item, { handle: study.handle, signal }), { name: "AbortError" });
  await atFinish;
  assert.equal(log[0].ended, false);
  controller.abort();
  await run;
  assert.equal(log[0].ended, true);
  hang = false;
  await runs(preparer, item, study);
});

test("abandoning one of two runs that wait for the same header leaves the other", async (t) => {
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const answer = framesAnswer();
  const gated = async (op, msg) => {
    if (op === "header") await gate;
    return answer(op, msg);
  };
  const preparer = preparerOf(t, { workers: 1, createWorker: scripted(gated) });
  const study = longInstance(44);
  const [a, b] = byKind(planOf(preparer, study), "frames");
  const controller = new AbortController();
  const first = preparer.run(a, { handle: study.handle, signal: controller.signal });
  const second = runs(preparer, b, study);
  await turns();
  controller.abort();
  await assert.rejects(first, { name: "AbortError" });
  release();
  await second;
});

// A clock that only moves when told.
function clockOf() {
  const timers = new Map();
  let now = 0;
  let id = 0;
  return {
    setTimeout: (fn, ms) => (timers.set((id += 1), { fn, at: now + ms }), id),
    clearTimeout: (timer) => timers.delete(timer),
    pass(ms) {
      for (const end = now + ms; ; ) {
        const due = [...timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        now = due ? due[1].at : end;
        if (!due) return;
        timers.delete(due[0]);
        due[1].fn();
      }
    },
    get waiting() {
      return timers.size;
    },
  };
}

test("a worker that is stuck at one job for 60 s is ended, the item fails and another worker goes on", async (t) => {
  const clock = clockOf();
  const log = [];
  let stuck = true;
  const answer = framesAnswer();
  const hangs = (op, msg) => op === "frame" && msg.frameIndex === 2 && stuck;
  const createWorker = scripted((op, msg) => (hangs(op, msg) ? undefined : answer(op, msg)), log);
  const preparer = preparerOf(t, { workers: 1, clock, createWorker });
  const study = longInstance(44);
  const [item, other] = byKind(planOf(preparer, study), "frames");
  const run = preparer.run(item, { handle: study.handle });
  const next = runs(preparer, other, study);
  const failed = assert.rejects(run, (e) => e.code === "LOCAL_WORKER_FAILED" && /60 s/.test(e.message));
  await turns(20);
  clock.pass(59999);
  await turns();
  assert.equal(log[0].ended, false);
  stuck = false;
  clock.pass(1);
  await failed;
  await next;
  assert.deepEqual(log.map((w) => w.ended), [true, false]);
  assert.equal(clock.waiting, 0, "no timer is left");
});

test("a worker that fails, or whose module trapped, is replaced; one that says no is not", async (t) => {
  const messages = [["unreachable", true], ["memory access out of bounds", true], ["codec: bad codestream", false]];
  for (const [error, replaced] of messages) {
    const log = [];
    let fail = true;
    const answer = framesAnswer();
    const reply = (op, msg) => (op === "frame" && fail ? new Error(error) : answer(op, msg));
    const preparer = preparerOf(t, { workers: 1, createWorker: scripted(reply, log) });
    const study = longInstance(8);
    const [item] = byKind(planOf(preparer, study), "frames");
    const code = replaced ? "LOCAL_WORKER_FAILED" : "DV_DATA_DAMAGED";
    await assert.rejects(preparer.run(item, { handle: study.handle }), { code });
    fail = false;
    await runs(preparer, item, study);
    assert.equal(log.length, replaced ? 2 : 1, error);
  }
});

test("setLimits while it works: fewer workers, none, more; priority before order; one item always runs", async (t) => {
  const log = [];
  const held = [];
  const answer = framesAnswer();
  const busy = () => log.filter((w) => !w.ended).length;
  const hold = (op, msg) =>
    new Promise((resolve) => held.push({ k: msg.frameIndex, go: () => resolve(answer(op, msg)) }));
  const createWorker = scripted((op, msg) => (op === "header" ? answer : hold)(op, msg), log);
  const preparer = preparerOf(t, { workers: 2, maxMemoryBytes: 1e12, createWorker });
  const study = longInstance(44);
  const [a, b] = byKind(planOf(preparer, study), "frames");
  const background = runs(preparer, { ...a, produces: a.produces.slice(0, 1) }, study);
  await turns(20);
  assert.deepEqual(held.map((h) => h.k), [0, 1]);
  const urgent = runs(preparer, { ...b, produces: b.produces.slice(1) }, study, { priority: "interactive" });
  await turns(20);
  preparer.setLimits({ workers: 1 });
  held.shift().go();
  await turns();
  assert.equal(busy(), 1);
  assert.deepEqual(held.map((h) => h.k), [1]);
  held.shift().go();
  await turns();
  assert.deepEqual(held.map((h) => h.k), [40], "what is wanted first goes first");
  preparer.setLimits({ workers: 0 });
  held.shift().go();
  await turns();
  assert.deepEqual([held.length, busy()], [0, 0], "a pause");
  preparer.setLimits({ workers: 3 });
  await turns();
  assert.deepEqual([held.map((h) => h.k), busy()], [[41, 42, 43], 3]);
  const timer = setInterval(() => held.splice(0).forEach((h) => h.go()), 1);
  await Promise.all([background, urgent]);

  // Room for one: the second waits for the first, and an item larger than the limit runs all the same.
  preparer.setLimits({ maxMemoryBytes: 1 });
  const done = [];
  const before = study.asked.readable.length;
  const one = runs(preparer, a, study).then(() => done.push("a"));
  const two = runs(preparer, b, study).then(() => done.push("b"));
  await turns(1);
  assert.equal(study.asked.readable.length, before + 1);
  await Promise.all([one, two]);
  clearInterval(timer);
  assert.deepEqual(done, ["a", "b"]);
});

test("close ends the workers, and what runs, waits and comes after it", async (t) => {
  const log = [];
  const preparer = preparerOf(t, { workers: 1, maxMemoryBytes: 1, createWorker: scripted(() => undefined, log) });
  const study = longInstance(44);
  const items = byKind(planOf(preparer, study), "frames");
  const closed = { code: "LOCAL_SOURCE_CLOSED" };
  const all = items.map((item) => assert.rejects(preparer.run(item, { handle: study.handle }), closed));
  await turns();
  preparer.close();
  await Promise.all(all);
  assert.deepEqual(log.map((w) => w.ended), [true]);
  await assert.rejects(preparer.run(items[0], { handle: study.handle }), { code: "LOCAL_SOURCE_CLOSED" });
});

test("an item that is none is refused", async (t) => {
  const preparer = preparerOf(t);
  const itemOf = (...keys) => ({ produces: keys.map((key) => ({ key, bytes: 1 })), needs: ["1"] });
  const mixed = itemOf(P.framesKey("1", 0, 1), P.indexKey("1"));
  for (const item of [null, {}, itemOf(), itemOf({ kind: "video", uid: "1" }), mixed]) {
    await assert.rejects(preparer.run(item, {}));
  }
});

// ---- what the host corrected, and what the files are not ------------------------------------------------------------

const CORRECTED = "1.2.826.0.1.3680043.10.1512.77.1";

// `files` as one series: what the host's headers say, whatever the files do.
const asOneSeries = (files) =>
  files.map((f) => {
    const dicom = headerOf(f.bytes);
    dicom["0020000E"] = { vr: "UI", Value: [CORRECTED] };
    return { ...f, dicom, state: { series: CORRECTED } };
  });

test("a series is the host's: files that name several give the whole volume, plan, layout and pictures", async (t) => {
  const preparer = preparerOf(t);
  const made = async (files) => {
    const study = studyOf(asOneSeries(files));
    const items = planOf(preparer, study);
    const assets = [];
    for (const item of items) assets.push(...(await runs(preparer, item, study)));
    return { study, items, assets, of: (kind) => assets.filter((a) => a.key.kind === kind) };
  };
  const [one, two] = ["1.2.3.1", "1.2.3.2"];
  const agreed = await made(tiltedSlices(8, { uidOf: () => one }));
  for (const uidOf of [(i) => (i < 4 ? one : two), (i) => (i % 2 ? one : two), (i) => `1.2.3.${9 - i}`]) {
    const split = await made(tiltedSlices(8, { uidOf }));
    assert.deepEqual(keysOf(split.items), keysOf(agreed.items));
    const [volume] = split.of("volume");
    assert.equal(volume.meta.texture.depth, 8);
    assert.equal(volume.from.length, 8);
    assert.deepEqual(volume.meta, agreed.of("volume")[0].meta);
    same(volume.bytes, agreed.of("volume")[0].bytes, "volume");
    same(split.of("thumb")[0].bytes, agreed.of("thumb")[0].bytes, "thumb");
    const [index] = split.of("index").map((a) => P.decodeIndex(a.meta, a.bytes));
    assert.equal(index.volumePlan.sops.length, 8);
    const [expected] = agreed.of("index").map((a) => P.decodeIndex(a.meta, a.bytes));
    assert.deepEqual(index.volumePlan, expected.volumePlan);
    assert.ok(index.instances.every((i) => i.metadata.SeriesInstanceUID === CORRECTED));
  }

  // A slide: dcmnorm-wasm asks for the levels of one series.
  const slide = F.syntheticSlide(wasm, { columns: 64, rows: 48, tile: 16, levels: [1, 2], extras: ["LABEL"] });
  const other = slide.map((file, i) => {
    const document = wasm.datasetRead(file.bytes);
    document.dataset.find((e) => e.tag === 0x0020000e).value = `1.2.3.${i}`;
    return { ...file, bytes: wasm.datasetWrite(document, { bulkDataSource: file.bytes }) };
  });
  const [layout, same1] = await Promise.all(
    [other, slide].map(async (files) => {
      const [index] = (await made(files)).of("index");
      return P.decodeIndex(index.meta, index.bytes).slide;
    })
  );
  assert.equal(layout.layout.levels.length, 2);
  assert.ok(layout.layout.levels.every(({ level }) => level.seriesInstanceUid === CORRECTED));
  assert.deepEqual(layout, same1);
});

test("a corrected laterality splits the series list as the viewer's own does", async (t) => {
  const S = require("../src/viewer/study-store.js");
  const preparer = preparerOf(t);
  const files = tiltedSlices(4).map((f, i) => {
    const dicom = headerOf(f.bytes);
    dicom["00200060"] = { vr: "CS", Value: [i < 2 ? "L" : "R"] };
    return { ...f, dicom };
  });
  const study = studyOf(files);
  const items = planOf(preparer, study);
  const [index] = await runs(preparer, byKind(items, "index")[0], study);
  const instances = P.decodeIndex(index.meta, index.bytes).instances.map((i) => i.metadata);
  const list = S.buildSeriesList({ StudyInstanceUID: "1", series: [{ ...instances[0], instances }] });
  const thumbs = byKind(items, "thumb").map((i) => i.produces[0].key.params);
  assert.equal(thumbs.length, 2);
  assert.deepEqual(thumbs, list.map((s) => s.representative.sopInstanceUID));
});

test("files that aren't what their headers said fail the item: no asset of another size or depth", async (t) => {
  const preparer = preparerOf(t);
  const shape = { rows: 24, cols: 20, tilt: 20, ts: HTJ2K };
  const ten = F.enhancedVolume(wasm, { ...shape, frames: 10 });
  const study = studyOf([ten]);
  const items = planOf(preparer, study);
  for (const other of [{ frames: 12 }, { frames: 10, cols: 24 }, { frames: 10, tilt: 30 }]) {
    study.entries[0].readable = { kind: "bytes", bytes: F.enhancedVolume(wasm, { ...shape, ...other }).bytes };
    study.entries[0].state.content = `other ${JSON.stringify(other)}`;
    const now = planOf(preparer, study);
    const volume = preparer.run(byKind(now, "volume")[0], { handle: study.handle });
    await assert.rejects(volume, { code: "DV_PLAN_MISMATCH" });
    const frames = preparer.run(byKind(now, "frames")[0], { handle: study.handle });
    if (other.cols) await assert.rejects(frames, { code: "DV_PLAN_MISMATCH" });
    else await frames;
  }
  // As many bytes, but not the slices that were planned.
  study.entries[0].readable = { kind: "bytes", bytes: ten.bytes };
  study.entries[0].state.content = "ten again";
  const [volume] = byKind(items, "volume");
  const wrong = { ...volume, from: undefined, size: { ...volume.size, depth: 9 } };
  await assert.rejects(preparer.run(wrong, { handle: study.handle }), { code: "DV_PLAN_MISMATCH" });
});

test("a refusal has a code of the contract: no volume after all, a browser without OPFS reads", async (t) => {
  const preparer = preparerOf(t);
  const shape = { rows: 24, cols: 20, tilt: 20, ts: HTJ2K };
  const study = studyOf([F.enhancedVolume(wasm, { ...shape, frames: 10 })]);
  const [entry] = study.entries;
  const [planned] = byKind(planOf(preparer, study), "volume");
  entry.readable = { kind: "bytes", bytes: F.enhancedVolume(wasm, { ...shape, frames: 1 }).bytes };
  entry.state.content = "one frame";
  const one = preparer.run({ ...planned, from: undefined }, { handle: study.handle });
  await assert.rejects(one, (e) => e.code === "DV_PLAN_MISMATCH" && e.cause.code === "VOLUME_UNSUPPORTED");

  entry.state.content = "in OPFS";
  entry.readable = {
    kind: "opfs",
    handle: { kind: "file", createSyncAccessHandle: () => Promise.reject(new TypeError("no such option")) },
  };
  for (const item of planOf(preparer, study)) {
    await assert.rejects(preparer.run(item, { handle: study.handle }), (e) => {
      assert.deepEqual([e.code, e.detail], ["DV_UNSUPPORTED", "OPFS read-only access"], item.produces[0].key.kind);
      return e.cause.code === "LOCAL_OPFS_UNSUPPORTED";
    });
  }
});

// ---- damaged assets -------------------------------------------------------------------------------------------------

test("an asset that was cut short, or whose meta is junk, is refused with one code by every reader", async (t) => {
  const preparer = preparerOf(t);
  const file = F.enhancedVolume(wasm, { frames: 10, rows: 24, cols: 20, tilt: 20, ts: HTJ2K, slopes: [1, 2] });
  const colour = F.colourClip(wasm, { frames: 3, rows: 32, cols: 40, ts: HTJ2K });
  const slide = F.syntheticSlide(wasm, { columns: 64, rows: 48, tile: 16, levels: [1, 2] });
  const assets = [];
  for (const files of [[file], [colour], slide, [{ bytes: F.repoFile("sc_jpeg_lossless.dcm") }]]) {
    const study = studyOf(files);
    for (const item of planOf(preparer, study)) assets.push(...(await runs(preparer, item, study)));
  }
  const values = { slope: 1, intercept: 0, windowCenter: NaN, windowWidth: NaN, invert: false };
  const frame = (meta, bytes) => {
    const last = meta?.first + meta?.count - 1;
    const [offset, length] = P.frameRange(meta, last, bytes?.byteLength);
    const part = bytes instanceof ArrayBuffer ? bytes.slice(offset, offset + length) : bytes;
    return P.decodeFrame(meta, last, part, { values });
  };
  const readers = { index: P.decodeIndex, thumb: P.decodeThumb, frames: frame, volume: P.decodeVolume };
  const refused = { code: "DV_ASSET_INVALID" };
  const junk = [undefined, null, 7, "x", {}, [], -1, NaN, Infinity, 1e300, 0.5, { $f64: [0, 1e9] }];
  const seen = new Set();
  for (const { key, meta, bytes } of assets) {
    const read = readers[key.kind];
    seen.add(key.kind);
    read(meta, bytes);
    const size = bytes.byteLength;
    const missing = [4096, 9, 8, 2, 1].map((n) => size - n).filter((n) => n >= 0);
    const lengths = [0, 1, 7, 8, size >> 2, size >> 1, ...missing];
    for (const length of lengths) {
      assert.throws(() => read(meta, bytes.slice(0, length)), refused, `${key.kind} cut at ${length} of ${size}`);
    }
    assert.throws(() => read(meta, new ArrayBuffer(size + 8)), refused, `${key.kind}: more than there should be`);
    for (const bad of junk) {
      assert.throws(() => read(bad, bytes), refused, `${key.kind}: meta ${String(bad)}`);
      for (const name of Object.keys(meta)) {
        if (name === "textures" && bad == null) continue; // no frame has one of its own
        const broken = { ...meta, [name]: bad };
        // Another whole number may be a first frame, a frame count or a size in words, but then not of these bytes.
        if (name === "first" && bad === 7) continue;
        if (key.kind === "thumb" && ["width", "height"].includes(name) && bad === 7) continue; // the JPEG has its own
        assert.throws(() => read(broken, bytes), refused, `${key.kind}: ${name} ${JSON.stringify(bad)}`);
      }
    }
    for (const nothing of [undefined, null, "x", 5]) assert.throws(() => read(meta, nothing), refused);
  }
  assert.deepEqual([...seen].sort(), ["frames", "index", "thumb", "volume"]);

  // What an index says is checked too, not only how long it is.
  const [index] = assets.filter((a) => a.key.kind === "index");
  const text = new TextDecoder().decode(new Uint8Array(index.bytes, 0, index.meta.json));
  const changes = [['"instances":[', '"instancez":['], ['"$f64":[0,', '"$f64":[0.'], ['"series":"', '"series":[']];
  for (const [from, to] of changes) {
    const bytes = index.bytes.slice(0);
    assert.ok(text.includes(from));
    new Uint8Array(bytes).set(new TextEncoder().encode(text.replace(from, to)));
    assert.throws(() => P.decodeIndex(index.meta, bytes), refused, to);
  }

  // Grey needs the values its index has; colour has none.
  const [grey] = assets.filter((a) => a.key.kind === "frames" && a.meta.sampleFormat !== "rgba8" && !a.meta.textures);
  const one = grey.bytes.slice(0, grey.meta.stride);
  for (const none of [undefined, {}, { values: null }, { values: {} }]) {
    assert.throws(() => P.decodeFrame(grey.meta, 0, one, none), refused);
  }
  const [rgba] = assets.filter((a) => a.meta.sampleFormat === "rgba8");
  assert.equal(P.decodeFrame(rgba.meta, 0, rgba.bytes.slice(0, rgba.meta.stride)).sampleFormat, "rgba8");
});

// ---- headers that can't be true -------------------------------------------------------------------------------------

test("a header that can't be true costs that instance its frames, not the study its plan", (t) => {
  const preparer = preparerOf(t);
  const good = transcoded(fileOf("2.1"), HTJ2K);
  const alone = studyOf([good]);
  const expected = preparer.plan(alone.instances, alone.headers, LISTED);
  assert.equal(byKind(expected, "frames").length, 1);
  const planned = (change, state = {}) => {
    const bad = F.enhancedVolume(wasm, { frames: 10, rows: 24, cols: 20, tilt: 20, ts: HTJ2K });
    const study = studyOf([good, bad]);
    Object.assign(study.entries[1].state, state);
    study.headers[1].dicom = change(study.headers[1].dicom);
    const items = planOf(preparer, study);
    const own = new Set([bad.sop, bad.series]);
    assert.deepEqual(items.filter((i) => !own.has(i.produces[0].key.uid)), expected);
    return items.filter((i) => own.has(i.produces[0].key.uid));
  };
  const withTag = (tag, vr, value) => (dicom) => ({ ...dicom, [tag]: { vr, Value: [value] } });
  for (const frames of [1000000, 2147483647, 1e15, 1e308]) {
    for (const state of [{}, { size: undefined }, { size: 5e9 }]) {
      const items = planned(withTag("00280008", "IS", frames), state);
      assert.deepEqual([byKind(items, "frames").length, byKind(items, "volume").length], [0, 0], `${frames} frames`);
      for (const { key, bytes } of items.flatMap((i) => i.produces)) assert.ok(bytes < 1e6, key.kind);
    }
  }
  for (const rows of [1e300, 70000, -4, "x", 2.5]) {
    assert.equal(byKind(planned(withTag("00280010", "US", rows)), "frames").length, 0);
  }
  const odd = { "00200032": { vr: "SQ", Value: [null] }, "00280008": { vr: "IS", Value: [{}] } };
  for (const junk of ["x", 7, [], { "00280010": 5 }, odd]) planned(() => junk);
  // A count that is possible is planned, in as many slabs as it takes.
  const long = longInstance(40000);
  long.instances[0].size = 4e9;
  assert.equal(keysOf(byKind(preparer.plan(long.instances, long.headers, LISTED), "frames")).length, 5000);
  assert.deepEqual(P.slabsOf(2147483647, 1 << 24), []);
});

test("a series of 150,000 images is planned", (t) => {
  const preparer = preparerOf(t);
  const study = longInstance(1);
  const [state] = study.instances;
  const one = { ...state, headerContent: undefined, transferSyntax: JPEG_LS };
  const instances = Array.from({ length: 150000 }, (_, i) => ({ ...one, sop: `1.2.${i}` }));
  const headers = new Map(instances.map((i) => [i.sop, study.headers[0].dicom]));
  assert.equal(byKind(preparer.plan(instances, headers, "partial"), "frames").length, 150000);
});

test("a volume whose geometry is refused is not planned, and one with empty values after the last is", (t) => {
  const preparer = preparerOf(t);
  const planned = (tag, value) => {
    const study = studyOf(tiltedSlices(6));
    study.headers[3].dicom[tag] = { vr: "DS", Value: value };
    const items = planOf(preparer, study);
    assert.equal(byKind(items, "index").length, 1);
    assert.equal(byKind(items, "thumb").length, 1);
    return byKind(items, "volume").length;
  };
  const position = tiltedSlices(6).map((f) => headerOf(f.bytes)["00200032"].Value)[3];
  const spacing = headerOf(tiltedSlices(1)[0].bytes)["00280030"].Value;
  assert.equal(planned("00200032", position), 1);
  assert.equal(planned("00200032", [...position, null, null]), 1);
  assert.equal(planned("00280030", [...spacing, null]), 1);
  for (const bad of [[0, 1], [1, 0], [-1, 1], ["NaN", 1], [1], [null, 1], ["x", 1]]) {
    assert.equal(planned("00280030", bad), 0, JSON.stringify(bad));
  }
  for (const bad of [["x", 1, 2], [1, null, 2], [1, 2], ["inf", 1, 2]]) {
    assert.equal(planned("00200032", bad), 0, JSON.stringify(bad));
  }
});

// ---- what is listed -------------------------------------------------------------------------------------------------

test("an index and a volume are planned from a complete listing only; what arrives later is another `from`", (t) => {
  const preparer = preparerOf(t);
  const study = studyOf(tiltedSlices(6));
  const planWith = (listed) => preparer.plan(study.instances, study.headers, listed);
  const kinds = (items) => items.map((i) => i.produces[0].key.kind);
  for (const listed of [undefined, "partial", null, { listing: "complete" }]) {
    assert.deepEqual(kinds(planWith(listed)), ["thumb"]);
  }
  assert.deepEqual(kinds(planWith(LISTED)), ["index", "thumb", "volume"]);
  // One that failed is left out, of `from` too; when it arrives, the same keys are planned again of all of them.
  study.instances[5].bytes = "failed";
  const without = planWith(LISTED);
  study.instances[5].bytes = "complete";
  const whole = planWith(LISTED);
  for (const kind of ["index", "volume"]) {
    const [a, b] = [without, whole].map((items) => byKind(items, kind)[0]);
    assert.deepEqual(a.produces[0].key, b.produces[0].key);
    assert.deepEqual([a.from.length, b.from.length], [5, 6]);
    // Each entry of the old one still holds: only the whole tells them apart.
    assert.deepEqual(a.from, b.from.slice(0, 5));
  }
});

// ---- a worker that can't start, and the rest ------------------------------------------------------------------------

// A clock that only moves when it is told to.
function manualClock() {
  const timers = new Map();
  let now = 0;
  let id = 0;
  return {
    setTimeout: (fn, ms) => (timers.set((id += 1), { fn, at: now + ms }), id),
    clearTimeout: (key) => timers.delete(key),
    advance(ms) {
      for (const end = now + ms; ; ) {
        const due = [...timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        now = due ? due[1].at : end;
        if (!due) return;
        timers.delete(due[0]);
        due[1].fn();
      }
    },
  };
}

test("no worker starts: each item says that and not that it failed; a later run tries again", async (t) => {
  const failed = new Error("Failed to fetch a module");
  const coded = () => Object.assign(new Error("not initialised"), { code: "LOCAL_WORKER_FAILED" });
  const states = { module: () => failed, "with a code": coded, silent: () => undefined, constructor: null };
  for (const [name, start] of Object.entries(states)) {
    const log = [];
    const clock = manualClock();
    let isBroken = true;
    const make = scripted(framesAnswer(), log, () => (isBroken ? start() : { videoSyntaxes: [] }));
    let tries = 0;
    const createWorker = () => {
      tries += 1;
      if (isBroken && !start) throw new Error("blocked");
      return make();
    };
    const preparer = preparerOf(t, { workers: 2, clock, createWorker });
    const study = longInstance(44);
    const items = planOf(preparer, study);
    const unavailable = { code: "DV_WORKERS_UNAVAILABLE" };
    for (const item of items) {
      const before = tries;
      const run = assert.rejects(preparer.run(item, { handle: study.handle }), unavailable, name);
      await turns();
      clock.advance(60 * 1000);
      await run;
      await turns();
      assert.ok(tries > before && tries - before <= 2, `${name}: ${tries - before} workers for one item`);
      assert.ok(log.every((w) => w.ended), name);
    }
    isBroken = false;
    await runs(preparer, byKind(items, "frames")[0], study);
    assert.equal(P.WORKERS_UNAVAILABLE, unavailable.code);
  }
});

test("one worker that doesn't start is no matter while another works; a death on an item is the item's", async (t) => {
  const log = [];
  const failed = new Error("out of memory");
  const start = (worker) => (log.indexOf(worker) === 1 ? failed : { videoSyntaxes: [] });
  const preparer = preparerOf(t, { workers: 2, createWorker: scripted(framesAnswer(), log, start) });
  const study = longInstance(44);
  const [item] = byKind(planOf(preparer, study), "frames");
  await runs(preparer, item, study);
  assert.ok(log[1].ended && log[1].ops.length === 0);
  assert.equal(log.length, 2, "the other one is not tried again and again");
  await runs(preparer, item, study);
  assert.equal(log.length, 3, "the next run tries");

  const answer = framesAnswer();
  const dies = (op, msg) => (op === "frame" && msg.frameIndex === 3 ? new Error("unreachable") : answer(op, msg));
  const other = preparerOf(t, { workers: 1, createWorker: scripted(dies) });
  await assert.rejects(other.run(item, { handle: study.handle }), { code: "LOCAL_WORKER_FAILED" });
});

test("a worker breaks while it has nothing to do, and no other starts: the one that is left does the next items", async (t) => {
  const log = [];
  const start = (worker) => (log.indexOf(worker) > 1 ? new Error("out of memory") : { videoSyntaxes: [] });
  const preparer = preparerOf(t, { workers: 2, createWorker: scripted(framesAnswer(), log, start) });
  const study = longInstance(44);
  const items = byKind(planOf(preparer, study), "frames");
  await runs(preparer, items[0], study);
  assert.deepEqual(log.map((w) => w.ended), [false, false]);
  log[0].breaks("out of memory");
  // At once: whatever is to be tried for it is on its way.
  await Promise.all(items.map((item) => runs(preparer, item, study)));
  await runs(preparer, items[0], study);
  assert.deepEqual(log.slice(0, 2).map((w) => w.ended), [true, false]);
});

test("an abandoned job that goes on for 2 s ends with its worker; one that ends by itself keeps it", async (t) => {
  for (const stuckOp of ["frame", "header"]) {
    const log = [];
    const clock = manualClock();
    const answer = framesAnswer();
    let finish = null;
    let hang = true;
    const reply = (op, msg) => {
      if (!hang || op !== stuckOp) return answer(op, msg);
      return new Promise((resolve) => (finish = () => resolve(answer(op, msg))));
    };
    const preparer = preparerOf(t, { workers: 1, clock, createWorker: scripted(reply, log) });
    const study = longInstance(16);
    const [item] = byKind(planOf(preparer, study), "frames");
    const abandon = async () => {
      const controller = new AbortController();
      const run = preparer.run(item, { handle: study.handle, signal: controller.signal });
      await turns();
      controller.abort(new Error("stopped"));
      await assert.rejects(run, /stopped/);
    };
    await abandon();
    clock.advance(1900);
    finish();
    await turns();
    clock.advance(60 * 1000);
    assert.deepEqual(log.map((w) => w.ended), [false], `${stuckOp}: it ended by itself in time`);
    await abandon();
    clock.advance(1999);
    assert.deepEqual(log.map((w) => w.ended), [false]);
    clock.advance(1);
    assert.deepEqual(log.map((w) => w.ended), [true], `${stuckOp}: it never returns`);
    hang = false;
    await runs(preparer, item, study);
    assert.equal(log.length, 2);
  }
});

test("setLimits: 0 workers ends the idle ones at once, and there are new ones when there are more", async (t) => {
  const log = [];
  const preparer = preparerOf(t, { workers: 2, createWorker: scripted(framesAnswer(), log) });
  const study = longInstance(16);
  const [item] = byKind(planOf(preparer, study), "frames");
  await runs(preparer, item, study);
  assert.deepEqual(log.map((w) => w.ended), [false, false]);
  preparer.setLimits({ workers: 0 });
  assert.deepEqual(log.map((w) => w.ended), [true, true]);
  preparer.setLimits({ workers: 1 });
  assert.equal(log.length, 2, "none without work");
  await runs(preparer, item, study);
  assert.equal(log.length, 3);
});

test("thumb: what is planned has room for a picture of noise", async (t) => {
  const preparer = preparerOf(t);
  let seed = 1;
  const noise = (n, value) => Uint8Array.from({ length: n }, () => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    return value((seed >>> 16) & 255);
  });
  const shape = { frames: 2, rows: 120, cols: 220 };
  const pictures = [F.colourClip(wasm, shape), F.enhancedVolume(wasm, shape)];
  for (const { bytes } of pictures) {
    for (const value of [(v) => v, (v) => (v & 1) * 255]) {
      const document = wasm.datasetRead(bytes);
      document.dataset = document.dataset.map((e) => {
        if (e.tag === 0x00281051) return { ...e, value: "65536" };
        if (e.tag !== 0x7fe00010) return e;
        const length = bytes.length - wasm.indexFrames(bytes).spans[0];
        return { tag: e.tag, vr: e.vr, value: noise(length & ~1, value) };
      });
      const study = studyOf([{ bytes: wasm.datasetWrite(document, { bulkDataSource: bytes }) }]);
      await runs(preparer, byKind(planOf(preparer, study), "thumb")[0], study);
    }
  }
});

test("an item's memory is what it takes to make, not what comes out", (t) => {
  const preparer = preparerOf(t);
  const study = studyOf([F.enhancedVolume(wasm, { frames: 8, rows: 16, cols: 16 })]);
  const { dicom } = study.headers[0];
  dicom["00280010"] = { vr: "US", Value: [4000] };
  dicom["00280011"] = { vr: "US", Value: [8192] };
  study.instances[0].size = 8 * 4000 * 8192 * 2 + 4096;
  const items = planOf(preparer, study);
  const [volume] = byKind(items, "volume");
  const mib = (n) => n / 2 ** 20;
  assert.ok(mib(volume.produces[0].bytes) < 40);
  assert.ok(mib(volume.memoryBytes) > 1400 && mib(volume.memoryBytes) < 3000, `${mib(volume.memoryBytes)} MiB`);
  const [thumb] = byKind(items, "thumb");
  assert.ok(mib(thumb.memoryBytes) > 60, `${mib(thumb.memoryBytes)} MiB`);
});

test("nothing is let in once the preparer is closed", async (t) => {
  const study = longInstance(44);
  const preparer = preparerOf(t, { workers: 1, maxMemoryBytes: 1, createWorker: scripted(() => undefined) });
  const items = byKind(planOf(preparer, study), "frames");
  const all = [...items, ...items].map((item) => preparer.run(item, { handle: study.handle }).catch((e) => e.code));
  await turns();
  assert.equal(study.asked.readable.length, 1);
  preparer.close();
  preparer.setLimits({ maxMemoryBytes: 1e12, workers: 4 });
  assert.deepEqual(new Set(await Promise.all(all)), new Set(["LOCAL_SOURCE_CLOSED"]));
  await turns();
  assert.equal(study.asked.readable.length, 1, "no item that waited was started");
});

test("index: a file too large to be read whole is named in it, and the others are there", async (t) => {
  const handler = handlerOf();
  const [good, big] = [fileOf("1.1"), fileOf("1.2")];
  const worker = () => {
    const { handle } = handler;
    const answer = async (op, msg, using) => {
      const out = await handle(op, msg, using);
      if (op !== "header") return out;
      const tooBig = (r) => (r.id === big.sop ? { id: r.id, path: r.path, kind: "unreadable", reason: "too_big" } : r);
      return { ...out, result: out.result.map(tooBig) };
    };
    return Worker.createInProcessWorker({ handle: answer });
  };
  const preparer = preparerOf(t, { createWorker: worker });
  const study = studyOf([good, big]);
  const [item] = byKind(planOf(preparer, study), "index");
  const [asset] = await runs(preparer, item, study);
  const { instances } = P.decodeIndex(asset.meta, asset.bytes);
  const kinds = instances.map((i) => [i.id, i.kind, i.reason]);
  assert.deepEqual(kinds, [[good.sop, "dicom", undefined], [big.sop, "unreadable", "too_big"]]);
});

// ---- canDecode ------------------------------------------------------------------------------------------------------

test("canDecode: from the header alone, what the worker then does", async () => {
  const Jobs = await import(path.join(CORE, "decode/frame-jobs.js"));
  const handler = Worker.createDecodeHandler(F.memEnv(wasm));
  const dir = path.join(__dirname, "../../test/files");
  // Cut short or damaged on purpose: the header can't say so.
  const damaged = /truncated|bad_vr/;
  const refused = [];
  let shown = 0;
  for (const name of fs.readdirSync(dir).filter((f) => f.endsWith(".dcm") && !damaged.test(f))) {
    const readable = { kind: "bytes", bytes: new Uint8Array(fs.readFileSync(path.join(dir, name))) };
    const { result: [record] } = await handler.handle("header", { items: [{ id: "0", path: name, readable }] });
    if (record.kind !== "dicom" || !(Number(record.metadata.Rows) > 0)) continue;
    const answer = P.canDecode(headerOf(readable.bytes), record.facts.ts);
    const message = Jobs.frameMessage({ ...record, readable }, 0, { output: "pixels", icc: "apply" });
    const decodes = await handler.handle("frame", message).then(() => true, () => false);
    assert.equal(answer === true, decodes, name);
    if (decodes) shown += 1;
    else {
      refused.push(name);
      assert.deepEqual(answer, { code: "DV_CODEC_UNSUPPORTED", detail: record.facts.ts });
    }
  }
  assert.ok(shown > 25, `${shown} files shown`);
  assert.ok(!refused.includes("rtdose.dcm"), "a dose grid of 32 bits is decoded");
});

test("canDecode: an unknown syntax, one named in the header, none at all, an object without pixels", () => {
  const image = { "00280010": { vr: "US", Value: [4] }, "00280011": { vr: "US", Value: [4] } };
  assert.deepEqual(P.canDecode(image, "1.2.3.4"), { code: "DV_CODEC_UNSUPPORTED", detail: "1.2.3.4" });
  for (const tag of ["00020010", "00083002"]) {
    const named = { ...image, [tag]: { vr: "UI", Value: [JPIP] } };
    assert.deepEqual(P.canDecode(named), { code: "DV_CODEC_UNSUPPORTED", detail: JPIP });
  }
  assert.equal(P.canDecode(image), true);
  assert.equal(P.canDecode({}, JPIP), true);
  assert.equal(P.canDecode(image, HEVC), true);
  assert.equal(P.canDecode(image, HTJ2K), true);
});

// ---- headless -------------------------------------------------------------------------------------------------------

test("no DOM or WebGL global is touched, and none is left behind", () => {
  const script = `
    import fs from "node:fs";
    import path from "node:path";
    const F = await import(${JSON.stringify(path.join(__dirname, "fixtures.mjs"))});
    const wasmDir = await F.vendoredWasmDir();
    const glue = await import(path.join(wasmDir, "dcmnorm_wasm.js"));
    glue.initSync({ module: fs.readFileSync(path.join(wasmDir, "dcmnorm_wasm_bg.wasm")) });
    for (const name of Object.keys(globalThis)) {
      if (/^(__)?dv/i.test(name)) delete globalThis[name];
    }
    const touched = [];
    for (const name of [
      "window", "document", "HTMLElement", "HTMLCanvasElement", "OffscreenCanvas", "WebGLRenderingContext",
      "WebGL2RenderingContext", "localStorage", "sessionStorage", "indexedDB", "caches", "XMLHttpRequest",
    ]) {
      Object.defineProperty(globalThis, name, { configurable: true, get() { touched.push(name); return undefined; } });
    }
    globalThis.fetch = () => touched.push("fetch");
    delete globalThis.DVFrameIndexCache;
    const before = new Set(Object.getOwnPropertyNames(globalThis));
    const P = await import(${JSON.stringify(path.join(__dirname, "../src/prepare/index.js"))});
    const bytes = F.enhancedVolume(glue, { frames: 10, rows: 24, cols: 20, tilt: 20, ts: "${HTJ2K}" }).bytes;
    const dicom = JSON.parse(glue.readJson(bytes, { format: "standard", keyStyle: "hex" }));
    const preparer = P.createPreparer({ createWorker: () => { throw new Error("none"); } });
    const instance = {
      sop: "1.2", series: "1", sopClass: "1.3", transferSyntax: "${HTJ2K}", header: "ready", bytes: "complete",
      content: "c", headerContent: "h",
    };
    const items = preparer.plan([instance], { "1.2": dicom }, "complete");
    P.canDecode(dicom, "${HTJ2K}");
    preparer.close();
    const left = Object.getOwnPropertyNames(globalThis).filter((n) => !before.has(n));
    console.log(JSON.stringify({ touched, left, kinds: items.map((i) => i.produces[0].key.kind) }));
  `;
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), { touched: [], left: [], kinds: ["index", "thumb", "volume", "frames"] });
});

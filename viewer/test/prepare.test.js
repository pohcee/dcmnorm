// The headless preparer (src/prepare/; docs/viewer-host-contract.md 5 and 12) over in-memory files and in-process decode
// workers: what it plans, that run() gives exactly that, and that every asset holds, byte for byte, what the viewer's own
// source makes of the file. Real workers and OPFS: test/browser/prepare.spec.js.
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
const DEFLATED = "1.2.840.10008.1.2.1.99";

let F, P, W, WR, Worker, X, J, wasm, local;

test.before(async () => {
  F = await import("./fixtures.mjs");
  wasm = await F.loadWasm();
  P = await import(path.join(__dirname, "../src/prepare/index.js"));
  W = await import(path.join(CORE, "decode/wasm-source.js"));
  WR = await import(path.join(CORE, "providers/worker-readable.js"));
  Worker = await import(path.join(CORE, "decode/decode-worker.js"));
  X = await import(path.join(CORE, "index/file-index.js"));
  J = await import(path.join(CORE, "index/dicom-json.js"));
  local = F.makeLocalFixtures(wasm);
});

// ---- a host ------------------------------------------------------------------------------------------------------------

const workerOf = () => Worker.createInProcessWorker(Worker.createDecodeHandler({ wasm, syncSource: WR.toSyncSource, readWhole: WR.readAll }));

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
      sop: flat.SOPInstanceUID, series: flat.SeriesInstanceUID, sopClass: flat.SOPClassUID, transferSyntax: flat.TransferSyntaxUID,
      frames: Number(flat.NumberOfFrames) || 1, size: f.bytes.length, header: "ready", bytes: "complete", content: contentOf(f.bytes), headerContent: `h${i}`, ...f.state,
    };
    return { state, dicom: f.dicom || headerOf(f.bytes), readable: f.readable || { kind: "bytes", bytes: f.bytes }, bytes: f.bytes };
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
  return { entries, bySop, handle, asked, instances: entries.map((e) => e.state), headers: entries.map((e) => ({ sop: e.state.sop, dicom: e.dicom })) };
}

const preparerOf = (t, opts = {}) => {
  const preparer = P.createPreparer({ workers: 2, createWorker: workerOf, ...opts });
  t.after(() => preparer.close());
  return preparer;
};

const byKind = (items, kind) => items.filter((i) => i.produces[0].key.kind === kind);
const keysOf = (items) => items.flatMap((i) => i.produces.map((p) => p.key));

// run() gives exactly what the item says: the keys in order, the sizes, the format; transferable and detached from anything.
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
  const source = W.createWasmSource({ files: files.map((f, i) => new F.MemFile(f.bytes, f.path || f.name || `f${i}`)), workers: 2, createWorker: () => Worker.createInProcessWorker(Worker.createDecodeHandler(F.memEnv(wasm))), frameIndexCache: false });
  t.after(() => source.close());
  const { patients } = await source.ready;
  source.selectPatient(patients[0].patientKey);
  return source;
}

const fileOf = (n) => local.find((f) => f.sop === `${F.STUDY_A1}.${n}`);
const transcoded = (file, ts) => ({ ...file, bytes: wasm.transcode(file.bytes, ts) });
const same = (a, b, what) => F.assertBytesEqual(new Uint8Array(a), new Uint8Array(b), what);

// ---- plan --------------------------------------------------------------------------------------------------------------

test("formats: a format by kind; a video is in none", (t) => {
  const formats = preparerOf(t).formats();
  assert.deepEqual(formats, { index: "index/1", thumb: "thumb/1", frames: "frames/1", volume: "volume/1" });
});

test("uncompressed frames are not planned, nor what decodes as fast as it reads", (t) => {
  const preparer = preparerOf(t);
  const planned = (...files) => {
    const study = studyOf(files);
    return byKind(preparer.plan(study.instances, study.headers), "frames").length;
  };
  const multi = fileOf("2.1");
  assert.equal(planned(...local.filter((f) => f.study === F.STUDY_A1 && f.kind === "dicom")), 0);
  for (const ts of ["1.2.840.10008.1.2", "1.2.840.10008.1.2.1.98", DEFLATED, "1.2.840.10008.1.2.8.1"]) assert.equal(planned(transcoded(multi, ts)), 0, ts);
  for (const name of ["mr_rle.dcm", "sc_jpeg_baseline.dcm", "jpeg_extended_12bit.dcm"]) assert.equal(planned({ bytes: F.repoFile(name) }), 0, name);
  for (const ts of [HTJ2K, J2K, JPEG_LS]) assert.equal(planned(transcoded(multi, ts)), 1, ts);
  assert.equal(planned({ bytes: F.repoFile("sc_jpeg_lossless.dcm") }), 1);
  // What the viewer doesn't draw from a texture, or not all at once.
  assert.equal(planned(F.colourClip(wasm, { frames: 3, rows: 16, cols: 16, overlay: true, ts: HTJ2K })), 0, "an overlay plane");
  assert.equal(planned(...F.syntheticSlide(wasm, { columns: 64, rows: 48, tile: 16, levels: [1, 2] }).map((f) => transcoded(f, HTJ2K))), 0, "a slide's tiles");
  assert.equal(planned({ ...multi, state: { transferSyntax: HEVC } }), 0, "no decoder");
});

test("plan: what is left out and what is said of the rest", (t) => {
  const preparer = preparerOf(t);
  const multi = transcoded(fileOf("2.1"), HTJ2K);
  const study = studyOf([multi]);
  const items = preparer.plan(study.instances, study.headers);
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
  for (const headers of [new Map([[sop, study.headers[0].dicom]]), { [sop]: study.headers[0].dicom }, study.headers.values()]) assert.deepEqual(preparer.plan(study.instances, headers), items);
  assert.deepEqual(preparer.plan([{ ...study.instances[0], bytes: "none" }], study.headers), items);
  for (const bytes of ["removed", "failed"]) assert.deepEqual(preparer.plan([{ ...study.instances[0], bytes }], study.headers), []);
  // Nothing is planned of an instance without its header, and no index of a series with one like that.
  assert.deepEqual(preparer.plan(study.instances, []), []);
  const two = studyOf([multi, fileOf("1.1"), fileOf("1.2")]);
  const part = preparer.plan(two.instances, two.headers.slice(0, 2));
  assert.deepEqual(keysOf(byKind(part, "index")), [{ kind: "index", uid: multi.series }]);
  // Nor one that couldn't say which header it was made of.
  assert.deepEqual(byKind(preparer.plan([{ ...study.instances[0], headerContent: undefined }], study.headers), "index"), []);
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
  const cases = {
    stack: seriesOf([[3], [1], [2]]),
    clips: seriesOf([[2, { frames: 2 }], [1], [3, { frames: 3 }]]),
    views: seriesOf([[1, { side: "R", view: "CC" }], [4, { side: "L", view: "CC" }], [2, { side: "L", view: "CC" }], [3]]),
    "views and clips": seriesOf([[1, { side: "R", view: "CC", frames: 2 }], [2, { side: "L", view: "CC" }], [3, { side: "R", view: "CC" }]]),
    "one clip": seriesOf([[1, { frames: 2 }]]),
    slide: F.syntheticSlide(wasm, { ...slide, extras: ["LABEL", "OVERVIEW"] }),
    "slide whose overview is the smallest": F.syntheticSlide(wasm, { columns: 256, rows: 192, tile: 64, levels: [1], extras: ["LABEL", "OVERVIEW"] }),
    "slide with a thumbnail": F.syntheticSlide(wasm, { ...slide, thumbnail: true, extras: ["OVERVIEW"] }),
  };
  for (const [name, files] of Object.entries(cases)) {
    const study = studyOf(files);
    const source = await sourceOf(t, files);
    const { metadata } = await source.wsRequest("studies.metadata", { studyInstanceUID: source.studies()[0].studyUid });
    const asked = S.buildSeriesList(metadata).map((s) => s.representative.sopInstanceUID).sort();
    const thumbs = byKind(preparer.plan(study.instances, study.headers), "thumb").map((i) => i.produces[0].key.params).sort();
    assert.deepEqual(thumbs, asked, name);
  }
});

// ---- frames ------------------------------------------------------------------------------------------------------------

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
  for (const name of ["sc_jpeg_lossless.dcm", "dx2.dcm", "wsi_ybr.dcm", "mr_jpegls_lossless.dcm", "modality_lut_sequence.dcm", "ct.dcm"]) out.push([name, F.repoFile(name)]);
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
    for (const item of byKind(preparer.plan(study.instances, study.headers), "frames")) {
      for (const asset of await runs(preparer, item, study)) {
        for (let k = asset.meta.first; k < asset.meta.first + asset.meta.count; k += 1) {
          const { result } = await direct.handle("frame", Jobs.frameMessage({ ...record, readable }, k, { output: "texture", icc: "apply" }));
          const [offset, length] = P.frameRange(asset.meta, k);
          const read = P.decodeFrame(asset.meta, k, asset.bytes.slice(offset, offset + length), { values: record.frameIndex.values });
          const expected = Jobs.asRgba(result);
          same(read.dataBytes, expected.dataBytes, `${name}, frame ${k}`);
          const size = expected.dataBytes.length;
          assert.deepEqual(read.texture, { ...expected.texture, sampleFormat: expected.sampleFormat, payloadBytesRaw: size, payloadBytesStored: size }, name);
          for (const key of ["frameIndex", "width", "height", "sampleFormat", "storedMin", "storedMax"]) assert.deepEqual(read[key], expected[key], `${name}: ${key}`);
          routes.add(read.route);
          seen.add(state.transferSyntax);
        }
      }
    }
  }
  assert.deepEqual([...routes].sort(), ["legacy", "prepared"]);
  for (const ts of [HTJ2K, J2K, JPEG_LS, "1.2.840.10008.1.2.4.203", "1.2.840.10008.1.2.4.91", "1.2.840.10008.1.2.4.81", "1.2.840.10008.1.2.4.70"]) assert.ok(seen.has(ts), ts);
});

// An instance of `frames` HTJ2K frames of 1024x1024 (2 MiB each: 8 to a slab), and a worker that gives blank ones quickly.
function longInstance(frames) {
  const bytes = F.enhancedVolume(wasm, { frames: 2, rows: 16, cols: 16, ts: HTJ2K }).bytes;
  const study = studyOf([{ bytes, state: { frames } }]);
  const dicom = study.headers[0].dicom;
  dicom["00280008"] = { vr: "IS", Value: [frames] };
  dicom["00280010"] = dicom["00280011"] = { vr: "US", Value: [1024] };
  return study;
}

const blank = (rows, cols, value) => new Uint8Array(new Uint16Array(rows * cols).fill(value).buffer);

// A worker over `answer(op, msg)`: a result, an Error to fail with, or nothing: it hangs.
function scripted(answer, log = []) {
  return () => {
    const listeners = { message: [], error: [] };
    const worker = {
      ended: false,
      ops: [],
      postMessage(msg) {
        worker.ops.push(msg.op);
        Promise.resolve(answer(msg.op, msg, worker)).then((result) => {
          if (worker.ended || result === undefined) return;
          const data = result instanceof Error ? { id: msg.id, ok: false, error: { code: result.code || null, message: result.message } } : { id: msg.id, ok: true, result };
          listeners.message.forEach((fn) => fn({ data }));
        });
      },
      addEventListener: (type, fn) => listeners[type].push(fn),
      terminate: () => (worker.ended = true),
    };
    log.push(worker);
    return worker;
  };
}

const framesAnswer = (more = {}) => (op, msg) => {
  if (op === "header") return [{ id: msg.items[0].id, kind: "dicom", metadata: {}, frameIndex: null }];
  return { frameIndex: msg.frameIndex, route: "wasm", width: 1024, height: 1024, sampleFormat: "uint16", dataBytes: blank(1024, 1024, msg.frameIndex), storedMin: 0, storedMax: 0, ...more };
};

test("frames: slabs with a fixed stride; one frame is read without the others; a part of an item finishes it", async (t) => {
  const preparer = preparerOf(t, { createWorker: scripted(framesAnswer()) });
  const study = longInstance(44);
  const items = byKind(preparer.plan(study.instances, study.headers), "frames");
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
  const frame = P.decodeFrame(last.meta, 29, last.bytes.slice(offset, offset + length));
  same(frame.dataBytes, blank(1024, 1024, 29), "frame 29 alone");
  assert.throws(() => P.frameRange(last.meta, 32), /not in this slab/);
  assert.throws(() => P.decodeFrame(last.meta, 29, last.bytes), /has 2097152 bytes/);
});

// ---- thumb, volume, index ------------------------------------------------------------------------------------------------

test("thumb: the JPEG the viewer's series list gets for the same picture", async (t) => {
  const preparer = preparerOf(t);
  const files = [fileOf("1.1"), transcoded(fileOf("2.1"), J2K), fileOf("3.1"), { ...F.colourClip(wasm, { frames: 2, rows: 40, cols: 90, overlay: true }) }];
  for (const file of files) {
    const study = studyOf([file]);
    const source = await sourceOf(t, [file]);
    const [item] = byKind(preparer.plan(study.instances, study.headers), "thumb");
    const [asset] = await runs(preparer, item, study);
    const asked = await source.wsRequest("studies.render", { studyInstanceUID: file.study, sopInstanceUID: file.sop, frameIndex: 0, format: "jpeg", viewportWidth: 220, viewportHeight: 120 });
    const thumb = P.decodeThumb(asset.meta, asset.bytes);
    assert.deepEqual([thumb.mimeType, thumb.width, thumb.height], [asked.mimeType, asked.width, asked.height]);
    same(thumb.dataBytes, asked.dataBytes, file.sop);
  }
});

test("volume: only one that isn't its frames in order, with the viewer's own bytes", async (t) => {
  const preparer = preparerOf(t);
  const shape = { frames: 10, rows: 24, cols: 20 };
  const plain = [F.enhancedVolume(wasm, { ...shape, ts: HTJ2K }), F.enhancedVolume(wasm, { ...shape, slopes: [1, 2] }), F.enhancedVolume(wasm, { ...shape, rgb: true, tilt: 20 })];
  for (const file of plain) {
    const study = studyOf([file]);
    assert.deepEqual(byKind(preparer.plan(study.instances, study.headers), "volume"), []);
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
    const items = byKind(preparer.plan(study.instances, study.headers), "volume");
    assert.equal(items.length, 1, name);
    const [asset] = await runs(preparer, items[0], study);
    const downsampled = name.includes("downsampled");
    assert.deepEqual(asset.key, { kind: "volume", uid: file.series, ...(downsampled ? { params: "2048" } : {}) });
    const source = await sourceOf(t, [file]);
    const asked = await source.wsRequest("studies.mprVolumeTexture", { studyInstanceUID: file.study, seriesInstanceUID: file.series, targetMaxDim: 2048 });
    const volume = P.decodeVolume(asset.meta, asset.bytes);
    assert.deepEqual(volume.texture, JSON.parse(JSON.stringify(asked.texture)), name);
    same(volume.dataBytes, asked.dataBytes, name);
  }
  // Single images, one file each: the tilt is in their positions.
  const base = wasm.datasetRead(fileOf("1.1").bytes);
  const slices = Array.from({ length: 5 }, (_, i) => {
    const document = { ...base, dataset: base.dataset.map((e) => ({ ...e })) };
    const set = (tag, value) => (document.dataset.find((e) => e.tag === tag).value = value);
    set(0x00080018, `${fileOf("1.1").series}.${20 + i}`);
    set(0x00200013, String(i + 1));
    set(0x00200032, ["-40", String(-40 + i), String(2.5 * i)]);
    return { bytes: wasm.datasetWrite(document, { bulkDataSource: fileOf("1.1").bytes }), path: `S/${i}`, study: F.STUDY_A1, series: fileOf("1.1").series };
  });
  const study = studyOf(slices);
  const [item] = byKind(preparer.plan(study.instances, study.headers), "volume");
  const [asset] = await runs(preparer, item, study);
  const source = await sourceOf(t, slices);
  const asked = await source.wsRequest("studies.mprVolumeTexture", { studyInstanceUID: F.STUDY_A1, seriesInstanceUID: slices[0].series, targetMaxDim: 2048 });
  same(asset.bytes, asked.dataBytes, "single images");
  // Over the viewer's limit there is none to prepare.
  const small = preparerOf(t, { maxVolumeBytes: 1000 });
  assert.deepEqual(byKind(small.plan(study.instances, study.headers), "volume"), []);
});

test("index: each instance as the header pass gives it with the host's header, the volume's plan, the slide's layout", async (t) => {
  const preparer = preparerOf(t);
  const direct = Worker.createDecodeHandler(F.memEnv(wasm));
  const groups = [
    [fileOf("1.1"), fileOf("1.2"), fileOf("1.3")],
    [transcoded(fileOf("2.1"), HTJ2K)],
    [fileOf("4.1")],
    [fileOf("5.1")],
    [F.enhancedVolume(wasm, { frames: 10, rows: 24, cols: 20, tilt: 20, ts: HTJ2K, slopes: [1, 2] })],
    F.syntheticSlide(wasm, { columns: 64, rows: 48, tile: 16, levels: [1, 2], extras: ["LABEL"], sparseHoles: [[0, 0]] }),
    [{ bytes: F.repoFile("ct.dcm") }],
    [{ bytes: F.repoFile("deflated.dcm") }],
  ];
  for (const files of groups) {
    const study = studyOf(files);
    study.entries[0].dicom["00100010"] = { vr: "PN", Value: [{ Alphabetic: "SYNTHETIC^CORRECTED" }] };
    const [item] = byKind(preparer.plan(study.instances, study.headers), "index");
    const [asset] = await runs(preparer, item, study);
    assert.deepEqual(asset.from.map((f) => f.headerContent), asset.from.map((f) => study.bySop.get(f.sop).state.headerContent));
    const index = P.decodeIndex(asset.meta, asset.bytes);
    assert.equal(index.series, study.instances[0].series);
    const sorted = [...study.entries].sort((a, b) => (`${a.state.sop}.dcm` < `${b.state.sop}.dcm` ? -1 : 1));
    const items = sorted.map(({ state, dicom, bytes }) => ({ id: state.sop, path: state.sop, readable: { kind: "bytes", bytes }, dicom }));
    const { result } = await direct.handle("header", { items });
    assert.deepEqual(index.instances.map((i) => ({ ...i, frameIndexFrom: null })), JSON.parse(JSON.stringify(result.map((r) => ({ ...r, frameIndexFrom: null, frameIndex: null })))).map((r, i) => ({ ...r, frameIndex: result[i].frameIndex })));
    assert.equal(index.instances.find((i) => i.id === study.entries[0].state.sop).metadata.PatientName, "SYNTHETIC^CORRECTED");
    const headers = result.map((r, i) => (r.frameIndex ? sorted[i].bytes.subarray(0, r.frameIndex.pixelDataOffset) : sorted[i].bytes));
    let plan = null;
    if (result.every((r) => r.metadata.SamplesPerPixel == 1 && Number(r.metadata.Rows) > 0) && result.reduce((n, r) => n + r.facts.frames, 0) > 1) { // eslint-disable-line eqeqeq
      try {
        plan = wasm.planVolume(headers);
      } catch {
        // No volume.
      }
    }
    assert.deepEqual(index.volumePlan, plan && { sops: sorted.map((e) => e.state.sop), plan });
    const slide = study.instances[0].sopClass === "1.2.840.10008.5.1.4.1.1.77.1.6";
    assert.deepEqual(index.slide, slide ? { layout: wasm.describeWsiLayout(headers), sopByInputIndex: sorted.map((e) => e.state.sop) } : null);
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
  const [item] = byKind(preparer.plan(study.instances, study.headers), "index");
  const [asset] = await runs(preparer, item, study);
  const { instances } = P.decodeIndex(asset.meta, asset.bytes);
  assert.deepEqual(instances.map((i) => [i.id, i.kind, i.reason]), [[good.sop, "dicom", undefined], [bad.sop, "unreadable", "truncated"]]);
});

// ---- privacy -------------------------------------------------------------------------------------------------------------

test("patient, study and series attributes are in no asset but the index, which names the header it has them from", async (t) => {
  const preparer = preparerOf(t);
  const files = [F.enhancedVolume(wasm, { frames: 10, rows: 24, cols: 20, tilt: 20, ts: HTJ2K }), transcoded(fileOf("2.1"), HTJ2K), { bytes: F.repoFile("dx2.dcm") }];
  const seen = new Set();
  for (const file of files) {
    const study = studyOf([file]);
    const { flat } = J.flatFromDicomJson(wasm, study.headers[0].dicom);
    const secrets = ["PatientName", "PatientID", "PatientBirthDate", "StudyDate", "StudyDescription", "SeriesDescription", "AccessionNumber", "StudyInstanceUID", "Manufacturer", "InstitutionName"]
      .map((key) => flat[key]).filter((value) => typeof value === "string" && value.length > 4);
    assert.ok(secrets.length >= 2);
    for (const item of preparer.plan(study.instances, study.headers)) {
      const { kind, uid } = item.produces[0].key;
      for (const asset of await runs(preparer, item, study)) {
        seen.add(kind);
        // A series' own UID is in the key of what is of a series, and starts with its study's here.
        const text = `${JSON.stringify({ meta: asset.meta, from: asset.from })}${Buffer.from(asset.bytes).toString("latin1")}`.replaceAll(uid, "");
        const found = secrets.filter((secret) => text.replaceAll(/"sop":"[^"]*"/g, "").includes(secret));
        if (kind === "index") assert.deepEqual(found, secrets);
        else assert.deepEqual(found, [], kind);
        assert.deepEqual(asset.from.map((f) => "headerContent" in f), asset.from.map(() => kind === "index"), kind);
      }
    }
  }
  assert.deepEqual([...seen].sort(), ["frames", "index", "thumb", "volume"]);
});

// ---- running -------------------------------------------------------------------------------------------------------------

test("an asset is named by the content it was made of: the plan's, or the snapshot's when the plan had none", async (t) => {
  const preparer = preparerOf(t);
  const file = transcoded(fileOf("2.1"), HTJ2K);
  const study = studyOf([file]);
  const items = preparer.plan(study.instances.map((i) => ({ ...i, content: undefined, bytes: "none" })), study.headers);
  for (const item of items) await runs(preparer, item, study);
  assert.equal(study.asked.snapshots, items.length);
  // Planned, then the file changed: the asset says the old content, and the host drops it.
  const [item] = byKind(preparer.plan(study.instances, study.headers), "frames");
  study.instances[0].content = "other";
  const [asset] = await preparer.run(item, { handle: study.handle });
  assert.deepEqual(asset.from, [{ sop: file.sop, content: contentOf(file.bytes) }]);
});

test("a file's header is read once for all the items that need it", async (t) => {
  const log = [];
  const preparer = preparerOf(t, { workers: 4, createWorker: scripted(framesAnswer(), log) });
  const study = longInstance(44);
  const items = byKind(preparer.plan(study.instances, study.headers), "frames");
  await Promise.all(items.map((item) => preparer.run(item, { handle: study.handle })));
  assert.equal(log.flatMap((w) => w.ops).filter((op) => op === "header").length, 1);
});

test("pending, failed storage and a damaged file each keep their code", async (t) => {
  const preparer = preparerOf(t);
  const file = F.enhancedVolume(wasm, { frames: 6, rows: 24, cols: 20, tilt: 20, ts: HTJ2K });
  const handleTo = (entry) => ({
    name: "f", isSameEntry: async () => false,
    createSyncAccessHandle: async () => {
      if (entry.fails) throw new Error("locked");
      return { getSize: () => entry.bytes.length, close() {}, read: (out, { at }) => (out.set(entry.bytes.subarray(at, at + out.length)), Math.min(out.length, Math.max(0, entry.bytes.length - at))) };
    },
  });
  const parts = (entry, length = file.bytes.length) => ({ kind: "parts", size: file.bytes.length, parts: [{ at: 0, handle: handleTo(entry), offset: 0, length }] });
  const holed = file.bytes.slice();
  holed.fill(0x55, file.bytes.length - 200, file.bytes.length - 20);
  const cases = [
    ["pending", parts({ bytes: file.bytes.subarray(0, 700) }, 700), (e) => e.code === "DV_DATA_PENDING" && e.needBytes > 700],
    ["storage", parts({ bytes: file.bytes, fails: true }), (e) => e.code === "DV_STORAGE_FAILED"],
    ["cut short", { kind: "bytes", bytes: file.bytes.subarray(0, file.bytes.length - 300) }, (e) => e.code === "DV_DATA_DAMAGED"],
    ["not DICOM", { kind: "bytes", bytes: new Uint8Array(2000).fill(7) }, (e) => e.code === "DV_DATA_DAMAGED"],
  ];
  for (const [name, readable, ok] of cases) {
    const study = studyOf([file]);
    study.entries[0].readable = readable;
    for (const item of preparer.plan(study.instances, study.headers)) {
      const { kind } = item.produces[0].key;
      const run = preparer.run(item, { handle: study.handle });
      if (kind === "index" && /cut|not/.test(name)) assert.equal(P.decodeIndex(...(([a]) => [a.meta, a.bytes])(await run)).instances[0].kind, "unreadable");
      else await assert.rejects(run, ok, `${name}: ${kind}`);
    }
  }
  // Where it ends in the middle of the frames, the ones that are there are no use to a slab; the rest arrives and it's made.
  const study = studyOf([file]);
  const items = preparer.plan(study.instances, study.headers);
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
    const [item] = byKind(preparer.plan(study.instances, study.headers), "frames");
    if (heals) await runs(preparer, item, study);
    else await assert.rejects(preparer.run(item, { handle: study.handle }), { code: "DV_DATA_DAMAGED" });
    assert.equal(scans, 1);
  }
});

// ---- abandoned, stuck, limits --------------------------------------------------------------------------------------------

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
    const preparer = preparerOf(t, { workers: 2, createWorker: scripted((op, msg) => (at(op === "frame" ? `frame ${msg.frameIndex}` : op) ? new Promise((r) => setTimeout(r, 30, answer(op, msg))) : answer(op, msg)), log) });
    const study = longInstance(16);
    const items = preparer.plan(study.instances, study.headers);
    const item = byKind(items, stop === "headers" ? "index" : "frames")[0];
    const { readable, headers } = study.handle;
    const never = new Promise(() => {});
    study.handle.readable = (sop) => (at("readable") ? never : readable(sop));
    study.handle.headers = (sops) => (at("headers") ? { [Symbol.asyncIterator]: () => ({ next: () => never }) } : headers(sops));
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
      worker.postMessage = (msg, transfer) => (msg.op === "volumeFinish" && hang ? reached() : postMessage.call(worker, msg, transfer));
      worker.terminate = () => ((entry.ended = true), terminate.call(worker));
      return worker;
    },
  });
  const study = studyOf([F.enhancedVolume(wasm, { frames: 10, rows: 24, cols: 20, tilt: 20 })]);
  const [item] = byKind(preparer.plan(study.instances, study.headers), "volume");
  const controller = new AbortController();
  const run = assert.rejects(preparer.run(item, { handle: study.handle, signal: controller.signal }), { name: "AbortError" });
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
  const preparer = preparerOf(t, { workers: 1, createWorker: scripted((op, msg) => (op === "header" ? gate.then(() => answer(op, msg)) : answer(op, msg))) });
  const study = longInstance(44);
  const [a, b] = byKind(preparer.plan(study.instances, study.headers), "frames");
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
      now += ms;
      for (const [key, timer] of [...timers]) if (timer.at <= now && timers.delete(key)) timer.fn();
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
  const preparer = preparerOf(t, { workers: 1, clock, createWorker: scripted((op, msg) => (op === "frame" && msg.frameIndex === 2 && stuck ? undefined : answer(op, msg)), log) });
  const study = longInstance(44);
  const [item, other] = byKind(preparer.plan(study.instances, study.headers), "frames");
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
  for (const [error, replaced] of [["unreachable", true], ["memory access out of bounds", true], ["codec: bad codestream", false]]) {
    const log = [];
    let fail = true;
    const answer = framesAnswer();
    const preparer = preparerOf(t, { workers: 1, createWorker: scripted((op, msg) => (op === "frame" && fail ? new Error(error) : answer(op, msg)), log) });
    const study = longInstance(8);
    const [item] = byKind(preparer.plan(study.instances, study.headers), "frames");
    await assert.rejects(preparer.run(item, { handle: study.handle }), { code: replaced ? "LOCAL_WORKER_FAILED" : "DV_DATA_DAMAGED" });
    fail = false;
    await runs(preparer, item, study);
    assert.equal(log.length, replaced ? 2 : 1, error);
  }
});

test("setLimits while it works: fewer workers, none, more; priority before order; memory lets one item in at least", async (t) => {
  const log = [];
  const held = [];
  const answer = framesAnswer();
  const busy = () => log.filter((w) => !w.ended).length;
  const preparer = preparerOf(t, { workers: 2, maxMemoryBytes: 1e12, createWorker: scripted((op, msg) => (op === "header" ? answer(op, msg) : new Promise((resolve) => held.push({ k: msg.frameIndex, go: () => resolve(answer(op, msg)) }))), log) });
  const study = longInstance(44);
  const [a, b] = byKind(preparer.plan(study.instances, study.headers), "frames");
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
  const items = byKind(preparer.plan(study.instances, study.headers), "frames");
  const all = items.map((item) => assert.rejects(preparer.run(item, { handle: study.handle }), { code: "LOCAL_SOURCE_CLOSED" }));
  await turns();
  preparer.close();
  await Promise.all(all);
  assert.deepEqual(log.map((w) => w.ended), [true]);
  await assert.rejects(preparer.run(items[0], { handle: study.handle }), { code: "LOCAL_SOURCE_CLOSED" });
});

test("an item that is none is refused", async (t) => {
  const preparer = preparerOf(t);
  for (const item of [null, {}, { produces: [], needs: ["1"] }, { produces: [{ key: { kind: "video", uid: "1" }, bytes: 1 }], needs: ["1"] }, { produces: [{ key: P.framesKey("1", 0, 1), bytes: 1 }, { key: P.indexKey("1"), bytes: 1 }], needs: ["1"] }]) {
    await assert.rejects(preparer.run(item, {}));
  }
});

// ---- canDecode -------------------------------------------------------------------------------------------------------------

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
    const decodes = await handler.handle("frame", Jobs.frameMessage({ ...record, readable }, 0, { output: "pixels", icc: "apply" })).then(() => true, () => false);
    assert.equal(answer === true, decodes, name);
    if (decodes) shown += 1;
    else {
      refused.push(name);
      assert.deepEqual(answer, { code: "DV_CODEC_UNSUPPORTED", detail: record.facts.ts });
    }
  }
  assert.ok(shown > 25, `${shown} files shown`);
  assert.ok(refused.includes("rtdose.dcm"), String(refused));
});

test("canDecode: an unknown syntax, one named in the header, none at all, an object without pixels", () => {
  const image = { "00280010": { vr: "US", Value: [4] }, "00280011": { vr: "US", Value: [4] } };
  assert.deepEqual(P.canDecode(image, "1.2.3.4"), { code: "DV_CODEC_UNSUPPORTED", detail: "1.2.3.4" });
  assert.deepEqual(P.canDecode({ ...image, "00020010": { vr: "UI", Value: [HEVC] } }), { code: "DV_CODEC_UNSUPPORTED", detail: HEVC });
  assert.deepEqual(P.canDecode({ ...image, "00083002": { vr: "UI", Value: [HEVC] } }), { code: "DV_CODEC_UNSUPPORTED", detail: HEVC });
  assert.equal(P.canDecode(image), true);
  assert.equal(P.canDecode({}, HEVC), true);
  assert.equal(P.canDecode(image, HTJ2K), true);
});

// ---- headless --------------------------------------------------------------------------------------------------------------

test("no DOM or WebGL global is touched, and none is left behind", () => {
  const script = `
    import fs from "node:fs";
    import path from "node:path";
    const F = await import(${JSON.stringify(path.join(__dirname, "fixtures.mjs"))});
    const wasmDir = await F.vendoredWasmDir();
    const glue = await import(path.join(wasmDir, "dcmnorm_wasm.js"));
    glue.initSync({ module: fs.readFileSync(path.join(wasmDir, "dcmnorm_wasm_bg.wasm")) });
    for (const name of Object.keys(globalThis)) if (/^(__)?dv/i.test(name) || globalThis.DVFrameIndexCache) delete globalThis[name];
    const touched = [];
    for (const name of ["window", "document", "HTMLElement", "HTMLCanvasElement", "OffscreenCanvas", "WebGLRenderingContext", "WebGL2RenderingContext", "localStorage", "sessionStorage", "indexedDB", "caches", "XMLHttpRequest"]) {
      Object.defineProperty(globalThis, name, { configurable: true, get() { touched.push(name); return undefined; } });
    }
    globalThis.fetch = () => touched.push("fetch");
    delete globalThis.DVFrameIndexCache;
    const before = new Set(Object.getOwnPropertyNames(globalThis));
    const P = await import(${JSON.stringify(path.join(__dirname, "../src/prepare/index.js"))});
    const bytes = F.enhancedVolume(glue, { frames: 10, rows: 24, cols: 20, tilt: 20, ts: "${HTJ2K}" }).bytes;
    const dicom = JSON.parse(glue.readJson(bytes, { format: "standard", keyStyle: "hex" }));
    const preparer = P.createPreparer({ createWorker: () => { throw new Error("none"); } });
    const items = preparer.plan([{ sop: "1.2", series: "1", sopClass: "1.3", transferSyntax: "${HTJ2K}", header: "ready", bytes: "complete", content: "c", headerContent: "h" }], { "1.2": dicom });
    P.canDecode(dicom, "${HTJ2K}");
    preparer.close();
    console.log(JSON.stringify({ touched, left: Object.getOwnPropertyNames(globalThis).filter((n) => !before.has(n)), kinds: items.map((i) => i.produces[0].key.kind) }));
  `;
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), { touched: [], left: [], kinds: ["index", "thumb", "volume", "frames"] });
});

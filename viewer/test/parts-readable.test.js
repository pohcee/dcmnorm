// The "parts" WorkerReadable (src/core/providers/worker-readable.js; docs/viewer-host-contract.md 3.4): one DICOM file laid
// over parts of OPFS files, over in-memory files that count their open handles. Real OPFS and real workers:
// test/browser/parts-readable.spec.js.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const CORE = path.join(__dirname, "../src/core");
let F;
let W;
let WR;
let Worker;
let Pool;
let X;
let wasm;
let files;

test.before(async () => {
  F = await import("./fixtures.mjs");
  W = await import(path.join(CORE, "decode/wasm-source.js"));
  WR = await import(path.join(CORE, "providers/worker-readable.js"));
  Worker = await import(path.join(CORE, "decode/decode-worker.js"));
  Pool = await import(path.join(CORE, "decode/decode-pool.js"));
  X = await import(path.join(CORE, "index/file-index.js"));
  wasm = await F.loadWasm();
  files = F.makeLocalFixtures(wasm);
});

// A disk of in-memory OPFS files: what is open now, the most that was, and each opening by file name.
function memoryDisk() {
  const disk = { live: 0, most: 0, opened: [], reads: 0 };
  // A new handle object per call, as a host that looks a file up twice gets.
  const handle = (entry) => ({
    kind: "file",
    name: entry.name,
    entry,
    isSameEntry: async (other) => other.entry === entry,
    getFile: async () => {
      if (entry.missing || entry.missingOnPage) throw Object.assign(new Error("not found"), { name: "NotFoundError" });
      return new Blob([entry.bytes]);
    },
    createSyncAccessHandle: async (options) => {
      assert.deepEqual(options, { mode: "read-only" });
      if (entry.missing) throw Object.assign(new Error("not found"), { name: "NotFoundError" });
      // Chromium opens a removed file all the same: its size and reads are then negative error codes read as unsigned.
      const { removed } = entry;
      if (entry.fails) throw Object.assign(new Error("locked"), { name: "NoModificationAllowedError" });
      disk.opened.push(entry.name);
      disk.live += 1;
      disk.most = Math.max(disk.most, disk.live);
      let open = true;
      return {
        getSize: () => (removed ? 2 ** 64 : entry.bytes.length),
        read(out, { at }) {
          assert.ok(open, "read of a closed handle");
          disk.reads += 1;
          if (removed || entry.breaks) return 2 ** 32 - 4;
          const from = entry.bytes.subarray(at, at + out.length);
          out.set(from);
          return from.length;
        },
        close() {
          if (!open) return;
          open = false;
          disk.live -= 1;
        },
      };
    },
  });
  disk.file = (name, bytes) => {
    const entry = { name, bytes };
    return { entry, handle: () => handle(entry) };
  };
  return disk;
}

const counting = (n) => Uint8Array.from({ length: n }, (_, i) => (i * 7 + (i >> 8)) & 255);

// `bytes` over `count` files of about the same size, each with some bytes of something else before the part.
function overFiles(disk, name, bytes, count, { available = bytes.length } = {}) {
  const parts = [];
  for (let i = 0; i < count; i += 1) {
    const at = Math.floor((available * i) / count);
    const end = Math.floor((available * (i + 1)) / count);
    const before = 5 + i;
    const held = new Uint8Array(before + end - at).fill(0xee);
    held.set(bytes.subarray(at, end), before);
    parts.push({ at, handle: disk.file(`${name}-${i}`, held).handle(), offset: before, length: end - at });
  }
  return { kind: "parts", size: bytes.length, parts };
}

// Each of `list` as one part of a single file.
function inOneFile(disk, name, list) {
  const pack = new Uint8Array(list.reduce((n, b) => n + b.length, 0));
  const file = disk.file(name, pack);
  let at = 0;
  return list.map((bytes) => {
    pack.set(bytes, at);
    const readable = { kind: "parts", size: bytes.length, parts: [{ at: 0, handle: file.handle(), offset: at, length: bytes.length }] };
    at += bytes.length;
    return readable;
  });
}

const pending = (needBytes) => (error) => {
  assert.equal(error.code, "DV_DATA_PENDING");
  assert.equal(error.needBytes, needBytes);
  return true;
};

async function opened(readable, run) {
  const r = await WR.openReadable(readable);
  try {
    return await run(r);
  } finally {
    WR.closeReadable(r);
  }
}

test("a file over three others reads as itself: over boundaries, whole, and past its end", async () => {
  const disk = memoryDisk();
  const bytes = counting(700 * 1024 + 3);
  const readable = overFiles(disk, "a", bytes, 3);
  const plain = WR.toSyncSource({ kind: "bytes", bytes });
  await opened(readable, (r) => {
    assert.equal(disk.live, 3);
    const source = WR.toSyncSource(r);
    assert.equal(source.size, bytes.length);
    const cut = readable.parts[1].at;
    for (const [offset, length] of [[0, 10], [cut - 3, 7], [cut - 1, 1], [cut, 1], [10, bytes.length - 20], [0, bytes.length], [5, 0], [bytes.length - 4, 100], [bytes.length, 4], [bytes.length + 9, 4]]) {
      F.assertBytesEqual(source.read(offset, length), plain.read(offset, length), `${length} at ${offset}`);
    }
    for (let offset = 0; offset < bytes.length; offset += 9973) F.assertBytesEqual(source.read(offset, 131), plain.read(offset, 131), `131 at ${offset}`);
    F.assertBytesEqual(WR.readAll(r), bytes);
  });
  assert.equal(disk.live, 0);
  for (const [offset, length] of [[0, 4], [readable.parts[1].at - 2, 9], [bytes.length - 2, 50], [bytes.length + 1, 5]]) {
    F.assertBytesEqual(await WR.readRange(readable, offset, length), plain.read(offset, length), `page: ${length} at ${offset}`);
  }
  F.assertBytesEqual((await WR.toBytesReadable(readable)).bytes, bytes);
});

test("what is not there yet is pending; what is there is read, whatever the read-ahead", async () => {
  const disk = memoryDisk();
  const bytes = counting(1000);
  const readable = overFiles(disk, "a", bytes, 2, { available: 600 });
  await opened(readable, (r) => {
    const source = WR.toSyncSource(r);
    assert.deepEqual([source.size, source.available], [1000, 600]);
    F.assertBytesEqual(source.read(0, 600), bytes.subarray(0, 600));
    F.assertBytesEqual(source.read(599, 1), bytes.subarray(599, 600));
    assert.throws(() => source.read(599, 2), pending(601));
    assert.throws(() => source.read(700, 10), pending(710));
    assert.throws(() => source.read(900, 500), pending(1000), "needBytes is never more than the file");
    assert.equal(source.read(1000, 1).length, 0, "past the file: as for any file");
    assert.throws(() => WR.readAll(r), pending(1000));
  });
  F.assertBytesEqual(await WR.readRange(readable, 590, 10), bytes.subarray(590, 600));
  await assert.rejects(WR.readRange(readable, 590, 11), pending(601));
  await assert.rejects(WR.toBytesReadable(readable), pending(1000));
  const none = { kind: "parts", size: 10, parts: [] };
  await opened(none, (r) => assert.throws(() => WR.toSyncSource(r).read(0, 4), pending(4)));
});

test("parts with a hole, an overlap, the wrong order or bad numbers are refused before anything is opened", async () => {
  const disk = memoryDisk();
  const handle = disk.file("a", counting(100)).handle();
  handle.getFile = async () => assert.fail("read");
  const part = (at, length, more = {}) => ({ at, handle, offset: 0, length, ...more });
  const bad = {
    "a hole": [part(0, 10), part(11, 10)],
    "not from the start": [part(1, 10)],
    "an overlap": [part(0, 10), part(9, 10)],
    "the wrong order": [part(10, 10), part(0, 10)],
    "past the file's end": [part(0, 41)],
    "a negative length": [part(0, -1)],
    "a broken offset": [part(0, 10, { offset: 1.5 })],
    "no handle": [part(0, 10, { handle: null })],
    "no part": [null],
    "no list": undefined,
  };
  for (const [what, parts] of Object.entries(bad)) {
    const readable = { kind: "parts", size: 40, parts };
    await assert.rejects(WR.openReadable(readable), { code: "DV_STORAGE_FAILED" }, what);
    await assert.rejects(WR.readRange(readable, 0, 1), { code: "DV_STORAGE_FAILED" }, what);
    assert.throws(() => WR.toSyncSource(readable), { code: "DV_STORAGE_FAILED" }, what);
  }
  await assert.rejects(WR.openReadable({ kind: "parts", size: -1, parts: [] }), { code: "DV_STORAGE_FAILED" });
  assert.deepEqual(disk.opened, []);
  assert.throws(() => WR.toSyncSource({ kind: "parts", size: 40, parts: [part(0, 10)] }), /openReadable/);
});

test("a file that holds less than its part says is a storage failure, not a shorter file", async () => {
  const disk = memoryDisk();
  const readable = overFiles(disk, "a", counting(100), 2);
  readable.parts[1].handle.entry.bytes = new Uint8Array(20);
  await opened(readable, (r) => {
    const source = WR.toSyncSource(r);
    assert.equal(source.read(0, 50).length, 50);
    assert.throws(() => source.read(40, 20), { code: "DV_STORAGE_FAILED" });
  });
  await assert.rejects(WR.readRange(readable, 40, 40), { code: "DV_STORAGE_FAILED" });
});

test("one handle per file, however many parts and handle objects; all closed, also when one can't be opened", async () => {
  const disk = memoryDisk();
  const bytes = counting(300);
  const file = disk.file("pack", bytes);
  const other = disk.file("pack", bytes); // another folder's file of the same name
  const parts = [0, 1, 2].map((i) => ({ at: i * 100, handle: file.handle(), offset: 200 - i * 100, length: 100 }));
  parts.push({ at: 300, handle: other.handle(), offset: 0, length: 100 });
  const r = await WR.openReadable({ kind: "parts", size: 400, parts });
  assert.equal(disk.live, 2);
  F.assertBytesEqual(WR.toSyncSource(r).read(95, 10), Uint8Array.from([...bytes.subarray(295, 300), ...bytes.subarray(100, 105)]));
  assert.equal(await WR.openReadable(r), r, "already open");
  WR.closeReadable(r);
  WR.closeReadable(r);
  assert.equal(disk.live, 0);
  assert.throws(() => WR.toSyncSource(r), /openReadable/, "closed");

  const broken = overFiles(disk, "b", bytes, 3);
  broken.parts[2].handle.entry.fails = true;
  await assert.rejects(WR.openReadable(broken), (e) => e.code === "DV_STORAGE_FAILED" && e.cause.name === "NoModificationAllowedError");
  assert.equal(disk.live, 0);

  const opfs = await WR.openReadable({ kind: "opfs", handle: file.handle() });
  F.assertBytesEqual(WR.readAll(opfs), bytes);
  WR.closeReadable(opfs);
  assert.equal(disk.live, 0);
});

// ---- through the decode worker's code and the local source ------------------------------------------------------------

// Workers as the module worker runs them: openReadable, toSyncSource and readAll themselves. A "bytes" readable takes the
// same way.
const workerOf = () => Worker.createInProcessWorker(Worker.createDecodeHandler({ wasm, syncSource: WR.toSyncSource, readWhole: WR.readAll }));

function providerOf(entries) {
  return {
    kind: "host",
    async *list() {
      for (const [i, e] of entries.entries()) yield { id: String(i), path: e.path, size: e.size };
    },
    readable: async (id) => entries[Number(id)].readable,
  };
}

async function openSource(entries) {
  const source = W.createWasmSource({ provider: providerOf(entries), workers: 2, createWorker: workerOf, frameIndexCache: false });
  const ready = await source.ready;
  if (ready.patients.length) source.selectPatient(ready.patients[0].patientKey);
  return { source, ready };
}

// Everything the viewer asks of study A1 (and of a clip): its answers' bytes and facts.
async function answers(source) {
  const out = {};
  const keep = async (name, promise) => {
    const { dataBytes, ...rest } = await promise;
    out[name] = { bytes: dataBytes && Buffer.from(dataBytes).toString("base64"), rest: JSON.stringify(rest, (key, value) => (/Ms$|^generatedAt$/.test(key) ? undefined : value)) };
  };
  const study = { studyInstanceUID: F.STUDY_A1 };
  const sop = (n) => ({ ...study, sopInstanceUID: `${F.STUDY_A1}.${n}` });
  await keep("metadata", source.wsRequest("studies.metadata", study));
  for (const n of ["1.1", "1.2", "1.3", "3.1"]) await keep(`texture ${n}`, source.wsRequest("studies.imageTexture", sop(n)));
  for (const frameIndex of [0, 1, 2]) await keep(`frame ${frameIndex}`, source.wsRequest("studies.imageTexture", { ...sop("2.1"), frameIndex }));
  await keep("stack", source.wsRequest("studies.imageStackTexture", sop("2.1")));
  await keep("volume", source.wsRequest("studies.mprVolumeTexture", { ...study, seriesInstanceUID: `${F.STUDY_A1}.1` }));
  await keep("render", source.wsRequest("studies.render", { ...sop("2.1"), frameIndex: 1, format: "png" }));
  await keep("pdf", source.wsRequest("studies.pdf", sop("5.1")));
  return out;
}

test("headers, frames, volumes, whole reads and a PDF are the plain file's: over three files, and packed in one", async () => {
  const study = files.filter((f) => f.study === F.STUDY_A1 && !f.video);
  const entries = (readables) => study.map((f, i) => ({ path: f.path, size: f.bytes.length, readable: readables[i] }));
  const plain = await openSource(entries(study.map((f) => ({ kind: "bytes", bytes: f.bytes }))));
  const want = await answers(plain.source);
  assert.equal(Buffer.from(want.pdf.bytes, "base64").subarray(0, F.PDF.length).equals(Buffer.from(F.PDF)), true);
  plain.source.close();

  const disk = memoryDisk();
  const layouts = {
    "each over three files": study.map((f, i) => overFiles(disk, `f${i}`, f.bytes, 3)),
    "all in one file": inOneFile(disk, "pack", study.map((f) => f.bytes)),
  };
  for (const [what, readables] of Object.entries(layouts)) {
    const { source, ready } = await openSource(entries(readables));
    assert.deepEqual(ready.unreadable, [], what);
    const got = await answers(source);
    for (const key of Object.keys(want)) assert.deepEqual(got[key], want[key], `${what}: ${key}`);
    source.close();
    assert.equal(disk.live, 0, `${what}: every handle closed`);
  }
});

test("a file read whole (no File Meta, deflated) and a video over parts are the plain file's", async () => {
  const clip = new Uint8Array(fs.readFileSync(path.join(__dirname, "../../test/files/video/h264/h264_open_gop.dcm")));
  const ct = files.find((f) => f.sop === `${F.STUDY_A1}.1.1`).bytes;
  const cases = { raw: F.stripMeta(ct), deflated: wasm.transcode(ct, "1.2.840.10008.1.2.1.99"), video: clip };
  for (const [what, bytes] of Object.entries(cases)) {
    const disk = memoryDisk();
    const results = [];
    for (const readable of [{ kind: "bytes", bytes }, overFiles(disk, what, bytes, 3)]) {
      const { source } = await openSource([{ path: "a.dcm", size: bytes.length, readable }]);
      const [{ studyUid }] = source.studies();
      const { metadata } = await source.wsRequest("studies.metadata", { studyInstanceUID: studyUid });
      const ids = { studyInstanceUID: studyUid, sopInstanceUID: metadata.series[0].instances[0].SOPInstanceUID };
      const { dataBytes } = await source.wsRequest("studies.imageTexture", { ...ids, frameIndex: what === "video" ? 13 : 0 });
      results.push(dataBytes);
      source.close();
    }
    F.assertBytesEqual(results[1], results[0], what);
    assert.equal(disk.live, 0);
  }
});

test("a multi-frame object that is still arriving: the frames that are there draw, the others are pending", async () => {
  const bytes = files.find((f) => f.sop === `${F.STUDY_A1}.2.1`).bytes;
  const frameBytes = 24 * 20 * 2;
  const index = wasm.indexFrames(bytes, {});
  const available = index.spans[2] + index.spans[3]; // two frames of three
  const disk = memoryDisk();
  const pool = Pool.createDecodePool({ workers: 1, createWorker: workerOf });
  const ask = (op, frameIndex, readable, more) => {
    const span = [index.spans[2 * frameIndex], index.spans[2 * frameIndex + 1]];
    return pool.run(op, { file: { id: "a", readable, size: bytes.length, frames: 3 }, frameIndex, span, pixel: index.pixel, pixelDataOffset: index.pixelDataOffset, ...more });
  };
  const asked = { frame: { values: null, output: "pixels" }, render: { options: { format: "png" } } };
  for (const [op, more] of Object.entries(asked)) {
    for (const frameIndex of [0, 1]) {
      const got = await ask(op, frameIndex, overFiles(disk, "a", bytes, 2, { available }), more);
      const want = await ask(op, frameIndex, { kind: "bytes", bytes }, more);
      F.assertBytesEqual(got.dataBytes, want.dataBytes, `${op} ${frameIndex}`);
    }
    // The code and needBytes come through the worker's protocol and the pool.
    await assert.rejects(ask(op, 2, overFiles(disk, "a", bytes, 2, { available }), more), pending(available + frameBytes), op);
  }
  pool.terminate();
  assert.equal(disk.live, 0);
});

for (const [what, refused, expected] of [
  ["is still arriving", { kind: "pending", needBytes: 99 }, { code: "DV_DATA_PENDING", needBytes: 99 }],
  ["storage fails to give", { kind: "unreadable", reason: "storage" }, { code: "DV_STORAGE_FAILED" }],
]) test(`a wrong frame index of a file that ${what} is kept until the file can be read again`, async () => {
  const bytes = files.find((f) => f.sop === `${F.STUDY_A1}.2.1`).bytes;
  const headers = [];
  const createWorker = () => {
    const handler = Worker.createDecodeHandler({ wasm, syncSource: WR.toSyncSource, readWhole: WR.readAll });
    return Worker.createInProcessWorker({
      async handle(op, msg, using) {
        if (op === "frame" && headers.length < 3) throw Object.assign(new Error("bad frame span"), { code: "FRAME_SPAN_INVALID" });
        if (op !== "header" || !msg.items.length) return handler.handle(op, msg, using);
        headers.push(msg);
        return headers.length === 2 ? { result: msg.items.map(({ id, path: p }) => ({ id, path: p, ...refused })) } : handler.handle(op, msg, using);
      },
    });
  };
  const source = W.createWasmSource({ provider: providerOf([{ path: "a", size: bytes.length, readable: { kind: "bytes", bytes } }]), workers: 1, createWorker, frameIndexCache: false });
  const { patients } = await source.ready;
  source.selectPatient(patients[0].patientKey);
  const ids = { studyInstanceUID: F.STUDY_A1, sopInstanceUID: `${F.STUDY_A1}.2.1`, frameIndex: 1 };
  await assert.rejects(source.wsRequest("studies.imageTexture", ids), expected);
  const got = await source.wsRequest("studies.imageTexture", ids);
  const want = wasm.exportFrameTexture(bytes, { frameIndex: 1, compression: "none" });
  F.assertBytesEqual(got.dataBytes, want.payload || want.data);
  assert.equal(headers.length, 3);
  source.close();
});

test("a header that is still arriving is pending, not unreadable, and takes no other file with it", async () => {
  const disk = memoryDisk();
  const ct = files.find((f) => f.sop === `${F.STUDY_A1}.1.1`).bytes;
  const report = files.find((f) => f.pdf).bytes;
  const encapsulated = F.transcodedMultiframe(wasm, "1.2.840.10008.1.2.4.201");
  const at = wasm.indexFrames(encapsulated, {}).spans[2];
  const cut = files.find((f) => f.kind === "truncated").bytes;
  const entries = [
    { path: "whole", readable: overFiles(disk, "whole", ct, 2) },
    { path: "nothing", readable: { kind: "parts", size: ct.length, parts: [] } },
    { path: "head", readable: overFiles(disk, "head", ct, 2, { available: 300 }) },
    { path: "pdf", readable: overFiles(disk, "pdf", report, 2, { available: report.length - 20 }) },
    { path: "fragments", readable: overFiles(disk, "fragments", encapsulated, 2, { available: at }) },
    { path: "cut", readable: overFiles(disk, "cut", cut, 2) },
  ];
  const pool = Pool.createDecodePool({ workers: 1, createWorker: workerOf });
  const results = await pool.run("header", { items: entries.map((e, id) => ({ ...e, id: String(id) })) });
  assert.deepEqual(results.map((r) => [r.path, r.kind]), [["whole", "dicom"], ["nothing", "pending"], ["head", "pending"], ["pdf", "pending"], ["fragments", "pending"], ["cut", "unreadable"]]);
  for (const [i, r] of results.entries()) {
    if (r.kind !== "pending") continue;
    const { size, parts } = entries[i].readable;
    const available = parts.reduce((n, p) => n + p.length, 0);
    assert.ok(r.needBytes > available && r.needBytes <= size, `${r.path}: ${r.needBytes}`);
  }
  const listed = await X.indexFiles(providerOf(entries), { readHeaders: (items) => (items.length ? pool.run("header", { items }) : []) });
  assert.deepEqual(listed.unreadable.map((u) => [u.path, u.reason]), [["nothing", "pending"], ["head", "pending"], ["pdf", "pending"], ["fragments", "pending"], ["cut", "truncated"]]);
  pool.terminate();
  assert.equal(disk.live, 0);
});

test("a video that is still arriving is pending and can be asked for again", async () => {
  const bytes = new Uint8Array(fs.readFileSync(path.join(__dirname, "../../test/files/video/h264/h264_open_gop.dcm")));
  const disk = memoryDisk();
  const readable = overFiles(disk, "v", bytes, 2, { available: bytes.length >> 1 });
  const pool = Pool.createDecodePool({ workers: 1, createWorker: workerOf });
  await assert.rejects(pool.run("videoIndex", { file: { id: "v", readable, size: bytes.length } }), (e) => e.code === "DV_DATA_PENDING" && e.needBytes > bytes.length >> 1);
  const index = await pool.run("videoIndex", { file: { id: "v", readable: overFiles(disk, "w", bytes, 2), size: bytes.length } });
  assert.equal(index.frames, 36);
  pool.terminate();
  assert.equal(disk.live, 0);
});

function removedFiles(disk, bytes) {
  const parts = overFiles(disk, "removed", bytes, 3);
  const opfs = disk.file("removed", bytes);
  const broken = disk.file("broken", bytes);
  for (const entry of [parts.parts[2].handle.entry, opfs.entry]) entry.removed = entry.missingOnPage = true;
  broken.entry.breaks = broken.entry.missingOnPage = true;
  return { "a removed file": parts, "a removed opfs file": { kind: "opfs", handle: opfs.handle() }, "an opfs file that doesn't read": { kind: "opfs", handle: broken.handle() } };
}

// Readables of `bytes` whose storage fails: {what: readable}.
function failing(disk, bytes) {
  const hole = overFiles(disk, "hole", bytes, 3);
  hole.parts.splice(1, 1);
  const missing = overFiles(disk, "missing", bytes, 3);
  missing.parts[2].handle.entry.missing = true;
  const short = overFiles(disk, "short", bytes, 3);
  short.parts[2].handle.entry.bytes = short.parts[2].handle.entry.bytes.slice(0, 20);
  const gone = disk.file("gone", bytes);
  gone.entry.missing = true;
  return { "a bad layout": hole, "a missing file": missing, "a short file": short, "a missing opfs file": { kind: "opfs", handle: gone.handle() }, ...removedFiles(disk, bytes) };
}

test("an instance whose storage fails is listed for that; the one beside it opens", async () => {
  const good = files.find((f) => f.sop === `${F.STUDY_A1}.1.1`).bytes;
  const multi = files.find((f) => f.sop === `${F.STUDY_A1}.2.1`).bytes;
  // As a native file, one that is scanned, one without Pixel Data and one read whole.
  const kinds = { native: multi, encapsulated: F.transcodedMultiframe(wasm, "1.2.840.10008.1.2.4.201"), pdf: files.find((f) => f.pdf).bytes, raw: F.stripMeta(multi), DICOMDIR: files.find((f) => f.kind === "dicomdir").bytes };
  const disk = memoryDisk();
  const pool = Pool.createDecodePool({ workers: 1, createWorker: workerOf });
  for (const [kind, bytes] of Object.entries(kinds)) {
    for (const [what, bad] of Object.entries(failing(disk, bytes))) {
      const items = [{ id: "0", path: kind, readable: bad }, { id: "1", path: "good", readable: overFiles(disk, "good", good, 2) }];
      const [first, second] = await pool.run("header", { items });
      assert.deepEqual(first, { id: "0", path: kind, kind: "unreadable", reason: "storage" }, `${kind}, ${what}`);
      assert.equal(second.kind, "dicom", `${kind}, ${what}`);
    }
  }
  pool.terminate();

  const bad = Object.values(failing(disk, multi));
  const entries = [...bad.map((readable, i) => ({ path: `bad${i}`, readable })), { path: "good", readable: overFiles(disk, "good", good, 2) }];
  const { source, ready } = await openSource(entries);
  assert.deepEqual(ready.unreadable, bad.map((_, i) => ({ path: `bad${i}`, reason: "storage" })));
  const image = await source.wsRequest("studies.imageTexture", { studyInstanceUID: F.STUDY_A1, sopInstanceUID: `${F.STUDY_A1}.1.1` });
  assert.ok(image.dataBytes.length);
  source.close();
  assert.equal(disk.live, 0);
});

test("a handle that can't give an access handle is that instance's storage failure where the browser has them", async () => {
  const disk = memoryDisk();
  const list = files.filter((f) => f.kind === "dicom").slice(0, 3);
  const readables = list.map((f, i) => overFiles(disk, `h${i}`, f.bytes, 2));
  // What a directory's handle, or one that went through a copy by hand, looks like.
  readables[1].parts[1].handle = { kind: "directory", name: "h1-1" };
  const worker = workerOf(wasm);
  const pool = Pool.createDecodePool({ workers: 1, createWorker: () => worker });
  const items = list.map((f, i) => ({ id: String(i), path: f.path, readable: readables[i] }));
  const had = globalThis.FileSystemFileHandle;
  try {
    globalThis.FileSystemFileHandle = class {
      createSyncAccessHandle() {}
    };
    const results = await pool.run("header", { items });
    assert.deepEqual(results.map((r) => [r.kind, r.reason]), [["dicom", undefined], ["unreadable", "storage"], ["dicom", undefined]]);
    globalThis.FileSystemFileHandle = class {};
    await assert.rejects(pool.run("header", { items }), { code: "LOCAL_OPFS_UNSUPPORTED" });
  } finally {
    if (had === undefined) delete globalThis.FileSystemFileHandle;
    else globalThis.FileSystemFileHandle = had;
    pool.terminate();
  }
  assert.equal(disk.live, 0);
});

test("a frame, a render, a volume and the page's read of an instance whose storage fails say so by code", async () => {
  const bytes = files.find((f) => f.sop === `${F.STUDY_A1}.2.1`).bytes;
  const index = wasm.indexFrames(bytes, {});
  const disk = memoryDisk();
  const pool = Pool.createDecodePool({ workers: 1, createWorker: workerOf });
  const at = { frameIndex: 2, span: [index.spans[4], index.spans[5]], pixel: index.pixel, pixelDataOffset: index.pixelDataOffset };
  const jobs = {
    frame: ["frame", { ...at, values: null, output: "pixels" }],
    "frame without an index": ["frame", { frameIndex: 2 }],
    render: ["render", { ...at, options: {} }],
    "render without an index": ["render", { frameIndex: 2, options: {} }],
    videoIndex: ["videoIndex", {}],
  };
  for (const [what, readable] of Object.entries(failing(disk, bytes))) {
    for (const [job, [op, msg]] of Object.entries(jobs)) {
      await assert.rejects(pool.run(op, { ...msg, file: { id: "a", readable, size: bytes.length, frames: 3 } }), { code: "DV_STORAGE_FAILED" }, `${job}, ${what}`);
    }
    await assert.rejects(pool.run("volumePlan", { files: [{ id: "a", readable, pixelDataOffset: null }] }), { code: "DV_STORAGE_FAILED" }, `volumePlan, ${what}`);
    await assert.rejects(WR.readRange(readable, 0, bytes.length), { code: "DV_STORAGE_FAILED" }, `readRange, ${what}`);
    await assert.rejects(WR.toBytesReadable(readable), { code: "DV_STORAGE_FAILED" }, `toBytesReadable, ${what}`);
  }
  pool.terminate();
  assert.equal(disk.live, 0);
});

test("a header scan opens all files of its one instance, each once, and releases them all", async () => {
  const ct = files.find((f) => f.sop === `${F.STUDY_A1}.1.1`).bytes;
  const disk = memoryDisk();
  const handler = Worker.createDecodeHandler({ wasm, syncSource: WR.toSyncSource, readWhole: WR.readAll });
  const items = [0, 1].map((i) => ({ id: String(i), path: `i${i}`, readable: overFiles(disk, `i${i}`, ct, 60) }));
  const { result } = await Worker.runJob(handler, { op: "header", items });
  assert.deepEqual(result.map((r) => r.kind), ["dicom", "dicom"]);
  assert.equal(disk.live, 0, "released when the job ends, the worker lives on");
  assert.equal(disk.opened.length, 120);
  assert.equal(new Set(disk.opened).size, 120, "each opened once");
  assert.ok(disk.most >= 60 && disk.most <= 64, `${disk.most}: one instance's files and at most four idle ones`);
  handler.dispose();
});

test("a job opens the files it reads, and few at a time", async () => {
  const bytes = files.find((f) => f.sop === `${F.STUDY_A1}.2.1`).bytes;
  const index = wasm.indexFrames(bytes, {});
  const pool = Pool.createDecodePool({ workers: 1, createWorker: workerOf });
  // Twelve files: a frame's job opens only those its span (and the header) are in.
  const disk = memoryDisk();
  const readable = overFiles(disk, "a", bytes, 12);
  const span = [index.spans[4], index.spans[5]];
  const header = [0, index.pixelDataOffset];
  const within = ([offset, length]) => readable.parts.filter((p) => p.at < offset + length && offset < p.at + p.length).map((p) => p.handle.name);
  const frame = await pool.run("frame", { file: { id: "a", readable, size: bytes.length, frames: 3 }, frameIndex: 2, span, pixel: index.pixel, values: null, output: "pixels", pixelDataOffset: index.pixelDataOffset });
  F.assertBytesEqual(frame.dataBytes, bytes.subarray(span[0], span[0] + span[1]));
  const needed = [...new Set([...within(header), ...within(span)])];
  assert.deepEqual([...disk.opened].sort(), needed.sort());
  assert.ok(needed.length < 12);

  // Many files' headers: one instance at a time, each over a file of its own.
  const many = memoryDisk();
  const ct = files.find((f) => f.sop === `${F.STUDY_A1}.1.1`).bytes;
  const items = Array.from({ length: 40 }, (_, i) => ({ id: String(i), path: `i${i}`, readable: overFiles(many, `i${i}`, ct, 1) }));
  const headers = await pool.run("header", { items });
  assert.ok(headers.every((r) => r.kind === "dicom"));
  assert.ok(many.most <= 8, `${many.most} handles at once`);
  many.most = 0;
  const slices = files.filter((f) => f.series === `${F.STUDY_A1}.1`);
  const planFiles = slices.map((f, i) => ({ id: String(i), readable: overFiles(many, `s${i}`, f.bytes, 3), pixelDataOffset: wasm.indexFrames(f.bytes, {}).pixelDataOffset }));
  assert.equal((await pool.run("volumePlan", { files: planFiles })).slices.length, 3);
  assert.ok(many.most <= 8, `${many.most} handles at once`);

  // Many instances in one file: opened once for the job.
  const packed = memoryDisk();
  const inPack = inOneFile(packed, "pack", Array.from({ length: 40 }, () => ct));
  await pool.run("header", { items: inPack.map((r, i) => ({ id: String(i), path: `p${i}`, readable: r })) });
  assert.deepEqual(packed.opened, ["pack"]);
  pool.terminate();
  assert.deepEqual([disk.live, many.live, packed.live], [0, 0, 0]);
});

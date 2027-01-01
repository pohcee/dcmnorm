// Byte ranges on demand (docs/viewer-host-contract.md 3.5, contract 1.2): a host that brings any byte range of an instance
// lets the viewer read a slide's header, find its frames (offset tables, or a walk of the fragments) and fetch only the tiles
// it draws. RangedFrames (src/core/storage/ranged-index.js) over in-memory files, parts with holes (worker-readable.js), and the
// StorageSource over the fake storage that serves what is demanded (src/testing/fake-storage.js onDemand).
const test = require("node:test");
const assert = require("node:assert/strict");

let K;
let F;
let wasm;
let R;
let WR;

const JPEG = "1.2.840.10008.1.2.4.50";
const J2K = "1.2.840.10008.1.2.4.90";

test.before(async () => {
  K = await import("./storage-kit.mjs");
  ({ F, wasm } = K);
  R = await import("../src/core/storage/ranged-index.js");
  WR = await import("../src/core/providers/worker-readable.js");
});

// One level of a synthetic slide: `columns` x `rows` pixels in `tile` px tiles, native, or transcoded to `ts` with `table`.
function level({ columns = 1024, rows = 768, tile = 64, ts = null, table = "bot", sparseHoles = [] } = {}) {
  const [base] = F.syntheticSlide(wasm, { columns, rows, tile, levels: [1], sparseHoles });
  const bytes = ts ? F.withOffsetTables(wasm, wasm.transcode(base.bytes, ts), { table }) : base.bytes;
  return { bytes, sop: base.sop };
}

const sourceOf = (bytes) => ({ size: bytes.length, read: (offset, length) => bytes.subarray(offset, offset + length) });

// The header op's frame index and metadata of the bytes [0, n) of `bytes` (what the viewer has when it looks for frames).
function headerOf(bytes, n) {
  const index = wasm.indexFrames(sourceOf(bytes), { availableBytes: n });
  const metadata = JSON.parse(wasm.readJson(bytes.subarray(0, index.pixelDataOffset)));
  return { index: { ...index, spans: Array.from(index.spans || []) }, metadata };
}

// RangedFrames over `bytes`, every read counted.
function framesOf(bytes, opts = {}) {
  const reads = [];
  const header = headerOf(bytes, R.headWanted({ size: bytes.length }));
  const found = new R.RangedFrames({
    ...header, size: bytes.length, ...opts,
    read: async (ranges) => {
      reads.push(...ranges);
      return ranges.map(([offset, length]) => bytes.slice(offset, offset + length));
    },
  });
  return { found, reads, read: () => reads.reduce((n, [, length]) => n + length, 0) };
}

const wholeSpans = (bytes) => Array.from(wasm.indexFrames(sourceOf(bytes), {}).spans);

test("headWanted: 64 KiB first, then what the header op needs and twice what is there, never past the file", () => {
  assert.equal(R.headWanted({ size: 10e6 }), 65536);
  assert.equal(R.headWanted({ size: 1000 }), 1000);
  assert.equal(R.headWanted({ size: 10e6, available: 65536, needBytes: 70000 }), 131072);
  assert.equal(R.headWanted({ size: 10e6, available: 65536, needBytes: 300000 }), 300000);
  // What the header op said it needs is there: it looks again before more is asked for.
  assert.equal(R.headWanted({ size: 10e6, available: 131072, needBytes: 70000 }), 131072);
  assert.equal(R.headWanted({ size: 10e6, available: 65536 }), 65536);
});

test("mergeRanges and uncovered: what parts with holes still lack of some ranges", () => {
  assert.deepEqual(R.mergeRanges([[10, 5], [0, 4], [14, 6], [30, 0]]), [[0, 4], [10, 10]]);
  const parts = [{ at: 0, length: 100 }, { at: 200, length: 50 }];
  assert.deepEqual(R.uncovered(parts, [[50, 200]]), [[100, 100]]);
  assert.deepEqual(R.uncovered(parts, [[0, 10], [210, 10]]), []);
  assert.deepEqual(R.uncovered(parts, [[240, 20], [300, 8]]), [[250, 10], [300, 8]]);
  assert.deepEqual(R.uncovered([], [[5, 5]]), [[5, 5]]);
});

for (const [name, ts, table, method] of [
  ["native", null, null, "native"],
  ["JPEG with a Basic Offset Table", JPEG, "bot", "bot"],
  ["JPEG with an Extended Offset Table", JPEG, "eot", "eot"],
  ["JPEG with neither (the fragments are walked)", JPEG, "none", "scan"],
  ["JPEG 2000 with a Basic Offset Table", J2K, "bot", "bot"],
  ["JPEG 2000 with an Extended Offset Table", J2K, "eot", "eot"],
  ["JPEG 2000 with neither (the fragments are walked)", J2K, "none", "scan"],
]) {
  test(`RangedFrames finds the frames of a ${name} level as indexFrames does, from few bytes`, async () => {
    const { bytes } = level({ ts, table });
    const { found, read } = framesOf(bytes);
    const whole = wholeSpans(bytes);
    const last = whole.length / 2 - 1;
    assert.equal(await found.ensure(last), true);
    assert.equal(found.method, method);
    assert.deepEqual(Array.from(found.spans), whole);
    assert.equal(found.complete, true);
    const pixelBytes = bytes.length - headerOf(bytes, 65536).index.valueOffset;
    // A table: a few small reads; a walk: 16 bytes a fragment (or 64 KiB windows of small fragments). Never the frames.
    if (method === "native") assert.equal(read(), 0);
    // (an Extended Offset Table is read whole: 16 bytes a frame)
    else if (method !== "scan") assert.ok(read() < 300 + 16 * (last + 1), `${read()} bytes read for a table`);
    else assert.ok(read() <= Math.max(pixelBytes, 16 * (last + 1)) + 65536, `${read()} bytes read for a walk`);
  });
}

test("the walk stops at the frame wanted: frame 3 of 192 needs the item headers of the first 5 fragments", async () => {
  const { bytes } = level({ ts: J2K, table: "none" });
  const { found, reads } = framesOf(bytes);
  assert.equal(await found.ensure(3), true);
  assert.deepEqual(found.spanOf(3), wholeSpans(bytes).slice(6, 8));
  assert.ok(found.spans.length / 2 < 10, `${found.spans.length / 2} frames walked`);
  assert.ok(reads.length <= 8, `${reads.length} reads`);
  assert.equal(found.complete, false);
  // Further on, it goes on from there.
  assert.equal(await found.ensure(40), true);
  assert.deepEqual(found.spanOf(40), wholeSpans(bytes).slice(80, 82));
});

test("a Basic Offset Table that doesn't point at frames is dropped for the walk; so is every table with tables: false", async () => {
  const { bytes } = level({ ts: JPEG, table: "bot" });
  const broken = bytes.slice();
  const index = headerOf(bytes, 65536).index;
  // The second entry of the table points 2 bytes into the first frame's item.
  const view = new DataView(broken.buffer);
  const botAt = index.valueOffset + 8;
  const n = view.getUint32(botAt + 4 * (index.pixel.numberOfFrames >> 1), true);
  view.setUint32(botAt + 4 * (index.pixel.numberOfFrames >> 1), n + 2, true);
  const { found } = framesOf(broken);
  assert.equal(await found.ensure(5), true);
  assert.equal(found.method, "scan");
  assert.deepEqual(found.spanOf(5), wholeSpans(bytes).slice(10, 12));
  const untrusted = framesOf(bytes, { tables: false });
  assert.equal(await untrusted.found.ensure(5), true);
  assert.equal(untrusted.found.method, "scan");
});

test("frames that can't be found by ranges say why: no item where Pixel Data's value starts", async () => {
  const { bytes } = level({ ts: JPEG, table: "none" });
  const broken = bytes.slice();
  const index = headerOf(bytes, 65536).index;
  broken[index.valueOffset + 2] = 0x11; // the Basic Offset Table's item tag
  const { found } = framesOf(broken);
  assert.equal(await found.ensure(0), false);
  assert.equal(found.unsupported, "fragments_ambiguous");
});

test("sparse parts: reads within them work, a read of a hole is DV_DATA_PENDING with its range; without `sparse` a hole is refused", async () => {
  const bytes = new Uint8Array(1000).map((_, i) => i & 255);
  const disk = (await import("../src/testing/disks.js")).memoryDisk();
  const a = await disk.write("a", bytes.subarray(0, 100));
  const b = await disk.write("b", bytes.subarray(500, 600));
  const parts = [{ at: 0, handle: a, offset: 0, length: 100 }, { at: 500, handle: b, offset: 0, length: 100 }];
  const sparse = await WR.openReadable({ kind: "parts", size: 1000, parts, sparse: true });
  const source = WR.toSyncSource(sparse);
  assert.equal(source.available, 100);
  assert.deepEqual(Array.from(source.read(510, 4)), [254, 255, 0, 1]);
  assert.throws(() => source.read(90, 20), (error) => error.code === "DV_DATA_PENDING" && error.needBytes === 110 && JSON.stringify(error.needRange) === "[90,20]");
  assert.deepEqual(Array.from(await WR.readRange({ kind: "parts", size: 1000, parts, sparse: true }, 595, 5)), [83, 84, 85, 86, 87]);
  WR.closeReadable(sparse);
  await assert.rejects(WR.openReadable({ kind: "parts", size: 1000, parts }), (error) => error.code === "DV_STORAGE_FAILED" && /hole/.test(error.message));
  assert.equal(WR.partsCover(parts, 0, 100), true);
  assert.equal(WR.partsCover(parts, 99, 501), false);
});

// ---- the source over a host that brings ranges -------------------------------------------------------------------------

// A slide (`levels`, each transcoded to `ts` with `table`) listed with its headers and no bytes, on a fake storage that
// brings what is demanded.
function rangedSlide({ columns = 2048, rows = 1536, tile = 128, levels = [1, 4, 16], ts = null, table = "bot", onDemand = { bytes: true }, sparseHoles = [] } = {}) {
  const files = F.syntheticSlide(wasm, { columns, rows, tile, levels, sparseHoles });
  const objects = files.map((f) => K.objectOf(ts ? F.withOffsetTables(wasm, wasm.transcode(f.bytes, ts), { table }) : f.bytes));
  const storage = K.createFakeStorage({ onDemand });
  const study = storage.study(objects[0].study);
  study.list(objects, { listing: "complete", summary: K.summaryOf(objects[0].study, objects) });
  // Of a host that brings single frames: each as it is in the file, without the fragment's item header.
  study.serveFrames = async ({ sop, indexes }) => {
    const { bytes } = objects.find((o) => o.sop === sop);
    const spans = wholeSpans(bytes);
    return { transferSyntax: ts, frames: indexes.map((k) => bytes.slice(spans[2 * k] + 8, spans[2 * k] + spans[2 * k + 1])) };
  };
  const source = K.openSource(storage, objects[0].study);
  const fetched = () => [...study.fetched.values()].reduce((a, b) => a + b, 0);
  const total = objects.reduce((n, o) => n + o.size, 0);
  return { objects, storage, study, source, fetched, total, columns, rows, tile };
}

const tileOf = (source, object, frameIndex, more = {}) => source.wsRequest("studies.wsiTile", { studyInstanceUID: object.study, sopInstanceUID: object.sop, frameIndex, ...more });
const layoutOf = (source, object) => source.wsRequest("studies.wsiLayout", { studyInstanceUID: object.study, seriesInstanceUID: object.series });
const near = (a, b, tolerance) => a.every((v, i) => Math.abs(v - b[i]) <= tolerance);

for (const [name, ts, table, tolerance] of [
  ["uncompressed", null, null, 0],
  ["JPEG, Basic Offset Table", JPEG, "bot", 6],
  ["JPEG, Extended Offset Table", JPEG, "eot", 6],
  ["JPEG 2000, no offset table", J2K, "none", 2],
]) {
  test(`a slide of a host that brings ranges (${name}): its layout and a tile of each level from a small part of its bytes`, async () => {
      // Compressed tiles of one colour are small: a larger slide, so that what is read for headers doesn't make up the file.
    const slide = rangedSlide(ts ? { ts, table, columns: 8192, rows: 6144 } : {});
    const { source, objects, study } = slide;
    try {
      await source.ready;
      const { layout } = await layoutOf(source, objects[0]);
      assert.equal(layout.levels.length, 3);
      for (const [i, object] of objects.entries()) {
        const across = Math.ceil(Math.round(slide.columns / [1, 4, 16][i]) / slide.tile);
        const k = Math.min(object.frames - 1, across + 1); // the second tile of the second row
        const answer = await tileOf(source, object, k);
        assert.ok(near(F.tileColour(answer), F.slideTileColour(i, k % across, Math.floor(k / across)), tolerance), `level ${i} tile ${k}: ${F.tileColour(answer)}`);
      }
      const fetched = slide.fetched();
      assert.ok(fetched < slide.total / 4, `${fetched} of ${slide.total} bytes fetched`);
      // Nothing was ever asked for whole: every demand names byte ranges of slides.
      for (const items of study.demands) for (const item of items) assert.ok(Array.isArray(item.ranges) && !item.series && !item.frames, JSON.stringify(item));
      // The base level was never read whole.
      assert.notEqual(study.snapshot().instances[0].bytes, "complete");
    } finally {
      source.close();
    }
  });
}

test("a TILED_SPARSE level read by ranges: its tiles by their positions, a hole has no frame", async () => {
  const slide = rangedSlide({ ts: JPEG, table: "bot", columns: 8192, rows: 6144, levels: [1, 4], sparseHoles: [[1, 0], [3, 2]] });
  const { source, objects } = slide;
  try {
    await source.ready;
    const { layout } = await layoutOf(source, objects[0]);
    const base = layout.levels.find((l) => l.level.sopInstanceUid === objects[0].sop);
    assert.ok(base, "the base level is in the layout");
    // Frame 1 is the tile at column 2 of row 0 (column 1 is a hole).
    const answer = await tileOf(source, objects[0], 1);
    assert.ok(near(F.tileColour(answer), F.slideTileColour(0, 2, 0), 6), `${F.tileColour(answer)}`);
    assert.ok(slide.fetched() < slide.total / 4, `${slide.fetched()} of ${slide.total} bytes fetched`);
  } finally {
    source.close();
  }
});

test("the demand: a tile's range at its request's priority, ahead of what is loaded ahead; a cancelled tile is asked for no more", async () => {
  const slide = rangedSlide({ ts: JPEG, table: "bot" });
  const { source, objects, study } = slide;
  try {
    await source.ready;
    await layoutOf(source, objects[0]);
    const base = objects[0];
    // One tile first: its frames are then found (the Basic Offset Table, checked).
    assert.ok(F.tileColour(await tileOf(source, base, 100)));
    // The host brings nothing more by itself now: what is demanded stays in the demand.
    study.serve = null;
    // Frames past the 64 KiB read for the header (a JPEG tile of one colour is under 1 KiB).
    const shown = tileOf(source, base, 120);
    const ahead = tileOf(source, base, 150, { priority: "prefetch" });
    const gone = tileOf(source, base, 190);
    for (const p of [shown, ahead, gone]) p.catch(() => {});
    const said = () => study.demands.at(-1) || [];
    const sopItems = () => said().filter((item) => item.sop === base.sop);
    await K.until(() => sopItems().some((i) => i.priority === "next") && sopItems().filter((i) => i.priority === "interactive").length, "the tiles' ranges in the demand");
    const index = wasm.indexFrames(sourceOf(base.bytes), {});
    const spanOf = (k) => [index.spans[2 * k], index.spans[2 * k + 1]];
    const interactive = sopItems().find((i) => i.priority === "interactive").ranges;
    const next = sopItems().find((i) => i.priority === "next").ranges;
    assert.deepEqual(interactive, R.mergeRanges([spanOf(120), spanOf(190)]));
    assert.deepEqual(next, [spanOf(150)]);
    assert.ok(said().findIndex((i) => i.priority === "interactive") < said().findIndex((i) => i.priority === "next"));
    source.cancel([gone.requestId]);
    await K.until(() => JSON.stringify(sopItems().find((i) => i.priority === "interactive")?.ranges) === JSON.stringify([spanOf(120)]), "the cancelled tile out of the demand");
    // Brought: the tiles come.
    study.serve = (items) => study._serveRanges(items);
    study.serve(said());
    assert.ok(F.tileColour(await shown));
    assert.ok(F.tileColour(await ahead));
    await K.until(() => said().every((item) => item.sop !== base.sop), "nothing more of the base level wanted");
  } finally {
    source.close();
  }
});

test("a host without onDemand gets the whole series demanded, as before 1.2: no ranges", async () => {
  const slide = rangedSlide({ onDemand: null, levels: [1, 4] });
  const { source, objects, study } = slide;
  try {
    await source.ready;
    // The panes' view: one slide pane, which needs its whole series.
    source.demand(() => ({ panes: [{ studyUid: objects[0].study, series: objects[0].series, images: objects.map((o) => ({ sop: o.sop, frames: o.frames })), shown: [] }] }));
    await K.until(() => study.demands.length, "a demand");
    assert.deepEqual(study.demands.at(-1), [{ series: objects[0].series, priority: "visible" }]);
    assert.ok(study.demands.flat().every((item) => !item.ranges));
  } finally {
    source.close();
  }
});

test("a slide of a host that brings no more than is asked for is all there with its header; otherwise it is still coming", async () => {
  for (const [onDemand, done] of [[{ bytes: true, rest: false }, true], [{ bytes: true }, false]]) {
    const { source, objects, fetched } = rangedSlide({ onDemand, levels: [1, 4] });
    try {
      await source.ready;
      await K.until(() => source.studyState(objects[0].study).total === objects.length, "both levels listed");
      const state = source.studyState(objects[0].study);
      assert.equal(state.done, done);
      assert.equal(state.arriving, done ? 0 : objects.length);
      assert.equal(fetched(), 0);
    } finally {
      source.close();
    }
  }
});

test("a slide pane of a host that brings ranges: its series' headers are demanded as ranges, never the series whole", async () => {
  const slide = rangedSlide({ levels: [1, 4] });
  const { source, objects, study } = slide;
  study.serve = null;
  try {
    await source.ready;
    source.demand(() => ({ panes: [{ studyUid: objects[0].study, series: objects[0].series, images: objects.map((o) => ({ sop: o.sop, frames: o.frames })), shown: [] }] }));
    await K.until(() => study.demands.length, "a demand");
    const items = study.demands.at(-1);
    assert.deepEqual(items.map((i) => i.sop).sort(), objects.map((o) => o.sop).sort());
    for (const item of items) assert.deepEqual(item, { sop: item.sop, ranges: [[0, 65536]], priority: "visible" });
  } finally {
    source.close();
  }
});

test("a slide whose smallest level is large is fetched for its picture only where one tile of it will do", async () => {
  for (const [onDemand, size, isAsked] of [[null, 10e6, true], [null, 60e6, false], [{ bytes: true }, 60e6, true]]) {
    const { source, objects: [base], study } = rangedSlide({ onDemand, levels: [1] });
    study.serve = null;
    study.list([{ ...base, size }], { listing: "complete", summary: K.summaryOf(base.study, [base]) });
    try {
      await source.ready;
      const picture = { studyUid: base.study, sop: base.sop, frame: 0, frames: base.frames };
      source.demand(() => ({ panes: [], pictures: [picture] }));
      await new Promise((resolve) => setTimeout(resolve, 300));
      const asked = (study.demands.at(-1) || []).filter((item) => item.sop === base.sop && item.priority === "thumbnail");
      assert.equal(asked.length, isAsked ? 1 : 0, `${size} bytes, ${JSON.stringify(onDemand)}`);
      // One that is shown is fetched, however large it is.
      source.demand(() => ({ panes: [{ studyUid: base.study, series: base.series, images: [{ sop: base.sop, frames: base.frames }], shown: [], first: { sop: base.sop, frame: 0, frames: base.frames } }], pictures: [picture] }));
      await K.until(() => (study.demands.at(-1) || []).some((item) => item.priority === "interactive"), "the pane's");
    } finally {
      source.close();
    }
  }
});

// ---- single frames (contract 1.5) ----------------------------------------------------------------------------------------

// Larger than what is read for the headers: the tiles that are asked for lie beyond.
const LARGE = { columns: 8192, rows: 6144, levels: [1] };
const FRAMED = { bytes: true, rest: false, frames: true };
const texels = ({ texture, dataBytes }) => ({ ...texture, dataBytes: Buffer.from(dataBytes).toString("base64") });

for (const [name, ts] of [["JPEG", JPEG], ["JPEG 2000", J2K]]) {
  test(`a tile of a ${name} file without an offset table comes by its number: nothing is walked, and it is the same picture`, async () => {
    const given = { ts, table: "none", ...LARGE };
    const framed = rangedSlide({ ...given, onDemand: FRAMED });
    const walked = rangedSlide(given);
    try {
      const [base] = framed.objects;
      const [one, other] = await Promise.all([tileOf(framed.source, base, 2000), tileOf(walked.source, walked.objects[0], 2000)]);
      assert.deepEqual(texels(one), texels(other));
      assert.deepEqual(framed.study.framed.map(({ sop, indexes, priority }) => ({ sop, indexes, priority })), [{ sop: base.sop, indexes: [2000], priority: "interactive" }]);
      assert.ok(framed.fetched() <= 65536, `${framed.fetched()} bytes of the file read`);
      assert.ok(walked.fetched() > framed.fetched());
    } finally {
      framed.source.close();
      walked.source.close();
    }
  });
}

test("a picture that is rendered (a thumbnail) comes by its number too", async () => {
  const { source, objects: [base], study } = rangedSlide({ ts: JPEG, table: "none", ...LARGE, onDemand: FRAMED });
  try {
    const picture = await source.wsRequest("studies.render", { studyInstanceUID: base.study, sopInstanceUID: base.sop, frameIndex: 2000 });
    assert.ok(picture.dataBytes.length > 100);
    assert.equal(study.framed.length, 1);
  } finally {
    source.close();
  }
});

test("the picture of a slide that no pane shows comes when it is asked for, as a thumbnail", async () => {
  const { source, objects: [base], study } = rangedSlide({ ts: JPEG, table: "none", ...LARGE, onDemand: FRAMED });
  try {
    await source.ready;
    assert.equal(source.arrived(base.study, base.sop, 0), false);
    assert.equal(source.comesWhenAsked(base.study, base.sop), true);
    assert.equal(source.comesWhenAsked(base.study, "1.2.3"), false);
    const picture = await source.wsRequest("studies.render", { studyInstanceUID: base.study, sopInstanceUID: base.sop, frameIndex: 2000, viewportWidth: 220, viewportHeight: 120, format: "jpeg", priority: "thumbnail" });
    assert.ok(picture.dataBytes.length > 100);
    assert.deepEqual(study.framed.map(({ indexes, priority }) => [indexes, priority]), [[[2000], "thumbnail"]]);
  } finally {
    source.close();
  }
});

for (const [name, ts, table] of [["Basic", JPEG, "bot"], ["Extended", J2K, "eot"], ["no need of an", null, null]]) {
  test(`a file with ${name} Offset Table is read by ranges, although its host brings single frames`, async () => {
    const { source, objects: [base], study } = rangedSlide({ ts, table, ...LARGE, onDemand: FRAMED });
    try {
      assert.ok(F.tileColour(await tileOf(source, base, 2000)));
      assert.equal(study.framed.length, 0);
    } finally {
      source.close();
    }
  });
}

test("a tile that several wait for is asked for once, and its request ends with the last of them; that isn't taken for a refusal", async () => {
  const { source, objects: [base], study } = rangedSlide({ ts: JPEG, table: "none", ...LARGE, onDemand: FRAMED });
  try {
    const serve = study.serveFrames;
    study.serveFrames = () => new Promise(() => {});
    const both = [tileOf(source, base, 2000), tileOf(source, base, 2000)];
    for (const p of both) p.catch(() => {});
    await K.until(() => study.framed.length, "the frame is asked for");
    source.cancel([both[0].requestId]);
    assert.equal(study.framed[0].signal.aborted, false);
    source.cancel([both[1].requestId]);
    assert.equal(study.framed[0].signal.aborted, true);
    assert.equal(study.framed.length, 1);
    study.serveFrames = serve;
    assert.ok(F.tileColour(await tileOf(source, base, 2000)));
    assert.equal(study.framed.length, 2);
  } finally {
    source.close();
  }
});

for (const [name, serve] of [
  ["refuses", async () => { throw new Error("HTTP 429"); }],
  ["answers in another transfer syntax", async () => ({ transferSyntax: "1.2.840.10008.1.2.1", frames: [new Uint8Array(100)] })],
  ["answers with nothing", async () => ({ transferSyntax: JPEG, frames: [] })],
]) {
  test(`a host that ${name}: the tile is looked for in the file, and no other frame is asked for`, async () => {
    const { source, objects: [base], study, columns, tile } = rangedSlide({ ts: JPEG, table: "none", ...LARGE, onDemand: FRAMED });
    study.serveFrames = serve;
    try {
      const across = columns / tile;
      assert.ok(near(F.tileColour(await tileOf(source, base, 2000)), F.slideTileColour(0, 2000 % across, Math.floor(2000 / across)), 6));
      assert.ok(F.tileColour(await tileOf(source, base, 2010)));
      assert.equal(study.framed.length, 1);
    } finally {
      source.close();
    }
  });
}

test("a frame that came damaged fails alone, and is asked for anew the next time", async () => {
  const { source, objects: [base], study } = rangedSlide({ ts: JPEG, table: "none", ...LARGE, onDemand: FRAMED });
  const serve = study.serveFrames;
  study.serveFrames = async () => ({ transferSyntax: JPEG, frames: [new Uint8Array(100)] });
  try {
    await assert.rejects(tileOf(source, base, 2000), /decode/i);
    study.serveFrames = serve;
    assert.ok(F.tileColour(await tileOf(source, base, 2000)));
    assert.deepEqual(study.framed.map(({ indexes }) => indexes), [[2000], [2000]]);
  } finally {
    source.close();
  }
});

test("a frame that came as it can't be read (its span is wrong) doesn't end the others: they are still asked for by number", async () => {
  const { source, objects: [base], study } = rangedSlide({ ts: JPEG, table: "none", ...LARGE, onDemand: FRAMED });
  try {
    assert.ok(F.tileColour(await tileOf(source, base, 2000)));
    const frameRecord = source._frameRecord.bind(source);
    source._frameRecord = (record, k) => {
      const made = frameRecord(record, k);
      if (k === 2001 && made !== record) made.frameIndex.spans[2 * k] += 4;
      return made;
    };
    await assert.rejects(tileOf(source, base, 2001));
    source._frameRecord = frameRecord;
    assert.ok(F.tileColour(await tileOf(source, base, 2002)));
    assert.ok(F.tileColour(await tileOf(source, base, 2001)));
    assert.deepEqual(study.framed.map(({ indexes: [k] }) => k), [2000, 2001, 2002, 2001]);
  } finally {
    source.close();
  }
});

test("a request for several frames asks for each once, and what is kept is counted once", async () => {
  const { source, objects: [base], study } = rangedSlide({ ts: JPEG, table: "none", ...LARGE, onDemand: FRAMED });
  try {
    const answer = await source.wsRequest("studies.imageStackTexture", { studyInstanceUID: base.study, sopInstanceUID: base.sop, frameStart: 2000, frameCount: 6 });
    assert.equal(answer.texture.depth, 6);
    assert.deepEqual(study.framed.map(({ indexes: [k] }) => k).sort(), [2000, 2001, 2002, 2003, 2004, 2005]);
    assert.equal(source._broughtBytes, [...source._brought.values()].reduce((n, { item }) => n + item.length, 0));
  } finally {
    source.close();
  }
});

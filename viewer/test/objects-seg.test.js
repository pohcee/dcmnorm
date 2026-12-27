// The segmentation builder (src/core/objects/seg.js): a model that was drawn becomes a file, is read back by dcmnorm-wasm, and has the same
// pixels, places and words.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");

globalThis.DVPrivateTags = require("../src/viewer/private-tags.js");
(globalThis.DV = globalThis.DV || {}).supersededSopUids = require("../src/viewer/study-store.js").supersededSopUids;
const M = require("../src/viewer/segmentation-model.js");

let E, S, wasm;
test.before(async () => {
  E = await import("../src/core/objects/encode.js");
  S = await import("../src/core/objects/seg.js");
  wasm = await (await import("./fixtures.mjs")).loadWasm();
  await E.initObjects(wasm);
});

const [STUDY, SERIES, FOR] = ["2.25.4001", "2.25.4002", "2.25.4003"];
const NOW = new Date("2026-12-26T10:00:00Z");
const facts = () => ({ studyUid: STUDY, values: { "00100010": "Müller^Jörg", "00100020": "SYN-SEG", "00080020": "20260101" } });
const [ROWS, COLUMNS] = [33, 300]; // two tiles wide

function stack(slices = 4) {
  const geometry = (k) => ({ position: [10, 20, 30 + 2 * k], row: [1, 0, 0], column: [0, 0.8, 0.6], spacing: [0.8, 0.7] });
  return {
    kind: "planes", isOfImages: true, frameOfReference: FOR, matrix: null, stepMm: 2,
    planes: Array.from({ length: slices }, (_, k) => ({ rows: ROWS, columns: COLUMNS, sources: [{ sop: `2.25.500${k}`, frame: 0 }], geometry: geometry(k), spacing: [0.8, 0.7] })),
  };
}
const clip = (frames = 4) => ({
  kind: "image", isOfImages: true, frameOfReference: null, matrix: null, stepMm: null,
  planes: Array.from({ length: frames }, (_, frame) => ({ rows: ROWS, columns: COLUMNS, sources: [{ sop: "2.25.6001", frame }], geometry: null, spacing: null })),
});
const headerOf = (more = {}) => (sop) => ({ SOPClassUID: "1.2.840.10008.5.1.4.1.1.2", SOPInstanceUID: sop, SeriesInstanceUID: SERIES, Rows: ROWS, Columns: COLUMNS, ...more });

function drawn(grid, { encoding = "binary", overlap = "replace" } = {}) {
  const model = new M.Segmentation({ id: "2.25.7001", title: "Liver and vessel", grid, encoding });
  const fraction = encoding === "fractional";
  const liver = model.addSegment({ uid: "2.25.7101", name: "Liver", color: [200, 60, 40], type: { value: "10200004", scheme: "SCT", meaning: "Liver" }, category: { value: "123037004", scheme: "SCT", meaning: "Anatomical Structure" } }, { fraction });
  const gone = model.addSegment({ uid: "2.25.7102", name: "Nothing" }, { fraction });
  const vessel = model.addSegment({ uid: "2.25.7103", name: "Vessel", laterality: "L", source: { kind: "automatic", name: "Vesselnet", version: "2.1" }, edited: true }, { fraction });
  const edit = model.beginEdit();
  const box = (x, y, w, h, value = 1) => ({ x, y, w, h, data: new Uint8Array(w * h).fill(value) });
  edit.paint(liver.slot, 1, box(250, 3, 12, 5, fraction ? 200 : 1), { overlap });
  edit.paint(liver.slot, 2, box(0, 0, 3, 2, fraction ? 7 : 1), { overlap });
  edit.paint(vessel.slot, 1, box(258, 4, 9, 9, fraction ? 90 : 1), { overlap });
  edit.commit();
  return { model, liver, gone, vessel };
}

const build = (model, more = {}) => S.buildSegmentation({ facts: facts(), metadata: { series: [] }, model, title: model.title, headerOf: headerOf(), by: "Ana", user: "ana", supersedes: ["2.25.1"], now: NOW, ...more });
const read = (built) => {
  const { bytes } = E.encodeObject(built);
  const seg = wasm.readSegmentation(bytes);
  const d = seg.describe();
  const frame = (i) => {
    const [from, length] = seg.frameRange(i);
    return seg.decodeFrame(i, bytes.subarray(Number(from), Number(from) + Number(length)));
  };
  return { d, frame, flat: JSON.parse(wasm.readJson(bytes)) };
};

for (const [name, grid] of [["planes", stack()], ["image", clip()]]) {
  test(`binary, ${name}: only what holds something is written, with its places, words and pixels`, () => {
    const { model, liver, vessel } = drawn(grid);
    const built = build(model, name === "image" ? { headerOf: headerOf({ NumberOfFrames: 4, FrameOfReferenceUID: FOR }) } : {});
    const { d, frame, flat } = read(built);
    assert.equal(d.type, "binary");
    assert.equal(d.layout, name);
    assert.deepEqual(d.segments.map((s) => [s.number, s.label, s.trackingUid, s.algorithmType, s.algorithmName, s.algorithmVersion, s.laterality]), [
      [1, "Liver", "2.25.7101", "MANUAL", null, null, null], [2, "Nothing", "2.25.7102", "MANUAL", null, null, null], [3, "Vessel", "2.25.7103", "SEMIAUTOMATIC", "Vesselnet", "2.1", "L"],
    ]);
    assert.equal(d.segments[0].type.codeMeaning, "Liver");
    assert.equal(d.segments[2].type.codeMeaning, "Tissue");
    assert.deepEqual([...d.frames.segment], [1, 1, 3]);
    const [a, b] = name === "planes" ? ["2.25.5001", "2.25.5002"] : ["2.25.6001", "2.25.6001"];
    assert.deepEqual([...d.frames.source].map((s) => d.references[s].sopInstanceUid), [a, b, a]);
    assert.deepEqual([...d.frames.sourceFrame], name === "planes" ? [0, 0, 0] : [1, 2, 1]);
    for (const [i, slot, plane] of [[0, liver.slot, 1], [1, liver.slot, 2], [2, vessel.slot, 1]]) assert.deepEqual(frame(i), model.maskOf(slot, plane));
    if (name === "planes") {
      assert.deepEqual(d.planes.map((p) => p.position), [[10, 20, 32], [10, 20, 34]]);
      assert.deepEqual([d.frameOfReferenceUid, d.pixelSpacing, d.spacingBetweenSlices], [FOR, [0.8, 0.7], 2]);
    } else assert.equal(flat.FrameOfReferenceUID, undefined);
    assert.equal(Number(flat.SeriesNumber), 9910);
    assert.equal(flat.PatientID, "SYN-SEG");
    assert.equal(d.contentDescription, "Liver and vessel");
    assert.deepEqual(JSON.parse(DVPrivateTags.privateText(flat, DVPrivateTags.ELEMENT_MARKER)), { v: 1, user: "ana", set: "seg:2.25.7001", supersedes: ["2.25.1"], savedAt: NOW.toISOString() });
    // It names the source of each frame in the standard's words, and that its pixels are the same.
    const [frameItem] = flat.PerFrameFunctionalGroupsSequence;
    const source = frameItem.DerivationImageSequence[0].SourceImageSequence[0];
    assert.equal(source.SpatialLocationsPreserved, "YES");
    assert.equal(source.ReferencedFrameNumber === undefined, name === "planes");
  });
}

test("what is read back can be drawn on and written again, the same", () => {
  const { model } = drawn(stack());
  const { d, frame } = read(build(model));
  const { model: again, frames } = M.fromDescription(d, { id: model.id, title: "Again" });
  for (const f of frames) again.addFrame(f.slot, f.plane, { x: 0, y: 0, w: COLUMNS, h: ROWS, data: frame(f.index) });
  const twice = read(build(again));
  assert.deepEqual(twice.d.segments, d.segments);
  assert.deepEqual(twice.d.planes, d.planes);
  for (let i = 0; i < d.numberOfFrames; i++) assert.deepEqual(twice.frame(i), frame(i));
});

test("overlapping segments: binary has both, a label map refuses", () => {
  const { model, liver, vessel } = drawn(stack(), { overlap: "allow" });
  const { frame } = read(build(model));
  assert.deepEqual(frame(0), model.maskOf(liver.slot, 1));
  assert.deepEqual(frame(2), model.maskOf(vessel.slot, 1));
  assert.ok(frame(0).some((v, i) => v && frame(2)[i]));
  model.encoding = "labelmap";
  assert.throws(() => E.encodeObject(build(model)), /seg_overlap/);
});

test("a label map, also of more than 255 segments", () => {
  const { model, liver, vessel } = drawn(stack(), { encoding: "labelmap" });
  const { d, frame } = read(build(model));
  assert.equal(d.type, "labelmap");
  const [a, b] = [model.maskOf(liver.slot, 1), model.maskOf(vessel.slot, 1)];
  assert.deepEqual(frame(0), a.map((v, i) => (v ? 1 : b[i] ? 3 : 0)));
  const many = new M.Segmentation({ id: "2.25.7002", grid: stack(1), encoding: "labelmap" });
  const edit = many.beginEdit();
  for (let i = 0; i < 300; i++) edit.paint(many.addSegment({ uid: `2.25.8${i}`, name: `S${i}` }).slot, 0, { x: i, y: 0, w: 1, h: 1, data: new Uint8Array([1]) });
  edit.commit();
  const wide = read(build(many));
  assert.equal(wide.d.bytesPerPixel, 2);
  const values = new Uint16Array(wide.frame(0).slice().buffer);
  assert.deepEqual([...values.subarray(0, COLUMNS)], Array.from({ length: COLUMNS }, (_, i) => i + 1));
});

test("probabilities keep their values", () => {
  const { model, liver } = drawn(stack(), { encoding: "fractional" });
  const { d, frame } = read(build(model));
  assert.equal(d.type, "fractional");
  assert.deepEqual([...d.frames.segment], [1, 1, 3]);
  assert.deepEqual(frame(1), model.maskOf(liver.slot, 2, { fraction: true }));
});

test("a tombstone is a file without a pixel; an image that isn't in the study can't be named", () => {
  const { model } = drawn(stack());
  const built = build(model, { empty: true });
  const { d, frame, flat } = read(built);
  assert.equal(d.numberOfFrames, 1);
  assert.ok(frame(0).every((v) => v === 0));
  assert.equal(JSON.parse(DVPrivateTags.privateText(flat, DVPrivateTags.ELEMENT_MARKER)).empty, true);
  assert.throws(() => build(model, { headerOf: () => null }), /not_in_study/);
});

// ---- on a slide ----

const LEVEL = { columns: 900, rows: 600 };
const slideGrid = (more = {}) => ({
  kind: "slide", isOfImages: true, frameOfReference: FOR, stepMm: null, matrix: { ...LEVEL, origin: [12, 40], orientation: [0, -1, 0, -1, 0, 0] },
  planes: [{ ...LEVEL, geometry: null, spacing: [0.002, 0.0021], sources: [{ sop: "2.25.8001", frame: 0 }] }], ...more,
});
const slideHeader = headerOf({
  SOPClassUID: "1.2.840.10008.5.1.4.1.1.77.1.6", Rows: 512, Columns: 512, NumberOfFrames: 4, FrameOfReferenceUID: FOR, ContainerIdentifier: "S26-1 A",
  SpecimenDescriptionSequence: [{ SpecimenIdentifier: "S26-1 A1", SpecimenUID: "2.25.8101" }],
});
function onSlide(encoding, grid = slideGrid()) {
  const model = new M.Segmentation({ id: "2.25.7009", title: "Tumor", grid, encoding });
  const fraction = encoding === "fractional";
  const slots = ["Tumor", "Nuclei"].map((name, i) => model.addSegment({ uid: `2.25.710${i}`, name }, { fraction }).slot);
  const edit = model.beginEdit();
  const box = (x, y, w, h, value) => ({ x, y, w, h, data: new Uint8Array(w * h).fill(fraction ? value : 1) });
  edit.paint(slots[0], 0, box(200, 100, 700, 500, 180));
  edit.paint(slots[1], 0, box(250, 250, 12, 12, 9));
  edit.commit();
  return { model, slots };
}

for (const encoding of ["binary", "labelmap", "fractional"]) {
  test(`on a slide, ${encoding}: a frame for each tile that has something, at its place in the level's matrix, with the slide's specimen`, () => {
    const { model, slots } = onSlide(encoding);
    const { d, frame, flat } = read(build(model, { headerOf: slideHeader }));
    assert.deepEqual([d.type, d.layout, d.rows, d.columns], [encoding, "slide", 256, 256]);
    assert.deepEqual(d.totalPixelMatrix, { ...LEVEL, origin: [12, 40], orientation: [0, -1, 0, -1, 0, 0] });
    assert.deepEqual([d.frameOfReferenceUid, d.pixelSpacing], [FOR, [0.002, 0.0021]]);
    assert.deepEqual([flat.ContainerIdentifier, flat.SpecimenDescriptionSequence[0].SpecimenIdentifier, flat.DimensionOrganizationType], ["S26-1 A", "S26-1 A1", "TILED_SPARSE"]);
    assert.ok(d.references.some((r) => r.sopInstanceUid === "2.25.8001"));
    // The four tiles on the left have the small one, the large one is in all but the first row's first pixels.
    assert.equal(d.numberOfFrames, encoding === "labelmap" ? 12 : 16);
    const { model: again, frames, values } = M.fromDescription(d, { id: "a", title: "" });
    for (const f of frames) {
      const crop = { x: f.x, y: f.y, w: 256, h: 256, data: frame(f.index) };
      if (f.slot === null) again.addLabels(f.plane, crop, values);
      else again.addFrame(f.slot, f.plane, crop);
    }
    const fraction = encoding === "fractional";
    slots.forEach((slot, i) => assert.deepEqual(again.maskOf(again.segments[i].slot, 0, { fraction }), model.maskOf(slot, 0, { fraction })));
  });
}

test("on a slide that is no DICOM file it has a place of its own; without the pixels' size it is refused; a tombstone has one empty tile", () => {
  const { model } = onSlide("binary", slideGrid({ frameOfReference: null, matrix: { ...LEVEL } }));
  const plain = headerOf({ SOPClassUID: "1.2.840.10008.5.1.4.1.1.77.1.6" });
  const { d } = read(build(model, { headerOf: plain }));
  assert.match(d.frameOfReferenceUid, /^2\.25\./);
  assert.deepEqual(d.totalPixelMatrix, { ...LEVEL, origin: [0, 0], orientation: [0, -1, 0, -1, 0, 0] });
  const gone = read(build(model, { headerOf: plain, empty: true }));
  assert.deepEqual([gone.d.numberOfFrames, gone.d.rows, gone.frame(0).some(Boolean)], [1, 256, false]);
  const [plane] = slideGrid().planes;
  assert.throws(() => build(onSlide("binary", slideGrid({ planes: [{ ...plane, spacing: null }] })).model, { headerOf: plain }), /seg_slide/);
});

test("fractions keep what they say they are, also through a draft", () => {
  const Pack = require("../src/viewer/segmentation-pack.js");
  const { model } = drawn(stack(), { encoding: "fractional" });
  assert.equal(read(build(model)).d.fractionalType, "PROBABILITY");
  model.fractionalType = "OCCUPANCY";
  assert.equal(read(build(model)).d.fractionalType, "OCCUPANCY");
  const again = Pack.unpack(Pack.pack({ id: model.id, studyUid: STUDY, title: "", model }));
  assert.equal(again.model.fractionalType, "OCCUPANCY");
});

test("a tombstone needs no image where none is left, as long as it takes the place of something", () => {
  const without = { headerOf: () => null, empty: true };
  for (const grid of [stack(), clip()]) {
    const { model } = drawn(grid);
    const { d } = read(build(model, without));
    assert.deepEqual([d.numberOfFrames, d.references.length, d.layout, d.patientId], [1, 0, "planes", "SYN-SEG"]);
    assert.throws(() => build(model, { ...without, supersedes: [] }), { code: "not_in_study" });
    assert.throws(() => build(model, { headerOf: () => null }), { code: "not_in_study" });
  }
  // One that is still there is named.
  const some = build(drawn(stack()).model, { empty: true, headerOf: (sop) => (sop === "2.25.5003" ? headerOf()(sop) : null) });
  assert.deepEqual(read(some).d.references.map((r) => r.sopInstanceUid), ["2.25.5003"]);
});

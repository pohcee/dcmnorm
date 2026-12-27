// The save controller (src/viewer/study-save.js, DVStudySave) and its measurement planning (measurement-save.js
// planSeriesSave): fake sink and identity; the study is the real WasmSource over the synthetic fixtures, so what is stored
// is added back and re-read as editable measurements.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const K = require("./save-kit.js");
const {
  fresh,
  viewer,
  withParts,
  fakeSink,
  queueSink,
  sharedDrafts,
  fakeLocks,
  fakeKeyImages,
  fakeReportView,
  kiRef,
  SER,
  SOP,
  tick,
  entryOf,
  markerOfObj,
  recordsOfObj,
  RealKeyImages,
  Identity,
  Hooks,
  Measurements,
} = K;

let F, DVObjects, wasm;
test.before(async () => {
  ({ F, DVObjects, wasm } = await K.load());
});

// ---- planSeriesSave (pure) ----------------------------------------------------------------------------------------

test("planSeriesSave: unsaved -> in plan; saved with the same ids -> empty; a stored id removed -> supersede + emptyImages; MPR -> unsavable", async () => {
  const v = await viewer();
  const { MS } = v;
  const ser = SER();
  const sop = SOP();
  const index = MS.sopIndex(v.entry.metadata);
  const metadataFor = (s) => index.get(s) || null;
  const a = v.add({ id: "a", sop: sop.ct1, series: ser.ct });
  const b = v.add({ id: "b", sop: sop.ct2, series: ser.ct });

  let out = MS.planSeriesSave([a, b], [], { metadataFor });
  assert.deepEqual(Object.keys(out.plan), [ser.ct]);
  assert.deepEqual(out.plan[ser.ct].measurements.map((m) => m.id), ["a", "b"]);
  assert.deepEqual(out.plan[ser.ct].supersedesSops, []);
  assert.deepEqual(out.unsavable, []);

  const images = [{ sop: sop.ct1, sopClass: "1.2.840.10008.5.1.4.1.1.2", image: { rows: 32, columns: 32 } }];
  const stored = [{ sop: "9.9.1", series: ser.ct, ids: ["a", "b"], images }];
  out = MS.planSeriesSave([{ ...a, gsps: "9.9.1" }, { ...b, gsps: "9.9.1" }], stored, { metadataFor });
  assert.deepEqual(out.plan, {});

  out = MS.planSeriesSave([{ ...a, gsps: "9.9.1" }], stored, { metadataFor });
  assert.deepEqual(Object.keys(out.plan), [ser.ct]);
  assert.deepEqual(out.plan[ser.ct].supersedesSops, ["9.9.1"]);
  assert.deepEqual(out.plan[ser.ct].emptyImages, images);
  assert.deepEqual(out.plan[ser.ct].measurements.map((m) => m.id), ["a"]);

  // Everything removed: an entry with no measurements (a tombstone) over the stored images.
  out = MS.planSeriesSave([], stored, { metadataFor });
  assert.deepEqual(out.plan[ser.ct], { measurements: [], supersedesSops: ["9.9.1"], emptyImages: images });

  const mpr = v.addMpr("p");
  const us = v.add({ id: "u", sop: sop.us, series: ser.us });
  out = MS.planSeriesSave([mpr, us], [], { metadataFor });
  assert.deepEqual(out.plan, {});
  assert.deepEqual(out.unsavable, [{ id: "p", reason: "mpr" }, { id: "u", reason: "colour_image" }]);
  v.close();
});

test("planSeriesSave: a saved record that reads otherwise now is a change, once that can be told", async () => {
  const v = await viewer();
  const { MS } = v;
  const ser = SER();
  const sop = SOP();
  const index = MS.sopIndex(v.entry.metadata);
  const metadataFor = (s) => index.get(s) || null;
  const stats = { mean: 50, sd: 1, min: 0, max: 90, n: 4 };
  const line = { ...v.add({ id: "a", sop: sop.ct1, series: ser.ct }), gsps: "9.9.1" };
  const region = { ...line, id: "r", type: "rect", stats };
  const labelOf = (r) => MS.toRequestMeasurement(r, metadataFor(r.sopUid)).label;
  const pending = (r, label, more = [], given = metadataFor) => {
    const texts = [label, ...more].map((text) => [`${r.id}\n${MS.tokenOf(r)}`, text]);
    return MS.planSeriesSave([r], [{ sop: "9.9.1", save: "s", series: ser.ct, ids: [r.id], images: [], texts }], { metadataFor: given }).pending;
  };
  assert.match(labelOf(region), /mean 50\.0+ HU$/);
  assert.equal(pending(region, labelOf(region)), 0);
  assert.equal(pending(region, labelOf(region).replace(" HU", "")), 1);
  assert.equal(pending(region, "other", [labelOf(region)]), 0, "another object of the save has it right");
  assert.equal(pending(line, "9.9 mm"), 1, "a length needs no numbers of the image");
  for (const unknown of [{ stats: null }, { stats: { ...stats, approximate: true } }, { outdated: true }]) assert.equal(pending({ ...region, ...unknown }, "other"), 0, JSON.stringify(unknown));
  const { image } = MS.toRequestMeasurement(line, metadataFor(line.sopUid));
  assert.equal(pending({ ...line, imageFacts: image }, "9.9 mm", [], () => null), 0, "its image isn't here");
  const { studyArrival } = globalThis.DV;
  globalThis.DV.studyArrival = { isBehind: () => true };
  try {
    assert.equal(pending(region, "other"), 0, "its header is read again");
  } finally {
    globalThis.DV.studyArrival = studyArrival;
  }
  v.close();
});

test("what is written of a record whose numbers can't be told: the text that it came with, as long as all it was made from is the same", async () => {
  const v = await viewer();
  const { MS } = v;
  const index = MS.sopIndex(v.entry.metadata);
  const stats = { mean: 50, sd: 1, min: 0, max: 90, n: 4 };
  const of = (r) => ({ ...r, told: { of: MS.tokenOf(r), text: "its own, mean 7.0 HU" } });
  const r = of({ ...v.add({ id: "r", type: "rect", sop: SOP().ct1, series: SER().ct }), gsps: null });
  const header = index.get(r.sopUid);
  const { image } = MS.toRequestMeasurement(r, header);
  // A save and a draft write the same.
  const written = (record, md = header) => {
    const { plan } = MS.planSeriesSave([{ ...record, imageFacts: image }], [], { metadataFor: () => md });
    const [{ label }] = Object.values(plan)[0].measurements;
    assert.equal(MS.toWorkspaceRecord(record, md).label, label);
    return label;
  };
  const { told } = r;
  const AREA = "16.0 mm²";
  const KEPT = told.text;
  const now = written({ ...r, stats });
  assert.match(now, /mean 50\.0+ HU$/);
  assert.equal(written(r), KEPT);
  assert.equal(written({ ...r, stats: { ...stats, approximate: true } }), KEPT);
  assert.equal(written(r, null), KEPT, "its header isn't here");
  assert.equal(written({ ...r, stats }, { ...header, Modality: undefined }), KEPT, "nor all of it");
  assert.equal(written(r, { ...header, Modality: "PT" }), KEPT, "nor what its values are");
  assert.equal(written({ ...r, told: { ...told, of: "x" } }), AREA, "it is another measurement now");
  for (const changed of [{ outdated: true }, { outdated: true, stats }]) assert.equal(written({ ...r, ...changed }), AREA);
  assert.equal(written({ ...r, outdated: true }, null), AREA);
  assert.equal(written({ ...r, outdated: true, stats, told: undefined }), AREA);
  // What the text was made with.
  for (const made of [{ factor: 2, unit: "HU" }, { factor: 1, unit: "" }]) assert.equal(written({ ...r, told: { ...told, made } }), AREA, JSON.stringify(made));
  assert.equal(written({ ...r, told: { ...told, made: { factor: 1, unit: "HU" } } }), KEPT);
  // Where that isn't known: the unit that it says.
  for (const text of ["x, mean 7.0", "x, mean 7.0 Bq/ml"]) assert.equal(written({ ...r, told: { ...told, text } }), AREA, text);
  assert.equal(written({ ...r, told: { ...told, text: "no number" } }), "no number");
  // The source has another header that isn't read yet.
  const { studyArrival } = globalThis.DV;
  let isCorrected = false;
  globalThis.DV.studyArrival = { isBehind: () => true, isCorrected: () => isCorrected };
  try {
    assert.equal(written(r), KEPT);
    isCorrected = true;
    assert.equal(written(r), AREA);
  } finally {
    globalThis.DV.studyArrival = studyArrival;
  }
  v.close();
});

// ---- the controller -----------------------------------------------------------------------------------------------

// The regions of three sessions, each with the objects and the draft that the ones before it left. A region has numbers
// only once its image has been shown.
const STATS = (mean) => ({ stats: { mean, sd: 1, min: 0, max: 90, n: 4 }, statsState: "ok" });
const look = (v, id, mean) => v.store.update(id, STATS(mean), { silent: true });
const textsOf = (v) => Object.fromEntries(recordsOfObj(v.sink.calls.at(-1).objects[0]).measurements.map((m) => [m.id, m.label]));

test("over three sessions: a region whose image isn't shown keeps its saved mean, and looking at it later is no change", async () => {
  const { ct: series } = SER();
  const { ct1, ct2 } = SOP();
  let v = await viewer();
  v.add({ id: "one", type: "rect", sop: ct1, series });
  v.add({ id: "two", type: "rect", sop: ct2, series });
  look(v, "one", 10);
  look(v, "two", 20);
  await v.SS.save();
  const first = textsOf(v);
  assert.match(first.two, /mean 20\.0+ HU$/);
  const objects = [...v.sink.calls[0].objects];
  v.close();

  for (const [size, mean] of [[5, 10], [6, 11]]) {
    v = await viewer({ preload: objects });
    assert.equal(v.SS.state().dirty.measurements, 0);
    look(v, "one", mean);
    assert.equal(v.SS.state().dirty.measurements, 0);
    v.store.update("one", { points: [[1, 1], [size, size]], stats: null });
    look(v, "one", mean + 1);
    assert.equal(v.SS.state().dirty.measurements, 1);
    await v.SS.save();
    assert.match(textsOf(v).one, new RegExp(`mean ${mean + 1}\\.0+ HU$`));
    assert.equal(textsOf(v).two, first.two);
    assert.equal(v.SS.state().dirty.measurements, 0);
    look(v, "two", 20);
    assert.equal(v.SS.state().dirty.measurements, 0);
    objects.push(...v.sink.calls[0].objects);
    v.close();
  }
  v = await viewer({ preload: objects });
  look(v, "one", 12);
  look(v, "two", 20);
  assert.equal(v.SS.state().dirty.measurements, 0);
  v.close();
});

test("a region that only a draft has keeps its mean until its image is shown, in the next draft and in a save", async () => {
  const { ct: series } = SER();
  let v = await viewer();
  v.add({ id: "r", type: "rect", sop: SOP().ct1, series });
  look(v, "r", 10);
  let records = v.MS.workspaceRecords();
  assert.match(records[0].label, /mean 10\.0+ HU$/);
  const [{ label }] = records;
  v.close();
  for (let i = 0; i < 2; i++) {
    v = await viewer();
    v.store.add(v.MS.recordFromWorkspace(records[0], v.entry.metadata.series[0].instances[0].StudyInstanceUID));
    records = v.MS.workspaceRecords();
    assert.equal(records[0].label, label);
    v.close();
  }
  v = await viewer();
  v.store.add(v.MS.recordFromWorkspace(records[0], v.entry.metadata.series[0].instances[0].StudyInstanceUID));
  await v.SS.save();
  assert.equal(textsOf(v).r, label);
  look(v, "r", 10);
  assert.equal(v.SS.state().dirty.measurements, 0);
  v.close();
});

test("a region is measured of the points that are saved: opened again it reads the same", async () => {
  const { ct: series } = SER();
  const drawn = [[1.50004, 1.50004], [5.49996, 5.49996]]; // rounded, its edges are on pixel centres
  const image = { imageWidth: 32, imageHeight: 32, texWidth: 32, texHeight: 32 };
  const pixels = (points) => JSON.stringify(globalThis.DVMeasurements.sampleImageRoi("rect", points, { ...image, read: (x, y, w, h) => Array.from({ length: w * h }, (_, i) => (x + (i % w)) * (y + Math.floor(i / w))) }));
  let v = await viewer();
  v.add({ id: "r", type: "rect", sop: SOP().ct1, series, points: drawn });
  const measured = pixels(v.record("r").points);
  assert.notEqual(measured, pixels(drawn));
  await v.SS.save();
  const { objects } = v.sink.calls[0];
  v.store.update("r", { points: drawn.map(([x, y]) => [x + 1, y]) });
  assert.deepEqual(v.record("r").points, [[2.5, 1.5], [6.5, 5.5]], "an edit too");
  v.close();
  v = await viewer({ preload: objects });
  assert.equal(pixels(v.record("r").points), measured);
  const plane = [[0.12345, 1, 2], [3, 4, 5]];
  assert.deepEqual(v.store.add({ type: "length", space: "patient", points: plane }).points, plane);
  v.close();
});

// The CT series as a PET one, with what `pet` says now.
const PET = { weight: "50", units: "BQML", modality: "PT" };
const asPet = (pet) => (metadata) => ({
  ...metadata,
  series: metadata.series.map((s) => ({
    ...s,
    instances: s.instances.map((i) => (i.SeriesInstanceUID !== SER().ct && s.seriesInstanceUID !== SER().ct ? i : {
      ...i, Modality: pet.modality, Units: pet.units, PatientWeight: pet.weight, DecayCorrection: "ADMIN",
      RadiopharmaceuticalInformationSequence: [{ RadionuclideTotalDose: "1000000" }],
    })),
  })),
});
const without = (text) => text.split(", mean")[0];

// Regions on two images of a PET series, the second one's image not shown since the study, or the draft, was opened: "saved"
// (in an object), "draft" (nowhere else). correct(changes): the header is another one now.
async function twoRegions(where) {
  const pet = { ...PET };
  const regions = (v) => {
    v.add({ id: "one", type: "rect", sop: SOP().ct1, series: SER().ct });
    v.add({ id: "two", type: "rect", sop: SOP().ct2, series: SER().ct });
    look(v, "one", 25);
    look(v, "two", 50);
  };
  let v = await viewer({ patch: asPet(pet) });
  regions(v);
  const texts = Object.fromEntries(v.MS.workspaceRecords().map((m) => [m.id, m.label]));
  assert.match(texts.two, /mean 2\.50 SUVbw$/);
  const opts = { patch: asPet(pet) };
  if (where === "saved") {
    await v.SS.save();
    opts.preload = v.sink.calls[0].objects;
  } else {
    await v.SS.flushDraft();
    opts.sink = K.fakeSink({ draft: JSON.parse(JSON.stringify(v.sink.draft)) });
  }
  v.close();
  v = await viewer(opts);
  assert.deepEqual([v.record("one").stats, v.record("two").stats], [null, null]);
  look(v, "one", 25);
  const correct = async (changes) => {
    Object.assign(pet, changes);
    await v.studyStore.reloadStudyMetadata();
  };
  return { v, texts, correct, unsaved: () => v.SS.state().dirty.measurements, drafted: () => v.MS.workspaceRecords().find((m) => m.id === "two").label };
}
// Its image is replaced: what viewer-main.js does then.
const replaced = (v, id) => {
  v.MS.contentReplaced(new Set([v.record(id).sopUid]));
  v.store.update(id, { stats: null, statsSig: null, statsState: null, outdated: true }, { silent: true });
};
const editOne = (v) => {
  v.store.update("one", { points: [[1, 1], [5, 5]] });
  look(v, "one", 25);
};

for (const where of ["saved", "draft"]) {
  test(`an image is replaced while another one is shown (${where}): the region on it is written without the old number`, async () => {
    const { v, texts, unsaved, drafted } = await twoRegions(where);
    assert.equal(drafted(), texts.two);
    replaced(v, "two");
    assert.equal(drafted(), without(texts.two));
    // Seen again, with loss: the old number doesn't come back.
    v.store.update("two", { outdated: false, stats: { ...STATS(100).stats, approximate: true } }, { silent: true });
    assert.equal(drafted(), without(texts.two));
    editOne(v);
    await v.SS.save();
    assert.equal(textsOf(v).two, without(texts.two));
    assert.equal(unsaved(), 0);
    look(v, "two", 100);
    assert.equal(unsaved(), 1);
    await v.SS.save();
    assert.match(textsOf(v).two, /mean 5\.00 SUVbw$/);
    assert.equal(unsaved(), 0);
    v.close();
  });

  for (const [what, changes] of [["weight", { weight: "100" }], ["Modality", { modality: "CT" }], ["Units", { units: "CNTS" }]]) {
    test(`a corrected ${what} (${where}): the region on an image that isn't shown is written without the number of before`, async () => {
      const { v, texts, correct, unsaved, drafted } = await twoRegions(where);
      await correct(changes);
      assert.equal(drafted(), without(texts.two));
      if (where === "saved") assert.equal(unsaved(), 1, "only the region whose image is shown");
      await v.SS.save();
      const said = textsOf(v);
      assert.equal(said.two, without(texts.two));
      assert.notEqual(said.one, texts.one);
      assert.match(said.one, /mean/);
      assert.equal(unsaved(), 0);
      look(v, "two", 50);
      assert.equal(unsaved(), 1);
      await v.SS.save();
      assert.notEqual(textsOf(v).two, texts.two);
      assert.match(textsOf(v).two, /mean/);
      assert.equal(unsaved(), 0);
      v.close();
    });
  }
}

test("a header that comes after the study was opened is no correction", async () => {
  const pet = { ...PET };
  let v = await viewer({ patch: asPet(pet) });
  v.add({ id: "r", type: "rect", sop: SOP().ct1, series: SER().ct });
  look(v, "r", 50);
  await v.SS.save();
  const [{ label }] = v.MS.workspaceRecords();
  const preload = v.sink.calls[0].objects;
  v.close();
  pet.modality = undefined;
  v = await viewer({ patch: asPet(pet), preload });
  const drafted = () => v.MS.workspaceRecords()[0].label;
  assert.equal(drafted(), label);
  pet.modality = "PT";
  await v.studyStore.reloadStudyMetadata();
  assert.equal(drafted(), label);
  pet.weight = "100";
  await v.studyStore.reloadStudyMetadata();
  assert.equal(drafted(), without(label));
  v.close();
});

test("a PET whose file has no Units: the exact mean of the shown image is saved, also over a lossy one", async () => {
  const pet = { ...PET, units: undefined };
  const v = await viewer({ patch: asPet(pet) });
  v.add({ id: "r", type: "rect", sop: SOP().ct1, series: SER().ct });
  await v.SS.save();
  assert.equal(textsOf(v).r, "16.0 mm²");
  const unsaved = () => v.SS.state().dirty.measurements;
  look(v, "r", 50);
  assert.equal(unsaved(), 1);
  await v.SS.save();
  assert.match(textsOf(v).r, /mean 50\.0+$/);
  assert.deepEqual(recordsOfObj(v.sink.calls.at(-1).objects[0]).measurements[0].made, { factor: 1, unit: "" });
  assert.equal(unsaved(), 0);
  // Saved while the numbers were lossy, then exact ones.
  v.store.update("r", { points: [[1, 1], [6, 6]] });
  v.store.update("r", { stats: { ...STATS(47).stats, approximate: true }, statsState: "ok" }, { silent: true });
  await v.SS.save();
  assert.match(textsOf(v).r, /mean 47\.0+$/);
  look(v, "r", 50);
  assert.equal(unsaved(), 1);
  await v.SS.save();
  assert.match(textsOf(v).r, /mean 50\.0+$/);
  assert.equal(unsaved(), 0);
  v.close();
});

test("whether a header is all there is the source's to say, where it can: one without Units can be, one with them needn't be", async () => {
  const pet = { ...PET };
  const v = await viewer({ patch: asPet(pet) });
  v.add({ id: "r", type: "rect", sop: SOP().ct1, series: SER().ct });
  look(v, "r", 50);
  await v.SS.save();
  const label = textsOf(v).r;
  v.store.update("r", { stats: null }, { silent: true });
  const drafted = () => v.MS.workspaceRecords()[0].label;
  let headed;
  v.source.instanceState = () => ({ state: "complete", headed });
  for (const changes of [{ units: undefined }, { weight: "100" }]) {
    Object.assign(pet, PET, changes);
    await v.studyStore.reloadStudyMetadata();
    headed = false;
    assert.equal(drafted(), label, JSON.stringify(changes));
    headed = true;
    assert.equal(drafted(), without(label), JSON.stringify(changes));
    const { studyArrival } = globalThis.DV;
    globalThis.DV.studyArrival = { isBehind: () => true, isCorrected: () => false };
    try {
      assert.equal(drafted(), label, "it is here, but not in the study's metadata yet");
    } finally {
      globalThis.DV.studyArrival = studyArrival;
    }
  }
  v.close();
});

// Saved objects with other measurement records in them.
const altered = (objects, alter) => objects.map((o) => {
  const dataset = structuredClone(o.dataset);
  const json = JSON.parse(dataset["00992010"].Value[0]);
  json.measurements.forEach(alter);
  dataset["00992010"].Value[0] = JSON.stringify(json);
  return { ...o, dataset, bytes: DVObjects.encodeObject({ ...o, dataset }).bytes };
});

// The study is closed and opened again (in a later session), with what its first session left: a saved region or a draft.
async function closedAndOpened({ where = "saved", pet = { ...PET }, contents, between, alter = () => {} }) {
  let v = await viewer({ patch: asPet(pet), contents });
  v.add({ id: "r", type: "rect", sop: SOP().ct1, series: SER().ct });
  v.add({ id: "other", sop: SOP().ct2, series: SER().ct });
  look(v, "r", 50);
  const { label } = v.MS.workspaceRecords().find((m) => m.id === "r");
  assert.match(label, /mean 2\.50 SUVbw$/);
  let opts;
  if (where === "saved") {
    await v.SS.save();
    opts = { preload: altered(v.sink.calls[0].objects, alter) };
  } else {
    await v.SS.flushDraft();
    opts = { sink: K.fakeSink({ draft: JSON.parse(JSON.stringify(v.sink.draft)) }) };
  }
  v.close();
  between({ pet, contents });
  v = await viewer({ patch: asPet(pet), contents, ...opts });
  v.store.update("other", { points: [[1, 1], [5, 5]] });
  await v.SS.save();
  return { v, label, written: textsOf(v).r };
}
const marks = () => new Map([[SOP().ct1, "a1"], [SOP().ct2, "b1"]]);

for (const where of ["saved", "draft"]) {
  test(`what changed while the study was closed (${where}): the old number isn't written again`, async () => {
    const between = {
      "a weight": ({ pet }) => (pet.weight = "100"),
      "a unit": ({ pet }) => (pet.units = "CNTS"),
      "an image": ({ contents }) => contents.set(SOP().ct1, "a2"),
    };
    for (const [what, change] of Object.entries(between)) {
      const { v, label, written } = await closedAndOpened({ where, contents: marks(), between: change });
      assert.equal(written, without(label), what);
      assert.equal(v.SS.state().dirty.measurements, 0);
      look(v, "r", 60);
      assert.equal(v.SS.state().dirty.measurements, 1, what);
      v.close();
    }
    for (const contents of [marks(), undefined]) {
      const { v, label, written } = await closedAndOpened({ where, contents, between: () => {} });
      assert.equal(written, label);
      v.close();
    }
    // A source that had marks and has none now, or the other image's: nothing is said against it.
    for (const change of [({ contents }) => contents.clear(), ({ contents }) => contents.set(SOP().ct2, "b2")]) {
      const { v, label, written } = await closedAndOpened({ where, contents: marks(), between: change });
      assert.equal(written, label);
      v.close();
    }
  });
}

test("what a mean was made from is in the saved object, and only with a mean", async () => {
  const { v } = await closedAndOpened({ contents: marks(), between: () => {} });
  const [r, other] = ["r", "other"].map((id) => recordsOfObj(v.sink.calls.at(-1).objects[0]).measurements.find((m) => m.id === id));
  assert.deepEqual(r.made, { factor: 0.05, unit: "SUVbw", content: "a1" });
  assert.equal("made" in other, false);
  v.close();
});

test("an object of an earlier version, or with something else in that place, is treated as one that doesn't say it", async () => {
  for (const made of [undefined, null, "x", {}, { factor: "0.05", unit: "SUVbw" }, { factor: 0.05 }]) {
    const alter = (m) => {
      if (m.id === "r") m.made = made;
    };
    const { v, label, written } = await closedAndOpened({ alter, contents: marks(), between: ({ pet }) => (pet.weight = "100") });
    assert.equal(written, label, JSON.stringify(made));
    v.close();
  }
});

test("a label or a text that isn't text counts as absent: the rest is drafted and saved", async () => {
  for (const junk of [5, { a: 1 }, ["x"], true]) {
    for (const name of ["label", "text"]) {
      const alter = (m) => {
        if (m.id === "r") m[name] = junk;
      };
      const { v, label, written: text } = await closedAndOpened({ alter, between: () => {} });
      const what = `${name} ${JSON.stringify(junk)}`;
      assert.equal(text, name === "text" ? label : without(label), what);
      assert.equal(v.record("r").text, "", what);
      assert.equal(v.SS.state().dirty.measurements, 0, what);
      const { length } = v.sink.calls;
      v.add({ id: "new", sop: SOP().ct2, series: SER().ct });
      assert.equal(v.SS.state().dirty.measurements, 1, what);
      await v.SS.flushDraft();
      assert.ok(entryOf(v.sink.draft, "ana").parts.measurements, what);
      await v.SS.save();
      assert.equal(v.sink.calls.length, length + 1, what);
      const written = recordsOfObj(v.sink.calls.at(-1).objects[0]).measurements;
      assert.deepEqual(written.map((m) => m.id).sort(), ["new", "other", "r"], what);
      for (const m of written) for (const key of ["label", "text"]) assert.ok(m[key] === undefined || typeof m[key] === "string", what);
      v.close();
    }
  }
});

test("a factor that differs by its rounding only is the same one", async () => {
  for (const [weight, isSame] of [["50.0", true], ["50.00001", true], ["50.001", false]]) {
    const { v, label, written } = await closedAndOpened({ between: ({ pet }) => (pet.weight = weight) });
    assert.equal(written, isSame ? label : without(label), weight);
    v.close();
  }
});

test("what a later viewer wrote beside a measurement is kept as long as the measurement and its text are", async () => {
  const later = { v: 9, list: [1] };
  const alter = (m) => Object.assign(m, { later });
  const recordOf = (v, id) => recordsOfObj(v.sink.calls.at(-1).objects[0]).measurements.find((m) => m.id === id);
  let { v } = await closedAndOpened({ alter, between: () => {} });
  assert.deepEqual(recordOf(v, "r").later, later);
  assert.equal("later" in recordOf(v, "other"), false, "edited");
  // Also over a draft, and a second save.
  assert.deepEqual(v.MS.workspaceRecords().find((m) => m.id === "r").more, { later });
  v.store.update("other", { points: [[1, 1], [6, 6]] });
  await v.SS.save();
  assert.deepEqual(recordOf(v, "r").later, later);
  // A record that comes from the draft alone.
  await v.SS.flushDraft();
  v.store.update("other", { points: [[1, 1], [7, 7]] });
  await v.SS.flushDraft();
  const draft = JSON.parse(JSON.stringify(v.sink.draft));
  v.close();
  v = await viewer({ patch: asPet(PET), sink: K.fakeSink({ draft }) });
  await v.SS.save();
  assert.deepEqual(recordOf(v, "r").later, later);
  assert.equal("more" in recordOf(v, "r"), false);
  v.close();
  ({ v } = await closedAndOpened({ alter, between: ({ pet }) => (pet.weight = "100") }));
  assert.equal("later" in recordOf(v, "r"), false, "its text is another one");
  v.close();
});

test("what the mean was made with goes on over a save, a draft of a later session and back to the saved record", async () => {
  const pet = { ...PET };
  let v = await viewer({ patch: asPet(pet) });
  v.add({ id: "r", type: "rect", sop: SOP().ct1, series: SER().ct });
  look(v, "r", 50);
  await v.SS.save();
  const label = textsOf(v).r;
  const preload = v.sink.calls[0].objects;
  v.store.update("r", { stats: null }, { silent: true });
  assert.equal(v.MS.workspaceRecords()[0].label, label, "kept after the save that wrote it");
  v.add({ id: "more", sop: SOP().ct2, series: SER().ct }); // for which there is a draft
  let sink;
  const again = async () => {
    await v.SS.flushDraft();
    sink = K.fakeSink({ draft: JSON.parse(JSON.stringify(v.sink.draft)) });
    v.close();
    v = await viewer({ patch: asPet(pet), preload, sink });
    return v.MS.workspaceRecords().find((m) => m.id === "r").label;
  };
  assert.equal(await again(), label);
  assert.equal(await again(), label);
  pet.weight = "100";
  assert.equal(await again(), without(label));
  v.close();
  // The record is there from its object, which is of an earlier version, and the draft comes later.
  v = await viewer({ patch: asPet(pet), preload: altered(preload, (m) => delete m.made) });
  const [record] = v.MS.workspaceRecords();
  assert.equal(record.label, label);
  v.MS.applyRecords([{ ...record, made: { factor: 0.05, unit: "SUVbw" } }]);
  assert.equal(v.MS.workspaceRecords()[0].label, without(label));
  v.close();
});

test("a text that differs in (detector) alone is no change, another length is", async () => {
  const v = await viewer();
  const r = { ...v.add({ id: "r", sop: SOP().ct1, series: SER().ct }), gsps: "9.9.1" };
  r.cal = { ...r.cal, detector: true };
  const index = v.MS.sopIndex(v.entry.metadata);
  const metadataFor = (sop) => ({ ...index.get(sop), Modality: "DX", PixelSpacing: undefined, ImagerPixelSpacing: ["0.5", "0.5"] });
  const { label } = v.MS.toRequestMeasurement(r, metadataFor(r.sopUid));
  assert.match(label, / \(detector\)$/);
  const pending = (text) => v.MS.planSeriesSave([r], [{ sop: "9.9.1", save: "s", series: r.seriesUid, ids: ["r"], images: [], texts: [[`r\n${v.MS.tokenOf(r)}`, text]] }], { metadataFor }).pending;
  assert.equal(pending(label), 0);
  assert.equal(pending(label.replace(" (detector)", "")), 0);
  assert.equal(pending("9.9 mm"), 1);
  v.close();
});

test("save stores one GSPS per series, adds it to the source, and the records come back saved and editable", async () => {
  const v = await viewer();
  const ser = SER();
  const sop = SOP();
  v.add({ id: "a", sop: sop.ct1, series: ser.ct });
  v.add({ id: "m", sop: sop.mr, series: ser.mr, points: [[2, 2], [10, 10]] });
  assert.equal(v.SS.state().dirty.measurements, 2);
  const out = await v.SS.save();
  assert.equal(v.sink.calls.length, 1);
  assert.equal(out.stored.length, 2);
  assert.deepEqual(out.failed, []);
  assert.equal(v.studyStore.reloads, 1);
  const objs = v.sink.calls[0].objects;
  assert.ok(objs.every((o) => o.kind === "gsps" && o.bytes instanceof Uint8Array && o.seriesUid));
  const ct = objs.find((o) => markerOfObj(o).set === `gsps:${ser.ct}`);
  const mr = objs.find((o) => markerOfObj(o).set === `gsps:${ser.mr}`);
  assert.equal(v.record("a").gsps, ct.sopInstanceUid);
  assert.equal(v.record("m").gsps, mr.sopInstanceUid);
  assert.equal(markerOfObj(ct).user, "ana");
  assert.deepEqual(v.SS.state().dirty, { measurements: 0, keyImages: false, report: false });
  assert.match(v.status.at(-1), /^Saved 2 objects/);
  // Nothing left: the draft is cleared.
  assert.equal(v.sink.draft, null);
  // In the study: the reader sees them as this user's.
  const recs = v.MS.recordsFromMetadata(v.entry.metadata, F.STUDY_A1);
  assert.deepEqual(recs.map((r) => r.id).sort(), ["a", "m"]);
  // Saving again stores nothing.
  await v.SS.save();
  assert.equal(v.sink.calls.length, 1);

  // An edit makes it unsaved; the next save supersedes the old CT object only.
  v.store.update("a", { points: [[2, 2], [12, 12]] });
  assert.equal(v.record("a").gsps, null);
  await v.SS.save();
  assert.equal(v.sink.calls.length, 2);
  const again = v.sink.calls[1].objects;
  assert.equal(again.length, 1);
  assert.deepEqual(markerOfObj(again[0]).supersedes, [ct.sopInstanceUid]);
  assert.deepEqual(v.sink.calls[1].opts.supersedes, [ct.sopInstanceUid]);
  assert.equal(v.record("a").gsps, again[0].sopInstanceUid);

  // A delete writes a tombstone over the remaining stored object.
  v.store.remove("m");
  await v.SS.save();
  const tomb = v.sink.calls[2].objects;
  assert.equal(tomb.length, 1);
  assert.equal(markerOfObj(tomb[0]).empty, true);
  assert.deepEqual(markerOfObj(tomb[0]).supersedes, [mr.sopInstanceUid]);
  assert.deepEqual(v.MS.recordsFromMetadata(v.entry.metadata, F.STUDY_A1).map((r) => r.id), ["a"]);
  v.close();
});

test("two saves at once make one set", async () => {
  const v = await viewer();
  const ser = SER();
  const sop = SOP();
  v.add({ id: "a", sop: sop.ct1, series: ser.ct });
  v.add({ id: "m", sop: sop.mr, series: ser.mr });
  let open;
  v.sink.gate = new Promise((r) => (open = r));
  const one = v.SS.save();
  const two = v.SS.save();
  await tick(20);
  assert.equal(v.SS.state().saving, true);
  open();
  await Promise.all([one, two]);
  assert.equal(v.sink.calls.length, 1);
  assert.equal(v.sink.calls[0].objects.length, 2);
  assert.equal(v.SS.state().saving, false);
  v.close();
});

test("skipped stay in the draft and don't loop", async () => {
  const v = await viewer();
  const ser = SER();
  const sop = SOP();
  v.addMpr("p");
  v.add({ id: "u", sop: sop.us, series: ser.us });
  const [one, two] = await Promise.all([v.SS.save(), v.SS.save()]);
  assert.equal(v.sink.calls.length, 0);
  assert.equal(one.skipped.length, 2);
  assert.equal(two.skipped.length, 2);
  await v.SS.flushDraft();
  const ids = entryOf(v.sink.draft).parts.measurements.records.map((r) => r.id).sort();
  assert.deepEqual(ids, ["p", "u"]);
  assert.equal(v.sink.draft.v, 2);
  const st = v.SS.state();
  assert.equal(st.dirty.measurements, 2);
  assert.equal(st.unsavable, 2);
  assert.match(v.status.at(-1), /2 measurements not saved/);
  assert.match(v.status.at(-1), /MPR/);
  v.close();
});

test("partial failure: the failed series stays unsaved, the draft is kept, lastError names the kind", async () => {
  const ser = SER();
  const sink = fakeSink({ fail: (o) => (markerOfObj(o).set === `gsps:${ser.ct}` ? "disk full" : null) });
  const v = await viewer({ sink });
  const sop = SOP();
  v.add({ id: "a", sop: sop.ct1, series: ser.ct });
  v.add({ id: "m", sop: sop.mr, series: ser.mr });
  const out = await v.SS.save();
  assert.equal(out.stored.length, 1);
  assert.equal(out.failed.length, 1);
  assert.equal(v.record("a").gsps, null);
  assert.ok(v.record("m").gsps);
  const st = v.SS.state();
  assert.equal(st.lastError.kind, "gsps");
  assert.equal(st.downloadFallback, true);
  assert.equal(st.dirty.measurements, 1);
  assert.ok(entryOf(sink.draft) && entryOf(sink.draft).parts.measurements, "the draft is kept");
  assert.match(v.status.at(-1), /Saved 1 object; 1 failed \(disk full\)/);
  // Only the stored object joined the study.
  assert.deepEqual(v.MS.recordsFromMetadata(v.entry.metadata, F.STUDY_A1).map((r) => r.id), ["m"]);
  v.close();
});

test("permission denied on a directory sink: download fallback with the same objects", async () => {
  const sink = fakeSink({ fail: () => "permission" });
  const v = await viewer({ sink });
  const ser = SER();
  const sop = SOP();
  v.add({ id: "a", sop: sop.ct1, series: ser.ct });
  v.add({ id: "m", sop: sop.mr, series: ser.mr });
  const out = await v.SS.save();
  assert.equal(out.failed.length, 2);
  assert.ok(out.failed.every((f) => f.error === "permission"));
  assert.equal(v.SS.state().downloadFallback, true);
  assert.match(v.status.at(-1), /2 failed \(permission\)/);
  const got = await v.SS.downloadInstead();
  assert.equal(v.downloads.length, 1);
  assert.deepEqual(v.downloads[0].objects.map((o) => o.sopInstanceUid), sink.calls[0].objects.map((o) => o.sopInstanceUid));
  assert.deepEqual(v.downloads[0].objects[0].bytes, sink.calls[0].objects[0].bytes);
  assert.equal(got.stored.length, 2);
  assert.match(v.status.at(-1), /^Downloaded 2 objects/);
  assert.equal(v.SS.state().downloadFallback, false);
  // What downloads counts as stored, as with a DownloadSink session.
  assert.equal(v.record("a").gsps, v.downloads[0].objects.find((o) => markerOfObj(o).set === `gsps:${ser.ct}`).sopInstanceUid);
  assert.equal(v.SS.state().dirty.measurements, 0);
  v.close();
});

test("a DownloadSink's store is described as downloaded", async () => {
  const v = await viewer({ sink: fakeSink({ kind: "download" }) });
  v.add({ id: "a", sop: SOP().ct1, series: SER().ct });
  await v.SS.save();
  assert.match(v.status.at(-1), /^Downloaded 1 object\b/);
  assert.doesNotMatch(v.status.at(-1), /Saved/);
  v.close();
});

test("draft too large is surfaced on the status line; the records are unchanged", async () => {
  const tooLarge = () => {
    throw Object.assign(new Error("draft is too large to keep"), { code: "DV_DRAFT_TOO_LARGE" });
  };
  const sink = fakeSink({ saveDraft: tooLarge });
  const v = await viewer({ sink });
  v.add({ id: "a", sop: SOP().ct1, series: SER().ct, points: [[1, 1], [9, 9]] });
  await tick(30);
  assert.match(v.status.at(-1), /too large to keep as a draft/);
  assert.equal(v.SS.state().lastError.kind, "draft");
  assert.deepEqual(v.record("a").points, [[1, 1], [9, 9]]);
  assert.equal(v.SS.state().dirty.measurements, 1);
  v.close();
});

test("only: save({only: [\"report\"]}) builds only the report part", async () => {
  const v = await viewer();
  v.add({ id: "a", sop: SOP().ct1, series: SER().ct });
  let built = 0;
  let storedResult = null;
  v.SS.register({
    name: "report",
    dirty: () => ({ savable: storedResult ? 0 : 1 }),
    build: () => {
      built += 1;
      return { objects: [], skipped: [], onStored: (r) => (storedResult = r) };
    },
    draft: () => ({ text: "x" }),
    restore: () => {},
  });
  const measurementsBuild = v.SS.part("measurements").build;
  let mBuilt = 0;
  v.SS.part("measurements").build = (c) => {
    mBuilt += 1;
    return measurementsBuild(c);
  };
  assert.equal(v.SS.state().dirty.report, true);
  await v.SS.save({ only: ["report"] });
  assert.equal(built, 1);
  assert.equal(mBuilt, 0);
  assert.equal(v.sink.calls.length, 0);
  assert.equal(v.SS.state().dirty.measurements, 1);
  v.close();
});

test("wasm initialised once across saves", async () => {
  let inits = 0;
  const objects = { ...DVObjects, initObjects: async () => { inits += 1; } };
  const v = await viewer({ objects });
  v.add({ id: "a", sop: SOP().ct1, series: SER().ct });
  await v.SS.save();
  v.add({ id: "b", sop: SOP().ct2, series: SER().ct });
  await v.SS.save();
  await v.SS.storeObjects([]);
  assert.equal(inits, 1);
  assert.equal(v.sink.calls.length, 2);
  v.close();
});

const shot = () => ({ rgb: new Uint8Array(2 * 2 * 3).fill(7), width: 2, height: 2, ref: { series: SER().ct, sop: SOP().ct1, sopClass: "1.2.840.10008.5.1.4.1.1.2" } });

test("saveImage stores the shown image as a Secondary Capture, once while it runs", async () => {
  const v = await viewer();
  let release;
  v.sink.gate = new Promise((r) => { release = r; });
  const controller = { captureRgb: async () => shot() };
  const first = v.SS.saveImage(controller);
  assert.equal(v.SS.state().saving, true, "the buttons are disabled while it runs");
  const second = await v.SS.saveImage(controller);
  assert.deepEqual(second, { stored: [], failed: [], skipped: [] }, "a second request is refused");
  assert.match(v.status.at(-1), /image was not saved: another save is running/, "and the status line says so");
  await new Promise((r) => setTimeout(r, 50));
  release();
  const res = await first;
  assert.equal(res.stored.length, 1);
  assert.equal(v.SS.state().saving, false);
  assert.equal(v.sink.calls.length, 1);
  const obj = v.sink.calls[0].objects[0];
  assert.equal(obj.kind, "sc");
  assert.deepEqual(v.sink.calls[0].opts.supersedes, []);
  const j = JSON.parse(wasm.readJson(obj.bytes));
  assert.equal([].concat(j.Rows)[0], 2);
  assert.equal(DVObjects.markerOf(j).set, "sc");
  assert.match(v.status[v.status.length - 1], /Saved 1 object/);
  assert.ok(v.studyStore.reloads >= 1, "the study re-reads its metadata");
  v.close();
});

test("saveImage: the picture is the one of the click; with another series in the pane by the time of the save, none", async () => {
  for (const [then, stored] of [[{ series: "CT", image: "2" }, 1], [{ series: "MR", image: "1" }, 0]]) {
    const v = await viewer();
    let shown = { series: "CT", image: "1" };
    const taken = [];
    const captureRgb = async () => {
      taken.push(shown.image);
      return shot();
    };
    const saved = v.SS.saveImage({ shownContent: () => shown, captureRgb });
    await Promise.resolve();
    shown = then; // while the name is asked for and the study is waited for
    const res = await saved;
    assert.deepEqual(taken, ["1"]);
    assert.equal(res.stored.length, stored);
    assert.equal(v.sink.calls.length, stored);
    if (!stored) assert.match(v.status.at(-1), /Not saved: the pane shows something else now/);
    assert.equal(v.SS.state().saving, false);
    v.close();
  }
});

test("saveImage: no sc in the sink, nothing shown, and a refused capture store nothing", async () => {
  const sink = fakeSink();
  sink.capabilities = new Set(["gsps"]);
  const none = await viewer({ sink });
  assert.equal(none.SS.can("sc"), false);
  assert.deepEqual(await none.SS.saveImage({ captureRgb: async () => shot() }), { stored: [], failed: [], skipped: [] });
  assert.equal(none.sink.calls.length, 0);
  none.close();
  const v = await viewer();
  assert.equal(v.SS.can("sc"), true);
  const res = await v.SS.saveImage({ captureRgb: async () => null });
  assert.equal(res.stored.length, 0);
  assert.match(v.status[v.status.length - 1], /no image to save/);
  assert.equal(v.SS.state().saving, false);
  const bad = await v.SS.saveImage({ captureRgb: async () => ({ ...shot(), width: 0 }) });
  assert.equal(bad.stored.length, 0);
  assert.match(v.status[v.status.length - 1], /Not saved/);
  assert.equal(v.SS.state().saving, false);
  assert.equal(v.sink.calls.length, 0);
  v.close();
});

// ---- which study a saved image goes to -------------------------------------------------------------------------------

const listed = (studyUid, date, modalities, more) => ({ studyInstanceUID: studyUid, studyDate: date, studyDescription: `STUDY ${date}`, modalities, ...more });
const OLDER = "1.2.826.0.1.3680043.10.1512.77";
// The image's own study says what it is, wherever it is saved to.
test("a lossy image saved to another study is still said to be lossy, and names its source", async () => {
  const v = await viewer({ sink: takesOthers(), studies: patientStudies });
  const metadata = structuredClone(v.entry.metadata);
  const inst = metadata.series.flatMap((s) => s.instances).find((i) => i.SOPInstanceUID === SOP().ct1);
  inst.LossyImageCompression = "01";
  const pane = { ...paneOf(F.STUDY_A1, "CT"), studyEntry: { studyInstanceUID: F.STUDY_A1, metadata }, captureRgb: async () => shot() };
  v.SS.chooseImageStudy(pane, F.STUDY_A2);
  await v.SS.saveImage(pane);
  const [object] = v.sink.calls[0].objects;
  assert.equal(object.studyUid, F.STUDY_A2);
  const j = JSON.parse(wasm.readJson(object.bytes));
  assert.equal([].concat(j.LossyImageCompression)[0], "01");
  assert.equal([].concat(j.SourceImageSequence[0].ReferencedSOPInstanceUID)[0], SOP().ct1);
  v.close();
});

// A pane that shows a series of `modality` of `study`.
const paneOf = (study, modality) => ({ studyEntry: { studyInstanceUID: study }, selectedSeries: { modality }, isImageSelectionActive: () => false, captureRgb: async () => ({ ...shot(), ref: null }) });
const takesOthers = (opts) => Object.assign(fakeSink(opts), { otherStudies: true });
const targetOf = (v, pane) => (v.SS.imageStudies(pane).find((s) => s.chosen) || {}).studyUid;
// The open study has CT, MR and US; the prior has CT and PT.
const patientStudies = () => [
  listed(F.STUDY_A1, "20261101", ["CT", "MR", "US"]),
  listed(OLDER, "20240101", ["PT"]),
  listed(F.STUDY_A2, "20251101", ["CT", "PT"]),
];

test("a saved image goes to the open study when that has its modality, else to the latest study that has it", async () => {
  const v = await viewer({ sink: takesOthers(), studies: patientStudies });
  assert.equal(targetOf(v, paneOf(F.STUDY_A2, "CT")), F.STUDY_A1, "a prior's CT beside the CT that is read");
  assert.equal(targetOf(v, paneOf(OLDER, "PT")), F.STUDY_A2, "the latest with PT, whatever the order of the list");
  assert.equal(targetOf(v, paneOf(F.STUDY_A1, "MR")), F.STUDY_A1);
  assert.equal(targetOf(v, paneOf(F.STUDY_A2, "NM")), F.STUDY_A2, "listed with it nowhere: its own study");
  for (const derived of ["OT", "SC", "PR", ""]) assert.equal(targetOf(v, paneOf(OLDER, derived)), OLDER, `${derived || "none"} says nothing of the exam: its own study`);
  v.close();
});

test("saveImage stores the image in the other study, with that study's details, and shows it there", async () => {
  const v = await viewer({ sink: takesOthers(), studies: patientStudies });
  const reloads = v.studyStore.reloads;
  const res = await v.SS.saveImage(paneOf(F.STUDY_A2, "PT"));
  assert.equal(res.stored.length, 1);
  const [object] = v.sink.calls[0].objects;
  assert.equal(object.studyUid, F.STUDY_A2);
  const j = JSON.parse(wasm.readJson(object.bytes));
  assert.equal([].concat(j.StudyInstanceUID)[0], F.STUDY_A2);
  assert.equal([].concat(j.StudyDate)[0], "20251101");
  assert.equal([].concat(j.StudyDescription)[0], "CT CHEST PRIOR SYNTHETIC");
  assert.deepEqual(v.studyStore.otherReloads, [F.STUDY_A2]);
  assert.equal(v.studyStore.reloads, reloads, "the open study got nothing");
  const there = v.studyStore.getEntry(F.STUDY_A2).metadata.series.flatMap((s) => s.instances.map((i) => i.SOPInstanceUID));
  assert.ok(there.includes(object.sopInstanceUid));
  assert.match(v.status.at(-1), /^Saved 1 object \(20251101 STUDY 20251101\)$/);
  // The next one joins the same series.
  await v.SS.saveImage(paneOf(F.STUDY_A2, "PT"));
  assert.equal(v.sink.calls[1].objects[0].seriesUid, object.seriesUid);
  v.close();
});

test("the reader's choice of a study holds for the images of the study it was made on", async () => {
  const v = await viewer({ sink: takesOthers(), studies: patientStudies });
  const prior = paneOf(F.STUDY_A2, "CT");
  assert.deepEqual(v.SS.imageStudies(prior).map((s) => s.studyUid), [F.STUDY_A1, F.STUDY_A2, OLDER], "newest first");
  v.SS.chooseImageStudy(prior, F.STUDY_A2);
  assert.equal(targetOf(v, prior), F.STUDY_A2);
  assert.equal(targetOf(v, paneOf(F.STUDY_A1, "CT")), F.STUDY_A1, "the open study's images aren't meant");
  v.SS.chooseImageStudy(prior, "1.2.3");
  assert.equal(targetOf(v, prior), F.STUDY_A2, "a study that isn't the patient's is no choice");
  await v.SS.saveImage(prior);
  assert.equal(v.sink.calls[0].objects[0].studyUid, F.STUDY_A2);
  v.SS.chooseImageStudy(prior, F.STUDY_A1);
  assert.equal(targetOf(v, prior), F.STUDY_A1);
  v.close();
});

test("a host's sink that doesn't take other studies gets every image for the open study, and offers no choice", async () => {
  const v = await viewer({ studies: patientStudies });
  assert.deepEqual(v.SS.imageStudies(paneOf(F.STUDY_A2, "PT")), []);
  await v.SS.saveImage(paneOf(F.STUDY_A2, "PT"));
  assert.equal(v.sink.calls[0].objects[0].studyUid, F.STUDY_A1);
  assert.match(v.status.at(-1), /^Saved 1 object$/);
  v.close();
});

test("one study, or no list: nothing to choose, the open study", async () => {
  for (const studies of [undefined, () => [patientStudies()[0]]]) {
    const v = await viewer({ sink: takesOthers(), studies });
    assert.deepEqual(v.SS.imageStudies(paneOf(F.STUDY_A1, "CT")), []);
    await v.SS.saveImage(paneOf(F.STUDY_A1, "CT"));
    assert.equal(v.sink.calls[0].objects[0].studyUid, F.STUDY_A1);
    v.close();
  }
});

test("a study that may not be shown, or can't be loaded, takes no image: nothing is stored anywhere", async () => {
  const refused = () => patientStudies().map((s) => (s.studyInstanceUID === F.STUDY_A2 ? { ...s, refusal: "another patient" } : s));
  const v = await viewer({ sink: takesOthers(), studies: refused });
  assert.ok(!v.SS.imageStudies(paneOf(OLDER, "PT")).some((s) => s.studyUid === F.STUDY_A2));
  assert.equal(targetOf(v, paneOf(OLDER, "PT")), OLDER);
  v.studyStore.getOrLoadStudy = async () => { throw new Error("gone"); };
  const res = await v.SS.saveImage(paneOf(OLDER, "PT"));
  assert.equal(res.stored.length, 0);
  assert.equal(v.sink.calls.length, 0);
  assert.match(v.status.at(-1), /^Not saved: /);
  v.close();
});

test("refused once its header is read: nothing is stored", async () => {
  let refusal = "";
  const v = await viewer({ sink: takesOthers(), studies: () => patientStudies().map((s) => (s.studyInstanceUID === F.STUDY_A2 ? { ...s, refusal } : s)) });
  const load = v.studyStore.getOrLoadStudy;
  v.studyStore.getOrLoadStudy = async (uid) => {
    const loaded = await load(uid);
    refusal = "another patient";
    return loaded;
  };
  await v.SS.saveImage(paneOf(F.STUDY_A2, "PT"));
  assert.equal(v.sink.calls.length, 0);
  assert.match(v.status.at(-1), /^Not saved: another patient/);
  v.close();
});

test("an image of another study that is on its way: settled by that study's list, and discarded from it", async () => {
  const queueing = () => {
    const sink = takesOthers();
    sink.store = async (objects, opts) => {
      sink.calls.push({ objects, opts });
      return { stored: [], queued: objects.map((o) => o.sopInstanceUid), failed: [] };
    };
    return sink;
  };
  const sink = queueing();
  let say;
  sink.onStatus = (fn) => ((say = fn), () => {});
  const v = await viewer({ sink, studies: patientStudies });
  await v.SS.saveImage(paneOf(F.STUDY_A2, "PT"));
  const [{ sopInstanceUid: sop, studyUid }] = sink.calls[0].objects;
  assert.equal(studyUid, F.STUDY_A2);
  assert.equal(v.SS.state().queued, 1);
  say({ sopInstanceUid: sop, state: "failed", error: "full" });
  await tick(10);
  v.close();
  // Opened again: from the draft it is in its own study, and Discard takes it out of that one.
  const again = await viewer({ sink, studies: patientStudies });
  await tick(30);
  const sops = async () => (await again.source.wsRequest("studies.metadata", { studyInstanceUID: F.STUDY_A2 })).metadata.series.flatMap((s) => s.instances.map((i) => i.SOPInstanceUID));
  assert.ok((await sops()).includes(sop), "shown in its study from the draft's copy");
  assert.equal(again.SS.state().discardable, 1);
  assert.equal(again.SS.discardFailed(), 1);
  assert.ok(!(await sops()).includes(sop));
  again.close();
});

// ---- config.allow.save switched off while something is saved --------------------------------------------------------

// Every save waits for the name; meanwhile the host takes saving away. Nothing reaches the sink, the reader reads why.
function switchable() {
  const off = new Set();
  globalThis.DV.viewerConfig = { allowed: (name) => !off.has(name) };
  let name;
  const named = new Promise((resolve) => { name = () => resolve({ name: "Ana" }); });
  let asking = false;
  return { off, name, identity: { current: () => (asking ? named : { name: "Ana" }) }, ask: () => { asking = true; } };
}

for (const [what, run] of [
  ["the study", (v) => v.SS.save()],
  ["an image", (v) => v.SS.saveImage({ captureRgb: async () => shot() })],
  ["a registration", (v) => v.SS.storeRegistration(regRecord(5), regInstances())],
]) {
  test(`saving switched off while ${what} waits for the name: nothing is stored, and the status line says why`, async () => {
    const host = switchable();
    const v = await viewer({ identity: host.identity });
    try {
      v.sink.capabilities.add("reg");
      v.add({ id: "m1", sop: SOP().ct1, series: SER().ct });
      host.ask();
      const done = run(v);
      await tick(5);
      host.off.add("save");
      host.name();
      await done;
      assert.equal(v.sink.calls.length, 0);
      assert.match(v.status.at(-1), /^Not saved: saving was switched off/);
      assert.equal(v.SS.state().saving, false);
      assert.equal(v.SS.state().dirty.measurements, 1, "the work stays");
      // Back on: the same work can be saved.
      host.off.clear();
      v.SS.refresh();
      assert.equal((await v.SS.save()).stored.length, 1);
    } finally {
      v.close();
      delete globalThis.DV.viewerConfig;
    }
  });
}

test("saving switched off: a click that still comes, Download instead and a draft under way reach nothing", async () => {
  const host = switchable();
  const v = await viewer({ identity: host.identity, sink: fakeSink({ fail: () => "permission" }) });
  try {
    v.add({ id: "m1", sop: SOP().ct1, series: SER().ct });
    await v.SS.save();
    assert.equal(v.SS.state().downloadFallback, true);
    await tick(20);
    const drafts = v.sink.drafts.length;
    const calls = v.sink.calls.length;
    let read;
    v.sink.loadDraft = () => new Promise((resolve) => { read = () => resolve(v.sink.draft); });
    v.add({ id: "m2", sop: SOP().ct1, series: SER().ct });
    const writing = v.SS.flushDraft();
    await tick(5);
    host.off.add("save");
    v.SS.refresh();
    assert.match(v.status.at(-1), /Saving was switched off.*2 changes.*stay on this page/i);
    read();
    await writing;
    assert.equal(v.sink.drafts.length, drafts);
    await v.SS.downloadInstead();
    assert.equal(v.downloads.length, 0);
    assert.match(v.status.at(-1), /^Not saved: saving was switched off/);
    await v.SS.save();
    assert.equal(v.sink.calls.length, calls);
    const refused = await v.SS.storeObjects([{ kind: "sc", sopInstanceUid: "2.25.1" }]);
    assert.deepEqual(refused.failed.map((f) => f.error), ["saving was switched off"]);
  } finally {
    v.close();
    delete globalThis.DV.viewerConfig;
  }
});

test("registrations switched off while one waits for the name: not stored, and the status line says why", async () => {
  const host = switchable();
  const v = await viewer({ identity: host.identity });
  try {
    v.sink.capabilities.add("reg");
    host.ask();
    const done = v.SS.storeRegistration(regRecord(5), regInstances());
    await tick(5);
    host.off.add("registrationStore");
    host.name();
    assert.equal(await done, false);
    assert.equal(v.sink.calls.length, 0);
    assert.match(v.status.at(-1), /^Not saved: storing registrations was switched off/);
  } finally {
    v.close();
    delete globalThis.DV.viewerConfig;
  }
});

test("registrations switched off with the name dialog open: the dialog ends; one for the study's own save stays", async () => {
  for (const [what, ends] of [["registration", 1], ["study", 0]]) {
    const host = switchable();
    let dismissed = 0;
    let give;
    const identityApi = {
      ...require("../src/viewer/identity.js"),
      ensure: () => new Promise((resolve, reject) => {
        give = resolve;
        identityApi.dismiss = () => {
          dismissed += 1;
          reject(Object.assign(new Error("no name was given"), { name: "AbortError" }));
        };
      }),
    };
    const v = await viewer({ identity: host.identity, identityApi });
    try {
      v.sink.capabilities.add("reg");
      v.add({ id: "m1", sop: SOP().ct1, series: SER().ct });
      const done = what === "study" ? v.SS.save() : v.SS.storeRegistration(regRecord(5), regInstances());
      await tick(5);
      host.off.add("registrationStore");
      v.SS.refresh();
      assert.equal(dismissed, ends, what);
      if (!ends) give({ name: "Ana", key: "ana" });
      await done;
      if (ends) assert.match(v.status.at(-1), /^Not saved: storing registrations was switched off/);
      else assert.equal(v.sink.calls.length, 1);
    } finally {
      v.close();
      delete globalThis.DV.viewerConfig;
    }
  }
});

// ---- storeRegistration (Save registration to study through the sink) ----------------------------------------------

const regRecord = (dx, source = "manual") => ({
  id: "local-reg-1", version: 1, source,
  fixed: { studyUid: F.STUDY_A1, seriesUid: SER().ct, forUid: "2.25.811" },
  moving: { studyUid: F.STUDY_A1, seriesUid: SER().mr, forUid: "2.25.822" },
  matrix: [1, 0, 0, dx, 0, 1, 0, 2, 0, 0, 1, 3, 0, 0, 0, 1],
});
const regInstances = () => ({
  fixedInstances: [{ sopClassUid: "1.2.840.10008.5.1.4.1.1.2", sopInstanceUid: SOP().ct1 }],
  movingInstances: [{ sopClassUid: "1.2.840.10008.5.1.4.1.1.4", sopInstanceUid: SOP().mr }],
});

test("storeRegistration writes a REG through the sink; the next save of the pair supersedes it", async () => {
  const none = await viewer();
  assert.equal(await none.SS.storeRegistration(regRecord(5), regInstances()), false, "no reg in the sink");
  assert.equal(none.sink.calls.length, 0);
  none.close();
  const v = await viewer();
  v.sink.capabilities.add("reg");
  assert.equal(v.SS.user(), "ana");
  assert.equal(await v.SS.storeRegistration(regRecord(5), regInstances()), true);
  const first = v.sink.calls[0].objects[0];
  assert.equal(first.kind, "reg");
  assert.deepEqual(v.sink.calls[0].opts.supersedes, []);
  assert.equal(markerOfObj(first).set, "reg:2.25.822|2.25.811");
  assert.equal(markerOfObj(first).user, "ana");
  const j = JSON.parse(wasm.readJson(first.bytes));
  assert.equal(j.SOPClassUID, "1.2.840.10008.5.1.4.1.1.66.1");
  assert.equal(j.ContentCreatorName, "Ana");
  assert.equal(j.RegistrationSequence[1].MatrixRegistrationSequence[0].RegistrationTypeCodeSequence[0].CodeValue, "125025", "manual: visual alignment");
  assert.match(v.status[v.status.length - 1], /Saved 1 object/);
  assert.ok(v.entry.metadata.series.some((s) => s.instances.some((i) => i.SOPInstanceUID === first.sopInstanceUid)), "it joined the study");
  // A later edit of the pair: a new REG that supersedes the first, in the same series.
  assert.equal(await v.SS.storeRegistration(regRecord(9, "rigid"), regInstances()), true);
  const second = v.sink.calls[1].objects[0];
  assert.deepEqual(v.sink.calls[1].opts.supersedes, [first.sopInstanceUid]);
  assert.deepEqual(markerOfObj(second).supersedes, [first.sopInstanceUid]);
  assert.equal(second.seriesUid, first.seriesUid);
  const k = JSON.parse(wasm.readJson(second.bytes));
  assert.equal(k.RegistrationSequence[1].MatrixRegistrationSequence[0].RegistrationTypeCodeSequence[0].CodeValue, "125024", "rigid: image content-based");
  assert.ok(globalThis.DV.supersededSopUids(v.entry.metadata).has(first.sopInstanceUid));
  // Another one-off save running (Save as DICOM image): refused, and the status line says so.
  let release;
  v.sink.gate = new Promise((r) => { release = r; });
  const image = v.SS.saveImage({ captureRgb: async () => shot() });
  const seq = v.SS.state().statusSeq;
  assert.equal(await v.SS.storeRegistration(regRecord(7), regInstances()), false);
  assert.match(v.status[v.status.length - 1], /registration was not saved: another save is running/);
  assert.ok(v.SS.state().statusSeq > seq, "the controller can tell this call set it");
  release();
  await image;
  v.sink.gate = null;
  // A failed store: false, and the kind is named.
  v.sink.store = async (objects) => ({ stored: [], failed: objects.map((o) => ({ sopInstanceUid: o.sopInstanceUid, error: "disk full" })) });
  assert.equal(await v.SS.storeRegistration(regRecord(11), regInstances()), false);
  assert.equal(v.SS.state().lastError.kind, "reg");
  v.close();
});

// One path end to end: the pane's registration controller (registration-controller.js, the page store) -> this
// controller's storeRegistration -> the sink -> the study's metadata, where DVObjects.latestOwn finds the user's REG.
test("Save registration to study from the pane controller: the REG lands in the study and latestOwn finds it", async () => {
  const FR = require("../src/viewer/frame-registry.js");
  const { PaneRegistration } = require("../src/viewer/registration-controller.js");
  const v = await viewer();
  v.sink.capabilities.add("reg");
  const shared = {
    ...FR,
    getSeriesImageInstances: (series) => series.instances,
    plgText: (x) => (Array.isArray(x) ? String(x[0]) : x == null ? "" : String(x)),
    DcmnormViewer: { can: () => false, plugins: () => ({}), sink: () => v.sink },
  };
  const sharedBefore = { ...globalThis.DV };
  Object.assign(globalThis.DV, shared);
  const globals = { DVStudySave: v.SS, window: {} };
  const saved = {};
  for (const [k, val] of Object.entries(globals)) {
    saved[k] = Object.prototype.hasOwnProperty.call(globalThis, k) ? globalThis[k] : undefined;
    globalThis[k] = val;
  }
  try {
    const FIXED = "2.25.811";
    const MOVING = "2.25.822";
    const sopClassOf = (sop) => v.entry.metadata.series.flatMap((x) => x.instances).find((i) => i.SOPInstanceUID === sop).SOPClassUID;
    const paneOf = (key, series, sop) => ({
      key,
      descriptor: { studyInstanceUID: F.STUDY_A1, seriesInstanceUID: series },
      basis: { mode: "mpr", origin: [0, 0, 0], normal: [0, 0, 1], rowDir: [1, 0, 0], colDir: [0, 1, 0] },
      controller: {
        selectedSeries: { instances: [{ seriesInstanceUID: series, sopInstanceUID: sop }] },
        findInstanceMetadataBySop: (_series, s) => ({ SOPClassUID: sopClassOf(s) }),
      },
    });
    const registry = new FR.FrameRegistry();
    const link = { enabled: true, registry, grid: { studyStore: v.studyStore, controllers: [] }, refreshOverlays() {} };
    const registration = new PaneRegistration(link);
    const moving = paneOf(MOVING, SER().mr, SOP().mr);
    const fixed = paneOf(FIXED, SER().ct, SOP().ct1);
    const pairKey = FR.frPairKey(MOVING, FIXED);
    Object.assign(registration, {
      _panes: () => [moving, fixed],
      _pane: (c) => [moving, fixed].find((p) => p.controller === c) || null,
      _volumetric: () => true,
      _pairFor: (c) => (c === moving.controller ? { moving, fixed, pairKey } : null),
      _readingPane: () => fixed,
      _bestPaneOfFrame: (panes, key) => [moving, fixed].find((p) => p.key === key) || null,
      _renderAll() {},
      setStatus() {},
    });
    registration.frames.set(MOVING, { studyUid: F.STUDY_A1, seriesUid: SER().mr, forUid: MOVING });
    registration.frames.set(FIXED, { studyUid: F.STUDY_A1, seriesUid: SER().ct, forUid: FIXED });
    registry.setEdge({ moving: MOVING, fixed: FIXED, matrix: FR.frTranslation([4, 0, 0]), source: "manual" });
    const res = await registration.saveToStudy(moving.controller);
    assert.equal(res.status, 200);
    assert.equal(v.sink.calls.length, 1);
    const reg = v.sink.calls[0].objects[0];
    assert.equal(reg.kind, "reg");
    const own = DVObjects.latestOwn(v.entry.metadata, "ana", `reg:${MOVING}|${FIXED}`);
    assert.deepEqual(own.map((o) => o.sop), [reg.sopInstanceUid], "the user's newest REG of the pair");
    const j = JSON.parse(wasm.readJson(reg.bytes));
    assert.deepEqual(j.RegistrationSequence[1].MatrixRegistrationSequence[0].MatrixSequence[0].FrameOfReferenceTransformationMatrix.split("\\").map(Number).slice(0, 4), [1, 0, 0, 4]);
  } finally {
    for (const k of Object.keys(shared)) delete globalThis.DV[k];
    Object.assign(globalThis.DV, sharedBefore);
    for (const [k, val] of Object.entries(saved)) {
      if (val === undefined) delete globalThis[k];
      else globalThis[k] = val;
    }
    v.close();
  }
});

test("statusSeq never goes back when the controller is closed and set up again", async () => {
  const v = await viewer();
  v.add({ id: "a", sop: SOP().ct1, series: SER().ct });
  await v.SS.save();
  const seq = v.SS.state().statusSeq;
  assert.ok(seq > 0);
  v.SS.close();
  assert.equal(v.SS.state().statusSeq, seq);
  assert.equal(v.SS.init({ studyUid: F.STUDY_A1, studyStore: v.studyStore, sink: v.sink, setStatus() {}, deps: { objects: DVObjects, measurementSave: v.MS, identityApi: Identity, hooks: Hooks } }), true);
  assert.equal(v.SS.state().statusSeq, seq, "not reset by init");
  v.close();
});

test("identity cancelled: nothing is stored and the draft is unchanged", async () => {
  const abort = Object.assign(new Error("no name was given"), { name: "AbortError" });
  const identityApi = { ensure: () => Promise.reject(abort) };
  const v = await viewer({ identityApi });
  v.add({ id: "a", sop: SOP().ct1, series: SER().ct });
  await v.SS.flushDraft();
  const before = JSON.stringify(v.sink.draft);
  const writes = v.sink.drafts.length;
  const out = await v.SS.save();
  assert.equal(out.cancelled, true);
  assert.equal(v.sink.calls.length, 0);
  assert.equal(v.sink.drafts.length, writes);
  assert.equal(JSON.stringify(v.sink.draft), before);
  assert.equal(v.record("a").gsps, null);
  assert.equal(v.SS.state().lastError, null);
  v.close();
});

test("clearing the draft after a save: drafts unavailable is silent", async () => {
  let block = false;
  const sink = fakeSink({
    saveDraft: (uid, d) => {
      if (block) throw Object.assign(new Error("drafts are unavailable"), { code: "DV_DRAFTS_UNAVAILABLE" });
    },
  });
  const v = await viewer({ sink });
  v.add({ id: "a", sop: SOP().ct1, series: SER().ct });
  await v.SS.flushDraft();
  block = true;
  const out = await v.SS.save();
  assert.equal(out.stored.length, 1);
  assert.match(v.status.at(-1), /^Saved 1 object$/);
  assert.equal(v.SS.state().lastError, null);
  v.close();
});

test("a split series (two presentation groups): both objects are read back, no re-save, and the next save supersedes both, each group its own", async () => {
  const ser = SER();
  const sop = SOP();
  // ct2 gets another Modality LUT, so one save writes two GSPS for the CT series.
  const patch = (md) => {
    for (const s of md.series) for (const i of s.instances) if (i.SOPInstanceUID === sop.ct2) i.RescaleIntercept = -1000;
    return md;
  };
  const v = await viewer({ patch });
  v.add({ id: "a", sop: sop.ct1, series: ser.ct });
  v.add({ id: "b", sop: sop.ct2, series: ser.ct });
  await v.SS.save();
  const first = v.sink.calls[0].objects;
  assert.equal(first.length, 2, "two presentation groups");
  assert.equal(recordsOfObj(first[0]).saveId, recordsOfObj(first[1]).saveId);
  assert.notEqual(v.record("a").gsps, v.record("b").gsps);
  const latest = DVObjects.latestOwn(v.entry.metadata, "ana", "gsps:");
  assert.deepEqual(latest.map((x) => x.sop).sort(), first.map((o) => o.sopInstanceUid).sort());
  assert.equal(v.SS.state().dirty.measurements, 0);
  await v.SS.save();
  assert.equal(v.sink.calls.length, 1, "no spurious re-save");

  v.store.update("a", { points: [[3, 3], [7, 7]] });
  await v.SS.save();
  const second = v.sink.calls[1].objects;
  assert.equal(second.length, 2);
  // Each group's object supersedes the old object holding its records; together, both.
  const holder = (objs, id) => objs.find((o) => recordsOfObj(o).measurements.some((m) => m.id === id)).sopInstanceUid;
  for (const id of ["a", "b"]) {
    const now = second.find((o) => o.sopInstanceUid === holder(second, id));
    assert.deepEqual(markerOfObj(now).supersedes, [holder(first, id)]);
  }
  assert.equal(v.SS.state().dirty.measurements, 0);
  v.close();
});

test("a split series whose second group fails to store: the stored group never supersedes the failed group's old object; the next save does", async () => {
  const ser = SER();
  const sop = SOP();
  const patch = (md) => {
    for (const s of md.series) for (const i of s.instances) if (i.SOPInstanceUID === sop.ct2) i.RescaleIntercept = -1000;
    return md;
  };
  let failB = false;
  const holdsB = (o) => recordsOfObj(o).measurements.some((m) => m.id === "b");
  const sink = fakeSink({ fail: (o) => (failB && o.kind === "gsps" && holdsB(o) ? "disk full" : null) });
  const v = await viewer({ patch, sink });
  v.add({ id: "a", sop: sop.ct1, series: ser.ct });
  v.add({ id: "b", sop: sop.ct2, series: ser.ct });
  await v.SS.save();
  const first = v.sink.calls[0].objects;
  const oldA = first.find((o) => !holdsB(o)).sopInstanceUid;
  const oldB = first.find(holdsB).sopInstanceUid;

  failB = true;
  v.store.update("a", { points: [[3, 3], [7, 7]] });
  v.store.update("b", { points: [[4, 4], [8, 8]] });
  const out = await v.SS.save();
  assert.equal(out.stored.length, 1);
  const newA = v.sink.calls[1].objects.find((o) => !holdsB(o));
  assert.deepEqual(markerOfObj(newA).supersedes, [oldA], "not the failed group's old object");
  const hidden = globalThis.DV.supersededSopUids(v.entry.metadata);
  assert.ok(hidden.has(oldA));
  assert.ok(!hidden.has(oldB), "the old object whose replacement failed stays current");
  assert.equal(v.record("b").gsps, null, "b is unsaved");
  assert.equal(v.SS.state().dirty.measurements, 1);
  await v.SS.flushDraft();
  assert.deepEqual(entryOf(v.sink.draft).parts.measurements.carry, { [ser.ct]: [oldB] }, "kept in the draft");

  failB = false;
  await v.SS.save();
  const third = v.sink.calls[2].objects;
  const supersededNow = third.flatMap((o) => markerOfObj(o).supersedes);
  assert.ok(supersededNow.includes(oldB), "the next save supersedes it");
  assert.ok(supersededNow.includes(newA.sopInstanceUid));
  assert.ok(globalThis.DV.supersededSopUids(v.entry.metadata).has(oldB));
  assert.equal(v.SS.state().dirty.measurements, 0);
  v.close();
});

// A save split into two presentation groups and stored in part: what it deleted stays deleted, here and for others,
// and the next save stores it so.
for (const failing of ["b", "a"]) {
  test(`N1: a split save, the group of ${failing} refused: nothing deleted comes back, before or after`, async () => {
    const ser = SER();
    const sop = SOP();
    const patch = (md) => {
      for (const s of md.series) {
        for (const i of s.instances) if (i.SOPInstanceUID === sop.ct2) i.RescaleIntercept = -1000;
      }
      return md;
    };
    let refuse = false;
    const holds = (o, id) => recordsOfObj(o).measurements.some((m) => m.id === id);
    const kept = []; // what the study has
    const sink = fakeSink({
      fail: (o) => {
        if (refuse && o.kind === "gsps" && holds(o, failing)) return "disk full";
        kept.push(o);
        return null;
      },
    });
    const v = await viewer({ patch, sink });
    v.add({ id: "a", sop: sop.ct1, series: ser.ct });
    v.add({ id: "c", sop: sop.ct1, series: ser.ct });
    v.add({ id: "b", sop: sop.ct2, series: ser.ct });
    v.add({ id: "d", sop: sop.ct2, series: ser.ct });
    await v.SS.save();
    refuse = true;
    v.store.update("a", { points: [[3, 3], [7, 7]] });
    v.store.update("b", { points: [[4, 4], [8, 8]] });
    v.store.remove("c");
    v.store.remove("d");
    const out = await v.SS.save();
    assert.equal(out.stored.length, 1);
    const shown = () => v.store.list({ studyUid: F.STUDY_A1 }).map((r) => r.id).sort();
    assert.deepEqual(shown(), ["a", "b"]);
    assert.ok(!v.status.some((t) => /deleted .* shown again/.test(t)), v.status.join(" | "));
    // Ana elsewhere, and another reader, while it is stored in part.
    for (const name of ["Ana", "Bo"]) {
      const w = await withParts({ patch, preload: kept.slice(), identity: { current: () => ({ name }) } });
      await tick(20);
      const ids = w.store.list({ studyUid: F.STUDY_A1 }).map((r) => r.id);
      assert.deepEqual(ids.sort().filter((id) => id !== "b" && id !== "a"), [], `${name}: ${w.status.join(" | ")}`);
      w.close();
    }
    refuse = false;
    await v.SS.save();
    assert.deepEqual(shown(), ["a", "b"]);
    assert.equal(v.SS.state().dirty.measurements, 0);
    v.close();
    for (const name of ["Ana", "Bo"]) {
      const w = await withParts({ patch, preload: kept.slice(), identity: { current: () => ({ name }) } });
      await tick(20);
      assert.deepEqual(w.store.list({ studyUid: F.STUDY_A1 }).map((r) => r.id).sort(), ["a", "b"], name);
      w.close();
    }
  });
}

// An old object whose records are in both groups of a now-split series: superseded only when both groups are stored.
for (const failSecond of [true, false]) {
  test(`an old object spanning two presentation groups is superseded ${failSecond ? "not while one of them fails; the next save does" : "once both are stored"}`, async () => {
    const ser = SER();
    const sop = SOP();
    let split = false; // ct2 gets another Modality LUT after the first save: its records move to a group of their own
    const patch = (md) => {
      if (split) for (const s of md.series) for (const i of s.instances) if (i.SOPInstanceUID === sop.ct2) i.RescaleIntercept = -1000;
      return md;
    };
    let failB = false;
    const holdsB = (o) => recordsOfObj(o).measurements.some((m) => m.id === "b");
    const sink = fakeSink({ fail: (o) => (failB && o.kind === "gsps" && holdsB(o) ? "disk full" : null) });
    const v = await viewer({ patch, sink });
    v.add({ id: "a", sop: sop.ct1, series: ser.ct });
    v.add({ id: "b", sop: sop.ct2, series: ser.ct });
    await v.SS.save();
    const [old] = v.sink.calls[0].objects;
    assert.equal(v.sink.calls[0].objects.length, 1, "one group at first: one object holding a and b");

    split = true;
    await v.studyStore.reloadStudyMetadata();
    failB = failSecond;
    v.store.update("a", { points: [[3, 3], [7, 7]] });
    v.store.update("b", { points: [[4, 4], [8, 8]] });
    await v.SS.save();
    const written = v.sink.calls.slice(1).flatMap((c) => c.objects);
    // Two groups now; when b's group (the first call) stores nothing, the deferred group is not stored either.
    assert.equal(written.length, failSecond ? 1 : 2);
    const hidden = globalThis.DV.supersededSopUids(v.entry.metadata);
    if (failSecond) {
      assert.ok(!hidden.has(old.sopInstanceUid), "b's group failed: the old object holding b stays current");
      assert.ok(!written.some((o) => markerOfObj(o).supersedes.includes(old.sopInstanceUid)));
      assert.equal(v.record("b").gsps, null, "b is unsaved");
      assert.equal(v.record("a").gsps, null, "so is a: its group waited on b's");
      await v.SS.flushDraft();
      assert.equal(entryOf(v.sink.draft).parts.measurements.carry, undefined, "nothing of the series stored: nothing to carry");
      failB = false;
      const before = v.sink.calls.length;
      await v.SS.save();
      const again = v.sink.calls.slice(before).flatMap((c) => c.objects);
      assert.ok(again.some((o) => markerOfObj(o).supersedes.includes(old.sopInstanceUid)), "the next save supersedes it");
      assert.ok(globalThis.DV.supersededSopUids(v.entry.metadata).has(old.sopInstanceUid));
    } else {
      assert.ok(hidden.has(old.sopInstanceUid), "both groups stored: superseded");
    }
    assert.equal(v.SS.state().dirty.measurements, 0);
    v.close();
  });
}

// A study whose ct series is split after the first save, with an old object holding records of both groups.
async function spanningSetup(sinkOpts, viewerOpts = {}) {
  const ser = SER();
  const sop = SOP();
  let split = false;
  const patch = (md) => {
    if (split) for (const s of md.series) for (const i of s.instances) if (i.SOPInstanceUID === sop.ct2) i.RescaleIntercept = -1000;
    return md;
  };
  const sink = fakeSink(sinkOpts);
  const v = await viewer({ patch, sink, ...viewerOpts });
  v.add({ id: "a", sop: sop.ct1, series: ser.ct });
  v.add({ id: "b", sop: sop.ct2, series: ser.ct });
  await v.SS.save();
  const [old] = v.sink.calls[0].objects;
  split = true;
  await v.studyStore.reloadStudyMetadata();
  v.store.update("a", { points: [[3, 3], [7, 7]] });
  v.store.update("b", { points: [[4, 4], [8, 8]] });
  return { v, old, calls: v.sink.calls.length };
}

test("I6: a download sink gets a spanning save in one store call (one download), the old object superseded", async () => {
  const { v, old, calls } = await spanningSetup({ kind: "download" });
  await v.SS.save();
  const after = v.sink.calls.slice(calls);
  assert.equal(after.length, 1, "one store call: one download");
  assert.equal(after[0].objects.length, 2);
  assert.ok(after[0].objects.some((o) => markerOfObj(o).supersedes.includes(old.sopInstanceUid)));
  assert.equal(v.SS.state().dirty.measurements, 0);
  v.close();
});

test("m1: a download where another group fails to encode leaves the spanning old object current", async () => {
  let failB = false;
  const holdsB = (o) => o.kind === "gsps" && recordsOfObj(o).measurements.some((m) => m.id === "b");
  const objects = {
    ...DVObjects,
    encodeObject(o) {
      if (failB && holdsB(o)) throw new Error("encode failed");
      return DVObjects.encodeObject(o);
    },
  };
  const { v, old, calls } = await spanningSetup({ kind: "download" }, { objects });
  failB = true;
  await v.SS.save();
  const after = v.sink.calls.slice(calls);
  assert.equal(after.length, 1, "one store call: one download");
  assert.ok(!after.flatMap((c) => c.objects).some((o) => markerOfObj(o).supersedes.includes(old.sopInstanceUid)), "nothing supersedes the old object");
  assert.ok(!globalThis.DV.supersededSopUids(v.entry.metadata).has(old.sopInstanceUid), "it stays current");
  assert.equal(v.record("b").gsps, null, "b is unsaved");
  v.close();
});

test("CR 4903411869: an old object a deferred group carried stays spanning: a second partial save does not supersede it", async () => {
  const ser = SER();
  const sop = SOP();
  let failB = false;
  const holdsB = (o) => o.kind === "gsps" && recordsOfObj(o).measurements.some((m) => m.id === "b");
  const { v, old } = await spanningSetup({ fail: (o) => (failB && holdsB(o) ? "disk full" : null) });
  failB = true;
  v.add({ id: "c", sop: sop.mr, series: ser.mr }); // another series: stores, so the deferred group is built and stored
  await v.SS.save();
  assert.ok(!globalThis.DV.supersededSopUids(v.entry.metadata).has(old.sopInstanceUid), "b failed: the old object stays");
  // Again with b failing: a's group must still not supersede the old object holding b.
  v.store.update("a", { points: [[2, 2], [6, 6]] });
  await v.SS.save();
  assert.ok(!globalThis.DV.supersededSopUids(v.entry.metadata).has(old.sopInstanceUid), "still current while b fails");
  failB = false;
  await v.SS.save();
  assert.ok(globalThis.DV.supersededSopUids(v.entry.metadata).has(old.sopInstanceUid), "superseded once b stores");
  assert.equal(v.SS.state().dirty.measurements, 0);
  v.close();
});

test("CR 4903411876: Download instead after a refused folder downloads the deferred group too, in one download", async () => {
  let refuse = false;
  const { v, old, calls } = await spanningSetup({ fail: () => (refuse ? "permission" : null) });
  refuse = true;
  await v.SS.save();
  assert.equal(v.sink.calls.length - calls, 1, "the folder refused: no second call");
  assert.equal(v.SS.state().downloadFallback, true);
  await v.SS.downloadInstead();
  assert.equal(v.downloads.length, 1, "one download");
  const objs = v.downloads[0].objects;
  assert.equal(objs.length, 2, "both groups");
  assert.ok(objs.some((o) => markerOfObj(o).supersedes.includes(old.sopInstanceUid)));
  assert.equal(v.record("a").gsps !== null && v.record("b").gsps !== null, true, "both records saved");
  v.close();
});

test("I6: when the first store stores nothing, the deferred group is not stored in a second call", async () => {
  let failAll = false;
  const { v, old, calls } = await spanningSetup({ fail: () => (failAll ? "permission" : null) });
  failAll = true;
  await v.SS.save();
  assert.equal(v.sink.calls.length - calls, 1, "no second store call");
  assert.equal(v.record("a").gsps, null);
  assert.equal(v.record("b").gsps, null);
  assert.ok(!globalThis.DV.supersededSopUids(v.entry.metadata).has(old.sopInstanceUid));
  v.close();
});

test("a draft is restored at init: unsaved edits come back, a deleted saved record is not brought back", async () => {
  const ser = SER();
  const sop = SOP();
  // First session: save two, then delete one and edit the other (unsaved), leaving a draft.
  const v1 = await viewer();
  v1.add({ id: "a", sop: sop.ct1, series: ser.ct });
  v1.add({ id: "b", sop: sop.ct2, series: ser.ct });
  await v1.SS.save();
  const stored = v1.sink.calls[0].objects.map((o) => o.sopInstanceUid);
  v1.store.remove("b");
  v1.store.update("a", { points: [[4, 4], [8, 8]] });
  await v1.SS.flushDraft();
  const draft = v1.sink.draft;
  assert.deepEqual(
    Object.keys(entryOf(draft).gone.measurements),
    ["b"],
    "the deletion is said, and names what it deleted",
  );
  const bytes = v1.sink.calls[0].objects;
  v1.close();

  // Second session over the same study with the saved GSPS in it and that draft.
  const sink = fakeSink({ draft });
  const v2 = await viewer({ sink, patch: (m) => m });
  await v2.source.addObjects(bytes);
  await v2.studyStore.reloadStudyMetadata();
  await tick(20);
  assert.equal(v2.record("b"), null, "the draft's delete stands");
  assert.deepEqual(v2.record("a").points, [[4, 4], [8, 8]]);
  assert.equal(v2.record("a").gsps, null);
  assert.equal(v2.SS.state().dirty.measurements, 2);
  await v2.SS.save();
  const objs = v2.sink.calls[0].objects;
  assert.equal(objs.length, 1);
  assert.deepEqual(markerOfObj(objs[0]).supersedes.sort(), [...stored].sort());
  assert.deepEqual(recordsOfObj(objs[0]).measurements.map((m) => m.id), ["a"]);
  v2.close();
});

test("no draft: the user's stored measurements are hydrated as editable, another user's read-only", async () => {
  const ser = SER();
  const sop = SOP();
  const v1 = await viewer({ identity: { current: () => ({ name: "Bob" }) } });
  v1.add({ id: "x", sop: sop.ct1, series: ser.ct });
  await v1.SS.save();
  const bob = v1.sink.calls[0].objects;
  v1.close();
  const v2 = await viewer();
  await v2.source.addObjects(bob);
  await v2.studyStore.reloadStudyMetadata();
  await tick(20);
  assert.equal(v2.record("x").readOnly, true);
  assert.equal(v2.SS.state().dirty.measurements, 0);
  v2.close();
  const v3 = await viewer({ identity: { current: () => ({ name: "Bob" }) } });
  await v3.source.addObjects(bob);
  await v3.studyStore.reloadStudyMetadata();
  await tick(20);
  assert.ok(!v3.record("x").readOnly);
  assert.equal(v3.record("x").gsps, bob[0].sopInstanceUid);
  assert.equal(v3.SS.state().dirty.measurements, 0);
  v3.close();
});

test("init without a sink does nothing", () => {
  const { SS } = fresh();
  assert.equal(SS.init({ studyUid: F.STUDY_A1, studyStore: {}, sink: null }), false);
});

// ---- fix round 1 ----------------------------------------------------------------------------------------------------

// The user's GSPS stored by "Bob" in an earlier session, and a viewer opened over the study with it in.
async function bobSaved() {
  const v1 = await viewer({ identity: { current: () => ({ name: "Bob" }) } });
  v1.add({ id: "x", sop: SOP().ct1, series: SER().ct });
  await v1.SS.save();
  const objects = v1.sink.calls[0].objects;
  v1.close();
  return objects;
}

test("identity unknown at open: a save elsewhere neither supersedes nor tombstones the old GSPS; its records become editable", async () => {
  const ser = SER();
  const sop = SOP();
  const bob = await bobSaved();
  const identityApi = { ensure: async () => ({ name: "Bob", key: "bob" }) };
  const v = await viewer({ identity: { current: () => null }, identityApi });
  await v.source.addObjects(bob);
  await v.studyStore.reloadStudyMetadata();
  await tick(20);
  assert.equal(v.record("x").readOnly, true, "not known as Bob's yet");
  v.add({ id: "n", sop: sop.mr, series: ser.mr });
  await v.SS.save();
  const objs = v.sink.calls[0].objects;
  assert.equal(objs.length, 1);
  assert.equal(markerOfObj(objs[0]).set, `gsps:${ser.mr}`);
  assert.deepEqual(markerOfObj(objs[0]).supersedes, []);
  assert.ok(!markerOfObj(objs[0]).empty);
  await tick(20);
  assert.deepEqual(v.MS.recordsFromMetadata(v.entry.metadata, F.STUDY_A1).map((r) => r.id).sort(), ["n", "x"]);
  assert.equal(v.record("x").readOnly, false, "claimed: editable");
  assert.equal(v.record("x").gsps, bob[0].sopInstanceUid);
  assert.equal(v.SS.state().dirty.measurements, 0);
  // Editable for real: an edit re-saves the CT series over the old object.
  v.store.update("x", { points: [[2, 2], [6, 6]] });
  await v.SS.save();
  assert.deepEqual(markerOfObj(v.sink.calls[1].objects[0]).supersedes, [bob[0].sopInstanceUid]);
  assert.deepEqual(recordsOfObj(v.sink.calls[1].objects[0]).measurements.map((m) => m.id), ["x"]);
  v.close();
});

test("a stored own record still read-only in the store never reads as deleted (no claim)", async () => {
  const ser = SER();
  const sop = SOP();
  const bob = await bobSaved();
  const identityApi = { ensure: async () => ({ name: "Bob", key: "bob" }) };
  // Without the claim (a stand-in that claims nothing), the plan alone must keep the CT GSPS.
  const v = await viewer({ identity: { current: () => null }, identityApi });
  v.SS.close();
  const SS = v.SS;
  const status = [];
  SS.init({
    studyUid: F.STUDY_A1, studyStore: v.studyStore, grid: { controllers: [] }, source: v.source, sink: v.sink,
    identity: { current: () => null }, setStatus: (t) => status.push(t),
    deps: { objects: DVObjects, measurementSave: { ...v.MS, claimOwn: () => [] }, identityApi, hooks: Hooks, doc: v.doc, debounceMs: 5 },
  });
  await SS.ready();
  await v.source.addObjects(bob);
  await v.studyStore.reloadStudyMetadata();
  await tick(20);
  v.add({ id: "n", sop: sop.mr, series: ser.mr });
  await SS.save();
  const objs = v.sink.calls[0].objects;
  assert.deepEqual(objs.map((o) => markerOfObj(o).set), [`gsps:${ser.mr}`]);
  assert.equal(SS.state().dirty.measurements, 0);
  assert.equal(v.record("x").readOnly, true, "nothing was claimed");
  SS.close();
  v.source.close();
});

test("a download keeps the draft, flagged downloaded; reopened without the files it is still dirty, with them it clears", async () => {
  const ser = SER();
  const sop = SOP();
  const v1 = await viewer({ sink: fakeSink({ kind: "download" }) });
  v1.add({ id: "a", sop: sop.ct1, series: ser.ct });
  await v1.SS.save();
  assert.ok(v1.record("a").gsps);
  assert.equal(v1.SS.state().downloaded, true);
  assert.equal(v1.SS.state().dirty.measurements, 0);
  const draft = v1.sink.draft;
  assert.equal(entryOf(draft).downloaded, true);
  assert.deepEqual(entryOf(draft).parts.measurements.records.map((r) => r.id), ["a"]);
  // Later changes in that session keep the flag; the reload of this session does not clear it.
  await v1.studyStore.reloadStudyMetadata();
  await tick(20);
  await v1.SS.flushDraft();
  assert.equal(entryOf(v1.sink.draft).downloaded, true);
  const files = v1.sink.calls[0].objects;
  v1.close();

  // Reopened without the files: the work is back and unsaved.
  const v2 = await viewer({ sink: fakeSink({ draft: JSON.parse(JSON.stringify(draft)) }) });
  await tick(20);
  assert.ok(v2.record("a"));
  assert.equal(v2.SS.state().dirty.measurements, 1);
  assert.equal(v2.SS.state().downloaded, true);
  assert.equal(v2.sink.drafts.length, 0, "the draft is not touched");
  v2.close();

  // Reopened with the files next to the study: nothing is left, the draft clears.
  const v3 = await viewer({ sink: fakeSink({ draft: JSON.parse(JSON.stringify(draft)) }) });
  await v3.source.addObjects(files);
  await v3.studyStore.reloadStudyMetadata();
  await tick(30);
  assert.equal(v3.SS.state().dirty.measurements, 0);
  assert.equal(v3.SS.state().downloaded, false);
  assert.equal(v3.sink.draft, null);
  v3.close();
});

test("Download instead keeps the draft, flagged downloaded", async () => {
  const v = await viewer({ sink: fakeSink({ fail: () => "permission" }) });
  v.add({ id: "a", sop: SOP().ct1, series: SER().ct });
  await v.SS.save();
  await v.SS.downloadInstead();
  assert.equal(v.SS.state().downloaded, true);
  assert.equal(entryOf(v.sink.draft).downloaded, true);
  assert.deepEqual(entryOf(v.sink.draft).parts.measurements.records.map((r) => r.id), ["a"]);
  v.close();
});

test("close() during a save: the parts and the study are not touched afterwards", async () => {
  const v = await viewer();
  v.add({ id: "a", sop: SOP().ct1, series: SER().ct });
  let open;
  v.sink.gate = new Promise((r) => (open = r));
  const run = v.SS.save();
  await tick(20);
  v.SS.close();
  open();
  const out = await run;
  assert.equal(out.stored.length, 1);
  assert.equal(v.studyStore.reloads, 0);
  assert.equal(v.record("a").gsps, null);
  v.source.close();
});

test("closed right after a change: the draft is written all the same, for the study that was left", async () => {
  const v = await viewer();
  await tick(20);
  const { saveDraft } = v.sink;
  const uids = [];
  v.sink.saveDraft = (uid, draft) => (uids.push(uid), saveDraft(uid, draft));
  v.add({ id: "a", sop: SOP().ct1, series: SER().ct });
  v.close(); // before the pause that a draft waits for
  v.store.remove("a"); // what happens to the parts then is not the study's any more
  await tick(30);
  assert.deepEqual(uids, [F.STUDY_A1]);
  assert.deepEqual(entryOf(v.sink.draft).parts.measurements.records.map((r) => r.id), ["a"]);
});

test("closed before its stored draft could be read: what is stored there is merged into, never brought into the next study", async () => {
  const sink = fakeSink({ draft: { v: 2, users: { ana: { parts: { keyImages: { items: [kiRef(SOP().ct1, SER().ct)] } }, changedAt: 1 } } } });
  const load = sink.loadDraft;
  let failing = true;
  sink.loadDraft = async (uid) => {
    if (failing) throw new Error("read failed");
    return load(uid);
  };
  const KI = fakeKeyImages();
  const v = await viewer({ sink, keyImages: KI });
  await tick(20);
  v.add({ id: "b", sop: SOP().ct1, series: SER().ct });
  failing = false;
  v.close();
  await tick(30);
  assert.deepEqual(KI.items(), [], "the key images are another study's by now");
  const { parts } = entryOf(v.sink.draft);
  assert.deepEqual(parts.measurements.records.map((r) => r.id), ["b"]);
  assert.deepEqual(kiSops(parts.keyImages.items), [SOP().ct1]);
});

test("unsavedText: what leaving would leave unsaved, and whether a draft keeps it", async () => {
  const v = await viewer();
  assert.equal(v.SS.unsavedText(), "");
  v.add({ id: "a", sop: SOP().ct1, series: SER().ct });
  assert.equal(v.SS.unsavedText(), "1 change isn't saved. A draft keeps it for the next time the study is opened.");
  assert.equal(v.SS.unsavedText({ onlyLost: true }), "");
  let open;
  v.sink.gate = new Promise((resolve) => (open = resolve));
  const run = v.SS.save();
  await tick(20);
  assert.match(v.SS.unsavedText({ onlyLost: true }), /being saved/);
  open();
  await run;
  assert.equal(v.SS.unsavedText(), "");
  v.close();
  assert.equal(v.SS.unsavedText(), "");

  const none = fakeSink();
  delete none.saveDraft;
  const w = await viewer({ sink: none });
  w.add({ id: "a", sop: SOP().ct1, series: SER().ct });
  w.add({ id: "b", sop: SOP().ct2, series: SER().ct });
  assert.equal(w.SS.unsavedText({ onlyLost: true }), "2 changes aren't saved. Leaving loses them: no draft can be kept.");
  w.close();
});

test("keepDraft: a draft that waits for its pause is written and waited for; one that fails or never answers is lost work", async () => {
  const v = await viewer();
  await tick(20);
  const writes = [];
  const { saveDraft } = v.sink;
  let how = "fails";
  const byHow = (v.sink.saveDraft = (uid, draft) => {
    writes.push(how);
    if (how === "fails") return Promise.reject(Object.assign(new Error("full"), { code: "DV_DRAFT_QUOTA" }));
    if (how === "hangs") return new Promise(() => {});
    return saveDraft(uid, draft);
  });
  v.add({ id: "a", sop: SOP().ct1, series: SER().ct });
  assert.equal(v.SS.unsavedText({ onlyLost: true }), "", "nothing is known to be lost before the draft is written");
  await v.SS.keepDraft();
  assert.deepEqual(writes, ["fails"], "written at once, not after the pause");
  assert.match(v.SS.unsavedText({ onlyLost: true }), /Leaving loses it: no draft can be kept/);
  how = "writes";
  v.add({ id: "b", sop: SOP().ct2, series: SER().ct });
  await v.SS.keepDraft();
  assert.equal(v.SS.unsavedText({ onlyLost: true }), "", "kept by the draft");
  // A change while the draft is written is written after it, before keepDraft is done.
  let release;
  v.sink.saveDraft = (uid, draft) => {
    writes.push("held");
    return writes.length === 3 ? new Promise((resolve) => (release = () => resolve(saveDraft(uid, draft)))) : saveDraft(uid, draft);
  };
  v.add({ id: "d", sop: SOP().ct2, series: SER().ct });
  const kept = v.SS.keepDraft();
  await tick(20);
  v.add({ id: "e", sop: SOP().ct1, series: SER().ct });
  release();
  await kept;
  assert.deepEqual(writes.slice(2), ["held", "held"]);
  v.sink.saveDraft = byHow;
  how = "hangs";
  v.add({ id: "c", sop: SOP().ct1, series: SER().ct });
  await v.SS.keepDraft({ ms: 30 });
  assert.match(v.SS.unsavedText({ onlyLost: true }), /The draft store hasn't answered: leaving may lose them/);
  v.close();
});

// ---- the page goes ----

// A store of drafts as a host has one: the stored draft and those kept beside it, and the state a write was made on told by the very
// value. `calls`: what saveDraft was given.
function draftStore(stored = []) {
  const store = { drafts: stored, rev: 0, calls: [] };
  store.sinkFor = (max = 60000) => {
    const sink = fakeSink();
    const revs = new WeakMap();
    let none;
    if (max) sink.lastDraftMaxBytes = max;
    sink.loadDraft = async () => {
      const given = store.drafts.length ? JSON.parse(JSON.stringify(store.drafts)) : null;
      if (given) revs.set(given, store.rev);
      else none = store.rev;
      return given;
    };
    sink.saveDraft = (uid, draft, { base, last } = {}) => {
      store.calls.push({ uid, draft, base, last });
      const same = base !== undefined && (base ? revs.get(base) : none) === store.rev;
      if (!same && !last) return Promise.reject(Object.assign(new Error("another one"), { code: "DV_DRAFT_CHANGED" }));
      const copy = draft && JSON.parse(JSON.stringify(draft));
      if (same) store.drafts = copy ? [copy] : [];
      else if (copy) store.drafts.push(copy);
      store.rev += 1;
      if (same && draft) revs.set(draft, store.rev);
      return Promise.resolve();
    };
    return sink;
  };
  return store;
}
const marksIn = (draft, user = "ana") => entryOf(draft, user).parts.measurements.records.map((r) => r.id).sort();
const SLOW = { debounceMs: 60000 };
const mr = (id) => ({ id, sop: SOP().mr, series: SER().mr });
const ct = (id) => ({ id, sop: SOP().ct1, series: SER().ct });

test("the page goes: what isn't written yet is handed to the sink in that turn, with what it was made from", async () => {
  const store = draftStore();
  const win = new EventTarget();
  const v = await viewer({ sink: store.sinkFor(), win, ...SLOW });
  v.add(ct("a"));
  await v.SS.flushDraft();
  win.dispatchEvent(new Event("pagehide"));
  assert.equal(store.calls.length, 1, "nothing to hand over");
  v.add(mr("b"));
  assert.equal(v.SS.wouldLose(), false, "it goes with the page");
  win.dispatchEvent(new Event("pagehide"));
  const { uid, draft, base, last } = store.calls[1]; // no turn later
  assert.deepEqual([uid, last, base], [F.STUDY_A1, true, store.calls[0].draft]);
  assert.equal(base, store.calls[0].draft, "the very value");
  assert.deepEqual(marksIn(draft), ["a", "b"]);
  v.close();
  assert.equal(store.calls.length, 2, "once");
  await tick(20);
  assert.equal(store.drafts.length, 1);
  assert.deepEqual(marksIn(store.drafts[0]), ["a", "b"]);
});

for (const moment of ["beforeunload", "pagehide"]) {
  test(`close() in ${moment}: the last draft is handed over before it returns`, async () => {
    const store = draftStore();
    const win = new EventTarget();
    const v = await viewer({ sink: store.sinkFor(), win, ...SLOW });
    v.add(ct("a"));
    let calls = 0;
    win.addEventListener(moment, () => {
      v.close();
      calls = store.calls.length;
    });
    win.dispatchEvent(new Event(moment));
    assert.equal(calls, 1);
    assert.deepEqual([store.calls[0].last, store.calls[0].base], [true, null]);
    assert.deepEqual(marksIn(store.calls[0].draft), ["a"]);
  });
}

test("closed just before the page goes: what its last write hasn't done yet is handed over, and after it nothing listens", async () => {
  const store = draftStore();
  const win = new EventTarget();
  const sink = store.sinkFor();
  const v = await viewer({ sink, win, ...SLOW });
  const { loadDraft } = sink;
  let answer;
  sink.loadDraft = () => new Promise((resolve) => (answer = () => resolve(loadDraft())));
  v.add(ct("a"));
  v.close();
  await tick(5);
  assert.equal(v.SS.wouldLose(), false);
  assert.equal(store.calls.length, 0);
  win.dispatchEvent(new Event("pagehide"));
  assert.deepEqual(store.calls.map((c) => [c.last, marksIn(c.draft)]), [[true, ["a"]]]);
  answer();
  await tick(20);
  assert.equal(store.calls.length, 2, "the page stayed: written as any other");
  assert.deepEqual(marksIn(store.drafts[0]), ["a"]);
  win.dispatchEvent(new Event("pagehide"));
  assert.equal(store.calls.length, 2);
});

test("the page goes before the stored draft was read: the sink is told that the viewer doesn't know it", async () => {
  const store = draftStore([{ v: 2, users: { bo: { parts: { other: 1 }, changedAt: 1 } } }]);
  const win = new EventTarget();
  const sink = store.sinkFor();
  sink.loadDraft = async () => Promise.reject(new Error("no answer"));
  const v = await viewer({ sink, win, ...SLOW });
  v.add(ct("a"));
  win.dispatchEvent(new Event("pagehide"));
  assert.deepEqual([store.calls[0].base, store.calls[0].last], [undefined, true]);
  assert.equal(store.drafts.length, 2);
  v.close();
});

test("a sink that can't take the last draft, or none of its size, isn't given one, and leaving asks until a draft has the change", async () => {
  for (const max of [0, 200]) {
    const store = draftStore();
    const win = new EventTarget();
    const v = await viewer({ sink: store.sinkFor(max), win, ...SLOW });
    assert.equal(v.SS.wouldLose(), false);
    v.add(ct("a"));
    assert.equal(v.SS.wouldLose(), true);
    win.dispatchEvent(new Event("pagehide"));
    assert.equal(store.calls.length, 0);
    await v.SS.flushDraft();
    assert.equal(v.SS.wouldLose(), false);
    v.add(mr("b"));
    v.close();
    assert.equal(v.SS.wouldLose(), true, "closed, and its last write isn't through");
    await tick(20);
    assert.equal(v.SS.wouldLose(), false);
    assert.deepEqual(marksIn(store.drafts[0]), ["a", "b"]);
  }
});

test("another window's newer draft and the last one of this window: both are there, and the next write has them as one", async () => {
  const store = draftStore();
  const win = new EventTarget();
  const one = await viewer({ sink: store.sinkFor(), win, ...SLOW });
  const two = await viewer({ sink: store.sinkFor(), ...SLOW });
  two.add(mr("b"));
  await two.SS.flushDraft();
  one.add(ct("a"));
  win.dispatchEvent(new Event("pagehide"));
  one.close();
  assert.deepEqual(store.drafts.map((d) => marksIn(d)), [["b"], ["a"]]);
  await tick(20);
  two.add({ id: "c", sop: SOP().ct2, series: SER().ct });
  await two.SS.flushDraft();
  assert.equal(store.drafts.length, 1);
  assert.deepEqual(marksIn(store.drafts[0]), ["a", "b", "c"]);
  two.close();
});

test("a draft kept beside the stored one: only its window's own user counts, and what is on its way is there once", async () => {
  const part = (id) => ({ records: [{ id, type: "length", sopUid: SOP().ct1, seriesUid: SER().ct, studyUid: F.STUDY_A1, space: "image", points: [[1, 1], [9, 9]], frameIndex: 0 }] });
  const item = (more) => ({ sop: "1.2.3", study: F.STUDY_A1, series: "1.2", kind: "gsps", part: null, state: "queued", supersedes: [], n: 1, at: Date.now(), ...more });
  const store = draftStore([
    { v: 2, users: { ana: { parts: { measurements: part("a") }, changedAt: 1, outbox: [item({ bytes: "AAAA", path: "x" })] } } },
    { v: 2, own: ["ana"], users: { ana: { parts: { measurements: part("b") }, changedAt: 2, outbox: [item({ state: "failed", error: "full" })] }, bo: { parts: { measurements: part("z") }, changedAt: 1 } } },
  ]);
  const v = await viewer({ sink: store.sinkFor(), ...SLOW });
  assert.deepEqual([v.record("a").id, v.record("b").id], ["a", "b"]);
  await v.SS.flushDraft();
  const { users } = store.drafts[0];
  assert.deepEqual(Object.keys(users), ["ana"], "what another user had saved by then doesn't come back");
  assert.deepEqual(users.ana.outbox.map((i) => [i.sop, i.state, i.bytes]), [["1.2.3", "failed", "AAAA"]]);
  v.close();
});

test("drafted(): once the write is over, also one that waits for another window's lock, and of a study closed meanwhile", async () => {
  const store = draftStore();
  const locks = fakeLocks({});
  const v = await viewer({ sink: store.sinkFor(), locks, ...SLOW });
  assert.equal(await v.SS.drafted(), true);
  let free;
  locks.request(`dv-draft-v2:${F.STUDY_A1}`, { mode: "exclusive" }, () => new Promise((resolve) => (free = resolve)));
  await tick();
  v.add(ct("a"));
  let over = null;
  const first = v.SS.drafted().then((kept) => (over = kept));
  await tick(20);
  assert.deepEqual([over, store.calls.length], [null, 0], "it waits for the lock");
  v.add(mr("b"));
  v.close();
  const second = v.SS.drafted();
  free();
  assert.deepEqual([await first, await second], [true, true]);
  assert.deepEqual(marksIn(store.drafts[0]), ["a", "b"]);
  assert.equal(await v.SS.drafted(), true);

  const none = fakeSink();
  delete none.saveDraft;
  for (const sink of [none, fakeSink({ saveDraft: async () => Promise.reject(new Error("no")) })]) {
    const w = await viewer({ sink, ...SLOW });
    w.add(ct("a"));
    assert.equal(await w.SS.drafted(), false);
    assert.equal(w.SS.wouldLose(), true);
    w.close();
  }
});

test("DV_DRAFT_CHANGED: the draft is read, merged and written again, and after five times it isn't kept", async () => {
  const store = draftStore();
  const sink = store.sinkFor();
  const other = { v: 2, users: { bo: { parts: { other: 1 }, changedAt: 1 } } };
  const { loadDraft } = sink;
  let between = 1;
  sink.loadDraft = async () => {
    const given = await loadDraft();
    if (between-- > 0) Object.assign(store, { drafts: [other], rev: store.rev + 1 });
    return given;
  };
  between = 0;
  const v = await viewer({ sink, ...SLOW });
  between = 1;
  v.add(ct("a"));
  await v.SS.flushDraft();
  assert.equal(store.calls.length, 2);
  assert.deepEqual(Object.keys(store.drafts[0].users).sort(), ["ana", "bo"]);
  between = 99;
  v.add(mr("b"));
  await v.SS.flushDraft();
  assert.equal(store.calls.length, 7);
  assert.equal(v.SS.state().lastError.kind, "draft");
  assert.equal(v.SS.wouldLose(), true);
  v.close();
});

test("drafted(): a last write that failed, of a study closed meanwhile, isn't called kept, and is tried again", async () => {
  for (const max of [60000, 0]) {
    const store = draftStore();
    const win = new EventTarget();
    const sink = store.sinkFor(max);
    const { saveDraft } = sink;
    let fails = true;
    sink.saveDraft = (...args) => (fails ? Promise.reject(new Error("no connection")) : saveDraft(...args));
    const v = await viewer({ sink, win, ...SLOW });
    v.add(ct("a"));
    v.close();
    await tick(20);
    assert.equal(v.SS.wouldLose(), !max, "it can still go with the page, or can't");
    assert.equal(await v.SS.drafted(), false);
    assert.equal(await v.SS.drafted(), false, "for as long as it is");
    fails = false;
    assert.equal(await v.SS.drafted(), true);
    assert.deepEqual(marksIn(store.drafts[0]), ["a"]);
    assert.equal(v.SS.wouldLose(), false);
    win.dispatchEvent(new Event("pagehide"));
    assert.equal(store.calls.length, 1, "nothing is left to hand over");
  }
});

test("drafted(): what couldn't be written is tried again, though nothing waits for its pause", async () => {
  const store = draftStore();
  const sink = store.sinkFor();
  const { saveDraft } = sink;
  let fails = true;
  sink.saveDraft = (...args) => (fails ? Promise.reject(new Error("no connection")) : saveDraft(...args));
  const v = await viewer({ sink, ...SLOW });
  v.add(ct("a"));
  await v.SS.flushDraft();
  fails = false;
  assert.equal(store.calls.length, 0);
  assert.equal(await v.SS.drafted(), true);
  assert.deepEqual(marksIn(store.drafts[0]), ["a"]);
  v.close();
});

test("a deletion that no draft has yet counts as work that leaving loses", async () => {
  const store = draftStore();
  const v = await viewer({ sink: store.sinkFor(0), ...SLOW });
  v.add(ct("a"));
  await v.SS.flushDraft();
  assert.equal(v.SS.wouldLose(), false);
  v.store.remove("a");
  assert.equal(v.SS.wouldLose(), true, "the mark would come back");
  assert.equal(await v.SS.drafted(), true);
  assert.equal(v.SS.wouldLose(), false);
  v.close();
});

test("a store that gives a draft that can't be written as JSON: drafts are kept all the same", async () => {
  const win = new EventTarget();
  const sink = fakeSink();
  const handed = [];
  const { saveDraft } = sink;
  sink.saveDraft = async (uid, draft, hint) => (hint && hint.last ? void handed.push([draft, hint]) : saveDraft(uid, draft));
  sink.lastDraftMaxBytes = 60000;
  sink.draft = { v: 2, rev: 1n, users: { bo: { parts: { other: 1 }, changedAt: 1 } } };
  const v = await viewer({ sink, win, ...SLOW });
  v.add(ct("a"));
  assert.equal(v.SS.wouldLose(), false);
  win.dispatchEvent(new Event("pagehide"));
  assert.equal(handed[0][1].base, undefined, "what is stored isn't known");
  assert.equal(await v.SS.drafted(), true);
  assert.deepEqual(Object.keys(sink.draft.users).sort(), ["ana", "bo"]);
  assert.equal(v.SS.state().lastError, null);
  v.close();
});

test("a newer viewer's draft is stored: no last draft is handed over, and leaving asks", async () => {
  for (const unread of [false, true]) {
    const store = draftStore([{ v: 4, users: {} }]);
    const win = new EventTarget();
    const v = await viewer({ sink: store.sinkFor(), win, ...SLOW });
    v.add(ct("a"));
    if (unread) await v.SS.flushDraft();
    assert.equal(v.SS.wouldLose(), true);
    win.dispatchEvent(new Event("pagehide"));
    v.close();
    await tick(20);
    win.dispatchEvent(new Event("pagehide"));
    assert.deepEqual([store.calls.length, store.drafts], [0, [{ v: 4, users: {} }]]);
    assert.equal(await v.SS.drafted(), false);
  }
});

test("the reader stays: from the next turn after beforeunload, and from pageshow on, a write is one like any other", async () => {
  for (const [goes, stays] of [["beforeunload", null], ["pagehide", "pageshow"]]) {
    const store = draftStore();
    const win = new EventTarget();
    const v = await viewer({ sink: store.sinkFor(), win, ...SLOW });
    win.dispatchEvent(new Event(goes));
    if (stays) win.dispatchEvent(new Event(stays));
    else await tick(1);
    v.add(ct("a"));
    v.close();
    await tick(20);
    assert.deepEqual(store.calls.map((c) => c.last), [undefined], goes);
    assert.deepEqual(marksIn(store.drafts[0]), ["a"]);
  }
});

// A sink that queues, over a store of drafts.
function queueOver(store) {
  const { loadDraft, saveDraft, lastDraftMaxBytes } = store.sinkFor();
  return Object.assign(queueSink(), { loadDraft, saveDraft, lastDraftMaxBytes });
}

test("DV_DRAFT_CHANGED: what another window was told of an object is heard, though the first write was refused", async () => {
  const store = draftStore();
  const sink = queueOver(store);
  const v = await viewer({ sink, ...SLOW });
  v.add(ct("a"));
  await v.SS.save();
  await v.SS.flushDraft();
  const there = JSON.parse(JSON.stringify(store.drafts[0]));
  Object.assign(there.users.ana.outbox[0], { state: "failed", error: "the server refused it", at: Date.now() + 1 });
  Object.assign(store, { drafts: [there], rev: store.rev + 1 });
  const { saveDraft } = sink;
  let refuse = 1;
  sink.saveDraft = (uid, draft, hint) => {
    if (refuse-- > 0) store.rev += 1; // another write, between the read and this one
    return saveDraft(uid, draft, hint);
  };
  v.add(mr("b"));
  await v.SS.flushDraft();
  assert.equal(refuse, -1, "written again");
  assert.ok(v.status.some((text) => /^Not saved: .*the server refused it/.test(text)), v.status.join(" | "));
  v.close();
});

test("a status after the close, over a draft with another one beside it, and refused once: both as one, with the status", async () => {
  const store = draftStore();
  const sink = queueOver(store);
  const v = await viewer({ sink, ...SLOW });
  v.add(ct("a"));
  await v.SS.save();
  await v.SS.flushDraft();
  const [sop] = v.sink.calls.at(-1).objects.map((o) => o.sopInstanceUid);
  v.close();
  await tick(20);
  const beside = { v: 2, own: ["bo"], users: { bo: { parts: { other: 1 }, changedAt: 1 } } };
  Object.assign(store, { drafts: [store.drafts[0], beside], rev: store.rev + 1 });
  const { saveDraft } = sink;
  let calls = 0;
  sink.saveDraft = (uid, draft, hint) => {
    calls += 1;
    if (calls === 1) store.rev += 1;
    return saveDraft(uid, draft, hint);
  };
  sink.tell(sop, "failed", "the disk is full");
  await tick(20);
  assert.equal(calls, 2);
  assert.equal(store.drafts.length, 1);
  assert.deepEqual(Object.keys(store.drafts[0].users).sort(), ["ana", "bo"]);
  assert.deepEqual(store.drafts[0].users.ana.outbox.map((i) => [i.sop, i.state, i.error]), [[sop, "failed", "the disk is full"]]);
});

test("the follow-up save covers every waiting request's parts", async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const identityApi = { ensure: async () => { await gate; return { name: "Ana", key: "ana" }; } };
  const v = await viewer({ identityApi });
  const built = [];
  for (const name of ["p1", "p2", "p3"]) {
    let done = false;
    v.SS.register({
      name,
      dirty: () => ({ savable: done ? 0 : 1 }),
      build: () => {
        built.push(name);
        done = true;
        return { objects: [], skipped: [] };
      },
      draft: () => null,
      restore: () => {},
    });
  }
  const runs = [v.SS.save({ only: ["p1"] }), v.SS.save({ only: ["p2"] }), v.SS.save({ only: ["p3"] })];
  await tick(10);
  release();
  await Promise.all(runs);
  assert.deepEqual(built, ["p1", "p2", "p3"]);
  v.close();
});

// ---- task 6b: carried items ------------------------------------------------------------------------------------------

test("changing the name releases the previous user's records to read-only, and claims the new user's", async () => {
  const ser = SER();
  const sop = SOP();
  const bob = await bobSaved();
  let name = "Bob";
  const identity = { current: () => ({ name }), set: (n) => (name = n) };
  let next = "Ana";
  const identityApi = {
    ensure: async (idn) => {
      if (idn.current() == null) idn.set(next);
      const who = identity.current();
      return { name: who.name, key: who.name.toLowerCase() };
    },
  };
  const v = await viewer({ identity, identityApi });
  await v.source.addObjects(bob);
  await v.studyStore.reloadStudyMetadata();
  await tick(20);
  assert.ok(!v.record("x").readOnly, "Bob's own");
  v.add({ id: "b2", sop: sop.ct2, series: ser.ct });
  await v.SS.save();
  assert.equal(v.SS.state().dirty.measurements, 0);
  const calls = v.sink.calls.length;
  // Bob -> Ana from the menu.
  const who = await v.SS.changeName();
  assert.equal(who.name, "Ana");
  assert.equal(v.record("x").readOnly, true, "Bob's stored record is read-only for Ana");
  assert.equal(v.record("x").owner, "bob");
  assert.equal(v.record("b2").readOnly, true, "so is the one Bob saved in this session");
  assert.equal(v.SS.state().dirty.measurements, 0);
  v.add({ id: "a1", sop: sop.mr, series: ser.mr });
  await v.SS.save();
  const objs = v.sink.calls.slice(calls).flatMap((c) => c.objects);
  assert.deepEqual(objs.map((o) => markerOfObj(o).set), [`gsps:${ser.mr}`]);
  assert.deepEqual(objs.flatMap((o) => recordsOfObj(o).measurements.map((m) => m.id)), ["a1"]);
  // Back to Bob: his are his again.
  next = "Bob";
  await v.SS.changeName();
  assert.ok(!v.record("x").readOnly);
  assert.equal(v.record("a1").readOnly, true);
  v.close();
});

test("close() during the reload after a save does not clear the closed study's draft", async () => {
  const v = await viewer();
  v.add({ id: "a", sop: SOP().ct1, series: SER().ct });
  await v.SS.flushDraft();
  assert.ok(v.sink.draft, "a draft exists");
  let open;
  const gate = new Promise((r) => (open = r));
  v.studyStore.reloadStudyMetadata = async () => {
    await gate;
  };
  const run = v.SS.save();
  await tick(30);
  const before = v.sink.drafts.length;
  v.SS.close();
  open();
  await run;
  await tick(20);
  assert.equal(v.sink.drafts.length, before, "no draft write after close");
  assert.ok(v.sink.draft, "the draft is still there");
  v.source.close();
});

test("a hydrate that finishes after the user became known claims that user's records", async () => {
  const bob = await bobSaved();
  const identityApi = { ensure: async () => ({ name: "Bob", key: "bob" }) };
  const identity = { current: () => null, set: () => {} };
  const v = await viewer({ identity, identityApi });
  await v.source.addObjects(bob);
  const md = await v.read();
  let open;
  v.entry.metadata = md;
  v.entry.loadPromise = new Promise((r) => (open = () => r({ metadata: md })));
  v.doc.dispatchEvent(new CustomEvent("dv:study-metadata-changed", { detail: { studyInstanceUID: F.STUDY_A1 } }));
  await tick(20);
  await v.SS.changeName(); // Bob becomes known while the hydrate waits
  open();
  await tick(30);
  assert.ok(v.record("x"), "hydrated");
  assert.ok(!v.record("x").readOnly, "claimed after the hydrate");
  assert.equal(v.SS.state().dirty.measurements, 0);
  v.close();
});

test("a record saved this session, then edited, is still its saver's after a name change", async () => {
  const ser = SER();
  const sop = SOP();
  const identity = { n: "Bob", current() { return { name: this.n }; }, set(n) { this.n = n; } };
  const identityApi = {
    ensure: async (idn) => {
      if (idn.current() == null) idn.set("Ana"); // the menu's Change
      const who = identity.current();
      return { name: who.name, key: who.name.toLowerCase() };
    },
  };
  const v = await viewer({ identity, identityApi });
  v.add({ id: "e", sop: sop.ct1, series: ser.ct });
  await v.SS.save();
  v.store.update("e", { points: [[2, 2], [8, 8]] }); // an edit clears gsps
  assert.equal(v.record("e").gsps, null);
  await v.SS.changeName();
  assert.equal(v.record("e").readOnly, true);
  assert.equal(v.record("e").owner, "bob");
  assert.equal(v.SS.state().dirty.measurements, 0, "not in Ana's plan");
  const calls = v.sink.calls.length;
  await v.SS.save();
  assert.equal(v.sink.calls.length, calls, "nothing saved as Ana");
  v.close();
});

test("a name change confirmed while an API-started save runs waits for that save before releasing records", async () => {
  const ser = SER();
  const sop = SOP();
  const identity = { n: "Bob", current() { return { name: this.n }; }, set(n) { this.n = n; } };
  let confirm;
  const asked = new Promise((r) => (confirm = r));
  const identityApi = {
    ensure: async (idn) => {
      if (idn.current() == null) {
        await asked; // the rename modal stays open until the test confirms it
        idn.set("Ana");
      }
      const who = identity.current();
      return { name: who.name, key: who.name.toLowerCase() };
    },
  };
  const v = await viewer({ identity, identityApi });
  v.add({ id: "e", sop: sop.ct1, series: ser.ct });
  await v.SS.save(); // Bob is known and owns "e"
  v.add({ id: "f", sop: sop.ct2, series: ser.ct });
  const renaming = v.SS.changeName(); // the modal opens before the save
  await tick(10);
  let open;
  v.sink.gate = new Promise((r) => (open = r));
  const saving = v.SS.save(); // started by the host API, not the button
  await tick(20);
  assert.equal(v.SS.state().saving, true);
  confirm(); // Ana is confirmed while Bob's save is still in the sink
  await tick(20);
  assert.ok(!v.record("e").readOnly, "Bob's records are not released mid-save");
  assert.ok(!v.record("f").readOnly);
  open();
  await saving;
  const who = await renaming;
  assert.equal(who.name, "Ana");
  const objs = v.sink.calls.at(-1).objects;
  assert.deepEqual(objs.map((o) => markerOfObj(o).user), ["bob"], "the running save stays Bob's");
  assert.deepEqual(recordsOfObj(objs[0]).measurements.map((m) => m.id).sort(), ["e", "f"]);
  assert.equal(v.record("f").readOnly, true, "released to Ana after the save");
  assert.equal(v.record("f").owner, "bob");
  assert.equal(v.SS.state().dirty.measurements, 0);
  const calls = v.sink.calls.length;
  await v.SS.save();
  assert.equal(v.sink.calls.length, calls, "nothing re-saved as Ana");
  v.close();
});

// ---- the keyImages part ---------------------------------------------------------------------------------------------

const kiSops = (list) => list.map((r) => r.sop);

// A KOS as another tab / user would have stored it: encoded, in `v`'s source, metadata reloaded.
async function storeKos(v, { user, refs, at, supersedes = [], title }) {
  const md = await v.read();
  const first = md.series[0].instances[0];
  const kos = DVObjects.buildKos({
    facts: DVObjects.studyFacts({ StudyInstanceUID: F.STUDY_A1, ...md.series[0], ...first }), metadata: md, title, references: refs,
    by: user, user: user.toLowerCase(), supersedes, now: new Date(at),
  });
  await v.source.addObjects([DVObjects.encodeObject(kos)]);
  await v.studyStore.reloadStudyMetadata();
  await tick(20);
  return kos.sopInstanceUid;
}

const kosObjects = (v) => v.sink.calls.flatMap((c) => c.objects).filter((o) => o.kind === "kos");

test("keyImages part: dirty against the stored KOS, and against what this session stored before the metadata shows it", async () => {
  const ser = SER();
  const sop = SOP();
  const KI = fakeKeyImages();
  const v = await viewer({ keyImages: KI });
  assert.equal(v.SS.state().dirty.keyImages, false);
  KI.setItems([kiRef(sop.ct1, ser.ct)]);
  assert.equal(v.SS.state().dirty.keyImages, true);
  v.source.addObjects = async () => ({ added: [], failed: [{ error: "x" }] }); // the study never shows what is stored
  await v.SS.save();
  assert.equal(kosObjects(v).length, 1);
  assert.equal(v.SS.state().dirty.keyImages, false, "this session's store is the baseline");
  assert.deepEqual(Object.values(KI.stored()), [kosObjects(v)[0].sopInstanceUid]);
  KI.setItems([kiRef(sop.ct1, ser.ct), kiRef(sop.mr, ser.mr, 2)]);
  assert.equal(v.SS.state().dirty.keyImages, true);
  KI.setItems([kiRef(sop.ct1, ser.ct)]);
  assert.equal(v.SS.state().dirty.keyImages, false);
  KI.setTitle({ value: "113004" });
  assert.equal(v.SS.state().dirty.keyImages, true, "a title change");
  v.close();
});

test("keyImages part: a reference the study doesn't have is reported, never written", async () => {
  const ser = SER();
  const sop = SOP();
  const KI = fakeKeyImages();
  const v = await viewer({ keyImages: KI });
  KI.setItems([{ ...kiRef("9.9.9", ser.ct) }]);
  assert.equal(v.SS.state().unsavable, 1);
  assert.equal(v.SS.state().dirty.keyImages, true);
  const res = await v.SS.save();
  assert.equal(kosObjects(v).length, 0);
  assert.deepEqual(res.skipped.map((x) => x.reason), ["not_in_study"]);
  KI.setItems([kiRef("9.9.9", ser.ct), kiRef(sop.ct1, ser.ct)]);
  await v.SS.save();
  assert.equal(kosObjects(v).length, 1);
  v.close();
});

test("keyImages part: an empty set over an earlier own KOS saves a tombstone that supersedes it, and nothing comes back", async () => {
  const ser = SER();
  const sop = SOP();
  const KI = fakeKeyImages();
  const v = await viewer({ keyImages: KI });
  KI.setItems([kiRef(sop.ct1, ser.ct)]);
  await v.SS.save();
  const first = kosObjects(v)[0].sopInstanceUid;
  KI.setItems([]);
  assert.equal(v.SS.state().dirty.keyImages, true);
  await v.SS.save();
  const tomb = kosObjects(v)[1];
  const marker = markerOfObj(tomb);
  assert.equal(marker.empty, true);
  assert.deepEqual(marker.supersedes, [first]);
  assert.equal(v.SS.state().dirty.keyImages, false);
  assert.equal(RealKeyImages.fromMetadata(v.entry.metadata, "ana"), null);
  // Empty with nothing earlier: nothing to save.
  await v.SS.save();
  assert.equal(kosObjects(v).length, 2);
  v.close();
});

test("keyImages part: supersedes lists only the user's own KOS, and another user's is never restored or tombstoned", async () => {
  const ser = SER();
  const sop = SOP();
  const KI = fakeKeyImages();
  const v = await viewer({ keyImages: KI });
  const bobs = await storeKos(v, { user: "Bob", refs: [{ sop: sop.mr }], at: "2026-12-12T09:00:00Z" });
  assert.deepEqual(KI.items(), [], "Bob's is not Ana's");
  KI.setItems([kiRef(sop.ct1, ser.ct)]);
  await v.SS.save();
  assert.deepEqual(markerOfObj(kosObjects(v)[0]).supersedes, []);
  KI.setItems([]);
  await v.SS.save();
  assert.deepEqual(markerOfObj(kosObjects(v)[1]).supersedes, [kosObjects(v)[0].sopInstanceUid]);
  const md = v.entry.metadata;
  assert.equal(RealKeyImages.fromMetadata(md, "bob").kosSop, bobs, "Bob's KOS stands");
  v.close();
});

test("keyImages part: a name given late brings in the user's stored key images", async () => {
  const ser = SER();
  const sop = SOP();
  let name = null;
  const identity = { current: () => (name ? { name } : null), set: (n) => (name = n) };
  let next = "Ana";
  const identityApi = {
    ensure: async (idn) => {
      if (idn.current() == null) idn.set(next);
      const who = identity.current();
      return { name: who.name, key: who.name.toLowerCase() };
    },
  };
  const KI = fakeKeyImages();
  const v = await viewer({ identity, identityApi, keyImages: KI });
  const anas = await storeKos(v, { user: "Ana", refs: [{ sop: sop.ct1 }], at: "2026-12-12T09:00:00Z" });
  await storeKos(v, { user: "Bob", refs: [{ sop: sop.mr }], at: "2026-12-12T09:00:00Z" });
  assert.deepEqual(KI.items(), [], "nobody is known yet");
  KI.setItems([kiRef(sop.ct2, ser.ct)]);
  await v.SS.save(); // asks for the name: Ana
  const obj = kosObjects(v)[0];
  assert.deepEqual(markerOfObj(obj).supersedes, [anas]);
  assert.deepEqual(kiSops(KI.items()), [sop.ct1, sop.ct2], "her stored one joined, never replaced by the list");
  assert.equal(v.SS.state().dirty.keyImages, false);
  v.close();
});

test("keyImages part: changeName swaps in the new user's stored list; unsaved key images stay in the previous user's draft", async () => {
  const ser = SER();
  const sop = SOP();
  let name = "Ana";
  const identity = { current: () => ({ name }), set: (n) => (name = n) };
  let next = "Bob";
  const identityApi = {
    ensure: async (idn, o) => {
      if (idn.current() == null) idn.set(next);
      const who = identity.current();
      return { name: who.name, key: who.name.toLowerCase() };
    },
  };
  const KI = fakeKeyImages();
  const v = await viewer({ identity, identityApi, keyImages: KI });
  await storeKos(v, { user: "Ana", refs: [{ sop: sop.ct1 }], at: "2026-12-12T09:00:00Z" });
  const bobs = await storeKos(v, { user: "Bob", refs: [{ sop: sop.mr }], at: "2026-12-12T09:00:00Z" });
  assert.deepEqual(kiSops(KI.items()), [sop.ct1]);
  await v.SS.changeName();
  assert.equal(name, "Bob");
  assert.deepEqual(kiSops(KI.items()), [sop.mr], "Bob's stored key images");
  assert.equal(v.SS.state().dirty.keyImages, false);
  // Bob adds one, then becomes Ana: his unsaved list goes to his own draft entry, Ana gets her stored one.
  KI.setItems([...KI.items(), kiRef(sop.ct2, ser.ct)]);
  next = "Ana";
  name = "Bob";
  await v.SS.changeName();
  assert.equal(name, "Ana");
  assert.deepEqual(kiSops(KI.items()), [sop.ct1], "Ana's own stored key images only");
  assert.equal(v.SS.state().dirty.keyImages, false);
  await v.SS.flushDraft();
  assert.deepEqual(kiSops(entryOf(v.sink.draft, "bob").parts.keyImages.items), [sop.mr, sop.ct2]);
  assert.equal(entryOf(v.sink.draft, "ana"), null);
  // Back to Bob: his unsaved list comes back from his entry; saving it supersedes his KOS only.
  next = "Bob";
  name = "Ana";
  await v.SS.changeName();
  assert.deepEqual(kiSops(KI.items()).sort(), [sop.mr, sop.ct2].sort());
  await v.SS.save();
  const obj = kosObjects(v)[0];
  assert.equal(markerOfObj(obj).user, "bob");
  assert.deepEqual(markerOfObj(obj).supersedes, [bobs], "Bob's own KOS, nothing of Ana's");
  v.close();
});

test("keyImages part: a draft made before another tab saved a newer KOS merges it, deletes only its own", async () => {
  const ser = SER();
  const sop = SOP();
  // Tab A's session: one stored key image, then cleared (a tombstone pending): the draft says so, against that KOS.
  const KI1 = fakeKeyImages();
  const v1 = await viewer({ keyImages: KI1 });
  KI1.setItems([kiRef(sop.ct1, ser.ct)]);
  await v1.SS.save();
  const kos1 = kosObjects(v1)[0];
  KI1.setItems([]);
  await v1.SS.flushDraft();
  const draft = v1.sink.draft;
  assert.equal(entryOf(draft).parts.keyImages.base, kos1.sopInstanceUid);
  v1.close();

  // Tab B meanwhile saved a newer KOS (the same key image and an MR frame): the study opens with both.
  const probe = await viewer({ keyImages: fakeKeyImages(), preload: [DVObjects.encodeObject(kos1)] });
  const kos2 = DVObjects.buildKos({
    facts: DVObjects.studyFacts({
      StudyInstanceUID: F.STUDY_A1,
      ...probe.entry.metadata.series[0],
      ...probe.entry.metadata.series[0].instances[0],
    }),
    metadata: probe.entry.metadata,
    references: [{ sop: sop.ct1 }, { sop: sop.mr, frame: 2 }],
    by: "Ana",
    user: "ana",
    supersedes: [kos1.sopInstanceUid],
    now: new Date(Date.now() + 60000),
  });
  probe.close();
  const KI2 = fakeKeyImages();
  const v2 = await viewer({
    keyImages: KI2,
    sink: fakeSink({ draft }),
    preload: [DVObjects.encodeObject(kos1), DVObjects.encodeObject(kos2)],
  });
  await tick(20);
  assert.deepEqual(
    KI2.items().map((r) => [r.sop, r.frame]),
    [[sop.mr, 2]],
    "tab B's new key image is in the list; the deleted one isn't",
  );
  assert.equal(v2.SS.state().dirty.keyImages, true, "the deletion isn't saved yet");
  await v2.SS.save();
  const [made] = kosObjects(v2);
  assert.deepEqual(
    [markerOfObj(made).supersedes, !!markerOfObj(made).empty],
    [[kos2.sopInstanceUid], false],
    "a list of what is left, no tombstone",
  );
  v2.close();
});

test("keyImages part: a stored title outside the Key images menu is no change", async () => {
  const sop = SOP();
  const KI = fakeKeyImages();
  const v = await viewer({ keyImages: KI });
  await storeKos(v, { user: "Ana", refs: [{ sop: sop.ct1 }], at: "2026-12-12T09:00:00Z", title: { value: "113099", scheme: "DCM", meaning: "Other" } });
  assert.deepEqual(kiSops(KI.items()), [sop.ct1]);
  assert.equal(v.SS.state().dirty.keyImages, false);
  v.close();
});

test("the Downloaded note goes when the downloaded files turn up in the study", async () => {
  const ser = SER();
  const sop = SOP();
  const v1 = await viewer({ sink: fakeSink({ kind: "download" }) });
  v1.add({ id: "a", sop: sop.ct1, series: ser.ct });
  await v1.SS.save();
  const draft = v1.sink.draft;
  const files = v1.sink.calls[0].objects;
  v1.close();

  const els = {};
  const element = () => Object.assign(new EventTarget(), { hidden: false, textContent: "", classList: { toggle() {} }, setAttribute() {}, addEventListener() {}, removeEventListener() {}, contains: () => false });
  for (const id of ["dv-save-group", "dv-btn-save", "dv-save-badge", "dv-save-name", "dv-save-download", "dv-save-note"]) els[id] = element();
  const doc = Object.assign(new EventTarget(), { getElementById: (id) => els[id] || null });
  const v = await viewer({ sink: fakeSink({ draft: JSON.parse(JSON.stringify(draft)) }), doc });
  await tick(20);
  assert.equal(els["dv-save-note"].hidden, false);
  await v.source.addObjects(files);
  await v.studyStore.reloadStudyMetadata();
  await tick(30);
  assert.equal(v.SS.state().downloaded, false);
  assert.equal(els["dv-save-note"].hidden, true);
  v.close();
});

test("while a save runs the Save menu's items are aria-disabled, Download instead included", async () => {
  const els = {};
  const element = () => {
    const attrs = {};
    return Object.assign(new EventTarget(), {
      hidden: false, textContent: "", attrs, classList: { toggle() {} }, setAttribute: (k, val) => (attrs[k] = String(val)),
      contains: () => false,
    });
  };
  for (const id of ["dv-save-group", "dv-btn-save", "dv-save-badge", "dv-save-name", "dv-save-download", "dv-save-note"]) els[id] = element();
  const doc = Object.assign(new EventTarget(), { getElementById: (id) => els[id] || null });
  const v = await viewer({ doc });
  await tick(20);
  v.add({ id: "a", sop: SOP().ct1, series: SER().ct });
  let open;
  v.sink.gate = new Promise((r) => (open = r));
  const run = v.SS.save();
  await tick(20);
  assert.equal(els["dv-btn-save"].attrs["aria-disabled"], "true");
  assert.equal(els["dv-save-download"].attrs["aria-disabled"], "true");
  open();
  await run;
  await tick(20);
  assert.equal(els["dv-save-download"].attrs["aria-disabled"], "false");
  v.close();
});

// ---- the report part (reportPart over a fake Report tab) -------------------------------------------------------------

const srObjects = (v) => v.sink.calls.flatMap((c) => c.objects).filter((o) => o.kind === "sr");

test("report part: Save report stores one SR (not the dirty measurement); the next one supersedes it and names it", async () => {
  const v = await viewer();
  const view = fakeReportView(v);
  v.SS.register(v.SS.reportPart(view));
  v.add({ id: "a", sop: SOP().ct1, series: SER().ct });
  assert.equal(v.SS.state().dirty.report, false, "an own measurement alone does not make a report");
  view.findings = "Two nodules.";
  assert.equal(v.SS.state().dirty.report, true);
  const res = await v.SS.save({ only: ["report"] });
  assert.equal(res.stored.length, 1);
  assert.equal(v.sink.calls.flatMap((c) => c.objects).filter((o) => o.kind === "gsps").length, 0, "no GSPS written");
  assert.equal(v.SS.state().dirty.measurements, 1);
  assert.equal(v.SS.state().dirty.report, false);
  const [first] = srObjects(v);
  assert.deepEqual(recordsOfObj(first).measurementIds, ["a"]);
  assert.equal(recordsOfObj(first).by, "Ana");
  assert.equal(v.SS.part("report").stored().by, "Ana");
  view.impression = "Stable.";
  assert.equal(v.SS.state().dirty.report, true);
  await v.SS.save({ only: ["report"] });
  const second = srObjects(v)[1];
  assert.deepEqual(markerOfObj(second).supersedes, [first.sopInstanceUid]);
  assert.equal(markerOfObj(second).set, "sr");
  assert.equal(second.dataset["0040A360"].Value[0]["00081115"].Value[0]["00081199"].Value[0]["00081155"].Value[0], first.sopInstanceUid);
  assert.equal(v.SS.state().dirty.report, false);
  view.ids = [];
  assert.equal(v.SS.state().dirty.report, true, "unticking a measurement is a change");
  v.close();
});

test("report part: Also save a PDF stores the SR and its PDF in one store; the next save supersedes both", async () => {
  const sink = fakeSink();
  sink.capabilities.add("sr");
  sink.capabilities.add("pdf");
  const v = await viewer({ sink });
  const view = fakeReportView(v);
  view.pdf = false;
  view.wantsPdf = () => view.pdf;
  v.SS.register(v.SS.reportPart(view));
  v.add({ id: "a", sop: SOP().ct1, series: SER().ct });
  view.findings = "Two nodules.";
  view.pdf = true;
  await v.SS.save({ only: ["report"] });
  assert.equal(sink.calls.length, 1, "one store");
  const objs = sink.calls[0].objects;
  assert.deepEqual(objs.map((o) => o.kind), ["sr", "pdf"]);
  const [sr1, pdf1] = objs;
  const pdfBytes = (o) => Array.from(o.bytes);
  assert.equal(markerOfObj(pdf1).set, "pdf");
  assert.deepEqual(markerOfObj(pdf1).supersedes, []);
  assert.equal(recordsOfObj(pdf1).sr, sr1.sopInstanceUid);
  assert.equal(pdf1.dataset["00420013"].Value[0]["00081155"].Value[0], sr1.sopInstanceUid, "SourceInstanceSequence: the SR");
  assert.ok(pdfBytes(pdf1).length > 500);
  assert.equal(v.SS.state().dirty.report, false);

  view.impression = "Stable.";
  await v.SS.save({ only: ["report"] });
  const [sr2, pdf2] = sink.calls[1].objects;
  assert.deepEqual(markerOfObj(sr2).supersedes, [sr1.sopInstanceUid]);
  assert.deepEqual(markerOfObj(pdf2).supersedes, [pdf1.sopInstanceUid], "the previous PDF is superseded like the SR");
  assert.deepEqual(sink.calls[1].opts.supersedes.sort(), [sr1.sopInstanceUid, pdf1.sopInstanceUid].sort());

  // Unticked: the next save is the SR alone. Ticked again with nothing changed: the report is dirty for its PDF, and the
  // save makes only the PDF of the stored report.
  view.pdf = false;
  view.findings = "Three nodules.";
  await v.SS.save({ only: ["report"] });
  assert.deepEqual(sink.calls[2].objects.map((o) => o.kind), ["sr"]);
  const sr3 = sink.calls[2].objects[0];
  assert.deepEqual(markerOfObj(sr3).supersedes.sort(), [sr2.sopInstanceUid, pdf2.sopInstanceUid].sort(), "a report without a PDF hides the old PDF");
  assert.ok(sink.calls[2].opts.supersedes.includes(pdf2.sopInstanceUid));
  assert.equal(v.SS.state().dirty.report, false);
  view.pdf = true;
  assert.equal(v.SS.state().dirty.report, true, "ticked: the newest report has no PDF yet");
  await v.SS.save({ only: ["report"] });
  assert.deepEqual(sink.calls[3].objects.map((o) => o.kind), ["pdf"]);
  const pdf4 = sink.calls[3].objects[0];
  assert.equal(recordsOfObj(pdf4).sr, sr3.sopInstanceUid);
  // pdf2 is already hidden by sr3's marker, so the PDF of the stored report supersedes nothing (exactly: an every() here
  // would pass on any list of pdf2s, and on an empty one).
  assert.deepEqual(markerOfObj(pdf4).supersedes, [], "nothing: the old PDF was hidden by the report saved without one");
  assert.deepEqual(sink.calls[3].opts.supersedes, []);
  assert.equal(v.SS.state().dirty.report, false);
  v.close();

  // A sink without "pdf": no PDF even when ticked.
  const plain = fakeSink();
  plain.capabilities.add("sr");
  const w = await viewer({ sink: plain });
  const view2 = fakeReportView(w);
  view2.wantsPdf = () => true;
  w.SS.register(w.SS.reportPart(view2));
  view2.findings = "x";
  await w.SS.save({ only: ["report"] });
  assert.deepEqual(plain.calls[0].objects.map((o) => o.kind), ["sr"]);
  w.close();
});

test("report part: the PDF box is kept in the draft and restored", async () => {
  const sink = fakeSink();
  sink.capabilities.add("sr");
  sink.capabilities.add("pdf");
  const v = await viewer({ sink });
  const view = fakeReportView(v);
  view.pdf = true;
  view.wantsPdf = () => view.pdf;
  view.setPdf = (on) => { view.pdf = on; };
  v.SS.register(v.SS.reportPart(view));
  assert.equal(v.SS.part("report").draft().pdf, true);
  view.pdf = false;
  assert.equal(v.SS.part("report").draft().pdf, false);
  v.close();

  const d = { v: 1, parts: { report: { findings: "Draft", impression: "", measurementIds: [], chosen: true, base: null, pdf: true } } };
  const w = await viewer({ sink: Object.assign(fakeSink({ draft: d }), {}) });
  w.sink.capabilities.add("sr");
  w.sink.capabilities.add("pdf");
  const view2 = fakeReportView(w);
  view2.pdf = false;
  view2.wantsPdf = () => view2.pdf;
  view2.setPdf = (on) => { view2.pdf = on; };
  w.SS.register(w.SS.reportPart(view2));
  assert.equal(view2.pdf, true, "restored ticked");
  assert.equal(view2.findings, "Draft");
  await w.SS.save({ only: ["report"] });
  assert.deepEqual(w.sink.calls[0].objects.map((o) => o.kind), ["sr", "pdf"]);
  w.close();
});

test("report part: an SR that fails to store while its PDF is stored: the report stays dirty and the next save supersedes that PDF", async () => {
  let failSr = true;
  const sink = fakeSink({ fail: (o) => (failSr && o.kind === "sr" ? "quota" : null) });
  sink.capabilities.add("sr");
  sink.capabilities.add("pdf");
  const v = await viewer({ sink });
  const view = fakeReportView(v);
  view.pdf = true;
  view.wantsPdf = () => view.pdf;
  v.SS.register(v.SS.reportPart(view));
  view.findings = "Two nodules.";
  const res = await v.SS.save({ only: ["report"] });
  const [, orphan] = sink.calls[0].objects;
  assert.deepEqual(res.stored, [orphan.sopInstanceUid]);
  assert.equal(v.SS.state().dirty.report, true, "the SR is not stored: still dirty");
  failSr = false;
  view.pdf = false; // even without a new PDF, the orphan is hidden
  await v.SS.save({ only: ["report"] });
  const [sr] = sink.calls.at(-1).objects;
  assert.ok(markerOfObj(sr).supersedes.includes(orphan.sopInstanceUid));
  assert.equal(v.SS.state().dirty.report, false);
  v.close();
});

test("report part: a reopened study fills the fields from the stored report; a draft wins over it", async () => {
  const v = await viewer();
  const view = fakeReportView(v);
  v.SS.register(v.SS.reportPart(view));
  view.findings = "Müller";
  view.ids = [];
  await v.SS.save({ only: ["report"] });
  const objects = srObjects(v);
  v.close();

  const w = await viewer({ preload: objects });
  const view2 = fakeReportView(w);
  w.SS.register(w.SS.reportPart(view2));
  await w.studyStore.reloadStudyMetadata(); // the part registered after the first hydrate: the next one fills it
  await tick(10);
  assert.equal(view2.findings, "Müller");
  assert.deepEqual(view2.ids, []);
  assert.equal(w.SS.state().dirty.report, false);
  assert.ok(w.SS.part("report").stored().savedAt);
  w.close();

  const sink = fakeSink({ draft: { v: 1, parts: { report: { findings: "Draft text", impression: "", measurementIds: [], chosen: true, base: null } } } });
  const x = await viewer({ preload: objects, sink });
  const view3 = fakeReportView(x);
  x.SS.register(x.SS.reportPart(view3)); // a part registered late still gets its draft
  await x.studyStore.reloadStudyMetadata();
  await tick(10);
  assert.equal(view3.findings, "Draft text", "the stored report does not replace the draft");
  assert.equal(x.SS.state().dirty.report, true);
  x.close();
});

// ---- final review fixes --------------------------------------------------------------------------------------------

test("a stored object the source files under another study or patient is named on the status line", async () => {
  const v = await viewer();
  const add = v.source.addObjects;
  v.source.addObjects = async (objects) => {
    await add(objects);
    return { added: [], skipped: objects.map((o) => ({ sopInstanceUid: o.sopInstanceUid, reason: "other_study" })), failed: [] };
  };
  v.add({ id: "a", sop: SOP().ct1, series: SER().ct });
  await v.SS.save();
  assert.match(v.status.at(-1), /^Saved 1 object; 1 object not shown in this study/);
  v.close();
});

test("a DirectorySink is asked for write permission inside the save call; a refusal is shown and the next save asks again", async () => {
  const S = await import(path.join(__dirname, "../src/core/sinks/index.js"));
  const fake = require("./fake-fs-handle.js");
  const h = fake.fakeDirectory({ permission: "prompt" });
  const answers = ["denied", "granted"];
  let state = "prompt";
  h.queryPermission = async () => {
    h.calls.query += 1;
    return state;
  };
  h.requestPermission = async () => {
    h.calls.request += 1;
    const a = answers.shift();
    if (a === "granted") state = "granted";
    return a;
  };
  const drafts = { saveDraft: async () => {}, loadDraft: async () => null };
  const sink = new S.DirectorySink(h, { drafts });
  const v = await viewer({ sink });
  v.add({ id: "a", sop: SOP().ct1, series: SER().ct });
  const first = v.SS.save();
  assert.equal(h.calls.query, 1, "asked before the save's first await (the click's gesture)");
  const r1 = await first;
  assert.deepEqual(r1.stored, []);
  assert.deepEqual(r1.failed.map((f) => f.error), ["permission"]);
  assert.equal(h.calls.request, 1, "one prompt per save");
  assert.match(v.status.at(-1), /1 failed \(permission\)/);
  assert.equal(v.SS.state().downloadFallback, true);
  const r2 = await v.SS.save();
  assert.equal(r2.stored.length, 1);
  assert.equal(h.calls.request, 2);
  assert.equal(v.SS.state().dirty.measurements, 0);
  v.close();
});

test("a Save whose name dialog is cancelled after a refused prompt: the next Save asks again", async () => {
  const S = await import(path.join(__dirname, "../src/core/sinks/index.js"));
  const fake = require("./fake-fs-handle.js");
  const h = fake.fakeDirectory({ permission: "prompt" });
  const answers = ["denied", "granted"];
  let state = "prompt";
  h.queryPermission = async () => state;
  h.requestPermission = async () => {
    h.calls.request += 1;
    const a = answers.shift();
    if (a === "granted") state = "granted";
    return a;
  };
  const sink = new S.DirectorySink(h, { drafts: { saveDraft: async () => {}, loadDraft: async () => null } });
  let cancel = true;
  const identityApi = {
    ensure: async () => {
      if (cancel) throw Object.assign(new Error("cancelled"), { name: "AbortError" });
      return { name: "Ana", key: "ana" };
    },
  };
  const v = await viewer({ sink, identityApi, identity: { current: () => null } });
  v.add({ id: "a", sop: SOP().ct1, series: SER().ct });
  const r1 = await v.SS.save(); // the prompt refused, then the name dialog cancelled: no store
  assert.equal(r1.cancelled, true);
  assert.equal(h.calls.request, 1);
  cancel = false;
  const r2 = await v.SS.save();
  assert.equal(h.calls.request, 2, "asked again, not handed the first click's refusal");
  assert.equal(r2.stored.length, 1);
  v.close();
});

test("drafts are per user: another user's draft is never restored or saved under this name, and is kept for them", async () => {
  const ser = SER();
  const sop = SOP();
  // Ana: one saved measurement, then an edit and a new one left unsaved, key images and report text, in the draft.
  const kiA = fakeKeyImages();
  const v1 = await viewer({ keyImages: kiA });
  const viewA = fakeReportView(v1);
  v1.SS.register(v1.SS.reportPart(viewA));
  v1.add({ id: "a", sop: sop.ct1, series: ser.ct });
  await v1.SS.save({ only: ["measurements"] });
  const bytes = v1.sink.calls[0].objects;
  v1.store.update("a", { points: [[3, 3], [7, 7]] });
  v1.add({ id: "x", sop: sop.ct2, series: ser.ct });
  kiA.setItems([kiRef(sop.ct1, ser.ct)]);
  viewA.findings = "Ana's findings";
  await v1.SS.flushDraft();
  const draft = v1.sink.draft;
  assert.equal(draft.v, 2);
  assert.deepEqual(Object.keys(draft.users), ["ana"]);
  assert.ok(entryOf(draft).parts.measurements && entryOf(draft).parts.keyImages && entryOf(draft).parts.report);
  const anaEntry = JSON.parse(JSON.stringify(entryOf(draft)));
  v1.close();

  // Bo opens the study in the same browser: Ana's saved GSPS is in it, and Ana's draft. He sees none of her unsaved work.
  const sink = fakeSink({ draft });
  const kiB = fakeKeyImages();
  const v2 = await viewer({ sink, keyImages: kiB, preload: bytes, identity: { current: () => ({ name: "Bo" }) } });
  const viewB = fakeReportView(v2);
  v2.SS.register(v2.SS.reportPart(viewB));
  await tick(20);
  assert.equal(v2.SS.user(), "bo");
  assert.equal(v2.record("x"), null, "Ana's unsaved measurement is not restored");
  assert.equal(v2.record("a").readOnly, true, "Ana's saved one is hers, read-only");
  assert.equal(v2.record("a").owner, "ana");
  assert.deepEqual(v2.record("a").points, [[1, 1], [9, 9]], "as saved, not as in her draft");
  assert.deepEqual(kiB.items(), [], "Ana's key images are not Bo's");
  assert.equal(viewB.findings, "", "Ana's report text is not Bo's");
  assert.deepEqual(v2.SS.state().dirty, { measurements: 0, keyImages: false, report: false });
  await v2.SS.save();
  assert.equal(v2.sink.calls.length, 0, "nothing of Ana's is saved under Bo's name");
  // Bo's own work goes under his key; Ana's entry is kept as it was, through Bo's draft writes and his save.
  v2.add({ id: "b1", sop: sop.mr, series: ser.mr });
  await v2.SS.flushDraft();
  assert.deepEqual(entryOf(sink.draft, "bo").parts.measurements.records.map((r) => r.id), ["b1"]);
  assert.deepEqual(entryOf(sink.draft, "ana"), anaEntry);
  await v2.SS.save();
  assert.deepEqual(recordsOfObj(v2.sink.calls[0].objects[0]).measurements.map((m) => m.id), ["b1"]);
  assert.equal(entryOf(sink.draft, "bo"), null, "Bo's entry is cleared by his save");
  assert.deepEqual(entryOf(sink.draft, "ana"), anaEntry, "Ana's is not");
  const left = sink.draft;
  v2.close();

  // Ana again: her unsaved work is all there.
  const kiA2 = fakeKeyImages();
  const v3 = await viewer({ sink: fakeSink({ draft: left }), keyImages: kiA2, preload: bytes });
  const viewA2 = fakeReportView(v3);
  v3.SS.register(v3.SS.reportPart(viewA2));
  await tick(20);
  assert.equal(v3.SS.user(), "ana");
  assert.ok(!v3.record("x").readOnly);
  assert.deepEqual(v3.record("a").points, [[3, 3], [7, 7]]);
  assert.deepEqual(kiSops(kiA2.items()), [sop.ct1]);
  assert.equal(viewA2.findings, "Ana's findings");
  v3.close();
});

test("a user's own draft (v2), and a v1 draft of theirs or without a user, is restored as their work; a v1 draft of another user is kept for them", async () => {
  const sop = SOP();
  const ser = SER();
  const v1 = await viewer();
  v1.add({ id: "x", sop: sop.ct2, series: ser.ct });
  await v1.SS.flushDraft();
  const measurements = entryOf(v1.sink.draft).parts.measurements;
  v1.close();
  for (const draft of [
    { v: 2, users: { ana: { parts: { measurements } } } },
    { v: 1, user: "ana", parts: { measurements } },
    { v: 1, parts: { measurements } },
  ]) {
    const v2 = await viewer({ sink: fakeSink({ draft: JSON.parse(JSON.stringify(draft)) }) });
    await tick(20);
    assert.ok(!v2.record("x").readOnly);
    assert.equal(v2.SS.state().dirty.measurements, 1);
    await v2.SS.flushDraft();
    assert.deepEqual(Object.keys(v2.sink.draft.users), ["ana"], "migrated to Ana's entry");
    await v2.SS.save();
    assert.equal(v2.sink.calls.length, 1);
    assert.equal(v2.sink.draft, null, "nothing left");
    v2.close();
  }
  // A v1 draft of Bo's, opened by Ana: not restored, and kept as Bo's entry when Ana's draft is written.
  const v3 = await viewer({ sink: fakeSink({ draft: { v: 1, user: "bo", parts: { measurements } } }) });
  await tick(20);
  assert.equal(v3.record("x"), null);
  v3.add({ id: "y", sop: sop.mr, series: ser.mr });
  await v3.SS.flushDraft();
  assert.deepEqual(entryOf(v3.sink.draft, "bo"), { parts: { measurements } });
  assert.deepEqual(entryOf(v3.sink.draft).parts.measurements.records.map((r) => r.id), ["y"]);
  v3.close();
});

test("the name unknown at open: a named draft is not restored; work before the name is the named user's; their earlier draft is kept", async () => {
  const sop = SOP();
  const ser = SER();
  const v1 = await viewer();
  v1.add({ id: "x", sop: sop.ct2, series: ser.ct });
  await v1.SS.flushDraft();
  const anaEntry = JSON.parse(JSON.stringify(entryOf(v1.sink.draft)));
  v1.close();
  // Bo, not named yet: Ana's draft is not shown; his work before the name is kept under "".
  const identityApi = { ensure: async () => ({ name: "Bo", key: "bo" }) };
  const sink = fakeSink({ draft: { v: 2, users: { ana: anaEntry } } });
  const v2 = await viewer({ sink, identity: { current: () => null }, identityApi });
  await tick(20);
  assert.equal(v2.SS.user(), "");
  assert.equal(v2.record("x"), null);
  assert.equal(v2.SS.state().dirty.measurements, 0);
  v2.add({ id: "n", sop: sop.mr, series: ser.mr });
  await v2.SS.flushDraft();
  assert.deepEqual(entryOf(sink.draft, "").parts.measurements.records.map((r) => r.id), ["n"]);
  // Named at the first save (Bo): only his work is stored, and the "" entry was his: it goes; Ana's stays.
  v2.add({ id: "m", sop: sop.ct1, series: ser.ct });
  const save = v2.SS.save({ only: ["measurements"] });
  const out = await save;
  assert.equal(v2.SS.user(), "bo");
  assert.equal(out.stored.length, 2);
  assert.deepEqual(v2.sink.calls.flatMap((c) => c.objects).flatMap((o) => recordsOfObj(o).measurements.map((m) => m.id)).sort(), ["m", "n"]);
  assert.deepEqual(Object.keys(sink.draft.users), ["ana"]);
  assert.deepEqual(entryOf(sink.draft, "ana"), anaEntry);
  v2.close();

  // Ana, not named yet at open, named later: her earlier draft is not cleared by a session with nothing of its own.
  const v3 = await viewer({ sink: fakeSink({ draft: { v: 2, users: { ana: anaEntry } } }), identity: { current: () => null }, identityApi: { ensure: async () => ({ name: "Ana", key: "ana" }) } });
  await tick(20);
  v3.addMpr("p"); // unsavable: the save asks the name, stores nothing
  await v3.SS.save();
  v3.store.remove("p");
  await v3.SS.flushDraft();
  assert.deepEqual(entryOf(v3.sink.draft, "ana"), anaEntry, "kept for her next session");
  v3.close();
});

test("a name change in the session keeps the previous user's unsaved work in their own draft only", async () => {
  const sop = SOP();
  const ser = SER();
  const v1 = await viewer();
  v1.add({ id: "x", sop: sop.ct2, series: ser.ct });
  await v1.SS.flushDraft();
  const draft = v1.sink.draft;
  v1.close();
  let name = "Ana";
  const identity = { current: () => ({ name }), set: (n) => (name = n) };
  const identityApi = {
    ensure: async (idn) => {
      if (idn.current() == null) idn.set("Bo");
      const who = identity.current();
      return { name: who.name, key: who.name.toLowerCase() };
    },
  };
  // Ana reopens with her draft (x), draws y, then changes the name to Bo.
  const v = await viewer({ identity, identityApi, sink: fakeSink({ draft }) });
  await tick(20);
  assert.ok(!v.record("x").readOnly);
  v.add({ id: "y", sop: sop.mr, series: ser.mr });
  const who = await v.SS.changeName();
  assert.equal(who.name, "Bo");
  await v.SS.flushDraft();
  assert.deepEqual(entryOf(v.sink.draft, "ana").parts.measurements.records.map((r) => r.id).sort(), ["x", "y"], "Ana's entry keeps her work");
  assert.equal(v.record("x"), null, "her unsaved records leave the session");
  assert.equal(v.record("y"), null);
  assert.equal(entryOf(v.sink.draft, "bo"), null, "nothing of hers under Bo");
  v.close();
});

test("C1: work made before the name is moved to the named user's entry; once saved, nothing of it is left under \"\"", async () => {
  const sop = SOP();
  const ser = SER();
  const v1 = await viewer();
  v1.add({ id: "x", sop: sop.ct2, series: ser.ct });
  await v1.SS.flushDraft();
  const anaEntry = JSON.parse(JSON.stringify(entryOf(v1.sink.draft)));
  v1.close();
  // Unnamed: n is drawn and drafted under "". The Save names Ana, who has an entry of her own.
  const sink = fakeSink({ draft: { v: 2, users: { ana: anaEntry } } });
  const v2 = await viewer({ sink, identity: { current: () => null }, identityApi: { ensure: async () => ({ name: "Ana", key: "ana" }) } });
  await tick(20);
  v2.add({ id: "n", sop: sop.mr, series: ser.mr });
  await v2.SS.flushDraft();
  assert.ok(entryOf(sink.draft, ""));
  // The Save that names her brings her earlier unsaved work in and stops, so nothing unseen is stored; the next stores.
  const first = await v2.SS.save({ only: ["measurements"] });
  assert.equal(v2.sink.calls.length, 0, "nothing stored by the click that merged");
  assert.equal(first.stored.length, 0);
  assert.ok(v2.status.some((t) => /earlier unsaved work.*1 measurement/.test(t)), v2.status.join(" | "));
  await v2.SS.save({ only: ["measurements"] });
  await v2.SS.flushDraft();
  const users = (sink.draft && sink.draft.users) || {};
  assert.ok(!("" in users), "the unnamed entry is gone");
  for (const e of Object.values(users)) assert.ok(!e.parts.measurements.records.some((r) => r.id === "n"), "n is saved, in no entry");
  const stored = v2.sink.calls.flatMap((c) => c.objects);
  v2.close();
  // The next unnamed session gets nothing of Ana's.
  const v3 = await viewer({ sink: fakeSink({ draft: sink.draft }), preload: stored, identity: { current: () => null } });
  await tick(20);
  assert.ok(!v3.record("n") || v3.record("n").readOnly, "n is not restored as anyone's unsaved work");
  assert.equal(v3.SS.state().dirty.measurements, 0);
  v3.close();
});

test("I5: a user named late gets their earlier draft merged with this session's work, never replaced", async () => {
  const sop = SOP();
  const ser = SER();
  const KI0 = fakeKeyImages();
  const v1 = await viewer({ keyImages: KI0 });
  const view0 = fakeReportView(v1);
  v1.SS.register(v1.SS.reportPart(view0));
  v1.add({ id: "x", sop: sop.ct2, series: ser.ct });
  KI0.setItems([kiRef(sop.ct1, ser.ct)]);
  view0.findings = "Ana's earlier findings";
  await v1.SS.flushDraft();
  const anaEntry = JSON.parse(JSON.stringify(entryOf(v1.sink.draft)));
  v1.close();
  let name = null;
  const identity = { current: () => (name ? { name } : null), set: (n) => (name = n) };
  const identityApi = { ensure: async (idn) => { if (idn.current() == null) idn.set("Ana"); return { name: "Ana", key: "ana" }; } };
  const sink = fakeSink({ draft: { v: 2, users: { ana: anaEntry } } });
  const KI = fakeKeyImages();
  const v = await viewer({ sink, identity, identityApi, keyImages: KI });
  const view = fakeReportView(v);
  v.SS.register(v.SS.reportPart(view));
  await tick(20);
  assert.equal(v.record("x"), null, "not shown before she is named");
  v.add({ id: "n", sop: sop.mr, series: ser.mr });
  KI.setItems([kiRef(sop.mr, ser.mr)]);
  await v.SS.flushDraft();
  await v.SS.changeName();
  assert.equal(v.SS.user(), "ana");
  await v.SS.flushDraft();
  assert.deepEqual(Object.keys(sink.draft.users), ["ana"]);
  const e = entryOf(sink.draft);
  assert.deepEqual(e.parts.measurements.records.map((r) => r.id).sort(), ["n", "x"], "both, merged");
  assert.deepEqual(kiSops(e.parts.keyImages.items).sort(), [sop.ct1, sop.mr].sort());
  assert.equal(e.parts.report.findings, "Ana's earlier findings");
  assert.ok(!v.record("x").readOnly, "her earlier work is editable in the session");
  assert.equal(view.findings, "Ana's earlier findings");
  assert.ok(!v.status.some((t) => /replaced/.test(t)));
  assert.ok(v.status.some((t) => /earlier unsaved work.*1 measurement.*1 key image/.test(t)), v.status.join(" | "));
  v.close();
});

test("I5: the same record in two entries: the newer entry's copy is kept", async () => {
  const sop = SOP();
  const ser = SER();
  const v1 = await viewer();
  v1.add({ id: "x", sop: sop.ct2, series: ser.ct });
  await v1.SS.flushDraft();
  const older = JSON.parse(JSON.stringify(entryOf(v1.sink.draft)));
  v1.store.update("x", { points: [[2, 2], [5, 5]] });
  await v1.SS.flushDraft();
  const newer = JSON.parse(JSON.stringify(entryOf(v1.sink.draft)));
  v1.close();
  // Both unsaved: the record's own change time decides.
  older.parts.measurements.changedAt = { x: 1000 };
  newer.parts.measurements.changedAt = { x: 2000 };
  for (const [unnamed, ana, want] of [[older, newer, [[2, 2], [5, 5]]], [newer, older, [[2, 2], [5, 5]]]]) {
    let name = null;
    const identity = { current: () => (name ? { name } : null), set: (n) => (name = n) };
    const identityApi = { ensure: async (idn) => { if (idn.current() == null) idn.set("Ana"); return { name: "Ana", key: "ana" }; } };
    const v = await viewer({ sink: fakeSink({ draft: { v: 2, users: { "": unnamed, ana } } }), identity, identityApi });
    await tick(20);
    await v.SS.changeName();
    await v.SS.flushDraft();
    assert.deepEqual(v.record("x").points, want);
    assert.deepEqual(entryOf(v.sink.draft).parts.measurements.records.map((r) => r.id), ["x"]);
    v.close();
  }
});

// The newer stays on the page, the other is kept, and no report is stored before the reader has chosen.
test("N1: two unsaved reports that differ: no report is stored before the reader has chosen", async () => {
  const sop = SOP();
  const ser = SER();
  const v1 = await viewer();
  const view1 = fakeReportView(v1);
  v1.SS.register(v1.SS.reportPart(view1));
  v1.add({ id: "x", sop: sop.ct2, series: ser.ct });
  view1.findings = "OLD findings";
  v1.SS.changed();
  await v1.SS.flushDraft();
  const anaEntry = JSON.parse(JSON.stringify(entryOf(v1.sink.draft)));
  v1.close();
  await tick(5);
  // Today, unnamed: she types new findings; the Save names her.
  const sink = fakeSink({ draft: { v: 2, users: { ana: anaEntry } } });
  const v = await viewer({
    sink,
    identity: { current: () => null },
    identityApi: { ensure: async () => ({ name: "Ana", key: "ana" }) },
  });
  const view = fakeReportView(v);
  const part = v.SS.register(v.SS.reportPart(view));
  await tick(20);
  view.findings = "NEW findings typed today";
  v.SS.changed();
  await v.SS.flushDraft();
  await v.SS.save();
  assert.equal(v.sink.calls.length, 0, "the click that merged stores nothing");
  assert.equal(view.findings, "NEW findings typed today", "the newer text stays on the page");
  await v.SS.flushDraft();
  const e = entryOf(sink.draft);
  assert.deepEqual(
    e.previousReport.map((r) => r.findings),
    ["OLD findings"],
    "the other is kept",
  );
  assert.ok(
    v.status.some((t) => /Another unsaved text of your report/.test(t)),
    v.status.join(" | "),
  );
  await v.SS.save();
  assert.equal(srObjects(v).length, 0, "two texts that don't know of each other: not before the reader has chosen");
  assert.match(v.status.at(-1), /another text of it.*Report tab/);
  const [other] = part.others();
  assert.deepEqual([other.from, other.findings], ["draft", "OLD findings"]);
  assert.ok(part.choose(other.key, "keep"));
  assert.deepEqual(part.others(), []);
  await v.SS.save();
  assert.equal(recordsOfObj(srObjects(v)[0]).findings, "NEW findings typed today");
  await v.SS.flushDraft();
  assert.equal(sink.draft, null, "done with");
  v.close();
});

test("N2: an unsaved edit of a stored measurement beats its clean stored copy, whatever the entry times", async () => {
  const sop = SOP();
  const ser = SER();
  const v1 = await viewer();
  v1.add({ id: "x", sop: sop.ct1, series: ser.ct });
  await v1.SS.save();
  const stored = v1.sink.calls[0].objects;
  v1.store.update("x", { points: [[3, 3], [7, 7]] });
  await v1.SS.flushDraft();
  const anaEntry = JSON.parse(JSON.stringify(entryOf(v1.sink.draft)));
  v1.close();
  await tick(5);
  let name = null;
  const identity = { current: () => (name ? { name } : null), set: (n) => (name = n) };
  const identityApi = { ensure: async (idn) => { if (idn.current() == null) idn.set("Ana"); return { name: "Ana", key: "ana" }; } };
  const sink = fakeSink({ draft: { v: 2, users: { ana: anaEntry } } });
  const v = await viewer({ sink, identity, identityApi, preload: stored });
  await tick(20);
  v.add({ id: "y", sop: sop.mr, series: ser.mr }); // the session is newer than her entry
  await v.SS.flushDraft();
  await v.SS.changeName();
  assert.deepEqual(v.record("x").points, [[3, 3], [7, 7]], "her unsaved edit");
  await v.SS.flushDraft();
  const x = entryOf(sink.draft).parts.measurements.records.find((r) => r.id === "x");
  assert.deepEqual(x.points, [[3, 3], [7, 7]]);
  v.close();
});

test("N2: two unsaved edits of one record that don't know of each other: both are kept, as two versions", async () => {
  const sop = SOP();
  const ser = SER();
  const v1 = await viewer();
  v1.add({ id: "x", sop: sop.ct1, series: ser.ct });
  await v1.SS.flushDraft();
  const e1 = JSON.parse(JSON.stringify(entryOf(v1.sink.draft)));
  v1.close();
  const edit = (e, points, at) => {
    const out = JSON.parse(JSON.stringify(e));
    out.parts.measurements.records[0].points = points;
    out.parts.measurements.changedAt = { x: at };
    out.changedAt = 5000 - at; // entry times disagree with the record's
    return out;
  };
  for (const [unnamed, ana] of [
    [edit(e1, [[2, 2], [5, 5]], 1000), edit(e1, [[4, 4], [6, 6]], 2000)],
    [edit(e1, [[2, 2], [5, 5]], 2000), edit(e1, [[4, 4], [6, 6]], 1000)],
  ]) {
    let name = null;
    const identity = { current: () => (name ? { name } : null), set: (n) => (name = n) };
    const identityApi = { ensure: async (idn) => { if (idn.current() == null) idn.set("Ana"); return { name: "Ana", key: "ana" }; } };
    const v = await viewer({ sink: fakeSink({ draft: { v: 2, users: { "": unnamed, ana } } }), identity, identityApi });
    await tick(20);
    await v.SS.changeName();
    assert.deepEqual(v.MS.ownRecords().map((r) => JSON.stringify(r.points)).sort(), ["[[2,2],[5,5]]", "[[4,4],[6,6]]"]);
    v.close();
  }
});

for (const [label, setup] of [
  ["no saveDraft", (sink) => { delete sink.saveDraft; }],
  ["storage full", (sink) => { sink.saveDraft = async () => { throw Object.assign(new Error("full"), { code: "DV_DRAFT_QUOTA" }); }; }],
]) {
  test(`N3: a name change whose previous user's draft can't be kept (${label}) leaves their measurements on the page, read-only`, async () => {
    const sop = SOP();
    const ser = SER();
    let name = "Ana";
    const identity = { current: () => ({ name }), set: (n) => (name = n) };
    const identityApi = { ensure: async (idn) => { if (idn.current() == null) idn.set("Bo"); const who = identity.current(); return { name: who.name, key: who.name.toLowerCase() }; } };
    const sink = fakeSink();
    setup(sink);
    const v = await viewer({ sink, identity, identityApi });
    await tick(20);
    v.add({ id: "y", sop: sop.mr, series: ser.mr });
    await v.SS.changeName();
    assert.equal(v.SS.user(), "bo");
    assert.ok(v.record("y"), "still on the page");
    assert.equal(v.record("y").readOnly, true);
    assert.equal(v.record("y").owner, "ana");
    assert.equal(v.SS.state().dirty.measurements, 0, "not Bo's to save");
    const said = v.status.join(" | ");
    assert.match(said, /could not be kept as a draft/);
    assert.match(said, /stay on the page, read-only/);
    assert.ok(!/save (it|them) to the study/.test(v.status.slice(-2).join(" | ")), said);
    v.close();
  });
}

test("N3: a name change is refused while the previous user's unsaved report or key images can't be kept", async () => {
  let name = "Ana";
  const identity = { current: () => ({ name }), set: (n) => (name = n) };
  const identityApi = { ensure: async (idn) => { if (idn.current() == null) idn.set("Bo"); const who = identity.current(); return { name: who.name, key: who.name.toLowerCase() }; } };
  const sink = fakeSink();
  delete sink.saveDraft;
  const v = await viewer({ sink, identity, identityApi });
  const view = fakeReportView(v);
  v.SS.register(v.SS.reportPart(view));
  await tick(20);
  view.findings = "Ana's findings";
  v.SS.changed();
  assert.equal(await v.SS.changeName(), null);
  assert.equal(v.SS.user(), "ana");
  assert.equal(name, "Ana", "the name is put back");
  assert.equal(view.findings, "Ana's findings");
  assert.match(v.status.at(-1), /name was not changed/);
  v.close();
});

// A: the host's identity changes while the previous user's key images and report can't be kept as a draft: they are held
// for that user, never saved or drafted as the new user's.
for (const how of ["no drafts", "storage full"]) {
  test(`A: a host identity change with unkept key images and report holds them for their user (${how})`, async () => {
    const sop = SOP();
    const ser = SER();
    let name = "Ana Lee";
    const identity = { current: () => ({ name }), set: (n) => (name = n) };
    const identityApi = { ensure: async () => ({ name, key: name.toLowerCase() }) };
    let full = false;
    const sink = fakeSink({
      saveDraft: async () => {
        if (full) throw Object.assign(new Error("full"), { code: "DV_DRAFT_QUOTA" });
      },
    });
    if (how === "no drafts") delete sink.saveDraft;
    const KI = fakeKeyImages();
    const v = await viewer({ sink, identity, identityApi, keyImages: KI });
    const view = fakeReportView(v);
    v.SS.register(v.SS.reportPart(view));
    await tick(20);
    assert.equal(v.SS.user(), "ana lee");
    full = true;
    KI.setItems([kiRef(sop.ct1, ser.ct)]);
    view.findings = "Ana's findings";
    v.SS.changed();
    name = "Bo"; // the host's identity changed
    await v.SS.save();
    assert.equal(v.SS.user(), "bo");
    assert.equal(v.sink.calls.length, 0, "nothing of Ana's is stored as Bo's");
    const said = v.status.join("\n");
    assert.match(said, /Ana Lee's unsaved key images and report/, "the display name, and what is held");
    assert.ok(!/ana lee's/.test(said), "never the key");
    assert.ok(!/Ana Lee's unsaved measurements/.test(said), "not called measurements");
    assert.match(v.status.at(-1), /switch back to Ana Lee and save/);
    assert.match(v.status.at(-1), /^Not saved: /, "the click is refused");
    assert.equal(view.findings, "Ana's findings", "held on the page");
    assert.deepEqual(kiSops(KI.items()), [sop.ct1]);
    // Bo's own work is saved alone; Ana's stays held, out of Bo's draft.
    v.add({ id: "m", sop: sop.mr, series: ser.mr });
    full = false;
    await v.SS.flushDraft();
    if (how !== "no drafts") {
      const bo = entryOf(v.sink.draft, "bo");
      assert.ok(bo && bo.parts.measurements, "Bo's draft has Bo's measurement");
      assert.equal(bo.parts.report, undefined, "and not Ana's report");
      assert.equal(bo.parts.keyImages, undefined, "nor Ana's key images");
    }
    await v.SS.save();
    assert.deepEqual(v.sink.calls.flatMap((c) => c.objects).map((o) => o.kind), ["gsps"], "only Bo's measurement");
    // Back to Ana: her held work is hers again (on the page; or, once storage recovered, from her draft), and saves under
    // her name.
    name = "Ana Lee";
    if (how !== "no drafts") {
      await v.studyStore.reloadStudyMetadata(); // the host's identity: Ana again
      await tick(20);
      assert.equal(view.findings, "Ana's findings", "from her draft");
    }
    await v.SS.save();
    const kinds = v.sink.calls.slice(1).flatMap((c) => c.objects).map((o) => o.kind).sort();
    assert.deepEqual(kinds, ["kos", "sr"]);
    v.close();
  });
}

// C: held work is shown as held (state().held, the parts' notices), and can be discarded back to the user's own state.
test("C: held work is in state().held, told to the parts, and Discard held work brings back the user's own stored report", async () => {
  const sop = SOP();
  const ser = SER();
  let name = "Bo";
  const identity = { current: () => ({ name }), set: (n) => (name = n) };
  const identityApi = { ensure: async () => ({ name, key: name.toLowerCase() }) };
  const sink = fakeSink();
  delete sink.saveDraft;
  const KI = fakeKeyImages();
  const shown = [];
  KI.setHeld = (hold) => shown.push(hold ? hold.name : null);
  const els = {};
  const element = () => Object.assign(new EventTarget(), { hidden: false, textContent: "", title: "", classList: { toggle() {} }, setAttribute() {}, contains: () => false });
  for (const id of ["dv-save-group", "dv-btn-save", "dv-save-badge", "dv-save-name", "dv-save-download", "dv-save-note"]) els[id] = element();
  const doc = Object.assign(new EventTarget(), { getElementById: (id) => els[id] || null });
  const v = await viewer({ sink, identity, identityApi, keyImages: KI, doc });
  const view = fakeReportView(v);
  v.SS.register(v.SS.reportPart(view));
  await tick(20);
  view.findings = "Bo's findings";
  v.SS.changed();
  await v.SS.save();
  assert.equal(srObjects(v).length, 1, "Bo's report is stored");
  name = "Ana Lee";
  await v.studyStore.reloadStudyMetadata(); // the host's identity: Ana now
  await tick(20);
  assert.equal(v.SS.user(), "ana lee");
  assert.equal(view.findings, "", "Bo's report is not Ana's");
  view.findings = "Ana's findings";
  KI.setItems([kiRef(sop.ct1, ser.ct)]);
  v.SS.changed();
  name = "Bo";
  await v.SS.save(); // refused: only Ana's held work
  assert.deepEqual(v.SS.state().held, { keyImages: "Ana Lee", report: "Ana Lee" });
  assert.equal(shown.at(-1), "Ana Lee", "the key images panel is told");
  await tick(20);
  assert.equal(els["dv-save-badge"].textContent, "held", "the badge tells held work apart from the user's own");
  assert.match(els["dv-btn-save"].title, /Ana Lee's unsaved work is held on the page, not yours/);
  assert.match(v.status.at(-1), /Discard held work/, "the status line points at the action");
  const before = v.status.length;
  v.SS.discardHeld();
  assert.deepEqual(v.SS.state().held, {});
  assert.equal(shown.at(-1), null);
  await tick(20);
  assert.equal(els["dv-save-badge"].textContent, "");
  assert.equal(view.findings, "Bo's findings", "Bo's own stored report is back");
  assert.deepEqual(KI.items(), []);
  assert.match(v.status.slice(before).join("\n"), /Ana Lee's unsaved key images and report were discarded/);
  view.findings = "Bo's new findings";
  v.SS.changed();
  await v.SS.save();
  assert.equal(srObjects(v).length, 2, "Bo can save his report again");
  v.close();
});

test("C: held work goes into its owner's draft at the next draft write that succeeds; the hold ends", async () => {
  const sop = SOP();
  const ser = SER();
  let name = "Ana Lee";
  const identity = { current: () => ({ name }), set: (n) => (name = n) };
  const identityApi = { ensure: async () => ({ name, key: name.toLowerCase() }) };
  let full = false;
  const sink = fakeSink({
    saveDraft: async () => {
      if (full) throw Object.assign(new Error("full"), { code: "DV_DRAFT_QUOTA" });
    },
  });
  const KI = fakeKeyImages();
  const v = await viewer({ sink, identity, identityApi, keyImages: KI });
  const view = fakeReportView(v);
  v.SS.register(v.SS.reportPart(view));
  await tick(20);
  full = true;
  KI.setItems([kiRef(sop.ct1, ser.ct)]);
  view.findings = "Ana's findings";
  v.SS.changed();
  name = "Bo";
  await v.SS.save();
  assert.deepEqual(v.SS.state().held, { keyImages: "Ana Lee", report: "Ana Lee" });
  full = false; // storage recovers
  v.add({ id: "m", sop: sop.mr, series: ser.mr });
  await v.SS.flushDraft();
  const ana = entryOf(v.sink.draft, "ana lee");
  assert.ok(ana, "Ana's entry is written");
  assert.equal(ana.parts.report.findings, "Ana's findings");
  assert.deepEqual(kiSops(ana.parts.keyImages.items), [sop.ct1]);
  assert.deepEqual(v.SS.state().held, {}, "the hold ends");
  assert.equal(view.findings, "", "the fields are Bo's again");
  assert.deepEqual(KI.items(), []);
  assert.match(v.status.join("\n"), /kept in Ana Lee's draft/);
  const bo = entryOf(v.sink.draft, "bo");
  assert.ok(bo && !bo.parts.report, "Bo's entry has none of it");
  // Ana back: her work comes back from her draft.
  name = "Ana Lee";
  await v.SS.save();
  assert.equal(view.findings, "Ana's findings");
  v.close();
});

// D: what the owner's draft gets, or her page when she is back, is her held work as it was when the hold began: edits
// made to the held fields meanwhile are never hers.
for (const how of ["draft", "back"]) {
  test(`D: edits to held fields never reach the owner (${how === "draft" ? "her draft" : "her page when she is back"})`, async () => {
    const sop = SOP();
    const ser = SER();
    let name = "Ana Lee";
    const identity = { current: () => ({ name }), set: (n) => (name = n) };
    const identityApi = { ensure: async () => ({ name, key: name.toLowerCase() }) };
    let full = false;
    const sink = fakeSink({
      saveDraft: async () => {
        if (full) throw Object.assign(new Error("full"), { code: "DV_DRAFT_QUOTA" });
      },
    });
    const KI = fakeKeyImages();
    const v = await viewer({ sink, identity, identityApi, keyImages: KI });
    const view = fakeReportView(v);
    v.SS.register(v.SS.reportPart(view));
    await tick(20);
    full = true;
    KI.setItems([kiRef(sop.ct1, ser.ct)]);
    view.findings = "Ana's findings";
    v.SS.changed();
    name = "Bo";
    await v.SS.save();
    assert.deepEqual(v.SS.state().held, { keyImages: "Ana Lee", report: "Ana Lee" });
    // Edits that get past the read-only fields (or a host writing into them).
    view.findings += " + typed by Bo";
    KI.setItems([kiRef(sop.ct1, ser.ct), kiRef(sop.ct2, ser.ct)]);
    v.SS.changed();
    if (how === "draft") {
      full = false;
      v.add({ id: "m", sop: sop.mr, series: ser.mr });
      await v.SS.flushDraft();
      const ana = entryOf(v.sink.draft, "ana lee");
      assert.equal(ana.parts.report.findings, "Ana's findings", "exactly her report");
      assert.deepEqual(kiSops(ana.parts.keyImages.items), [sop.ct1], "exactly her key images");
    } else {
      name = "Ana Lee";
      await v.SS.save(); // her held work saves under her name
      assert.equal(view.findings, "Ana's findings", "her report as she left it");
      assert.deepEqual(kiSops(KI.items()), [sop.ct1]);
      const sr = srObjects(v).at(-1);
      assert.ok(sr && !JSON.stringify(sr.dataset).includes("typed by Bo"));
    }
    v.close();
  });
}

// CodeRabbit #98: the draft read and write.
test("CR 4903411870: a user named __proto__ gets their own draft entry (no inherited keys)", async () => {
  const sop = SOP();
  const ser = SER();
  const v = await viewer({ identity: { current: () => ({ name: "__proto__" }) } });
  await tick(20);
  v.add({ id: "a", sop: sop.ct1, series: ser.ct });
  await v.SS.flushDraft();
  const users = JSON.parse(JSON.stringify(v.sink.draft)).users;
  assert.ok(Object.prototype.hasOwnProperty.call(users, "__proto__"), "written as an entry");
  assert.deepEqual(users.__proto__.parts.measurements.records.map((r) => r.id), ["a"]);
  v.close();
});

test("CR 4903411871: a draft read that fails is not taken for an empty draft: nothing is written over it", async () => {
  const sop = SOP();
  const ser = SER();
  const draft = { v: 2, users: { ana: { parts: { report: { findings: "Ana's", impression: "" } }, changedAt: 1 } } };
  const sink = fakeSink({ draft });
  let failing = false;
  const load = sink.loadDraft;
  sink.loadDraft = async (uid) => {
    if (failing) throw new Error("read failed");
    return load(uid);
  };
  const v = await viewer({ sink, identity: { current: () => ({ name: "Bo" }) } });
  await tick(20);
  failing = true;
  v.add({ id: "b", sop: sop.ct1, series: ser.ct });
  await v.SS.flushDraft();
  assert.ok(entryOf(v.sink.draft, "ana"), "Ana's entry is still there");
  assert.match(v.status.at(-1), /draft/i, "the status line says the draft was not kept");
  failing = false;
  await v.SS.flushDraft();
  assert.ok(entryOf(v.sink.draft, "ana") && entryOf(v.sink.draft, "bo"), "both, once the read works");
  v.close();
});

// Re-review minor: after a read that failed at open, the user's stored entry is brought in once, then replaced as usual.
test("a draft unread at open is brought in once: a key image removed afterwards does not come back", async () => {
  const sop = SOP();
  const ser = SER();
  // Bo's earlier session left an unsaved key image list [ct1].
  const KI0 = fakeKeyImages();
  const v0 = await viewer({ identity: { current: () => ({ name: "Bo" }) }, keyImages: KI0 });
  await tick(20);
  KI0.setItems([kiRef(sop.ct1, ser.ct)]);
  v0.SS.changed();
  await v0.SS.flushDraft();
  const stored = JSON.parse(JSON.stringify(v0.sink.draft));
  v0.close();
  assert.ok(entryOf(stored, "bo"));

  const sink = fakeSink({ draft: stored });
  let failing = true;
  const load = sink.loadDraft;
  sink.loadDraft = async (uid) => {
    if (failing) throw new Error("read failed");
    return load(uid);
  };
  const KI = fakeKeyImages();
  const v = await viewer({ sink, identity: { current: () => ({ name: "Bo" }) }, keyImages: KI });
  await tick(20);
  assert.deepEqual(KI.items(), [], "unread at open");
  failing = false;
  KI.setItems([kiRef(sop.ct2, ser.ct)]);
  v.SS.changed();
  await v.SS.flushDraft();
  assert.deepEqual(kiSops(KI.items()).sort(), [sop.ct1, sop.ct2].sort(), "the stored list is brought in once read");
  KI.setItems([kiRef(sop.ct2, ser.ct)]); // Bo removes ct1
  v.SS.changed();
  await v.SS.flushDraft();
  assert.deepEqual(kiSops(entryOf(v.sink.draft, "bo").parts.keyImages.items), [sop.ct2], "ct1 stays removed");
  v.close();
});

test("CR 4903411874: the unnamed entry goes once the named write succeeds, after one that failed", async () => {
  const sop = SOP();
  const ser = SER();
  let name = null;
  let full = false;
  const sink = fakeSink({
    saveDraft: async () => {
      if (full) throw Object.assign(new Error("full"), { code: "DV_DRAFT_QUOTA" });
    },
  });
  const v = await viewer({ sink, identity: { current: () => (name ? { name } : null) } });
  await tick(20);
  v.add({ id: "a", sop: sop.ct1, series: ser.ct });
  await v.SS.flushDraft();
  assert.ok(entryOf(v.sink.draft, ""), "the unnamed entry");
  full = true;
  name = "Ana";
  await v.studyStore.reloadStudyMetadata(); // the name is known now: the move fails (storage full)
  await tick(20);
  assert.equal(v.SS.user(), "ana");
  full = false;
  await v.SS.flushDraft();
  assert.ok(entryOf(v.sink.draft, "ana"), "Ana's entry");
  assert.equal(entryOf(v.sink.draft, ""), null, "the unnamed one is gone");
  v.close();
});

// CodeRabbit #98: identity changes and the parts.
function hostViewerOpts(start = "Ana Lee") {
  const o = { name: start, full: false };
  o.identity = { current: () => (o.name ? { name: o.name } : null), set: (n) => (o.name = n) };
  o.identityApi = { ensure: async () => ({ name: o.name, key: o.name.toLowerCase() }) };
  o.sink = fakeSink({
    saveDraft: async () => {
      if (o.full) throw Object.assign(new Error("full"), { code: "DV_DRAFT_QUOTA" });
      if (o.gate) await o.gate;
    },
  });
  return o;
}

test("CR 4903411859: an edit made while the name change writes the previous user's draft is in that draft", async () => {
  const o = hostViewerOpts("Ana");
  const v = await viewer({ sink: o.sink, identity: o.identity, identityApi: { ensure: async (idn) => { idn.set("Bo"); return { name: "Bo", key: "bo" }; } } });
  const view = fakeReportView(v);
  v.SS.register(v.SS.reportPart(view));
  await tick(20);
  view.findings = "first";
  v.SS.changed();
  let open;
  o.gate = new Promise((r) => (open = r));
  const changing = v.SS.changeName();
  await tick(5);
  view.findings = "first, then more"; // typed while Ana's draft is being written
  v.SS.changed();
  o.gate = null;
  open();
  await changing;
  assert.equal(v.SS.user(), "bo");
  await v.SS.flushDraft();
  assert.equal(entryOf(v.sink.draft, "ana").parts.report.findings, "first, then more");
  v.close();
});

test("CR 4903411861: a clean key image list of the previous user is not left to the next one when another part can't be kept", async () => {
  const sop = SOP();
  const ser = SER();
  const o = hostViewerOpts("Ana Lee");
  const KI = fakeKeyImages();
  const v = await viewer({ sink: o.sink, identity: o.identity, identityApi: o.identityApi, keyImages: KI });
  await tick(20);
  await storeKos(v, { user: "Ana Lee", refs: [{ sop: sop.ct1 }], at: "2026-12-12T09:00:00Z" });
  assert.deepEqual(kiSops(KI.items()), [sop.ct1], "Ana's stored list, clean");
  v.add({ id: "m", sop: sop.mr, series: ser.mr });
  o.full = true;
  o.name = "Bo";
  await v.studyStore.reloadStudyMetadata(); // the host's identity: Bo
  await tick(20);
  assert.equal(v.SS.user(), "bo");
  assert.equal(v.SS.state().held.keyImages, undefined, "not held: it was saved");
  assert.deepEqual(KI.items(), [], "Ana's list is not Bo's");
  assert.equal(v.SS.state().dirty.keyImages, false);
  // Bo's own key image: his KOS never supersedes Ana's.
  KI.setItems([kiRef(sop.ct2, ser.ct)]);
  v.SS.changed();
  await v.SS.save();
  const kos = kosObjects(v);
  assert.equal(kos.length, 1);
  assert.deepEqual(markerOfObj(kos[0]).supersedes, [], "nothing of Ana's superseded");
  v.close();
});

// Re-review minor: a sink that can write drafts but never read them back keeps no drafts.
test("a sink with saveDraft but no loadDraft keeps no drafts: a user change holds the previous user's work", async () => {
  const o = hostViewerOpts("Ana Lee");
  delete o.sink.loadDraft;
  let writes = 0;
  o.sink.saveDraft = async () => { writes += 1; };
  const v = await viewer({ sink: o.sink, identity: o.identity, identityApi: o.identityApi });
  const view = fakeReportView(v);
  v.SS.register(v.SS.reportPart(view));
  await tick(20);
  view.findings = "Ana's unsaved";
  v.SS.changed();
  await v.SS.flushDraft();
  o.name = "Bo";
  await v.studyStore.reloadStudyMetadata();
  await tick(20);
  assert.equal(v.SS.user(), "bo");
  assert.equal(v.SS.state().held.report, "Ana Lee", "held on the page: a draft it can't read back would lose it");
  assert.equal(view.findings, "Ana's unsaved");
  assert.equal(writes, 0, "no draft written");
  v.close();
});

// Re-review minor: the name change's re-snapshot has a cap; work still changing at the cap is held, not lost.
test("a name change whose report keeps changing during every write holds it instead of dropping the last edits", async () => {
  const o = hostViewerOpts("Ana Lee");
  let n = 0;
  let view = null;
  o.sink.saveDraft = async (uid, d) => {
    o.sink.draft = d;
    if (view && o.name === "Bo") view.findings = `typing ${(n += 1)}`; // an edit during each write
  };
  const v = await viewer({ sink: o.sink, identity: o.identity, identityApi: o.identityApi });
  view = fakeReportView(v);
  v.SS.register(v.SS.reportPart(view));
  await tick(20);
  view.findings = "typing 0";
  v.SS.changed();
  await v.SS.flushDraft();
  o.name = "Bo";
  await v.studyStore.reloadStudyMetadata();
  await tick(50);
  assert.equal(v.SS.user(), "bo");
  const last = view.findings;
  const kept = entryOf(o.sink.draft, "ana lee");
  const inDraft = kept && kept.parts.report && kept.parts.report.findings;
  assert.ok(inDraft === last || v.SS.state().held.report === "Ana Lee", `the last edit (${last}) is in Ana's draft (${inDraft}) or held`);
  v.close();
});

// Re-review X (RR8): Ana's key image list saved in this session is not Bo's when her other work can't be kept.
test("RR8: key images Ana saved in this session are neither shown as Bo's nor stored or superseded under his name", async () => {
  const sop = SOP();
  const ser = SER();
  const o = hostViewerOpts("Ana Lee");
  const KI = fakeKeyImages();
  const v = await viewer({ sink: o.sink, identity: o.identity, identityApi: o.identityApi, keyImages: KI });
  await tick(20);
  KI.setItems([kiRef(sop.ct1, ser.ct)]);
  v.SS.changed();
  await v.SS.save();
  const anaKos = kosObjects(v);
  assert.equal(anaKos.length, 1, "Ana's KOS saved in this session");
  v.add({ id: "m", sop: sop.mr, series: ser.mr }); // her unsaved measurement
  o.full = true;
  o.name = "Bo";
  await v.studyStore.reloadStudyMetadata();
  await tick(20);
  assert.equal(v.SS.user(), "bo");
  assert.equal(v.SS.state().held.keyImages, undefined);
  assert.deepEqual(KI.items(), [], "Ana's saved list is not Bo's");
  KI.setItems([...KI.items(), kiRef(sop.ct2, ser.ct)]);
  v.SS.changed();
  await v.SS.save();
  const bos = kosObjects(v).filter((k) => !anaKos.includes(k));
  assert.equal(bos.length, 1);
  const text = JSON.stringify(bos[0].dataset);
  assert.ok(text.includes(sop.ct2) && !text.includes(sop.ct1), "only Bo's image");
  assert.deepEqual(markerOfObj(bos[0]).supersedes, [], "Ana's KOS is not superseded");
  v.close();
});

// Re-review X (RR9): the same for a report Ana saved in this session.
test("RR9: a report Ana saved in this session is neither shown as Bo's nor stored or superseded under his name", async () => {
  const sop = SOP();
  const ser = SER();
  const o = hostViewerOpts("Ana Lee");
  const v = await viewer({ sink: o.sink, identity: o.identity, identityApi: o.identityApi });
  const view = fakeReportView(v);
  v.SS.register(v.SS.reportPart(view));
  await tick(20);
  view.findings = "Ana's saved findings";
  v.SS.changed();
  await v.SS.save();
  const anaSr = srObjects(v);
  assert.equal(anaSr.length, 1);
  v.add({ id: "m", sop: sop.mr, series: ser.mr });
  o.full = true;
  o.name = "Bo";
  await v.studyStore.reloadStudyMetadata();
  await tick(20);
  assert.equal(v.SS.user(), "bo");
  assert.equal(v.SS.state().held.report, undefined);
  assert.ok(!String(view.findings || "").includes("Ana's"), "Ana's report is not Bo's");
  view.findings = `${view.findings || ""} + Bo`;
  v.SS.changed();
  await v.SS.save();
  const bos = srObjects(v).filter((x) => !anaSr.includes(x));
  assert.equal(bos.length, 1);
  assert.ok(!JSON.stringify(bos[0].dataset).includes("Ana's saved findings"), "Bo's SR holds none of Ana's text");
  assert.deepEqual(markerOfObj(bos[0]).supersedes, [], "Ana's SR is not superseded");
  v.close();
});

test("CR 4903411875: a save whose user changes while it waits stores nothing under the wrong name", async () => {
  const o = hostViewerOpts("Ana");
  let open;
  const gate = new Promise((r) => (open = r));
  const objects = { ...DVObjects, initObjects: async () => { await gate; return DVObjects.initObjects(); } };
  const v = await viewer({ sink: o.sink, identity: o.identity, identityApi: o.identityApi, objects });
  const view = fakeReportView(v);
  v.SS.register(v.SS.reportPart(view));
  await tick(20);
  view.findings = "Ana's";
  v.SS.changed();
  const saving = v.SS.save();
  await tick(5);
  o.name = "Bo";
  await v.studyStore.reloadStudyMetadata(); // the host's identity changes during the save
  await tick(20);
  view.findings = "Bo's";
  v.SS.changed();
  open();
  await saving;
  for (const sr of srObjects(v)) assert.ok(!JSON.stringify(sr.dataset).includes("Bo's"), "Bo's text is never stored as Ana's");
  assert.equal(srObjects(v).length, 0, "that save stores nothing");
  v.close();
});

test("CR a0883d41: a held key image list is never synced with the next user's stored key images", async () => {
  const sop = SOP();
  const ser = SER();
  const o = hostViewerOpts("Ana Lee");
  const KI = fakeKeyImages();
  const v = await viewer({ sink: o.sink, identity: o.identity, identityApi: o.identityApi, keyImages: KI });
  await tick(20);
  await storeKos(v, { user: "Bo", refs: [{ sop: sop.ct2 }], at: "2026-12-12T09:00:00Z" });
  KI.setItems([kiRef(sop.ct1, ser.ct)]);
  v.SS.changed();
  o.full = true;
  o.name = "Bo";
  await v.studyStore.reloadStudyMetadata();
  await tick(20);
  assert.equal(v.SS.state().held.keyImages, "Ana Lee");
  assert.deepEqual(kiSops(KI.items()), [sop.ct1], "only Ana's");
  await v.studyStore.reloadStudyMetadata(); // a later hydrate too
  await tick(20);
  assert.deepEqual(kiSops(KI.items()), [sop.ct1]);
  v.SS.discardHeld();
  assert.deepEqual(kiSops(KI.items()), [sop.ct2], "Bo's own once the hold ends");
  v.close();
});

test("CR 3164b31b: a held report shows its owner's measurement ticks", async () => {
  const sop = SOP();
  const ser = SER();
  const o = hostViewerOpts("Ana Lee");
  const v = await viewer({ sink: o.sink, identity: o.identity, identityApi: o.identityApi });
  const view = fakeReportView(v);
  v.SS.register(v.SS.reportPart(view));
  await tick(20);
  v.add({ id: "a", sop: sop.ct1, series: ser.ct });
  view.findings = "Ana's";
  v.SS.changed();
  o.full = true;
  o.name = "Bo";
  await v.studyStore.reloadStudyMetadata();
  await tick(20);
  assert.equal(v.SS.state().held.report, "Ana Lee");
  assert.deepEqual(view.fields().measurementIds, ["a"], "Ana's tick, not Bo's default");
  v.close();
});

test("CR 1d6cc506: the report's change time is when it was edited (the PDF choice too), not when a draft noticed", async () => {
  const realNow = Date.now;
  let now = 1000;
  Date.now = () => now;
  try {
    const v = await viewer();
    const view = fakeReportView(v);
    view.pdf = false;
    view.wantsPdf = () => view.pdf;
    v.SS.register(v.SS.reportPart(view));
    await tick(20);
    view.findings = "x";
    v.SS.changed();
    now = 5000;
    await v.SS.flushDraft();
    assert.equal(entryOf(v.sink.draft).parts.report.changedAt, 1000, "the edit's time");
    now = 7000;
    view.pdf = true;
    v.SS.changed();
    now = 9000;
    await v.SS.flushDraft();
    assert.equal(entryOf(v.sink.draft).parts.report.changedAt, 7000, "the PDF choice is an edit");
    v.close();
  } finally {
    Date.now = realNow;
  }
});

test("m3: a v1 draft written next to a v2 entry of the same user is merged into it, not dropped", async () => {
  const sop = SOP();
  const ser = SER();
  const v1 = await viewer();
  v1.add({ id: "x", sop: sop.ct1, series: ser.ct });
  v1.add({ id: "z", sop: sop.mr, series: ser.mr });
  await v1.SS.flushDraft();
  const m = entryOf(v1.sink.draft).parts.measurements;
  v1.close();
  const only = (id) => ({ ...m, records: m.records.filter((r) => r.id === id) });
  const draft = { v: 2, users: { ana: { parts: { measurements: only("x") } } }, legacy: { v: 1, user: "Ana", parts: { measurements: only("z") } } };
  const v = await viewer({ sink: fakeSink({ draft }) });
  await tick(20);
  assert.ok(v.record("x") && v.record("z"), "both");
  v.close();
});

test("I4: a name change leaves the previous user's unsaved work in their entry only; the new user gets none of it", async () => {
  const sop = SOP();
  const ser = SER();
  let name = "Ana";
  const identity = { current: () => ({ name }), set: (n) => (name = n) };
  const identityApi = { ensure: async (idn) => { if (idn.current() == null) idn.set("Bo"); const who = identity.current(); return { name: who.name, key: who.name.toLowerCase() }; } };
  const KI = fakeKeyImages();
  const v = await viewer({ identity, identityApi, keyImages: KI });
  const view = fakeReportView(v);
  v.SS.register(v.SS.reportPart(view));
  await tick(20);
  v.add({ id: "y", sop: sop.mr, series: ser.mr });
  KI.setItems([kiRef(sop.ct1, ser.ct)]);
  view.findings = "Ana's findings";
  await v.SS.changeName();
  assert.equal(v.SS.user(), "bo");
  await v.SS.flushDraft();
  const ana = entryOf(v.sink.draft, "ana");
  assert.deepEqual(ana.parts.measurements.records.map((r) => r.id), ["y"]);
  assert.deepEqual(kiSops(ana.parts.keyImages.items), [sop.ct1]);
  assert.equal(ana.parts.report.findings, "Ana's findings");
  assert.equal(entryOf(v.sink.draft, "bo"), null, "nothing of Ana's under Bo");
  assert.ok(!v.record("y") || v.record("y").readOnly, "y is not Bo's");
  assert.deepEqual(KI.items(), []);
  assert.equal(view.findings, "");
  assert.deepEqual(v.SS.state().dirty, { measurements: 0, keyImages: false, report: false });
  await v.SS.save();
  assert.equal(v.sink.calls.length, 0, "Bo saves nothing of Ana's");
  v.close();
});

// A host source without addObjects: the study's metadata never lists what the session saved.
function withoutAddObjects(v) {
  const can = v.source.can.bind(v.source);
  v.source.can = (name) => (name === "addObjects" ? false : can(name));
  return v;
}

test("a host source without addObjects: a save is clean afterwards, and the next one supersedes it (measurements, key images, REG)", async () => {
  const ser = SER();
  const sop = SOP();
  const ki = fakeKeyImages();
  const v = withoutAddObjects(await viewer({ keyImages: ki }));
  v.sink.capabilities.add("reg");
  v.add({ id: "a", sop: sop.ct1, series: ser.ct });
  await v.SS.save();
  const g1 = v.sink.calls[0].objects.find((o) => o.kind === "gsps");
  assert.ok(!v.entry.metadata.series.some((s) => s.instances.some((i) => i.SOPInstanceUID === g1.sopInstanceUid)), "not in the metadata");
  assert.deepEqual(v.SS.state().dirty, { measurements: 0, keyImages: false, report: false }, "clean after the save");
  await v.SS.save();
  assert.equal(v.sink.calls.length, 1, "nothing written again");

  // An edit: the new GSPS supersedes this session's, which the metadata doesn't list.
  v.store.update("a", { points: [[2, 2], [5, 5]] });
  await v.SS.save();
  const g2 = v.sink.calls[1].objects[0];
  assert.deepEqual(markerOfObj(g2).supersedes, [g1.sopInstanceUid]);
  assert.equal(v.SS.state().dirty.measurements, 0);
  // Deleting it: a tombstone over the session's last one.
  v.store.remove("a");
  assert.equal(v.SS.state().dirty.measurements, 1);
  await v.SS.save();
  const tomb = v.sink.calls[2].objects[0];
  assert.equal(markerOfObj(tomb).empty, true);
  assert.deepEqual(markerOfObj(tomb).supersedes, [g2.sopInstanceUid]);
  assert.equal(v.SS.state().dirty.measurements, 0);

  // Key images: the second KOS supersedes the first; an emptied list tombstones the session's last KOS.
  ki.setItems([kiRef(sop.ct1, ser.ct)]);
  await v.SS.save();
  const k1 = kosObjects(v).at(-1);
  assert.equal(v.SS.state().dirty.keyImages, false);
  ki.setItems([kiRef(sop.ct1, ser.ct), kiRef(sop.ct2, ser.ct)]);
  await v.SS.save();
  const k2 = kosObjects(v).at(-1);
  assert.deepEqual(markerOfObj(k2).supersedes, [k1.sopInstanceUid]);
  ki.setItems([]);
  assert.equal(v.SS.state().dirty.keyImages, true);
  await v.SS.save();
  const k3 = kosObjects(v).at(-1);
  assert.equal(markerOfObj(k3).empty, true);
  assert.deepEqual(markerOfObj(k3).supersedes, [k2.sopInstanceUid]);
  assert.equal(v.SS.state().dirty.keyImages, false);

  // REG: the second save of the pair supersedes the session's first.
  assert.equal(await v.SS.storeRegistration(regRecord(5), regInstances()), true);
  const r1 = v.sink.calls.at(-1).objects[0];
  assert.equal(await v.SS.storeRegistration(regRecord(9), regInstances()), true);
  assert.deepEqual(markerOfObj(v.sink.calls.at(-1).objects[0]).supersedes, [r1.sopInstanceUid]);
  v.close();
});

test("a Save-state refresh does not read the private blocks of unchanged metadata again; a reload does", async () => {
  const PT = globalThis.DVPrivateTags;
  const real = PT.privateText;
  let reads = 0;
  PT.privateText = (...args) => {
    reads += 1;
    return real(...args);
  };
  try {
    const ki = fakeKeyImages();
    const v = await viewer({ keyImages: ki });
    v.SS.register(v.SS.reportPart(fakeReportView(v)));
    v.add({ id: "a", sop: SOP().ct1, series: SER().ct });
    await v.SS.save();
    v.SS.state();
    reads = 0;
    for (let i = 0; i < 5; i += 1) v.SS.state();
    assert.equal(reads, 0, "unchanged metadata: nothing read again");
    // A reload (a new metadata object, dv:study-metadata-changed): read once more, then cached again.
    await v.studyStore.reloadStudyMetadata();
    await tick(20);
    v.SS.state();
    assert.ok(reads > 0, "the reloaded metadata is read");
    reads = 0;
    v.SS.state();
    assert.equal(reads, 0);
    v.close();
  } finally {
    PT.privateText = real;
  }
});

test("latestOwn on a 3000-instance study: the first call scans, a repeat is cached (perf guard)", () => {
  const C = DVObjects;
  const series = [];
  for (let s = 0; s < 6; s += 1) {
    const uid = `2.25.77${s}`;
    series.push({ SeriesInstanceUID: uid, instances: Array.from({ length: 500 }, (_, i) => ({ SOPInstanceUID: `${uid}.${i + 1}`, SOPClassUID: "1.2.840.10008.5.1.4.1.1.2", InstanceNumber: i + 1, Rows: 512, Columns: 512, PatientName: "SYNTHETIC^ALPHA", ImageType: "ORIGINAL\\PRIMARY\\AXIAL", "00090010": { vr: "LO", Value: ["OTHER VENDOR"] } })) });
  }
  const own = { SOPInstanceUID: "2.25.9001", InstanceNumber: 1, "00990020": { vr: "LO", Value: ["DCMNORM VIEWER"] }, "00992011": { vr: "UT", Value: [JSON.stringify({ v: 1, user: "ana", set: "kos", supersedes: [], savedAt: "2026-12-12T00:00:00Z" })] } };
  series.push({ SeriesInstanceUID: "2.25.9000", instances: [own] });
  const md = { series };
  let t = process.hrtime.bigint();
  assert.deepEqual(C.latestOwn(md, "ana", "kos").map((o) => o.sop), ["2.25.9001"]);
  const first = Number(process.hrtime.bigint() - t) / 1e6;
  t = process.hrtime.bigint();
  for (let i = 0; i < 100; i += 1) C.latestOwn(md, "ana", "kos");
  const repeat = Number(process.hrtime.bigint() - t) / 1e6 / 100;
  assert.ok(first < 500, `first scan ${first.toFixed(1)} ms`);
  assert.ok(repeat < 1, `a repeat ${repeat.toFixed(3)} ms`);
  // A change in place (an instance added to a series) is seen.
  series[6].instances.push({ ...own, SOPInstanceUID: "2.25.9002", InstanceNumber: 2, "00992011": { vr: "UT", Value: [JSON.stringify({ v: 1, user: "ana", set: "kos", supersedes: ["2.25.9001"], savedAt: "2026-12-13T00:00:00Z" })] } });
  assert.deepEqual(C.latestOwn(md, "ana", "kos").map((o) => o.sop), ["2.25.9002"]);
});

// Re-review T: a dirty key image list whose draft() throws is held (or the change refused), never reset and lost.
function throwingTitle(KI) {
  const title = KI.title;
  KI.failTitle = false;
  KI.title = () => {
    if (KI.failTitle) throw new Error("the host's key image API failed");
    return title();
  };
  return KI;
}

test("T: the only dirty part's draft() throws at a host user change: it is held, without a frozen copy", async () => {
  const sop = SOP();
  const ser = SER();
  const o = hostViewerOpts("Ana Lee");
  const KI = throwingTitle(fakeKeyImages());
  const v = await viewer({ sink: o.sink, identity: o.identity, identityApi: o.identityApi, keyImages: KI });
  await tick(20);
  KI.setItems([kiRef(sop.ct1, ser.ct)]);
  v.SS.changed();
  await v.SS.flushDraft();
  KI.failTitle = true;
  o.name = "Bo";
  await v.studyStore.reloadStudyMetadata();
  await tick(20);
  assert.equal(v.SS.user(), "bo");
  assert.equal(v.SS.state().held.keyImages, "Ana Lee", "held for Ana");
  assert.deepEqual(kiSops(KI.items()), [sop.ct1], "her list stays on the page");
  assert.match(v.status.at(-1), /held for Ana Lee/);
  // A later draft write of Bo's writes nothing for the hold (no frozen copy) and does not end it.
  KI.failTitle = false;
  v.add({ id: "b", sop: sop.mr, series: ser.mr });
  await v.SS.flushDraft();
  assert.equal(v.SS.state().held.keyImages, "Ana Lee", "still held");
  // Bo's save never stores her list.
  await v.SS.save();
  assert.equal(kosObjects(v).length, 0);
  assert.equal(v.SS.discardHeld(["keyImages"]), true, "Discard ends it");
  assert.deepEqual(KI.items(), []);
  v.close();
});

test("T: a part whose draft() throws while the other parts are written is held; the owner's return ends the hold", async () => {
  const sop = SOP();
  const ser = SER();
  const o = hostViewerOpts("Ana Lee");
  const KI = throwingTitle(fakeKeyImages());
  const v = await viewer({ sink: o.sink, identity: o.identity, identityApi: o.identityApi, keyImages: KI });
  await tick(20);
  KI.setItems([kiRef(sop.ct1, ser.ct)]);
  v.add({ id: "a", sop: sop.mr, series: ser.mr });
  v.SS.changed();
  await v.SS.flushDraft();
  KI.failTitle = true;
  o.name = "Bo";
  await v.studyStore.reloadStudyMetadata();
  await tick(20);
  assert.equal(v.SS.user(), "bo");
  const ana = entryOf(o.sink.draft, "ana lee");
  assert.ok(ana && ana.parts.measurements, "her measurements are in her draft");
  assert.equal(v.SS.state().held.keyImages, "Ana Lee", "her key images are held");
  assert.deepEqual(kiSops(KI.items()), [sop.ct1]);
  KI.failTitle = false;
  o.name = "Ana Lee";
  await v.studyStore.reloadStudyMetadata();
  await tick(20);
  assert.equal(v.SS.user(), "ana lee");
  assert.equal(v.SS.state().held.keyImages, undefined, "the hold ends");
  assert.deepEqual(kiSops(KI.items()), [sop.ct1], "her list, as it was");
  v.close();
});

test("T: Change... is refused when a dirty part's draft() throws", async () => {
  const sop = SOP();
  const ser = SER();
  const KI = throwingTitle(fakeKeyImages());
  let name = "Ana";
  const v = await viewer({
    identity: { current: () => ({ name }), set: (n) => (name = n) },
    identityApi: { ensure: async (idn) => { idn.set("Bo"); return { name: "Bo", key: "bo" }; } },
    keyImages: KI,
  });
  await tick(20);
  KI.setItems([kiRef(sop.ct1, ser.ct)]);
  v.SS.changed();
  await v.SS.flushDraft();
  KI.failTitle = true;
  await v.SS.changeName();
  assert.equal(v.SS.user(), "ana", "not changed");
  assert.match(v.status.at(-1), /not changed/);
  assert.deepEqual(kiSops(KI.items()), [sop.ct1]);
  v.close();
});

// CodeRabbit 4905333586: a part held without a copy comes back with its owner while its draft() still throws: her live
// fields are newer than her stored draft, and the adoption of that draft never puts the older copy over them.
test("CR 4905333586: an owner back while her copy-less held part's draft() still throws keeps her newer fields", async () => {
  const sop = SOP();
  const ser = SER();
  const o = hostViewerOpts("Ana Lee");
  const KI = throwingTitle(fakeKeyImages());
  const v = await viewer({ sink: o.sink, identity: o.identity, identityApi: o.identityApi, keyImages: KI });
  await tick(20);
  KI.setItems([kiRef(sop.ct1, ser.ct)]); // A, in her draft
  v.SS.changed();
  await v.SS.flushDraft();
  assert.deepEqual(kiSops(entryOf(o.sink.draft, "ana lee").parts.keyImages.items), [sop.ct1]);
  KI.setItems([kiRef(sop.ct2, ser.ct)]); // B, on the page only
  KI.failTitle = true;
  o.name = "Bo";
  await v.studyStore.reloadStudyMetadata();
  await tick(20);
  assert.equal(v.SS.state().held.keyImages, "Ana Lee");
  o.name = "Ana Lee"; // back while the title still fails
  await v.studyStore.reloadStudyMetadata();
  await tick(20);
  assert.equal(v.SS.user(), "ana lee");
  assert.deepEqual(kiSops(KI.items()), [sop.ct2], "B stays: her older draft A is not put over it");
  v.close();
});

// CodeRabbit 4905333577: a report held without a copy keeps its owner's ticks while her records leave.
test("CR 4905333577: a copy-less held report keeps the owner's resolved ticks", async () => {
  const sop = SOP();
  const ser = SER();
  const o = hostViewerOpts("Ana Lee");
  const v = await viewer({ sink: o.sink, identity: o.identity, identityApi: o.identityApi });
  const view = fakeReportView(v);
  let failPdf = false;
  view.wantsPdf = () => {
    if (failPdf) throw new Error("the host's report API failed");
    return false;
  };
  v.SS.register(v.SS.reportPart(view));
  await tick(20);
  v.add({ id: "a", sop: sop.ct1, series: ser.ct });
  view.findings = "Ana's";
  v.SS.changed();
  await v.SS.flushDraft();
  failPdf = true;
  o.name = "Bo";
  await v.studyStore.reloadStudyMetadata();
  await tick(20);
  assert.equal(v.SS.user(), "bo");
  assert.ok(entryOf(o.sink.draft, "ana lee").parts.measurements, "her measurements were written");
  assert.equal(v.SS.state().held.report, "Ana Lee", "held without a copy");
  assert.deepEqual(view.fields().measurementIds, ["a"], "her tick, not the next user's default");
  v.close();
});

// ---- Draft edge cases (review T2, T3, C1, C2, C3) ----

test("T2: a report whose dirty() and draft() both throw at a host user change is held, not reset", async () => {
  const o = hostViewerOpts("Ana Lee");
  const v = await viewer({ sink: o.sink, identity: o.identity, identityApi: o.identityApi });
  const view = fakeReportView(v);
  const fields = view.fields;
  let fail = false;
  view.fields = () => {
    if (fail) throw new Error("the host's report API failed");
    return fields();
  };
  v.SS.register(v.SS.reportPart(view));
  await tick(20);
  view.findings = "Ana's";
  v.SS.changed();
  await v.SS.flushDraft();
  fail = true;
  o.name = "Bo";
  await v.studyStore.reloadStudyMetadata();
  await tick(20);
  assert.equal(v.SS.user(), "bo");
  assert.equal(v.SS.state().held.report, "Ana Lee", "held: an error is not clean");
  assert.equal(view.findings, "Ana's", "her text stays");
  v.close();
});

test("T3: while a part's draft() throws, draft writes keep its last stored copy", async () => {
  const sop = SOP();
  const ser = SER();
  const KI = throwingTitle(fakeKeyImages());
  const v = await viewer({ keyImages: KI });
  await tick(20);
  KI.setItems([kiRef(sop.ct1, ser.ct)]);
  v.SS.changed();
  await v.SS.flushDraft();
  KI.setItems([kiRef(sop.ct2, ser.ct)]);
  KI.failTitle = true;
  v.SS.changed();
  await v.SS.flushDraft(); // the only dirty part fails: the entry is not removed
  assert.deepEqual(kiSops(entryOf(v.sink.draft, "ana").parts.keyImages.items), [sop.ct1], "A kept (alone)");
  v.add({ id: "m", sop: sop.mr, series: ser.mr });
  await v.SS.flushDraft(); // another part written
  const e = entryOf(v.sink.draft, "ana");
  assert.ok(e.parts.measurements);
  assert.deepEqual(kiSops(e.parts.keyImages.items), [sop.ct1], "A kept (with the others)");
  KI.failTitle = false;
  v.SS.changed();
  await v.SS.flushDraft();
  assert.deepEqual(kiSops(entryOf(v.sink.draft, "ana").parts.keyImages.items), [sop.ct2], "B once it can be made");
  v.close();
});

test("C1: a carried-over stale copy does not count as kept: the newer fields are held, the old copy stays in her draft", async () => {
  const sop = SOP();
  const ser = SER();
  const o = hostViewerOpts("Ana Lee");
  const KI = throwingTitle(fakeKeyImages());
  const v = await viewer({ sink: o.sink, identity: o.identity, identityApi: o.identityApi, keyImages: KI });
  await tick(20);
  KI.setItems([kiRef(sop.ct1, ser.ct)]);
  v.SS.changed();
  await v.SS.flushDraft();
  KI.setItems([kiRef(sop.ct2, ser.ct)]);
  v.add({ id: "m", sop: sop.mr, series: ser.mr });
  KI.failTitle = true;
  o.name = "Bo";
  await v.studyStore.reloadStudyMetadata();
  await tick(20);
  assert.equal(v.SS.user(), "bo");
  assert.equal(v.SS.state().held.keyImages, "Ana Lee", "B held");
  assert.deepEqual(kiSops(KI.items()), [sop.ct2]);
  const ana = entryOf(o.sink.draft, "ana lee");
  assert.ok(ana.parts.measurements);
  assert.deepEqual(kiSops(ana.parts.keyImages.items), [sop.ct1], "A stays in her draft");
  v.close();
});

test("C2: a copy-less held report with the default ticks goes back to the default selection on the owner's return", async () => {
  const sop = SOP();
  const ser = SER();
  const o = hostViewerOpts("Ana Lee");
  const v = await viewer({ sink: o.sink, identity: o.identity, identityApi: o.identityApi });
  const view = fakeReportView(v);
  let failPdf = false;
  view.wantsPdf = () => {
    if (failPdf) throw new Error("the host's report API failed");
    return false;
  };
  v.SS.register(v.SS.reportPart(view));
  await tick(20);
  v.add({ id: "a", sop: sop.ct1, series: ser.ct });
  view.findings = "Ana's";
  v.SS.changed();
  await v.SS.flushDraft();
  failPdf = true;
  o.name = "Bo";
  await v.studyStore.reloadStudyMetadata();
  await tick(20);
  assert.deepEqual(view.fields().measurementIds, ["a"]);
  failPdf = false;
  o.name = "Ana Lee";
  await v.studyStore.reloadStudyMetadata();
  await tick(20);
  assert.equal(v.SS.user(), "ana lee");
  v.add({ id: "b", sop: sop.ct2, series: ser.ct });
  const f = view.fields();
  assert.equal(f.chosen, false, "the default selection again");
  assert.ok(f.measurementIds.includes("b"), "a measurement added after the return is ticked by default");
  v.close();
});

test("C3: a copy-less part whose draft() works again on return is merged with a newer stored copy", async () => {
  const sop = SOP();
  const ser = SER();
  const o = hostViewerOpts("Ana Lee");
  const KI = throwingTitle(fakeKeyImages());
  const v = await viewer({ sink: o.sink, identity: o.identity, identityApi: o.identityApi, keyImages: KI });
  await tick(20);
  KI.setItems([kiRef(sop.ct1, ser.ct)]);
  v.SS.changed();
  await v.SS.flushDraft();
  KI.setItems([kiRef(sop.ct2, ser.ct)]);
  KI.failTitle = true;
  o.name = "Bo";
  await v.studyStore.reloadStudyMetadata();
  await tick(20);
  assert.equal(v.SS.state().held.keyImages, "Ana Lee");
  // Another tab of hers writes newer work meanwhile.
  const d = JSON.parse(JSON.stringify(o.sink.draft));
  d.users["ana lee"].parts.keyImages.items = [kiRef(sop.mr, ser.mr)];
  d.users["ana lee"].changedAt = Date.now() + 1000;
  o.sink.draft = d;
  KI.failTitle = false;
  o.name = "Ana Lee";
  await v.studyStore.reloadStudyMetadata();
  await tick(20);
  assert.equal(v.SS.user(), "ana lee");
  assert.deepEqual(kiSops(KI.items()).sort(), [sop.ct2, sop.mr].sort(), "B and the other tab's C, merged");
  v.close();
});

// ---- More than 200 key images (CodeRabbit 4903411864, owner ruling): never truncated, a save refused until <= 200 ----

// The key image API over the real item store (its set() is where a cap could drop items).
function realItemKeyImages() {
  const KI = fakeKeyImages();
  const s = RealKeyImages.createItemStore();
  KI.items = () => s.items();
  KI.setItems = (list) => s.set(list);
  return KI;
}

test("4903411864: a merge over 200 key images keeps every one in the list and the draft, and a save is refused until <= 200", async () => {
  const sop = SOP();
  const ser = SER();
  const many = Array.from({ length: 200 }, (_, i) => kiRef(sop.ct1, ser.ct, i + 1));
  const draft = { v: 2, users: {
    "": { parts: { keyImages: { items: many, title: null, base: null } }, changedAt: 1 },
    ana: { parts: { keyImages: { items: [kiRef(sop.ct2, ser.ct)], title: null, base: null } }, changedAt: 2 },
  } };
  const KI = realItemKeyImages();
  const v = await viewer({ sink: fakeSink({ draft }), keyImages: KI });
  await tick(20);
  assert.equal(KI.items().length, 201, "nothing dropped");
  await v.SS.flushDraft();
  assert.equal(entryOf(v.sink.draft, "ana").parts.keyImages.items.length, 201, "her entry is never a truncated list");
  assert.ok(v.status.some((t) => /201 key images/.test(t) && /200/.test(t)), "the status line says so");
  await v.SS.save();
  assert.equal(kosObjects(v).length, 0, "no KOS while over the limit");
  assert.match(v.status.at(-1), /201 key images/);
  KI.setItems(KI.items().slice(1));
  v.SS.changed();
  await v.SS.save();
  assert.equal(kosObjects(v).length, 1, "saved once at most 200");
  v.close();
});

// ---- Two tabs on one study (CodeRabbit 4903411873, owner ruling): the draft's read-modify-write runs under a Web Lock ----

test("4903411873: two tabs of different users writing at once both keep their entries (one Web Lock per draft key)", async () => {
  const sop = SOP();
  const ser = SER();
  const { shared, sinkFor } = sharedDrafts();
  const locks = fakeLocks(shared);
  const ana = await viewer({ sink: sinkFor(), identity: { current: () => ({ name: "Ana" }) }, locks });
  const bo = await viewer({ sink: sinkFor(), identity: { current: () => ({ name: "Bo" }) }, locks });
  await tick(20);
  shared.inside.length = 0; // from here on: only the draft writes' own reads and writes
  ana.add({ id: "a", sop: sop.ct1, series: ser.ct });
  bo.add({ id: "b", sop: sop.mr, series: ser.mr });
  await Promise.all([ana.SS.flushDraft(), bo.SS.flushDraft()]);
  await tick(30);
  await Promise.all([ana.SS.flushDraft(), bo.SS.flushDraft()]);
  assert.ok(entryOf(shared.draft, "ana"), "Ana's entry");
  assert.ok(entryOf(shared.draft, "bo"), "Bo's entry");
  assert.ok(locks.requests.length > 0);
  for (const r of locks.requests) assert.deepEqual(r, { name: `dv-draft-v2:${F.STUDY_A1}`, mode: "exclusive" });
  assert.ok(shared.inside.length >= 4, `every flush read and wrote (${shared.inside.length} calls)`);
  assert.ok(shared.inside.every(Boolean), "every read and write of the flushes ran inside the lock");
  ana.close();
  bo.close();
});

test("4903411873: two tabs of the same user lose neither tab's records; a record one tab removes stays removed", async () => {
  const sop = SOP();
  const ser = SER();
  const { shared, sinkFor } = sharedDrafts();
  const locks = fakeLocks(shared);
  const t1 = await viewer({ sink: sinkFor(), locks });
  const t2 = await viewer({ sink: sinkFor(), locks });
  await tick(20);
  const ids = () => (entryOf(shared.draft, "ana").parts.measurements.records || []).map((r) => r.id).sort();
  t1.add({ id: "a", sop: sop.ct1, series: ser.ct });
  await t1.SS.flushDraft();
  t2.add({ id: "b", sop: sop.mr, series: ser.mr });
  await t2.SS.flushDraft();
  assert.deepEqual(ids(), ["a", "b"], "tab 2 kept tab 1's record");
  t1.add({ id: "c", sop: sop.ct2, series: ser.ct });
  await t1.SS.flushDraft();
  assert.deepEqual(ids(), ["a", "b", "c"], "tab 1 kept tab 2's record");
  t1.store.remove("a");
  await t1.SS.flushDraft();
  assert.deepEqual(ids(), ["b", "c"], "a removed in tab 1 stays removed");
  t1.close();
  t2.close();
});

test("without navigator.locks a draft write is made as before (no lock)", async () => {
  const sop = SOP();
  const ser = SER();
  const v = await viewer({ locks: null });
  await tick(20);
  v.add({ id: "a", sop: sop.ct1, series: ser.ct });
  await v.SS.flushDraft();
  assert.ok(entryOf(v.sink.draft, "ana").parts.measurements);
  v.close();
});

// Review E1 (RR10): a stale part's carried-over copy is not this tab's own: another tab's work in it stays in the draft.
test("RR10: another tab's key image in a carried-over stale copy stays in the draft once this tab's draft() works again", async () => {
  const sop = SOP();
  const ser = SER();
  const { shared, sinkFor } = sharedDrafts();
  const locks = fakeLocks(shared);
  const KI1 = throwingTitle(fakeKeyImages());
  const KI2 = fakeKeyImages();
  const t1 = await viewer({ sink: sinkFor(), locks, keyImages: KI1 });
  const t2 = await viewer({ sink: sinkFor(), locks, keyImages: KI2 });
  await tick(20);
  const items = () => kiSops(entryOf(shared.draft, "ana").parts.keyImages.items).sort();
  KI1.setItems([kiRef(sop.ct1, ser.ct)]); // A
  t1.SS.changed();
  await t1.SS.flushDraft();
  KI2.setItems([kiRef(sop.ct2, ser.ct)]); // X
  t2.SS.changed();
  await t2.SS.flushDraft();
  assert.deepEqual(items(), [sop.ct1, sop.ct2].sort());
  KI1.failTitle = true;
  t1.add({ id: "m", sop: sop.mr, series: ser.mr });
  await t1.SS.flushDraft(); // the stale copy {A, X} is carried over
  assert.deepEqual(items(), [sop.ct1, sop.ct2].sort());
  KI1.failTitle = false;
  t1.SS.changed();
  await t1.SS.flushDraft();
  assert.ok(items().includes(sop.ct2), "tab 2's X stays in the draft");
  t1.close();
  t2.close();
});

// Review E2: a lock that is never granted does not stop the draft: after the timeout it is written without the lock.
test("a Web Lock that is never granted times out and the draft is written unlocked", async () => {
  const sop = SOP();
  const ser = SER();
  {
    const seen = [];
    const locks = {
      request(name, options, fn) {
        seen.push(options);
        return new Promise((resolve, reject) => {
          const s = options.signal;
          if (s && s.aborted) return reject(s.reason);
          if (s) s.addEventListener("abort", () => reject(s.reason));
        }); // never granted
      },
    };
    const v = await viewer({ locks, lockWaitMs: 30 }); // the 10 s, shortened
    await tick(20);
    v.add({ id: "a", sop: sop.ct1, series: ser.ct });
    await v.SS.flushDraft();
    assert.ok(seen.length && seen.every((o) => o.mode === "exclusive" && o.signal), "asked with a signal that ends the wait");
    assert.ok(seen.every((o) => o.signal.aborted), "the wait was ended");
    assert.ok(entryOf(v.sink.draft, "ana").parts.measurements, "written unlocked");
    v.close();
  }
});

// Review E5: a lock request that is refused outright: the draft is written unlocked.
test("a Web Lock request that rejects lets the draft be written unlocked", async () => {
  const sop = SOP();
  const ser = SER();
  const locks = { request: () => Promise.reject(new DOMException("denied", "SecurityError")) };
  const v = await viewer({ locks });
  await tick(20);
  v.add({ id: "a", sop: sop.ct1, series: ser.ct });
  await v.SS.flushDraft();
  assert.ok(entryOf(v.sink.draft, "ana").parts.measurements);
  v.close();
});

// CodeRabbit 4905878436: no AbortSignal.timeout (nor a lock that honours a signal): the wait still ends, and a lock
// granted after the unlocked write never writes again.
test("CR 4905878436: a lock wait ends without AbortSignal.timeout, and a lock granted later does not write twice", async () => {
  const sop = SOP();
  const ser = SER();
  const realTimeout = AbortSignal.timeout;
  AbortSignal.timeout = undefined;
  try {
    const grants = [];
    const waiting = [];
    const locks = {
      request(name, options, fn) {
        // Ignores the signal; granted only when the test says so.
        return new Promise((resolve) => waiting.push(() => {
          grants.push(true);
          resolve(fn({ name }));
        }));
      },
    };
    let writes = 0;
    const sink = fakeSink({ saveDraft: async () => { writes += 1; } });
    const v = await viewer({ sink, locks, lockWaitMs: 20 });
    await tick(20);
    writes = 0;
    v.add({ id: "a", sop: sop.ct1, series: ser.ct });
    await v.SS.flushDraft();
    assert.equal(grants.length, 0, "not held up until the lock comes");
    assert.ok(entryOf(v.sink.draft, "ana").parts.measurements, "written unlocked");
    const after = writes;
    waiting.forEach((grant) => grant());
    await tick(20);
    assert.ok(grants.length >= 1);
    assert.equal(writes, after, "the late lock writes nothing");
    v.close();
  } finally {
    AbortSignal.timeout = realTimeout;
  }
});

// CodeRabbit 4905878453: a record one tab removed is not brought back by another tab's unchanged copy of it.
test("CR 4905878453: a measurement one tab removed stays removed when another tab rewrites its unchanged copy", async () => {
  const sop = SOP();
  const ser = SER();
  const { shared, sinkFor } = sharedDrafts();
  const locks = fakeLocks(shared);
  const t0 = await viewer({ sink: sinkFor(), locks });
  await tick(20);
  t0.add({ id: "x", sop: sop.ct1, series: ser.ct });
  t0.add({ id: "y", sop: sop.mr, series: ser.mr });
  await t0.SS.flushDraft();
  t0.close();
  const ids = () => (entryOf(shared.draft, "ana").parts.measurements.records || []).map((r) => r.id).sort();
  const a = await viewer({ sink: sinkFor(), locks });
  const b = await viewer({ sink: sinkFor(), locks });
  await tick(20);
  assert.ok(a.record("x") && b.record("x"), "both tabs brought x and y in");
  a.store.remove("x");
  await a.SS.flushDraft();
  assert.deepEqual(ids(), ["y"]);
  b.SS.changed();
  await b.SS.flushDraft(); // its unchanged [x, y]
  assert.deepEqual(ids(), ["y"], "b's unchanged x is not written back");
  a.SS.changed();
  await a.SS.flushDraft();
  assert.deepEqual(ids(), ["y"], "a's next write keeps x removed");
  assert.equal(b.record("x"), null, "and b lets go of it: no save of b's brings it back");
  assert.match(b.status.at(-1), /another window/);
  // A real edit in b of what a removes is b's work: kept.
  a.store.remove("y");
  b.store.update("y", { text: "edited" });
  await a.SS.flushDraft();
  await b.SS.flushDraft();
  a.SS.changed();
  await a.SS.flushDraft();
  assert.deepEqual(ids(), ["y"], "an edited y from b is kept (nothing lost)");
  a.close();
  b.close();
});

// CodeRabbit 4905878457: a report conflict seen on every flush keeps the losing version once.
test("CR 4905878457: a losing report version is kept once in previousReport, however often the conflict is merged", async () => {
  const { shared, sinkFor } = sharedDrafts();
  const locks = fakeLocks(shared);
  const a = await viewer({ sink: sinkFor(), locks });
  const b = await viewer({ sink: sinkFor(), locks });
  const va = fakeReportView(a);
  const vb = fakeReportView(b);
  a.SS.register(a.SS.reportPart(va));
  b.SS.register(b.SS.reportPart(vb));
  await tick(20);
  va.findings = "RA";
  a.SS.changed();
  await a.SS.flushDraft();
  await tick(5);
  vb.findings = "RB";
  b.SS.changed();
  await b.SS.flushDraft();
  for (let i = 0; i < 4; i += 1) {
    a.SS.changed();
    await a.SS.flushDraft();
  }
  const e = entryOf(shared.draft, "ana");
  const sigs = (e.previousReport || []).map((r) => `${r.findings}|${r.impression}|${r.changedAt}`);
  assert.equal(new Set(sigs).size, sigs.length, `no version twice: ${JSON.stringify(sigs)}`);
  assert.ok(e.parts.report.findings === "RB" || sigs.some((x) => x.startsWith("RB|")), "RB kept");
  assert.ok(e.parts.report.findings === "RA" || sigs.some((x) => x.startsWith("RA|")), "RA kept");
  a.close();
  b.close();
});

test("CR 4905878453: a key image one tab removed stays removed when another tab rewrites its unchanged list", async () => {
  const sop = SOP();
  const ser = SER();
  const { shared, sinkFor } = sharedDrafts();
  const locks = fakeLocks(shared);
  const K0 = fakeKeyImages();
  const t0 = await viewer({ sink: sinkFor(), locks, keyImages: K0 });
  await tick(20);
  K0.setItems([kiRef(sop.ct1, ser.ct), kiRef(sop.ct2, ser.ct)]);
  t0.SS.changed();
  await t0.SS.flushDraft();
  t0.close();
  const items = () => kiSops(entryOf(shared.draft, "ana").parts.keyImages.items).sort();
  const KA = fakeKeyImages();
  const KB = fakeKeyImages();
  const a = await viewer({ sink: sinkFor(), locks, keyImages: KA });
  const b = await viewer({ sink: sinkFor(), locks, keyImages: KB });
  await tick(20);
  assert.equal(KA.items().length, 2);
  assert.equal(KB.items().length, 2);
  KA.setItems([kiRef(sop.ct2, ser.ct)]);
  a.SS.changed();
  await a.SS.flushDraft();
  b.SS.changed();
  await b.SS.flushDraft();
  a.SS.changed();
  await a.SS.flushDraft();
  assert.deepEqual(items(), [sop.ct2], "ct1 stays removed");
  a.close();
  b.close();
});

// ---- queued: safe on this computer, not at the server yet (docs/viewer-host-contract.md 10.1) -----------------------

const uidsOf = (call) => call.objects.map((o) => o.sopInstanceUid);
const lastUids = (v) => uidsOf(v.sink.calls.at(-1));
const CLEAN = { measurements: 0, keyImages: false, report: false };
// The draft as another session reads it.
const kept = (draft) => (draft ? JSON.parse(JSON.stringify(draft)) : null);

test("queued: counts as saved, is shown as \"Saving...\", and settles on the status", async () => {
  const sink = queueSink();
  const v = await viewer({ sink });
  v.add({ id: "a", sop: SOP().ct1, series: SER().ct });
  const out = await v.SS.save();
  const [sop] = lastUids(v);
  assert.deepEqual([out.stored, out.queued, out.failed], [[], [sop], []]);
  assert.deepEqual(v.SS.state().dirty, CLEAN);
  assert.equal(v.SS.state().queued, 1);
  assert.equal(v.record("a").gsps, sop);
  assert.equal(v.status.at(-1), "Saving 1 object...");
  assert.ok(v.entry.metadata.series.some((s) => s.instances.some((i) => i.SOPInstanceUID === sop)), "in the study at once");
  await v.SS.save();
  assert.equal(sink.calls.length, 1, "not offered again");
  assert.ok(sink.draft, "kept until it is at the server");
  sink.tell(sop, "stored");
  assert.equal(v.SS.state().queued, 0);
  assert.equal(v.status.at(-1), "Saved 1 object");
  await v.SS.flushDraft();
  assert.equal(sink.draft, null);
  sink.tell(sop, "stored"); // twice, and an older one after it
  sink.tell(sop, "failed", "too late");
  assert.deepEqual([v.SS.state().dirty, v.status.at(-1)], [CLEAN, "Saved 1 object"]);
  v.close();
  assert.equal(sink.listeners.size, 0);
});

test("two saves right after each other: the line says \"Saving...\" until the last object is there, and no longer", async () => {
  const v = await withParts();
  const { sink } = v;
  // The first object arrives while the second save runs, the second one while that save waits for its draft.
  v.add({ id: "a", sop: SOP().ct1, series: SER().ct });
  await v.SS.save();
  const [first] = lastUids(v);
  assert.equal(v.status.at(-1), "Saving 1 object...");
  v.add({ id: "b", sop: SOP().mr, series: SER().mr });
  const { saveDraft } = sink;
  let write;
  const held = new Promise((resolve) => (write = resolve));
  sink.before = () => {
    sink.tell(first, "stored");
    sink.saveDraft = (...args) => held.then(() => saveDraft.apply(sink, args));
  };
  const saving = v.SS.save();
  await tick(50);
  assert.deepEqual([v.SS.state().saving, v.SS.state().queued], [true, 1]);
  sink.tell(lastUids(v)[0], "stored");
  assert.equal(v.status.at(-1), "Saving 1 object...", "the save isn't done");
  write();
  await saving;
  assert.equal(v.SS.state().queued, 0);
  assert.equal(v.status.at(-1), "Saved 1 object");
  v.close();
});

test("the object of one save arrives while the next save runs: nothing is called saved before that one is done", async () => {
  const v = await withParts();
  v.add({ id: "a", sop: SOP().ct1, series: SER().ct });
  await v.SS.save();
  const [sop] = lastUids(v);
  v.add({ id: "b", sop: SOP().mr, series: SER().mr });
  const saving = v.SS.save();
  v.sink.tell(sop, "stored");
  assert.notEqual(v.status.at(-1), "Saved 1 object", "a save is running");
  await saving;
  assert.equal(v.status.at(-1), "Saving 1 object...", "the second one's");
  assert.equal(v.SS.state().queued, 1);
  v.sink.tell(lastUids(v)[0], "stored");
  assert.equal(v.status.at(-1), "Saved 2 objects");
  v.close();
});

test("a study reopened with work on its way: the line says so until the host says it is stored, and never before", async () => {
  const v = await withParts();
  v.add({ id: "a", sop: SOP().ct1, series: SER().ct });
  await v.SS.save();
  const { objects } = v.sink.calls.at(-1);
  const [sop] = lastUids(v);
  await v.SS.flushDraft();
  const draft = kept(v.sink.draft);
  v.close();

  const w = await withParts({ sink: queueSink({ draft: kept(draft) }) });
  assert.equal(w.status.at(-1), "Saving 1 object...");
  await w.studyStore.reloadStudyMetadata();
  await tick(20);
  assert.equal(w.status.at(-1), "Saving 1 object...", "the viewer's own copy of it says nothing");
  w.sink.tell(sop, "stored");
  assert.equal(w.status.at(-1), "Saved 1 object");
  w.close();

  const x = await withParts({ sink: queueSink({ draft: kept(draft) }) });
  x.sink.tell(sop, "failed", "no room");
  assert.match(x.status.at(-1), /^Not saved: .*no room/);
  x.close();

  // Listed, which with onStatus doesn't say that it is at the server.
  const y = await withParts({ sink: queueSink({ draft: kept(draft) }), preload: objects });
  assert.ok(!y.status.some((line) => /saved|Saving/i.test(line)), JSON.stringify(y.status));
  y.sink.tell(sop, "stored");
  assert.equal(y.status.at(-1), "Saved 1 object");
  y.close();
});

// Every way to the sink: what makes the work, and which dirty it shows as when it fails later.
const WAYS = {
  "measurements": { make: (v) => (v.add({ id: "a", sop: SOP().ct1, series: SER().ct }), v.SS.save()), dirty: { ...CLEAN, measurements: 1 } },
  "key images": { make: (v) => (v.ki.setItems([kiRef(SOP().ct1, SER().ct)]), v.SS.save()), dirty: { ...CLEAN, keyImages: true } },
  "a report and its PDF": { make: (v) => (Object.assign(v.view, { findings: "Two nodules.", pdf: true }), v.SS.save({ only: ["report"] })), dirty: { ...CLEAN, report: true }, n: 2 },
  "a saved image": { make: (v) => v.SS.saveImage({ captureRgb: async () => shot() }), dirty: { ...CLEAN, objects: 1 } },
  "a registration": { make: (v) => v.SS.storeRegistration(regRecord(5), regInstances()), dirty: { ...CLEAN, objects: 1 } },
  "a host's object": {
    make: async (v) => {
      const md = await v.read();
      const built = DVObjects.buildSecondaryCapture({ facts: DVObjects.studyFacts({ StudyInstanceUID: F.STUDY_A1, ...md.series[0], ...md.series[0].instances[0] }), metadata: md, ...shot(), by: "Ana", user: "ana", now: new Date() });
      return v.SS.storeObjects([built]);
    },
    dirty: { ...CLEAN, objects: 1 },
  },
};

for (const [name, way] of Object.entries(WAYS)) {
  test(`queued, then failed: ${name} - unsaved again with the reason, in the draft, and Save sends the same objects`, async () => {
    const v = await withParts();
    const { sink } = v;
    await way.make(v);
    const sops = lastUids(v);
    assert.equal(sops.length, way.n || 1);
    assert.equal(v.SS.state().queued, sops.length);
    assert.deepEqual(v.SS.state().dirty, CLEAN);
    for (const sop of sops) sink.tell(sop, "failed", "the server refused it");
    const st = v.SS.state();
    assert.deepEqual([st.queued, st.dirty], [0, way.dirty]);
    assert.match(v.status.at(-1), /^Not saved: .*the server refused it/);
    assert.deepEqual(st.failures.map((f) => f.error), sops.map(() => "the server refused it"));
    await v.SS.flushDraft();
    assert.equal(entryOf(sink.draft).outbox.length, sops.length, "in the draft");
    const calls = sink.calls.length;
    const again = await v.SS.save();
    assert.equal(sink.calls.length, calls + 1);
    assert.deepEqual(lastUids(v), sops, "the same objects, not others beside them");
    assert.deepEqual([again.queued, v.SS.state().dirty], [sops, CLEAN]);
    for (const sop of sops) sink.tell(sop, "stored");
    await v.SS.flushDraft();
    assert.deepEqual([sink.draft, v.SS.state().queued], [null, 0]);
    v.close();
  });

  test(`queued when the viewer closes: ${name} - still on its way when the study is opened without it, Save sends it again; done with when it is listed (no onStatus)`, async () => {
    const v = await withParts();
    await way.make(v);
    const objects = v.sink.calls.at(-1).objects;
    await v.SS.flushDraft();
    const draft = kept(v.sink.draft);
    v.close();

    const w = await withParts({ sink: queueSink({ draft: kept(draft) }) });
    const sops = objects.map((o) => o.sopInstanceUid);
    assert.deepEqual([w.SS.state().dirty, w.SS.state().queued], [CLEAN, sops.length], "the host has it: nothing says it failed");
    assert.equal(w.SS.unsavedText(), "");
    assert.ok(sops.every((sop) => w.entry.metadata.series.some((s) => s.instances.some((i) => i.SOPInstanceUID === sop))), "shown meanwhile");
    await w.SS.save(); // the host may have lost it: the reader can send it again
    assert.deepEqual(lastUids(w), sops);
    await w.SS.save();
    assert.equal(w.sink.calls.length, 1, "once");
    w.close();

    const y = await withParts({ sink: queueSink({ draft: kept(draft) }) });
    for (const sop of sops) y.sink.tell(sop, "failed", "the server refused it");
    assert.deepEqual([y.SS.state().dirty, y.SS.state().queued], [way.dirty, 0]);
    assert.match(y.status.at(-1), /^Not saved: .*the server refused it/);
    y.close();

    const x = await withParts({ sink: queueSink({ draft: kept(draft), status: false }), preload: objects });
    assert.deepEqual([x.SS.state().dirty, x.SS.state().queued], [CLEAN, 0]);
    await x.SS.flushDraft();
    assert.equal(x.sink.draft, null);
    x.close();
  });
}

test("a status that comes before store() has answered counts, the last word being stored", async () => {
  const v = await viewer({ sink: queueSink() });
  const { sink } = v;
  sink.before = (objects) => objects.forEach((o) => sink.tell(o.sopInstanceUid, "stored"));
  v.add({ id: "a", sop: SOP().ct1, series: SER().ct });
  const out = await v.SS.save();
  assert.deepEqual([out.stored, out.queued, v.SS.state().queued], [lastUids(v), undefined, 0]);
  sink.before = (objects) => objects.forEach((o) => sink.tell(o.sopInstanceUid, "failed", "no room"));
  v.add({ id: "b", sop: SOP().mr, series: SER().mr });
  await v.SS.save();
  assert.deepEqual([v.SS.state().queued, v.SS.state().dirty.measurements], [0, 1]);
  assert.match(v.status.at(-1), /^Not saved: .*no room/);
  sink.tell(lastUids(v)[0], "stored"); // it got there after all
  assert.deepEqual(v.SS.state().dirty, CLEAN);
  v.close();
});

test("a measurement changed after it was queued: what storage reports is the older one, and the next save replaces it", async () => {
  const v = await viewer({ sink: queueSink() });
  const { sink } = v;
  sink.queues = () => false;
  v.add({ id: "a", sop: SOP().ct1, series: SER().ct });
  await v.SS.save();
  const [first] = lastUids(v);
  sink.queues = () => true;
  v.store.update("a", { points: [[2, 2], [8, 8]] });
  await v.SS.save();
  const [queued] = lastUids(v);
  v.store.update("a", { points: [[3, 3], [7, 7]] });
  await v.studyStore.reloadStudyMetadata(); // the storage lists the queued one now
  await tick(20);
  assert.deepEqual(v.record("a").points, [[3, 3], [7, 7]], "the reader's change stays");
  assert.equal(v.SS.state().dirty.measurements, 1);
  sink.tell(queued, "failed", "lost");
  assert.deepEqual(v.record("a").points, [[3, 3], [7, 7]]);
  assert.equal(v.SS.state().dirty.measurements, 1, "one change, not two");
  await v.SS.save();
  assert.equal(sink.calls.at(-1).objects.length, 1, "the failed one has been replaced");
  assert.deepEqual(markerOfObj(sink.calls.at(-1).objects[0]).supersedes.sort(), [first, queued].sort(), "and so is what it replaced itself");
  assert.deepEqual(v.SS.state().dirty, CLEAN);
  sink.tell(queued, "failed", "again");
  assert.deepEqual(v.SS.state().dirty, CLEAN);
  v.close();
});

test("a deletion that was queued and failed is sent again; deferred groups are queued in their own call", async () => {
  const v = await viewer({ sink: queueSink() });
  v.add({ id: "a", sop: SOP().ct1, series: SER().ct });
  await v.SS.save();
  v.sink.tell(lastUids(v)[0], "stored");
  v.store.remove("a");
  await v.SS.save();
  const [tomb] = lastUids(v);
  assert.deepEqual(v.SS.state().dirty, CLEAN);
  v.sink.tell(tomb, "failed", "no");
  assert.deepEqual(v.SS.state().dirty, { ...CLEAN, measurements: 1 });
  await v.SS.save();
  assert.deepEqual(lastUids(v), [tomb]);
  assert.deepEqual(v.sink.calls.at(-1).opts.supersedes.length, 1);
  v.close();

  const { v: w, calls } = await spanningSetup();
  const queue = queueSink();
  w.sink.store = async (objects, o) => (w.sink.calls.push({ objects, opts: o }), { stored: [], queued: objects.map((x) => x.sopInstanceUid), failed: [] });
  assert.ok(queue);
  await w.SS.save();
  assert.equal(w.sink.calls.length, calls + 2, "the deferred group follows what was queued");
  assert.deepEqual([w.SS.state().queued, w.SS.state().dirty.measurements], [2, 0]);
  w.close();
});

test("only the part that is saved is sent again, and a report edited after it was queued replaces the queued one", async () => {
  const v = await withParts();
  const { sink, view } = v;
  v.add({ id: "a", sop: SOP().ct1, series: SER().ct });
  view.findings = "One.";
  await v.SS.save();
  const sops = lastUids(v);
  for (const sop of sops) sink.tell(sop, "failed", "no");
  view.findings = "Two.";
  await v.SS.save({ only: ["report"] });
  const [sr] = sink.calls.at(-1).objects;
  assert.equal(sink.calls.at(-1).objects.length, 1);
  assert.deepEqual(markerOfObj(sr).supersedes, [sink.calls[0].objects.find((o) => o.kind === "sr").sopInstanceUid]);
  assert.deepEqual(v.SS.state().dirty, { ...CLEAN, measurements: 1 });
  assert.equal(view.findings, "Two.");
  v.close();
});

test("a PDF alone of a report that is stored: queued, failed and sent again", async () => {
  const v = await withParts();
  v.sink.queues = () => false;
  Object.assign(v.view, { findings: "Two nodules.", pdf: false });
  await v.SS.save({ only: ["report"] });
  assert.equal(v.SS.state().dirty.report, false);
  v.sink.queues = () => true;
  v.view.pdf = true;
  await v.SS.save({ only: ["report"] });
  const [pdf] = lastUids(v);
  assert.deepEqual([v.SS.state().queued, v.SS.state().dirty.report], [1, false]);
  v.sink.tell(pdf, "failed", "no");
  assert.deepEqual([v.SS.state().queued, v.SS.state().dirty.report], [0, true]);
  await v.SS.save();
  assert.deepEqual(lastUids(v), [pdf]);
});

test("a host without onStatus: queued until the storage reports the object itself", async () => {
  const v = await viewer({ sink: queueSink({ status: false }) });
  let listed = false;
  v.source.instanceState = () => ({ state: "complete", ...(listed ? {} : { local: true }) });
  v.add({ id: "a", sop: SOP().ct1, series: SER().ct });
  await v.SS.save();
  await v.studyStore.reloadStudyMetadata();
  await tick(20);
  assert.equal(v.SS.state().queued, 1, "the viewer's own copy says nothing of the server");
  listed = true;
  v.source._emit("studychanged", { studyUid: F.STUDY_A1, layout: false });
  assert.equal(v.SS.state().queued, 0);
  assert.equal(v.status.at(-1), "Saved 1 object");
  v.close();
});

test("a status for an object of no open study changes nothing; one for an earlier session's own object makes it unsaved again", async () => {
  const first = await withParts();
  first.sink.queues = () => false;
  first.add({ id: "a", sop: SOP().ct1, series: SER().ct });
  first.ki.setItems([kiRef(SOP().ct1, SER().ct)]);
  await first.SS.save();
  const objects = first.sink.calls[0].objects;
  first.close();

  const v = await withParts({ preload: objects });
  const said = v.status.length;
  v.sink.tell("2.25.999999", "failed", "another study's");
  await tick(20);
  assert.equal(v.status.length, said);
  assert.deepEqual(v.SS.state().dirty, CLEAN);
  for (const o of objects) v.sink.tell(o.sopInstanceUid, "failed", "never arrived");
  await tick(20);
  assert.deepEqual(v.SS.state().dirty, { ...CLEAN, measurements: 1, keyImages: true });
  assert.match(v.status.at(-1), /never arrived/);
  await v.SS.save();
  const again = v.sink.calls.at(-1).objects;
  assert.deepEqual(again.map((o) => markerOfObj(o).supersedes[0]).sort(), objects.map((o) => o.sopInstanceUid).sort());
  assert.deepEqual(v.SS.state().dirty, CLEAN);
  v.close();
});

test("a queued object of the user before stays theirs: its failure goes to their draft, and is offered when they are back", async () => {
  let who = "Ana";
  const v = await withParts({ identity: { current: () => ({ name: who }), set: async (n) => (who = n) } });
  const { sink, ki } = v;
  ki.setItems([kiRef(SOP().ct1, SER().ct)]);
  await v.SS.save();
  const [kos] = lastUids(v);
  who = "Bo";
  await v.studyStore.reloadStudyMetadata();
  await tick(40);
  assert.equal(v.SS.user(), "bo");
  sink.tell(kos, "failed", "no");
  assert.deepEqual(v.SS.state().dirty, CLEAN, "not Bo's work");
  assert.match(v.status.at(-1), /Ana.*no/);
  await v.SS.save();
  assert.equal(sink.calls.length, 1, "nothing of Ana's is sent by Bo");
  await v.SS.flushDraft();
  assert.equal(entryOf(sink.draft, "ana").outbox[0].sop, kos);
  assert.equal(entryOf(sink.draft, "bo"), null);
  who = "Ana";
  await v.studyStore.reloadStudyMetadata();
  await tick(40);
  assert.deepEqual(v.SS.state().dirty, { ...CLEAN, keyImages: true });
  await v.SS.save();
  assert.deepEqual(lastUids(v), [kos]);
  v.close();
});

test("statuses after the study was closed are kept in its draft", async () => {
  const v = await viewer({ sink: queueSink() });
  const { sink } = v;
  v.add({ id: "a", sop: SOP().ct1, series: SER().ct });
  v.add({ id: "m", sop: SOP().mr, series: SER().mr });
  await v.SS.save();
  await v.SS.flushDraft();
  const [one, two] = lastUids(v);
  v.close();
  sink.tell(one, "stored");
  sink.tell(two, "failed", "full");
  await tick(30);
  assert.deepEqual(entryOf(sink.draft).outbox.map((o) => [o.sop, o.state, o.error]), [[two, "failed", "full"]]);
  sink.tell(two, "stored");
  await tick(30);
  assert.equal(sink.draft, null);
  assert.equal(sink.listeners.size, 0, "nothing left to listen for");
});

test("work made right before the viewer closes is in the draft", async () => {
  const v = await viewer({ sink: queueSink() });
  v.add({ id: "a", sop: SOP().ct1, series: SER().ct });
  v.close();
  await tick(30);
  assert.deepEqual(entryOf(v.sink.draft).parts.measurements.records.map((r) => r.id), ["a"]);
});

test("a draft without room for the queued objects keeps the work itself", async () => {
  const sink = queueSink({
    saveDraft: async (uid, d) => {
      if (d && JSON.stringify(d).length > 2500) throw Object.assign(new Error("too large"), { code: "DV_DRAFT_TOO_LARGE" });
    },
  });
  const v = await viewer({ sink });
  v.add({ id: "a", sop: SOP().ct1, series: SER().ct });
  await v.SS.save();
  await v.SS.flushDraft();
  assert.deepEqual(entryOf(sink.draft).parts.measurements.records.map((r) => r.id), ["a"]);
  const w = await viewer({ sink: queueSink({ draft: kept(sink.draft) }) });
  assert.equal(w.SS.state().dirty.measurements, 1, "not in the study: unsaved");
  v.close();
  w.close();
});

test("a draft from a newer viewer is left alone: not read, not written over, not cleared, and the reader is told", async () => {
  const draft = { v: 4, users: { ana: { parts: { measurements: { records: [{ id: "z" }] } } } } };
  const v = await viewer({ sink: queueSink({ draft }) });
  assert.match(v.status.at(-1), /newer version/);
  v.add({ id: "a", sop: SOP().ct1, series: SER().ct });
  await v.SS.flushDraft();
  assert.match(v.status.at(-1), /newer version/);
  v.sink.queues = () => false;
  await v.SS.save();
  assert.deepEqual([v.sink.draft, v.sink.drafts], [draft, []]);
  assert.equal(v.status.at(-1), "Saved 1 object");
  v.close();
});

test("another application's measurements are nobody's unsaved work, and no save supersedes them", async () => {
  const first = await viewer();
  first.add({ id: "a", sop: SOP().ct1, series: SER().ct });
  await first.SS.save();
  const ours = first.sink.calls[0].objects[0];
  first.close();
  // The same kind of object under another private creator and label, as another application would write it.
  const { "00990020": creator, "00992010": records, "00992011": marker, ...dataset } = ours.dataset;
  assert.ok(creator && records && marker);
  const foreign = DVObjects.encodeObject({
    kind: "gsps", sopInstanceUid: "2.25.4711", seriesInstanceUid: "2.25.4712",
    dataset: { ...dataset, "00080018": { vr: "UI", Value: ["2.25.4711"] }, "0020000E": { vr: "UI", Value: ["2.25.4712"] }, "00700080": { vr: "CS", Value: ["MEASUREMENTS"] }, "00990020": { vr: "LO", Value: ["SYNTHETIC OTHER"] }, "00992010": records },
  });
  const v = await viewer({ preload: [foreign] });
  await tick(20);
  assert.equal(v.store.list({ studyUid: F.STUDY_A1 }).length, 0, "graphics of a presentation state, no measurement of the reader's");
  assert.deepEqual(v.SS.state().dirty, CLEAN);
  v.add({ id: "b", sop: SOP().ct1, series: SER().ct });
  await v.SS.save();
  assert.deepEqual(markerOfObj(v.sink.calls[0].objects[0]).supersedes, []);
  assert.ok(!globalThis.DV.supersededSopUids(v.entry.metadata).has("2.25.4711"));
  v.close();
});

// The status line says a save is done only when closing would no longer ask about it (the draft is written last).
test("the status line says Saved only once the save is done: closing asks nothing then", async () => {
  let hold = null;
  let open;
  const sink = fakeSink({ saveDraft: () => hold });
  const store = sink.store;
  // The draft writes after the objects are stored are held.
  sink.store = async (...args) => {
    const res = await store(...args);
    hold = new Promise((r) => (open = r));
    return res;
  };
  const v = await viewer({ sink });
  v.add({ id: "a", sop: SOP().ct1, series: SER().ct });
  await tick(20);
  const saving = v.SS.save();
  for (let i = 0; i < 50 && !hold; i += 1) await tick(5);
  await tick(50);
  assert.ok(hold && sink.calls.length, "stored, the draft held");
  for (const line of v.status.filter((t) => /^Saved/.test(t))) {
    assert.equal(v.SS.unsavedText(), "", `"${line}" while closing still asks`);
  }
  open();
  hold = null;
  await saving;
  assert.match(v.status.at(-1), /^Saved 1 object/);
  assert.equal(v.SS.unsavedText(), "");
  v.close();
});

test("what closing would lose: unsaved work is named, queued work isn't", async () => {
  const v = await withParts();
  assert.equal(v.SS.unsavedText(), "");
  v.add({ id: "a", sop: SOP().ct1, series: SER().ct });
  assert.match(v.SS.unsavedText(), /^1 change isn't saved/);
  v.view.findings = "One.";
  assert.match(v.SS.unsavedText(), /^2 changes aren't saved.*draft/);
  await v.SS.save();
  assert.equal(v.SS.unsavedText(), "");
  v.sink.tell(lastUids(v)[0], "failed", "no");
  assert.match(v.SS.unsavedText(), /^1 change isn't saved/);
  let open;
  v.sink.before = () => new Promise((r) => (open = r));
  const saving = v.SS.save();
  await tick(20);
  assert.match(v.SS.unsavedText(), /being saved/);
  open();
  await saving;
  v.close();
  const plain = await viewer({ sink: { kind: "host", capabilities: new Set(["gsps"]), store: async () => ({ stored: [], failed: [] }) } });
  plain.add({ id: "a", sop: SOP().ct1, series: SER().ct });
  assert.match(plain.SS.unsavedText(), /^1 change isn't saved. Leaving loses it/);
  plain.close();
});

test("a status for this study says which study when no pane shows it", async () => {
  const v = await viewer({ sink: queueSink() });
  v.add({ id: "a", sop: SOP().ct1, series: SER().ct });
  await v.SS.save();
  v.entry.metadata.StudyDate = "20240305";
  v.grid.controllers.push({ studyEntry: { studyInstanceUID: "1.2.3" } });
  v.sink.tell(lastUids(v)[0], "failed", "no");
  assert.match(v.status.at(-1), /study of .*2024/);
  v.close();
});

// ---- from one session to the next ------------------------------------------------------------------------------------

// What `way` made in a session that was closed with it queued: {draft, objects, sops}.
async function queuedAndClosed(way) {
  const v = await withParts();
  await way.make(v);
  await v.SS.flushDraft();
  const { objects } = v.sink.calls.at(-1);
  v.close();
  await tick(10);
  return { draft: kept(v.sink.draft), objects, sops: objects.map((o) => o.sopInstanceUid) };
}
const reopened = (draft, opts = {}) => withParts({ ...opts, sink: queueSink({ draft: kept(draft), ...(opts.sinkOpts || {}) }) });
// A sink whose store() waits: {sink, open()}.
function waitingSink(opts) {
  const sink = queueSink(opts);
  let open;
  const gate = new Promise((r) => (open = r));
  sink.before = () => gate;
  return { sink, open };
}
const until = async (fn, what) => {
  for (let i = 0; i < 400; i += 1) {
    if (fn()) return;
    await tick(5);
  }
  assert.fail(`waited for ${what}`);
};
const outboxOf = (draft, user) => ((entryOf(draft, user) || {}).outbox || []).map((o) => [o.sop, o.state]);

for (const [name, way] of Object.entries(WAYS)) {
  test(`opened again while the storage lists it: ${name} - shown as stored, its bytes kept, and a later "failed" brings it back`, async () => {
    const { draft, objects, sops } = await queuedAndClosed(way);
    const v = await reopened(draft, { preload: objects });
    assert.deepEqual([v.SS.state().dirty, v.SS.state().queued], [CLEAN, 0], "no \"Saving...\"");
    await v.SS.flushDraft();
    assert.deepEqual(outboxOf(v.sink.draft), sops.map((sop) => [sop, "queued"]), "still in the draft");
    for (const sop of sops) v.sink.tell(sop, "failed", "the server refused it");
    assert.deepEqual(v.SS.state().dirty, way.dirty);
    assert.match(v.status.at(-1), /^Not saved: .*the server refused it/);
    assert.notEqual(v.SS.unsavedText(), "");
    await v.SS.flushDraft();
    const failed = kept(v.sink.draft);
    await v.SS.save();
    assert.deepEqual(lastUids(v), sops, "the same objects");
    for (const sop of sops) v.sink.tell(sop, "stored");
    await v.SS.flushDraft();
    assert.equal(v.sink.draft, null);
    v.close();

    // Known to have failed, closed, and opened again while the storage still lists it.
    const w = await reopened(failed, { preload: objects });
    assert.deepEqual(w.SS.state().dirty, way.dirty);
    assert.match(w.status.at(-1), /^Not saved: .*the server refused it/);
    await w.SS.flushDraft();
    assert.deepEqual(outboxOf(w.sink.draft), sops.map((sop) => [sop, "failed"]));
    await w.SS.save();
    assert.deepEqual(lastUids(w), sops);
    w.close();
  });

  test(`a host that tells each new listener what it knows: ${name}`, async () => {
    const { draft, objects, sops } = await queuedAndClosed(way);
    for (const preload of [objects, undefined]) {
      for (const [state, error] of [["failed", "the server refused it"], ["stored"]]) {
        const sink = queueSink({ draft: kept(draft) });
        const { onStatus } = sink;
        sink.onStatus = (fn) => {
          for (const sop of sops) fn({ sopInstanceUid: sop, state, ...(error ? { error } : {}) });
          return onStatus(fn);
        };
        const v = await withParts({ sink, preload });
        await v.SS.flushDraft();
        assert.deepEqual([v.SS.state().dirty, v.SS.state().queued], [error ? way.dirty : CLEAN, 0], `${state}, ${preload ? "listed" : "not listed"}`);
        if (error) assert.match(v.status.at(-1), /^Not saved: .*the server refused it/);
        else assert.ok(!v.status.some((text) => /Not saved|Saving/.test(text)), v.status.join(" | "));
        if (!error && preload) assert.equal(sink.draft, null);
        v.close();
      }
    }
  });

  test(`closed while store() runs: ${name} - in the draft before store() is called, and the answer and later statuses still count`, async () => {
    const { sink, open } = waitingSink();
    const v = await withParts({ sink });
    const making = way.make(v);
    making.catch(() => {});
    await until(() => sink.calls.length, "store()");
    const sops = lastUids(v);
    assert.deepEqual(outboxOf(sink.draft), sops.map((sop) => [sop, "sending"]), "before store() is called");
    const crashed = kept(sink.draft);
    assert.match(v.SS.unsavedText(), /being saved/);
    v.close();
    open();
    await until(() => outboxOf(sink.draft).every(([, state]) => state === "queued"), "the answer in the draft");
    assert.equal(sink.listeners.size, 1);
    const queued = kept(sink.draft);
    for (const sop of sops) sink.tell(sop, "failed", "full");
    await until(() => outboxOf(sink.draft).every(([, state]) => state === "failed"), "the failure in the draft");

    const w = await reopened(sink.draft);
    assert.deepEqual(w.SS.state().dirty, way.dirty);
    await w.SS.save();
    assert.deepEqual(lastUids(w), sops, "the same objects, nothing beside them");
    w.close();

    const x = await reopened(queued);
    assert.deepEqual([x.SS.state().dirty, x.SS.state().queued], [CLEAN, sops.length], "on its way");
    x.close();

    // The page went without a close(): nobody knows whether it arrived.
    const y = await reopened(crashed);
    assert.deepEqual([y.SS.state().dirty, y.SS.state().queued], [way.dirty, 0]);
    assert.match(y.status.at(-1), /^Not saved: .*closed before/);
    await y.SS.save();
    assert.deepEqual(lastUids(y), sops);
    y.close();

    // It had arrived.
    const z = await reopened(crashed, { preload: w.sink.calls[0].objects });
    assert.deepEqual([z.SS.state().dirty, z.SS.state().queued], [CLEAN, 0]);
    z.close();
  });

  test(`closed while the object joins the study: ${name} - in the draft as queued`, async () => {
    const v = await withParts();
    v.source.addObjects = () => new Promise(() => {});
    way.make(v).catch(() => {});
    await until(() => v.sink.calls.length, "store()");
    await tick(10);
    v.close();
    await tick(30);
    const sops = lastUids(v);
    assert.deepEqual(outboxOf(v.sink.draft), sops.map((sop) => [sop, "queued"]));
    for (const sop of sops) v.sink.tell(sop, "failed", "full");
    await until(() => outboxOf(v.sink.draft).every(([, state]) => state === "failed"), "the failure in the draft");
  });

  test(`store() refuses it after the viewer was closed: ${name} - kept for the next time`, async () => {
    const { sink, open } = waitingSink({ fail: () => "no room" });
    const v = await withParts({ sink });
    way.make(v).catch(() => {});
    await until(() => sink.calls.length, "store()");
    v.close();
    open();
    await tick(40);
    const w = await reopened(sink.draft);
    assert.deepEqual(w.SS.state().dirty, way.dirty);
    if (way.dirty.objects) assert.match(w.status.at(-1), /no room/);
    w.close();
  });
}

// Closed, or dropped without a close(), while store() had the measurement: then changed, deleted or only saved again.
for (const how of ["closed", "dropped"]) {
  test(`a measurement whose viewer was ${how} while store() ran: one object in force, whatever the next session does`, async () => {
    const { sink, open } = waitingSink();
    const v = await withParts({ sink });
    v.add({ id: "a", sop: SOP().ct1, series: SER().ct });
    v.SS.save().catch(() => {});
    await until(() => sink.calls.length, "store()");
    const [first] = sink.calls[0].objects;
    let draft = kept(sink.draft);
    if (how === "closed") {
      v.close();
      open();
      await tick(40);
      draft = kept(sink.draft);
    }
    const does = {
      same: () => {},
      changed: (w) => w.store.update("a", { points: [[3, 3], [7, 7]] }),
      deleted: (w) => w.store.remove("a"),
    };
    for (const [what, act] of Object.entries(does)) {
      const w = await reopened(draft);
      act(w);
      if (what !== "same") assert.equal(w.SS.state().dirty.measurements, 1, what);
      await w.SS.save();
      const { objects } = w.sink.calls.at(-1);
      assert.equal(objects.length, 1, what);
      if (what === "same") assert.equal(objects[0].sopInstanceUid, first.sopInstanceUid);
      else assert.deepEqual(markerOfObj(objects[0]).supersedes, [first.sopInstanceUid], what);
      if (what === "deleted") assert.equal(markerOfObj(objects[0]).empty, true);
      w.close();
      // The first one arrives after all: for every reader there is one, or none.
      const x = await viewer({ preload: [first, ...objects.filter((o) => o.sopInstanceUid !== first.sopInstanceUid)] });
      await tick(20);
      assert.equal(x.store.list({ studyUid: F.STUDY_A1 }).length, what === "deleted" ? 0 : 1, what);
      assert.deepEqual(x.SS.state().dirty, CLEAN);
      x.close();
    }
  });
}

test("stored after the viewer was closed, and not listed yet when it is opened again: not unsaved, and a change replaces it", async () => {
  const { sink, open } = waitingSink();
  sink.queues = () => false;
  const v = await withParts({ sink });
  v.add({ id: "a", sop: SOP().ct1, series: SER().ct });
  v.SS.save().catch(() => {});
  await until(() => sink.calls.length, "store()");
  const [first] = sink.calls[0].objects;
  v.close();
  open();
  await tick(40);
  const w = await reopened(sink.draft);
  assert.deepEqual([w.SS.state().dirty, w.SS.state().queued], [CLEAN, 0]);
  w.store.update("a", { points: [[3, 3], [7, 7]] });
  await w.SS.save();
  assert.deepEqual(markerOfObj(w.sink.calls[0].objects[0]).supersedes, [first.sopInstanceUid]);
  w.close();
  const x = await reopened(sink.draft, { preload: [first] });
  await x.SS.flushDraft();
  assert.deepEqual([x.SS.state().dirty, x.sink.draft], [CLEAN, null]);
  x.close();
});

test("a draft that can't be written: the save goes on and the reader is told to keep the viewer open", async () => {
  const sink = queueSink({ saveDraft: async () => { throw Object.assign(new Error("full"), { code: "DV_DRAFT_QUOTA" }); } });
  const v = await withParts({ sink });
  await WAYS["a saved image"].make(v);
  assert.equal(sink.calls.length, 1);
  assert.equal(v.SS.state().queued, 1);
  assert.match(v.status.at(-1), /keep the viewer open/);
  v.close();
});

test("a failure the storage contradicts, of a host without onStatus: the reader is told, and decides", async () => {
  const { draft, objects, sops } = await queuedAndClosed(WAYS["a saved image"]);
  entryOf(draft).outbox[0].state = "failed";
  entryOf(draft).outbox[0].error = "the server refused it";
  const v = await reopened(draft, { preload: objects, sinkOpts: { status: false } });
  assert.deepEqual(v.SS.state().dirty, WAYS["a saved image"].dirty);
  assert.match(v.status.at(-1), /storage has it/);
  assert.equal(v.SS.state().discardable, 1);
  assert.equal(v.SS.discardFailed(), 1);
  await v.SS.flushDraft();
  assert.deepEqual([v.SS.state().dirty, v.sink.draft], [CLEAN, null]);
  assert.ok(sops.length);
  v.close();
  // One that was only queued is settled by the list.
  const q = await queuedAndClosed(WAYS.measurements);
  const w = await reopened(q.draft, { preload: q.objects, sinkOpts: { status: false } });
  await w.SS.flushDraft();
  assert.deepEqual([w.SS.state().dirty, w.SS.state().queued, w.sink.draft], [CLEAN, 0, null]);
  w.close();
});

test("the bytes of a listed object go after seven days without a word from the host", async () => {
  const { draft, objects, sops } = await queuedAndClosed(WAYS.measurements);
  const day = 24 * 3600 * 1000;
  entryOf(draft).outbox[0].listedAt = Date.now() - 6 * day;
  const v = await reopened(draft, { preload: objects });
  await v.SS.flushDraft();
  assert.deepEqual(outboxOf(v.sink.draft), [[sops[0], "queued"]]);
  v.close();
  entryOf(draft).outbox[0].listedAt = Date.now() - 8 * day;
  const w = await reopened(draft, { preload: objects });
  await w.SS.flushDraft();
  assert.deepEqual([w.sink.draft, w.SS.state().dirty, w.record("a").gsps], [null, CLEAN, sops[0]]);
  w.close();
});

// ---- what was sent here, and changed on another computer ----

// A measurement, two key images and a report queued here; the same user's later work on another computer, stored.
async function changedElsewhere(change, { aware = true } = {}) {
  const v = await withParts();
  v.add({ id: "a", sop: SOP().ct1, series: SER().ct });
  v.ki.setItems([kiRef(SOP().ct1, SER().ct)]);
  v.view.findings = "One.";
  await v.SS.save();
  await v.SS.flushDraft();
  const here = v.sink.calls[0].objects;
  v.close();
  const w = await withParts({ ...(aware ? { preload: here } : {}) });
  w.sink.queues = () => false;
  await tick(20);
  await change(w);
  await w.SS.save();
  const there = w.sink.calls.flatMap((call) => call.objects);
  w.close();
  return { draft: kept(v.sink.draft), here, there };
}

test("an untouched copy never wins: what was changed on another computer is shown, not what was sent here before", async () => {
  const { draft, here, there } = await changedElsewhere((w) => {
    w.store.update("a", { points: [[3, 3], [7, 7]] });
    w.ki.setItems([kiRef(SOP().mr, SER().mr)]);
    w.view.findings = "Two.";
  });
  for (const preload of [there, [...here, ...there]]) {
    const v = await reopened(draft, { preload });
    await tick(20);
    assert.deepEqual(v.record("a").points, [[3, 3], [7, 7]]);
    assert.deepEqual(kiSops(v.ki.items()), [SOP().mr]);
    assert.equal(v.view.findings, "Two.");
    assert.deepEqual([v.SS.state().dirty, v.SS.state().queued], [CLEAN, 0]);
    await v.SS.flushDraft();
    assert.equal(v.sink.draft, null);
    v.close();
  }
});

test("an untouched copy never wins: what was deleted on another computer is gone here too", async () => {
  const { draft, here, there } = await changedElsewhere((w) => {
    w.store.remove("a");
    w.ki.setItems([]);
  });
  for (const preload of [there, [...here, ...there]]) {
    const v = await reopened(draft, { preload });
    await tick(20);
    assert.equal(v.record("a") || null, null);
    assert.deepEqual(v.ki.items(), []);
    assert.deepEqual([v.SS.state().dirty.measurements, v.SS.state().dirty.keyImages], [0, false]);
    v.close();
  }
});

test("newer work from another computer that didn't know what was sent here: both are kept, and the next save makes one of them", async () => {
  const { draft, here, there } = await changedElsewhere((w) => {
    w.add({ id: "c", sop: SOP().ct2, series: SER().ct });
    w.ki.setItems([kiRef(SOP().mr, SER().mr)]);
  }, { aware: false });
  const v = await reopened(draft, { preload: there });
  await tick(20);
  assert.ok(v.record("a") && v.record("c"));
  assert.deepEqual(kiSops(v.ki.items()).sort(), [SOP().ct1, SOP().mr].sort());
  assert.ok(v.SS.state().dirty.measurements && v.SS.state().dirty.keyImages, "seen as not saved together");
  await v.SS.save({ only: ["measurements", "keyImages"] });
  const made = v.sink.calls.at(-1).objects;
  for (const kind of ["gsps", "kos"]) {
    const mine = made.filter((o) => o.kind === kind);
    assert.equal(mine.length, 1);
    const old = [...here, ...there].filter((o) => o.kind === kind).map((o) => o.sopInstanceUid);
    assert.deepEqual(markerOfObj(mine[0]).supersedes.slice().sort(), old.sort(), kind);
  }
  v.close();
});

// ---- another user's ----

for (const who of ["Bo", ""]) {
  for (const listed of [true, false]) {
    test(`a failure said while ${who || "nobody known"} has the study open, the object ${listed ? "" : "not "}listed: it is in its user's draft for good`, async () => {
      for (const [name, way] of Object.entries(WAYS)) {
        const { draft, objects, sops } = await queuedAndClosed(way);
        const preload = listed ? objects : undefined;
        const v = await reopened(draft, { preload, identity: { current: () => (who ? { name: who } : null), set: async () => {} } });
        for (const sop of sops) v.sink.tell(sop, "failed", "the server refused it");
        await tick(40);
        assert.deepEqual(outboxOf(v.sink.draft), sops.map((sop) => [sop, "failed"]), name);
        assert.ok(entryOf(v.sink.draft).outbox.every((o) => o.bytes && o.error === "the server refused it"), name);
        assert.deepEqual([v.SS.state().dirty, v.SS.state().failures, v.SS.state().queued], [CLEAN, [], 0], `${name}: not this user's`);
        await v.SS.flushDraft();
        v.close();
        await tick(10);
        const w = await reopened(v.sink.draft, { preload });
        assert.deepEqual(w.SS.state().dirty, way.dirty, name);
        assert.match(w.status.at(-1), /the server refused it/);
        await w.SS.save();
        assert.deepEqual(lastUids(w), sops, name);
        w.close();
      }
    });
  }
}

// ---- smaller things ----

for (const [state, error, last] of [["stored", undefined, /^Saved 1 object$/], ["failed", "no room", /^Not saved: .*no room/]]) {
  test(`"${state}" while the object joins the study: the status line says it as it is`, async () => {
    const v = await withParts();
    const add = v.source.addObjects;
    v.source.addObjects = async (objects) => {
      for (const o of objects) v.sink.tell(o.sopInstanceUid, state, error);
      return add(objects);
    };
    for (const way of [WAYS["a saved image"], WAYS.measurements]) {
      await way.make(v);
      assert.match(v.status.at(-1), error ? /^Not saved: .*no room/ : last);
    }
    v.source.addObjects = add;
    if (!error) {
      v.add({ id: "m", sop: SOP().mr, series: SER().mr });
      await v.SS.save();
      v.sink.tell(lastUids(v)[0], "stored");
      assert.equal(v.status.at(-1), "Saved 1 object", "only what came since");
    }
    v.close();
  });
}

test("a name given late doesn't call what is only on its way \"brought in\"", async () => {
  const { draft, sops } = await queuedAndClosed(WAYS.measurements);
  const v = await reopened(draft, { identity: { current: () => null, set: async () => {} }, identityApi: { ...Identity, ensure: async () => ({ name: "Ana", key: "ana" }) } });
  v.add({ id: "m", sop: SOP().mr, series: SER().mr });
  await v.SS.save();
  assert.ok(!v.status.some((text) => /brought in/.test(text)), v.status.join(" | "));
  assert.ok(v.sink.calls.length, "the click saves");
  assert.ok(!lastUids(v).includes(sops[0]) || v.sink.calls[0].objects.length === 2);
  v.close();
});

test("what can't be stored can be given up: an image and a registration, not the work of a part", async () => {
  for (const name of ["a saved image", "a registration", "a host's object"]) {
    const v = await withParts();
    await WAYS[name].make(v);
    const [sop] = lastUids(v);
    assert.equal(v.SS.state().discardable, 0);
    v.sink.tell(sop, "failed", "never");
    assert.equal(v.SS.state().discardable, 1);
    assert.equal(v.SS.discardFailed(), 1);
    assert.deepEqual([v.SS.state().dirty, v.SS.unsavedText()], [CLEAN, ""]);
    assert.match(v.status.at(-1), /^Discarded 1 object/);
    await v.SS.flushDraft();
    assert.equal(v.sink.draft, null);
    v.sink.tell(sop, "failed", "again");
    assert.deepEqual(v.SS.state().dirty, CLEAN);
    if (name === "a registration") {
      await WAYS[name].make(v);
      assert.ok(!markerOfObj(v.sink.calls.at(-1).objects[0]).supersedes.includes("undefined"));
    }
    v.close();
  }
  const v = await withParts();
  await WAYS.measurements.make(v);
  v.sink.tell(lastUids(v)[0], "failed", "no");
  assert.equal(v.SS.state().discardable, 0, "a measurement is deleted as any other");
  assert.equal(v.SS.discardFailed(), 0);
  assert.equal(v.SS.state().dirty.measurements, 1);
  v.close();
});

test("a sink that gives the bytes away keeps nothing from being sent again", async () => {
  const v = await withParts();
  v.sink.before = (objects) => {
    for (const o of objects) structuredClone(o.bytes.buffer, { transfer: [o.bytes.buffer] });
  };
  await WAYS["a saved image"].make(v);
  const [sop] = lastUids(v);
  await v.SS.flushDraft();
  const [item] = entryOf(v.sink.draft).outbox;
  assert.ok(item.bytes.length > 1000);
  const sizes = [];
  v.sink.before = (objects) => {
    for (const o of objects) {
      sizes.push(o.bytes.length);
      structuredClone(o.bytes.buffer, { transfer: [o.bytes.buffer] });
    }
  };
  for (let i = 0; i < 2; i += 1) {
    v.sink.tell(sop, "failed", "no");
    await v.SS.save();
  }
  assert.ok(sizes.length === 2 && sizes.every((n) => n > 1000), String(sizes));
  v.close();
});

test("no room for a queued image in the draft: the reader is told at once, and no empty entry stays", async () => {
  const v = await withParts({
    sink: queueSink({ saveDraft: async (uid, d) => {
      if (d && JSON.stringify(d).length > 2500) throw Object.assign(new Error("too large"), { code: "DV_DRAFT_TOO_LARGE" });
    } }),
  });
  await WAYS["a saved image"].make(v);
  assert.match(v.status.at(-1), /^Saving 1 object\.\.\..*keep the viewer open/);
  await v.SS.flushDraft();
  assert.equal(v.sink.draft, null);
  v.sink.tell(lastUids(v)[0], "failed", "no");
  assert.match(v.status.at(-1), /keep the viewer open/);
  v.close();
});

test("a deletion on its way is replaced by the next save", async () => {
  const v = await withParts();
  v.add({ id: "a", sop: SOP().ct1, series: SER().ct });
  v.ki.setItems([kiRef(SOP().ct1, SER().ct)]);
  await v.SS.save();
  v.store.remove("a");
  v.ki.setItems([]);
  await v.SS.save();
  const tombs = lastUids(v);
  assert.equal(tombs.length, 2);
  v.add({ id: "a", sop: SOP().ct1, series: SER().ct });
  v.ki.setItems([kiRef(SOP().ct1, SER().ct)]);
  await v.SS.save();
  const named = v.sink.calls.at(-1).objects.flatMap((o) => markerOfObj(o).supersedes);
  assert.ok(tombs.every((sop) => named.includes(sop)), "both deletions");
  v.close();
});

test("two tabs: the draft keeps the bytes, whichever tab has them, and the state said last", async () => {
  const { shared, sinkFor } = sharedDrafts();
  const locks = fakeLocks(shared);
  const tab = () => {
    const plain = sinkFor();
    const sink = queueSink();
    return Object.assign(sink, { loadDraft: plain.loadDraft, saveDraft: plain.saveDraft });
  };
  const a = await withParts({ sink: tab(), locks });
  await WAYS.measurements.make(a);
  await a.SS.flushDraft();
  const { objects } = a.sink.calls[0];
  const [sop] = lastUids(a);
  // The other tab has the object from the study, without its bytes, and is told that it failed.
  const b = await withParts({ sink: tab(), locks, preload: objects, identity: { current: () => null, set: async () => {} } });
  b.sink.tell(sop, "failed", "full");
  await tick(40);
  b.SS.changed();
  await b.SS.flushDraft();
  const item = () => entryOf(shared.draft, "ana").outbox.find((o) => o.sop === sop);
  assert.ok(item().bytes, "the bytes stay");
  assert.equal(item().state, "failed");
  // The first tab, which wasn't told, takes it from the draft.
  a.SS.changed();
  await a.SS.flushDraft();
  assert.equal(item().state, "failed");
  assert.equal(a.SS.state().dirty.measurements, 1);
  a.close();
  b.close();
});

test("a host's storeObjects() is asked about at closing as any other save", async () => {
  const { sink, open } = waitingSink();
  const v = await withParts({ sink });
  const making = WAYS["a host's object"].make(v);
  await until(() => sink.calls.length, "store()");
  assert.equal(v.SS.unsavedText(), "Your work is being saved.");
  open();
  await making;
  assert.equal(v.SS.unsavedText(), "");
  v.close();
});

test("a newer object from another computer that doesn't know this session's: both are seen, and the next save replaces both", async () => {
  const made = [];
  for (const [id, sop] of [["a", "ct1"], ["c", "ct2"]]) {
    const v = await viewer();
    v.add({ id, sop: SOP()[sop], series: SER().ct });
    await v.SS.save();
    made.push(v.sink.calls[0].objects[0]);
    v.close();
    await tick(5);
  }
  const v = await viewer({ preload: [made[0]] });
  await tick(20);
  await v.source.addObjects([made[1]]);
  await v.studyStore.reloadStudyMetadata();
  await tick(20);
  assert.ok(v.record("a") && v.record("c"));
  assert.equal(v.SS.state().dirty.measurements, 1);
  await v.SS.save();
  const [both] = v.sink.calls[0].objects;
  assert.deepEqual(recordsOfObj(both).measurements.map((m) => m.id).sort(), ["a", "c"]);
  assert.deepEqual(markerOfObj(both).supersedes.slice().sort(), made.map((o) => o.sopInstanceUid).sort());
  assert.deepEqual(v.SS.state().dirty, CLEAN);
  v.close();
});

// ---- the order of what was said doesn't rest on a clock ----

// Runs fn with the computer's clock `ms` off.
async function clockOff(ms, fn) {
  const { now } = Date;
  Date.now = () => now() + ms;
  try {
    return await fn();
  } finally {
    Date.now = now;
  }
}
const itemOf = (draft, sop) => ((entryOf(draft) || {}).outbox || []).find((o) => o.sop === sop);

for (const name of ["measurements", "a saved image"]) {
  for (const back of [2000, 3600 * 1000]) {
    test(`the clock goes back ${back / 1000} s between "queued" and "failed": ${name} - it stays failed, in the draft too`, async () => {
      const v = await withParts();
      await WAYS[name].make(v);
      const [sop] = lastUids(v);
      await v.SS.flushDraft();
      await clockOff(-back, async () => {
        v.sink.tell(sop, "failed", "the archive is full");
        await v.SS.flushDraft();
        await v.SS.flushDraft();
        assert.deepEqual([v.SS.state().dirty, v.SS.state().queued], [WAYS[name].dirty, 0]);
        assert.notEqual(v.SS.unsavedText(), "");
        assert.deepEqual(outboxOf(v.sink.draft), [[sop, "failed"]]);
        // Sent again, the new sending is newer than that failure, whatever the clock says.
        await v.SS.save();
        await v.SS.flushDraft();
        assert.deepEqual([v.SS.state().dirty, outboxOf(v.sink.draft)], [CLEAN, [[sop, "queued"]]]);
      });
      v.close();
    });
  }

  test(`a draft from a computer whose clock is ahead: ${name} - "failed" here counts, with and without the sending's number`, async () => {
    const { draft, sops } = await clockOff(300e3, () => queuedAndClosed(WAYS[name]));
    const old = kept(draft);
    for (const item of entryOf(old).outbox) delete item.n;
    for (const given of [draft, old]) {
      const v = await reopened(given);
      v.sink.tell(sops[0], "failed", "the archive is full");
      await v.SS.flushDraft();
      await v.SS.flushDraft();
      assert.deepEqual([v.SS.state().dirty, outboxOf(v.sink.draft)], [WAYS[name].dirty, [[sops[0], "failed"]]]);
      v.close();
      await tick(10);
      const w = await reopened(v.sink.draft);
      assert.deepEqual(w.SS.state().dirty, WAYS[name].dirty);
      w.close();
    }
  });
}

// Two viewers of one user on one draft, the second one's clock `ms` off: {shared, a, b, on(v, fn)}.
async function twoComputers(ms) {
  const { shared, sinkFor } = sharedDrafts();
  const sink = () => {
    const { loadDraft, saveDraft } = sinkFor();
    return Object.assign(queueSink(), { loadDraft, saveDraft });
  };
  const a = await withParts({ sink: sink(), locks: null });
  const on = (v, fn) => (v === a ? fn() : clockOff(ms, fn));
  return { shared, a, on, open: () => clockOff(ms, () => withParts({ sink: sink(), locks: null })) };
}

for (const ms of [-300e3, 300e3]) {
  test(`two computers, one's clock ${ms / 1000} s off: what the host said counts, and a new sending after it`, async () => {
    const { shared, a, on, open } = await twoComputers(ms);
    await WAYS["a saved image"].make(a);
    const [sop] = lastUids(a);
    await a.SS.flushDraft();
    const b = await open();
    const flush = async (...list) => { for (const v of list) await on(v, () => v.SS.flushDraft()); };
    const states = () => [a.SS.state().dirty.objects || 0, b.SS.state().dirty.objects || 0, itemOf(shared.draft, sop).state];
    // Only the second one is told.
    await on(b, () => b.sink.tell(sop, "failed", "full"));
    await flush(b, a, b, a);
    assert.deepEqual(states(), [1, 1, "failed"]);
    // The first one sends it again: newer than the failure the second one knows.
    await a.SS.save();
    await flush(b, a, b);
    assert.deepEqual(states(), [0, 0, "queued"]);
    // And that fails too, with the same words, said to the second one alone, the first one gone.
    a.close();
    await on(b, () => b.sink.tell(sop, "failed", "full"));
    await flush(b, b);
    assert.deepEqual([b.SS.state().dirty.objects, itemOf(shared.draft, sop).state], [1, "failed"]);
    // Sent again from there, and stored: the last word.
    await on(b, () => b.SS.save());
    await on(b, () => b.sink.tell(sop, "stored"));
    await flush(b);
    assert.equal(shared.draft, null);
    b.close();
  });
}

test("a second sending that fails where its answer isn't known yet: the answer \"queued\" doesn't take it back", async () => {
  const { shared, a, on, open } = await twoComputers(-60e3);
  await WAYS["a saved image"].make(a);
  const [sop] = lastUids(a);
  a.sink.tell(sop, "failed", "full");
  await a.SS.flushDraft();
  let answer;
  const gate = new Promise((r) => (answer = r));
  a.sink.before = () => gate;
  const saving = a.SS.save();
  await until(() => a.sink.calls.length === 2, "store()");
  const b = await open();
  await on(b, () => b.sink.tell(sop, "failed", "still full"));
  await on(b, () => b.SS.flushDraft());
  answer();
  await saving;
  await a.SS.flushDraft();
  assert.deepEqual([itemOf(shared.draft, sop).state, itemOf(shared.draft, sop).error, a.SS.state().dirty.objects], ["failed", "still full", 1]);
  a.close();
  b.close();
});

test("a \"failed\" after the bytes' seven days, in the same session, counts too", async () => {
  for (const [name, way] of Object.entries(WAYS)) {
    const { draft, objects, sops } = await queuedAndClosed(way);
    for (const item of entryOf(draft).outbox) item.listedAt = Date.now() - 8 * 24 * 3600 * 1000;
    const v = await reopened(draft, { preload: objects });
    await v.SS.flushDraft();
    assert.deepEqual([v.sink.draft, v.SS.state().dirty], [null, CLEAN], name);
    for (const sop of sops) v.sink.tell(sop, "failed", "the archive is full");
    await v.SS.flushDraft();
    assert.deepEqual(v.SS.state().dirty, way.dirty, name);
    assert.match(v.status.at(-1), /^Not saved: .*the archive is full/);
    assert.deepEqual(outboxOf(v.sink.draft), sops.map((sop) => [sop, "failed"]), name);
    await v.SS.save();
    assert.deepEqual(lastUids(v), sops, name);
    v.close();
  }
});

// The page's Save menu: {doc, els, discard(answer) -> the question}.
function saveMenu() {
  const doc = new EventTarget();
  const element = () => Object.assign(new EventTarget(), { hidden: true, textContent: "", title: "", classList: { toggle() {} }, setAttribute() {}, removeAttribute() {} });
  const els = Object.fromEntries(["dv-save-group", "dv-btn-save", "dv-save-badge", "dv-save-name", "dv-save-download", "dv-save-discard", "dv-save-note"].map((id) => [id, element()]));
  doc.getElementById = (id) => els[id] || null;
  const discard = (answer) => {
    const had = globalThis.confirm;
    let asked = "";
    globalThis.confirm = (text) => ((asked = text), answer);
    try {
      els["dv-save-discard"].dispatchEvent(new Event("click", { cancelable: true }));
    } finally {
      globalThis.confirm = had;
    }
    return asked;
  };
  return { doc, els, discard };
}

test("the question before discarding says what is true of the object", async () => {
  const { draft, objects } = await queuedAndClosed(WAYS["a saved image"]);
  const asked = async (change, opts) => {
    const given = kept(draft);
    Object.assign(entryOf(given).outbox[0], change);
    const menu = saveMenu();
    const v = await reopened(given, { ...opts, doc: menu.doc });
    const text = menu.discard(false);
    assert.equal(v.SS.state().discardable, 1, "nothing is discarded");
    v.close();
    return text;
  };
  const refused = { state: "failed", error: "full" };
  assert.match(await asked(refused), /is not kept anywhere else and can't be brought back/);
  for (const status of [true, false]) {
    const text = await asked(refused, { preload: objects, sinkOpts: { status } });
    assert.match(text, /storage lists it/, `onStatus: ${status}`);
    assert.doesNotMatch(text, /anywhere else/);
  }
  for (const change of [{ state: "sending" }, { ...refused, n: 2, again: true }]) {
    const maybe = await asked(change);
    assert.match(maybe, /may have arrived/);
    assert.doesNotMatch(maybe, /anywhere else/);
  }
});

test("an image discarded after reopening leaves the study at once, with a source that doesn't say what its storage has", async () => {
  const { draft, sops } = await queuedAndClosed(WAYS["a saved image"]);
  Object.assign(entryOf(draft).outbox[0], { state: "failed", error: "full" });
  const v = await reopened(draft);
  const there = () => v.entry.metadata.series.some((s) => s.instances.some((i) => i.SOPInstanceUID === sops[0]));
  assert.equal(typeof v.source.instanceState, "undefined");
  assert.ok(there());
  assert.equal(v.SS.discardFailed(), 1);
  await tick(20);
  assert.ok(!there());
  v.close();
});

test("a second tab opened while the first one's store() runs: its line goes when the answer is in the draft", async () => {
  const { sinkFor } = sharedDrafts();
  const sink = () => {
    const { loadDraft, saveDraft } = sinkFor();
    return Object.assign(queueSink(), { loadDraft, saveDraft });
  };
  const a = await withParts({ sink: sink(), locks: null });
  let answer;
  const gate = new Promise((r) => (answer = r));
  a.sink.before = () => gate;
  const making = WAYS["a saved image"].make(a);
  await until(() => a.sink.calls.length, "store()");
  // The first session's module is its own: this one knows nothing of that store().
  const b = await withParts({ sink: sink(), locks: null });
  assert.match(b.status.at(-1), /^Not saved: .*closed before/);
  answer();
  await making;
  // Nobody touches the second tab.
  await until(() => !/Not saved/.test(b.SS.state().status), "the line to go");
  assert.equal(b.status.at(-1), "Saving 1 object...");
  assert.deepEqual([b.SS.state().dirty, b.SS.state().queued], [CLEAN, 1]);
  a.close();
  b.close();
});

// ---- a draft store that never answers ----

const never = () => new Promise(() => {});
// What `promise` gives, or null when it doesn't end.
const ended = async (promise) => {
  let timer;
  const over = new Promise((resolve) => (timer = setTimeout(resolve, 30000, null)));
  return Promise.race([promise, over]).finally(() => clearTimeout(timer));
};
for (const [what, silence] of Object.entries({
  "saveDraft from the first write on": (sink) => { sink.saveDraft = never; },
  "loadDraft after the study was opened": (sink, opened) => { if (opened) sink.loadDraft = never; },
  "both from the start": (sink) => { sink.saveDraft = never; sink.loadDraft = never; },
})) {
  test(`a draft store that never answers (${what}): every save goes on and ends, and the reader is told`, async () => {
    for (const [name, way] of Object.entries(WAYS)) {
      for (const queues of [true, false]) {
        const sink = queueSink();
        sink.queues = () => queues;
        silence(sink, false);
        const v = await ended(withParts({ sink, draftWaitMs: 30 }));
        assert.ok(v, `${name}: the study opens`);
        silence(sink, true);
        assert.ok(await ended(Promise.resolve(way.make(v)).then(() => true)), `${name}: the save ends`);
        assert.equal(sink.calls.length, 1, name);
        assert.equal(v.SS.state().saving, false);
        assert.match(v.status.at(-1), queues ? /^Saving .*no copy .* kept on this computer.*keep the viewer open/ : /^Saved .*no copy .* kept on this computer/, name);
        if (queues) {
          for (const sop of lastUids(v)) sink.tell(sop, "failed", "full");
          assert.match(v.SS.unsavedText(), /Leaving loses/, name);
          assert.match(v.status.at(-1), /keep the viewer open/, name);
          assert.ok(await ended(v.SS.save().then(() => true)), `${name}: the second save ends`);
          assert.equal(sink.calls.length, 2, name);
        }
        v.close();
      }
    }
  });
}

test("a draft store that answers late at opening: the draft comes in then", async () => {
  const { draft, sops } = await queuedAndClosed(WAYS["a saved image"]);
  Object.assign(entryOf(draft).outbox[0], { state: "failed", error: "full" });
  const sink = queueSink({ draft: kept(draft) });
  const { loadDraft } = sink;
  let answer;
  const gate = new Promise((r) => (answer = r));
  sink.loadDraft = async () => (await gate, loadDraft());
  const v = await withParts({ sink, draftWaitMs: 20 });
  assert.deepEqual(v.SS.state().dirty, CLEAN);
  answer();
  await until(() => v.SS.state().dirty.objects === 1, "the draft");
  assert.deepEqual(outboxOf(sink.draft), [[sops[0], "failed"]]);
  await v.SS.save();
  assert.deepEqual(lastUids(v), sops);
  v.close();
});

// ---- one person's work from two places, and order without the clock -------------------------------------------------

// Runs fn with this computer's clock `ms` off, for `new Date()` too (an object's savedAt).
async function clockAt(ms, fn) {
  const Real = globalThis.Date;
  globalThis.Date = class extends Real {
    constructor(...args) {
      if (args.length) super(...args);
      else super(Real.now() + ms);
    }
    static now() {
      return Real.now() + ms;
    }
  };
  try {
    return await fn();
  } finally {
    globalThis.Date = Real;
  }
}
const HOUR = 3600e3;

// A computer of its own: the study with the objects `has`, `work` done there and saved. -> what it stored
async function savedOn(has, work, { ms = 0, only, who = "Ana" } = {}) {
  return clockAt(ms, async () => {
    const v = await withParts({ preload: has, identity: { current: () => ({ name: who }) } });
    v.sink.queues = () => false;
    await tick(20);
    await work(v);
    await v.SS.save(only ? { only } : {});
    const made = v.sink.calls.flatMap((call) => call.objects);
    v.close();
    await tick(2);
    return made;
  });
}
const openWith = async (preload, opts = {}) => {
  const v = await withParts({ preload, ...opts });
  if (v.sink.queues) v.sink.queues = () => false;
  await tick(20);
  return v;
};
const asBo = { identity: { current: () => ({ name: "Bo" }) } };
const sopsOf = (objects) => objects.map((o) => o.sopInstanceUid);
const shownIds = (v) => v.store.list({ studyUid: F.STUDY_A1 }).map((r) => r.id).sort();
const pointsShown = (v) => v.store.list({ studyUid: F.STUDY_A1 }).map((r) => JSON.stringify(r.points)).sort();
const pts = (...list) => list.map((p) => JSON.stringify(p)).sort();
const TOGETHER = /Measurements of (two|three|four) saves are shown together/;
const measure = (id, sop = "ct1", points) => (v) => v.add({ id, sop: SOP()[sop], series: SER().ct, ...(points ? { points } : {}) });
const P1 = [[2, 2], [8, 8]];
const P2 = [[3, 3], [7, 7]];
const P3 = [[2, 4], [8, 6]];

for (const ms of [0, -HOUR, HOUR]) {
  test(`two computers that didn't know of each other (clock ${ms / 1000} s off): both marks, to the person and to others, said once, one save makes one of them`, async () => {
    const one = await savedOn([], measure("a"));
    const two = await savedOn([], measure("b", "ct2"), { ms });
    for (const both of [[...one, ...two], [...two, ...one]]) {
      const v = await openWith(both);
      assert.deepEqual(shownIds(v), ["a", "b"]);
      assert.ok(v.store.list({ studyUid: F.STUDY_A1 }).every((r) => !r.readOnly));
      assert.equal(v.status.filter((t) => TOGETHER.test(t)).length, 1, v.status.join(" | "));
      assert.match(v.status.at(-1), /Measurements of two saves are shown together/);
      assert.equal(v.SS.state().dirty.measurements, 1);
      assert.equal(v.sink.calls.length, 0, "opening saves nothing");
      await v.studyStore.reloadStudyMetadata();
      await tick(20);
      assert.equal(v.status.filter((t) => TOGETHER.test(t)).length, 1, "once");
      await v.SS.save();
      const made = v.sink.calls[0].objects;
      assert.equal(made.length, 1);
      assert.deepEqual(recordsOfObj(made[0]).measurements.map((m) => m.id).sort(), ["a", "b"]);
      assert.deepEqual(markerOfObj(made[0]).supersedes.slice().sort(), sopsOf(both).sort());
      assert.deepEqual(v.SS.state().dirty, CLEAN);
      v.close();

      const again = await openWith([...both, ...made]);
      assert.deepEqual([shownIds(again), again.SS.state().dirty], [["a", "b"], CLEAN]);
      assert.ok(!again.status.some((t) => TOGETHER.test(t)));
      again.close();
      const bo = await openWith(both, asBo);
      assert.deepEqual([shownIds(bo), bo.SS.state().dirty], [["a", "b"], CLEAN]);
      assert.ok(bo.store.list({ studyUid: F.STUDY_A1 }).every((r) => r.readOnly && r.owner === "ana"));
      assert.ok(!bo.status.some((t) => TOGETHER.test(t)), "not Bo's to save");
      bo.close();
    }
  });
}

test("three saves in force: all marks shown, and one save supersedes all three", async () => {
  const sets = [];
  for (const [id, sop, ms] of [["a", "ct1", HOUR], ["b", "ct2", -HOUR], ["c", "ct1", 0]]) sets.push(...await savedOn([], measure(id, sop, id === "c" ? P1 : undefined), { ms }));
  const v = await openWith(sets);
  assert.deepEqual(shownIds(v), ["a", "b", "c"]);
  assert.match(v.status.at(-1), /Measurements of three saves are shown together/);
  await v.SS.save();
  const [made] = v.sink.calls[0].objects;
  assert.deepEqual(markerOfObj(made).supersedes.slice().sort(), sopsOf(sets).sort());
  assert.deepEqual([shownIds(v), v.SS.state().dirty], [["a", "b", "c"], CLEAN]);
  v.close();
});

test("a save that arrives while the study is open is shown beside what is there, and said", async () => {
  const one = await savedOn([], measure("a"), { ms: HOUR });
  const two = await savedOn([], measure("b", "ct2"));
  const v = await openWith(one);
  assert.deepEqual(v.SS.state().dirty, CLEAN);
  await v.source.addObjects(two);
  await v.studyStore.reloadStudyMetadata();
  await tick(20);
  assert.deepEqual([shownIds(v), v.SS.state().dirty.measurements], [["a", "b"], 1]);
  assert.match(v.status.at(-1), TOGETHER);
  v.close();
});

// Each kind of object, changed and deleted: what(v) -> what is shown of it.
const KINDS = {
  measurements: {
    make: measure("a", "ct1", P1), change: (v) => v.store.update("a", { points: P2 }), remove: (v) => v.store.remove("a"),
    what: (v) => pointsShown(v), first: () => pts(P1), then: () => pts(P2), none: [],
  },
  "key images": {
    make: (v) => v.ki.setItems([kiRef(SOP().ct1, SER().ct)]), change: (v) => v.ki.setItems([kiRef(SOP().mr, SER().mr)]), remove: (v) => v.ki.setItems([]),
    what: (v) => kiSops(v.ki.items()), first: () => [SOP().ct1], then: () => [SOP().mr], none: [],
  },
  "a report": {
    make: (v) => Object.assign(v.view, { findings: "One.", pdf: true }), change: (v) => Object.assign(v.view, { findings: "Two.", pdf: true }), remove: (v) => Object.assign(v.view, { findings: "", pdf: true }),
    what: (v) => v.view.findings, first: () => "One.", then: () => "Two.", none: "",
  },
};
for (const [name, kind] of Object.entries(KINDS)) {
  for (const [how, shown] of [["change", (k) => k.then()], ["remove", (k) => k.none]]) {
    test(`the clock went back between two saves: ${name}, ${how} - the later save counts, and nothing is unsaved`, async () => {
      const one = await savedOn([], kind.make);
      assert.ok(one.length);
      const two = await savedOn(one, kind[how], { ms: -HOUR });
      assert.ok(two.length, "saved");
      for (const both of [[...one, ...two], [...two, ...one]]) {
        const v = await openWith(both);
        assert.deepEqual([kind.what(v), v.SS.state().dirty], [shown(kind), CLEAN]);
        await v.SS.save();
        assert.equal(v.sink.calls.length, 0);
        // And from there a third one, its clock further back.
        await clockAt(-2 * HOUR, async () => {
          kind.make(v);
          await v.SS.save();
        });
        const three = v.sink.calls.flatMap((call) => call.objects);
        assert.ok(three.length);
        v.close();
        const w = await openWith([...both, ...three]);
        assert.deepEqual([kind.what(w), w.SS.state().dirty], [kind.first(), CLEAN]);
        w.close();
      }
      if (name === "measurements") {
        const bo = await openWith([...one, ...two], asBo);
        assert.deepEqual(kind.what(bo), shown(kind));
        bo.close();
      }
    });

    test(`the clock went back during a session: ${name}, ${how} - the study's source lists nothing that was stored`, async () => {
      const one = await savedOn([], kind.make);
      const v = await openWith(one);
      v.source.addObjects = async () => ({ added: [], skipped: [], failed: [] });
      await clockAt(-HOUR, async () => {
        kind[how](v);
        await v.SS.save();
      });
      await v.studyStore.reloadStudyMetadata();
      await tick(20);
      assert.deepEqual([kind.what(v), v.SS.state().dirty], [shown(kind), CLEAN]);
      v.close();
    });
  }
}

test("the clock went back between two registrations of a pair: the later one is in force, and the third names it", async () => {
  const save = (has, dx, ms) => clockAt(ms, async () => {
    const v = await openWith(has);
    assert.ok(await v.SS.storeRegistration(regRecord(dx), regInstances()));
    const made = v.sink.calls.flatMap((call) => call.objects);
    v.close();
    return made;
  });
  const one = await save([], 5, 0);
  const two = await save(one, 6, -HOUR);
  const set = markerOfObj(two[0]).set;
  const v = await openWith([...one, ...two]);
  assert.deepEqual(DVObjects.latestOwn(v.entry.metadata, "ana", set).map((o) => o.sop), sopsOf(two));
  v.close();
  const three = await save([...one, ...two], 7, -2 * HOUR);
  assert.ok(markerOfObj(three[0]).supersedes.includes(two[0].sopInstanceUid));
});

test("several of one kind in force: the newest is shown, the reader is told once, and the next save supersedes all", async () => {
  for (const [name, what, change] of [
    ["key images", /key images/, (v) => v.ki.setItems([kiRef(SOP().ct2, SER().ct)])],
    ["a report", /report/, (v) => Object.assign(v.view, { findings: "Both." })],
  ]) {
    const kind = KINDS[name];
    const one = await savedOn([], kind.make);
    const two = await savedOn([], kind.change, { ms: HOUR });
    const v = await openWith([...two, ...one]);
    assert.deepEqual(kind.what(v), kind.then(), name);
    const told = () => v.status.filter((t) => /two/i.test(t) && what.test(t) && /newest/.test(t)).length;
    assert.equal(told(), 1, v.status.join(" | "));
    await v.studyStore.reloadStudyMetadata();
    await tick(20);
    assert.equal(told(), 1);
    change(v);
    if (name === "a report") {
      await v.SS.save();
      assert.equal(v.sink.calls.length, 0, "not over a text that the reader hasn't chosen over");
      for (const other of v.report.others()) v.report.choose(other.key, "keep");
    }
    await v.SS.save();
    const named = v.sink.calls[0].objects.flatMap((o) => markerOfObj(o).supersedes);
    for (const sop of sopsOf([...one, ...two])) assert.ok(named.includes(sop), name);
    assert.deepEqual(v.SS.state().dirty, CLEAN);
    v.close();
  }
  const reg = async (dx, ms) => clockAt(ms, async () => {
    const v = await openWith([]);
    await v.SS.storeRegistration(regRecord(dx), regInstances());
    v.close();
    return v.sink.calls[0].objects;
  });
  const both = [...await reg(5, HOUR), ...await reg(6, 0)];
  const v = await openWith(both);
  assert.equal(v.status.filter((t) => /registration/.test(t) && /newest/.test(t)).length, 1, v.status.join(" | "));
  await v.SS.storeRegistration(regRecord(7), regInstances());
  assert.deepEqual(markerOfObj(v.sink.calls[0].objects[0]).supersedes.slice().sort(), sopsOf(both).sort());
  v.close();
});

test("M4: a registration save replaces those of the pair the reader has seen or was told of", async () => {
  const reg = async (dx, ms) => clockAt(ms, async () => {
    const v = await openWith([]);
    await v.SS.storeRegistration(regRecord(dx), regInstances());
    v.close();
    return v.sink.calls[0].objects;
  });
  const [one, two] = [await reg(5, 0), await reg(6, HOUR)];
  const v = await openWith(one);
  // Another window's: in the study's metadata, and nothing said it changed.
  await v.source.addObjects(two);
  v.entry.metadata = await v.read();
  await v.SS.storeRegistration(regRecord(7), regInstances());
  assert.deepEqual(markerOfObj(v.sink.calls[0].objects[0]).supersedes, sopsOf(one));
  v.close();
  // Told of (the study's metadata changed): both are named.
  const w = await openWith(one);
  await w.source.addObjects(two);
  await w.studyStore.reloadStudyMetadata();
  await tick(20);
  assert.equal(w.status.filter((t) => /registration/.test(t) && /newest/.test(t)).length, 1, w.status.join(" | "));
  await w.SS.storeRegistration(regRecord(7), regInstances());
  assert.deepEqual(markerOfObj(w.sink.calls[0].objects[0]).supersedes.slice().sort(), sopsOf([...one, ...two]).sort());
  w.close();
});

// Two computers that both started from {a, b}: each save supersedes that one only.
async function fromOneStart(left, right, { ms = 0 } = {}) {
  const start = await savedOn([], (v) => (measure("a", "ct1", P1)(v), measure("b", "ct2")(v)));
  const one = await savedOn(start, left);
  const two = await savedOn(start, right, { ms });
  return { start, one, two, all: [...start, ...one, ...two] };
}

test("the same measurement in two saves, unchanged: shown once", async () => {
  const { all, one, two } = await fromOneStart(measure("c"), measure("d", "ct2"));
  for (const opts of [{}, asBo]) {
    const v = await openWith(all, opts);
    assert.deepEqual(shownIds(v), ["a", "b", "c", "d"]);
    if (!opts.identity) {
      await v.SS.save();
      const [made] = v.sink.calls[0].objects;
      assert.deepEqual(markerOfObj(made).supersedes.slice().sort(), sopsOf([...one, ...two]).sort());
      assert.equal(recordsOfObj(made).measurements.length, 4);
    }
    v.close();
  }
});

test("the same measurement in two saves, changed in one: the changed one was made from the other, shown", async () => {
  const { one, two, all } = await fromOneStart(
    (v) => v.store.update("a", { points: P2 }),
    measure("c", "ct1", [
      [4, 4],
      [6, 6],
    ]),
    { ms: HOUR },
  );
  for (const opts of [{}, asBo]) {
    const v = await openWith(all, opts);
    assert.deepEqual([shownIds(v), v.record("a").points], [["a", "b", "c"], P2]);
    if (!opts.identity) {
      await v.SS.save();
      const [made] = v.sink.calls[0].objects;
      assert.deepEqual(markerOfObj(made).supersedes.slice().sort(), sopsOf([...one, ...two]).sort());
    }
    v.close();
  }
});

for (const ms of [-HOUR, HOUR]) {
  test(`one measurement changed in two saves (clock ${ms / 1000} s off): two versions to keep`, async () => {
    const { all } = await fromOneStart(
      (v) => v.store.update("a", { points: P2 }),
      (v) => (
        v.store.update("a", { points: P3 }),
        measure("c", "ct1", [
          [4, 4],
          [6, 6],
        ])(v)
      ),
      { ms },
    );
    const versions = (v) => v.store.list({ studyUid: F.STUDY_A1 }).filter((r) => r.id === "a" || r.versionOf === "a");
    const notes = (v) => versions(v).map((r) => Measurements.versionNote(r, v.store.list({ studyUid: F.STUDY_A1 })));
    const points = (v) =>
      versions(v)
        .map((r) => JSON.stringify(r.points))
        .sort();
    for (const opts of [{}, asBo]) {
      for (const objects of [all, all.slice().reverse()]) {
        const v = await openWith(objects, opts);
        assert.deepEqual(points(v), pts(P3, P2));
        assert.deepEqual(notes(v), ["one of 2 versions", "one of 2 versions"]);
        assert.equal(v.store.list({ studyUid: F.STUDY_A1 }).length, 4);
        await v.studyStore.reloadStudyMetadata();
        await tick(20);
        assert.equal(v.store.list({ studyUid: F.STUDY_A1 }).length, 4, "read again, nothing is doubled");
        v.close();
      }
    }
    // Both kept: one object has both, and they stay marked.
    const v = await openWith(all);
    await v.SS.save();
    const kept = v.sink.calls[0].objects;
    assert.equal(kept.length, 1);
    assert.equal(recordsOfObj(kept[0]).measurements.length, 4);
    assert.deepEqual(v.SS.state().dirty, CLEAN);
    v.close();
    const w = await openWith([...all, ...kept]);
    assert.deepEqual(
      [points(w), notes(w), w.SS.state().dirty],
      [pts(P3, P2), ["one of 2 versions", "one of 2 versions"], CLEAN],
    );
    // One deleted: the other is a measurement like any.
    const old = versions(w).find((r) => JSON.stringify(r.points) === JSON.stringify(P3));
    w.store.remove(old.id);
    await w.SS.save();
    const last = w.sink.calls[0].objects;
    assert.deepEqual([points(w), notes(w)], [pts(P2), [""]]);
    w.close();
    const x = await openWith([...all, ...kept, ...last]);
    assert.deepEqual([points(x), x.SS.state().dirty], [pts(P2), CLEAN]);
    x.close();
  });
}

test("an unsaved change here and another one saved elsewhere meanwhile: both are shown; what wasn't changed there stays as it is here", async () => {
  const start = await savedOn([], (v) => (measure("a", "ct1", P1)(v), measure("b", "ct2")(v)));
  const v = await openWith(start);
  v.store.update("a", { points: P2 });
  v.store.update("b", { points: P2 });
  const there = await savedOn(start, (w) => w.store.update("a", { points: [[5, 5], [6, 6]] }));
  await v.source.addObjects(there);
  await v.studyStore.reloadStudyMetadata();
  await tick(20);
  assert.deepEqual(pointsShown(v), pts(P2, P2, [[5, 5], [6, 6]]));
  assert.deepEqual(v.record("a").points, P2);
  await v.SS.save();
  assert.equal(recordsOfObj(v.sink.calls[0].objects[0]).measurements.length, 3);
  assert.deepEqual(v.SS.state().dirty, CLEAN);
  v.close();
});

test("a deletion hides what it names, and not the marks of a save that it doesn't know", async () => {
  for (const ms of [-HOUR, HOUR]) {
    const one = await savedOn([], (v) => (KINDS.measurements.make(v), KINDS["key images"].make(v)));
    const gone = await savedOn(one, (v) => (KINDS.measurements.remove(v), KINDS["key images"].remove(v)), { ms });
    const other = await savedOn([], (v) => (measure("z", "ct2")(v), KINDS["key images"].change(v)));
    const v = await openWith([...one, ...other, ...gone]);
    assert.deepEqual([shownIds(v), kiSops(v.ki.items())], [["z"], [SOP().mr]]);
    assert.deepEqual(v.SS.state().dirty, CLEAN);
    v.close();
    const bo = await openWith([...one, ...other, ...gone], asBo);
    assert.deepEqual(shownIds(bo), ["z"]);
    bo.close();
  }
});

test("a save split into presentation groups is one save; two of them beside each other are two", async () => {
  const patch = (md) => {
    for (const s of md.series) for (const i of s.instances) if (i.SOPInstanceUID === SOP().ct2) i.RescaleIntercept = -1000;
    return md;
  };
  const split = async (ids, ms) => clockAt(ms, async () => {
    const v = await withParts({ patch });
    v.sink.queues = () => false;
    ids.forEach((id, i) => measure(id, i ? "ct2" : "ct1")(v));
    await v.SS.save();
    v.close();
    return v.sink.calls.flatMap((call) => call.objects);
  });
  const one = await split(["a", "b"], 0);
  assert.equal(one.length, 2);
  const v = await openWith(one, { patch });
  assert.deepEqual([shownIds(v), v.SS.state().dirty], [["a", "b"], CLEAN]);
  assert.ok(!v.status.some((t) => TOGETHER.test(t)));
  v.close();
  const two = await split(["c", "d"], -HOUR);
  const w = await openWith([...one, ...two], { patch });
  assert.deepEqual(shownIds(w), ["a", "b", "c", "d"]);
  assert.match(w.status.at(-1), /Measurements of two saves/);
  await w.SS.save();
  const named = w.sink.calls.flatMap((call) => call.objects).flatMap((o) => markerOfObj(o).supersedes);
  assert.deepEqual([...new Set(named)].sort(), sopsOf([...one, ...two]).sort());
  assert.deepEqual(w.SS.state().dirty, CLEAN);
  w.close();
});

test("another reader who has the study open: what is replaced goes from the view when the new object comes in", async () => {
  const one = await savedOn([], (v) => (measure("a", "ct1", P1)(v), measure("b", "ct2")(v)));
  const two = await savedOn(one, (v) => (v.store.update("a", { points: P2 }), v.store.remove("b")));
  const bo = await openWith(one, asBo);
  measure("c", "ct2", [[4, 4], [6, 6]])(bo);
  await bo.source.addObjects(two);
  await bo.studyStore.reloadStudyMetadata();
  await tick(20);
  assert.deepEqual(pointsShown(bo), pts(P2, [[4, 4], [6, 6]]));
  assert.ok(bo.record("a").readOnly && !bo.record("c").readOnly);
  bo.close();
});

// ---- two viewers on one draft ----

// Two viewers of Ana's with one draft that has `work`, unsaved; the second one's clock an hour behind.
async function onOneDraft(work) {
  const { shared, sinkFor } = sharedDrafts();
  const sink = () => {
    const { loadDraft, saveDraft } = sinkFor();
    return Object.assign(queueSink(), { loadDraft, saveDraft });
  };
  const first = await withParts({ sink: sink(), locks: null });
  work(first);
  first.SS.changed();
  await first.SS.flushDraft();
  first.close();
  await tick(20);
  const a = await withParts({ sink: sink(), locks: null });
  const b = await clockAt(-HOUR, () => withParts({ sink: sink(), locks: null }));
  const write = async (...list) => {
    for (const v of list) {
      await clockAt(v === b ? -HOUR : 0, async () => {
        v.SS.changed();
        await v.SS.flushDraft();
      });
    }
  };
  const part = (name) => ((entryOf(shared.draft) || {}).parts || {})[name] || {};
  return { shared, sink, a, b, write, part, marks: () => (part("measurements").records || []).map((r) => JSON.stringify(r.points)).sort(), close: () => (a.close(), b.close()) };
}

test("two viewers on one draft: a change by the one whose clock is behind isn't lost to the other's older copy", async () => {
  const d = await onOneDraft((v) => (measure("a", "ct1", P1)(v), Object.assign(v.view, { findings: "One." })));
  d.b.store.update("a", { points: P2 });
  d.b.view.findings = "Two.";
  await d.write(d.b, d.a, d.b, d.a);
  assert.deepEqual(d.marks(), pts(P2));
  assert.equal(d.part("report").findings, "Two.");
  d.close();
  const v = await withParts({ sink: d.sink(), locks: null });
  assert.deepEqual([pointsShown(v), v.view.findings], [pts(P2), "Two."]);
  v.close();
});

test("two viewers on one draft: a viewer whose copy is as it was shows the other's change, and saves that", async () => {
  const d = await onOneDraft(measure("a", "ct1", P1));
  d.b.store.update("a", { points: P2 });
  await d.write(d.b, d.a);
  assert.deepEqual(pointsShown(d.a), pts(P2));
  assert.match(d.a.status.at(-1), /another window.*1 changed/);
  await d.a.SS.save();
  assert.deepEqual(recordsOfObj(d.a.sink.calls[0].objects[0]).measurements.map((m) => m.points), [P2]);
  d.close();
});

test("two viewers on one draft both change a measurement: both versions are kept, however often they write", async () => {
  const d = await onOneDraft((v) => (measure("a", "ct1", P1)(v), measure("b", "ct2")(v)));
  d.a.store.update("a", { points: P2 });
  d.b.store.update("a", { points: [[5, 5], [6, 6]] });
  const b = JSON.stringify([[1, 1], [9, 9]]);
  for (const order of [[d.a, d.b], [d.b, d.a], [d.a, d.a, d.b]]) {
    await d.write(...order);
    assert.deepEqual(d.marks(), [...pts(P2, [[5, 5], [6, 6]]), b].sort());
  }
  // One of them goes on changing its own.
  d.b.store.update("a", { points: [[5, 5], [7, 7]] });
  await d.write(d.b, d.a, d.b);
  assert.deepEqual(d.marks(), [...pts(P2, [[5, 5], [7, 7]]), b].sort());
  d.close();
  const v = await withParts({ sink: d.sink(), locks: null });
  assert.equal(v.store.list({ studyUid: F.STUDY_A1 }).length, 3);
  assert.equal(v.store.list({ studyUid: F.STUDY_A1 }).filter((r) => Measurements.versionNote(r, v.store.list({ studyUid: F.STUDY_A1 }))).length, 2, "marked");
  v.close();
});

test("two versions from a draft, both saved: a change or a deletion of one leaves the other, in the draft and after reopening", async () => {
  const d = await onOneDraft(measure("a", "ct1", P1));
  d.a.store.update("a", { points: P2 });
  d.b.store.update("a", { points: [[5, 5], [6, 6]] });
  await d.write(d.a, d.b, d.a);
  await tick(40);
  d.close();
  const v = await withParts({ sink: d.sink(), locks: null });
  v.sink.queues = () => false;
  await v.SS.save();
  const saved = v.sink.calls[0].objects;
  assert.deepEqual(recordsOfObj(saved[0]).measurements.map((m) => JSON.stringify(m.points)).sort(), pts(P2, [[5, 5], [6, 6]]));
  v.close();
  for (const how of ["change", "remove"]) {
    for (const at of [0, 1]) {
      const { shared, sinkFor } = sharedDrafts();
      const w = await withParts({ sink: sinkFor(), locks: null, preload: saved });
      const [one, other] = at ? w.MS.ownRecords().reverse() : w.MS.ownRecords();
      const left = JSON.stringify(other.points);
      if (how === "change") w.store.update(one.id, { points: P1 });
      else w.store.remove(one.id);
      measure("z", "ct2")(w);
      for (let i = 0; i < 2; i += 1) {
        w.SS.changed();
        await w.SS.flushDraft();
      }
      w.close();
      await tick(20);
      const x = await withParts({ sink: sinkFor(), locks: null, preload: saved });
      await tick(20);
      const want = [left, JSON.stringify([[1, 1], [9, 9]]), ...(how === "change" ? pts(P1) : [])].sort();
      assert.deepEqual(pointsShown(x), want, `${how} ${at}`);
      await x.SS.flushDraft();
      assert.deepEqual(shared.draft.users.ana.parts.measurements.records.map((r) => JSON.stringify(r.points)).sort(), want);
      x.close();
    }
  }
});

test("two versions in a draft, not saved: one viewer's change or deletion of either leaves the other", async () => {
  for (const how of ["change", "remove", "remove and undo"]) {
    for (const at of [0, 1]) {
      const d = await onOneDraft(measure("a", "ct1", P1));
      d.a.store.update("a", { points: P2 });
      d.b.store.update("a", { points: [[5, 5], [6, 6]] });
      await d.write(d.a, d.b, d.a, d.b);
      await tick(40);
      d.close();
      const [x, y] = [await withParts({ sink: d.sink(), locks: null }), await withParts({ sink: d.sink(), locks: null })];
      const list = x.MS.ownRecords();
      assert.equal(list.length, 2);
      const [one, other] = at ? list.reverse() : list;
      const left = JSON.stringify(other.points);
      const was = { ...one };
      if (how === "change") x.store.update(one.id, { points: P1 });
      else x.store.remove(one.id);
      await d.write(x, y, x);
      await tick(40);
      if (how === "remove and undo") {
        x.store.add(was);
        await d.write(x, y, x);
        await tick(40);
      }
      const want = [left, ...(how === "change" ? pts(P1) : how === "remove" ? [] : [JSON.stringify(was.points)])].sort();
      // (What another window adds is in the draft, and shown there when it is opened again.)
      for (const v of how === "remove and undo" ? [x] : [x, y]) assert.deepEqual(pointsShown(v), want, `${how} ${at}`);
      assert.deepEqual(d.marks(), want, `${how} ${at}, the draft`);
      x.close();
      y.close();
    }
  }
});

test("two viewers on one draft, one changes what the other deletes: the change stays, whoever writes last", async () => {
  for (const order of [["a", "b"], ["b", "a"]]) {
    const d = await onOneDraft((v) => (measure("a", "ct1", P1)(v), measure("b", "ct2")(v)));
    d.a.store.remove("a");
    d.b.store.update("a", { points: P2 });
    const all = order.map((x) => d[x]);
    await d.write(...all, ...all, ...all);
    assert.deepEqual((d.part("measurements").records || []).map((r) => [r.id, r.points]).filter(([id]) => id === "a"), [["a", P2]]);
    d.close();
  }
});

test("two viewers on one draft: what one deletes doesn't come back, the only work there is too; made again it stays", async () => {
  const d = await onOneDraft((v) => (measure("a", "ct1", P1)(v), v.ki.setItems([kiRef(SOP().ct1, SER().ct)])));
  d.b.store.remove("a");
  d.b.ki.setItems([]);
  assert.deepEqual(d.b.SS.state().dirty, CLEAN);
  await d.write(d.b, d.a, d.b, d.a);
  assert.deepEqual([d.marks(), d.part("keyImages").items || []], [[], []]);
  // The other viewer lets go of it too, so that no save of its brings it back.
  assert.deepEqual([shownIds(d.a), d.a.ki.items(), d.a.SS.state().dirty], [[], [], CLEAN]);
  await d.a.SS.save();
  assert.equal(d.a.sink.calls.length, 0);
  // What is left of it in the draft is no work: nothing is said, and nothing asked.
  const v = await withParts({ sink: d.sink(), locks: null });
  assert.deepEqual([shownIds(v), v.SS.state().dirty, v.SS.unsavedText(), v.status], [[], CLEAN, "", []]);
  measure("a", "ct1", P2)(v);
  v.ki.setItems([kiRef(SOP().ct1, SER().ct)]);
  v.SS.changed();
  await v.SS.flushDraft();
  await d.write(d.a, d.b);
  assert.deepEqual([d.marks(), kiSops(d.part("keyImages").items || [])], [pts(P2), [SOP().ct1]]);
  v.close();
  d.close();
});

test("what is left of deletions goes from the draft after seven days", async () => {
  const d = await onOneDraft(measure("a", "ct1", P1));
  d.b.store.remove("a");
  await d.write(d.b);
  await tick(40); // the other viewer has seen it too
  d.close();
  assert.ok(d.shared.draft, "kept for a viewer that still has the measurement");
  await clockAt(8 * 24 * HOUR, async () => {
    const v = await withParts({ sink: d.sink(), locks: null });
    await tick(40);
    assert.equal(d.shared.draft, null);
    v.close();
  });
});

test("a draft without histories loads as before, and what is changed then beats it whatever the clock", async () => {
  const d = await onOneDraft((v) => (measure("a", "ct1", P1)(v), measure("b", "ct2")(v), v.ki.setItems([kiRef(SOP().ct1, SER().ct)]), Object.assign(v.view, { findings: "One." })));
  d.close();
  const strip = (v) => {
    if (Array.isArray(v)) return v.map(strip);
    if (!v || typeof v !== "object") return v;
    const kept = Object.entries(v).filter(([k]) => !["hist", "gone"].includes(k));
    return Object.fromEntries(kept.map(([k, x]) => [k, strip(x)]));
  };
  const old = strip(JSON.parse(JSON.stringify(d.shared.draft)));
  d.shared.draft = JSON.parse(JSON.stringify(old));
  const a = await withParts({ sink: d.sink(), locks: null });
  const b = await withParts({ sink: d.sink(), locks: null });
  assert.deepEqual([shownIds(b), kiSops(b.ki.items()), b.view.findings], [["a", "b"], [SOP().ct1], "One."]);
  b.store.remove("b");
  await clockAt(-HOUR, async () => {
    b.store.update("a", { points: P2 });
    b.view.findings = "Two.";
    b.SS.changed();
    await b.SS.flushDraft();
  });
  a.SS.changed();
  await a.SS.flushDraft();
  const parts = entryOf(d.shared.draft).parts;
  assert.deepEqual([parts.measurements.records.map((r) => [r.id, r.points]), parts.report.findings], [[["a", P2]], "Two."]);
  a.close();
  b.close();
});

// ---- what a second tab and a slow store say ----

test("a second tab opened while work is refused later: its \"Saving...\" ends when the draft says so", async () => {
  const { shared, sinkFor } = sharedDrafts();
  const sink = () => {
    const { loadDraft, saveDraft } = sinkFor();
    return Object.assign(queueSink(), { loadDraft, saveDraft });
  };
  const { sink: first, open } = waitingSink();
  Object.assign(first, sinkFor(), { store: first.store });
  const a = await withParts({ sink: Object.assign(sink(), { before: first.before }), locks: null });
  const making = WAYS["a saved image"].make(a);
  await until(() => a.sink.calls.length, "store()");
  const b = await withParts({ sink: sink(), locks: null });
  open();
  await making;
  await until(() => b.SS.state().queued === 1, "queued");
  a.sink.tell(lastUids(a)[0], "failed", "full");
  // Nobody touches the second tab.
  await until(() => b.SS.state().dirty.objects === 1, "the failure");
  assert.match(b.status.at(-1), /^Not saved: .*full/);
  assert.ok(shared.draft);
  a.close();
  b.close();
});

test("sent again here, where another tab's later sendings aren't known: one Save is enough", async () => {
  const { shared, a, on, open } = await twoComputers(0);
  await WAYS["a saved image"].make(a);
  const [sop] = lastUids(a);
  a.sink.tell(sop, "failed", "full");
  await a.SS.flushDraft();
  const b = await open();
  for (let i = 0; i < 2; i += 1) {
    await b.SS.save();
    b.sink.tell(sop, "failed", "full");
    await b.SS.flushDraft();
  }
  await on(a, () => a.SS.save());
  await a.SS.flushDraft();
  assert.deepEqual([a.SS.state().dirty, a.SS.state().queued, itemOf(shared.draft, sop).state], [CLEAN, 1, "queued"]);
  a.close();
  b.close();
});

test("\"no copy is kept\" goes from the status line once a slow draft store has answered", async () => {
  const sink = queueSink();
  const { saveDraft } = sink;
  const v = await withParts({ sink, draftWaitMs: 20 });
  let answer;
  const gate = new Promise((r) => (answer = r));
  sink.saveDraft = async (...args) => (await gate, saveDraft(...args));
  await WAYS["a saved image"].make(v);
  assert.match(v.status.at(-1), /^Saving 1 object.*no copy is kept/);
  answer();
  await until(() => !/no copy/.test(v.SS.state().status), "the line to be renewed");
  assert.equal(v.status.at(-1), "Saving 1 object...");
  v.close();
});

// The line of a save stays when a slow draft store of an earlier save answers while this one ends. When that is depends
// on timing: the answer comes 0 to 12 ms after the second save's store returned.
for (const ms of Array.from({ length: 13 }, (_, i) => i)) {
  test(`a slow draft store answering during a later save's end leaves that save's line (${ms} ms)`, async () => {
    const sink = queueSink();
    const { saveDraft, store } = sink;
    const v = await withParts({ sink, draftWaitMs: 20 });
    let answer;
    const gate = new Promise((r) => (answer = r));
    sink.saveDraft = async (...args) => (await gate, saveDraft(...args));
    await WAYS["a saved image"].make(v);
    assert.match(v.status.at(-1), /^Saving 1 object.*no copy is kept/);
    sink.store = async (...args) => {
      const res = await store(...args);
      setTimeout(answer, ms);
      return res;
    };
    v.add({ id: "a", sop: SOP().ct1, series: SER().ct });
    v.add({ id: "b", sop: SOP().mr, series: SER().mr });
    await v.SS.save();
    await until(() => !/no copy/.test(v.SS.state().status), "the draft store to answer");
    assert.equal(v.SS.state().status, "Saving 2 objects...", v.status.join(" | "));
    assert.equal(v.SS.state().queued, 3, v.status.join(" | "));
    v.close();
  });
}

// ---- windows of one person, on one study and one draft
// ----------------------------------------------------------------

// What each test plays: open() -> a window; its draft is written at the end of each step, as by its timer.
function oneDesk() {
  const { shared, sinkFor } = sharedDrafts();
  const study = [];
  const windows = [];
  const locks = fakeLocks(shared);
  const draft = async () => {
    for (const w of windows) await w.SS.flushDraft();
  };
  const desk = {
    shared, study, draft,
    async open(opts = {}) {
      const sink = queueSink();
      sink.queues = () => false;
      if (opts.drafts !== false)
        Object.assign(sink, { loadDraft: sinkFor().loadDraft, saveDraft: sinkFor().saveDraft });
      const v = await withParts({ sink, locks, preload: study.slice(), debounceMs: 2 ** 30, ...opts });
      await tick(5);
      const has = new Set(study);
      // Reading the study again finds what the others saved, as a host's would.
      const reload = v.studyStore.reloadStudyMetadata;
      v.studyStore.reloadStudyMetadata = async (...args) => {
        await v.source.addObjects(study.filter((o) => !has.has(o)));
        for (const o of study) has.add(o);
        return reload(...args);
      };
      Object.assign(v, {
        async saves(how) {
          const calls = sink.calls.length;
          await v.SS.save(how);
          const made = sink.calls.slice(calls).flatMap((call) => call.objects);
          study.push(...made);
          if (!how || !how.quiet) await draft();
          return made;
        },
        async reads() {
          await v.source.addObjects(study.filter((o) => !has.has(o)));
          for (const o of study) has.add(o);
          await v.studyStore.reloadStudyMetadata();
          await tick(5);
          await draft();
        },
        async change(id, points) {
          v.store.update(id, { points });
          await draft();
        },
        async remove(id) {
          v.store.remove(id);
          await draft();
        },
        async write(text) {
          v.view.findings = text;
          v.SS.changed();
          await draft();
        },
        async leave() {
          await v.SS.flushDraft();
          windows.splice(windows.indexOf(v), 1);
          v.close();
        },
        shows: () => pointsShown(v),
      });
      windows.push(v);
      return v;
    },
    async leaveAll() {
      for (const w of windows.slice()) await w.leave();
    },
    // What another reader sees in the study, and the owner without the draft.
    async inStudy() {
      const seen = [];
      for (const opts of [asBo, {}]) {
        const v = await desk.open({ drafts: false, ...opts });
        seen.push(pointsShown(v));
        await v.leave();
      }
      assert.deepEqual(seen[0], seen[1], "the same for another reader");
      return seen[0];
    },
  };
  return desk;
}
const M = (id, points = P1) => (v) => v.add({ id, sop: SOP().ct1, series: SER().ct, points });
const P4 = [[4, 4], [6, 6]];

test("a stored mark nobody deleted never leaves with a draft that lacks it (three windows, one save)", async () => {
  const desk = oneDesk();
  const a = await desk.open();
  M("m")(a);
  await desk.draft();
  const b = await desk.open();
  a.store.update("m", { points: P3 });
  b.store.update("m", { points: P4 });
  await desk.draft();
  const c = await desk.open();
  assert.deepEqual(c.shows(), pts(P3, P4));
  await c.saves({ quiet: true });
  await b.SS.flushDraft();
  const d = await desk.open();
  assert.deepEqual(d.shows(), pts(P3, P4));
  await d.SS.flushDraft();
  for (const w of [a, b, c, d]) w.close();
  const e = await desk.open();
  assert.deepEqual(e.shows(), pts(P3, P4));
  await e.saves();
  await e.leave();
  assert.deepEqual(await desk.inStudy(), pts(P3, P4));
});

test("a stored mark nobody deleted never leaves with a draft that lacks it (a fourth window open)", async () => {
  const desk = oneDesk();
  const a = await desk.open();
  M("m")(a);
  await a.saves();
  const b = await desk.open();
  const c = await desk.open();
  b.store.update("m", { points: P3 });
  c.store.update("m", { points: P4 });
  await desk.draft();
  const d = await desk.open();
  await c.saves();
  await d.reads();
  await desk.leaveAll();
  const e = await desk.open();
  assert.deepEqual(e.shows(), pts(P3, P4));
  await e.saves();
  await e.leave();
  assert.deepEqual(await desk.inStudy(), pts(P3, P4));
});

for (const [name, saved, read] of [
  ["unsaved", false, false],
  ["saved before", true, false],
  ["saved before, and the study read again", true, true],
]) {
  test(`two windows change one mark and both save: two versions, each once (${name})`, async () => {
    const desk = oneDesk();
    const a = await desk.open();
    M("m")(a);
    await desk.draft();
    if (saved) await a.saves();
    const b = await desk.open();
    a.store.update("m", { points: P3 });
    b.store.update("m", { points: P4 });
    await desk.draft();
    await a.saves();
    if (read) await b.reads();
    await b.saves();
    if (read) await a.reads();
    await desk.leaveAll();
    const c = await desk.open();
    assert.deepEqual(c.shows(), pts(P3, P4));
    await c.saves();
    assert.deepEqual(c.shows(), pts(P3, P4));
    await c.leave();
    assert.deepEqual(await desk.inStudy(), pts(P3, P4));
  });
}

test("a change made from a version that another window saved replaces it", async () => {
  const desk = oneDesk();
  const a = await desk.open();
  M("m")(a);
  await desk.draft();
  const b = await desk.open();
  await a.change("m", P3);
  await a.saves();
  assert.deepEqual(b.shows(), pts(P3), "taken over");
  await b.change("m", P4);
  await desk.leaveAll();
  const c = await desk.open();
  assert.deepEqual(c.shows(), pts(P4));
  await c.saves();
  await c.leave();
  assert.deepEqual(await desk.inStudy(), pts(P4));
});

for (const last of ["the one that deleted it", "the other one"]) {
  test(`an unsaved deletion of a stored mark holds with another window open; ${last} closes last`, async () => {
    const desk = oneDesk();
    const a = await desk.open();
    M("m")(a);
    await a.saves();
    const b = await desk.open();
    await a.remove("m");
    for (const w of last === "the other one" ? [a, b] : [b, a]) await w.leave();
    const c = await desk.open();
    assert.deepEqual(c.shows(), []);
    assert.ok(c.SS.state().dirty.measurements, "the deletion isn't saved yet");
    await c.saves();
    await c.leave();
    assert.deepEqual(await desk.inStudy(), []);
  });
}

// I4: a saved deletion hides the version that it names, also where a save that didn't know of it kept that version
// unchanged (keeping is no decision about it); what was changed, or made, since stays.
test("I4: a deleted mark doesn't come back through a save that kept it unchanged; a changed one stays", async () => {
  const base = await savedOn([], (v) => (M("m")(v), M("k", P3)(v)));
  const gone = await savedOn(base, (v) => v.store.remove("m"));
  const kept = await savedOn(base, M("n", P2));
  const changed = await savedOn(base, (v) => v.store.update("m", { points: P2 }));
  for (const order of [[...base, ...gone, ...kept], [...kept, ...gone, ...base], [...gone, ...base, ...kept]]) {
    for (const opts of [{}, asBo]) {
      const v = await openWith(order, opts);
      assert.deepEqual(shownIds(v), ["k", "n"], JSON.stringify(opts));
      assert.ok(!v.status.some((t) => /deleted .*shown again/.test(t)), v.status.join(" | "));
      v.close();
    }
  }
  const v = await openWith([...base, ...gone, ...changed]);
  assert.deepEqual(pointsShown(v), pts(P2, P3), "made after the version that was deleted");
  v.close();
  // In the window that deleted it, when the other object arrives; and its next save keeps it deleted.
  const x = await openWith([...base, ...gone]);
  await x.source.addObjects(kept);
  await x.studyStore.reloadStudyMetadata();
  await tick(20);
  assert.deepEqual(shownIds(x), ["k", "n"]);
  x.store.update("n", { points: P1 });
  await x.SS.save();
  const last = x.sink.calls.at(-1).objects;
  x.close();
  const w = await openWith([...base, ...gone, ...kept, ...last], asBo);
  assert.deepEqual(shownIds(w), ["k", "n"]);
  w.close();
});

test("I4: one window deletes a mark that another has unchanged from the draft and saved on its own", async () => {
  const desk = oneDesk();
  const a = await desk.open();
  a.add({ id: "k", sop: SOP().ct1, series: SER().ct });
  await a.change("k", P2);
  const b = await desk.open();
  assert.deepEqual(shownIds(b), ["k"]);
  await a.saves();
  b.add({ id: "j", sop: SOP().ct2, series: SER().ct });
  await b.saves(); // its object doesn't know a's, and has k as it was
  await a.remove("k");
  await a.saves();
  await a.leave();
  await b.leave();
  for (const opts of [{ drafts: false }, { drafts: false, ...asBo }]) {
    const w = await desk.open(opts);
    assert.deepEqual(shownIds(w), ["j"], JSON.stringify(opts));
    assert.ok(!w.status.some((t) => /deleted .*shown again/.test(t)), w.status.join(" | "));
    w.close();
  }
});

test("I4: deleted key images don't come back through a key image save that kept them unchanged", async () => {
  const base = await savedOn([], KINDS["key images"].make);
  const gone = await savedOn(base, (v) => v.ki.setItems([]));
  const there = await savedOn(base, (v) => v.ki.setItems([...v.ki.items(), kiRef(SOP().mr, SER().mr)]));
  for (const opts of [{}, asBo]) {
    const v = await openWith([...base, ...gone, ...there], opts);
    if (!opts.identity) assert.deepEqual(kiSops(v.ki.items()), [SOP().mr]);
    assert.ok(!v.status.some((t) => /key image .*shown again/.test(t)), v.status.join(" | "));
    v.close();
  }
});

test("a report that was saved elsewhere is never replaced by an older copy of it", async () => {
  const desk = oneDesk();
  const a = await desk.open();
  await a.write("Old words.");
  const b = await desk.open();
  assert.equal(b.view.findings, "Old words.");
  await a.write("Final words.");
  await a.saves();
  await b.reads();
  assert.equal(b.view.findings, "Final words.");
  assert.deepEqual(await b.saves(), [], "an idle window's Save sends no report");
  await desk.leaveAll();
  const c = await desk.open();
  assert.deepEqual([c.view.findings, c.report.others(), c.SS.state().dirty], ["Final words.", [], CLEAN]);
  await c.leave();
});

for (const how of ["take", "keep", "join"]) {
  test(`two texts of a report that don't know of each other: the save waits for a choice (${how})`, async () => {
    const desk = oneDesk();
    const a = await desk.open();
    const b = await desk.open();
    a.view.findings = "From a.";
    b.view.findings = "From b.";
    a.SS.changed();
    b.SS.changed();
    await a.saves();
    await b.reads();
    assert.deepEqual(
      [b.view.findings, b.report.others().map((o) => [o.from, o.findings])],
      ["From b.", [["study", "From a."]]],
    );
    for (const opts of [undefined, { only: ["report"] }]) assert.deepEqual(await b.saves(opts), []);
    assert.match(b.status.at(-1), /another text of it.*read and choose in the Report tab/);
    assert.equal(b.report.choose("another", how), false);
    assert.equal(b.report.choose(b.report.others()[0].key, how), true);
    const want = { take: "From a.", keep: "From b.", join: "From b.\n\nFrom a." }[how];
    assert.equal(b.view.findings, want);
    const [made] = await b.saves();
    if (how === "take") assert.equal(made, undefined, "as it is in the study");
    else {
      assert.equal(recordsOfObj(made).findings, want);
      assert.deepEqual(markerOfObj(made).supersedes, [desk.study[0].sopInstanceUid]);
    }
    await desk.leaveAll();
    const c = await desk.open();
    assert.deepEqual([c.view.findings, c.report.others()], [want, []]);
    await c.leave();
  });
}

test("a report restored from a draft isn't saved with the rest; its own Save saves it", async () => {
  const desk = oneDesk();
  const a = await desk.open();
  await a.write("Words.");
  await a.leave();
  const b = await desk.open();
  M("m")(b);
  assert.deepEqual((await b.saves()).map((o) => o.kind), ["gsps"]);
  assert.match(b.status.at(-1), /Save report/);
  assert.equal(b.SS.state().dirty.report, true);
  assert.deepEqual((await b.saves({ only: ["report"] })).map((o) => o.kind), ["sr"]);
  assert.deepEqual(b.SS.state().dirty, CLEAN);
  await b.leave();
});

// N2: Save report in a window that hasn't read the study since another window stored the report.
for (const [name, play] of [
  ["the same text", async (a) => a.saves({ only: ["report"] })],
  // Not in the draft before it is saved: b keeps the older copy.
  [
    "an older copy of the text",
    async (a) => ((a.view.findings = "Final words."), a.SS.changed(), a.saves({ only: ["report"] })),
  ],
]) {
  test(`N2: Save report with ${name} as the study has: no second report, no later savedAt`, async () => {
    const desk = oneDesk();
    const a = await desk.open();
    await a.write("Old words.");
    const b = await desk.open({ drafts: true });
    assert.equal(b.view.findings, "Old words.");
    await play(a);
    const made = await b.saves({ only: ["report"] });
    assert.deepEqual(made.filter((o) => o.kind === "sr"), [], b.status.join(" | "));
    assert.equal(b.view.findings, a.view.findings);
    assert.equal(b.SS.state().dirty.report, false, b.status.join(" | "));
    await desk.leaveAll();
    const w = await desk.open({ drafts: false });
    assert.equal(w.SS.state().dirty.report, false);
    assert.ok(!w.status.some((t) => /saves of your report/.test(t)), w.status.join(" | "));
    await w.leave();
  });
}

test("N2: Save report with a text changed here, beside one another window stored: the choice first", async () => {
  const desk = oneDesk();
  const a = await desk.open();
  await a.write("Old words.");
  const b = await desk.open();
  b.view.findings = "Old words, and more."; // not in the draft yet
  b.SS.changed();
  await a.write("Final words.");
  await a.saves({ only: ["report"] });
  const made = await b.saves({ only: ["report"] });
  assert.deepEqual(made.map((o) => o.kind), [], b.status.join(" | "));
  assert.match(b.status.at(-1), /another text of it/);
  assert.deepEqual(b.report.others().map((o) => o.findings), ["Final words."]);
  b.report.choose(b.report.others()[0].key, "join");
  assert.deepEqual((await b.saves({ only: ["report"] })).map((o) => o.kind), ["sr"]);
  await desk.leaveAll();
});

test("N3: a save that took over another window's saved change and changed it: one mark, no word of two", async () => {
  const desk = oneDesk();
  const a = await desk.open();
  M("m")(a);
  await desk.draft();
  const b = await desk.open();
  await a.change("m", P3);
  await a.saves();
  assert.deepEqual(b.shows(), pts(P3), "taken over");
  await b.change("m", P4);
  await b.saves();
  await desk.leaveAll();
  for (const opts of [{}, { drafts: false }, { drafts: false, ...asBo }]) {
    const w = await desk.open(opts);
    const said = `${JSON.stringify(opts)} ${w.status.join(" | ")}`;
    if (w.shows().length === 1) assert.ok(!w.status.some((t) => TOGETHER.test(t)), said);
    await w.leave();
  }
});

test("what the next save replaces makes Save possible: two saves of the key images", async () => {
  const one = await savedOn([], KINDS["key images"].make);
  const two = await savedOn([], KINDS["key images"].change, { ms: HOUR });
  const v = await openWith([...one, ...two]);
  assert.equal(v.SS.state().dirty.keyImages, true);
  await v.SS.save();
  const [made] = v.sink.calls[0].objects;
  assert.deepEqual(markerOfObj(made).supersedes.slice().sort(), sopsOf([...one, ...two]).sort());
  assert.deepEqual(v.SS.state().dirty, CLEAN);
  v.close();
  const w = await openWith([...one, ...two, made]);
  assert.deepEqual([w.SS.state().dirty, w.status.filter((t) => /key images/.test(t))], [CLEAN, []]);
  w.close();
});

// ---- a part whose changes can't be worked out ----

const broken = (v, name, { dirty = true, build = false } = {}) => {
  const part = { name, dirty: () => ({ savable: 1 }), build: () => ({ objects: [] }), draft: () => ({}), restore() {} };
  const fail = () => { throw new TypeError("x is not a function"); };
  v.SS.register({ ...part, ...(dirty ? { dirty: fail } : {}), ...(build ? { build: fail } : {}) });
};

for (const [name, noun] of [["measurements", "measurements"], ["keyImages", "key images"], ["report", "report"]]) {
  test(`the ${noun} part can't say what changed: it counts as unsaved, the question comes, and a save says it and saves the rest`, async () => {
    const v = await withParts();
    assert.equal(v.SS.unsavedText(), "");
    broken(v, name);
    const st = v.SS.state();
    assert.equal(Number(st.dirty[name]), 1);
    assert.equal(st.unsavable, 1);
    const asked = `What changed in your ${noun} can't be worked out: leaving loses it, as it can't be saved or kept as a draft.`;
    for (const onlyLost of [true, false]) assert.equal(v.SS.unsavedText({ onlyLost }), asked);
    const said = `Your ${noun} could not be saved, as the viewer can't tell what changed there`;
    // Nothing else to save.
    let result = await v.SS.save();
    assert.equal(v.SS.state().status, said);
    assert.deepEqual(result.skipped, [{ part: name, reason: "unknown", text: said }]);
    assert.deepEqual([v.SS.state().lastError.kind, v.SS.state().lastError.error.message], [name, "x is not a function"]);
    // The other parts.
    if (name === "measurements") v.ki.setItems([kiRef(SOP().ct1, SER().ct)]);
    else v.add({ id: "a", sop: SOP().ct1, series: SER().ct });
    v.SS.changed();
    assert.equal(v.SS.unsavedText({ onlyLost: true }), asked);
    assert.equal(v.SS.unsavedText(), `1 change isn't saved. A draft keeps it for the next time the study is opened. ${asked}`);
    result = await v.SS.save();
    assert.equal(v.sink.calls.length, 1);
    assert.deepEqual(result.skipped.map((s) => s.part), [name]);
    assert.match(v.SS.state().status, new RegExp(`; ${said}$`));
    assert.equal(v.SS.state().lastError.kind, name);
    assert.equal(Number(v.SS.state().dirty[name]), 1, "still unsaved");
    assert.equal(v.SS.unsavedText(), asked);
    v.close();
  });

  test(`the ${noun} part can't be built: it stays unsaved, a save says it and saves the rest`, async () => {
    const v = await withParts();
    broken(v, name, { dirty: false, build: true });
    const said = `Your ${noun} could not be saved (x is not a function)`;
    await v.SS.save();
    assert.equal(v.SS.state().status, said);
    if (name === "measurements") v.ki.setItems([kiRef(SOP().ct1, SER().ct)]);
    else v.add({ id: "a", sop: SOP().ct1, series: SER().ct });
    await v.SS.save();
    assert.equal(v.sink.calls.length, 1);
    assert.match(v.SS.state().status, new RegExp(`; ${said.replace(/[()]/g, "\\$&")}$`));
    assert.equal(Number(v.SS.state().dirty[name]), 1);
    assert.equal(v.SS.state().lastError.kind, name);
    v.close();
  });
}

test("a part of another name that can't say what changed counts too", async () => {
  const v = await withParts();
  broken(v, "other");
  assert.match(v.SS.unsavedText({ onlyLost: true }), /^What changed in your other work can't be worked out: leaving loses it/);
  await v.SS.save();
  assert.match(v.SS.state().status, /^Your other work could not be saved/);
  v.close();
});

test("another user while the measurements can't say what changed: they stay on the page, under their user's name", async () => {
  const o = hostViewerOpts("Ana Lee");
  const v = await viewer({ sink: o.sink, identity: o.identity, identityApi: o.identityApi });
  await tick(20);
  v.add({ id: "a", sop: SOP().ct1, series: SER().ct });
  broken(v, "measurements");
  o.name = "Bo";
  await v.studyStore.reloadStudyMetadata();
  await tick(20);
  assert.equal(v.SS.user(), "bo");
  assert.equal(v.record("a").readOnly, true);
  assert.match(v.SS.state().status, /Ana Lee's unsaved measurements could not be kept as a draft/);
  v.close();
});

test("a mark in a plane keeps the image it was drawn over, through the draft", async () => {
  const v = await viewer();
  const plane = { origin: [0, 0, 0], rowDir: [1, 0, 0], colDir: [0, 1, 0] };
  const record = { ...v.addMpr("p"), plane, planeSop: SOP().ct1 };
  const kept = v.MS.toWorkspaceRecord(record, null);
  assert.equal(kept.planeSop, SOP().ct1);
  assert.equal(v.MS.recordFromWorkspace(kept, F.STUDY_A1).planeSop, SOP().ct1);
  assert.equal("planeSop" in v.MS.recordFromWorkspace({ ...kept, planeSop: undefined }, F.STUDY_A1), false);
  v.close();
});

// ---- the host's save (session.save()) ---------------------------------------------------------------------------------

const NOTHING = { saved: true, stored: [], queued: [], failed: [], skipped: [] };
// The answer, which a host decides by: lists, empty when there is nothing of it; `cancelled` is true or not there; and it is saved
// when nothing is in `failed` and `skipped` and it wasn't cancelled, never otherwise.
async function finish(v, uid = F.STUDY_A1) {
  const out = await v.SS.finish(uid);
  for (const name of ["stored", "queued", "failed", "skipped"]) assert.ok(Array.isArray(out[name]), name);
  assert.ok(out.cancelled === true || !("cancelled" in out));
  assert.equal(out.saved, !out.failed.length && !out.skipped.length && !out.cancelled);
  assert.equal(out.saved, !out.reason);
  assert.equal(out.saved, !out.message);
  return out;
}

test("the host's save: with nothing to save it is done at once, and asks nobody for a name", async () => {
  const identityApi = { ensure: () => assert.fail("asked") };
  const v = await viewer({ identityApi });
  assert.deepEqual(await finish(v), NOTHING);
  assert.deepEqual(v.status, []);
  assert.equal(v.sink.calls.length, 0);
  v.close();
});

test("the host's save stores marks, key images and the report, and says what is stored and what is on its way", async () => {
  const v = await withParts();
  v.sink.queues = (o) => o.kind === "gsps";
  v.add({ id: "a", sop: SOP().ct1, series: SER().ct });
  v.ki.setItems([kiRef(SOP().ct1, SER().ct)]);
  v.view.findings = "Text.";
  const out = await finish(v);
  const sent = v.sink.calls.flatMap((call) => call.objects);
  const of = (gsps) => sent.filter((o) => (o.kind === "gsps") === gsps).map((o) => o.sopInstanceUid);
  assert.equal(of(true).length, 1);
  assert.ok(of(false).length >= 2);
  assert.deepEqual(out, { saved: true, stored: of(false), queued: of(true), failed: [], skipped: [] });
  assert.deepEqual(v.SS.state().dirty, CLEAN);
  assert.deepEqual(await finish(v, undefined), NOTHING, "what is on its way isn't saved again");
  v.close();
});

test("the host's save twice at once is one save; a change made meanwhile is in it", async () => {
  const sink = fakeSink();
  let open;
  sink.gate = new Promise((resolve) => (open = resolve));
  const v = await viewer({ sink });
  v.add({ id: "a", sop: SOP().ct1, series: SER().ct });
  const both = [finish(v), finish(v)];
  while (!sink.calls.length) await tick(1);
  v.add({ id: "b", sop: SOP().ct2, series: SER().ct });
  open();
  const [one, two] = await Promise.all(both);
  assert.equal(one, two);
  assert.equal(one.saved, true);
  assert.equal(sink.calls.length, 2, "the first, and the change");
  assert.equal(one.stored.length, 2);
  assert.ok(v.record("a").gsps && v.record("b").gsps);
  v.close();
});

test("the host's save while the reader's own runs waits for it, and stores nothing twice", async () => {
  const v = await viewer();
  v.add({ id: "a", sop: SOP().ct1, series: SER().ct });
  const clicked = v.SS.save();
  assert.equal((await finish(v)).saved, true);
  await clicked;
  assert.equal(v.sink.calls.length, 1);
  v.close();
});

test("the host's save that the sink refuses says so, isn't tried again by itself, and the next one stores it", async () => {
  let full = true;
  const v = await viewer({ sink: fakeSink({ fail: () => (full ? "disk full" : null) }) });
  v.add({ id: "a", sop: SOP().ct1, series: SER().ct });
  const out = await finish(v);
  const [sop] = lastUids(v);
  assert.deepEqual([out.reason, out.stored], ["failed", []]);
  assert.deepEqual(out.failed.map((f) => [f.sopInstanceUid, f.error]), [[sop, "disk full"]]);
  assert.match(out.message, /disk full/);
  assert.equal(v.sink.calls.length, 1);
  full = false;
  assert.equal((await finish(v)).saved, true);
  v.close();
});

test("the host's save sends again what failed on its way", async () => {
  const v = await viewer({ sink: queueSink() });
  v.add({ id: "a", sop: SOP().ct1, series: SER().ct });
  await finish(v);
  const [sop] = lastUids(v);
  v.sink.tell(sop, "failed", "no room");
  const out = await finish(v);
  assert.deepEqual([out.saved, out.queued], [true, [sop]]);
  v.close();
});

test("the host's save names what can't be saved as it is, each time it is asked", async () => {
  const v = await viewer();
  v.add({ id: "a", sop: SOP().ct1, series: SER().ct });
  v.addMpr("p");
  const out = await finish(v);
  assert.deepEqual([out.reason, out.stored.length], ["unsavable", 1]);
  assert.deepEqual(out.skipped.map((s) => [s.part, s.id]), [["measurements", "p"]]);
  assert.match(out.message, /1 measurement not saved/);
  const again = await finish(v);
  assert.deepEqual([again.reason, again.stored, again.skipped], ["unsavable", [], out.skipped]);
  v.close();
});

const slideMark = (v, extra = {}) => v.store.add({
  id: "s", type: "length", studyUid: F.STUDY_A1, seriesUid: SER().ct, sopUid: SOP().ct1, space: "slide", points: [[0, 0], [10, 10]],
  sopClass: "1.2.840.10008.5.1.4.1.1.77.1.6", uid: "2.25.77", cal: { calibrated: true, colMm: 0.00025, rowMm: 0.00025 }, ...extra,
});

test("the host's save names a slide's measurements a sink without SR can't keep", async () => {
  const v = await viewer();
  slideMark(v);
  const out = await finish(v);
  assert.equal(out.reason, "unsavable");
  assert.deepEqual(out.skipped, [{ part: "measurements", id: "s", reason: "no_sr_sink" }]);
  assert.match(out.message, /SR/);
  v.close();
});

test("a slide's measurements: one slide SR in their own series, back editable, superseded by the next save, a tombstone when deleted", async () => {
  const sink = fakeSink();
  sink.capabilities.add("sr");
  const v = await viewer({ sink });
  slideMark(v);
  slideMark(v, { id: "c", type: "count", points: [[4, 4]], cls: 1, text: "Mitosis", uid: "2.25.78" });
  await v.SS.save();
  assert.equal(sink.calls.length, 1);
  const [sr] = sink.calls[0].objects;
  assert.equal(sink.calls[0].objects.length, 1);
  assert.equal(sr.kind, "sr");
  assert.equal(markerOfObj(sr).set, `slide:${SER().ct}`);
  assert.deepEqual(recordsOfObj(sr).measurements.map((m) => [m.id, m.space, m.uid, m.cls]), [["s", "slide", "2.25.77", undefined], ["c", "slide", "2.25.78", 1]]);
  assert.equal(v.record("s").gsps, sr.sopInstanceUid);
  const back = v.MS.recordsFromMetadata(v.entry.metadata, F.STUDY_A1);
  assert.deepEqual(back.map((r) => [r.id, r.space, r.type]).sort(), [["c", "slide", "count"], ["s", "slide", "length"]]);
  assert.equal(back.find((r) => r.id === "c").text, "Mitosis");
  assert.equal(back.find((r) => r.id === "c").cls, 1);
  // Changed: the next save's SR supersedes the first, in the same series.
  v.store.update("s", { points: [[0, 0], [20, 20]] });
  await v.SS.save();
  const [again] = sink.calls[1].objects;
  assert.deepEqual(markerOfObj(again).supersedes, [sr.sopInstanceUid]);
  assert.equal(again.seriesUid, sr.seriesUid, "the same slide measurement series");
  // Every one deleted: a tombstone.
  v.store.remove("s");
  v.store.remove("c");
  await v.SS.save();
  const [tomb] = sink.calls[2].objects;
  assert.equal(markerOfObj(tomb).empty, true);
  assert.deepEqual(markerOfObj(tomb).supersedes, [again.sopInstanceUid]);
  assert.deepEqual(v.MS.recordsFromMetadata(v.entry.metadata, F.STUDY_A1), []);
  v.close();
});

test("the host's save needs the reader: no name given", async () => {
  const abort = Object.assign(new Error("no name was given"), { name: "AbortError" });
  const v = await viewer({ identityApi: { ensure: () => Promise.reject(abort) } });
  v.add({ id: "a", sop: SOP().ct1, series: SER().ct });
  assert.deepEqual(await finish(v), { ...NOTHING, saved: false, reason: "reader", message: "Not saved: no name was given", cancelled: true });
  assert.equal(v.sink.calls.length, 0);
  v.close();
});

test("the host's save when the name can't be had for another reason: `failed` has it, with no object", async () => {
  const v = await viewer({ identityApi: { ensure: () => Promise.reject(new Error("offline")) } });
  v.add({ id: "a", sop: SOP().ct1, series: SER().ct });
  const out = await finish(v);
  assert.deepEqual([out.reason, out.failed], ["failed", [{ error: "offline" }]]);
  v.close();
});

test("the host's save never saves another study, nor says saved of the one that was left", async () => {
  const sink = fakeSink();
  let open;
  sink.gate = new Promise((resolve) => (open = resolve));
  const v = await viewer({ sink });
  v.add({ id: "a", sop: SOP().ct1, series: SER().ct });
  const other = await finish(v, "1.2.3");
  assert.deepEqual([other.reason, other.cancelled, sink.calls.length], ["not-open", true, 0]);
  const asked = finish(v);
  while (!sink.calls.length) await tick(1);
  v.close();
  open();
  const left = await asked;
  assert.deepEqual([left.reason, left.cancelled], ["not-open", true]);
  assert.deepEqual([left.stored, left.failed], [lastUids(v), []], "what was stored all the same");
});

// As in a viewer without a sink: no save session, the page's study store.
async function withoutSink(v, fn) {
  v.SS.close();
  const DV = (globalThis.DV = globalThis.DV || {});
  const was = [DV.studyStore, DV.getStudyUid];
  Object.assign(DV, { studyStore: v.studyStore, getStudyUid: () => F.STUDY_A1 });
  try {
    await fn();
  } finally {
    [DV.studyStore, DV.getStudyUid] = was;
  }
}

test("without a sink a slide's measurement is kept nowhere, as any other mark", async () => {
  const v = await viewer();
  await withoutSink(v, async () => {
    slideMark(v);
    assert.deepEqual([v.SS.wouldLose(), await v.SS.drafted()], [true, false]);
  });
  v.close();
});

test("without a sink an ordinary mark is kept nowhere: the page's end would lose it", async () => {
  const v = await viewer();
  await withoutSink(v, async () => {
    assert.deepEqual([v.SS.wouldLose(), await v.SS.drafted()], [false, true]);
    v.add({ id: "a", sop: SOP().ct1, series: SER().ct });
    assert.deepEqual([v.SS.wouldLose(), await v.SS.drafted()], [true, false]);
  });
  v.close();
});

test("with a sink a slide's measurement is drafted as any other mark", async () => {
  const v = await viewer();
  await v.SS.flushDraft();
  slideMark(v);
  await v.SS.flushDraft();
  assert.deepEqual([v.SS.wouldLose(), await v.SS.drafted()], [false, true]);
  v.close();
});

test("the host's save of a mark that the reader deletes while its store fails: saved, with nothing failed", async () => {
  const sink = fakeSink({ fail: () => "disk full" });
  let open;
  sink.gate = new Promise((resolve) => (open = resolve));
  const v = await viewer({ sink });
  v.add({ id: "a", sop: SOP().ct1, series: SER().ct });
  const asked = finish(v);
  while (!sink.calls.length) await tick(1);
  v.store.remove("a");
  open();
  assert.deepEqual(await asked, NOTHING);
  v.close();
});

test("a measurement deleted while its first save is on its way: the object that arrives is replaced by the next save", async () => {
  const sink = fakeSink();
  let open;
  sink.gate = new Promise((resolve) => (open = resolve));
  const v = await viewer({ sink });
  v.add({ id: "a", sop: SOP().ct1, series: SER().ct });
  const saving = v.SS.save();
  while (!sink.calls.length) await tick(1);
  v.store.remove("a");
  open();
  const { stored } = await saving;
  await tick(20);
  assert.equal(stored.length, 1);
  assert.equal(v.SS.state().dirty.measurements, 1);
  await v.SS.save();
  assert.deepEqual([sink.calls.length, v.SS.state().dirty.measurements], [2, 0]);
  v.close();
});

test("the host's save: an object is in queued or in failed, never both", async () => {
  const sink = queueSink();
  sink.before = async (objects) => {
    await tick(1);
    if (sink.calls.length === 1) setTimeout(() => sink.tell(objects[0].sopInstanceUid, "failed", "no room"), 0);
  };
  const v = await viewer({ sink });
  sink.fail = null;
  v.add({ id: "a", sop: SOP().ct1, series: SER().ct });
  const out = await finish(v);
  const both = out.queued.filter((sop) => out.failed.some((f) => f.sopInstanceUid === sop));
  assert.deepEqual(both, []);
  v.close();
});

test("the host's save while the reader goes on changing: the reason, and no line of a save that went well", async () => {
  const sink = fakeSink();
  const v = await viewer({ sink });
  let n = 0;
  sink.gate = null;
  const store = sink.store.bind(sink);
  sink.store = async (objects, o) => {
    const out = await store(objects, o);
    v.add({ id: `more${(n += 1)}`, sop: SOP().ct2, series: SER().ct });
    return out;
  };
  v.add({ id: "a", sop: SOP().ct1, series: SER().ct });
  const out = await finish(v);
  assert.deepEqual([out.reason, out.cancelled], ["changed", true]);
  assert.doesNotMatch(out.message, /^Saved/);
  v.close();
});

test("the host's save where nothing can be saved: done without work, else it says so", async () => {
  const v = await viewer();
  await withoutSink(v, async () => {
    assert.deepEqual(await finish(v), NOTHING);
    v.add({ id: "a", sop: SOP().ct1, series: SER().ct });
    const out = await finish(v);
    assert.deepEqual([out.reason, out.failed.length], ["unavailable", 1]);
  });
  v.close();
});

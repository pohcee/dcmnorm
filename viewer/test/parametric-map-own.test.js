// Parametric maps that code made (src/viewer/parametric-map-own.js, src/core/objects/pm.js) in the real save controller over the real store: what is saved, what
// it says when dcmnorm-wasm reads it back, and what a draft brings back. The study is the synthetic one of save-kit.js.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const K = require("./save-kit.js");
const { fakeSink, viewer, tick, entryOf, SER, SOP } = K;
require("../src/viewer/segmentation-store.js");
require("../src/viewer/value-blocks.js");
const { ParametricMapStore } = require("../src/viewer/parametric-map-store.js");
const Own = require("../src/viewer/parametric-map-own.js");
const { mergeEntries } = require("../src/viewer/draft-merge.js");
const StudyStore = require("../src/viewer/study-store.js");

const PM = "1.2.840.10008.5.1.4.1.1.30";
let F, wasm;
test.before(async () => {
  ({ F, wasm } = await K.load());
  globalThis.DV.findInstanceMetadataInStudy = (metadata, _, sop) => metadata.series.flatMap((s) => s.instances.map(({ ...i }) => ({ SeriesInstanceUID: s.SeriesInstanceUID, ...i }))).find((i) => i.SOPInstanceUID === sop) || null;
});

function pmSink({ takes = true, ...more } = {}) {
  const sink = fakeSink(more);
  if (takes) sink.capabilities.add("pm");
  sink.data = new Map();
  sink.saveDraftData = async (uid, key, bytes) => void (bytes === null ? sink.data.delete(key) : sink.data.set(key, bytes));
  sink.loadDraftData = async (uid, key) => sink.data.get(key) || null;
  return sink;
}

const VALUES = (k) => Float32Array.from({ length: 32 * 32 }, (_, i) => (i === 5 ? NaN : i * 0.25 - 40 * k));
async function open({ sink = pmSink(), ...more } = {}) {
  const { DV } = globalThis;
  let v = null;
  const studyStore = {
    getEntry(uid) {
      const entry = v && v.studyStore.getEntry(uid);
      if (!entry) return null;
      const hidden = StudyStore.supersededSopUids(entry.metadata);
      const seriesList = entry.metadata.series.map((s) => ({
        seriesInstanceUID: s.SeriesInstanceUID, seriesDescription: s.SeriesDescription, seriesNumber: s.SeriesNumber,
        instances: s.instances.filter((i) => !hidden.has(i.SOPInstanceUID)).map((i) => ({ sopInstanceUID: i.SOPInstanceUID, sopClassUID: i.SOPClassUID, kind: i.SOPClassUID === PM ? "map" : "image" })),
      }));
      return { ...entry, seriesList };
    },
  };
  DV.parametricMaps = new ParametricMapStore({ source: null, studyStore });
  v = await viewer({ sink, ...more });
  const store = DV.parametricMaps;
  const plane = (sop, z) => ({ rows: 32, columns: 32, sources: [{ sop, frame: 0 }], geometry: { position: [0, 0, z], row: [1, 0, 0], column: [0, 1, 0], spacing: [1, 1] }, spacing: [1, 1] });
  return Object.assign(v, {
    store,
    make(title = "Attention", { extension = null, more: given = {} } = {}) {
      const grid = { kind: "planes", isOfImages: true, frameOfReference: "1.2.3", matrix: null, stepMm: 5, planes: [plane(SOP().ct1, 0), plane(SOP().ct2, 5)] };
      const code = (codeValue, codingSchemeDesignator, codeMeaning) => ({ codeValue, codingSchemeDesignator, codeMeaning });
      const record = Own.newRecord(F.STUDY_A1, {
        title, extension, grid, on: { study: F.STUDY_A1, series: SER().ct }, size: { rows: 32, columns: 32 }, frames: [{ plane: 0, x: 0, y: 0 }, { plane: 1, x: 0, y: 0 }], values: [VALUES(0), VALUES(1)],
        info: { name: "Diffusion", quantity: code("113041", "DCM", "Apparent Diffusion Coefficient"), unit: code("mm2/s", "UCUM", "mm2/s"), range: [-10, 200] }, source: { kind: "automatic", name: "Mapnet", version: "1.4" }, ...given,
      });
      store.addOwn(record);
      store.changed([{ parametricMap: record.id, what: "added", by: "code" }]);
      return record;
    },
    end() {
      v.close();
      store.close();
      DV.parametricMaps = null;
    },
  });
}
const read = ({ bytes }) => {
  const map = wasm.readParametricMap(bytes);
  const d = map.describe();
  const flat = JSON.parse(wasm.readJson(bytes));
  return { d, flat, marker: JSON.parse(new TextDecoder().decode(bytes).match(/\{"v":1,"user".*?\}(?=[^,\]}]|$)/)[0]) };
};
const sent = (sink) => sink.calls.at(-1).objects[0];
const unsaved = (v) => v.SS.state().dirty.parametricMaps;

test("one that code made is unsaved, is saved as a Parametric Map that says what it is, and removed by a tombstone", async () => {
  const sink = pmSink();
  const v = await open({ sink });
  const record = v.make();
  assert.equal(unsaved(v), 1);
  const first = await v.SS.save();
  assert.deepEqual([first.stored.length, first.failed, first.skipped], [1, [], []]);
  assert.equal(unsaved(v), 0);
  assert.equal(sent(sink).kind, "pm");
  const { d, flat, marker } = read(sent(sink));
  assert.deepEqual([d.layout, d.stored, d.rows, d.columns, d.maps.length], ["planes", "float", 32, 32, 1]);
  assert.deepEqual([d.maps[0].name, d.maps[0].quantity.codeValue, d.maps[0].unit.codeValue, d.maps[0].range], ["Apparent Diffusion Coefficient", "113041", "mm2/s", [-10, 200]]);
  assert.deepEqual(d.references.map((r) => r.sopInstanceUid), [SOP().ct1, SOP().ct2]);
  assert.equal(marker.set, `pm:${record.id}`);
  const [maker] = [].concat(flat.ContributingEquipmentSequence);
  assert.deepEqual([maker.Manufacturer, maker.ManufacturerModelName, [].concat(maker.SoftwareVersions)[0]], ["Mapnet", "Mapnet", "1.4"]);
  assert.deepEqual(v.store.records(F.STUDY_A1).map((r) => r.id), [record.id], "what was saved isn't there twice");
  v.store.remove(record);
  assert.equal(unsaved(v), 1);
  await v.SS.save();
  const gone = read(sent(sink));
  assert.deepEqual([gone.marker.empty, gone.marker.supersedes, gone.d.frames.plane.length], [true, first.stored, 1]);
  assert.equal(unsaved(v), 0);
  // One that was never saved just goes.
  v.store.remove(v.make());
  assert.equal(unsaved(v), 0);
  v.end();
});

test("a saved one is deleted also when its images have left the study", async () => {
  const sink = pmSink();
  const v = await open({ sink });
  const record = v.make();
  const { stored } = await v.SS.save();
  v.store.remove(record);
  const { findInstanceMetadataInStudy } = globalThis.DV;
  const without = (gone) => (globalThis.DV.findInstanceMetadataInStudy = (m, series, sop) => (gone.includes(sop) ? null : findInstanceMetadataInStudy(m, series, sop)));
  try {
    without([SOP().ct1, SOP().ct2]);
    const { skipped, stored: gone } = await v.SS.save();
    assert.deepEqual([skipped, gone.length], [[], 1]);
    const { marker } = read(sent(sink));
    assert.deepEqual([marker.empty, marker.supersedes], [true, stored]);
    assert.equal(unsaved(v), 0);
    // With one of them left it is that one's.
    without([]);
    const other = v.make();
    await v.SS.save();
    v.store.remove(other);
    without([SOP().ct1]);
    await v.SS.save();
    assert.deepEqual(read(sent(sink)).d.references.map((r) => r.sopInstanceUid), [SOP().ct2]);
  } finally {
    globalThis.DV.findInstanceMetadataInStudy = findInstanceMetadataInStudy;
    v.end();
  }
});

test("the bytes of a draft are the map: packed, unpacked and read back; what is cut off is refused", async () => {
  const sink = pmSink();
  let v = await open({ sink });
  const record = v.make("Lungs é");
  const bytes = Own.pack(record);
  assert.deepEqual(Own.unpack(bytes).values, record.model.made.values);
  assert.throws(() => Own.unpack(bytes.slice(0, -4)), /aren't all there/);
  await v.SS.flushDraft();
  const { list } = entryOf(sink.draft).parts.parametricMaps;
  assert.deepEqual([...sink.data.keys()], [list[0].key]);
  v.end();
  v = await open({ sink });
  const [back] = v.store.records(F.STUDY_A1);
  assert.deepEqual([back.id, back.title, back.maps[0].name, back.model.made.source.name], [record.id, "Lungs é", "Diffusion", "Mapnet"]);
  assert.deepEqual(back.model.made.values, record.model.made.values);
  assert.equal(v.store.valueAt(back, 1, [3.5, 1.5]), undefined);
  v.store.valueAt(back, 0, [5.5, 0.5]);
  await tick();
  assert.equal(v.store.valueAt(back, 1, [3.5, 1.5]), 35 * 0.25 - 40);
  assert.equal(v.store.valueAt(back, 0, [5.5, 0.5]), null);
  assert.equal(unsaved(v), 1);
  assert.equal((await v.SS.save()).stored.length, 1);
  assert.equal(sink.draft, null);
  v.end();
});

test("a sink that takes none says so; what its maker keeps is nobody's work", async () => {
  const v = await open({ sink: pmSink({ takes: false }) });
  v.make("Kept", { more: { isKeptElsewhere: true } });
  assert.equal(unsaved(v), 0);
  v.make();
  assert.deepEqual((await v.SS.save()).skipped.map((s) => s.reason), ["no_pm_sink"]);
  assert.match(v.SS.unsavedText({ onlyLost: true }) || "", /^$|isn't saved/);
  assert.equal((await v.SS.downloadPart("parametricMaps")).stored.length, 1);
  assert.equal(v.downloads[0].objects[0].kind, "pm");
  v.end();
});

test("merging two windows' drafts keeps the maps of both", () => {
  const of = (...list) => ({ parts: { parametricMaps: { list } }, changedAt: 1 });
  const e = (id, sum) => ({ id, key: `${id}/${sum}`, sum, was: [] });
  const merged = mergeEntries(of(e("2.25.1", "a")), of(e("2.25.2", "b")), { settled: {}, keyOf: () => "" });
  assert.deepEqual(merged.parts.parametricMaps.list.map((x) => x.id).sort(), ["2.25.1", "2.25.2"]);
  assert.equal(merged._merge.parametricMaps, 1);
});

// The sink holds the next store() until release().
function slowly(sink) {
  const { store } = sink;
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  sink.store = async (...args) => {
    sink.store = store;
    await gate;
    return store.apply(sink, args);
  };
  return release;
}

test("one removed while its first save is on its way: the object that arrives is still to go, and the next save says so", async () => {
  const sink = pmSink();
  const v = await open({ sink });
  const record = v.make();
  const release = slowly(sink);
  const saving = v.SS.save();
  await tick(20);
  v.store.remove(record);
  release();
  const { stored } = await saving;
  assert.equal(stored.length, 1);
  await tick(20);
  assert.equal(unsaved(v), 1, "the removal is unsaved work");
  assert.deepEqual(v.store.records(F.STUDY_A1).map((r) => r.id), [], "what arrived isn't shown as a map of the study");
  await v.SS.save();
  const { marker } = read(sent(sink));
  assert.deepEqual([marker.empty, marker.supersedes], [true, stored]);
  assert.equal(unsaved(v), 0);
  v.end();
});

test("one removed while its first save is on its way, and the study closed before it arrives: the removal is there when the study is opened again", async () => {
  const sink = pmSink();
  let v = await open({ sink });
  const record = v.make();
  await v.SS.flushDraft();
  const release = slowly(sink);
  const saving = v.SS.save();
  await tick(20);
  v.store.remove(record);
  await v.SS.flushDraft();
  v.end();
  release();
  await saving.catch(() => {});
  await tick(20);
  const [{ sopInstanceUid }] = sent(sink) ? [sent(sink)] : [];
  v = await open({ sink });
  assert.equal(unsaved(v), 1, "the removal is unsaved work");
  assert.deepEqual(v.store.records(F.STUDY_A1).map((r) => r.id), []);
  await v.SS.save();
  const { marker } = read(sent(sink));
  assert.deepEqual([marker.empty, marker.supersedes], [true, [sopInstanceUid]]);
  assert.equal(unsaved(v), 0);
  v.end();
});

test("one removed while its first save is on its way, which fails: it isn't there again, and the next save leaves nothing of it", async () => {
  let why = "disk full";
  const sink = pmSink({ fail: () => why });
  const v = await open({ sink });
  const record = v.make();
  const release = slowly(sink);
  const saving = v.SS.save();
  await tick(20);
  v.store.remove(record);
  release();
  assert.equal((await saving).stored.length, 0);
  why = null;
  await tick(20);
  assert.deepEqual(v.store.records(F.STUDY_A1), []);
  await v.SS.save();
  await v.SS.save();
  assert.equal(unsaved(v), 0);
  const markers = sink.calls.slice(1).flatMap((call) => call.objects.map((o) => read(o).marker));
  assert.equal(markers.at(-1).empty, true, "the last that was sent says that it is gone");
  v.end();
});

const pages = () => {
  const who = { name: "Ana" };
  const identity = { current: () => ({ name: who.name }), set: (name) => ((who.name = name), { name }) };
  return { who, identity, identityApi: { ensure: async ({ set }) => (await set("Bo"), { name: "Bo", key: "bo" }) } };
};

test("a map that can be neither saved nor drafted isn't lost with the name: the change is refused, or it is held", async () => {
  for (const has of ["no drafts", "no bytes"]) {
    const sink = pmSink({ takes: false });
    if (has === "no drafts") delete sink.saveDraft;
    delete sink.saveDraftData;
    delete sink.loadDraftData;
    const { who, ...given } = pages();
    const v = await open({ sink, ...given });
    const record = v.make();
    assert.equal(await v.SS.changeName(), null, has);
    assert.deepEqual([v.SS.user(), who.name], ["ana", "Ana"]);
    assert.match(v.status.at(-1), /name was not changed: Ana's unsaved parametric maps could not be kept as a draft .*download or delete them first/);
    assert.deepEqual(v.store.records(F.STUDY_A1), [record]);
    // The host changes the user, which can't be refused: the map is Ana's, and nobody else removes it.
    who.name = "Bo";
    await v.studyStore.reloadStudyMetadata();
    await tick(60);
    assert.equal(v.SS.user(), "bo");
    assert.deepEqual([v.SS.state().held.parametricMaps, v.store.heldFor, v.store.isHeld(record)], ["Ana", "Ana", true]);
    assert.equal(v.store.remove(record), false);
    assert.deepEqual(v.store.records(F.STUDY_A1), [record]);
    who.name = "Ana";
    await v.studyStore.reloadStudyMetadata();
    await tick(60);
    assert.deepEqual([v.SS.user(), v.store.heldFor, unsaved(v)], ["ana", "", 1]);
    assert.equal(v.store.remove(record), true);
    v.end();
  }
});

test("held work whose bytes the draft store doesn't take stays held, and is let go once it has them", async () => {
  const sink = pmSink({ takes: false });
  const put = sink.saveDraftData;
  sink.saveDraftData = async () => { throw new Error("no room"); };
  const { who, ...given } = pages();
  const v = await open({ sink, ...given });
  const record = v.make();
  who.name = "Bo";
  await v.studyStore.reloadStudyMetadata();
  await tick(60);
  await v.SS.flushDraft();
  assert.deepEqual([v.SS.state().held.parametricMaps, v.store.records(F.STUDY_A1)], ["Ana", [record]]);
  sink.saveDraftData = put;
  await v.SS.flushDraft();
  assert.deepEqual([v.store.heldFor, v.store.records(F.STUDY_A1), sink.data.size], ["", [], 1]);
  assert.match(v.status.at(-1), /Ana's unsaved parametric maps were kept in Ana's draft/);
  who.name = "Ana";
  await v.studyStore.reloadStudyMetadata();
  await tick(60);
  assert.deepEqual(v.store.records(F.STUDY_A1).map((r) => r.id), [record.id]);
  v.end();
});

test("Discard held work drops another user's maps, and the maps can be changed again", async () => {
  const sink = pmSink({ takes: false });
  delete sink.saveDraft;
  const { who, ...given } = pages();
  const v = await open({ sink, ...given });
  v.make();
  who.name = "Bo";
  await v.studyStore.reloadStudyMetadata();
  await tick(60);
  assert.equal(v.SS.discardHeld(["parametricMaps"]), true);
  assert.deepEqual([v.store.records(F.STUDY_A1), v.store.heldFor], [[], ""]);
  v.end();
});

test("an extension that ends leaves its unsaved map to the reader, in the draft too; a saved one isn't unsaved by that", async () => {
  const sink = pmSink();
  let v = await open({ sink });
  const record = v.make("Left", { extension: "mapper" });
  await v.SS.flushDraft();
  v.store.releaseOwner("mapper");
  await tick(40);
  await v.SS.flushDraft();
  v.end();
  v = await open({ sink });
  const [back] = v.store.records(F.STUDY_A1);
  assert.deepEqual([back.id, back.model.extension], [record.id, null]);
  await v.SS.save();
  const other = v.make("Saved", { extension: "mapper" });
  await v.SS.save();
  v.store.releaseOwner("mapper");
  await tick(40);
  assert.deepEqual([other.model.extension, unsaved(v)], [null, 0]);
  v.end();
});

test("a draft with a map in it is of a version that a viewer without maps leaves alone; without one it is as before", async () => {
  const sink = pmSink();
  const v = await open({ sink });
  v.add({ id: "m1", sop: SOP().ct1, series: SER().ct });
  await v.SS.flushDraft();
  assert.equal(sink.draft.v, 2);
  const record = v.make();
  await v.SS.flushDraft();
  assert.deepEqual([sink.draft.v, Object.keys(entryOf(sink.draft).parts).sort()], [3, ["measurements", "parametricMaps"]]);
  v.store.remove(record);
  await v.SS.flushDraft();
  assert.deepEqual([sink.draft.v, Object.keys(entryOf(sink.draft).parts)], [2, ["measurements"]]);
  v.end();
});

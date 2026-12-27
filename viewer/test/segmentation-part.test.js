// The save part for segmentations (src/viewer/segmentation-part.js) in the real save controller, over the real store and editor: what is
// saved, what it replaces, and what a draft brings back. The study is the synthetic one of save-kit.js.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const K = require("./save-kit.js");
const { fakeSink, viewer, tick, entryOf, SER, SOP } = K;
const { SegmentationStore } = require("../src/viewer/segmentation-store.js");
const { SegmentationEditor } = require("../src/viewer/segmentation-edit.js");
const { mergeEntries } = require("../src/viewer/draft-merge.js");
const StudyStore = require("../src/viewer/study-store.js");

const SEG = "1.2.840.10008.5.1.4.1.1.66.4";
let F;
test.before(async () => {
  ({ F } = await K.load());
  globalThis.DV.findInstanceMetadataInStudy = (metadata, _, sop) => metadata.series.flatMap((s) => s.instances.map(({ ...i }) => ({ SeriesInstanceUID: s.SeriesInstanceUID, ...i }))).find((i) => i.SOPInstanceUID === sop) || null;
});

function segSink({ takes = true, data = true, ...more } = {}) {
  const sink = fakeSink(more);
  if (takes) sink.capabilities.add("seg");
  sink.data = new Map();
  if (data) {
    sink.saveDraftData = async (uid, key, bytes) => {
      if (sink.failData) throw Object.assign(new Error("full"), { code: "DV_DRAFT_QUOTA" });
      if (bytes === null) sink.data.delete(key);
      else sink.data.set(key, bytes);
    };
    sink.loadDraftData = async (uid, key) => sink.data.get(key) || null;
  }
  return sink;
}

// The viewer with a segmentation store and editor in it, as viewer-main.js makes them.
async function open({ sink = segSink(), ...more } = {}) {
  const { DV } = globalThis;
  const late = { getEntry: () => null };
  const studyStore = { getEntry: (uid) => late.getEntry(uid) };
  DV.segmentations = new SegmentationStore({ source: null, studyStore });
  DV.segmentationEditor = new SegmentationEditor({ store: DV.segmentations, studyStore });
  let v = null;
  late.getEntry = (uid) => {
    const entry = v && v.studyStore.getEntry(uid);
    if (!entry) return null;
    const hidden = StudyStore.supersededSopUids(entry.metadata);
    const seriesList = entry.metadata.series.map((s) => ({
      seriesInstanceUID: s.SeriesInstanceUID, seriesDescription: s.SeriesDescription, seriesNumber: s.SeriesNumber,
      instances: s.instances.filter((i) => !hidden.has(i.SOPInstanceUID)).map((i) => ({ sopInstanceUID: i.SOPInstanceUID, sopClassUID: i.SOPClassUID, kind: i.SOPClassUID === SEG ? "segmentation" : "image" })),
    }));
    return { ...entry, seriesList };
  };
  v = await viewer({ sink, ...more });
  const store = DV.segmentations;
  const editor = DV.segmentationEditor;
  const plane = (sop, z) => ({ rows: 32, columns: 32, sources: [{ sop, frame: 0 }], geometry: { position: [0, 0, z], row: [1, 0, 0], column: [0, 1, 0], spacing: [1, 1] }, spacing: [1, 1] });
  Object.assign(v, {
    segs: store, editor,
    make(title = "Mine", studyUid = F.STUDY_A1) {
      const grid = { kind: "planes", isOfImages: true, frameOfReference: "1.2.3", matrix: null, stepMm: 5, planes: [plane(SOP().ct1, 0), plane(SOP().ct2, 5)] };
      const record = editor.newRecord(studyUid, { grid, on: { study: studyUid, series: SER().ct }, title });
      editor.change("reader", (step) => {
        step.addRecord(record);
        step.addSegment(record, editor.segmentProps({ name: "Liver" }));
      });
      return record;
    },
    paint(record, x = 4, { erase = false, size = 6 } = {}) {
      editor.change("reader", (step) => step.draw(record).paint(record.model.segments[0].slot, 0, { x, y: 4, w: size, h: size, data: new Uint8Array(size * size).fill(1) }, { erase, overlap: "replace" }));
    },
    pixels: (record) => record.model.measure(record.model.segments[0].slot).pixels,
    end() {
      v.close();
      editor.close();
      store.close();
      DV.segmentations = DV.segmentationEditor = null;
    },
  });
  return v;
}
const markerOf = (sent) => JSON.parse(new TextDecoder().decode(sent.bytes).match(/\{"v":1,"user".*?\}(?=[^,\]}]|$)/)[0]);
const lastSent = (sink) => sink.calls.at(-1).objects;

test("a drawn segmentation is unsaved, is saved as a SEG, and the next save replaces that one", async () => {
  const sink = segSink();
  const v = await open({ sink });
  const record = v.make();
  assert.equal(v.SS.state().dirty.segmentations, 0, "nothing is drawn in it yet");
  v.paint(record);
  assert.equal(v.SS.state().dirty.segmentations, 1);
  const first = await v.SS.save();
  assert.deepEqual([first.stored.length, first.failed, first.skipped], [1, [], []]);
  assert.equal(lastSent(sink)[0].kind, "seg");
  assert.equal(v.SS.state().dirty.segmentations, 0);
  assert.deepEqual(v.segs.records(F.STUDY_A1).map((r) => r.id), [record.id], "what was saved isn't there twice");
  v.paint(record, 12);
  const second = await v.SS.save();
  assert.equal(second.stored.length, 1);
  assert.deepEqual(markerOf(lastSent(sink)[0]).supersedes, first.stored);
  assert.deepEqual(v.segs.records(F.STUDY_A1).map((r) => r.id), [record.id]);
  assert.equal((await v.SS.save()).stored.length, 0, "nothing is left to save");
  v.editor.undo();
  assert.equal(v.SS.state().dirty.segmentations, 1, "undone after the save");
  v.editor.redo();
  await v.SS.flushDraft();
  assert.equal(v.SS.state().dirty.segmentations, 0, "it is what was saved again");
  v.end();
});

test("a saved one that is deleted, or emptied, is replaced by a tombstone; one that was never saved just goes", async () => {
  for (const how of ["delete", "erase"]) {
    const sink = segSink();
    const v = await open({ sink });
    const record = v.make();
    v.paint(record);
    const { stored } = await v.SS.save();
    if (how === "delete") v.editor.remove({ segmentation: record.id });
    else v.paint(record, 4, { erase: true });
    assert.equal(v.SS.state().dirty.segmentations, 1, how);
    await v.SS.save();
    const marker = markerOf(lastSent(sink)[0]);
    assert.deepEqual([marker.empty, marker.supersedes], [true, stored], how);
    assert.equal(v.SS.state().dirty.segmentations, 0);
    v.editor.undo();
    assert.equal(v.SS.state().dirty.segmentations, 1, "it is back, and the study hasn't got it");
    const other = v.make("Other");
    v.paint(other);
    v.editor.remove({ segmentation: other.id });
    assert.equal(v.SS.state().dirty.segmentations, 1);
    v.end();
  }
});

test("a draft brings an unsaved one back as it was; the one saved since is not brought back", async () => {
  const sink = segSink();
  let v = await open({ sink });
  const record = v.make("Lungs");
  v.paint(record);
  await v.SS.flushDraft();
  v.paint(record, 12);
  await v.SS.flushDraft();
  const { list } = entryOf(sink.draft).parts.segmentations;
  assert.equal(list.length, 1);
  assert.equal(list[0].was.length, 1);
  assert.deepEqual([...sink.data.keys()], [list[0].key], "the bytes of the version before are gone");
  assert.equal(await v.SS.drafted(), true);
  v.end();

  v = await open({ sink });
  const [back] = v.segs.records(F.STUDY_A1);
  assert.deepEqual([back.id, back.title, v.pixels(back)], [record.id, "Lungs", 72]);
  assert.equal(v.SS.state().dirty.segmentations, 1);
  assert.equal((await v.SS.save()).stored.length, 1);
  assert.equal(sink.draft, null);
  v.end();

  v = await open({ sink });
  assert.equal(v.segs.records(F.STUDY_A1).length, 0);
  v.end();
});

test("a draft whose last bytes never arrived brings back the version before; damaged ones are said to be", async () => {
  const sink = segSink();
  let v = await open({ sink });
  const record = v.make();
  v.paint(record);
  await v.SS.flushDraft();
  sink.failData = true;
  v.paint(record, 12);
  assert.equal(await v.SS.drafted(), false);
  assert.equal(v.SS.wouldLose(), true);
  assert.match(v.status.at(-1), /storage is full/);
  v.end();
  await tick(20);
  sink.failData = false;
  v = await open({ sink });
  assert.equal(v.pixels(v.segs.records(F.STUDY_A1)[0]), 36);
  v.end();
  for (const [key, bytes] of sink.data) sink.data.set(key, bytes.slice(0, -9));
  v = await open({ sink });
  assert.equal(v.segs.records(F.STUDY_A1).length, 0);
  assert.match(v.status.join(), /it is damaged/);
  v.end();
});

test("a draft isn't there before the bytes of the version that it names, also when that isn't the last one any more", async () => {
  const sink = segSink();
  const Part = require("../src/viewer/segmentation-part.js");
  const { create } = Part;
  let part;
  Part.create = (...args) => (part = create(...args));
  const v = await open({ sink });
  Part.create = create;
  const record = v.make();
  v.paint(record);
  // The first version's bytes take their time.
  let arrive;
  let isAsked;
  const asked = new Promise((resolve) => (isAsked = resolve));
  const { saveDraftData } = sink;
  sink.saveDraftData = (uid, key, bytes) => (arrive || !bytes ? saveDraftData(uid, key, bytes) : new Promise((resolve) => {
    arrive = () => resolve(saveDraftData(uid, key, bytes));
    isAsked(key);
  }));
  const drafted = part.draft();
  assert.equal(await asked, drafted.list[0].key);
  v.paint(record, 12);
  part.draft();
  let isDone = false;
  const flushed = part.flush(drafted).then((got) => (isDone = true) && got);
  await tick(20);
  assert.equal(isDone, false);
  arrive();
  const { draft, error } = await flushed;
  assert.equal(error, null);
  assert.ok(sink.data.has(draft.list[0].key));
  v.end();
});

test("a saved one is deleted also when its image has left the study", async () => {
  const sink = segSink();
  const v = await open({ sink });
  const record = v.make();
  v.paint(record);
  const { stored } = await v.SS.save();
  v.editor.remove({ segmentation: record.id });
  const { findInstanceMetadataInStudy } = globalThis.DV;
  globalThis.DV.findInstanceMetadataInStudy = (m, series, sop) => ([SOP().ct1, SOP().ct2].includes(sop) ? null : findInstanceMetadataInStudy(m, series, sop));
  try {
    const { skipped, stored: gone } = await v.SS.save();
    assert.deepEqual([skipped, gone.length], [[], 1]);
    const marker = markerOf(lastSent(sink)[0]);
    assert.deepEqual([marker.empty, marker.supersedes], [true, stored]);
    assert.equal(v.SS.state().dirty.segmentations, 0);
  } finally {
    globalThis.DV.findInstanceMetadataInStudy = findInstanceMetadataInStudy;
    v.end();
  }
});

test("a deletion that isn't saved yet is in the draft", async () => {
  const sink = segSink();
  let v = await open({ sink });
  const record = v.make();
  v.paint(record);
  const { stored } = await v.SS.save();
  v.editor.remove({ segmentation: record.id });
  await v.SS.flushDraft();
  v.end();
  v = await open({ sink });
  assert.equal(v.segs.records(F.STUDY_A1).length, 0);
  assert.equal(v.SS.state().dirty.segmentations, 1);
  await v.SS.save();
  const marker = markerOf(lastSent(sink)[0]);
  assert.deepEqual([marker.empty, marker.supersedes], [true, stored]);
  v.end();
});

test("contours that are deleted after their images have left are asked for, and sent, as the kind that says so", async () => {
  const wasTaken = async (kinds) => {
    const sink = segSink({ takes: false });
    for (const kind of kinds) sink.capabilities.add(kind);
    const v = await open({ sink });
    const record = v.make();
    v.paint(record);
    v.segs.setSaved(record, "2.25.901", { version: record.model.version });
    record.model.encoding = record.kind = "rtstruct";
    v.editor.remove({ segmentation: record.id });
    const { findInstanceMetadataInStudy } = globalThis.DV;
    globalThis.DV.findInstanceMetadataInStudy = (m, series, sop) => ([SOP().ct1, SOP().ct2].includes(sop) ? null : findInstanceMetadataInStudy(m, series, sop));
    try {
      const { stored, skipped } = await v.SS.save();
      return { sent: stored.length ? lastSent(sink).map((o) => o.kind) : [], skipped: skipped.map((s) => s.reason) };
    } finally {
      globalThis.DV.findInstanceMetadataInStudy = findInstanceMetadataInStudy;
      v.end();
    }
  };
  assert.deepEqual(await wasTaken(["seg"]), { sent: ["seg"], skipped: [] });
  assert.deepEqual(await wasTaken(["rtstruct"]), { sent: [], skipped: ["no_seg_sink"] });
});

test("of two kinds a sink is sent only the one that it takes", async () => {
  const sink = segSink();
  const v = await open({ sink });
  v.paint(v.make());
  const other = v.make("Contours");
  v.paint(other);
  other.model.encoding = other.kind = "rtstruct";
  const { stored, skipped } = await v.SS.save();
  assert.deepEqual([stored.length, lastSent(sink).map((o) => o.kind), skipped.map((s) => [s.id, s.reason])], [1, ["seg"], [[other.id, "no_seg_sink"]]]);
  v.end();
});

test("a sink that takes no SEG says so and the files can be downloaded; one without draft data loses them with the page", async () => {
  const sink = segSink({ takes: false, data: false });
  const v = await open({ sink });
  const record = v.make();
  v.paint(record);
  assert.deepEqual([v.SS.state().dirty.segmentations, v.SS.state().unsavable], [1, 1]);
  const { stored, skipped } = await v.SS.save();
  assert.deepEqual([stored, skipped.map((s) => s.reason)], [[], ["no_seg_sink"]]);
  await v.SS.flushDraft();
  assert.match(v.SS.unsavedText({ onlyLost: true }), /1 change isn't saved. Leaving loses it/);
  assert.equal(v.SS.wouldLose(), true);
  assert.equal((await v.SS.downloadPart("segmentations")).stored.length, 1);
  assert.equal(v.downloads[0].objects[0].kind, "seg");
  assert.equal(v.SS.state().dirty.segmentations, 0);
  v.end();
});

test("what another user made leaves the page and stays in their draft; what code gave to be read only is nobody's work", async () => {
  const sink = segSink();
  let who = "Ana";
  const identity = { current: () => ({ name: who }), set: (name) => { who = name; return { name }; } };
  const v = await open({ sink, identity });
  const given = v.make("Model");
  v.paint(given);
  given.model.readOnly = true;
  assert.equal(v.SS.state().dirty.segmentations, 0);
  const record = v.make();
  v.paint(record);
  await v.SS.flushDraft();
  who = "Bo";
  await v.studyStore.reloadStudyMetadata();
  await tick(60);
  assert.equal(v.SS.user(), "bo");
  assert.deepEqual(v.segs.records(F.STUDY_A1).map((r) => r.title), ["Model"]);
  assert.equal(entryOf(sink.draft, "ana").parts.segmentations.list[0].id, record.id);
  who = "Ana";
  await v.studyStore.reloadStudyMetadata();
  await tick(60);
  assert.equal(v.segs.records(F.STUDY_A1).filter((r) => r.id === record.id).length, 1);
  v.end();
});

test("merging: what one was made from is replaced, two that don't know of each other are both kept", () => {
  const of = (...list) => ({ parts: { segmentations: { list } }, changedAt: 1 });
  const e = (sum, was = [], more = {}) => ({ id: "2.25.1", key: `k/${sum}`, sum, was, ...more });
  const merged = (a, b, settled) => (mergeEntries(a, b, { settled: { segmentations: settled || [] }, keyOf: () => "" }).parts.segmentations || { list: [] }).list;
  assert.deepEqual(merged(of(e("b", ["a"])), of(e("a"))).map((x) => x.sum), ["b"]);
  assert.deepEqual(merged(of(e("a")), of(e("b", ["a"]))).map((x) => x.sum), ["b"]);
  const both = merged(of(e("b", ["a"])), of(e("c", ["a"])));
  assert.deepEqual(both.map((x) => [x.id, x.sum]), [["2.25.1", "b"], ["2.25.12", "c"]]);
  assert.deepEqual(merged(of(e("b", ["a"])), of(...both)), both, "merged again it stays the same");
  assert.deepEqual(merged(of(e("a", ["a"], { gone: true })), of(e("a"))).map((x) => x.gone), [true]);
  assert.deepEqual(merged({ parts: {} }, of(e("a")), [{ id: "2.25.1", sums: ["a"] }]), []);
});

test("one deleted while its first save is on its way: the object that arrives is still to go", async () => {
  const sink = segSink();
  const v = await open({ sink });
  const record = v.make();
  v.paint(record);
  const { store } = sink;
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  sink.store = async (...args) => {
    sink.store = store;
    await gate;
    return store.apply(sink, args);
  };
  const saving = v.SS.save();
  await tick(20);
  v.editor.remove({ segmentation: record.id });
  release();
  const { stored } = await saving;
  assert.equal(stored.length, 1);
  await tick(20);
  assert.equal(v.SS.state().dirty.segmentations, 1);
  await v.SS.save();
  assert.deepEqual([markerOf(lastSent(sink)[0]).empty, markerOf(lastSent(sink)[0]).supersedes], [true, stored]);
  assert.equal(v.SS.state().dirty.segmentations, 0);
  v.end();
});

test("a draft with segments in it is of a version that a viewer without them leaves alone", async () => {
  const sink = segSink();
  const v = await open({ sink });
  v.paint(v.make());
  await v.SS.flushDraft();
  assert.equal(sink.draft.v, 3);
  await v.SS.save();
  assert.equal(sink.draft, null);
  v.end();
});

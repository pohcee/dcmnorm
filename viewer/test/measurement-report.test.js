// The measurement report (src/core/objects/measurement-report.js, src/viewer/measurement-report-part.js): what a save of
// measurements writes beside the presentation states, when it does, what it replaces, and the same content for a host's own
// report (session.annotations.toDicom). The study is the real source over the synthetic fixtures.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const K = require("./save-kit.js");
const { fakeSink, queueSink, SER, SOP, markerOfObj, recordsOfObj, Measurements } = K;

let DVObjects, wasm, createContent, createAnnotations, sr;
test.before(async () => {
  ({ DVObjects, wasm } = await K.load());
  ({ createContent, createAnnotations } = await import("../src/extensions/annotation-values.js"));
  sr = await import("../src/core/objects/sr.js");
});

const viewer = (opts) => K.viewer({ measurementReport: true, ...opts });
const SET = "measurement-report";
const sinkOf = (more) => {
  const sink = fakeSink(more);
  sink.capabilities.add("sr");
  return sink;
};
const reports = (objects) => objects.filter((o) => o.dataset["00992011"] && markerOfObj(o).set === SET);
const lastReport = (sink) => reports(sink.calls.at(-1).objects)[0];

const itemsOf = (node) => (node["0040A730"] ? node["0040A730"].Value : []);
const walk = (node) => itemsOf(node).flatMap((it) => [it, ...walk(it)]);
const concept = (it) => (it["0040A043"] ? it["0040A043"].Value[0]["00080100"].Value[0] : null);
const child = (group, code) => itemsOf(group).find((it) => concept(it) === code);
const groupsOf = (node) => walk(node).filter((it) => concept(it) === "125007");
const trackingOf = (group) => child(group, "112040")["0040A124"].Value[0];
const numberOf = (it) => it["0040A300"].Value[0]["0040A30A"].Value[0];

test("a save writes the presentation state and one report of the whole study; the next one replaces it", async () => {
  const sink = sinkOf();
  const v = await viewer({ sink });
  v.add({ id: "a", sop: SOP().ct1, series: SER().ct, points: [[0, 0], [6, 8]] });
  v.add({ id: "note", type: "text", text: "look", sop: SOP().ct1, series: SER().ct, points: [[1, 1]] });
  await v.SS.save();
  assert.deepEqual(sink.calls[0].objects.map((o) => o.kind), ["gsps", "sr"]);
  const first = lastReport(sink);
  const ds = first.dataset;
  assert.equal(ds["0040A504"].Value[0]["0040DB00"].Value[0], "1500");
  assert.equal(ds["0008103E"].Value[0], "Measurement Report");
  assert.equal(groupsOf(ds).length, 1, "a text has no value");
  assert.equal(numberOf(child(groupsOf(ds)[0], "410668003")), 5);
  assert.equal(child(ds, "121058")["0040A168"].Value[0]["00080100"].Value[0], "25045-6");
  const flat = JSON.parse(wasm.readJson(first.bytes));
  assert.equal([].concat(flat.SOPClassUID)[0], "1.2.840.10008.5.1.4.1.1.88.33");
  assert.deepEqual(v.SS.state().dirty.measurements, 0);

  // On another series: that one's presentation state alone, and a report of both.
  v.add({ id: "b", sop: SOP().mr, series: SER().mr });
  await v.SS.save();
  assert.deepEqual(sink.calls[1].objects.map((o) => o.kind), ["gsps", "sr"]);
  const second = lastReport(sink);
  assert.equal(groupsOf(second.dataset).length, 2);
  assert.deepEqual(markerOfObj(second).supersedes, [first.sopInstanceUid]);
  assert.equal(second.seriesUid, first.seriesUid);
  assert.equal(trackingOf(groupsOf(second.dataset)[0]), trackingOf(groupsOf(ds)[0]), "the same measurement");
  assert.notEqual(trackingOf(groupsOf(second.dataset)[0]), trackingOf(groupsOf(second.dataset)[1]));

  // Only a text changed: the report says the same.
  v.store.update("note", { text: "look here" });
  await v.SS.save();
  assert.deepEqual(sink.calls[2].objects.map((o) => o.kind), ["gsps"]);

  // Nothing is left: an empty one takes its place.
  for (const id of ["a", "b", "note"]) v.store.remove(id);
  await v.SS.save();
  const empty = lastReport(sink);
  assert.equal(markerOfObj(empty).empty, true);
  assert.deepEqual(markerOfObj(empty).supersedes, [second.sopInstanceUid]);
  assert.equal(groupsOf(empty.dataset).length, 0);
  assert.equal(v.SS.state().dirty.measurements, 0);
  v.close();
});

test("measurements that were edited keep their tracking identifier, and so does the Report tab's report", async () => {
  const sink = sinkOf();
  const v = await viewer({ sink });
  const a = v.add({ id: "a", sop: SOP().ct1, series: SER().ct });
  await v.SS.save();
  const before = trackingOf(groupsOf(lastReport(sink).dataset)[0]);
  v.store.update("a", { points: [[1, 1], [20, 9]] });
  await v.SS.save();
  assert.equal(trackingOf(groupsOf(lastReport(sink).dataset)[0]), before);
  const facts = DVObjects.studyFacts({ ...v.entry.metadata.series[0].instances[0], StudyInstanceUID: a.studyUid });
  const report = sr.buildReportSr({ facts, metadata: v.entry.metadata, report: { findings: "x" }, measurements: [v.MS.toRequestMeasurement(v.record("a"))], by: "Ana", user: "ana" });
  assert.equal(trackingOf(groupsOf(report.dataset)[0]), before);
  v.close();
});

test("a report that wasn't stored is due again, alone; a study without one isn't due for that", async () => {
  let refuse = true;
  const sink = sinkOf({ fail: (o) => (refuse && o.kind === "sr" ? "no" : null) });
  const v = await viewer({ sink });
  v.add({ id: "a", sop: SOP().ct1, series: SER().ct });
  await v.SS.save();
  assert.equal(v.SS.state().dirty.measurements, 1);
  refuse = false;
  await v.SS.save();
  assert.deepEqual(sink.calls[1].objects.map((o) => o.kind), ["sr"]);
  assert.equal(v.SS.state().dirty.measurements, 0);
  const saved = sink.calls.flatMap((c) => c.objects);
  v.close();

  // Opened again: with the presentation state alone, and with a report that says something else.
  const [gsps, , report] = saved;
  const w = await viewer({ sink: sinkOf(), preload: [gsps] });
  assert.equal(w.SS.state().dirty.measurements, 0);
  w.close();
  const u = await viewer({ sink: sinkOf(), preload: [gsps, report] });
  assert.equal(u.SS.state().dirty.measurements, 0, "it says what is saved");
  u.store.update("a", { points: [[1, 1], [5, 5]] });
  await u.SS.save();
  assert.deepEqual(markerOfObj(lastReport(u.sink)).supersedes, [report.sopInstanceUid]);
  // A viewer that writes none changes the measurement: the old report isn't true any more.
  const newer = u.sink.calls[0].objects.find((o) => o.kind === "gsps");
  u.close();
  const x = await viewer({ sink: sinkOf(), preload: [gsps, report, newer] });
  assert.equal(x.SS.state().dirty.measurements, 1);
  await x.SS.save();
  assert.deepEqual(x.sink.calls[0].objects.map((o) => o.kind), ["sr"]);
  assert.equal(x.SS.state().dirty.measurements, 0);
  x.close();
});

test("none for a sink without SR or a host with its own reporting, unless the config says so", async (t) => {
  const { DV } = globalThis;
  t.after(() => {
    delete DV.DcmnormViewer;
    delete DV.viewerConfig;
  });
  const kinds = async (sink) => {
    const v = await viewer({ sink, measurementReport: null });
    v.add({ id: "a", sop: SOP().ct1, series: SER().ct });
    await v.SS.save();
    assert.equal(v.SS.state().dirty.measurements, 0);
    v.close();
    return sink.calls[0].objects.map((o) => o.kind);
  };
  assert.deepEqual(await kinds(fakeSink()), ["gsps"]);
  DV.DcmnormViewer = { can: (name) => name === "reporting" };
  assert.deepEqual(await kinds(sinkOf()), ["gsps"]);
  DV.viewerConfig = { allowed: () => true, measurementReport: () => true };
  assert.deepEqual(await kinds(sinkOf()), ["gsps", "sr"]);
  delete DV.DcmnormViewer;
  DV.viewerConfig.measurementReport = () => false;
  assert.deepEqual(await kinds(sinkOf()), ["gsps"]);
});

test("queued with the presentation state: it counts as unsaved only when nothing else of the measurements is", async () => {
  const sink = queueSink();
  const v = await viewer({ sink });
  v.add({ id: "a", sop: SOP().ct1, series: SER().ct });
  await v.SS.save();
  const [gsps, report] = sink.calls[0].objects;
  sink.tell(report.sopInstanceUid, "failed", "refused");
  assert.equal(v.SS.state().dirty.measurements, 1);
  sink.tell(gsps.sopInstanceUid, "failed", "refused");
  assert.equal(v.SS.state().dirty.measurements, 1, "one measurement");
  await v.SS.save();
  assert.deepEqual(sink.calls[1].objects.map((o) => o.sopInstanceUid), [gsps.sopInstanceUid, report.sopInstanceUid], "sent again as they are");
  for (const o of [gsps, report]) sink.tell(o.sopInstanceUid, "stored");
  assert.deepEqual([v.SS.state().dirty.measurements, v.SS.state().queued], [0, 0]);
  // A change replaces both.
  v.store.update("a", { points: [[1, 1], [20, 9]] });
  await v.SS.save();
  assert.deepEqual(sink.calls[2].objects.map((o) => markerOfObj(o).supersedes), [[gsps.sopInstanceUid], [report.sopInstanceUid]]);
  v.close();
});

test("a region's numbers are in the report also when its image isn't shown again", async () => {
  const stats = { mean: 50.25, sd: 1, min: 0, max: 90, n: 4 };
  const sink = sinkOf();
  const v = await viewer({ sink });
  v.add({ id: "r", type: "rect", sop: SOP().ct1, series: SER().ct });
  v.store.update("r", { stats });
  await v.SS.save();
  const meanOf = (o) => numberOf(walk(o.dataset).find((it) => concept(it) === "112031"));
  assert.equal(meanOf(lastReport(sink)), 50.25);
  const objects = sink.calls[0].objects;
  v.close();
  const w = await viewer({ sink: sinkOf(), preload: objects });
  assert.equal(w.record("r").stats, null, "not measured again");
  w.add({ id: "b", sop: SOP().ct2, series: SER().ct });
  await w.SS.save();
  assert.equal(meanOf(lastReport(w.sink)), 50.25);
  assert.deepEqual(recordsOfObj(lastReport(w.sink)).versions.map(([id]) => id).sort(), ["b", "r"]);
  w.close();
});

test("toDicom: the reader's own measurements for a host's report, with the images and what was left out", async () => {
  const v = await viewer({ sink: sinkOf() });
  const { DV } = globalThis;
  const page = {
    ...DV, studyStore: v.studyStore, studySource: {},
    findInstanceMetadataInStudy: (md, series, sop) => md.series.flatMap((s) => s.instances).find((i) => i.SOPInstanceUID === sop) || null,
  };
  const states = new Map();
  const summary = (r) => ({ id: r.id, state: states.get(r.id) || "ready", value: "5.0 mm", patient: r.space === "patient" ? { frameOfReference: "1.9", points: r.points } : undefined });
  const content = createContent({ DV: page, summary, measurements: () => Measurements, saving: () => v.MS });
  v.add({ id: "a", sop: SOP().ct1, series: SER().ct });
  v.add({ id: "arrow", type: "arrow", sop: SOP().ct1, series: SER().ct });
  v.add({ id: "gone", sop: SOP().ct2, series: SER().ct });
  v.addMpr("plane");
  v.store.add({ ...v.record("a"), id: "bobs", readOnly: true });
  states.set("gone", "withdrawn");
  const all = v.MS.studyRecords();
  const made = content(all, {});
  assert.deepEqual(made.included, ["a", "plane"]);
  assert.deepEqual(made.skipped, [{ id: "gone", reason: "withdrawn" }, { id: "arrow", reason: "no-value" }]);
  assert.deepEqual(made.images.map((i) => [i.study, i.sop]), [[v.record("a").studyUid, SOP().ct1]]);
  assert.deepEqual(made.codingSchemes, []);
  const [onImage, inPlane] = made.groups;
  assert.equal(child(onImage, "111030")["0040A040"].Value[0], "SCOORD");
  assert.equal(child(inPlane, "111030"), undefined, "values alone");
  const place = child(content(all, { ids: ["plane"], coordinates3d: true }).groups[0], "111030");
  assert.equal(place["0040A040"].Value[0], "SCOORD3D");
  assert.equal(place["30060024"].Value[0], "1.9");
  assert.deepEqual(place["00700022"].Value, [0, 0, 0, 1, 1, 1]);
  assert.deepEqual(content(all, { ids: ["bobs", "nobody"] }).included, ["bobs"]);
  assert.deepEqual(content(all, { ids: ["nobody"] }).skipped, [{ id: "nobody", reason: "not-here" }]);
  // The same identifier as in the viewer's own report, and as annotations.list() gives.
  await v.SS.save();
  assert.equal(trackingOf(onImage), trackingOf(groupsOf(lastReport(v.sink).dataset)[0]));
  assert.ok(createAnnotations);
  v.close();
});

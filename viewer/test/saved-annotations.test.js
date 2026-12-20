"use strict";
// What a pane with one of the viewer's own presentation states draws as it was saved, and what it leaves to the measurements
// (study-store.js buildPresentationStatePlan, measurement-save.js ofWhich): told per measurement, over objects that the
// viewer really saved.
const { test, before } = require("node:test");
const assert = require("node:assert/strict");
const kit = require("./save-kit.js");
const { viewer, SER, SOP } = kit;
const Store = require("../src/viewer/study-store.js");

before(kit.load);

const one = (vr, ...Value) => ({ vr, Value });

// The annotations on the CT image of an object saved with `records`; change(dataset, json) alters it before it is stored.
async function annotationsOf(records, change = () => {}) {
  const v = await viewer();
  globalThis.DVMeasurementSave = v.MS;
  for (const r of records) v.add({ sop: SOP().ct1, series: SER().ct, ...r });
  await v.SS.save();
  const [{ dataset }] = v.sink.calls[0].objects;
  const json = JSON.parse(dataset["00992010"].Value[0]);
  change(dataset, json);
  dataset["00992010"].Value[0] = JSON.stringify(json);
  const flat = flatOf(v, dataset);
  const { annotations } = Store.buildPresentationStatePlan(flat).perImage.get(SOP().ct1);
  v.close();
  delete globalThis.DVMeasurementSave;
  return annotations;
}

// The object as the viewer's metadata has it.
function flatOf(v, dataset) {
  const item = dataset["00700001"].Value[0];
  const { Value } = dataset["00081115"].Value[0]["00081140"];
  const refs = Value.map((r) => ({ ReferencedSOPClassUID: r["00081150"].Value[0], ReferencedSOPInstanceUID: r["00081155"].Value[0] }));
  const inst = v.entry.metadata.series.flatMap((s) => s.instances).find((i) => i.ContentLabel);
  return {
    ...inst,
    ReferencedSeriesSequence: [{ ReferencedImageSequence: refs }],
    GraphicAnnotationSequence: [{
      ReferencedImageSequence: refs,
      TextObjectSequence: ((item["00700008"] || {}).Value || []).map((t) => ({
        UnformattedTextValue: t["00700006"].Value[0],
        BoundingBoxTopLeftHandCorner: t["00700010"].Value,
        BoundingBoxBottomRightHandCorner: t["00700011"].Value,
      })),
      GraphicObjectSequence: ((item["00700009"] || {}).Value || []).map((g) => ({
        GraphicType: g["00700023"].Value[0],
        NumberOfGraphicPoints: g["00700021"].Value[0],
        GraphicData: Array.from(new Float32Array(g["00700022"].Value)),
      })),
    }],
    "00992010": dataset["00992010"],
  };
}

const who = (annotations) => annotations.map((a) => `${a.type}: ${a.of ? a.of.map((o) => o.root).join("+") : "-"}`);

const ALL = [
  { id: "a", points: [[1, 1], [9.1234, 9]] },
  { id: "b", points: [[21, 21], [29.1234, 29]] }, // the same length as a
  { id: "c", type: "cobb", points: [[1, 1], [9, 2], [1, 12], [9, 18]] },
  { id: "d", type: "ellipse", points: [[3, 3], [13, 9]] },
  { id: "e", type: "arrow", points: [[5, 5], [15, 25]], text: "here" },
  { id: "f", type: "text", points: [[7, 7]], text: "note" },
  { id: "g", type: "freehand", points: [[1, 1], [9, 1], [5, 8]] },
];
const OWN = ["text: a", "text: b", "text: c", "text: d", "text: e", "text: f", "text: g",
  "polyline: a", "polyline: b", "polyline: c", "polyline: c", "polyline: d", "polyline: e", "polyline: e", "polyline: g"];

test("each drawing of a saved object is told to be of its measurement", async () => {
  assert.deepEqual(who(await annotationsOf(ALL)), OWN);
});

test("what another viewer added stays as written, the others are still told apart", async () => {
  const text = { "00700003": one("CS", "PIXEL"), "00700006": one("ST", "later 1"), "00700010": one("FL", 1, 1), "00700011": one("FL", 9, 4) };
  const annotations = await annotationsOf(ALL, (dataset, json) => {
    const [item] = dataset["00700001"].Value;
    item["00700008"].Value.unshift(text, { ...item["00700008"].Value[1] }); // one of them says what b says, beside b's own
    item["00700008"].Value[1]["00700010"] = one("FL", 60, 60);
    item["00700009"].Value.unshift({ "00700021": one("US", 2), "00700022": one("FL", 4, 4, 5, 5), "00700023": one("CS", "POLYLINE") });
    json.measurements.unshift({ ...json.measurements[0], id: "z", type: "later" });
  });
  assert.deepEqual(who(annotations), ["text: -", "text: -", ...OWN.slice(0, 7), "polyline: -", ...OWN.slice(7)]);
});

test("an object that draws other than its measurements say: they can't be told apart", async () => {
  const all = "a+b";
  const moved = await annotationsOf(ALL.slice(0, 2), (dataset) => {
    dataset["00700001"].Value[0]["00700009"].Value[1]["00700022"].Value[0] += 1;
  });
  assert.deepEqual(who(moved), [`text: ${all}`, `text: ${all}`, `polyline: ${all}`, `polyline: ${all}`]);
  const renamed = await annotationsOf(ALL.slice(0, 2), (dataset) => {
    dataset["00700001"].Value[0]["00700008"].Value[1]["00700006"].Value[0] = "other";
  });
  assert.deepEqual(who(renamed), who(moved));
});

"use strict";
// Presentation states without Referenced Series Sequence, as some vendors write them: the images are named only in the items of
// the windows, displayed areas and marks (study-store.js presentationStateSeriesRefs). And what a state says that isn't drawn.
const test = require("node:test");
const assert = require("node:assert/strict");
const Store = require("../src/viewer/study-store.js");

const CT = "1.2.840.10008.5.1.4.1.1.2";
const PR = "1.2.840.10008.5.1.4.1.1.11.1";
const sopOf = (series, n) => `2.25.${series}.${n}`;
const refs = (...sops) => sops.map((sop) => ({ ReferencedSOPClassUID: CT, ReferencedSOPInstanceUID: sop, ReferencedFrameNumber: "0" }));
const voi = (sop, center, width) => ({ ReferencedImageSequence: refs(sop), WindowCenter: center, WindowWidth: width });
const images = (series) => ({
  SeriesInstanceUID: `2.25.${series}`, SeriesNumber: series, SeriesDescription: `Axial ${series}`, Modality: "CT",
  instances: [1, 2, 3].map((n) => ({ SOPClassUID: CT, SOPInstanceUID: sopOf(series, n), SeriesInstanceUID: `2.25.${series}`, InstanceNumber: n, Rows: 32, Columns: 32 })),
});
const state = (more, sop = "2.25.900.1") => ({ SOPClassUID: PR, SOPInstanceUID: sop, SeriesInstanceUID: "2.25.900", ContentLabel: "WINDOWS", GraphicAnnotationSequence: [], DisplayedAreaSelectionSequence: [], ...more });
const study = (states, count = 2) => ({
  StudyInstanceUID: "2.25.1", series: [...Array.from({ length: count }, (_, i) => images(i + 1)), { SeriesInstanceUID: "2.25.900", SeriesNumber: 900, Modality: "PR", SeriesDescription: "States", instances: states }],
});
function shown(metadata) {
  const entry = { studyInstanceUID: "2.25.1", metadata, seriesList: Store.buildSeriesList(metadata) };
  const own = entry.seriesList.filter((series) => series.modality === "PR");
  return { entry, own, groups: own.flatMap((series) => Store.getDisplayablePresentationStateInstances(series, entry)) };
}
const ALL = [1, 2].flatMap((series) => [1, 2, 3].map((n) => [series, n]));

test("without Referenced Series Sequence the images are those of the windows, each at its own", () => {
  const items = ALL.map(([series, n]) => voi(sopOf(series, n), String(series * 100 + n), String(n * 10)));
  for (const given of [{}, { ReferencedSeriesSequence: [] }, { ReferencedSeriesSequence: null }]) {
    const { groups: [one, ...others] } = shown(study([state({ ...given, SoftcopyVOILUTSequence: items })]));
    assert.equal(others.length, 0);
    assert.deepEqual([...one.plan.referencedSopSet], ALL.map(([series, n]) => sopOf(series, n)));
    for (const [series, n] of ALL) {
      const { windowCenter, windowWidth } = one.plan.perImage.get(sopOf(series, n));
      assert.deepEqual([windowCenter, windowWidth], [series * 100 + n, n * 10]);
    }
    assert.equal(one.label, "Axial 1 + Axial 2");
    assert.deepEqual(Store.describePresentationStatePlan(one.plan), { hasMarks: false, hasWindow: true, hasArea: false, unshown: [] });
  }
});

test("such states of different series are told apart as others are", () => {
  const { own } = shown(study([1, 2].map((series) => state({ SoftcopyVOILUTSequence: [voi(sopOf(series, 1), "1", "2")] }, `2.25.900.${series}`))));
  assert.deepEqual(own.map((series) => series.virtual.label), ["Axial 1", "Axial 2"]);
});

test("a state of many series has its own name", () => {
  const items = [1, 2, 3, 4].map((series) => voi(sopOf(series, 1), "1", "2"));
  const labelOf = (more) => shown(study([state({ SoftcopyVOILUTSequence: items, ...more })], 4)).groups[0].label;
  assert.equal(labelOf({ ContentDescription: "Calibration" }), "Calibration");
  assert.equal(labelOf({}), "States");
});

test("why a series has no state to show", () => {
  const whyOf = (more) => {
    const { entry, own: [series], groups } = shown(study([state(more)]));
    assert.equal(groups.length, 0);
    return Store.whyNoPresentationState(series, entry);
  };
  assert.equal(whyOf({ SoftcopyVOILUTSequence: [voi("2.25.77.1", "1", "2")] }), "away");
  assert.equal(whyOf({ ReferencedSeriesSequence: [{ SeriesInstanceUID: "2.25.900", ReferencedImageSequence: [{ ReferencedSOPClassUID: PR, ReferencedSOPInstanceUID: "2.25.900.2" }] }] }), "states");
  assert.equal(whyOf({ SoftcopyVOILUTSequence: [{ WindowCenter: "1", WindowWidth: "2" }] }), "none");
});

test("what isn't drawn is told", () => {
  const unshownOf = (more) => Store.buildPresentationStatePlan(state(more)).unshown;
  const mark = (more) => ({ GraphicAnnotationSequence: [{ ReferencedImageSequence: refs(sopOf(1, 1)), ...more }] });
  assert.deepEqual(unshownOf(mark({ GraphicObjectSequence: [{ GraphicType: "POLYLINE" }], TextObjectSequence: [{ UnformattedTextValue: "a", BoundingBoxTopLeftHandCorner: [1, 1], BoundingBoxBottomRightHandCorner: [2, 2] }] })), []);
  assert.deepEqual(unshownOf(mark({ GraphicObjectSequence: [{ GraphicType: "CIRCLE" }] })), ["marks"]);
  assert.deepEqual(unshownOf(mark({ TextObjectSequence: [{ UnformattedTextValue: "a", AnchorPoint: [1, 1] }] })), ["marks"]);
  assert.deepEqual(unshownOf({ ImageRotation: 90, ImageHorizontalFlip: "N", ShutterShape: "CIRCULAR", PresentationLUTShape: "INVERSE" }), ["turned", "shutter", "inverted"]);
  assert.deepEqual(unshownOf({ ImageRotation: 0, ImageHorizontalFlip: "N", PresentationLUTShape: "IDENTITY" }), []);
});

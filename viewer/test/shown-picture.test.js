// shown-picture.js: whether a picture of a pane may still be given away.
const test = require("node:test");
const assert = require("node:assert/strict");
const { studyViews } = require("../src/viewer/study-views.js");
const { watchPicture, shownInstances } = require("../src/viewer/shown-picture.js");

globalThis.DV.getSeriesImageInstances = (series) => series.instances;
globalThis.DV.findInstanceMetadataInStudy = (metadata, series, sop) => metadata.instances[sop] || null;

const SERIES = { seriesInstanceUID: "1", instances: ["a", "b", "c"].map((sop) => ({ seriesInstanceUID: "1", sopInstanceUID: sop })) };
const entryOf = (uid) => ({ studyInstanceUID: uid, metadata: { PatientID: "P1", instances: { a: { n: 1 }, b: { n: 2 }, c: { n: 3 }, o: { n: 4 } } } });

function pane(more = {}) {
  return { studyEntry: entryOf("study"), selectedSeries: SERIES, isImageSelectionActive: () => true, getSelectedImageInstance: () => SERIES.instances[1], ...more };
}
const sopsOf = (controller) => shownInstances(controller).map(({ instance }) => instance.sopInstanceUID);
const REPLACED = "the image was replaced or withdrawn meanwhile";
const CORRECTED = "the image's details were corrected meanwhile";
const replace = (...sops) => studyViews.tell("replaced", { sops: new Set(sops) });

test("a pane's picture is of its image, its tiles, its whole volume, its presentation state and its overlay", () => {
  const other = { studyEntry: entryOf("prior"), seriesInfo: { instances: [{ sopInstanceUID: "o" }] } };
  assert.deepEqual(sopsOf(pane()), ["b"]);
  assert.deepEqual(sopsOf(pane({ tileMode: { active: true, shownPositions: () => [{ image: 1 }, { image: 2 }, { image: 9 }] } })), ["b", "c"]);
  assert.deepEqual([...new Set(sopsOf(pane({ mprController: { active: true } })))], ["a", "b", "c"]);
  assert.deepEqual(sopsOf(pane({ activePresentationStatePlan: {}, activePresentationStateSops: ["p"] })), ["b", "p"]);
  assert.deepEqual(sopsOf(pane({ _fusion: { overlay: other } })), ["b", "o"]);
  assert.deepEqual(sopsOf({}), []);
});

test("it may be given until one of its objects is replaced, or a header or the patient corrected", async () => {
  const controller = pane();
  const picture = watchPicture(controller);
  replace("a", "c");
  controller.studyEntry.metadata.instances.a = { n: 10 };
  assert.equal(await picture.outdated(), "");
  const { metadata } = controller.studyEntry;
  controller.studyEntry.metadata = { ...metadata, instances: { ...metadata.instances, b: { n: 20 } } };
  assert.equal(await picture.outdated(), CORRECTED);
  controller.studyEntry.metadata = { ...metadata, PatientID: "P2" };
  assert.equal(await picture.outdated(), CORRECTED);
  controller.studyEntry.metadata = metadata;
  replace("b");
  assert.equal(await picture.outdated(), REPLACED);
  picture.end();
  const next = watchPicture(controller);
  assert.equal(await next.outdated(), "");
  next.end();
});

test("the metadata that is being read again is waited for, for a while", async (t) => {
  t.after(() => (studyViews.rereading = () => null));
  const controller = pane();
  const picture = watchPicture(controller);
  let done;
  let reading = { done: new Promise((resolve) => (done = resolve)), isKnown: true };
  studyViews.rereading = (uid, sops) => (assert.deepEqual([uid, [...sops]], ["study", ["b"]]), reading);
  const asked = picture.outdated();
  controller.studyEntry.metadata = { ...controller.studyEntry.metadata, PatientID: "P2" };
  reading = null;
  done();
  assert.equal(await asked, CORRECTED);

  t.mock.timers.enable({ apis: ["setTimeout"] });
  controller.studyEntry.metadata = { ...controller.studyEntry.metadata, PatientID: "P1" };
  for (const [isKnown, why] of [[true, "the image's details are being read again"], [false, ""]]) {
    reading = { done: new Promise(() => {}), isKnown };
    const late = picture.outdated();
    t.mock.timers.tick(5000);
    assert.equal(await late, why);
  }
  picture.end();
});

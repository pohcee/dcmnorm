// Other screens that come late (HangingController.stationResolved): which panes the protocol hangs again.
const test = require("node:test");
const assert = require("node:assert/strict");
globalThis.DV = globalThis.DV || {};
globalThis.DV.ViewportGrid = globalThis.DV.ViewportGrid || { MAIN_SURFACE: "main", PANE_COUNT_BY_LAYOUT: { "1x1": 1 } };
const { HangingController } = require("../src/viewer/hanging-controller.js");
const { PaneFusion } = require("../src/viewer/fusion.js");

// One pane that the plan `before` filled and the plan `after` is for. -> what was hung in it
function resolve(pane, before, after) {
  const controller = Object.create(HangingController.prototype);
  const hung = [];
  Object.assign(pane, { claimForReader: () => (pane.userAssigned = true) });
  Object.assign(controller, {
    entry: { seriesList: [] },
    protocol: {},
    generation: 1,
    mainPlan: [before],
    grid: { layout: "1x1", surfaceControllers: () => [pane] },
    getSurfaceManager: () => null,
    renderMenu() {},
    _plan: () => (controller.mainPlan = [after]),
    _mainLayout: () => "1x1",
    _apply: async (target, assignment) => hung.push(assignment),
  });
  const again = () => controller.stationResolved({ primary: {}, secondaries: [] });
  again();
  return { hung, again };
}
const stack = { studyUid: "1", seriesIndex: 0 };
const axial = { ...stack, view: "axial" };

test("MPR or 3D the plan did not ask for is the reader's: the pane isn't hung again, not the next time either", () => {
  const pane = { mprController: { active: true } };
  const { hung, again } = resolve(pane, stack, axial);
  again();
  assert.deepEqual(hung, []);
});

test("MPR the plan asked for, and a plain stack, give way to the new plan", () => {
  assert.deepEqual(resolve({ mprController: { active: true } }, axial, stack).hung, [stack]);
  assert.deepEqual(resolve({ mprController: { active: false } }, stack, axial).hung, [axial]);
});

test("an overlay the reader fuses or removes makes the pane theirs, one that is refused doesn't", () => {
  const [series, other] = [{}, {}];
  const pane = (starts) => {
    const c = { claims: 0, claimForReader: () => (c.claims += 1) };
    c._fusion = Object.assign(Object.create(PaneFusion.prototype), {
      controller: c,
      overlay: null,
      _menuCandidates: [{ studyEntry: {}, seriesInfo: series }],
      startOverlay(entry, seriesInfo) {
        if (starts) this.overlay = { seriesInfo };
        return Promise.resolve(starts);
      },
      removeOverlay() {
        this.overlay = null;
      },
    });
    return c;
  };
  const fused = pane(true);
  PaneFusion.perform("fuse:0", null, fused);
  assert.equal(fused.claims, 1);
  PaneFusion.perform("remove", null, fused);
  assert.equal(fused._fusion.overlay, null);
  assert.equal(fused.claims, 2);

  const refused = pane(false);
  refused._fusion.overlay = { seriesInfo: other };
  PaneFusion.perform("fuse:0", null, refused);
  assert.equal(refused.claims, 0);
});

test("an ID of two issuers is two IDs, where both studies name the issuer", () => {
  const { patientProblem, isSamePatient } = require("../src/viewer/hanging-protocol.js");
  const of = (IssuerOfPatientID) => ({ PatientID: "SYN-A", PatientBirthDate: "19700101", IssuerOfPatientID });
  assert.equal(patientProblem(of("X"), of("Y")), "another issuer of the Patient ID");
  assert.equal(isSamePatient(of("X"), of("Y")), false);
  for (const pair of [["X", "X "], ["X", ""], ["", "Y"], [undefined, "Y"]])
    assert.equal(patientProblem(...pair.map(of)), "");
});

test("a protocol picked by itself has the open study on the first screen; one asked for hangs what it says", () => {
  const { planSections, fitToStation } = require("../src/viewer/hanging-protocol.js");
  const list = (uid) => [1, 2].map((n) => ({
    seriesInstanceUID: `${uid}.${n}`, modality: "CT", seriesNumber: n, imageCount: 20, instances: [{}],
    parallelStack: true,
  }));
  const study = (uid) => ({ studyUid: uid, seriesList: list(uid) });
  const prior = { study: "prior", match: { modalities: ["CT"] } };
  const plan = (protocol, options) =>
    planSections({ protocol, current: study("1"), prior: study("9"), ...options })
      .sections.map((cells) => cells.map((c) => c.studyUid || "-"));
  const only = { layout: "1x1", panes: [prior] };
  assert.deepEqual(plan(only, {}), [["9"]]);
  assert.deepEqual(plan(only, { currentOnMain: true }), [["9", "1"]]);
  assert.deepEqual(plan(only, { currentOnMain: true, sectionCount: 2 })[0], ["9", "1"]);
  assert.deepEqual(plan({ layout: "1x2", panes: [prior] }, { currentOnMain: true }), [["9", "1"]], "in the empty cell");
  // A full 3x3 has room for one more in the next layout, 4x4.
  const nine = fitToStation({ protocol: { layout: "3x3", panes: Array(9).fill(prior) }, currentOnMain: true });
  assert.equal(nine.sections[0].layout, "4x4");
  assert.deepEqual(nine.protocol.panes.map((p) => p.study), [...Array(9).fill("prior"), "current"]);
  // No room for one more: it takes a prior's place.
  const full = fitToStation({ protocol: { layout: "4x4", panes: Array(16).fill(prior) }, currentOnMain: true });
  assert.equal(full.sections[0].layout, "4x4");
  assert.deepEqual(full.protocol.panes.map((p) => p.study), [...Array(15).fill("prior"), "current"]);
  const limited = fitToStation({ protocol: only, maxPanes: 1, currentOnMain: true });
  assert.deepEqual([limited.sections[0].layout, limited.protocol.panes.map((p) => p.study)], ["1x1", ["current"]]);
  // One that has the open study there already is as it was.
  const both = { layout: "1x2", panes: [{ study: "current" }, prior] };
  assert.deepEqual(plan(both, { currentOnMain: true }), plan(both, {}));
});

// A screen the plan leaves with nothing (no prior for the protocol's prior screen) gets the current study's series that
// no screen shows; never the render wording of an empty pane.
test("a screen with nothing planned gets the current study's series no screen shows", () => {
  const { fillEmptySections } = require("../src/viewer/hanging-protocol.js");
  const current = {
    studyUid: "1",
    seriesList: [{ modality: "CT" }, { modality: "SR" }, { modality: "CT" }, { modality: "MR" }],
  };
  const empty = { empty: true };
  const shown = { study: "current", studyUid: "1", seriesIndex: 0 };
  const filled = fillEmptySections([[shown], [empty, empty, empty]], current);
  assert.deepEqual(filled[1].map((cell) => cell.seriesIndex), [2, 3, undefined]);
  assert.equal(filled[1][2], empty); // nothing left: the pane stays empty
  assert.equal(filled[0][0], shown);
  // Waiting for the prior, refused, or with something on it: as planned.
  for (const cells of [[{ pending: true }, empty], [{ empty: true, refused: "x" }], [shown, empty]]) {
    const same = fillEmptySections([[], cells], current);
    assert.equal(same[1], cells);
  }
  // The page's own screen is never filled here.
  assert.equal(fillEmptySections([[empty]], current)[0][0], empty);
});

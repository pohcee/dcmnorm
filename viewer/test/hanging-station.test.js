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

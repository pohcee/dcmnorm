// Which reference lines linked panes draw (PaneLinkController): only those of the pane last scrolled or last clicked
// with the crosshair, none of parallel planes, and every pane's with "Lines from every pane". Geometry is stubbed:
// a pane's basis says its plane, two panes of one plane are parallel (a point), others cross (a line).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { eachPane } = require("../src/viewer/study-views.js");

function load() {
  const src = fs.readFileSync(path.join(__dirname, "../src/viewer/pane-link-controller.js"), "utf8");
  const ctx = {
    console,
    DV: {
      eachPane,
      FrameRegistry: class { onChange() {} },
      plgResolvePaneBasis: (c) => c.basis,
      plgPaneLinkDescriptor: (c) => ({ plane: c.basis && c.basis.plane }),
      plgPanesComparable: () => ({ mode: "position", matrix: null }),
      plgTransformBasis: (basis) => basis,
      plgComputeReferenceGeometryForTarget: (source, target) => (source.plane === target.plane ? { type: "point" } : { type: "line" }),
      plgCrosshairMarkerForTarget: (point) => ({ type: "crosshair", point }),
      plgProjectPointOntoPlane: (basis, point) => point,
      plgPatientPointFromPixel: () => [0, 0, 0],
      frApplyPoint: (m, p) => p,
      frInvert: (m) => m,
    },
  };
  vm.runInNewContext(src, ctx, { filename: "pane-link-controller.js" });
  return ctx.DV.PaneLinkController;
}

function pane(index, plane) {
  return {
    index,
    basis: { plane, mode: "stack", width: 4, height: 4 },
    items: [],
    getStackPositionFraction: () => 0.5,
    applyLinkedScrollPosition() {},
    applyLinkedScrollFraction() {},
    setCrosshairOverlay(items) { this.items = items; },
  };
}
const from = (target) => Array.from(target.items).filter((i) => i.type === "line").map((i) => i.colorIndex);

function grid(planes, active = 0) {
  const PLC = load();
  const panes = planes.map((plane, i) => pane(i, plane));
  const links = new PLC({ controllers: panes, get activeController() { return panes[active]; } });
  links.enabled = true;
  return { links, panes };
}

test("linked panes draw only the line of the pane last scrolled, and that pane draws none", () => {
  const { links, panes } = grid(["axial", "coronal", "sagittal"]);
  links.handlePaneInteraction(panes[1], "scroll", {});
  assert.deepEqual(from(panes[0]), [1]);
  assert.deepEqual(from(panes[2]), [1]);
  assert.deepEqual(from(panes[1]), []);
  links.handlePaneInteraction(panes[2], "scroll", {});
  assert.deepEqual(from(panes[0]), [2]);
  assert.deepEqual(from(panes[1]), [2]);
  assert.deepEqual(from(panes[2]), []);
});

test("before any scroll or click the active pane is the source, until another pane is scrolled or clicked", () => {
  const { links, panes } = grid(["axial", "coronal", "sagittal"], 1);
  links.refreshOverlays();
  assert.deepEqual(from(panes[0]), [1]);
  assert.deepEqual(from(panes[2]), [1]);
  assert.deepEqual(from(panes[1]), []);
  links.handlePaneInteraction(panes[2], "scroll", {});
  assert.deepEqual(from(panes[0]), [2]);
  assert.deepEqual(from(panes[1]), [2]);
});

test("the pane last clicked with the crosshair is the one whose line shows", () => {
  const { links, panes } = grid(["axial", "coronal", "sagittal"]);
  links.handlePaneInteraction(panes[0], "scroll", {});
  links.handlePaneInteraction(panes[2], "crosshair-click", { point: [1, 2, 3] });
  assert.deepEqual(from(panes[0]), [2]);
  assert.deepEqual(from(panes[1]), [2]);
  assert.deepEqual(from(panes[2]), []);
  assert.ok(panes[0].items.some((i) => i.type === "crosshair"), "the marker stays");
});

test("Lines from every pane brings every pane's line back in every other", () => {
  const { links, panes } = grid(["axial", "coronal", "sagittal"]);
  links.handlePaneInteraction(panes[1], "scroll", {});
  links.setLinesFromEveryPane(true);
  assert.deepEqual(from(panes[0]), [1, 2]);
  assert.deepEqual(from(panes[1]), [0, 2]);
  assert.deepEqual(from(panes[2]), [0, 1]);
  links.setLinesFromEveryPane(false);
  assert.deepEqual(from(panes[0]), [1]);
  assert.equal(links.linesFromEveryPane, false);
});

test("panes of parallel planes draw nothing of each other, with or without a crosshair point", () => {
  const { links, panes } = grid(["axial", "axial", "coronal"]);
  links.setLinesFromEveryPane(true);
  links.handlePaneInteraction(panes[0], "scroll", {});
  assert.equal(Array.from(panes[1].items).filter((i) => i.type === "point").length, 0);
  assert.deepEqual(from(panes[1]), [2], "the crossing coronal keeps its line");
  assert.equal(Array.from(panes[0].items).filter((i) => i.type === "point").length, 0);
  links.handlePaneInteraction(panes[0], "crosshair-click", { point: [1, 2, 3] });
  assert.equal(Array.from(panes[1].items).filter((i) => i.type === "point").length, 0);
  assert.ok(panes[1].items.some((i) => i.type === "crosshair"), "the crosshair keeps its marker");
});

test("when the source leaves the link the active pane is the source again", () => {
  const { links, panes } = grid(["axial", "coronal", "sagittal"], 2);
  links.handlePaneInteraction(panes[0], "scroll", {});
  assert.deepEqual(from(panes[1]), [0]);
  links.setPaneGroup(panes[0], null);
  assert.equal(links.lineSource, null);
  assert.deepEqual(from(panes[1]), [2]);
  assert.deepEqual(from(panes[0]), []);
});

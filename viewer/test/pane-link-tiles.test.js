// PaneLinkController (a classic script) with tile mode and slides: a tile-mode pane keeps its link group and takes a
// linked scroll once, as any pane; a slide pane has a group too (pane-link-slides.test.js: what it links). Loaded with vm like objects-kos.test.js loads its
// classic scripts; the plg*/fr* geometry it calls is stubbed with no geometry (plgResolvePaneBasis null), so a scroll
// links by stack fraction.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { eachPane } = require("../src/viewer/study-views.js");

function loadPaneLinkController(stubs = {}) {
  const src = fs.readFileSync(path.join(__dirname, "../src/viewer/pane-link-controller.js"), "utf8");
  const ctx = {
    console,
    DV: {
      eachPane,
      FrameRegistry: class { onChange() {} },
      plgResolvePaneBasis: () => null,
      plgPaneLinkDescriptor: () => ({}),
      plgPanesComparable: () => ({ mode: "fraction", matrix: null }),
      ...stubs,
    },
  };
  vm.runInNewContext(src, ctx, { filename: "pane-link-controller.js" });
  return ctx.DV.PaneLinkController;
}

const fakePane = (extra = {}) => ({
  calls: [],
  getStackPositionFraction: () => 0.25,
  applyLinkedScrollFraction(f) { this.calls.push(["fraction", f]); },
  applyLinkedScrollPosition(p) { this.calls.push(["position", p]); },
  setCrosshairOverlay() {},
  ...extra,
});

test("a tile-mode pane keeps its link group and receives a linked scroll once", () => {
  const PLC = loadPaneLinkController();
  const source = fakePane();
  const tiles = fakePane({ tileMode: { active: true } });
  const grid = { controllers: [source, tiles] };
  const links = new PLC(grid);
  links.enabled = true;
  assert.notEqual(links.groupOf(tiles), null);
  links.handlePaneInteraction(source, "scroll", {});
  assert.deepEqual(tiles.calls, [["fraction", 0.25]]);
});

test("a slide pane has a link group like any other pane, and keeps it while its slide loads", () => {
  const PLC = loadPaneLinkController();
  const links = new PLC({ controllers: [] });
  assert.equal(links.groupOf(fakePane({ slideViewport: { active: true } })), "A");
  const pane = fakePane({ slideViewport: { active: false }, _slideOwnsPane: () => true });
  links.setPaneGroup(pane, "B");
  assert.equal(links.groupOf(pane), "B");
});

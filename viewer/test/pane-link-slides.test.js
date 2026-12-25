// PaneLinkController with slide panes (docs/viewer.md "Two slides in step"): slides link their view (centre, zoom, turn)
// with other slides only, by micrometres (slide-link.js), with a per-pair offset set by moving one alone; a pane of other
// images neither drives nor follows a slide. Loaded with vm like pane-link-tiles.test.js, the geometry stubbed out.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { eachPane } = require("../src/viewer/study-views.js");
const DVSlideLink = require("../src/viewer/slide-link.js");

function loadPaneLinkController() {
  const src = fs.readFileSync(path.join(__dirname, "../src/viewer/pane-link-controller.js"), "utf8");
  const ctx = {
    console,
    DVSlideLink,
    DV: {
      eachPane,
      FrameRegistry: class { onChange() {} },
      plgResolvePaneBasis: () => null,
      plgPaneLinkDescriptor: () => ({}),
      plgPanesComparable: () => ({ mode: "fraction", matrix: null }),
    },
  };
  vm.runInNewContext(src, ctx, { filename: "pane-link-controller.js" });
  return ctx.DV.PaneLinkController;
}

const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) <= eps, `${a} != ${b}`);

// A pane of other images: it records what the link applies to it.
const imagePane = () => ({
  calls: [],
  getStackPositionFraction: () => 0.5,
  applyLinkedScrollFraction(f) { this.calls.push(["fraction", f]); },
  applyLinkedScrollPosition(p) { this.calls.push(["position", p]); },
  updateWindowLevel(c, w) { this.calls.push(["window", c, w]); },
  applyLinkedZoomPan(z) { this.calls.push(["zoompan", z]); },
  setCrosshairOverlay() {},
  setLinkGroupHud(state) { this.hud = state; },
  $root: { find: () => [{ getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }) }] },
  viewerImageState: { zoom: 1 },
});

// A slide pane whose viewport keeps a camera; applying a linked camera reports back through the pane's guard, as
// ViewportController._notifyLinkInteraction does.
function slidePane(links, { sop, columns = 20000, rows = 15000, spacing = 0.0005, camera = {} }) {
  const pane = {
    calls: [],
    setCrosshairOverlay() {},
    setLinkGroupHud(state) { this.hud = state; },
    getStackPositionFraction: () => 0.5,
    applyLinkedScrollFraction(f) { this.calls.push(["fraction", f]); },
    updateWindowLevel(c, w) { this.calls.push(["window", c, w]); },
    _notifyLinkInteraction(kind, detail) {
      if (this._applyingLinkedUpdate) return;
      links.handlePaneInteraction(this, kind, detail);
    },
  };
  let cam = { centerX: 1000, centerY: 1000, scale: 0.5, rotation: 0, flipH: false, flipV: false, ...camera };
  pane.slideViewport = {
    active: true,
    get camera() { return { ...cam }; },
    get linkInfo() { return { sop, columns, rows, pixelSpacingMm: spacing == null ? null : [spacing, spacing] }; },
    applyLinkedCamera(next) {
      pane.calls.push(["camera", next]);
      cam = { ...cam, centerX: next.centerX, centerY: next.centerY, scale: next.scale, rotation: next.rotation };
      pane._notifyLinkInteraction("slide-view", { alone: false });
    },
    // The reader moves it (input): the view changes and the link hears of it.
    move(change, { alone = false } = {}) {
      cam = { ...cam, ...change };
      pane._notifyLinkInteraction("slide-view", { alone });
    },
  };
  return pane;
}

function setup() {
  const PLC = loadPaneLinkController();
  const grid = { controllers: [] };
  const links = new PLC(grid);
  const he = slidePane(links, { sop: "he", spacing: 0.00025 }); // 0.25 um
  const ihc = slidePane(links, { sop: "ihc", spacing: 0.0005 }); // 0.5 um
  const ct = imagePane();
  grid.controllers.push(he, ihc, ct);
  links.setEnabled(true);
  return { links, he, ihc, ct };
}

test("two slides follow each other in micrometres, and the follower does not send it back", () => {
  const { he, ihc } = setup();
  he.slideViewport.move({ centerX: 4000, centerY: 2000, scale: 1, rotation: Math.PI / 2 });
  const applied = ihc.calls.filter((c) => c[0] === "camera");
  assert.equal(applied.length, 1);
  const cam = ihc.slideViewport.camera;
  near(cam.centerX, 2000); // 4000 x 0.25 um = 1000 um = 2000 px at 0.5 um
  near(cam.centerY, 1000);
  near(cam.scale, 2); // 1 CSS px per 0.25 um = 4 px/um = 2 per 0.5 um pixel
  near(cam.rotation, Math.PI / 2);
  assert.equal(he.calls.filter((c) => c[0] === "camera").length, 0); // no loop back
});

test("a slide never drives or follows a pane of other images, in the same group", () => {
  const { links, he, ihc, ct } = setup();
  he.slideViewport.move({ centerX: 10 });
  assert.deepEqual(ct.calls, []);
  links.handlePaneInteraction(ct, "scroll", {});
  links.handlePaneInteraction(ct, "window", {});
  ct.currentWindowCenter = 40;
  ct.currentWindowWidth = 400;
  links.handlePaneInteraction(ct, "window", {});
  assert.deepEqual(he.calls, []);
  assert.deepEqual(ihc.calls.filter((c) => c[0] !== "camera"), []);
  // A slide's own W/L or scroll is not sent anywhere either.
  he.currentWindowCenter = 1;
  he.currentWindowWidth = 2;
  links.handlePaneInteraction(he, "window", {});
  links.handlePaneInteraction(he, "scroll", {});
  assert.deepEqual(ct.calls, []);
  assert.deepEqual(ihc.calls.filter((c) => c[0] !== "camera"), []);
  assert.equal(links.groupOf(he), "A");
  assert.equal(links.hudLinkFor(he).title.includes("1 other pane"), true); // the other slide, not the CT
});

test("moved alone (Alt), a slide keeps its new place against the other as the pair's offset; Reset slide alignment drops it", () => {
  const { links, he, ihc } = setup();
  he.slideViewport.move({ centerX: 4000, centerY: 4000 }); // ihc -> 2000, 2000
  he.slideViewport.move({ centerX: 4400, centerY: 4000 }, { alone: true }); // 100 um to the right, ihc stays
  near(ihc.slideViewport.camera.centerX, 2000);
  assert.equal(links.hasSlideOffset(he), true);
  assert.equal(links.hasSlideOffset(ihc), true);
  assert.equal(he.hud.text, "A · offset");
  assert.equal(links.linkState(he).slide.offset, true);
  // Moving on together keeps the offset: 100 um more for both.
  he.slideViewport.move({ centerX: 4800, centerY: 4000 });
  near(ihc.slideViewport.camera.centerX, 2200);
  // The other way round too: the follower drives.
  ihc.slideViewport.move({ centerX: 2000, centerY: 2000 });
  near(he.slideViewport.camera.centerX, 4400);
  // Reset: the pane's slide is matched again, onto the other's centre in micrometres.
  assert.equal(links.resetSlideAlignment(he), true);
  assert.equal(links.hasSlideOffset(he), false);
  near(he.slideViewport.camera.centerX, 4000);
  assert.equal(he.hud.text, "A");
});

test("zoom/pan linking off (for every pane, or for one of the two), Link off or another group: the slides move alone", () => {
  const { links, he, ihc } = setup();
  links.setAspect("linkZoomPan", false);
  he.slideViewport.move({ centerX: 10 });
  links.setAspect("linkZoomPan", true);
  links.setPaneAspect(ihc, "linkZoomPan", false);
  he.slideViewport.move({ centerX: 20 });
  links.setPaneAspect(ihc, "linkZoomPan", true);
  links.setPaneGroup(ihc, "B");
  he.slideViewport.move({ centerX: 30 });
  links.setPaneGroup(ihc, "A");
  links.setEnabled(false);
  he.slideViewport.move({ centerX: 40 });
  assert.deepEqual(ihc.calls, []);
  assert.equal(links.linkState(he).slide.peers, 0);
});

test("without PixelSpacing the pair links by the share of each slide's width", () => {
  const PLC = loadPaneLinkController();
  const grid = { controllers: [] };
  const links = new PLC(grid);
  const a = slidePane(links, { sop: "a", columns: 1000, rows: 800, spacing: null });
  const b = slidePane(links, { sop: "b", columns: 4000, rows: 3000 });
  grid.controllers.push(a, b);
  links.setEnabled(true);
  a.slideViewport.move({ centerX: 250, centerY: 100, scale: 1 });
  near(b.slideViewport.camera.centerX, 1000);
  near(b.slideViewport.camera.centerY, 400);
  near(b.slideViewport.camera.scale, 0.25);
});

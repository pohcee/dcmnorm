// DVSlideLink (src/viewer/slide-link.js): two slides in step, in micrometres or, without PixelSpacing, by their width.
const test = require("node:test");
const assert = require("node:assert/strict");
const L = require("../src/viewer/slide-link.js");
const M = require("../src/viewer/slide-model.js");

const near = (a, b, eps = 1e-6, what = "") => assert.ok(Math.abs(a - b) <= eps, `${what} ${a} != ${b}`);
const slideA = { sop: "a", columns: 40000, rows: 30000, pixelSpacingMm: [0.00025, 0.00025] }; // 0.25 um
const slideB = { sop: "b", columns: 20000, rows: 15000, pixelSpacingMm: [0.0005, 0.0005] }; // 0.5 um
const camera = (extra = {}) => ({ centerX: 1000, centerY: 2000, scale: 0.5, rotation: 0, flipH: false, flipV: false, ...extra });

test("centres match in micrometres and the scale in CSS px per micrometre across different pixel spacings", () => {
  assert.equal(L.pairMode(slideA, slideB), "physical");
  const out = L.followCamera(slideA, camera(), slideB, camera({ centerX: 0, centerY: 0, scale: 1 }), null);
  // 1000 px x 0.25 um = 250 um = 500 px of B.
  near(out.centerX, 500);
  near(out.centerY, 1000);
  // 0.5 CSS px per 0.25 um = 2 px/um; B: 2 px/um x 0.5 um = 1 CSS px per base px.
  near(out.scale, 1);
  near(out.rotation, 0);
});

test("an offset moves, turns and zooms the follower; offsetBetween gives back that offset", () => {
  const offset = { angle: Math.PI / 6, dx: 100, dy: -50, zoom: 1.5 };
  const source = camera({ rotation: 0.4 });
  const out = L.followCamera(slideA, source, slideB, camera({ scale: 1 }), offset);
  near(out.rotation, 0.4 - Math.PI / 6);
  near(out.scale, 1.5);
  const back = L.offsetBetween(slideA, source, slideB, out, null);
  near(back.angle, offset.angle);
  near(back.dx, offset.dx, 1e-6);
  near(back.dy, offset.dy, 1e-6);
  near(back.zoom, offset.zoom);
});

test("in step means every point of the source is where its counterpart is on the target's screen", () => {
  const w = 800;
  const h = 600;
  const offset = { angle: 0.7, dx: 321, dy: -77, zoom: 1 };
  for (const flips of [[false, false], [true, false], [false, true], [true, true]]) {
    const source = camera({ rotation: 1.1, flipH: flips[0], flipV: flips[1] });
    const target = L.followCamera(slideA, source, slideB, camera({ flipH: flips[0], flipV: flips[1] }), offset);
    for (const p of [[1000, 2000], [1500, 1800], [400, 2600]]) {
      const um = [p[0] * 0.25, p[1] * 0.25];
      const q = [(Math.cos(0.7) * um[0] - Math.sin(0.7) * um[1] + 321) / 0.5, (Math.sin(0.7) * um[0] + Math.cos(0.7) * um[1] - 77) / 0.5];
      const a = M.baseToScreen(source, p, w, h);
      const b = M.baseToScreen(target, q, w, h);
      near(a[0], b[0], 1e-6, `flips ${flips} x`);
      near(a[1], b[1], 1e-6, `flips ${flips} y`);
    }
  }
});

test("while only one slide is mirrored the follower keeps its own turn, and the offset keeps its angle", () => {
  const source = camera({ rotation: 0.5, flipH: true });
  const out = L.followCamera(slideA, source, slideB, camera({ rotation: 0.2 }), { angle: 0.3, dx: 0, dy: 0, zoom: 1 });
  near(out.rotation, 0.2);
  assert.equal(out.flipH, false);
  const back = L.offsetBetween(slideA, source, slideB, out, { angle: 0.3 });
  near(back.angle, 0.3);
});

test("the inverse offset maps the target back onto the source", () => {
  const offset = { angle: -0.9, dx: 40, dy: 60, zoom: 0.8 };
  const source = camera({ rotation: 0.25 });
  const target = L.followCamera(slideA, source, slideB, camera(), offset);
  const again = L.followCamera(slideB, target, slideA, camera(), L.invertOffset(offset));
  near(again.centerX, source.centerX, 1e-6);
  near(again.centerY, source.centerY, 1e-6);
  near(again.scale, source.scale);
  near(again.rotation, source.rotation);
});

test("without PixelSpacing on either slide the pair links by the share of each slide's width", () => {
  const plain = { sop: "p", columns: 1000, rows: 800, pixelSpacingMm: null };
  assert.equal(L.pairMode(plain, slideB), "relative");
  assert.deepEqual(L.unitsPerPixel(plain, "relative"), [0.001, 0.001]);
  const out = L.followCamera(plain, camera({ centerX: 500, centerY: 400, scale: 0.8 }), slideB, camera(), null);
  near(out.centerX, 10000); // the middle of 20000
  near(out.centerY, 8000); // 400 / 1000 of the width
  near(out.scale, 0.8 / 20); // the same share of the width on screen
});

test("pairKey is one key per pair, isZeroOffset ignores rounding", () => {
  assert.deepEqual(L.pairKey("b", "a"), { key: "a\nb", forward: false });
  assert.deepEqual(L.pairKey("a", "b"), { key: "a\nb", forward: true });
  assert.ok(L.isZeroOffset(null));
  assert.ok(L.isZeroOffset({ angle: 0, dx: 0.1, dy: -0.2, zoom: 1 }));
  assert.ok(!L.isZeroOffset({ angle: 0, dx: 5, dy: 0, zoom: 1 }));
  assert.ok(!L.isZeroOffset({ angle: 0, dx: 0.01, dy: 0, zoom: 1 }, "relative"));
  near(L.normalizeAngle(3 * Math.PI), Math.PI);
});

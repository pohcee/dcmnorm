// Where a pane's pixel is in the patient, against positions worked out by hand: Image Position (Patient) is the centre of
// the first pixel, which is at (0.5, 0.5) of the image's own coordinates ((0, 0) is the image's corner, as for a
// measurement's points and the overlays' viewBox).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function load() {
  const context = vm.createContext({ console, performance, window: {}, DV: {} });
  for (const name of ["frame-registry.js", "gpu-volume-renderer.js", "mpr-controller.js", "pane-link-geometry.js", "pixel-probe.js"]) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, "../src/viewer", name), "utf8"), context, { filename: name });
  }
  return context.DV;
}
const DV = load();

const image = (over) => ({ mode: "2d", origin: [10, 20, 30], rowDir: [1, 0, 0], colDir: [0, 1, 0], normal: [0, 0, 1], width: 16, height: 12, mmPerPxCol: 2, mmPerPxRow: 4, thicknessMm: 3, ...over });
const near = (actual, expected, message) => {
  assert.equal(actual.length, expected.length, message);
  expected.forEach((v, i) => assert.ok(Math.abs(actual[i] - v) < 1e-9, `${message || ""} [${actual}], expected [${expected}]`));
};

test("the centre of an image's first pixel is its Image Position (Patient), its corner half a pixel before", () => {
  near(DV.plgPatientPointFromPixel(image(), 0.5, 0.5), [10, 20, 30]);
  near(DV.plgPatientPointFromPixel(image(), 0, 0), [9, 18, 30]);
  near(DV.plgPatientPointFromPixel(image(), 16, 12), [41, 66, 30]);
  // The middle of the image: 7.5 columns of 2 mm and 5.5 rows of 4 mm from the first pixel's centre.
  near(DV.plgPatientPointFromPixel(image(), 8, 6), [25, 42, 30]);
});

test("an oblique image: the steps are along its own rows and columns", () => {
  const c = Math.cos(0.6);
  const s = Math.sin(0.6);
  const basis = image({ rowDir: [c, s, 0], colDir: [0, 0, -1], normal: [-s, c, 0] });
  // Column 3, row 2, centres: 3 x 2 mm along the row, 2 x 4 mm down the column.
  near(DV.plgPatientPointFromPixel(basis, 3.5, 2.5), [10 + 6 * c, 20 + 6 * s, 22]);
});

test("the middle of an MPR pane is the plane's origin", () => {
  const plane = image({ mode: "mpr", width: 640, height: 480, mmPerPxCol: 0.5, mmPerPxRow: 0.5 });
  near(DV.plgPatientPointFromPixel(plane, 320, 240), [10, 20, 30]);
  near(DV.plgPatientPointFromPixel(plane, 321, 238), [10.5, 19, 30]);
});

test("a point comes back to the pixel it was taken from", () => {
  for (const basis of [image(), image({ mode: "mpr" })]) {
    const back = DV.plgPixelFromPatientPoint(basis, DV.mprAdd(DV.plgPatientPointFromPixel(basis, 3.2, 7.9), [0, 0, 1.5]));
    near([back.px, back.py, back.depthMm], [3.2, 7.9, 1.5]);
  }
});

test("a point in an image's pixel is in the volume's voxel of the same column, row and slice", () => {
  const meta = { origin: [10, 20, 0], rowDir: [1, 0, 0], colDir: [0, 1, 0], normalDir: [0, 0, 1], colSpacingMm: 2, rowSpacingMm: 4, sliceSpacingMm: 3 };
  for (const [px, py] of [[7.01, 4.01], [7.99, 4.99], [7.5, 4.5]]) {
    const voxel = DV.pxpVoxelFromPatientPoint(meta, DV.plgPatientPointFromPixel(image({ origin: [10, 20, 15] }), px, py));
    assert.deepEqual([voxel.x, voxel.y, voxel.z].map(Math.round), [7, 4, 5]);
  }
});

test("a point on the volume's very edge is in its outermost voxel, one beyond it in none", () => {
  const meta = { width: 16, height: 12, depth: 10, origin: [0, 0, 0], rowDir: [1, 0, 0], colDir: [0, 1, 0], normalDir: [0, 0, 1], colSpacingMm: 2, rowSpacingMm: 4, sliceSpacingMm: 3 };
  const at = (...point) => { const v = DV.pxpVoxelAt(meta, point); return v && [v.x, v.y, v.z]; };
  assert.deepEqual(at(-1, -2, -1.5), [0, 0, 0]);
  assert.deepEqual(at(31, 46, 28.5), [15, 11, 9]);
  assert.deepEqual(at(13, 18.1, 4.4), [7, 5, 1]);
  for (const out of [[-1.1, 0, 0], [31.1, 0, 0], [0, -2.1, 0], [0, 46.1, 0], [0, 0, -1.6], [0, 0, 28.6]]) assert.equal(at(...out), null);
});

test("a crossing plane's reference line runs through the centres of the pixels that it cuts", () => {
  // A coronal plane through row 5 (y = 20 + 5 x 4) and a sagittal one through column 9 (x = 10 + 9 x 2).
  const coronal = image({ mode: "mpr", origin: [0, 40, 0], rowDir: [1, 0, 0], colDir: [0, 0, -1], normal: [0, 1, 0] });
  const line = DV.plgComputeReferenceGeometryForTarget(coronal, image());
  near([line.y1, line.y2], [5.5, 5.5]);
  near([line.x1, line.x2].sort((a, b) => a - b), [0, 16]);
  const sagittal = image({ mode: "mpr", origin: [28, 0, 0], rowDir: [0, 1, 0], colDir: [0, 0, -1], normal: [-1, 0, 0] });
  const down = DV.plgComputeReferenceGeometryForTarget(sagittal, image());
  near([down.x1, down.x2], [9.5, 9.5]);
});

test("a crosshair point is marked at the same place of the patient in an image of another pixel size", () => {
  const point = DV.plgPatientPointFromPixel(image(), 5.5, 3.5); // [20, 32, 30]
  const marker = DV.plgCrosshairMarkerForTarget(point, image({ origin: [11, 26, 30], mmPerPxCol: 0.75, mmPerPxRow: 1.5 }));
  near([marker.px, marker.py], [12.5, 4.5]); // 9 / 0.75 and 6 / 1.5 from the first pixel's centre
  assert.equal(marker.onPlane, true);
});

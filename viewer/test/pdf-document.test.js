const { test } = require("node:test");
const assert = require("node:assert/strict");
const { pageZoom, pageCssSize, wheelFactor, AUTO_MAX_ZOOM } = require("../src/viewer/pdf-document.js");

const LETTER = [612, 792];
const CARD = [245, 154]; // 3.4 x 2.1 in

test("a PDF opens at the pane's width, but no more than 125% of its real size", () => {
  assert.equal(pageZoom("auto", ...LETTER, 832, 700), 1);
  assert.equal(pageZoom("auto", ...CARD, 1245, 752), AUTO_MAX_ZOOM);
  assert.deepEqual(pageCssSize(...CARD, pageZoom("auto", ...CARD, 1245, 752)), { width: 408, height: 256 });
  assert.equal(pageZoom("auto", 2550, 3300, 1245, 752), 1229 / 3400); // a page that says it is 35 in wide
});

test("the pane's width and the whole page fit however large that makes them; a number is the zoom itself", () => {
  assert.deepEqual(pageCssSize(...CARD, pageZoom("width", ...CARD, 1245, 752)), { width: 1229, height: 773 });
  assert.deepEqual(pageCssSize(...LETTER, pageZoom("page", ...LETTER, 1245, 752)), { width: 568, height: 735 });
  assert.equal(pageZoom("page", 792, 200, 616, 900), 600 / 1056); // a wide page: its width is what limits it
  assert.equal(pageZoom(2, ...LETTER, 100, 100), 2);
  assert.deepEqual(pageCssSize(...LETTER, 1), { width: 816, height: 1056 });
});

test("a wheel notch zooms by about a fifth, up is larger, and a touchpad's steps are small", () => {
  const up = wheelFactor({ deltaY: -100, deltaMode: 0 });
  assert.ok(up > 1.2 && up < 1.25);
  assert.ok(Math.abs(up * wheelFactor({ deltaY: 100, deltaMode: 0 }) - 1) < 1e-9);
  assert.equal(wheelFactor({ deltaY: -3, deltaMode: 1 }), up); // lines
  assert.ok(wheelFactor({ deltaY: -2, deltaMode: 0 }) < 1.03);
});

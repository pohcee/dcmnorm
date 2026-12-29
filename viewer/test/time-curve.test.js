// The scales of the time-intensity curve (src/viewer/time-curve.js).
const test = require("node:test");
const assert = require("node:assert/strict");
const { timeCurveTicks, timeCurveAxis } = require("../src/viewer/time-curve.js");

test("round ticks inside the range", () => {
  assert.deepEqual(timeCurveTicks(94, 736, 3), [200, 400, 600]);
  assert.deepEqual(timeCurveTicks(0, 88.4, 5), [0, 20, 40, 60, 80]);
  assert.deepEqual(timeCurveTicks(-0.3, 0.31, 3), [-0.2, 0, 0.2]);
  assert.deepEqual(timeCurveTicks(5, 5, 3), [5]);
});

test("the axis is in seconds or percent where every time point says it, else their number", () => {
  const point = (seconds, percent = null) => ({ seconds, percent });
  assert.deepEqual(timeCurveAxis([point(0), point(178), point(265)]), { at: [0, 178, 265], unit: "s" });
  assert.deepEqual(timeCurveAxis([point(null, 0), point(null, 40)]), { at: [0, 40], unit: "%" });
  assert.deepEqual(timeCurveAxis([point(null), point(null), point(null)]), { at: [1, 2, 3], unit: "" });
});

// The touch recogniser (src/viewer/touch-input.js TouchGesture): taps, drags, long presses and pinches from fingers.
const test = require("node:test");
const assert = require("node:assert/strict");
const { TouchGesture, TOUCH_SLOP_PX } = require("../src/viewer/touch-input.js");

const types = (actions) => actions.map((a) => a.type);

test("a finger that doesn't move is a tap where it was put down", () => {
  const g = new TouchGesture();
  assert.deepEqual(g.down(1, 100, 100, 0), []);
  assert.deepEqual(g.move(1, 104, 103), []); // within the slop
  assert.deepEqual(g.up(1, 104, 103, 80), [{ type: "tap", at: { x: 100, y: 100 }, count: 1 }]);
  assert.equal(g.busy, false);
});

test("two taps close in time and place are a double tap; a third starts again", () => {
  const g = new TouchGesture();
  g.down(1, 100, 100, 0);
  g.up(1, 100, 100, 50);
  g.down(2, 110, 105, 200);
  assert.deepEqual(g.up(2, 110, 105, 260), [{ type: "tap", at: { x: 110, y: 105 }, count: 2 }]);
  g.down(3, 110, 105, 400);
  assert.equal(g.up(3, 110, 105, 450)[0].count, 1);
});

test("taps far apart in time or place are two taps", () => {
  const g = new TouchGesture();
  g.down(1, 100, 100, 0);
  g.up(1, 100, 100, 50);
  g.down(2, 100, 100, 1000);
  assert.equal(g.up(2, 100, 100, 1050)[0].count, 1);
  g.down(3, 200, 100, 1100);
  assert.equal(g.up(3, 200, 100, 1150)[0].count, 1);
});

test("a finger that moves past the slop presses where it was put down, then drags and releases", () => {
  const g = new TouchGesture();
  g.down(1, 100, 100, 0);
  assert.deepEqual(g.move(1, 100, 100 + TOUCH_SLOP_PX), [
    { type: "press", at: { x: 100, y: 100 } },
    { type: "drag", at: { x: 100, y: 100 + TOUCH_SLOP_PX } },
  ]);
  assert.deepEqual(g.move(1, 100, 130), [{ type: "drag", at: { x: 100, y: 130 } }]);
  assert.deepEqual(g.move(1, 100, 130), []); // no movement, nothing
  assert.deepEqual(g.up(1, 100, 140, 300), [{ type: "release", at: { x: 100, y: 140 } }]);
  assert.equal(g.busy, false);
});

test("a long press is due only while the finger stays where it was put down, and is the one press's", () => {
  const g = new TouchGesture();
  g.down(1, 50, 50, 0);
  const seq = g.seq;
  assert.deepEqual(g.longPressDue(seq + 1), []);
  assert.deepEqual(g.longPressDue(seq), [{ type: "longPress", at: { x: 50, y: 50 } }]);
  // After it the finger does nothing until it is up.
  assert.deepEqual(g.move(1, 150, 150), []);
  assert.deepEqual(g.up(1, 150, 150, 900), []);
  assert.equal(g.busy, false);
  // A drag: the timer is late.
  g.down(2, 50, 50, 1000);
  g.move(2, 80, 50);
  assert.deepEqual(g.longPressDue(g.seq), []);
});

test("a second finger before the first moved is a pinch from the start, no press", () => {
  const g = new TouchGesture();
  g.down(1, 100, 100, 0);
  const start = g.down(2, 200, 100, 30);
  assert.deepEqual(types(start), ["pinchStart"]);
  assert.deepEqual(start[0].from, { mid: { x: 150, y: 100 }, dist: 100 });
  const pinch = g.move(2, 300, 100);
  assert.deepEqual(pinch, [{ type: "pinch", from: { mid: { x: 150, y: 100 }, dist: 100 }, to: { mid: { x: 200, y: 100 }, dist: 200 } }]);
  // Each pinch is from the last one.
  assert.deepEqual(g.move(1, 120, 100)[0].from, { mid: { x: 200, y: 100 }, dist: 200 });
  // One finger up: the pinch ends, the other finger is not a tool.
  assert.deepEqual(types(g.up(1, 120, 100, 500)), ["pinchEnd"]);
  assert.deepEqual(g.move(2, 400, 300), []);
  assert.deepEqual(g.up(2, 400, 300, 600), []);
  assert.equal(g.busy, false);
  // Nor is a tap after a pinch a double tap.
  g.down(3, 300, 100, 650);
  assert.equal(g.up(3, 300, 100, 700)[0].count, 1);
});

test("a second finger during a drag aborts the drag where the first finger is, then pinches", () => {
  const g = new TouchGesture();
  g.down(1, 100, 100, 0);
  g.move(1, 100, 130);
  assert.deepEqual(g.down(2, 200, 130, 100), [
    { type: "abort", at: { x: 100, y: 130 } },
    { type: "pinchStart", from: { mid: { x: 150, y: 130 }, dist: 100 } },
  ]);
  assert.deepEqual(types(g.move(1, 90, 130)), ["pinch"]);
});

test("a third finger is no part of the pinch", () => {
  const g = new TouchGesture();
  g.down(1, 0, 0, 0);
  g.down(2, 100, 0, 0);
  assert.deepEqual(g.down(3, 50, 50, 0), []);
  assert.deepEqual(g.move(3, 60, 60), []);
  // Nor does lifting it end the pinch.
  assert.deepEqual(g.up(3, 60, 60, 10), []);
  assert.deepEqual(g.move(2, 200, 0).map(({ type, to }) => [type, to.dist]), [["pinch", 200]]);
  assert.deepEqual(g.up(1, 0, 0, 20), [{ type: "pinchEnd" }]);
});

test("two fingers that move together are one pinch, as far apart as before", () => {
  const g = new TouchGesture();
  g.down(1, 100, 0, 0);
  g.down(2, 200, 0, 0);
  assert.deepEqual(g.moveAll([{ id: 1, x: 75, y: 0 }, { id: 2, x: 175, y: 0 }]), [
    { type: "pinch", from: { mid: { x: 150, y: 0 }, dist: 100 }, to: { mid: { x: 125, y: 0 }, dist: 100 } },
  ]);
  assert.deepEqual(g.moveAll([{ id: 1, x: 75, y: 0 }]), []);
});

test("a cancel ends a drag as an abort, a pinch as its end, and forgets the fingers", () => {
  const g = new TouchGesture();
  g.down(1, 0, 0, 0);
  g.move(1, 0, 40);
  assert.deepEqual(g.cancel(), [{ type: "abort", at: { x: 0, y: 40 } }]);
  assert.equal(g.busy, false);
  g.down(1, 0, 0, 0);
  g.down(2, 50, 0, 0);
  assert.deepEqual(types(g.cancel()), ["pinchEnd"]);
  g.down(1, 0, 0, 0);
  assert.deepEqual(g.cancel(), []);
  assert.deepEqual(g.up(1, 0, 0, 10), []);
});

test("an end or move of a finger it doesn't know is nothing", () => {
  const g = new TouchGesture();
  assert.deepEqual(g.move(9, 1, 1), []);
  assert.deepEqual(g.up(9, 1, 1, 0), []);
  g.down(1, 0, 0, 0);
  assert.deepEqual(g.down(1, 5, 5, 0), []);
});

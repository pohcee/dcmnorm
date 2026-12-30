"use strict";
// Series that hold two values in all (src/core/decode/two-values.js), and what the decode worker says of a frame for it.
const test = require("node:test");
const assert = require("node:assert/strict");

let TwoValues, withStoredRange;
test.before(async () => {
  ({ TwoValues } = await import("../src/core/decode/two-values.js"));
  ({ withStoredRange } = await import("../src/core/decode/frame-texture.js"));
});

const frame = (values, sampleFormat = "uint16") => withStoredRange({ sampleFormat, dataBytes: new Uint8Array((sampleFormat === "int16" ? Int16Array : Uint16Array).from(values).buffer) });
const at = (sop, series = "s") => ({ study: "1", series, sop, frameIndex: 0 });
const CT = { slope: 1, intercept: -1024 };

test("a frame says how much of it is its largest value only where it has no more than two", () => {
  assert.equal(frame([3, 9, 9, 3, 9]).storedAtMax, 3);
  assert.equal(frame([5, 5, 5]).storedAtMax, 3);
  assert.equal(frame([3, 9, 4]).storedAtMax, undefined);
  assert.equal(frame([-7, 0, -7], "int16").storedAtMax, 1);
  assert.equal(withStoredRange({ sampleFormat: "rgba8", dataBytes: new Uint8Array(4) }).storedAtMax, undefined);
});

test("a mask: its two values, and which images hold how much of the rarer one", () => {
  const all = new TwoValues();
  assert.equal(all.note(at("a"), frame([1024, 1024, 1024, 1024]), CT), false);
  assert.equal(all.of("1", "s"), null, "one value may be anything");
  assert.equal(all.note(at("b"), frame([1024, 1031, 1024, 1031]), CT), true);
  assert.equal(all.note(at("c"), frame([1024, 1024, 1031, 1024]), CT), true);
  assert.deepEqual(all.of("1", "s"), { low: 0, high: 7, seen: 3, marked: [{ sop: "b", frameIndex: 0, pixels: 2 }, { sop: "c", frameIndex: 0, pixels: 1 }] });
  all.note(at("c"), frame([1024, 1024, 1031, 1024]), CT);
  assert.equal(all.of("1", "s").seen, 3, "the same frame again");
});

test("the rarer value may be the lower one, and a slope may turn them", () => {
  for (const [scale, low, high] of [[{ slope: 1, intercept: 0 }, 1, 2], [{ slope: -1, intercept: 0 }, -2, -1]]) {
    const all = new TwoValues();
    all.note(at("a"), frame([2, 2, 2, 1]), scale);
    all.note(at("b"), frame([2, 2, 2, 2]), scale);
    assert.deepEqual(all.of("1", "s"), { low, high, seen: 2, marked: [{ sop: "a", frameIndex: 0, pixels: 1 }] });
  }
});

test("a scan is out of it for good, and a third value ends it", () => {
  const all = new TwoValues();
  assert.equal(all.note(at("a"), frame([1, 2, 3]), CT), false);
  assert.equal(all.note(at("b"), frame([1, 2, 1]), CT), false);
  assert.equal(all.of("1", "s"), null);
  all.note(at("a", "t"), frame([1, 2]), CT);
  assert.equal(all.note(at("b", "t"), frame([3, 3]), CT), true, "told of, as the window is another one now");
  assert.equal(all.of("1", "t"), null);
  assert.equal(all.of("1", "never seen"), null);
});

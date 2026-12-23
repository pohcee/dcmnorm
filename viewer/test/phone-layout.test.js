// When the viewer is laid out for a phone (src/viewer/layout-state.js PhoneLayout.isPhone, docs/viewer.md "On a phone").
const test = require("node:test");
const assert = require("node:assert/strict");

globalThis.DV = globalThis.DV || {};
const { PhoneLayout } = require("../src/viewer/layout-state.js");

const phone = (width, height, coarse = true) => PhoneLayout.isPhone({ width, height, coarse });

test("a finger on a phone's screen, upright or on its side", () => {
  assert.equal(phone(393, 659), true);
  assert.equal(phone(360, 740), true);
  assert.equal(phone(734, 343), true);
  assert.equal(phone(932, 430), true);
});

test("a mouse never, however small the viewer", () => {
  assert.equal(phone(393, 659, false), false);
  assert.equal(phone(320, 240, false), false);
});

test("a tablet, or a low strip of a wide screen, is no phone", () => {
  assert.equal(phone(820, 1180), false);
  assert.equal(phone(1180, 820), false);
  assert.equal(phone(1280, 480), false);
  assert.equal(phone(1280, 400), false);
});

test("a viewer that has no size yet is no phone", () => {
  assert.equal(phone(0, 0), false);
  assert.equal(phone(393, 0), false);
});

"use strict";
// Run: cd viewer && node --test test/stack-limits.test.js   the viewer decides from metadata whether a frame stack is too
// large, and the source decides it again: by the same limits, else the viewer asks for what is refused, or never asks for
// what it could have.
const test = require("node:test");
const assert = require("node:assert/strict");
const store = require("../src/viewer/study-store.js");

test("the viewer and viewer-core have the same frame stack limits", async () => {
  const { default: rules } = await import("../src/core/viewer-core/texture-rules.js");
  assert.equal(store.FRAME_STACK_DEFAULT_BYTES, rules.DEFAULT_MAX_FRAME_STACK_BYTES);
  assert.equal(store.FRAME_STACK_CEILING_BYTES, rules.MAX_FRAME_STACK_BYTES_CEILING);
  assert.equal(rules.resolveMaxStackBytes({}), store.FRAME_STACK_DEFAULT_BYTES);
  assert.equal(rules.resolveMaxStackBytes({ maxStackBytes: 2 * store.FRAME_STACK_CEILING_BYTES }), store.FRAME_STACK_CEILING_BYTES);
});

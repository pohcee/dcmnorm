// The context menu lists "Save as DICOM" only when the session's sink can store a Secondary Capture.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");

const Menu = require("../src/viewer/viewport-context-menu.js");

const flat = (items) => items.flatMap((i) => (i.items ? flat(i.items) : [i]));
const state = (extra) => ({ imageActive: true, controls: { saveImage: { shown: true, disabled: false }, saveImageDicom: { shown: true, disabled: false } }, ...extra });
const ids = (s) => flat(Menu.buildItems(s)).map((i) => i.id);

test("Save as DICOM is absent without a sink or without sc, present with sc", () => {
  assert.ok(ids(state({ canSaveDicom: false })).includes("save-image"));
  assert.ok(!ids(state({ canSaveDicom: false })).includes("save-image-dicom"), "no sc in the sink");
  assert.ok(!ids(state({})).includes("save-image-dicom"), "no sink at all");
  const item = flat(Menu.buildItems(state({ canSaveDicom: true }))).find((i) => i.id === "save-image-dicom");
  assert.ok(item);
  assert.equal(item.disabled, false);
  assert.deepEqual(item.action, { click: "#btn-save-image-dicom" });
});

test("readState reads the sink's sc from DVStudySave", () => {
  const cases = [[undefined, false], [{ isActive: () => false, can: () => true }, false], [{ isActive: () => true, can: (c) => c === "sc" }, true], [{ isActive: () => true, can: () => false }, false]];
  for (const [save, want] of cases) {
    globalThis.DVStudySave = save;
    if (!save) delete globalThis.DVStudySave;
    const doc = { querySelector: () => null };
    const controller = { $root: null, selectedSeries: null };
    let got;
    try {
      got = Menu.readState({ grid: { surfaces: new Map() }, controller, ownerDoc: doc }).canSaveDicom;
    } finally {
      delete globalThis.DVStudySave;
    }
    assert.equal(got, want);
  }
});

"use strict";
// "Save registration to study" writes a DICOM REG object through a store that can write one: a host's registrationStore
// plugin (DcmnormViewer.can("registrationStore")) or an api a host passes to PaneRegistration. The page's own memory
// store has nowhere to write it (its store() is a 404), so without one the menu does not offer the action.
const test = require("node:test");
const assert = require("node:assert/strict");
const { PaneRegistration, frCreateMemoryRegistrationStore } = require("../src/viewer/registration-controller.js");

function menuIds(registration) {
  const pane = { key: "moving" };
  Object.assign(registration, {
    _panes: () => [pane],
    _pane: () => pane,
    _volumetric: () => true,
    _pairFor: () => ({ moving: pane, pairKey: "moving|fixed" }),
    _readingPane: () => ({ key: "fixed" }),
  });
  return registration.menuState({}).items.filter((i) => i.id).map((i) => i.id);
}

function link() {
  return { enabled: true, registry: { getEdge: () => ({ edge: { source: "manual" } }), useScannerCoordinates: false }, grid: null };
}

function withViewer(plugins, fn) {
  const before = global.window;
  global.window = { DcmnormViewer: { can: (name) => !!plugins[name], plugins: () => ({ ...plugins }) } };
  try {
    return fn();
  } finally {
    if (before === undefined) delete global.window;
    else global.window = before;
  }
}

test("Save registration to study is not offered with the page's memory store", () => {
  withViewer({}, () => {
    const ids = menuIds(new PaneRegistration(link()));
    assert.ok(ids.includes("reset"));
    assert.ok(!ids.includes("save"));
  });
  assert.ok(!menuIds(new PaneRegistration(link())).includes("save"), "nor without DcmnormViewer at all");
});

test("a host's registrationStore plugin offers it, and is the store used", () => {
  const store = frCreateMemoryRegistrationStore();
  withViewer({ registrationStore: store }, () => {
    const registration = new PaneRegistration(link());
    assert.equal(registration.api, store);
    assert.ok(menuIds(registration).includes("save"));
  });
});

test("an api passed to PaneRegistration offers it", () => {
  const api = frCreateMemoryRegistrationStore();
  assert.ok(menuIds(new PaneRegistration(link(), { api })).includes("save"));
});

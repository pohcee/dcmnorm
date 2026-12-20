"use strict";
// "Save registration to study" writes a DICOM REG object through a store that can write one: a host's registrationStore
// plugin (DcmnormViewer.can("registrationStore")) or an api a host passes to PaneRegistration. The page's own memory
// store has nowhere to write it (its store() is a 404), so without one the menu does not offer the action.
const test = require("node:test");
const assert = require("node:assert/strict");
const { PaneRegistration, frCreateMemoryRegistrationStore } = require("../src/viewer/registration-controller.js");

function menuIds(registration) {
  const pane = { key: "moving", controller: {}, descriptor: { studyInstanceUID: "1" } };
  Object.assign(registration, {
    _panes: () => [pane],
    _pane: () => pane,
    _volumetric: () => true,
    _pairFor: () => ({ fixed: { key: "fixed", controller: pane.controller, descriptor: pane.descriptor }, moving: pane, pairKey: "moving|fixed" }),
    _readingPane: () => ({ key: "fixed" }),
  });
  return registration.menuState({}).items.filter((i) => i.id).map((i) => i.id);
}

function link() {
  return { enabled: true, registry: { getEdge: () => ({ edge: { source: "manual" } }), useScannerCoordinates: false }, grid: null };
}

function withViewer(plugins, fn) {
  const before = global.window;
  const viewerBefore = globalThis.DV.DcmnormViewer;
  global.window = {};
  globalThis.DV.DcmnormViewer = { can: (name) => !!plugins[name], plugins: () => ({ ...plugins }) };
  try {
    return fn();
  } finally {
    globalThis.DV.DcmnormViewer = viewerBefore;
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

// ---- through the session's sink (DcmnormViewer.sink() with "reg"): the page's memory store writes the REG ----------

const FR = require("../src/viewer/frame-registry.js");
globalThis.DVPrivateTags = require("../src/viewer/private-tags.js");
(globalThis.DV = globalThis.DV || {}).supersededSopUids = require("../src/viewer/study-store.js").supersededSopUids;

const CT = "1.2.840.10008.5.1.4.1.1.2";
const STUDY = "2.25.3001";
const FIXED_FOR = "2.25.111";
const MOVING_FOR = "2.25.222";
const PAIR = FR.frPairKey(MOVING_FOR, FIXED_FOR);

// The globals the controller uses in the page (frame-registry.js, the series helpers), for the duration of `fn`.
// `who.user` is the save controller's current user (change it to switch names).
async function withPage({ sink, user = "ana", storeRegistration, state, who = { user } } = {}, fn) {
  const saved = {};
  const shared = {
    ...FR,
    getSeriesImageInstances: (series) => series.instances,
    plgText: (v) => (Array.isArray(v) ? String(v[0]) : v == null ? "" : String(v)),
    DcmnormViewer: { can: () => false, plugins: () => ({}), sink: () => sink },
  };
  const sharedBefore = { ...globalThis.DV };
  Object.assign(globalThis.DV, shared);
  const globals = {
    DVStudySave: { storeRegistration, user: () => who.user, state: state || (() => ({ status: "", statusSeq: 0 })) },
    window: {},
  };
  for (const [k, v] of Object.entries(globals)) {
    saved[k] = Object.prototype.hasOwnProperty.call(globalThis, k) ? globalThis[k] : undefined;
    globalThis[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const k of Object.keys(shared)) delete globalThis.DV[k];
    Object.assign(globalThis.DV, sharedBefore);
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete globalThis[k];
      else globalThis[k] = v;
    }
  }
}

const sinkOf = (kind, caps = ["reg"]) => ({ kind, capabilities: new Set(caps), store: async () => ({ stored: [], failed: [] }) });

function paneOf(key, series, sop) {
  return {
    key,
    descriptor: { studyInstanceUID: STUDY, seriesInstanceUID: series },
    basis: { mode: "mpr", origin: [0, 0, 0], normal: [0, 0, 1], rowDir: [1, 0, 0], colDir: [0, 1, 0] },
    controller: {
      selectedSeries: { instances: [{ seriesInstanceUID: series, sopInstanceUID: sop }] },
      findInstanceMetadataBySop: () => ({ SOPClassUID: CT }),
    },
  };
}

// A PaneRegistration over two panes of one study in two frames (moving and fixed: the reading pane).
function rig(metadata = { series: [] }) {
  const registry = new FR.FrameRegistry();
  const entry = { metadata };
  const link = { enabled: true, registry, grid: { studyStore: { getEntry: () => entry }, controllers: [] }, refreshOverlays() {} };
  const registration = new PaneRegistration(link);
  const moving = paneOf(MOVING_FOR, "2.25.6001", "2.25.6001001");
  const fixed = paneOf(FIXED_FOR, "2.25.5001", "2.25.5001001");
  const status = [];
  Object.assign(registration, {
    _panes: () => [moving, fixed],
    _pane: (c) => [moving, fixed].find((p) => p.controller === c) || null,
    _volumetric: () => true,
    _pairFor: (c) => (c === moving.controller ? { moving, fixed, pairKey: PAIR } : null),
    _readingPane: () => fixed,
    _bestPaneOfFrame: (panes, key) => [moving, fixed].find((p) => p.key === key) || null,
    _renderAll() {},
    setStatus: (text) => status.push(text),
  });
  registration.frames.set(MOVING_FOR, { studyUid: STUDY, seriesUid: "2.25.6001", forUid: MOVING_FOR });
  registration.frames.set(FIXED_FOR, { studyUid: STUDY, seriesUid: "2.25.5001", forUid: FIXED_FOR });
  const save = () => registration.menuState(moving.controller).items.find((i) => i.id === "save");
  return { registration, registry, entry, moving, fixed, status, save };
}

const matrixText = (dx) => `1\\0\\0\\${dx}\\0\\1\\0\\0\\0\\0\\1\\0\\0\\0\\0\\1`;
// A REG instance as the study's flat metadata has it, with the viewer's marker.
function regInstance(sop, { user = "ana", dx = 5, supersedes = [], savedAt = "2026-12-12T10:00:00.000Z" } = {}) {
  return {
    SOPClassUID: FR.FR_REG_SOP_CLASS,
    SOPInstanceUID: sop,
    SeriesInstanceUID: "2.25.9908",
    FrameOfReferenceUID: FIXED_FOR,
    RegistrationSequence: [
      { FrameOfReferenceUID: FIXED_FOR, MatrixRegistrationSequence: [{ MatrixSequence: [{ FrameOfReferenceTransformationMatrix: matrixText(0), FrameOfReferenceTransformationMatrixType: "RIGID" }] }] },
      { FrameOfReferenceUID: MOVING_FOR, MatrixRegistrationSequence: [{ MatrixSequence: [{ FrameOfReferenceTransformationMatrix: matrixText(dx), FrameOfReferenceTransformationMatrixType: "RIGID" }] }] },
    ],
    "00990020": { vr: "LO", Value: "DCMNORM VIEWER" },
    "00992011": { vr: "UT", Value: JSON.stringify({ v: 1, user, set: `reg:${MOVING_FOR}|${FIXED_FOR}`, supersedes, savedAt }) },
  };
}
const studyWith = (...regs) => ({ series: [{ SeriesInstanceUID: "2.25.9908", instances: regs }] });

test("the page store saves through a sink with reg: offered, and storeReg receives the record looked up by id", async () => {
  const calls = [];
  await withPage({ sink: sinkOf("directory"), storeRegistration: async (record, instances) => { calls.push({ record, instances }); return true; } }, async () => {
    const { registration, registry, moving, status, save } = rig();
    assert.equal(registration.canStoreToStudy, true);
    registry.setEdge({ moving: MOVING_FOR, fixed: FIXED_FOR, matrix: FR.frTranslation([3, 0, 0]), source: "manual" });
    assert.equal(save().disabled, false);
    const res = await registration.saveToStudy(moving.controller);
    assert.equal(res.status, 200);
    assert.equal(calls.length, 1);
    const stored = registration.records.get(PAIR);
    assert.equal(calls[0].record, stored, "the store's own record of that id");
    assert.equal(calls[0].record.moving.forUid, MOVING_FOR);
    assert.deepEqual(calls[0].instances.fixedInstances, [{ sopClassUid: CT, sopInstanceUid: "2.25.5001001" }]);
    assert.deepEqual(calls[0].instances.movingInstances, [{ sopClassUid: CT, sopInstanceUid: "2.25.6001001" }]);
    assert.match(status[status.length - 1], /saved to the study's folder/);
  });
});

test("no sink, or a sink without reg: not offered; the memory store's answers", async () => {
  await withPage({ sink: null }, async () => {
    assert.equal(rig().registration.canStoreToStudy, false);
    assert.ok(!menuIds(new PaneRegistration(link())).includes("save"));
  });
  await withPage({ sink: sinkOf("directory", ["gsps", "sc"]) }, async () => {
    assert.ok(!menuIds(new PaneRegistration(link())).includes("save"));
  });
  // The memory store: 404 without storeReg; 422 for an unknown id or a side without a frame of reference; 500 on failure.
  const record = (forUid) => ({ fixed: { studyUid: STUDY, seriesUid: "2.25.5001", forUid: FIXED_FOR }, moving: { studyUid: STUDY, seriesUid: "2.25.6001", forUid }, matrix: FR.frIdentity() });
  assert.equal((await frCreateMemoryRegistrationStore().store("local-reg-1", {})).status, 404);
  let answer = true;
  const store = frCreateMemoryRegistrationStore({ storeReg: async () => { if (answer instanceof Error) throw answer; return answer; } });
  const saved = (await store.save(record(MOVING_FOR))).body;
  const noFor = (await store.save(record("series:2.25.6002"))).body;
  assert.equal((await store.store("nope", {})).status, 422);
  assert.equal((await store.store(noFor.id, {})).status, 422);
  assert.deepEqual(await store.store(saved.id, {}), { status: 200, body: saved });
  answer = false;
  assert.equal((await store.store(saved.id, {})).status, 500);
  answer = new Error("disk full");
  assert.equal((await store.store(saved.id, {})).status, 500);
});

test("a superseded REG is not an edge", async () => {
  await withPage({ sink: sinkOf("directory"), user: "bob" }, async () => {
    // The newer one first: read in order, the superseded one would otherwise replace it.
    const { registration, registry } = rig(studyWith(regInstance("2.25.72", { dx: 9, supersedes: ["2.25.71"], savedAt: "2026-12-12T11:00:00.000Z" }), regInstance("2.25.71", { dx: 5 })));
    registration._readDicomRegistrations(registration._panes());
    const found = registry.getEdge(MOVING_FOR, FIXED_FOR);
    assert.equal(found.edge.source, "dicom-reg");
    assert.equal(found.edge.meta.sopInstanceUid, "2.25.72");
    assert.equal(found.matrix[3], 9);
  });
});

test("several REGs of one pair in force: the newest of each person is the edge, whatever order they are listed in", async () => {
  const { latestOwn } = await import("../src/core/objects/common.js");
  const before = globalThis.DVObjects;
  globalThis.DVObjects = { latestOwn };
  try {
    for (const user of ["ana", "bob"]) {
      await withPage({ sink: sinkOf("directory"), user }, async () => {
        const two = [regInstance("2.25.72", { dx: 9, savedAt: "2026-12-12T11:00:00.000Z" }), regInstance("2.25.71", { dx: 5 })];
        for (const list of [two, two.slice().reverse()]) {
          const { registration, registry } = rig(studyWith(...list));
          registration._readDicomRegistrations(registration._panes());
          assert.equal(registry.getEdge(MOVING_FOR, FIXED_FOR).edge.meta.sopInstanceUid, "2.25.72");
        }
      });
    }
  } finally {
    globalThis.DVObjects = before;
  }
});

test("own REG then edit: Save is off while it is shown, on after an edit, and a re-read does not replace the edit", async () => {
  const calls = [];
  let rigged;
  const storeRegistration = async (record) => {
    calls.push(record);
    // The save controller stores the new REG (superseding the first) and the study's metadata is reloaded.
    rigged.entry.metadata = studyWith(regInstance("2.25.71", { dx: 5 }), regInstance("2.25.72", { dx: record.matrix[3], supersedes: ["2.25.71"], savedAt: "2026-12-12T11:00:00.000Z" }));
    return true;
  };
  await withPage({ sink: sinkOf("directory"), storeRegistration }, async () => {
    rigged = rig(studyWith(regInstance("2.25.71", { dx: 5 })));
    const { registration, registry, moving, entry, save } = rigged;
    registration._readDicomRegistrations(registration._panes());
    let found = registry.getEdge(MOVING_FOR, FIXED_FOR);
    assert.equal(found.edge.source, "dicom-reg");
    assert.equal(registration._isOwn(found.edge), true);
    assert.equal(save().disabled, true, "the saved REG shown unchanged");
    assert.equal(save().label, "Registration saved to study");
    assert.match(registration.hudFor(moving.controller, registration._panes()).text, /saved REG/);
    // Adjust + Enter on the pair.
    registration.startAdjust(moving.controller);
    registration._adjustMatrix((m) => FR.frMultiply(FR.frTranslation([2, 0, 0]), m)); // the arrow keys move it 2 mm
    await registration.commitAdjust();
    found = registry.getEdge(MOVING_FOR, FIXED_FOR);
    assert.equal(found.edge.source, "manual");
    assert.equal(save().disabled, false, "an edit enables Save again");
    // The study's metadata reloaded (another object saved) with the first REG: the edit stays.
    entry.metadata = studyWith(regInstance("2.25.71", { dx: 5 }));
    registration._readDicomRegistrations(registration._panes());
    assert.equal(registry.getEdge(MOVING_FOR, FIXED_FOR).edge.source, "manual");
    // Save: the new REG is read back as the pair's own saved REG.
    const res = await registration.saveToStudy(moving.controller);
    assert.equal(res.status, 200);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].matrix[3], 7);
    found = registry.getEdge(MOVING_FOR, FIXED_FOR);
    assert.equal(found.edge.source, "dicom-reg");
    assert.equal(found.edge.meta.sopInstanceUid, "2.25.72");
    assert.equal(save().disabled, true);
  });
});

test("another user's REG is not own, and still ranks as dicom-reg over an edit", async () => {
  await withPage({ sink: sinkOf("directory") }, async () => {
    const { registration, registry, entry, save } = rig({ series: [] });
    registry.setEdge({ moving: MOVING_FOR, fixed: FIXED_FOR, matrix: FR.frTranslation([1, 0, 0]), source: "manual" });
    entry.metadata = studyWith(regInstance("2.25.81", { user: "bob", dx: 4 }));
    registration._readDicomRegistrations(registration._panes());
    const found = registry.getEdge(MOVING_FOR, FIXED_FOR);
    assert.equal(found.edge.source, "dicom-reg");
    assert.equal(registration._isOwn(found.edge), false);
    assert.equal(save().label, "Save registration to study");
    assert.equal(save().disabled, true);
  });
});

test("status copy by sink kind", async () => {
  for (const [kind, re] of [["directory", /saved to the study's folder/], ["download", /downloaded/]]) {
    await withPage({ sink: sinkOf(kind), storeRegistration: async () => true }, async () => {
      const { registration, registry, moving, status } = rig();
      registry.setEdge({ moving: MOVING_FOR, fixed: FIXED_FOR, matrix: FR.frTranslation([3, 0, 0]), source: "manual" });
      await registration.saveToStudy(moving.controller);
      assert.match(status[status.length - 1], re);
    });
  }
  // One that the sink queued isn't at the server yet.
  await withPage({ sink: sinkOf("host"), storeRegistration: async () => true, state: () => ({ status: "", statusSeq: 0, queued: 1 }) }, async () => {
    const { registration, registry, moving, status } = rig();
    registry.setEdge({ moving: MOVING_FOR, fixed: FIXED_FOR, matrix: FR.frTranslation([3, 0, 0]), source: "manual" });
    await registration.saveToStudy(moving.controller);
    assert.match(status[status.length - 1], /^Saving the registration/);
  });
  // A failed store through the sink keeps the save controller's own message, set during this store (it names the failure).
  const page = { status: "Saved 1 object", statusSeq: 4 };
  const failing = async () => {
    page.status = "1 failed (disk full)";
    page.statusSeq += 1;
    return false;
  };
  await withPage({ sink: sinkOf("directory"), storeRegistration: failing, state: () => ({ ...page }) }, async () => {
    const { registration, registry, moving, status } = rig();
    registry.setEdge({ moving: MOVING_FOR, fixed: FIXED_FOR, matrix: FR.frTranslation([3, 0, 0]), source: "manual" });
    const res = await registration.saveToStudy(moving.controller);
    assert.equal(res.status, 500);
    assert.ok(!status.some((t) => /could not be saved to the study/.test(t)));
  });
  // Not stored and the save controller said nothing this time: an earlier "Saved 1 object" must not read as this save's.
  await withPage({ sink: sinkOf("directory"), storeRegistration: async () => false, state: () => ({ status: "Saved 1 object", statusSeq: 7 }) }, async () => {
    const { registration, registry, moving, status } = rig();
    registry.setEdge({ moving: MOVING_FOR, fixed: FIXED_FOR, matrix: FR.frTranslation([3, 0, 0]), source: "manual" });
    await registration.saveToStudy(moving.controller);
    assert.match(status[status.length - 1], /could not be saved to the study/);
  });
});

test("own follows the current name: after a name change the previous user's REG is not shown as saved, Reset is off", async () => {
  const who = { user: "ana" };
  await withPage({ sink: sinkOf("directory"), who }, async () => {
    const { registration, registry, moving, save } = rig(studyWith(regInstance("2.25.71", { user: "ana" })));
    registration._readDicomRegistrations(registration._panes());
    const reset = () => registration.menuState(moving.controller).items.find((i) => i.id === "reset");
    const edge = () => registry.getEdge(MOVING_FOR, FIXED_FOR).edge;
    assert.equal(registration._isOwn(edge()), true);
    assert.equal(save().label, "Registration saved to study");
    assert.equal(reset().disabled, false);
    who.user = "bob"; // Save menu > Change...
    assert.equal(registration._isOwn(edge()), false);
    assert.equal(save().label, "Save registration to study");
    assert.equal(save().disabled, true);
    assert.equal(reset().disabled, true);
    assert.doesNotMatch(registration.hudFor(moving.controller, registration._panes()).text, /saved REG/);
    who.user = "ana";
    assert.equal(registration._isOwn(edge()), true);
  });
});

test("close() removes the study-metadata listener", async () => {
  const before = globalThis.document;
  globalThis.document = new EventTarget();
  try {
    await withPage({ sink: sinkOf("directory") }, async () => {
      const { registration } = rig();
      let refreshed = 0;
      registration.link.refreshOverlays = () => { refreshed += 1; };
      const fire = () => globalThis.document.dispatchEvent(new Event("dv:study-metadata-changed"));
      fire();
      assert.equal(refreshed, 1);
      registration.close();
      fire();
      assert.equal(refreshed, 1);
    });
  } finally {
    if (before === undefined) delete globalThis.document;
    else globalThis.document = before;
  }
});

// ---- a record that another reader changed, or that the host has already ----------------------------------------------

test("another stored registration of the pair: theirs is shown with its version, and the status line says why", async () => {
  const side = (forUid) => ({ studyUid: STUDY, forUid });
  const theirs = { id: "H1", version: 4, moving: side(MOVING_FOR), fixed: side(FIXED_FOR), matrix: FR.frTranslation([9, 0, 0]), source: "manual", type: "translation" };
  for (const [reason, said] of [
    [undefined, /changed by another reader: theirs is shown/],
    ["Another one is stored.", /^Another one is stored\.$/],
  ]) {
    await withPage({}, async () => {
      const refused = { status: 409, body: { registration: theirs }, ...(reason ? { reason } : {}) };
      for (const action of ["store", "save", "remove"]) {
        const { registration, registry, moving, fixed, status } = rig();
        const own = { ...theirs, id: "own", version: 1, matrix: FR.frTranslation([3, 0, 0]) };
        registration.api = { save: async () => refused, store: async () => refused, remove: async () => refused };
        registration._studyStore = registration.api;
        registration._adoptRecord(own, { force: true });
        if (action === "store") await registration.saveToStudy(moving.controller);
        else if (action === "save") await registration._persist(MOVING_FOR, FIXED_FOR);
        else await registration.reset({ moving, fixed, pairKey: PAIR }, fixed);
        assert.equal(registration.records.get(PAIR).version, 4, action);
        assert.equal(FR.frTranslationOf(registry.getEdge(MOVING_FOR, FIXED_FOR).matrix)[0], 9, action);
        assert.match(status.at(-1), said, action);
      }
    });
  }
});

// ---- other series in the panes meanwhile ----------------------------------------------------------------------------

const manual = { moving: MOVING_FOR, fixed: FIXED_FOR, matrix: FR.frTranslation([3, 0, 0]), source: "manual", type: "translation" };

test("a registration is stored with the images its panes had when it was asked for, not those that came since", async () => {
  await withPage({}, async () => {
    const { registration, registry, moving } = rig();
    registry.setEdge(manual, { force: true });
    const stored = [];
    registration.api = {
      save: async () => {
        moving.controller.selectedSeries = { instances: [{ seriesInstanceUID: "2.25.7001", sopInstanceUID: "2.25.7001001" }] };
        const side = (forUid) => ({ studyUid: STUDY, forUid });
        return { status: 200, body: { ...manual, id: "R1", version: 1, moving: side(MOVING_FOR), fixed: side(FIXED_FOR) } };
      },
      store: async (id, body) => {
        stored.push(body);
        return { status: 500 };
      },
    };
    registration._studyStore = registration.api;
    await registration.saveToStudy(moving.controller);
    assert.deepEqual(stored[0].movingInstances.map((i) => i.sopInstanceUid), ["2.25.6001001"]);
  });
});

test("an adjustment ends when its pane shows a series of another frame, and moves nothing by it", async () => {
  await withPage({}, async () => {
    const { registration, registry, moving } = rig();
    registration.link.enabled = false; // only the end of the adjustment is looked at
    registry.setEdge(manual, { force: true });
    registration.startAdjust(moving.controller);
    const at = () => FR.frTranslationOf(registry.getEdge(MOVING_FOR, FIXED_FOR).matrix);
    const before = at();
    moving.key = "2.25.333";
    moving.basis = { ...moving.basis, origin: [0, 0, 40] };
    registration.interceptInteraction(moving.controller, "scroll");
    assert.deepEqual(at(), before);
    registration.update();
    assert.equal(registration.adjusting, null);
  });
});

test("the pane's menu registers the pair it was opened for, or nothing", async () => {
  const { perform } = require("../src/viewer/viewport-context-menu.js");
  await withPage({}, async () => {
    const { registration, moving, fixed } = rig();
    const said = [];
    globalThis.DV.setStatusText = (text) => said.push(text);
    const content = { series: "S", image: "1" };
    moving.controller.shownContent = () => content;
    let other = "1";
    fixed.controller.shownContent = () => ({ series: "F", image: other });
    const done = [];
    registration.perform = (id) => done.push(id);
    const grid = { activeController: moving.controller, paneLink: { registration } };
    const held = { content, presets: [], tileSop: null, pair: registration.shownPair(moving.controller) };
    const target = { grid, controller: moving.controller, held };
    perform({ registration: "capture" }, target);
    assert.deepEqual(done, ["capture"]);
    other = "2"; // the other pane of the pair was scrolled
    perform({ registration: "capture" }, target);
    assert.deepEqual(done, ["capture"]);
    assert.match(said.at(-1), /panes of this registration changed/);
  });
});

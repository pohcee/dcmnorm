"use strict";
// A study whose series come in batches, in any order (a source that is still reading their headers): the real
// HangingController over the real StudyStore. A pane whose protocol names its series shows that series and nothing else, from
// the moment the viewer is mounted; a pane whose series isn't there yet waits for it, and falls back only once the study's
// series are all known.
const test = require("node:test");
const assert = require("node:assert/strict");
(globalThis.DV = globalThis.DV || {}).$ = () => ({ length: 0, trigger() {} });
require("../src/viewer/study-views.js");
const { StudyStore } = require("../src/viewer/study-store.js");
require("../src/viewer/hanging-protocol.js");
const { HangingController } = require("../src/viewer/hanging-controller.js");
const { ViewportGrid } = require("../src/viewer/viewport-grid.js");

let VC;
test.before(async () => {
  VC = await import("../src/core/viewer-core/index.js");
});

const CUR = "1.2.60";
const PRI = "1.2.50";
const MG = "1.2.840.10008.5.1.4.1.1.1.2";
const TOMO = "1.2.840.10008.5.1.4.1.1.13.1.3";
const SR = "1.2.840.10008.5.1.4.1.1.88.11";

// A screening study with tomosynthesis: 2D, synthesized 2D and tomo of each side and view, and a report. -> series
// [{ n, uid, description, laterality, view, modality, sopClass }]
function screening(study) {
  const out = [];
  let n = 0;
  for (const [kind, sopClass] of [["2D", MG], ["C-VIEW", MG], ["TOMO", TOMO]]) {
    for (const laterality of ["R", "L"]) {
      for (const view of ["CC", "MLO"]) {
        n += 1;
        out.push({ n, uid: `${study}.${n}`, description: `${kind} ${laterality} ${view}`, laterality, view, modality: "MG", sopClass, frames: kind === "TOMO" ? 4 : 1 });
      }
    }
  }
  out.push({ n: 20, uid: `${study}.20`, description: "REPORT", modality: "SR", sopClass: SR });
  return out;
}

const rowsOf = (study, date, list, description = "MG SCREENING TOMO") =>
  list.map((s) => {
    const row = {
      StudyInstanceUID: study, StudyDate: date, StudyTime: "090000", StudyDescription: description, PatientID: "SYN-A",
      PatientBirthDate: "19700101", SeriesInstanceUID: s.uid, SeriesNumber: s.n, SeriesDescription: s.description, Modality: s.modality,
      SOPInstanceUID: `${s.uid}.1`, SOPClassUID: s.sopClass, InstanceNumber: 1,
    };
    if (s.sopClass !== SR) Object.assign(row, { Rows: 8, Columns: 8, ImageLaterality: s.laterality, ViewPosition: s.view, BodyPartExamined: "BREAST" });
    if (s.frames > 1) row.NumberOfFrames = s.frames;
    return row;
  });

const summaryOf = (study, date) => ({ studyInstanceUID: study, studyDate: date, studyTime: "090000", studyDescription: "MG SCREENING TOMO", modalities: ["MG"], bodyParts: ["BREAST"] });

const tomoPane = (study, laterality) => ({ study, modality: "MG", laterality, viewPosition: "MLO", descriptions: ["TOMO"] });
const TOMO_MLO = {
  id: "personal:tomo-mlo", name: "Tomo MLO compare", scope: "personal", enabled: true, auto: true, match: { modalities: ["MG"] },
  layout: "2x2", link: false,
  panes: [tomoPane("prior", "R"), tomoPane("prior", "L"), tomoPane("current", "R"), tomoPane("current", "L")],
};
// What each pane of TOMO_MLO is for.
const WANTED = [`${PRI}.10`, `${PRI}.12`, `${CUR}.10`, `${CUR}.12`];

// A random order that is the same for the same seed.
function shuffled(list, seed) {
  const out = list.slice();
  let x = seed * 2654435761 % 4294967296 || 1;
  const next = () => ((x = (x * 1664525 + 1013904223) % 4294967296) / 4294967296);
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(next() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

// Batches of `size` series, shuffled, the ones in `last` in the last batch.
function batches(list, seed, { size = 6, last = [] } = {}) {
  const rest = shuffled(list.filter((s) => !last.includes(s.uid)), seed);
  const tail = list.filter((s) => last.includes(s.uid));
  const out = [];
  for (let i = 0; i < rest.length; i += size) out.push(rest.slice(i, i + size));
  if (tail.length) out.push(tail);
  return out;
}

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

// The viewer over two studies whose series come when `give(study, series)` says so. Every pane records each series it was
// given, from the moment it exists (`shown[pane]`: "study|series", or "" for a pane emptied of one).
// Panes 0 and 1 are in the page's own window (`main`), 2 and 3 in a second one (`second`), as on a two-screen station.
// loadMs: how long a series takes to load in a pane.
function viewer({ protocols = [TOMO_MLO], seriesKnown: knownBy = null, loadMs = 0 } = {}) {
  const main = new EventTarget();
  const second = new EventTarget();
  const studies = new Map([[CUR, { date: "20260601", list: screening(CUR) }], [PRI, { date: "20250601", list: screening(PRI) }]]);
  const laid = new Map([[CUR, new Set()], [PRI, new Set()]]);
  const complete = new Map([[CUR, false], [PRI, false]]);
  const metadata = (uid) => {
    const { date, list, description } = studies.get(uid);
    const rows = rowsOf(uid, date, list.filter((s) => laid.get(uid).has(s.uid)), description);
    // Who and what the study is, before any of its series: the host's summary (storage-source.js _named).
    return { StudyInstanceUID: uid, StudyDate: date, PatientID: "SYN-A", PatientBirthDate: "19700101", ...VC.buildStudyMetadata(uid, rows.map((row) => ({ metadata: row }))) };
  };
  const source = {
    wsReady: true,
    capabilities: [],
    can: () => false,
    async wsRequest(action, payload) {
      if (action === "studies.metadata") {
        await tick();
        return { metadata: metadata(payload.studyInstanceUID) };
      }
      return { texture: { compression: "none" }, dataBytes: new Uint8Array(4), mimeType: "image/jpeg" };
    },
  };
  const store = new StudyStore(source);
  const shown = [];
  const pane = (index) => {
    const c = {
      index,
      $root: [{ ownerDocument: index >= 2 ? second : main }],
      studyEntry: null,
      seriesIndex: -1,
      selectedSeries: null,
      userAssigned: false,
      _readerAttempt: 0,
      reservedMessage: null,
      get isReserved() {
        return this.reservedMessage != null;
      },
      mprController: { active: false, isVolumeRendering: () => false },
      isVolumeRenderingAvailable: () => false,
      isMprAvailable: () => false,
      setDisplayRule() {},
      showReserved(message) {
        if (this.studyEntry) shown[index].push("");
        Object.assign(this, { studyEntry: null, seriesIndex: -1, selectedSeries: null, reservedMessage: message });
      },
      clearReserved() {
        this.reservedMessage = null;
      },
      async loadStudySeries(entry, seriesIndex) {
        const series = entry.seriesList[seriesIndex];
        shown[index].push(`${entry.studyInstanceUID}|${series.seriesInstanceUID}`);
        Object.assign(this, { reservedMessage: null, studyEntry: entry, seriesIndex, selectedSeries: series });
        await tick(loadMs);
      },
    };
    shown[index] = [];
    return c;
  };
  const grid = {
    studyStore: store,
    controllers: [],
    layout: null,
    activeController: null,
    paneLink: { enabled: false, resetPaneLinks() {} },
    surfaces: new Map(),
    surfaceControllers: () => grid.controllers,
    setSurfaceCalibration() {}, refreshStudyText() {},
    setLayout(layout) {
      grid.layout = layout;
      grid.controllers = Array.from({ length: ViewportGrid.PANE_COUNT_BY_LAYOUT[layout] }, (_, i) => pane(i));
    },
    async activateSeriesInPane(index, studyUid, seriesIndex, at, options = {}) {
      const c = grid.controllers[index];
      const entry = await store.getOrLoadStudy(studyUid);
      if (c.destroyed || (options.isStale && options.isStale())) return;
      await c.loadStudySeries(entry, seriesIndex);
    },
  };
  const controller = new HangingController({
    grid,
    studyStore: store,
    store: { load: async () => protocols, list: () => protocols, on() {} },
    arriving: (uid) => !complete.get(uid),
    // As viewer-main.js: all are listed, and each one that the source has is in the metadata here.
    seriesKnown: knownBy || ((uid) => {
      const entry = store.getEntry(uid);
      const here = new Set(((entry && entry.metadata && entry.metadata.series) || []).map((series) => series.SeriesInstanceUID));
      return complete.get(uid) && [...laid.get(uid)].every((series) => here.has(series));
    }),
  });
  // StudyArrival's part: a study that changed is read again, and the hanging is told.
  const before = globalThis.document;
  globalThis.document = {
    addEventListener: (...args) => main.addEventListener(...args),
    removeEventListener: (...args) => main.removeEventListener(...args),
    dispatchEvent(event) {
      const { studyInstanceUID, seriesRemap } = event.detail || {};
      // The grid's part (ViewportGrid.reindexStudySeries): a pane keeps its series, whose place may be another one now.
      for (const c of grid.controllers) if (c.studyEntry && c.studyEntry.studyInstanceUID === studyInstanceUID && seriesRemap) c.seriesIndex = seriesRemap[c.seriesIndex] ?? -1;
      controller.remapStudySeries(studyInstanceUID, seriesRemap);
      controller.metadataChanged(studyInstanceUID);
    },
  };
  const reread = async (uid) => {
    const entry = store.getEntry(uid);
    if (!entry) return;
    await entry.loadPromise;
    await store.reloadStudyMetadata(uid);
    if (controller.protocol) controller.seriesArrived(entry);
    else if (controller.unlaid && uid === CUR && entry.seriesList.length) await controller.open({ entry, protocols: controller.store.load() });
  };
  return {
    store, grid, controller, shown, studies, laid, complete, main, second,
    // The reader does something in a window: "pointerdown", "wheel" or "keydown" (of `key`).
    input(doc, type, key = "w") {
      doc.dispatchEvent(Object.assign(new Event(type), { key }));
    },
    // The series come (their headers are here); `done`: they are all of the study.
    async give(uid, series, done = false) {
      for (const s of series) laid.get(uid).add(s.uid);
      if (done) complete.set(uid, true);
      await reread(uid);
      await tick(1);
    },
    async complete_(uid) {
      complete.set(uid, true);
      await reread(uid);
      await tick(1);
    },
    // viewer-main.js's open: the study as it is now, then the related studies.
    async open() {
      const entry = await store.getOrLoadStudy(CUR);
      const { initial } = await controller.open({ entry, protocols: controller.store.load() });
      await initial;
    },
    related() {
      controller.relatedSettled([summaryOf(CUR, "20260601"), summaryOf(PRI, "20250601")]);
    },
    async settle() {
      for (let i = 0; i < 20; i += 1) await tick(1);
    },
    restore() {
      controller.close();
      globalThis.document = before;
    },
  };
}

// Each pane showed only what it is for, and shows it now.
function assertOnlyWanted(v, label) {
  v.shown.forEach((list, i) => {
    assert.deepEqual(list.filter(Boolean).map((s) => s.split("|")[1]), [WANTED[i]], `${label}: pane ${i} showed ${list.join(", ") || "nothing"}`);
  });
}

for (let seed = 1; seed <= 40; seed += 1) {
  test(`series that come in shuffled batches, the named ones last: each pane only ever shows its own (order ${seed})`, async () => {
    const v = viewer();
    try {
      const cur = batches(v.studies.get(CUR).list, seed, { last: [`${CUR}.10`, `${CUR}.12`] });
      const pri = batches(v.studies.get(PRI).list, seed + 100, { last: [`${PRI}.10`, `${PRI}.12`] });
      await v.give(CUR, cur[0]);
      await v.open();
      // The related studies come after a batch that the seed chooses, the prior's batches in between the open study's.
      const relatedAt = seed % cur.length;
      for (let i = 1; i < Math.max(cur.length, pri.length + relatedAt) + 1; i += 1) {
        if (i === relatedAt) v.related();
        if (i < cur.length) await v.give(CUR, cur[i], i === cur.length - 1);
        const k = i - relatedAt - 1;
        if (k >= 0 && k < pri.length) await v.give(PRI, pri[k], k === pri.length - 1);
      }
      if (relatedAt === 0) v.related();
      await v.settle();
      assertOnlyWanted(v, `order ${seed}`);
      assert.deepEqual(v.grid.controllers.map((c) => c.isReserved), [false, false, false, false]);
    } finally {
      v.restore();
    }
  });
}

test("a pane whose series isn't there waits, without another, until the study's series are all known; then it falls back", async () => {
  const v = viewer();
  try {
    const list = v.studies.get(CUR).list.filter((s) => s.uid !== `${CUR}.12`); // no tomo L MLO
    v.studies.get(CUR).list = list;
    await v.give(CUR, list.slice(0, 5));
    await v.open();
    v.related();
    await v.give(CUR, list.slice(5));
    await v.settle();
    const lMlo = v.grid.controllers[3];
    assert.equal(lMlo.studyEntry, null);
    assert.equal(lMlo.isReserved, true);
    assert.equal(lMlo.reservedMessage, "", "dark, nothing said");
    assert.deepEqual(v.shown[3], []);
    await v.complete_(CUR);
    await v.settle();
    // The protocol's fallback: the next diagnostic series nobody shows.
    assert.equal(v.shown[3].length, 1);
    assert.notEqual(v.shown[3][0].split("|")[1], `${CUR}.12`);
    assert.equal(v.controller.mainPlan[3].fallback, true);
    assert.deepEqual(v.shown[2], [`${CUR}|${CUR}.10`]);
  } finally {
    v.restore();
  }
});

// A phone's one pane (docs/viewer.md "On a phone"); the protocol has the prior's panes first.
async function onPhone(run) {
  const was = DV.isPhone;
  let phone = true;
  DV.isPhone = () => phone;
  const v = viewer();
  try {
    await run(v, () => (phone = false));
  } finally {
    v.restore();
    DV.isPhone = was;
  }
}

test("a phone's one pane is the open study's, also under a protocol that has the prior's first", async () => {
  await onPhone(async (v) => {
    await v.give(CUR, v.studies.get(CUR).list, true);
    await v.open();
    v.related();
    await v.give(PRI, v.studies.get(PRI).list, true);
    await v.settle();
    assert.equal(v.grid.layout, "1x1");
    assert.deepEqual(v.shown[0].filter(Boolean), [`${CUR}|${CUR}.10`]);
  });
});

test("a pane hung on a phone gets its series when it comes after the viewer became wider", async () => {
  await onPhone(async (v, widen) => {
    const { list } = v.studies.get(CUR);
    const later = (series) => [`${CUR}.10`, `${CUR}.12`].includes(series.uid);
    await v.give(CUR, list.filter((series) => !later(series)));
    await v.open();
    v.related();
    await v.settle();
    assert.equal(v.grid.controllers[0].isReserved, true);
    widen();
    await v.give(CUR, list.filter(later), true);
    await v.settle();
    assert.equal(v.grid.layout, "1x1");
    assert.deepEqual(v.shown[0].filter(Boolean), [`${CUR}|${CUR}.10`]);
  });
});

for (const [what, act] of [
  ["opening the list of protocols", (controller) => { controller.onManage = () => {}; controller._onMenuItem("manage"); }],
  ["choosing 1x1 in Layout", (controller) => controller.layoutChosen()],
]) {
  test(`a phone's pane that waits for its series gets it after ${what}`, async () => {
    await onPhone(async (v) => {
      const { list } = v.studies.get(CUR);
      const later = (series) => [`${CUR}.10`, `${CUR}.12`].includes(series.uid);
      await v.give(CUR, list.filter((series) => !later(series)));
      await v.open();
      v.related();
      await v.settle();
      assert.equal(v.grid.controllers[0].isReserved, true);
      act(v.controller);
      await v.give(CUR, list.filter(later), true);
      await v.settle();
      assert.equal(v.grid.layout, "1x1");
      assert.deepEqual(v.shown[0].filter(Boolean), [`${CUR}|${CUR}.10`]);
    });
  });
}

test("a protocol chosen on a phone shows all its panes", async () => {
  await onPhone(async (v) => {
    await v.give(CUR, v.studies.get(CUR).list, true);
    await v.open();
    v.related();
    await v.give(PRI, v.studies.get(PRI).list, true);
    await v.settle();
    const { protocol } = v.controller;
    v.controller.pick(protocol);
    await v.settle();
    assert.notEqual(v.grid.layout, "1x1");
  });
});

test("a prior whose named series isn't there: its pane falls back once the prior's series are all known", async () => {
  const v = viewer();
  try {
    v.studies.get(PRI).list = v.studies.get(PRI).list.filter((s) => s.uid !== `${PRI}.10`);
    await v.give(CUR, v.studies.get(CUR).list, true);
    await v.open();
    v.related();
    const later = (series) => series.n === 1 || series.n === 20;
    await v.give(PRI, v.studies.get(PRI).list.filter((series) => !later(series)));
    await v.settle();
    assert.deepEqual(v.shown[0], []);
    assert.equal(v.grid.controllers[0].isReserved, true);
    assert.deepEqual(v.shown[1], [`${PRI}|${PRI}.12`]);
    await v.give(PRI, v.studies.get(PRI).list.filter(later), true);
    await v.settle();
    assert.equal(v.shown[0].length, 1);
    assert.match(v.shown[0][0], new RegExp(`^${PRI.replace(/\./g, "\\.")}\\|`));
  } finally {
    v.restore();
  }
});

test("series that are still to come when the wait is over: a fallback the reader left alone gives way to the named one", async () => {
  const wait = HangingController.WAIT_MS;
  HangingController.WAIT_MS = 300;
  const v = viewer({ seriesKnown: () => false });
  try {
    const list = v.studies.get(CUR).list;
    const named = list.filter((s) => s.uid === `${CUR}.10` || s.uid === `${CUR}.12`);
    await v.give(CUR, list.filter((s) => !named.includes(s)));
    await v.open();
    v.related();
    await v.settle();
    assert.deepEqual(v.shown[2], []);
    await tick(400);
    await v.settle();
    // Waited long enough: fallbacks, which the reader takes over in pane 3 only.
    assert.equal(v.shown[2].length, 1);
    assert.equal(v.shown[3].length, 1);
    v.grid.controllers[3].userAssigned = true;
    await v.give(CUR, named);
    await v.settle();
    assert.deepEqual(v.shown[2].slice(1), [`${CUR}|${CUR}.10`]);
    assert.equal(v.shown[3].length, 1, "the reader's pane stays as it is");
  } finally {
    HangingController.WAIT_MS = wait;
    v.restore();
  }
});

// The study's named series are still to come when the wait is over: panes 2 and 3 (on the second screen) fall back.
async function fallenBack(options = {}) {
  const v = viewer({ seriesKnown: () => false, ...options });
  const list = v.studies.get(CUR).list;
  const named = list.filter((s) => s.uid === `${CUR}.10` || s.uid === `${CUR}.12`);
  await v.give(CUR, list.filter((s) => !named.includes(s)));
  await v.open();
  v.related();
  await v.settle();
  return { v, named };
}

async function withWaits(fallbackMs, body) {
  const wait = HangingController.WAIT_MS;
  const fallback = HangingController.FALLBACK_MS;
  HangingController.WAIT_MS = 300;
  HangingController.FALLBACK_MS = fallbackMs;
  try {
    await body();
  } finally {
    HangingController.WAIT_MS = wait;
    HangingController.FALLBACK_MS = fallback;
  }
}

test("a fallback on the second screen, then a tool of the page's own toolbar: a matching series that comes later doesn't take its place", async () => {
  await withWaits(5000, async () => {
    const { v, named } = await fallenBack();
    try {
      await tick(400);
      await v.settle();
      assert.equal(v.shown[2].length, 1);
      v.grid.activeController = v.grid.controllers[2];
      v.input(v.main, "pointerdown"); // the toolbar is in the page's window, the pane in the other
      await v.give(CUR, named);
      await v.settle();
      assert.equal(v.shown[2].length, 1, "the pane the reader works on stays as it is");
      assert.equal(v.shown[3].length, 1, "and so does every other fallback");
    } finally {
      v.restore();
    }
  });
});

test("a key in any window ends the re-hanging of every fallback, but a modifier alone doesn't", async () => {
  await withWaits(5000, async () => {
    const { v, named } = await fallenBack();
    try {
      await tick(400);
      await v.settle();
      v.input(v.second, "keydown", "Shift");
      v.input(v.main, "keydown", "i");
      await v.give(CUR, named);
      await v.settle();
      assert.equal(v.shown[2].length, 1);
      assert.equal(v.shown[3].length, 1);
    } finally {
      v.restore();
    }
  });
});

test("what the reader does while a fallback loads counts: it isn't re-hung", async () => {
  await withWaits(5000, async () => {
    const { v, named } = await fallenBack({ loadMs: 200 });
    try {
      await tick(330); // the wait is over, the fallbacks are loading
      assert.ok(v.shown[2].length === 1 && v.shown[3].length === 1, "the fallbacks have begun to load");
      v.input(v.second, "wheel");
      await tick(300);
      await v.settle();
      await v.give(CUR, named);
      await tick(300);
      await v.settle();
      assert.equal(v.shown[2].length, 1);
      assert.equal(v.shown[3].length, 1);
    } finally {
      v.restore();
    }
  });
});

test("a fallback that has been on the screen a while stays, even untouched", async () => {
  await withWaits(150, async () => {
    const { v, named } = await fallenBack();
    try {
      await tick(400);
      await v.settle();
      await tick(250);
      await v.give(CUR, named);
      await v.settle();
      assert.equal(v.shown[2].length, 1);
      assert.equal(v.shown[3].length, 1);
    } finally {
      v.restore();
    }
  });
});

test("a fallback left alone gives way to the named series that comes soon after it showed", async () => {
  await withWaits(5000, async () => {
    const { v, named } = await fallenBack();
    try {
      await tick(400);
      await v.settle();
      await v.give(CUR, named);
      await v.settle();
      assert.deepEqual(v.shown[2].slice(1), [`${CUR}|${CUR}.10`]);
      assert.deepEqual(v.shown[3].slice(1), [`${CUR}|${CUR}.12`]);
    } finally {
      v.restore();
    }
  });
});

test("a prior can't be chosen by the open study's first series (a report): its panes wait for one, and get it", async () => {
  // A protocol for any study, and nothing but the series to say what the study is of.
  const v = viewer({ protocols: [{ ...TOMO_MLO, match: {} }] });
  try {
    v.studies.get(CUR).description = "";
    const list = v.studies.get(CUR).list;
    const report = list.filter((s) => s.modality === "SR");
    await v.give(CUR, report);
    await v.open();
    v.related();
    await v.settle();
    assert.equal(v.controller.priorRow, null);
    await v.give(CUR, list.filter((s) => s.modality !== "SR"), true);
    await v.give(PRI, v.studies.get(PRI).list, true);
    await v.settle();
    assertOnlyWanted(v, "report first");
  } finally {
    v.restore();
  }
});

// ---- A protocol that names no series ("Single series"): the first pane is for an image, not for what happens to come first ----

for (let seed = 1; seed <= 12; seed += 1) {
  test(`a report and an image, one at a time: the image is the first and only one shown (order ${seed})`, async () => {
    const v = viewer({ protocols: [] });
    try {
      // Of no kind that a built-in protocol is for.
      const list = v.studies.get(CUR).list.filter((s) => s.n === 1 || s.n === 20).map((s) => (s.n === 1 ? { ...s, modality: "SM", laterality: undefined, view: undefined } : s));
      v.studies.get(CUR).list = list;
      const [first, second] = shuffled(list, seed);
      await v.give(CUR, [first]);
      await v.open();
      await v.settle();
      await v.give(CUR, [second], true);
      await v.settle();
      assert.equal(v.controller.protocol.id, "builtin:default");
      assert.deepEqual(v.shown[0].filter(Boolean), [`${CUR}|${CUR}.1`]);
      assert.equal(v.grid.controllers[0].isReserved, false);
    } finally {
      v.restore();
    }
  });
}

// The report alone, hung after the wait; the image is given by `v.give(CUR, image)`.
async function reportHung(options) {
  const v = viewer({ protocols: [], seriesKnown: () => false, ...options });
  const { list } = v.studies.get(CUR);
  await v.give(CUR, list.filter((s) => s.n === 20));
  await v.open();
  await tick(330);
  assert.deepEqual(v.shown[0], [`${CUR}|${CUR}.20`]);
  return { v, image: list.filter((s) => s.n === 1) };
}

test("an image that comes while the report is still loading takes its pane once the report has loaded", async () => {
  await withWaits(50, async () => {
    const { v, image } = await reportHung({ loadMs: 200 });
    try {
      await v.give(CUR, image);
      assert.equal(v.shown[0].length, 1, "the report still loads");
      await tick(600);
      assert.deepEqual(v.shown[0], [`${CUR}|${CUR}.20`, `${CUR}|${CUR}.1`]);
    } finally {
      v.restore();
    }
  });
});

test("a report gives way to an image however late, but not once the reader did something, also in a window that opened since", async () => {
  await withWaits(50, async () => {
    for (const isTouched of [false, true]) {
      const { v, image } = await reportHung();
      try {
        await tick(150);
        const later = new EventTarget();
        const pane = { ...v.grid.controllers[0], $root: [{ ownerDocument: later }], studyEntry: null };
        v.grid.controllers.push(pane);
        await v.controller.surfaceInput.apply(pane, { empty: true });
        v.grid.controllers.pop();
        if (isTouched) v.input(later, "pointerdown");
        await v.give(CUR, image);
        await v.settle();
        assert.deepEqual(v.shown[0].slice(1), isTouched ? [] : [`${CUR}|${CUR}.1`]);
      } finally {
        v.restore();
      }
    }
  });
});

test("a study with nothing but a report shows it once that is known", async () => {
  const v = viewer({ protocols: [] });
  try {
    v.studies.get(CUR).list = v.studies.get(CUR).list.filter((s) => s.n === 20);
    await v.give(CUR, v.studies.get(CUR).list);
    await v.open();
    await v.settle();
    assert.deepEqual(v.shown[0], []);
    assert.equal(v.grid.controllers[0].isReserved, true);
    await v.complete_(CUR);
    await v.settle();
    assert.deepEqual(v.shown[0], [`${CUR}|${CUR}.20`]);
  } finally {
    v.restore();
  }
});

// ---- A protocol for a pair of studies, and the patient's other studies known only after the open one is hung ----

const PAIR = {
  ...TOMO_MLO, id: "personal:pair", name: "Pair", layout: "1x2", studies: [{ modalities: ["MG"] }, { modalities: ["MG"], bodyParts: ["BREAST"] }],
  panes: [tomoPane("prior", "R"), tomoPane("current", "R")],
};
async function pairOpened(before = () => {}) {
  const v = viewer({ protocols: [PAIR] });
  const said = [];
  v.controller.setStatus = (text) => said.push(text);
  await v.give(CUR, v.studies.get(CUR).list, true);
  await v.give(PRI, v.studies.get(PRI).list, true);
  await v.open();
  await v.settle();
  const first = v.controller.protocol.id;
  before(v);
  v.related();
  await v.settle();
  return { v, first, said };
}

test("a protocol for a pair takes the place of the first choice when the other study turns out to be there", async () => {
  const { v, first, said } = await pairOpened();
  try {
    assert.equal(first, "builtin:mg");
    assert.equal(v.controller.protocol.id, PAIR.id);
    assert.deepEqual(v.grid.controllers.map((c) => c.studyEntry && c.studyEntry.studyInstanceUID), [PRI, CUR]);
    assert.deepEqual(said.filter((text) => text.includes("Protocol menu")), []);
  } finally {
    v.restore();
  }
});

test("a protocol for a pair that another application stores only now counts, and what the reader does on the other screen too", async () => {
  for (const isTouched of [false, true]) {
    const protocols = [];
    const v = viewer({ protocols });
    try {
      await v.give(CUR, v.studies.get(CUR).list, true);
      await v.give(PRI, v.studies.get(PRI).list, true);
      await v.open();
      await v.settle();
      const first = v.controller.protocol.id;
      if (isTouched) v.input(v.second, "pointerdown");
      protocols.push(PAIR);
      v.related();
      await v.settle();
      assert.equal(v.controller.protocol.id, isTouched ? first : PAIR.id);
    } finally {
      v.restore();
    }
  }
});

test("a protocol whose rule for the other study was changed looks for that study anew", async () => {
  const { v } = await pairOpened();
  try {
    assert.equal(v.controller.priorRow.studyInstanceUID, PRI);
    const studies = [{ modalities: ["MG"] }, { modalities: ["CT"] }];
    v.controller._hang({ ...PAIR, studies }, ++v.controller.generation);
    await v.settle();
    assert.equal(v.controller.priorRow, null);
    assert.equal(v.grid.controllers[0].studyEntry, null, "no mammogram where a CT is asked for");
  } finally {
    v.restore();
  }
});

test("once the reader has done something, that protocol is only offered, once", async () => {
  const { v, first, said } = await pairOpened((v) => v.input(v.main, "wheel"));
  try {
    assert.equal(v.controller.protocol.id, first);
    v.related();
    await v.settle();
    assert.deepEqual(said.filter((text) => text.includes("Protocol menu")), ["The protocol Pair fits this patient's studies too: it is in the Protocol menu"]);
  } finally {
    v.restore();
  }
});

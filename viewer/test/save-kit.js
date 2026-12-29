"use strict";
// What the tests of the save controller share (study-save.test.js, save-random.test.js): a viewer around the real
// controller, with fakes for the sink, the key image list and the Report tab; the study is the real WasmSource over the
// synthetic fixtures, so what is stored is added back and re-read. load() first.
const path = require("node:path");

globalThis.DVPrivateTags = require("../src/viewer/private-tags.js");
(globalThis.DV = globalThis.DV || {}).supersededSopUids = require("../src/viewer/study-store.js").supersededSopUids;
require("../src/viewer/study-views.js"); // DV.eachPane
require("../src/viewer/shown-picture.js"); // DV.watchPicture
const Measurements = require("../src/viewer/measurements.js");
globalThis.DVMeasurements = Measurements;
const Hooks = require("../src/viewer/hooks.js");
const Identity = require("../src/viewer/identity.js");

const LOCAL = path.join(__dirname, "../src/core/decode");
let wasm, F, W, Worker, files, DVObjects;

// Before any test: the wasm, the synthetic studies and the object builders. -> {F, DVObjects, wasm}
async function load() {
  F = await import("./fixtures.mjs");
  W = await import(path.join(LOCAL, "wasm-source.js"));
  Worker = await import(path.join(LOCAL, "decode-worker.js"));
  await import("../src/core/objects/index.js"); // globalThis.DVObjects
  DVObjects = globalThis.DVObjects;
  wasm = await F.loadWasm();
  await DVObjects.initObjects(wasm);
  files = F.makeLocalFixtures(wasm);
  return { F, DVObjects, wasm };
}

// Fresh singletons per test (DVMeasurementSave and DVStudySave keep one context each).
function fresh() {
  for (const m of ["../src/viewer/measurement-save.js", "../src/viewer/study-save.js"])
    delete require.cache[require.resolve(m)];
  return { MS: require("../src/viewer/measurement-save.js"), SS: require("../src/viewer/study-save.js") };
}

const SER = () => ({ ct: `${F.STUDY_A1}.1`, mr: `${F.STUDY_A1}.2`, us: `${F.STUDY_A1}.3` });
const SOP = () => ({
  ct1: `${F.STUDY_A1}.1.1`,
  ct2: `${F.STUDY_A1}.1.2`,
  mr: `${F.STUDY_A1}.2.1`,
  us: `${F.STUDY_A1}.3.1`,
});
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

// The node env reads bytes synchronously: the source's `new Blob([bytes])` becomes a MemBlob (as add-objects.test.js).
function withMemBlobs(source) {
  const add = source.addObjects.bind(source);
  source.addObjects = async (objects) => {
    const Real = globalThis.Blob;
    globalThis.Blob = class extends F.MemBlob {
      constructor(parts) {
        super(parts[0]);
      }
    };
    try {
      return await add(objects);
    } finally {
      globalThis.Blob = Real;
    }
  };
  return source;
}

async function openSource() {
  const source = W.createWasmSource({
    files: files.map((f) => new F.MemFile(f.bytes, f.path)),
    workers: 2,
    createWorker: () => Worker.createInProcessWorker(Worker.createDecodeHandler({ ...F.memEnv(wasm) })),
  });
  const { patients } = await source.ready;
  source.selectPatient(patients.find((p) => p.id === "SYN-A").patientKey);
  return withMemBlobs(source);
}

// A fake sink: `fail(obj) -> error | null` decides per object; drafts in memory.
function fakeSink({ kind = "directory", fail, draft = null, saveDraft } = {}) {
  const sink = {
    kind,
    capabilities: new Set(["gsps", "kos", "sc", "draft"]),
    calls: [],
    drafts: [],
    draft,
    gate: null, // a promise store() waits for
    async store(objects, opts) {
      sink.calls.push({ objects, opts });
      if (sink.gate) await sink.gate;
      const stored = [];
      const failed = [];
      for (const o of objects) {
        const error = fail ? fail(o) : null;
        if (error) failed.push({ sopInstanceUid: o.sopInstanceUid, error });
        else stored.push(o.sopInstanceUid);
      }
      return { stored, failed };
    },
    async saveDraft(uid, d) {
      if (saveDraft) await saveDraft(uid, d);
      sink.drafts.push(d);
      sink.draft = d;
    },
    async loadDraft() {
      return sink.draft;
    },
  };
  return sink;
}

/**
 * The viewer around the controller: a measurement store, a study store over the real source (reloadStudyMetadata
 * re-reads it and fires dv:study-metadata-changed on `doc`), DVMeasurementSave and DVStudySave initialised. opts:
 * {sink, identity, identityApi, objects, patch(metadata), studies: the patient's studies as the series panel lists them,
 * init: false, measurementReport: true: a save writes the measurement report too, null: as without a config}
 */
async function viewer(opts = {}) {
  // The tests that aren't about the measurement report count the other objects of a save.
  if (!globalThis.DV.viewerConfig || globalThis.DV.viewerConfig.ofKit) globalThis.DV.viewerConfig = { ofKit: true, allowed: () => true, measurementReport: () => (opts.measurementReport === null ? undefined : !!opts.measurementReport) };
  const { MS, SS } = fresh();
  const source = await openSource();
  if (opts.preload) await source.addObjects(opts.preload); // objects already in the study when it opens
  const patch = opts.patch || ((m) => m);
  const read = async () =>
    patch((await source.wsRequest("studies.metadata", { studyInstanceUID: F.STUDY_A1 })).metadata);
  const doc = opts.doc || new EventTarget();
  const md = await read();
  const entry = { metadata: md, loadPromise: Promise.resolve({ metadata: md }) };
  const store = new Measurements.MeasurementStore();
  // The patient's other studies, loaded when they are asked for (as StudyStore's).
  const others = new Map();
  const readOther = async (uid) => (await source.wsRequest("studies.metadata", { studyInstanceUID: uid })).metadata;
  const studyStore = {
    getEntry: (uid) => (uid === F.STUDY_A1 ? entry : others.get(uid) || null),
    getMeasurementStore: () => store,
    async getOrLoadStudy(uid) {
      if (uid === F.STUDY_A1) return entry;
      if (!others.has(uid)) {
        const other = { studyInstanceUID: uid, metadata: await readOther(uid) };
        other.loadPromise = Promise.resolve(other);
        others.set(uid, other);
      }
      return others.get(uid);
    },
    reloads: 0,
    otherReloads: [],
    async reloadStudyMetadata(uid = F.STUDY_A1) {
      if (uid !== F.STUDY_A1) {
        studyStore.otherReloads.push(uid);
        const other = await studyStore.getOrLoadStudy(uid);
        other.metadata = await readOther(uid);
        doc.dispatchEvent(new CustomEvent("dv:study-metadata-changed", { detail: { studyInstanceUID: uid } }));
        return other;
      }
      studyStore.reloads += 1;
      entry.metadata = await read();
      entry.loadPromise = Promise.resolve({ metadata: entry.metadata });
      doc.dispatchEvent(new CustomEvent("dv:study-metadata-changed", { detail: { studyInstanceUID: F.STUDY_A1 } }));
      return entry;
    },
  };
  const grid = { controllers: [] };
  // opts.contents: Map(sop -> the host's mark of its content), for a source that has marks.
  if (opts.contents) source.contentOf = (_, uid) => opts.contents.get(uid) || "";
  MS.init({ studyUid: F.STUDY_A1, grid, studyStore, source });
  const sink = opts.sink || fakeSink();
  const status = [];
  const downloads = [];
  class FakeDownloadSink {
    constructor() {
      this.kind = "download";
    }
    async store(objects, o) {
      downloads.push({ objects, opts: o });
      return { stored: objects.map((x) => x.sopInstanceUid), failed: [] };
    }
  }
  const objects = opts.objects || DVObjects;
  const v = { MS, SS, source, store, studyStore, grid, entry, sink, status, downloads, doc, read };
  v.ok = SS.init({
    studyUid: F.STUDY_A1,
    studyStore,
    grid,
    source,
    sink,
    identity: opts.identity || { current: () => ({ name: "Ana" }) },
    ...(opts.studies ? { studies: opts.studies } : {}),
    setStatus: (text) => status.push(text),
    deps: {
      objects,
      measurementSave: MS,
      identityApi: opts.identityApi || Identity,
      hooks: Hooks,
      keyImages: opts.keyImages,
      DownloadSink: FakeDownloadSink,
      doc,
      ...(opts.win ? { win: opts.win } : {}),
      debounceMs: opts.debounceMs || 5,
      ...(opts.locks !== undefined ? { locks: opts.locks } : {}),
      ...(opts.lockWaitMs !== undefined ? { lockWaitMs: opts.lockWaitMs } : {}),
      ...(opts.draftWaitMs !== undefined ? { draftWaitMs: opts.draftWaitMs } : {}),
    },
  });
  await SS.ready();
  v.close = () => {
    SS.close();
    source.close();
  };
  // A store record on an image of the open study (measurements.js shape).
  v.add = ({
    id,
    type = "length",
    sop,
    series,
    points = [
      [1, 1],
      [9, 9],
    ],
    text,
  }) => {
    const inst = entry.metadata.series.flatMap((s) => s.instances).find((i) => i.SOPInstanceUID === sop);
    return store.add({
      id,
      type,
      studyUid: F.STUDY_A1,
      seriesUid: series,
      sopUid: sop,
      sopClass: inst.SOPClassUID,
      space: "image",
      points,
      frameIndex: 0,
      frameCount: 1,
      modality: inst.Modality,
      text: text || "",
      cal: { calibrated: true, colMm: 0.5, rowMm: 0.5, source: "PixelSpacing" },
      gsps: null,
    });
  };
  v.addMpr = (id) =>
    store.add({
      id,
      type: "length",
      studyUid: F.STUDY_A1,
      seriesUid: SER().ct,
      space: "patient",
      points: [
        [0, 0, 0],
        [1, 1, 1],
      ],
      plane: null,
    });
  v.record = (id) => store.get(id);
  return v;
}

// A user's entry of a stored draft ({v: 2, users: {key: {parts, downloaded?}}}).
const entryOf = (draft, user = "ana") => (draft && draft.users ? draft.users[user] || null : null);

const markerOfObj = (o) => JSON.parse(o.dataset["00992011"].Value[0]);
const recordsOfObj = (o) => JSON.parse(o.dataset["00992010"].Value[0]);

const RealKeyImages = require("../src/viewer/key-images.js");

// KeyImages' browser half is DOM-bound: this keeps its list, title and ticks in memory over the real pure helpers.
function fakeKeyImages() {
  let items = [];
  let title = null;
  let stored = {};
  const api = {
    isActive: () => true,
    fromMetadata: RealKeyImages.fromMetadata,
    refKey: RealKeyImages.refKey,
    noteTitle: RealKeyImages.noteTitle,
    items: () => items.slice(),
    setItems: (list) => (items = list.slice()),
    title: () => title,
    setTitle: (t) => (title = (t && RealKeyImages.noteTitle(t.value)) || null),
    setStored: (m) => (stored = m || {}),
    stored: () => stored,
    restore(md, user) {
      const f = RealKeyImages.fromMetadata(md, user);
      if (!f) return false;
      items = f.items;
      title = RealKeyImages.noteTitle(f.title && f.title.value);
      stored = Object.fromEntries(f.items.map((r) => [RealKeyImages.refKey(r), f.kosSop]));
      return true;
    },
  };
  return api;
}

const kiRef = (sop, series, frame) => ({
  id: `r-${sop}`,
  kind: frame ? "frame" : "instance",
  study: F.STUDY_A1,
  series,
  sop,
  ...(frame ? { frame } : {}),
});

// The Report tab's fields: text and the ticked measurement ids (`ids` null: the default, every own measurement).
function fakeReportView(v) {
  const view = {
    findings: "",
    impression: "",
    ids: null,
    fills: 0,
    fields: () => ({
      findings: view.findings,
      impression: view.impression,
      chosen: view.ids !== null,
      measurementIds: view.ids !== null ? view.ids : v.MS.ownRecords().map((r) => r.id),
    }),
    fill(r) {
      view.fills += 1;
      view.findings = r ? r.findings : "";
      view.impression = r ? r.impression : "";
      view.ids = r && Array.isArray(r.measurementIds) ? r.measurementIds.slice() : null;
    },
    measurements: (ids, metadata) => {
      const index = v.MS.sopIndex(metadata);
      return ids
        .map((id) => v.record(id))
        .filter(Boolean)
        .map((r) => v.MS.toRequestMeasurement(r, index.get(r.sopUid)));
    },
    refresh() {},
  };
  return view;
}

// One browser storage seen by two tabs: every read takes a moment (so two unlocked writes interleave).
function sharedDrafts() {
  const shared = { draft: null, writes: 0, inside: [] };
  const sinkFor = () => {
    const sink = fakeSink();
    sink.loadDraft = async () => {
      shared.inside.push(shared.held > 0);
      await tick(5);
      return shared.draft ? JSON.parse(JSON.stringify(shared.draft)) : null;
    };
    sink.saveDraft = async (uid, d) => {
      shared.inside.push(shared.held > 0);
      shared.writes += 1;
      shared.draft = d ? JSON.parse(JSON.stringify(d)) : null;
      sink.draft = shared.draft;
    };
    return sink;
  };
  return { shared, sinkFor };
}

// A Web Locks stand-in: exclusive locks by name, granted in order.
function fakeLocks(shared) {
  const tails = new Map();
  const requests = [];
  return {
    requests,
    request(name, options, fn) {
      requests.push({ name, mode: options && options.mode });
      const prev = tails.get(name) || Promise.resolve();
      const run = prev.then(async () => {
        shared.held = (shared.held || 0) + 1;
        try {
          return await fn({ name, mode: options.mode });
        } finally {
          shared.held -= 1;
        }
      });
      tails.set(
        name,
        run.catch(() => {}),
      );
      return run;
    },
  };
}

/**
 * fakeSink whose store() queues what `sink.queues(obj)` says (default: all), with onStatus when `status`;
 * sink.tell(sop, state, error) is the host's status. sink.before(objects): runs before store() answers.
 */
function queueSink({ status = true, ...opts } = {}) {
  const sink = fakeSink(opts);
  for (const kind of ["reg", "sr", "pdf"]) sink.capabilities.add(kind);
  sink.queues = () => true;
  sink.listeners = new Set();
  sink.store = async (objects, o) => {
    sink.calls.push({ objects, opts: o });
    if (sink.before) await sink.before(objects);
    const out = { stored: [], queued: [], failed: [] };
    for (const obj of objects) {
      const error = opts.fail ? opts.fail(obj) : null;
      if (error) out.failed.push({ sopInstanceUid: obj.sopInstanceUid, error });
      else out[sink.queues(obj) ? "queued" : "stored"].push(obj.sopInstanceUid);
    }
    return out;
  };
  if (status) {
    sink.onStatus = (fn) => {
      sink.listeners.add(fn);
      return () => sink.listeners.delete(fn);
    };
    sink.tell = (sop, state, error) =>
      [...sink.listeners].forEach((fn) => fn({ sopInstanceUid: sop, state, ...(error ? { error } : {}) }));
  }
  return sink;
}

async function withParts(opts = {}) {
  const ki = fakeKeyImages();
  const v = await viewer({ sink: queueSink(), keyImages: ki, ...opts });
  const view = fakeReportView(v);
  view.pdf = false;
  view.wantsPdf = () => view.pdf;
  view.setPdf = (on) => (view.pdf = on);
  const report = v.SS.register(v.SS.reportPart(view));
  return Object.assign(v, { ki, view, report });
}

module.exports = {
  load,
  fresh,
  viewer,
  withParts,
  fakeSink,
  queueSink,
  sharedDrafts,
  fakeLocks,
  fakeKeyImages,
  fakeReportView,
  kiRef,
  SER,
  SOP,
  tick,
  entryOf,
  markerOfObj,
  recordsOfObj,
  RealKeyImages,
  Identity,
  Hooks,
  Measurements,
};

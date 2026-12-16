// The key image KOS builder (src/core/objects/kos.js): built, encoded, added to an open WasmSource and read back by
// KeyImages.fromMetadata; the permission follows the sink (viewer-main.js viewerClientConfig).
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { expectStudyClock, withTz } = require("./study-clock.js");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

globalThis.DVPrivateTags = require("../src/viewer/private-tags.js");
(globalThis.DV = globalThis.DV || {}).supersededSopUids = require("../src/viewer/study-store.js").supersededSopUids;
const KeyImages = require("../src/viewer/key-images.js");

const LOCAL = path.join(__dirname, "../src/core/decode");
let wasm, F, W, Worker, C, E, K, O, files;

test.before(async () => {
  F = await import("./fixtures.mjs");
  W = await import(path.join(LOCAL, "wasm-source.js"));
  Worker = await import(path.join(LOCAL, "decode-worker.js"));
  C = await import("../src/core/objects/common.js");
  E = await import("../src/core/objects/encode.js");
  K = await import("../src/core/objects/kos.js");
  O = await import("../src/core/objects/index.js"); // sets globalThis.DVObjects (latestOwn for fromMetadata)
  wasm = await F.loadWasm();
  await E.initObjects(wasm);
  files = F.makeLocalFixtures(wasm);
});

const NOW = new Date("2026-12-12T10:00:00Z");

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

async function open() {
  const source = W.createWasmSource({
    files: files.map((f) => new F.MemFile(f.bytes, f.path)),
    workers: 2,
    createWorker: () => Worker.createInProcessWorker(Worker.createDecodeHandler({ ...F.memEnv(wasm) })),
  });
  const { patients } = await source.ready;
  source.selectPatient(patients.find((p) => p.id === "SYN-A").patientKey);
  withMemBlobs(source);
  const s = {
    source,
    async metadata() {
      return (await source.wsRequest("studies.metadata", { studyInstanceUID: F.STUDY_A1 })).metadata;
    },
  };
  s.md = await s.metadata();
  s.bySop = new Map(s.md.series.flatMap((x) => x.instances.map((i) => [i.SOPInstanceUID, i])));
  return s;
}

const SER = () => ({ ct: `${F.STUDY_A1}.1`, mr: `${F.STUDY_A1}.2` });
const SOP = () => ({ ct1: `${F.STUDY_A1}.1.1`, ct2: `${F.STUDY_A1}.1.2`, mr: `${F.STUDY_A1}.2.1` });
const factsOf = (s) => C.studyFacts(s.bySop.get(SOP().ct1));
const title = (value, meaning) => ({ value, scheme: "DCM", meaning });
const TEACHING = title("113004", "For Teaching");

async function store(s, objects) {
  const out = await s.source.addObjects(objects.map((o) => E.encodeObject(o)));
  assert.equal(out.failed.length, 0, JSON.stringify(out.failed));
  s.md = await s.metadata();
  return out;
}

function build(s, extra = {}) {
  const sop = SOP();
  return K.buildKos({
    facts: factsOf(s), metadata: s.md, title: TEACHING, by: "Ana", user: "ana", supersedes: [], now: NOW,
    references: [{ sop: sop.ct1 }, { sop: sop.ct2 }, { sop: sop.mr, frame: 3 }],
    ...extra,
  });
}

const items = (el) => (el && Array.isArray(el) ? el : el ? [el] : []);
const text = (v) => { const x = [].concat(v)[0]; return x && typeof x === "object" ? x.Alphabetic : x; };

test("round trip: built, encoded, added, restored as the same key images", async () => {
  const s = await open();
  const sop = SOP();
  const ser = SER();
  const kos = build(s);
  assert.equal(kos.kind, "kos");
  await store(s, [kos]);
  const found = KeyImages.fromMetadata(s.md, "ana");
  assert.deepEqual(found.items.map((r) => [r.sop, r.series, r.frame]), [
    [sop.ct1, ser.ct, undefined], [sop.ct2, ser.ct, undefined], [sop.mr, ser.mr, 3],
  ]);
  assert.equal(found.title.value, "113004");
  assert.equal(found.title.meaning, "For Teaching");
  assert.equal(found.kosSop, kos.sopInstanceUid);
  assert.equal(KeyImages.fromMetadata(s.md, "ANA").kosSop, kos.sopInstanceUid, "the user key is case-insensitive");

  // The object as any DICOM reader sees it.
  const j = JSON.parse(wasm.readJson(E.encodeObject(kos).bytes));
  assert.equal([].concat(j.SOPClassUID)[0], C.SOP_CLASS.KOS);
  assert.equal([].concat(j.Modality)[0], "KO");
  assert.equal(j.CompletionFlag, undefined, "not in the KO IOD (no SR Document General module)");
  assert.equal(j.VerificationFlag, undefined);
  assert.equal([].concat(items(j.ContentTemplateSequence)[0].TemplateIdentifier)[0], "2010");
  assert.equal([].concat(items(j.ConceptNameCodeSequence)[0].CodeValue)[0], "113004");
  const content = items(j.ContentSequence);
  const observer = content.find((c) => [].concat(c.ValueType)[0] === "PNAME");
  assert.equal(text(observer.PersonName), "Ana");
  assert.equal(content.filter((c) => [].concat(c.ValueType)[0] === "IMAGE").length, 3);
  const evidence = items(j.CurrentRequestedProcedureEvidenceSequence)[0];
  assert.equal(items(evidence.ReferencedSeriesSequence).length, 2, "two series in the evidence");
  const marker = C.markerOf(j);
  assert.deepEqual([marker.user, marker.set, marker.supersedes, marker.savedAt], ["ana", "kos", [], NOW.toISOString()]);
  assert.equal(marker.empty, undefined);
  s.source.close();
});

test("a second save supersedes the first; only valid UIDs are listed", async () => {
  const s = await open();
  const sop = SOP();
  const first = build(s);
  await store(s, [first]);
  const later = new Date(NOW.getTime() + 60000);
  const second = build(s, { references: [{ sop: sop.ct1 }], supersedes: [first.sopInstanceUid, "1.2.3.not.here"], now: later });
  assert.equal(second.seriesInstanceUid, first.seriesInstanceUid, "one key image series");
  assert.equal(second.dataset["00200013"].Value[0], 2);
  assert.deepEqual(C.markerOf(JSON.parse(wasm.readJson(E.encodeObject(second).bytes))).supersedes, [first.sopInstanceUid]);
  await store(s, [second]);
  assert.deepEqual(KeyImages.fromMetadata(s.md, "ana").items.map((r) => r.sop), [sop.ct1]);
  s.source.close();
});

test("tombstone hides the old note", async () => {
  const s = await open();
  const first = build(s);
  await store(s, [first]);
  const later = new Date(NOW.getTime() + 60000);
  const tomb = build(s, { references: [], extraSeries: [{ sop: first.sopInstanceUid, sopClass: C.SOP_CLASS.KOS }], supersedes: [first.sopInstanceUid], now: later });
  const j = JSON.parse(wasm.readJson(E.encodeObject(tomb).bytes));
  assert.equal(C.markerOf(j).empty, true);
  const content = items(j.ContentSequence);
  assert.equal(content.filter((c) => [].concat(c.ValueType)[0] === "IMAGE").length, 0, "no image is claimed key");
  assert.equal(content.filter((c) => [].concat(c.ValueType)[0] === "COMPOSITE").length, 1);
  await store(s, [tomb]);
  assert.equal(KeyImages.fromMetadata(s.md, "ana"), null);
  assert.throws(() => build(s, { references: [], extraSeries: [] }), /no resolvable/);
  s.source.close();
});

test("another user's KOS isn't restored as mine", async () => {
  const s = await open();
  await store(s, [build(s)]);
  assert.equal(KeyImages.fromMetadata(s.md, "bo"), null);
  assert.equal(KeyImages.fromMetadata(s.md, ""), null);
  assert.equal(KeyImages.fromMetadata(s.md, null), null);
  s.source.close();
});

test("references: not in the study, another study, not an image and a missing frame are left out; a whole image wins", async () => {
  const s = await open();
  const sop = SOP();
  const refs = [
    { sop: sop.ct1, frame: 1 }, { sop: sop.ct1 }, { sop: "9.9.9" }, { sop: sop.ct2, study: "1.2.3" }, { sop: sop.mr, frame: 99 },
    { sop: sop.mr, frame: 2 }, { sop: sop.mr, frame: 1 }, { sop: sop.mr, frame: 2 },
  ];
  const r = K.resolveKosReferences(s.md, refs, { studyUid: F.STUDY_A1 });
  assert.deepEqual(r.groups.map((g) => [g.sop, g.frames]), [[sop.ct1, []], [sop.mr, [1, 2]]]);
  // A frame of a single-frame image is the whole image: no ReferencedFrameNumber.
  const single = build(s, { references: [{ sop: sop.ct1, frame: 1 }] });
  const ref = items(items(single.dataset["0040A730"].Value.filter((c) => c["0040A040"].Value[0] === "IMAGE"))[0]["00081199"].Value)[0];
  assert.equal(ref["00081160"], undefined);
  assert.deepEqual(r.skipped.map((x) => x.reason), ["not_in_study", "other_study", "bad_frame"]);
  s.source.close();
});

test("text is sanitised and clipped: the title and the observer name", async () => {
  const s = await open();
  const kos = build(s, { title: { value: "1130\u00004", scheme: "DCM", meaning: `Teach\u001bing\\${"x".repeat(80)}` }, by: `A\u0007na${"\u{1F600}".repeat(80)}` });
  const j = JSON.parse(wasm.readJson(E.encodeObject(kos).bytes));
  const code = items(j.ConceptNameCodeSequence)[0];
  assert.equal([].concat(code.CodeValue)[0], "1130 4");
  const meaning = [].concat(code.CodeMeaning)[0];
  assert.ok(Array.from(meaning).length <= 64 && !/[\u0000-\u001f\\]/.test(meaning), meaning);
  const name = text(items(j.ContentSequence).find((c) => [].concat(c.ValueType)[0] === "PNAME").PersonName);
  assert.ok(Array.from(name).length <= 64 && !/[\u0000-\u001f]/.test(name));
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(name), "no lone surrogate");
  s.source.close();
});

test("permission follows the sink", () => {
  const src = fs.readFileSync(path.join(__dirname, "../src/viewer/viewer-main.js"), "utf8");
  const mod = { exports: {} };
  vm.runInNewContext(src, { module: mod, document: { addEventListener() {} }, DV: { $: () => ({ ready() {} }) }, console }, { filename: "viewer-main.js" });
  const { VIEWER_CLIENT_CONFIG, viewerClientConfig } = mod.exports;
  const perms = (sink) => [...viewerClientConfig(sink).Permissions]; // the vm's arrays are another realm's
  assert.deepEqual(perms({ capabilities: new Set(["gsps"]) }), ["study.view"]);
  assert.deepEqual(perms({ capabilities: new Set(["gsps", "kos"]) }), ["study.view", "study.key_images"]);
  assert.deepEqual(perms(null), ["study.view"]);
  assert.equal(viewerClientConfig({ capabilities: new Set(["kos"]) }).Local, true);
  assert.equal(JSON.stringify(VIEWER_CLIENT_CONFIG), '{"Permissions":["study.view"],"Local":true}');
  assert.ok(Object.isFrozen(VIEWER_CLIENT_CONFIG) && Object.isFrozen(VIEWER_CLIENT_CONFIG.Permissions));
});

test("dates and times: in the source's TimezoneOffsetFromUTC (copied) when it has one, else local time with no offset", async () => {
  const s = await open();
  expectStudyClock(build(s).dataset, NOW, "");
  const kos = build(s, { facts: withTz(factsOf(s), "-0500") });
  expectStudyClock(kos.dataset, NOW, "-0500");
  assert.equal(kos.dataset["00080020"].Value[0], factsOf(s).values["00080020"], "StudyDate copied as is");
});

test("key images: the held notice names whose they are", () => {
  assert.equal(KeyImages.heldText("Ana Lee"), "Ana Lee's unsaved key images: held, not yours");
});

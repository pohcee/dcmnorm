"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { expectStudyClock, withTz } = require("./study-clock.js");

globalThis.DVPrivateTags = require("../src/viewer/private-tags.js");
(globalThis.DV = globalThis.DV || {}).supersededSopUids = require("../src/viewer/study-store.js").supersededSopUids;

let C, E, P, wasm;
test.before(async () => {
  const F = await import("./fixtures.mjs");
  wasm = await F.loadWasm();
  C = await import("../src/core/objects/common.js");
  E = await import("../src/core/objects/encode.js");
  P = await import("../src/core/sinks/path.js");
  await E.initObjects(wasm);
});

test("randomUid", () => {
  const seen = new Set();
  for (let i = 0; i < 1000; i += 1) {
    const u = C.randomUid();
    assert.match(u, /^2\.25\.(0|[1-9]\d*)$/);
    assert.ok(u.length <= 64);
    seen.add(u);
  }
  assert.equal(seen.size, 1000);
});

test("VR helpers", () => {
  assert.equal(C.lo("a\\b\u0001c"), "a/b c");
  assert.equal(C.cs("de-rived"), "DE_RIVED");
  assert.equal(C.pn("x=y"), "x-y");
  assert.equal(C.ut("a\nb"), "a\nb");
  // UT and ST drop the same controls: C0 but TAB/LF/FF/CR, DEL, and C1 (U+0080-U+009F).
  const controls = "a\u0001b\tc\u007fd\u0085e\u009ff\r\n\u000cg";
  assert.equal(C.ut(controls), "a b\tc d e f\r\n\u000cg");
  assert.equal(C.ut(controls), C.st(controls));
});

test("lo truncates by code point, never splitting a surrogate pair", () => {
  const s = "a".repeat(63) + "\u{1D11E}" + "tail";
  const out = C.lo(s);
  assert.equal(Array.from(out).length, 64);
  assert.equal(out, "a".repeat(63) + "\u{1D11E}");
  assert.doesNotMatch(out, /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/);
});

test("safeUidSegment and objectPath", () => {
  assert.equal(P.safeUidSegment("1.2.840.10008"), "1.2.840.10008");
  // Trailing, leading and doubled dots too: a trailing dot is dropped from file names on some systems (two UIDs, one file).
  for (const bad of ["..", ".", "", "1.2/3", "..\\x", "1.2\u00003", "1a.2", " 1.2", "1".repeat(65), null, 5, "1.2.", ".1.2", "1..2", "1.2..", "..."]) {
    assert.equal(P.safeUidSegment(bad), null, JSON.stringify(bad));
  }
  assert.deepEqual(P.objectPath({ seriesUid: "1.2", sopInstanceUid: "3.4" }), { dir: ["dcmnorm-viewer", "1.2"], name: "3.4.dcm", path: "dcmnorm-viewer/1.2/3.4.dcm" });
  assert.deepEqual(P.objectPath({ seriesUid: "..", sopInstanceUid: "3.4" }), { error: "unsafe UID: series" });
  assert.deepEqual(P.objectPath({ seriesUid: "1.2", sopInstanceUid: "a/b" }), { error: "unsafe UID: sop" });
});

test("constants", () => {
  assert.equal(C.SOP_CLASS.REG, "1.2.840.10008.5.1.4.1.1.66.1");
  assert.equal(C.SERIES.reg.number, 9908);
  assert.equal(C.SERIES.measurements.modality, "PR");
  assert.equal(C.PRIVATE.markerTag, "00992011");
});

test("baseDataset round-trips through encodeObject", () => {
  const facts = C.studyFacts({ PatientName: "Müller^Jörg", PatientID: "P1", StudyInstanceUID: "1.2.3", StudyDescription: "Thorax \\ CT" });
  const sop = C.randomUid();
  const series = C.randomUid();
  const ds = C.baseDataset({ facts, sopClass: C.SOP_CLASS.KOS, sopInstanceUid: sop, seriesInstanceUid: series, series: C.SERIES.kos, instanceNumber: 1, now: new Date("2026-12-12T01:02:03Z") });
  C.privateRecords(ds, { v: 1, x: "山田" });
  C.privateMarker(ds, { user: "u", set: "kos", supersedes: [], savedAt: "2026-12-12T00:00:00Z" });
  const obj = E.encodeObject({ kind: "kos", dataset: ds, sopInstanceUid: sop, seriesInstanceUid: series });
  assert.equal(obj.studyUid, "1.2.3");
  assert.equal(obj.seriesUid, series);
  assert.equal(obj.suggestedPath, `dcmnorm-viewer/${series}/${sop}.dcm`);
  const j = JSON.parse(wasm.readJson(obj.bytes));
  assert.equal(j.PatientName.Alphabetic ?? j.PatientName, "Müller^Jörg");
  assert.equal(j.StudyDescription, "Thorax / CT");
  assert.equal([].concat(j.SpecificCharacterSet)[0], "ISO_IR 192");
  assert.deepEqual(JSON.parse(globalThis.DVPrivateTags.privateText(j, 0x10)), { v: 1, x: "山田" });
  assert.equal(globalThis.DVPrivateTags.findPrivateBlock(j, 0x99, globalThis.DVPrivateTags.CREATORS), 0x20);
  assert.equal(C.markerOf(j).user, "u");
  assert.equal(C.recordsOf(j).x, "山田");
});

test("encodeObject with bulk, and unsafe UID", () => {
  const facts = C.studyFacts({ PatientID: "P1", StudyInstanceUID: "1.2.3" });
  const sop = C.randomUid();
  const series = C.randomUid();
  const ds = C.baseDataset({ facts, sopClass: C.SOP_CLASS.SECONDARY_CAPTURE, sopInstanceUid: sop, seriesInstanceUid: series, series: C.SERIES.sc, instanceNumber: 1, now: new Date() });
  ds["7FE00010"] = { vr: "OB", BulkDataURI: "x" };
  const bulk = new Uint8Array([1, 2, 3, 4, 5, 6, 7]);
  const obj = E.encodeObject({ kind: "sc", dataset: ds, sopInstanceUid: sop, seriesInstanceUid: series, bulk });
  const tail = Array.from(obj.bytes.slice(-8));
  assert.deepEqual(tail, [1, 2, 3, 4, 5, 6, 7, 0]);
  const bad = E.encodeObject({ kind: "sc", dataset: ds, sopInstanceUid: "../x", seriesInstanceUid: series, bulk });
  assert.equal(bad.suggestedPath, "");
});

// hand-written metadata
const marker = (user, set, savedAt, extra = {}) => ({ vr: "UT", Value: JSON.stringify({ v: 1, user, set, supersedes: [], savedAt, ...extra }) });
const inst = (sop, n, mk) => ({ SOPInstanceUID: sop, InstanceNumber: n, "00990020": { vr: "LO", Value: "DCMNORM VIEWER" }, ...(mk ? { "00992011": mk } : {}) });
const meta = (...series) => ({ series: series.map(([uid, instances]) => ({ SeriesInstanceUID: uid, instances })) });

test("latestOwn picks the newest own object per set", () => {
  const m = meta(["S", [
    inst("a", 1, marker("ana", "kos", "2026-12-12T10:00:00Z")),
    inst("b", 2, marker("ana", "kos", "2026-12-12T12:00:00Z")),
    inst("c", 3, marker("ana", "kos", "2026-12-12T11:00:00Z")),
    inst("d", 4, marker("bob", "kos", "2026-12-12T13:00:00Z")),
  ]]);
  const r = C.latestOwn(m, "ANA", "kos");
  assert.equal(r.length, 1);
  assert.equal(r[0].sop, "b");
  assert.equal(r[0].series, "S");
  assert.equal(r[0].set, "kos");
  assert.equal(C.latestOwn(m, "zed", "kos").length, 0);
});

test("latestOwn ties go to the higher InstanceNumber; sets are separate", () => {
  const m = meta(["S", [
    inst("a", 1, marker("ana", "gsps:X", "2026-12-12T10:00:00Z")),
    inst("b", 5, marker("ana", "gsps:X", "2026-12-12T10:00:00Z")),
    inst("c", 2, marker("ana", "gsps:Y", "2026-12-12T09:00:00Z")),
  ]]);
  const r = C.latestOwn(m, "ana", "gsps:");
  assert.deepEqual(r.map((x) => x.sop).sort(), ["b", "c"]);
});

test("latestOwn leaves out tombstones and superseded objects, whatever their times say", () => {
  const tomb = meta(["S", [inst("a", 1, marker("ana", "kos", "2026-12-12T10:00:00Z")), inst("b", 2, marker("ana", "kos", "2026-12-12T11:00:00Z", { empty: true, supersedes: ["a"] }))]]);
  assert.deepEqual(C.latestOwn(tomb, "ana", "kos"), []);
  // The one that says it replaces the other is the later one.
  const back = meta(["S", [inst("a", 1, marker("ana", "kos", "2026-12-12T12:00:00Z")), inst("b", 2, marker("ana", "kos", "2026-12-12T11:00:00Z", { supersedes: ["a"] }))]]);
  assert.deepEqual(C.latestOwn(back, "ana", "kos").map((o) => o.sop), ["b"]);
  // A tombstone hides what it names only.
  const beside = meta(["S", [inst("a", 1, marker("ana", "kos", "2026-12-12T10:00:00Z")), inst("b", 2, marker("ana", "kos", "2026-12-12T11:00:00Z", { empty: true, supersedes: ["x"] }))]]);
  assert.deepEqual(C.latestOwn(beside, "ana", "kos").map((o) => o.sop), ["a"]);
});

test("ownInForce: every own object of a set that nothing of the same person's names, tombstones left out", () => {
  const m = meta(["S", [
    inst("a", 1, marker("ana", "gsps:X", "2026-12-12T12:00:00Z")),
    inst("b", 2, marker("ana", "gsps:X", "2026-12-12T10:00:00Z", { supersedes: ["a"] })),
    inst("c", 3, marker("ana", "gsps:X", "2026-12-12T09:00:00Z")),
    inst("d", 4, marker("ana", "gsps:X", "2026-12-12T13:00:00Z", { empty: true, supersedes: ["q"] })),
    inst("e", 5, marker("bob", "gsps:X", "2026-12-12T13:00:00Z", { supersedes: ["c"] })),
  ]]);
  assert.deepEqual(C.ownInForce(m, "ANA", "gsps:").map((o) => o.sop), ["b", "c"]);
  assert.deepEqual(C.ownInForce(m, "bob", "gsps:").map((o) => o.sop), ["e"]);
});

test("seriesUidFor and nextInstanceNumber", () => {
  const m = meta(["S", [inst("a", 3, marker("ana", "gsps:X", "2026-12-12T10:00:00Z"))]], ["T", [{ SOPInstanceUID: "z", InstanceNumber: 9 }]]);
  assert.equal(C.seriesUidFor(m, "measurements"), "S");
  assert.equal(C.seriesUidFor(m, "gsps"), "S");
  assert.equal(C.seriesUidFor(m, "kos"), null);
  assert.equal(C.nextInstanceNumber(m, "S"), 4);
  assert.equal(C.nextInstanceNumber(m, "nope"), 1);
});

test("latestOwn returns every object of the newest save of a set (a series split into presentation groups)", () => {
  const rec = (saveId) => ({ vr: "UT", Value: JSON.stringify({ v: 1, saveId, measurements: [] }) });
  const withRec = (i, saveId) => ({ ...i, "00992010": rec(saveId) });
  const m = meta(["S", [
    withRec(inst("old", 1, marker("ana", "gsps:X", "2026-12-12T10:00:00Z")), "s1"),
    withRec(inst("a", 2, marker("ana", "gsps:X", "2026-12-12T11:00:00Z")), "s2"),
    withRec(inst("b", 3, marker("ana", "gsps:X", "2026-12-12T11:00:00Z")), "s2"),
    withRec(inst("c", 4, marker("ana", "gsps:Y", "2026-12-12T09:00:00Z")), "s0"),
  ]]);
  const r = C.latestOwn(m, "ana", "gsps:");
  assert.deepEqual(r.map((x) => x.sop).sort(), ["a", "b", "c"]);
  assert.deepEqual(r.filter((x) => x.set === "gsps:X").map((x) => x.records.saveId), ["s2", "s2"]);
});

test("studyFacts keeps a valid TimezoneOffsetFromUTC; baseDataset writes it and its own dates in it, else local time and none", () => {
  const before = process.env.TZ;
  process.env.TZ = "America/Chicago"; // local time differs from UTC
  try {
    const now = new Date("2026-12-12T03:30:00Z"); // 2026-12-11 21:30 in Chicago, 2026-12-12 05:30 at +0200
    const base = { StudyInstanceUID: "1.2.3", StudyDate: "20261211", StudyTime: "210000" };
    const series = { modality: "PR", description: "x", number: 1 };
    const make = (m) => C.baseDataset({ facts: C.studyFacts(m), sopClass: C.SOP_CLASS.GSPS, sopInstanceUid: "1.2.3.4", seriesInstanceUid: "1.2.3.5", series, instanceNumber: 1, now });
    const zoned = make({ ...base, TimezoneOffsetFromUTC: "+0200" });
    assert.deepEqual([zoned["00080201"].Value[0], zoned["00080012"].Value[0], zoned["00080013"].Value[0]], ["+0200", "20261212", "053000"]);
    assert.equal(zoned["00080020"].Value[0], "20261211", "StudyDate copied as is");
    const local = make(base);
    assert.equal(local["00080201"], undefined);
    assert.deepEqual([local["00080012"].Value[0], local["00080013"].Value[0], local["00080021"].Value[0]], ["20261211", "213000", "20261211"]);
    for (const bad of ["0200", "+2500", "+14:00", "-1300", ""]) assert.equal(make({ ...base, TimezoneOffsetFromUTC: bad })["00080201"], undefined, bad);
    assert.equal(C.tzOffsetOf("+1400"), "+1400");
    assert.equal(C.tzOffsetOf("-1200"), "-1200");
  } finally {
    if (before === undefined) delete process.env.TZ;
    else process.env.TZ = before;
  }
});

test("the performed procedure step: empty where a series module has it as type 2, left out where an empty one isn't allowed", () => {
  const tagOf = (series) => C.baseDataset({ facts: { studyUid: "2.25.1", values: {} }, sopClass: "2.25.2", sopInstanceUid: "2.25.3", seriesInstanceUid: "2.25.4", series, instanceNumber: 1, now: new Date(0) })["00081111"];
  for (const name of ["seg", "surface", "rtstruct", "ann"]) assert.equal(tagOf(C.SERIES[name]), undefined, name);
  for (const name of ["sr", "slideSr", "kos"]) assert.deepEqual(tagOf(C.SERIES[name]), { vr: "SQ" }, name);
});

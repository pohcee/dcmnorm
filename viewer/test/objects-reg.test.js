// The Spatial Registration builder (src/core/objects/reg.js): a stored frame-pair registration built through dcmnorm-wasm's
// writeSpatialRegistration, encoded, read back; the user's marker makes a second save of the pair supersede the first.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { expectStudyClock, withTz } = require("./study-clock.js");

globalThis.DVPrivateTags = require("../src/viewer/private-tags.js");
(globalThis.DV = globalThis.DV || {}).supersededSopUids = require("../src/viewer/study-store.js").supersededSopUids;
const { frParseSpatialRegistration } = require("../src/viewer/frame-registry.js");

let F, E, C, R, wasm;

test.before(async () => {
  F = await import("./fixtures.mjs");
  E = await import("../src/core/objects/encode.js");
  C = await import("../src/core/objects/common.js");
  R = await import("../src/core/objects/reg.js");
  wasm = await F.loadWasm();
  await E.initObjects(wasm);
});

const CT = "1.2.840.10008.5.1.4.1.1.2";
const STUDY = "2.25.3001";
const FIXED_FOR = "2.25.111";
const MOVING_FOR = "2.25.222";
const NOW = new Date("2026-12-12T10:00:00Z");

const facts = () => ({
  studyUid: STUDY,
  values: { "00100010": "Müller^Jörg", "00100020": "SYN-REG", "00080020": "20260101", "00081030": "CT a\\b" },
});
const record = (dx = 12.5) => ({
  id: "local-reg-1",
  version: 1,
  fixed: { studyUid: STUDY, seriesUid: "2.25.5001", forUid: FIXED_FOR },
  moving: { studyUid: STUDY, seriesUid: "2.25.6001", forUid: MOVING_FOR },
  matrix: [1, 0, 0, dx, 0, 1, 0, -3, 0, 0, 1, 7, 0, 0, 0, 1],
  source: "manual",
});
const fixedInstances = [{ sopClassUid: CT, sopInstanceUid: "2.25.5001001" }];
const movingInstances = [{ sopClassUid: CT, sopInstanceUid: "2.25.6001001" }];
const imageSeries = () => [
  { SeriesInstanceUID: "2.25.5001", instances: [{ SOPInstanceUID: "2.25.5001001", SOPClassUID: CT }] },
  { SeriesInstanceUID: "2.25.6001", instances: [{ SOPInstanceUID: "2.25.6001001", SOPClassUID: CT }] },
];

const flat = (obj) => JSON.parse(wasm.readJson(E.encodeObject(obj).bytes));
const withReg = (metadata, obj, instance) => {
  const series = metadata.series.find((s) => s.SeriesInstanceUID === obj.seriesInstanceUid);
  if (series) series.instances.push(instance);
  else metadata.series.push({ SeriesInstanceUID: obj.seriesInstanceUid, instances: [instance] });
  return metadata;
};

test("a registration record becomes a REG with the study facts, series 9908, the creator and the pair's marker", () => {
  const metadata = { series: imageSeries() };
  const reg = R.buildRegistration({ facts: facts(), metadata, record: record(), fixedInstances, movingInstances, by: "Ana", user: "ana", supersedes: [], now: NOW });
  assert.equal(reg.kind, "reg");
  assert.ok(/^2\.25\.\d+$/.test(reg.sopInstanceUid) && /^2\.25\.\d+$/.test(reg.seriesInstanceUid));
  const j = flat(reg);
  assert.equal(j.SOPClassUID, C.SOP_CLASS.REG);
  assert.equal(j.Modality, "REG");
  assert.equal(j.SOPInstanceUID, reg.sopInstanceUid);
  assert.equal(j.SeriesInstanceUID, reg.seriesInstanceUid);
  assert.equal(Number(j.SeriesNumber), 9908);
  assert.equal(j.SeriesDescription, "Registration");
  assert.equal(j.ContentCreatorName, "Ana");
  assert.equal(j.Manufacturer, "dcmnorm");
  assert.equal(j.PatientName, "Müller^Jörg");
  assert.equal(j.PatientID, "SYN-REG");
  assert.equal(j.StudyDescription, "CT a/b");
  assert.equal(j.StudyInstanceUID, STUDY);
  assert.equal(j.FrameOfReferenceUID, FIXED_FOR);
  assert.equal(j.TimezoneOffsetFromUTC, undefined, "the source has none: local times, no offset");
  const marker = C.markerOf(j);
  assert.equal(marker.set, `reg:${MOVING_FOR}|${FIXED_FOR}`);
  assert.equal(marker.user, "ana");
  assert.deepEqual(marker.supersedes, []);
  assert.equal(marker.savedAt, NOW.toISOString());
  // The viewer reads it back as the pair's edge, moving -> fixed.
  const parsed = frParseSpatialRegistration(j);
  assert.equal(parsed.edges.length, 1);
  assert.equal(parsed.edges[0].moving, MOVING_FOR);
  assert.equal(parsed.edges[0].fixed, FIXED_FOR);
  assert.deepEqual(parsed.edges[0].matrix, record().matrix);
  // A rigid result is an automatic (image-content based) registration.
  const rigid = flat(R.buildRegistration({ facts: facts(), metadata, record: { ...record(), source: "rigid" }, fixedInstances, movingInstances, by: "Ana", user: "ana", now: NOW }));
  const code = (x) => x.RegistrationSequence[1].MatrixRegistrationSequence[0].RegistrationTypeCodeSequence[0].CodeValue;
  assert.equal(code(rigid), "125024");
  assert.equal(code(j), "125025");
});

test("a second save of the pair supersedes the first, in the same series; supersededSopUids hides the first", () => {
  const metadata = { series: imageSeries() };
  const first = R.buildRegistration({ facts: facts(), metadata, record: record(), fixedInstances, movingInstances, by: "Ana", user: "ana", now: NOW });
  withReg(metadata, first, { ...flat(first), SOPInstanceUID: first.sopInstanceUid });
  const own = C.latestOwn(metadata, "ana", `reg:${MOVING_FOR}|${FIXED_FOR}`);
  assert.deepEqual(own.map((o) => o.sop), [first.sopInstanceUid]);
  const later = new Date(NOW.getTime() + 60000);
  const second = R.buildRegistration({ facts: facts(), metadata, record: record(20), fixedInstances, movingInstances, by: "Ana", user: "ana", supersedes: [first.sopInstanceUid, first.sopInstanceUid, "2.25.999", "../x"], now: later });
  assert.equal(second.seriesInstanceUid, first.seriesInstanceUid);
  const j = flat(second);
  assert.equal(Number(j.InstanceNumber), 2);
  // Valid UIDs, once each, whether or not the study lists them (this session's last REG under a host source without addObjects).
  assert.deepEqual(C.markerOf(j).supersedes, [first.sopInstanceUid, "2.25.999"]);
  withReg(metadata, second, j);
  const hidden = globalThis.DV.supersededSopUids(metadata);
  assert.ok(hidden.has(first.sopInstanceUid));
  assert.ok(!hidden.has(second.sopInstanceUid));
  assert.deepEqual(C.latestOwn(metadata, "ana", "reg:").map((o) => o.sop), [second.sopInstanceUid]);
});

test("a side without a frame of reference, or a fixed series of another study, is refused", () => {
  const metadata = { series: imageSeries() };
  const args = { facts: facts(), metadata, fixedInstances, movingInstances, by: "Ana", user: "ana", now: NOW };
  assert.throws(() => R.buildRegistration({ ...args, record: { ...record(), moving: { ...record().moving, forUid: "series:2.25.6001" } } }), /frame of reference/);
  assert.throws(() => R.buildRegistration({ ...args, record: { ...record(), fixed: { ...record().fixed, studyUid: "2.25.9" } } }), /not of this study/);
});

test("dates and times: the marker's instant, in the source's TimezoneOffsetFromUTC (copied) when it has one, else local time with no offset", () => {
  const metadata = { series: imageSeries() };
  const args = { metadata, record: record(), fixedInstances, movingInstances, by: "Ana", user: "ana", now: NOW };
  const local = R.buildRegistration({ ...args, facts: facts() });
  expectStudyClock(local.dataset, NOW, "");
  const zoned = R.buildRegistration({ ...args, facts: withTz(facts(), "-0300") });
  expectStudyClock(zoned.dataset, NOW, "-0300");
  assert.equal(C.markerOf(flat(zoned)).savedAt, NOW.toISOString());
  assert.equal(flat(zoned).TimezoneOffsetFromUTC, "-0300");
});

test("dates and times: an older dcmnorm-wasm that ignores the date and time it is given (writes its own UTC now) is corrected", () => {
  const metadata = { series: imageSeries() };
  const args = { metadata, record: record(), fixedInstances, movingInstances, by: "Ana", user: "ana", now: NOW };
  const older = { writeSpatialRegistration: (spec) => wasm.writeSpatialRegistration(spec) };
  expectStudyClock(R.buildRegistration({ ...args, facts: facts(), wasmModule: older }).dataset, NOW, "");
  expectStudyClock(R.buildRegistration({ ...args, facts: withTz(facts(), "+0930"), wasmModule: older }).dataset, NOW, "+0930");
});

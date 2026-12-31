// Hanging Protocol objects (src/core/objects/hanging-protocol.js): a protocol through a real file and back, what its
// standard part says for another viewer, and a file of another maker with parts this viewer has nothing for.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const rules = require("../src/viewer/hanging-protocol.js");

let O, E, wasm;
test.before(async () => {
  const F = await import("./fixtures.mjs");
  O = await import("../src/core/objects/hanging-protocol.js");
  E = await import("../src/core/objects/encode.js");
  wasm = await F.loadWasm();
  await E.initObjects(wasm);
});

const bytesOf = (built) => E.encodeObject(built).bytes;
const read = (bytes) => JSON.parse(wasm.readJson(bytes, { format: "standard", keyStyle: "hex" }));
const roundTrip = (protocol, change = (dataset) => dataset) => {
  const dataset = read(bytesOf(O.buildHangingProtocol(protocol, { rules, now: new Date("2026-12-26T10:00:00Z") })));
  return { dataset, ...O.parseHangingProtocol(change(dataset), { rules }) };
};
// The file as another maker's would be: without the private block.
const standardOnly = (dataset) => Object.fromEntries(Object.entries(dataset).filter(([tag]) => !tag.startsWith("0099")));
const v = (item, tag) => (item[tag] || {}).Value;

const PET_CT_AND_SLIDE = {
  name: "PET/CT + slide – Übersicht", auto: true, link: true, layout: "2x2",
  studies: [{ modalities: ["CT", "PT"], bodyParts: [], descriptions: [] }, { modalities: ["SM"], bodyParts: [], descriptions: [] }],
  panes: [
    { study: "current", modality: "CT", view: "axial", linked: { group: "A" }, look: { window: { center: 40, width: 400, unit: "HU" } }, fuse: { modality: "PT", words: ["corrected"], look: { colormap: "hot-iron", opacity: 0.6 } } },
    { study: "current", modality: "CT", view: "3d", preset: "ct-bone", camera: "anterior", linked: { group: null } },
    { study: "current", modality: "PT", view: "coronal", linked: { group: "A" }, look: { slab: { mm: 20, projection: "mip" }, invert: true } },
    { study: "prior", modality: "SM", rank: 1, linked: { group: null } },
  ],
};

test("a protocol comes back from its file exactly, with nothing left out", () => {
  for (const protocol of [PET_CT_AND_SLIDE, ...rules.BUILTIN_PROTOCOLS]) {
    const { protocol: back, notes } = roundTrip(protocol);
    const { id, scope, enabled, ...kept } = protocol;
    assert.deepEqual(back, JSON.parse(JSON.stringify(kept)));
    assert.deepEqual(notes, []);
  }
});

test("the standard part has what the module requires, and names no patient or person", () => {
  const { dataset } = roundTrip(PET_CT_AND_SLIDE);
  assert.deepEqual(v(dataset, "00080016"), ["1.2.840.10008.5.1.4.38.1"]);
  for (const tag of ["00720002", "00720004", "00720006", "00720008", "0072000A", "0072000C", "00720014", "00720020", "00720200"]) {
    assert.ok(v(dataset, tag) && v(dataset, tag).length, tag);
  }
  for (const tag of ["0072000E", "00720102", "00720208"]) assert.ok(dataset[tag], tag);
  assert.deepEqual(Object.keys(dataset).filter((tag) => tag.startsWith("0010") || tag.startsWith("0020")), []);
  assert.deepEqual(v(dataset, "0072000C").map((item) => v(item, "00080060")[0]), ["CT", "PT", "SM"]);
  assert.deepEqual(v(dataset, "00720014"), [1]);
  const sets = v(dataset, "00720200");
  assert.deepEqual(sets.map((set) => v(set, "00720032")[0]), [1, 1, 1, 2]);
  assert.deepEqual(v(v(sets[1], "00720300")[0], "00720108"), [0.5, 1, 1, 0.5], "upper left, lower right, from the lower left corner");
  assert.deepEqual(v(sets[0], "00720702"), ["SOFT_TISSUE"]);
  assert.deepEqual(v(sets[2], "00720510"), ["SLAB"]);
  assert.deepEqual(v(sets[2], "00720512"), [20]);
  assert.deepEqual(v(v(dataset, "00720210")[0], "00720212"), [1, 3]);
});

test("without the private block, the standard part alone hangs the same series in the same places", () => {
  const { protocol } = roundTrip(PET_CT_AND_SLIDE, standardOnly);
  assert.deepEqual(protocol.studies, [{ modalities: ["CT", "PT"] }, { modalities: ["SM"] }]);
  assert.equal(protocol.layout, "2x2");
  assert.equal(protocol.link, true);
  assert.deepEqual(protocol.panes.map((pane) => [pane.study, pane.modality, pane.view]), [
    ["current", "CT", "axial"], ["current", "CT", "3d"], ["current", "PT", "coronal"], ["prior", "SM", undefined],
  ]);
  assert.deepEqual(protocol.panes[0].fuse, { modality: "PT", look: { colormap: "hot-iron" } });
  assert.deepEqual(protocol.panes[0].look, { window: { center: 40, width: 400, unit: "HU" } });
  assert.equal(protocol.panes[1].preset, "ct-bone");
  assert.deepEqual(protocol.panes.map((pane) => pane.linked.group), ["A", null, "A", null]);
});

test("mammography keeps its two screens, orientation and justification in the standard part", () => {
  const mg = rules.BUILTIN_PROTOCOLS.find((protocol) => protocol.id === "builtin:mg");
  const { protocol, notes } = roundTrip(mg, standardOnly);
  assert.deepEqual(notes, []);
  assert.deepEqual(protocol.screens, [{ layout: "2x2" }, { layout: "2x2" }]);
  assert.deepEqual(protocol.match.modalities, ["MG"]);
  assert.equal(protocol.panes.length, 8);
  assert.deepEqual(protocol.panes[0], { laterality: "R", viewPosition: "CC", modality: "MG", study: "current", display: { orient: ["P", "L"], align: ["P"] } });
  assert.deepEqual([protocol.panes[7].study, protocol.panes[7].screen, protocol.panes[7].laterality, protocol.panes[7].viewPosition], ["prior", 1, "L", "MLO"]);
});

test("the prior and the baseline are the first and the oldest prior in the standard part; an overlay of another study isn't in it", () => {
  const baseline = rules.BUILTIN_PROTOCOLS.find((protocol) => protocol.id === "builtin:mg-baseline");
  const { protocol, notes, dataset } = roundTrip(baseline, standardOnly);
  assert.deepEqual(notes, []);
  assert.deepEqual(v(dataset, "00720014"), [2]);
  assert.deepEqual(v(dataset, "00720020").slice(1).map((set) => v(v(set, "00720030")[0], "0072003C")), [[1, 1], [-1, -1]]);
  assert.deepEqual(protocol.studies, baseline.studies);
  assert.deepEqual(protocol.panes.map((pane) => [pane.study, pane.screen || 0]), baseline.panes.map((pane) => [pane.study, pane.screen || 0]));

  const over = { name: "Prior PET", layout: "1x1", studies: [{ modalities: ["CT"] }], panes: [{ study: "current", modality: "CT", fuse: { modality: "PT", study: "prior" } }] };
  assert.deepEqual(roundTrip(over).protocol.panes, over.panes);
  assert.deepEqual(roundTrip(over, standardOnly).protocol.panes, [{ study: "current", modality: "CT" }]);
});

// ---- A file of another maker ----

const el = (vr, ...Value) => ({ vr, Value });
const seq = (...Value) => ({ vr: "SQ", Value });
const box = (...at) => seq({ "00720302": el("US", 1), "00720108": el("FD", ...at), "00720304": el("CS", "STACK") });
const only = (tag, vr, valueTag, ...values) => ({ "00720026": el("AT", tag), "00720050": el("CS", vr), [valueTag]: el(vr, ...values), "00720028": el("US", 1), "00720406": el("CS", "MEMBER_OF") });
const foreign = (more = {}) => ({
  "00020002": el("UI", "1.2.840.10008.5.1.4.38.1"), "00020003": el("UI", "2.25.77"),
  "00080016": el("UI", "1.2.840.10008.5.1.4.38.1"), "00080018": el("UI", "2.25.77"),
  "00720002": el("SH", "CHESTCT"), "00720004": el("LO", "Chest CT with prior"), "00720006": el("CS", "MANUFACTURER"), "00720008": el("LO", "Another maker"),
  "0072000A": el("DT", "20200101"),
  "0072000C": seq({ "00080060": el("CS", "CT"), "00082218": seq({ "00080100": el("SH", "51185008"), "00080102": el("SH", "SCT"), "00080104": el("LO", "Chest") }), "00200060": { vr: "CS" }, "00081032": seq({ "00080100": el("SH", "1"), "00080102": el("SH", "99X"), "00080104": el("LO", "CT chest") }) }),
  "00720014": el("US", 2),
  "00720020": seq({
    "00720022": seq({ "00720024": el("CS", "MATCH"), ...only("00080060", "CS", "00720062", "CT") }),
    "00720030": seq(
      { "00720032": el("US", 1), "00720034": el("CS", "RELATIVE_TIME"), "00720038": el("US", 0, 0), "0072003A": el("CS", "SECONDS") },
      { "00720032": el("US", 2), "00720034": el("CS", "ABSTRACT_PRIOR"), "0072003C": el("SS", 1, 1) },
      { "00720032": el("US", 3), "00720034": el("CS", "ABSTRACT_PRIOR"), "0072003C": el("SS", 2, 2) },
    ),
  }),
  "00720200": seq(
    { "00720202": el("US", 1), "00720204": el("US", 1), "00720032": el("US", 1), "00720300": box(0, 1, 0.5, 0), "00720702": el("CS", "LUNG"),
      "00720400": seq(only("0008103E", "LO", "00720066", "LUNG 1.0"), { ...only("00180050", "DS", "00720072", 1, 3), "00720406": el("CS", "RANGE_INCL") }),
      "00720600": seq({ "00720026": el("AT", "00200013"), "00720028": el("US", 1), "00720604": el("CS", "INCREASING") }) },
    { "00720202": el("US", 2), "00720204": el("US", 1), "00720032": el("US", 2), "00720300": box(0.5, 1, 1, 0.5), "00720702": el("CS", "POST_FOSSA"),
      "00720400": { vr: "SQ" }, "00720600": { vr: "SQ" } },
    { "00720202": el("US", 3), "00720204": el("US", 1), "00720032": el("US", 3), "00720300": box(0.5, 0.5, 1, 0), "00720400": { vr: "SQ" }, "00720600": { vr: "SQ" } },
    { "00720202": el("US", 4), "00720204": el("US", 2), "00720032": el("US", 1), "00720300": box(0, 1, 1, 0), "00720400": { vr: "SQ" }, "00720600": { vr: "SQ" } },
  ),
  "00720210": seq({ "00720212": el("US", 1, 2) }),
  ...more,
});
const fromFile = (dataset) => O.parseHangingProtocol(read(wasm.writeJson(JSON.stringify(dataset), { format: "standard" })), { rules });

test("a file of another maker hangs, and what isn't used is listed", () => {
  const { protocol, notes } = fromFile(foreign());
  assert.equal(protocol.name, "Chest CT with prior");
  assert.deepEqual(protocol.match, { modalities: ["CT"], bodyParts: ["CHEST"] });
  assert.deepEqual(protocol.studies, [{ modalities: ["CT"], bodyParts: ["CHEST"] }, { prior: 1 }, { prior: 2 }]);
  assert.equal(protocol.layout, "2x2");
  assert.deepEqual(protocol.panes, [
    { modality: "CT", descriptions: ["LUNG 1.0"], study: "current", look: { window: { center: -600, width: 1500, unit: "HU" } }, linked: { group: "A" } },
    { modality: "CT", study: "prior", linked: { group: "A" } },
    { study: "current", blank: true },
    { modality: "CT", study: "third", linked: { group: null } },
  ]);
  assert.deepEqual(notes.map(({ code, pane, what }) => [code, pane, what].filter((x) => x !== undefined).join(" ")).sort(), [
    "layout", "rule 1 Slice Thickness", "rule Procedure Code", "shown 2 POST_FOSSA", "steps 2",
  ]);
  // It hangs: the lung series and the prior's CT.
  const series = (seriesDescription) => ({ modality: "CT", seriesDescription, seriesInstanceUID: seriesDescription, instances: new Array(50).fill({}), imageCount: 50 });
  const plan = rules.planHanging({ protocol, current: { studyUid: "1", seriesList: [series("SOFT 5.0"), series("LUNG 1.0")] }, prior: { studyUid: "2", seriesList: [series("SOFT 5.0")] }, paneCount: 4 });
  const hung = plan.assignments || plan;
  assert.deepEqual([hung[0].study, hung[0].seriesIndex, hung[1].study, hung[1].seriesIndex], ["current", 1, "prior", 0]);
});

test("rules that have to hold together, and a pane for several modalities, are never read as less strict without a word", () => {
  const shown = (...rules) => {
    const file = foreign();
    file["00720200"].Value[0]["00720400"] = seq(...rules);
    return fromFile(file);
  };
  const said = ({ notes }) => notes.filter((n) => n.pane === 1 && n.code === "rule").map((n) => n.what);
  const both = shown(only("0008103E", "LO", "00720066", "AXIAL"), only("0008103E", "LO", "00720066", "LUNG"));
  assert.deepEqual(both.protocol.panes[0].descriptions, ["AXIAL"]);
  assert.deepEqual(said(both), ["Series Description"]);
  const anyOf = foreign({});
  anyOf["00720020"].Value[0]["00720022"] = seq({ "00720024": el("CS", "MATCH"), ...only("00080060", "CS", "00720062", "CT", "MR") });
  const several = fromFile(anyOf);
  assert.equal(several.protocol.panes[0].modality, undefined);
  assert.deepEqual(said(several).filter((what) => /Modality/.test(what)), ["Modality CT, MR"]);
});

test("a file that is no hanging protocol, or shows nothing, is refused with a code", () => {
  assert.throws(() => fromFile(foreign({ "00080016": el("UI", "1.2.840.10008.5.1.4.1.1.2") })), { code: "not-a-protocol" });
  assert.throws(() => fromFile(foreign({ "00720200": { vr: "SQ" } })), { code: "no-panes" });
  assert.throws(() => O.buildHangingProtocol({ name: "x", layout: "9x9", panes: [] }, { rules }), { code: "invalid_protocol" });
});

test("a damaged private block, or one with members we don't know, gives way to the standard part", () => {
  const damage = (value) => (dataset) => ({ ...dataset, "00992012": { vr: "UT", Value: [value] } });
  for (const value of ["{", "null", JSON.stringify({ v: 1, protocol: { name: "x", layout: "1x1", panes: [{ study: "current", danger: 1 }] } })]) {
    const { protocol } = roundTrip(PET_CT_AND_SLIDE, damage(value));
    assert.equal(protocol.name, PET_CT_AND_SLIDE.name);
    assert.equal(protocol.panes.length, 4);
  }
});

test("what becomes of empty panes: kept only where the file says so, by its own words or, of another product, the standard's", () => {
  const { id, scope, enabled, ...mr } = JSON.parse(JSON.stringify(rules.BUILTIN_PROTOCOLS.find((p) => p.id === "builtin:mr")));
  const written = (protocol) => v(roundTrip(protocol).dataset, "00720208");
  assert.deepEqual(written(mr), ["ADAPT_LAYOUT"]);
  assert.deepEqual(written({ ...mr, emptyPanes: "keep" }), ["MAINTAIN_LAYOUT"]);
  assert.equal(roundTrip({ ...mr, emptyPanes: "keep" }).protocol.emptyPanes, "keep");
  assert.equal(roundTrip({ ...mr, emptyPanes: "keep" }, standardOnly).protocol.emptyPanes, "keep");
  assert.equal("emptyPanes" in roundTrip(mr, standardOnly).protocol, false);
  // A file of a version before there was a choice: every one says MAINTAIN_LAYOUT, and its protocol doesn't.
  const before = (dataset) => ({ ...dataset, "00720208": { vr: "CS", Value: ["MAINTAIN_LAYOUT"] } });
  assert.equal("emptyPanes" in roundTrip(mr, before).protocol, false);
});

test("which priors count comes back whole, for each of its options; the standard has no words for it", () => {
  const { id, scope, enabled, ...xr } = JSON.parse(JSON.stringify(rules.BUILTIN_PROTOCOLS.find((p) => p.id === "builtin:xr")));
  const each = Object.entries(rules.HP_PRIORS).flatMap(([key, values]) => values.map((value) => ({ [key]: value })));
  const all = { bodyPart: "same", laterality: "any", modality: "any", unknown: "hide", maxYears: 2.5 };
  for (const priors of [...each, { maxYears: 3 }, all]) assert.deepEqual(roundTrip({ ...xr, priors }).protocol.priors, priors);
  assert.equal("priors" in roundTrip(xr).protocol, false);
  assert.equal("priors" in roundTrip({ ...xr, priors: all }, standardOnly).protocol, false);
});

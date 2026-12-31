"use strict";
// No pane is left blank that a study has nothing for: which protocol hangs (chooseProtocol), and the main grid without the
// panes that stay empty (dropEmptyPanes), both in src/viewer/hanging-protocol.js.
const test = require("node:test");
const assert = require("node:assert/strict");
const HP = require("../src/viewer/hanging-protocol.js");
const HS = require("../src/viewer/hanging-save.js");

const AXIAL = [1, 0, 0, 0, 1, 0];
const mr = (description, images = 20) => ({ seriesInstanceUID: `1.${description}`, modality: "MR", seriesDescription: description, imageCount: images, parallelStack: true, imageOrientation: AXIAL });
const ct = (description, images = 100) => ({ ...mr(description, images), modality: "CT" });
const mg = (laterality, viewPosition) => ({ seriesInstanceUID: `1.${laterality}${viewPosition}`, modality: "MG", seriesDescription: `${laterality} ${viewPosition}`, laterality, viewPosition, imageCount: 1 });
const VIEWS = [mg("R", "CC"), mg("L", "CC"), mg("R", "MLO"), mg("L", "MLO")];
const builtin = (id) => HP.BUILTIN_PROTOCOLS.find((p) => p.id === id);
const study = (studyUid, seriesList) => ({ studyUid, seriesList });
const KNOWN = { current: true, prior: true, third: true, fourth: true };

const hang = (seriesList, { prior = null, sectionCount = 1, complete = KNOWN } = {}) => (protocol) => HP.planSections({
  protocol, sectionCount, current: study("1", seriesList), prior: prior === "pending" ? prior : prior && study("2", prior), currentOnMain: true, complete,
});
// What the main window shows: its layout, and the series of each pane ("" for an empty one, "?" for one that waits).
function shown(protocol, seriesList, options = {}) {
  const hung = hang(seriesList, options)(protocol);
  const { layout, kept } = HP.dropEmptyPanes(hung.fit, hung.sections[0]);
  const name = (cell) => {
    if (cell && (cell.pending || cell.waiting)) return "?";
    if (!cell || !Number.isInteger(cell.seriesIndex)) return "";
    return (cell.study === "current" ? seriesList : options.prior)[cell.seriesIndex].seriesDescription + (cell.study === "current" ? "" : "*");
  };
  return [layout, ...kept.map((i) => name(i == null ? null : hung.sections[0][i]))].join(" | ");
}
const own = (id, panes, more = {}) => ({ id, name: id, scope: "personal", enabled: true, auto: true, match: { modalities: ["MR"] }, layout: "2x2", link: false, panes, ...more });
const named = (...words) => words.map((word) => ({ study: "current", modality: "MR", descriptions: [word] }));
const choose = (protocols, seriesList, options = {}) => HP.chooseProtocol(
  { studyInstanceUID: "1", modalities: [...new Set(seriesList.map((s) => s.modality))], bodyParts: [] }, protocols, [], hang(seriesList, options), options.complete ? options.complete.current : true,
).id;

test("without a prior the built-in layouts have as many panes as the study fills", () => {
  assert.equal(shown(builtin("builtin:ct"), [ct("A")]), "1x1 | A");
  assert.equal(shown(builtin("builtin:ct"), [ct("A", 200), ct("B")]), "1x2 | A | B");
  assert.equal(shown(builtin("builtin:mr"), ["A", "B", "C"].map((d) => mr(d))), "1x3 | A | B | C");
  assert.equal(shown(builtin("builtin:mr"), ["A", "B"].map((d) => mr(d))), "1x2 | A | B");
  assert.equal(shown(builtin("builtin:mg"), VIEWS), "1x4 | R CC | L CC | R MLO | L MLO");
});

test("with a prior the layouts are what they were", () => {
  assert.equal(shown(builtin("builtin:ct"), [ct("A")], { prior: [ct("A")] }), "1x2 | A | A*");
  assert.equal(shown(builtin("builtin:mg"), VIEWS, { prior: VIEWS }), "2x4 | R CC* | L CC* | R MLO* | L MLO* | R CC | L CC | R MLO | L MLO");
});

test("a prior stays above its own view: with other gaps between them the panes aren't moved together", () => {
  assert.equal(shown(builtin("builtin:mg"), VIEWS, { prior: VIEWS.slice(0, 2) }), "2x4 | R CC* | L CC* |  |  | R CC | L CC | R MLO | L MLO");
  assert.equal(shown(builtin("builtin:mg"), VIEWS.slice(0, 2), { prior: VIEWS.slice(0, 2) }), "2x2 | R CC* | L CC* | R CC | L CC");
  assert.equal(shown(builtin("builtin:mr"), [mr("A"), mr("B")], { prior: [mr("A")] }), "1x3 | A | B | A*");
});

test("never dropped: what is still to come, what is empty on purpose, and all of a protocol that keeps its empty panes", () => {
  assert.equal(shown(builtin("builtin:ct"), [ct("A")], { prior: "pending" }), "1x2 | A | ?");
  assert.equal(shown(own("p", [{ study: "current" }, { study: "current", blank: true }], { layout: "1x2" }), [mr("A")]), "1x2 | A | ");
  assert.equal(shown({ ...builtin("builtin:mr"), emptyPanes: "keep" }, [mr("A")]), "2x2 | A |  |  | ");
  assert.equal(shown({ ...builtin("builtin:mr"), emptyPanes: "drop" }, [mr("A")]), "1x1 | A");
});

test("where no layout has just as many panes, the one with the fewest left over", () => {
  const nine = own("nine", Array.from({ length: 9 }, () => ({ study: "current" })), { layout: "3x3" });
  assert.equal(shown(nine, ["A", "B", "C", "D", "E"].map((d) => mr(d))), "2x3 | A | B | C | D | E | ");
  assert.equal(shown(nine, ["A", "B", "C", "D"].map((d) => mr(d))), "2x2 | A | B | C | D");
});

test("only the page's own screen is laid out again", () => {
  const hung = hang([ct("A")], { sectionCount: 2 })(builtin("builtin:ct"));
  assert.equal(HP.dropEmptyPanes(hung.fit, hung.sections[0]).layout, "1x1");
  assert.equal(hung.fit.sections.length, 2);
});

test("the first choice hangs when the study fills it as it asks, whatever another one shows", () => {
  const first = own("first", named("T1", "T2"), { layout: "1x2" });
  const more = own("more", named("T1", "T2", "FLAIR"), { order: 5 });
  assert.equal(choose([first, more], ["T1", "T2", "FLAIR"].map((d) => mr(d))), "first");
});

test("otherwise the one with the most panes that got the series they name", () => {
  const list = ["T1", "T2", "FLAIR"].map((d) => mr(d));
  const spine = own("spine", named("SAG STIR", "T1", "TSE"));
  const brain = own("brain", named("T1", "T2", "FLAIR"), { order: 5 });
  assert.equal(choose([spine, brain], list), "brain");
  // The same study by the same protocols in the other order.
  assert.equal(choose([{ ...spine, order: 9 }, brain], list), "brain");
});

test("panes for the first series are filled by any study: they count as shown, not as matched", () => {
  const list = ["T1", "T2", "X", "Y"].map((d) => mr(d));
  const any = own("any", [0, 1, 2, 3].map((rank) => ({ study: "current", rank })), { order: 5 });
  assert.equal(choose([own("two of three", named("T1", "T2", "DWI"), { layout: "1x3" }), any], list), "two of three");
  assert.equal(choose([own("none", named("DWI", "ADC"), { layout: "1x2" }), any], list), "any");
});

test("a scope goes before the next, though the next would fill more", () => {
  const mine = own("mine", named("DWI", "ADC"), { layout: "1x2" });
  const org = own("org", named("T1", "T2"), { scope: "org", layout: "1x2" });
  assert.equal(choose([org, mine], [mr("T1"), mr("T2")]), "mine");
  assert.equal(choose([own("empty", [{ study: "current", blank: true }], { layout: "1x1" }), org], [mr("T1"), mr("T2")]), "org");
});

test("a pane that follows another counts as matched with the prior's series that belongs to it, not with another one", () => {
  const list = [mg("R", "CC"), mg("R", "MLO")];
  const rcc = { study: "current", modality: "MG", laterality: "R", viewPosition: "CC" };
  const rmlo = { ...rcc, viewPosition: "MLO" };
  const mgOwn = (id, panes, order) => own(id, panes, { match: { modalities: ["MG"] }, layout: "1x3", order });
  const cc = mgOwn("cc", [rcc, { study: "prior", sameAsPane: 0 }, { ...rcc, laterality: "L" }], 1);
  const mlo = mgOwn("mlo", [rmlo, { study: "prior", sameAsPane: 0 }, { ...rmlo, laterality: "L" }], 2);
  assert.equal(choose([cc, mlo], list, { prior: [mg("R", "CC")] }), "cc");
  assert.equal(choose([cc, mlo], list, { prior: [mg("R", "MLO")] }), "mlo");
  const { fit, plan } = hang(list, { prior: [mg("R", "MLO")] })(cc);
  assert.deepEqual(HP.hangingFill({ fit, plan }), { isAsAsked: false, matched: 1, shown: 3 });
});

test("what is still to come counts as there", () => {
  const list = [mr("T1")];
  const first = own("first", [...named("T1", "T2"), { study: "prior", sameAsPane: 0 }]);
  const other = own("other", named("T1"), { layout: "1x1", order: 5 });
  assert.equal(choose([first, other], list, { complete: { ...KNOWN, current: false }, prior: "pending" }), "first");
  assert.equal(choose([own("prior", [...named("T1"), { study: "prior", sameAsPane: 0 }], { layout: "1x2" }), other], list, { prior: "pending" }), "prior");
});

test("a CT of one series without a prior is still hung by CT / PET, on one pane", () => {
  assert.equal(choose([], [ct("A")]), "builtin:ct");
});

test("a pane for a prior that this patient hasn't is saved with the protocol", () => {
  const list = [mr("AX T1"), mr("AX T2")];
  const summary = { studyInstanceUID: "1", studyDate: "20260101", modalities: ["MR"], bodyParts: [] };
  const draft = HS.draftOf({
    open: "1", studies: [{ uid: "1", seriesList: list, summary }], related: [], layout: "1x3", link: false,
    panes: [{ studyUid: "1", seriesIndex: 0 }, { studyUid: "1", seriesIndex: 1 }, { absent: { study: "prior", sameAsPane: 0 } }],
  });
  const protocol = HS.protocolOf(draft, { name: "Mine", emptyPanes: "keep" });
  assert.deepEqual(protocol.panes[2], { study: "prior", sameAsPane: 0 });
  assert.equal(protocol.emptyPanes, "keep");
  assert.deepEqual(HS.replay(draft, protocol), ["", "", ""]);
  assert.match(HS.describe(draft, 2), /like pane 1 \(this patient has no prior\)/);
  assert.equal(HS.noteOf(draft, 2), "");
  draft.panes[0].on = false;
  assert.deepEqual(HS.protocolOf(draft, {}).panes[2], { study: "prior" });
  assert.equal("emptyPanes" in HS.protocolOf(draft, { emptyPanes: "drop" }), false);
});

test("another overlay than the one that a pane asks for isn't what the protocol asks for", () => {
  const pt = (description) => ({ ...mr(description), modality: "PT" });
  const fused = own("fused", [{ study: "current", modality: "CT", fuse: { modality: "PT", descriptions: ["corrected"] } }], { match: { modalities: ["CT"] }, layout: "1x1", order: 1 });
  const both = own("both", [{ study: "current", modality: "CT" }, { study: "current", modality: "PT" }], { match: { modalities: ["CT"] }, layout: "1x2", order: 2 });
  assert.equal(choose([fused, both], [ct("CT"), pt("PET corrected")]), "fused");
  assert.equal(choose([fused, both], [ct("CT"), pt("PET raw")]), "both");
});

test("the dropped pane of a prior still follows its pane, also one on another screen", () => {
  require("../src/viewer/hanging-controller.js");
  const { HangingController } = globalThis.DV;
  Object.assign(globalThis.DV, HP);
  const [t1, t2] = named("T1", "T2");
  const protocol = own("two", [{ ...t1, screen: 0 }, { study: "prior", sameAsPane: 2, screen: 0 }, { ...t2, screen: 1 }], { layout: "1x2", screens: [{ layout: "1x2" }, { layout: "1x1" }] });
  const { fit, sections } = hang([mr("T1"), mr("T2")], { sectionCount: 2 })(protocol);
  assert.deepEqual(fit.sections.map((s) => s.layout), ["1x2", "1x1"]);
  const kept = HP.dropEmptyPanes(fit, sections[0]);
  assert.equal(kept.layout, "1x1");
  const it = { protocol, fit, _full: sections[0], _kept: kept, grid: { layout: "1x1" } };
  const { layout, panes } = HangingController.prototype._withDropped.call(it, [{ screen: 0, seriesIndex: 0 }], { screen: 0 }, [{ layout: "1x1" }, { layout: "1x1" }]);
  assert.equal(layout, "1x2");
  assert.deepEqual(panes[1].absent, { study: "prior", sameAsPane: 2 });
});

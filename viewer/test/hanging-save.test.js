"use strict";
// A screen saved as a protocol for other studies too (src/viewer/hanging-save.js), and what the rules make of it
// (src/viewer/hanging-protocol.js): which studies it is for, the shortest rule of each pane, and that it hangs again on
// another patient's, whichever of the two studies is open.
const test = require("node:test");
const assert = require("node:assert/strict");
const HP = require("../src/viewer/hanging-protocol.js");
const HS = require("../src/viewer/hanging-save.js");

const AXIAL = "1\\0\\0\\0\\1\\0";
const CORONAL = "1\\0\\0\\0\\0\\-1";
const stack = (modality, seriesDescription, more = {}) => ({
  modality, seriesDescription, imageOrientation: AXIAL, parallelStack: true, imageCount: 100, imageType: "ORIGINAL\\PRIMARY\\AXIAL", ...more,
});
const slide = (seriesDescription) => ({ modality: "SM", seriesDescription, imageCount: 1, slide: {}, imageType: "ORIGINAL\\PRIMARY\\VOLUME\\NONE" });

const study = (uid, date, description, seriesList, more = {}) => ({
  uid, seriesList,
  summary: {
    studyInstanceUID: uid, studyDate: date, studyTime: "", studyDescription: description, description,
    modalities: [...new Set(seriesList.map((s) => s.modality))], bodyParts: [], ...more,
  },
});
const petCt = (uid, date, reverse = false) => {
  const list = [stack("CT", "CT WB 3.0 B30f"), stack("PT", "PET WB CORRECTED"), stack("CT", "CT THORAX 1.0 B70f", { imageCount: 60 })];
  return study(uid, date, "PET/CT WHOLE BODY", reverse ? list.reverse() : list);
};
const slides = (uid, date, names) => study(uid, date, "PATHOLOGY", names.map(slide));

function screenOf(open, others, panes, more = {}) {
  const studies = [open, ...others];
  return { open: open.uid, studies, related: studies.map((s) => s.summary), layout: "2x2", link: false, panes, ...more };
}

function hang(protocol, open, others) {
  const bound = HP.bindProtocol(protocol, open.summary, others.map((s) => s.summary));
  const companion = bound.companion && others.find((s) => s.uid === bound.companion.studyInstanceUID);
  const of = (s) => s && { studyUid: s.uid, seriesList: s.seriesList };
  return HP.planHanging({ protocol: bound.protocol, current: of(open), prior: of(companion) }).map((a) => (a.empty ? "empty" : `${a.studyUid} ${[open, ...others].find((s) => s.uid === a.studyUid).seriesList[a.seriesIndex].seriesDescription}${a.view ? ` ${a.view}` : ""}`));
}

const PET = petCt("1.1", "20260301");
const WSI = slides("1.2", "20260310", ["HE normal", "HE tumor left", "HE tumor right"]);
const DEMO = [
  { studyUid: "1.1", seriesIndex: 0, view: "coronal", look: { window: { center: 40, width: 400, unit: "HU" } }, fuse: { studyUid: "1.1", seriesIndex: 1, look: { colormap: "hot-iron", opacity: 0.6, window: { center: 4, width: 8, unit: "SUVbw" } } }, linked: { group: "B" } },
  { studyUid: "1.2", seriesIndex: 2 },
  { blank: true },
  { studyUid: "1.1", seriesIndex: 0, view: "3d", preset: "bone", camera: "left" },
];

test("a PET/CT and slides: a pair of studies, each pane by its shortest rule, with how it is shown", () => {
  const draft = HS.draftOf(screenOf(PET, [WSI], DEMO, { link: true }));
  assert.deepEqual(draft.rules, [{ modalities: ["CT", "PT"], bodyParts: [], descriptions: [] }, { modalities: ["SM"], bodyParts: [], descriptions: [] }]);
  const protocol = HS.protocolOf(draft, { name: "PET/CT and slides" });
  assert.deepEqual(protocol.studies, [{ modalities: ["CT", "PT"] }, { modalities: ["SM"] }]);
  assert.deepEqual(protocol.match, { modalities: ["CT", "PT"] });
  assert.deepEqual(protocol.panes, [
    { study: "current", modality: "CT", view: "coronal", fuse: { modality: "PT", look: DEMO[0].fuse.look }, look: DEMO[0].look, linked: { group: "B" } },
    { study: "prior", modality: "SM", descriptions: ["right"] },
    { study: "current", blank: true },
    { study: "current", modality: "CT", sameSeriesAs: 0, view: "3d", preset: "bone", camera: "left" },
  ]);
  // Its words are only numbers and codes: the largest CT, which is the first of them.
  assert.equal(HS.noteOf(draft, 0), "2 series fit; number 1 of them is used.");
  assert.equal(JSON.stringify(protocol).includes("1.1"), false, "no UID");
  assert.deepEqual(HS.replay(draft, protocol), ["", "", "", ""]);
});

test("the pair hangs from either study, for another patient, older or newer", () => {
  const protocol = HS.protocolOf(HS.draftOf(screenOf(PET, [WSI], DEMO)), { name: "x" });
  const same = ["1.1 CT WB 3.0 B30f coronal", "1.2 HE tumor right", "empty", "1.1 CT WB 3.0 B30f 3d"];
  assert.deepEqual(hang(protocol, PET, [WSI]), same);
  assert.deepEqual(hang(protocol, WSI, [PET]), same);
  const pet2 = petCt("2.1", "20270101", true);
  const wsi2 = slides("2.2", "20261201", ["HE normal", "HE tumor right", "HE tumor left"]);
  const other = ["2.1 CT WB 3.0 B30f coronal", "2.2 HE tumor right", "empty", "2.1 CT WB 3.0 B30f 3d"];
  assert.deepEqual(hang(protocol, pet2, [wsi2]), other);
  assert.deepEqual(hang(protocol, wsi2, [pet2]), other);
});

test("saved from the slides, it opens from the PET/CT too", () => {
  const protocol = HS.protocolOf(HS.draftOf(screenOf(WSI, [PET], DEMO)), { name: "x" });
  assert.deepEqual(protocol.studies, [{ modalities: ["SM"] }, { modalities: ["CT", "PT"] }]);
  assert.deepEqual(hang(protocol, PET, [WSI]), hang(protocol, WSI, [PET]));
});

test("a paired protocol applies by itself only with its other study there: the closest in date, whichever is older", () => {
  const protocol = { ...HS.protocolOf(HS.draftOf(screenOf(PET, [WSI], DEMO)), { name: "x" }), id: "p" };
  const own = { ...protocol, id: "ct", studies: undefined, match: { modalities: ["CT"], descriptions: ["body"] } };
  const pick = (open, related) => HP.selectProtocol(open, [own, protocol], related).id;
  assert.equal(pick(PET.summary, [WSI.summary]), "p", "before one of the same scope that fits better");
  assert.equal(pick(PET.summary, []), "ct");
  assert.equal(pick(PET.summary, null), "ct");
  assert.equal(pick(WSI.summary, [PET.summary]), "p");
  assert.equal(pick(WSI.summary, []), "builtin:default");
  const ct = study("1.3", "20260311", "CT CHEST", [stack("CT", "CHEST")]);
  assert.equal(pick(WSI.summary, [ct.summary]), "builtin:default", "a CT is no PET/CT");
  const rows = [petCt("1.4", "20200101"), petCt("1.5", "20260601"), petCt("1.6", "20260308"), petCt("1.7", "")].map((s) => s.summary);
  assert.equal(HP.bindProtocol(protocol, WSI.summary, rows).companion.studyInstanceUID, "1.6");
  assert.equal(HP.bindProtocol(protocol, WSI.summary, rows.slice(3)).companion.studyInstanceUID, "1.7");
  assert.equal(HP.bindProtocol(protocol, ct.summary, rows), null);
  const { matching, others } = HP.protocolCandidates(PET.summary, [protocol], []);
  assert.equal(matching.includes(protocol), false);
  assert.equal(others.includes(protocol), true, "it can still be chosen");
});

test("a paired protocol without its other study leaves those panes empty and says so, and isn't split over two screens", () => {
  const protocol = HS.protocolOf(HS.draftOf(screenOf(PET, [WSI], DEMO)), { name: "x" });
  const plan = HP.planHanging({ protocol, current: { studyUid: "1.1", seriesList: PET.seriesList }, prior: null });
  assert.deepEqual(plan.map((a) => (a.missing ? "missing" : a.empty ? "empty" : a.seriesIndex)), [0, "missing", "empty", 0]);
  const pair = { ...protocol, panes: protocol.panes.map(({ view, ...pane }) => pane) };
  const { sections } = HP.fitToStation({ protocol: pair, sectionCount: 2 });
  assert.deepEqual(sections[0], { layout: "2x2", panes: [0, 1, 2, 3] });
});

test("the shortest rule: a clue goes in only where it leaves fewer series", () => {
  const of = (list, index) => HS.selectorsFor(list, index, HP.rankDiagnosticSeries(list)).map((c) => [c.selector, c.count]);
  assert.deepEqual(of([stack("MR", "t1 axial")], 0), [[{ modality: "MR" }, 1]]);
  const mr = [
    stack("MR", "T1_SAG", { imageOrientation: "0\\1\\0\\0\\0\\-1" }), stack("MR", "T1_AX"), stack("MR", "T2_AX"), stack("MR", "T2 FLAIR AX"),
    stack("MR", "T1_AX", { imageType: "DERIVED\\SECONDARY\\ADC" }),
  ];
  assert.deepEqual(of(mr, 0).at(-1), [{ modality: "MR", plane: "sagittal" }, 1]);
  assert.deepEqual(of(mr, 3).at(-1)[0], { modality: "MR", plane: "axial", imageTypes: ["ORIGINAL"], descriptions: ["flair"] });
  assert.deepEqual(of(mr, 4).at(-1), [{ modality: "MR", plane: "axial", imageTypes: ["DERIVED"] }, 1]);
  const planes = [stack("CT", "A"), stack("CT", "B", { imageOrientation: CORONAL })];
  assert.deepEqual(of(planes, 1).at(-1), [{ modality: "CT", plane: "coronal" }, 1]);
  // Two that nothing tells apart: the place among them.
  assert.deepEqual(of([slide("HE"), slide("HE")], 1).at(-1), [{ modality: "SM", rank: 1 }, 2]);
  // Words that stand together, where neither alone does.
  const pairs = [slide("tumor left"), slide("tumor right"), slide("margin left")];
  assert.deepEqual(of(pairs, 0).at(-1), [{ modality: "SM", descriptions: ["tumor left"] }, 1]);
  // Never a date, a number, or a word of the patient's.
  const named = [stack("CT", "DOE 20260301"), stack("CT", "MAY 4711")];
  assert.deepEqual(HS.selectorsFor(named, 0, [0, 1], new Set(["doe"])).at(-1), { selector: { modality: "CT" }, count: 2 });
});

test("fewer slides than the one that was saved: the last that fits, after the panes that name theirs", () => {
  const two = slides("1.2", "20260310", ["HE", "HE"]);
  const screen = screenOf(two, [], [{ studyUid: "1.2", seriesIndex: 1 }, { studyUid: "1.2", seriesIndex: 0 }], { layout: "1x2" });
  const protocol = HS.protocolOf(HS.draftOf(screen), { name: "x" });
  assert.deepEqual(protocol.panes, [{ study: "current", modality: "SM", rank: 1 }, { study: "current", modality: "SM" }]);
  const one = slides("3.2", "20260310", ["HE"]);
  const plan = HP.planHanging({ protocol, current: { studyUid: "3.2", seriesList: one.seriesList }, prior: null });
  assert.deepEqual(plan, [{ empty: true }, { study: "current", studyUid: "3.2", seriesIndex: 0, matched: true }]);
  const three = slides("4.2", "20260310", ["A", "B", "C"]);
  const third = { ...protocol, panes: [{ study: "current", modality: "SM", rank: 5 }] };
  assert.equal(HP.planHanging({ protocol: third, current: { studyUid: "4.2", seriesList: three.seriesList } })[0].seriesIndex, 2);
});

test("one series in two panes, each with its own window: it hangs twice again", () => {
  const ct = study("5.1", "20260101", "CT CHEST", [stack("CT", "SOFT"), stack("CT", "LUNG", { imageCount: 50 })]);
  const lung = { window: { center: -600, width: 1500, unit: "HU" } };
  const screen = screenOf(ct, [], [{ studyUid: "5.1", seriesIndex: 0 }, { studyUid: "5.1", seriesIndex: 0, look: lung }], { layout: "1x2" });
  const protocol = HS.protocolOf(HS.draftOf(screen), { name: "x" });
  const plan = HP.planHanging({ protocol, current: { studyUid: "5.1", seriesList: ct.seriesList } });
  assert.deepEqual(plan.map((a) => [a.seriesIndex, a.look]), [[0, undefined], [0, lung]]);
  // On two screens the prior is hung like them, its panes with the same windows.
  const { protocol: fitted } = HP.fitToStation({ protocol, sectionCount: 2 });
  const prior = study("5.0", "20250101", "CT CHEST", ct.seriesList.slice().reverse());
  const both = HP.planHanging({ protocol: fitted, current: { studyUid: "5.1", seriesList: ct.seriesList }, prior: { studyUid: "5.0", seriesList: prior.seriesList } });
  assert.deepEqual(both.map((a) => [a.study, a.seriesIndex, a.look]), [["current", 0, undefined], ["current", 0, lung], ["prior", 1, undefined], ["prior", 1, lung]]);
});

test("an earlier study of the same kind is a prior, as before, and its panes follow the ones they are like", () => {
  const list = [stack("CT", "SOFT"), stack("CT", "LUNG", { imageCount: 50 })];
  const now = study("6.2", "20260101", "CT CHEST", list, { bodyParts: ["CHEST"] });
  const then = study("6.1", "20250101", "CT CHEST", list.slice().reverse(), { bodyParts: ["CHEST"] });
  const panes = [{ studyUid: "6.2", seriesIndex: 0 }, { studyUid: "6.2", seriesIndex: 1 }, { studyUid: "6.1", seriesIndex: 0, view: "coronal" }, { studyUid: "6.1", seriesIndex: 1 }];
  const draft = HS.draftOf(screenOf(now, [then], panes));
  const protocol = HS.protocolOf(draft, { name: "x" });
  assert.deepEqual(protocol.studies, [{ modalities: ["CT"], bodyParts: ["CHEST"] }]);
  assert.deepEqual(protocol.panes.slice(2), [{ study: "prior", sameAsPane: 1, view: "coronal" }, { study: "prior", sameAsPane: 0 }]);
  assert.deepEqual(HS.replay(draft, protocol), ["", "", "", ""]);
  // The older one open: the newer is still the one the protocol is for.
  const turned = HS.draftOf(screenOf(then, [now], panes));
  assert.deepEqual([turned.roles.current, turned.roles.prior, turned.roles.paired], ["6.2", "6.1", false]);
  // Another, newer study of that kind is there: what is on screen is not the latest prior but the oldest one.
  const nearer = study("6.15", "20250901", "CT CHEST", list, { bodyParts: ["CHEST"] });
  const screen = screenOf(now, [then], panes);
  const crowded = HS.draftOf({ ...screen, related: [...screen.related, nearer.summary] });
  const oldest = HS.protocolOf(crowded, { name: "x" });
  assert.deepEqual(oldest.studies[1], { prior: "oldest" });
  assert.deepEqual(HS.replay(crowded, oldest), ["", "", "", ""]);
  crowded.rules[1].prior = 1;
  assert.deepEqual(HS.replay(crowded, HS.protocolOf(crowded, { name: "x" })).map(Boolean), [false, false, true, true]);
});

test("the dialog's draft: a pane switched off is empty, a wider rule is marked where another series would be taken", () => {
  const draft = HS.draftOf(screenOf(WSI, [], [{ studyUid: "1.2", seriesIndex: 2, look: { invert: true } }, { studyUid: "1.2", seriesIndex: 0 }], { layout: "1x2" }));
  assert.equal(HS.describe(draft, 0), 'SM, with "right" in its description; inverted');
  draft.panes[0].choice = 0;
  assert.equal(HS.noteOf(draft, 0), "3 series fit; number 3 of them is used.");
  assert.equal(HS.replay(draft, HS.protocolOf(draft, { name: "x" }))[0], "");
  draft.panes[1].on = false;
  draft.panes[0].withLook = false;
  const protocol = HS.protocolOf(draft, { name: "x" });
  assert.deepEqual(protocol.panes, [{ study: "current", modality: "SM", rank: 2 }, { study: "current", blank: true }]);
  const other = { ...protocol, panes: [{ study: "current", modality: "SM" }, protocol.panes[1]] };
  assert.deepEqual(HS.replay(draft, other), ["Another series would be taken: HE normal", ""]);
});

test("a fifth study is saved as an empty pane, and said; the four with the most panes are kept", () => {
  const more = ["MR", "US", "DX"].map((modality, i) => study(`1.9${i}`, "20260401", modality, [stack(modality, "T1")]));
  const of = (uid) => ({ studyUid: uid, seriesIndex: 0 });
  const draft = HS.draftOf(screenOf(PET, [WSI, ...more], [of("1.1"), of("1.2"), of("1.92"), of("1.90"), of("1.91"), of("1.90"), of("1.91"), of("1.2")], { layout: "2x4" }));
  const protocol = HS.protocolOf(draft, { name: "x" });
  assert.equal(protocol.panes[2].blank, true);
  assert.equal(draft.notes.length, 1);
  assert.deepEqual(protocol.studies.map((rule) => rule.modalities[0]).sort(), ["CT", "MR", "SM", "US"]);
  assert.deepEqual(HS.replay(draft, protocol), Array(8).fill(""));
});

test("a mammogram with its prior and the baseline: saved with a rule for each, from whichever is open", () => {
  const views = [["R", "CC"], ["L", "CC"]].map(([laterality, viewPosition]) => ({ modality: "MG", laterality, viewPosition, imageCount: 1 }));
  const [now, prior, between, first] = [["7.4", "20260101"], ["7.3", "20250101"], ["7.2", "20230101"], ["7.1", "20190101"]].map(([uid, date]) => study(uid, date, "MAMMO", views, { bodyParts: ["BREAST"] }));
  const panes = ["7.1", "7.3", "7.4"].flatMap((studyUid) => [0, 1].map((seriesIndex) => ({ studyUid, seriesIndex })));
  for (const open of [now, prior, first]) {
    const others = [now, prior, first].filter((s) => s !== open);
    const screen = screenOf(open, others, panes, { layout: "3x2" });
    const draft = HS.draftOf({ ...screen, related: [...screen.related, between.summary] });
    const protocol = HS.protocolOf(draft, { name: "x" });
    assert.deepEqual(protocol.studies, [{ modalities: ["MG"], bodyParts: ["BREAST"] }, { prior: 1 }, { prior: "oldest" }], open.uid);
    assert.deepEqual(protocol.panes.map((pane) => [pane.study, pane.sameAsPane]), [["third", 4], ["third", 5], ["prior", 4], ["prior", 5], ["current", undefined], ["current", undefined]]);
    assert.deepEqual(HS.replay(draft, protocol), Array(6).fill(""));
    assert.match(HS.describe(draft, 0), /^Study 3: /);
  }
});

test("the prior's PET over today's CT: the overlay's rule names its study, also when that shows in no pane", () => {
  const now = study("8.2", "20260101", "CT", [stack("CT", "CT WB")]);
  const then = petCt("8.1", "20250101");
  for (const panes of [[{ studyUid: "8.2", seriesIndex: 0, fuse: { studyUid: "8.1", seriesIndex: 1 } }], [{ studyUid: "8.2", seriesIndex: 0, fuse: { studyUid: "8.1", seriesIndex: 1 } }, { studyUid: "8.1", seriesIndex: 0 }]]) {
    const draft = HS.draftOf(screenOf(now, [then], panes, { layout: "1x2" }));
    const protocol = HS.protocolOf(draft, { name: "x" });
    assert.deepEqual(protocol.panes[0].fuse, { modality: "PT", study: "prior" });
    assert.deepEqual(HS.leftOutWords(draft, 0), []);
    const plan = HP.planHanging({ protocol, current: { studyUid: "8.2", seriesList: now.seriesList }, prior: { studyUid: "8.1", seriesList: then.seriesList } });
    assert.deepEqual(plan[0].fuse, { seriesIndex: 1, study: "prior", studyUid: "8.1" });
    assert.deepEqual(HS.replay(draft, protocol), panes.map(() => ""));
  }
});

test("an MPR of the CT beside one of the PET: each its own stack", () => {
  const panes = [{ study: "current", modality: "CT", view: "axial" }, { study: "current", modality: "PT", view: "axial" }, { study: "current", modality: "CT", view: "coronal" }];
  const plan = HP.planHanging({ protocol: { layout: "1x3", panes }, current: { studyUid: "1.1", seriesList: PET.seriesList } });
  assert.deepEqual(plan.map((a) => [a.seriesIndex, a.view]), [[0, "axial"], [1, "axial"], [0, "coronal"]]);
});

test("a pane without a rank isn't given the stack of one that has: both of two stacks alike are hung, in any order", () => {
  const two = study("1.8", "20260301", "CT", [stack("CT", "ROUTINE"), stack("CT", "ROUTINE")]);
  const stacks = (...ranks) => {
    const panes = ranks.map((rank) => ({ study: "current", modality: "CT", view: "axial", ...(rank ? { rank } : {}) }));
    return HP.planHanging({ protocol: { layout: "2x2", panes }, current: { studyUid: "1.8", seriesList: two.seriesList } }).map((a) => a.seriesIndex);
  };
  assert.deepEqual([stacks(1, 0), stacks(0, 1), stacks(0, 0), stacks(1, 0, 0, 1)], [[1, 0], [0, 1], [0, 0], [1, 0, 0, 1]]);
});

test("a pane that is empty on purpose stays so", () => {
  const blank = { study: "current", blank: true };
  const current = { studyUid: "1.1", seriesList: PET.seriesList };
  const onlyReport = { studyUid: "1.1", seriesList: [{ modality: "SR", seriesDescription: "REPORT", imageCount: 0 }] };
  const one = HP.planHanging({ protocol: { layout: "1x2", panes: [blank, { study: "prior", modality: "CT" }] }, current: onlyReport, prior: null });
  assert.deepEqual(one.map((a) => a.seriesIndex), [undefined, 0]);
  const screens = [{ layout: "1x1" }, { layout: "1x2" }];
  const plan = (second) => HP.planSections({ protocol: { layout: "1x1", screens, panes: [{ study: "current", modality: "CT" }, ...second.map((pane) => ({ ...pane, screen: 1 }))] }, sectionCount: 2, current, prior: () => null }).sections;
  assert.equal(plan([blank, blank]).length, 2);
  assert.deepEqual(HP.fillEmptySections(plan([blank, blank]), current)[1].map((a) => a.seriesIndex), [undefined, undefined]);
  // A screen with nothing on it but for want of a series still gets one.
  assert.ok(HP.fillEmptySections([[{ studyUid: "1.1", seriesIndex: 0 }], [{ empty: true, blank: true }, { empty: true }]], current)[1][1].seriesIndex > 0);
});

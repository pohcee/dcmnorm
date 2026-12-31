"use strict";
// Which earlier studies are hung as priors (priorRelevance and selectPriors in src/viewer/hanging-protocol.js, body parts in
// src/viewer/body-parts.js), and a protocol's `priors`. The vectors are what a host's server runs too (src/hanging/vectors.json).
const test = require("node:test");
const assert = require("node:assert/strict");
const HP = require("../src/viewer/hanging-protocol.js");
const HS = require("../src/viewer/hanging-save.js");
const Parts = require("../src/viewer/body-parts.js");
const vectors = require("../src/hanging/vectors.json");

const partsOf = (text) => Parts.partsOfText(Parts.english(text)).join(" ");
const study = (n, date, text, more = {}) => ({ studyInstanceUID: `1.2.${n}`, studyDate: date, studyTime: "", studyDescription: text, modalities: ["DX"], ...more });
const uids = (rows) => rows.map((row) => row && row.studyInstanceUID);

for (const { name, current, prior, priors, relevance } of vectors.relevance) {
  test(`relevance: ${name}`, () => assert.equal(HP.priorRelevance(current, prior, priors), relevance));
}

test("the body parts that a description names", () => {
  for (const [text, parts] of [
    ["XR CALCANEUS 2 VIEWS", "foot"], ["XR C-SPINE APL, L-SPINE APL", "spine"], ["CT CAP W CONTRAST", "chest abdomen pelvis"],
    ["US GALL BLADDER", "abdomen"], ["MR FEMORAL HEAD", "hip"], ["CT NECK OF FEMUR", "femur"], ["CTA NECK", "neck"], ["XR TIB/FIB", "lowerleg"],
    ["C-ARM FLUORO", ""], ["XR ARM", "upperlimb"], ["XR UPPER EXTREMITY, WRIST", "wrist"], ["PET SKULL BASE TO MID-THIGH", "whole"], ["NM BONE SCAN", "whole"],
    ["NM BONE SCAN FOOT", "foot"], ["OUTSIDE FILMS", ""], ["TORÁX", "chest"], ["RX COLUMNA LUMBAR", "spine"], ["TC SEIOS DA FACE", "head"],
    ["RADIOGRAPHIE THORAX DE FACE", "chest"], ["RX MAIN DROITE", "hand"], ["US MAIN PORTAL VEIN", ""], ["RX PÉ ESQUERDO", "foot"], ["CT PE PROTOCOL", "chest"],
    ["RADIOGRAFÍA DEDOS DEL PIE", "foot toe"], ["RX AVANT-BRAS", "forearm"],
  ]) assert.equal(partsOf(text), parts, text);
});

test("Body Part Examined: the terms of PS3.16 Annex L that aren't words, and any others by their words", () => {
  for (const [code, parts] of [["TSPINE", "spine"], ["TIBIAFIBULA", "lowerleg"], ["ABDOMENPELVIS", "abdomen pelvis"], ["WHOLEBODY", "whole"], ["LOWER_LEG", "lowerleg"], ["Knee", "knee"], ["JOINT", ""], ["CORONARYARTERY", "cardiac"]]) {
    assert.equal(Parts.partsOfCode(code).join(" "), parts, code);
  }
});

test("each part has its own side", () => {
  const sides = (text) => Object.fromEntries(Parts.sidesOfText(Parts.english(text)));
  assert.deepEqual(sides("LEFT KNEE AND ANKLE, RIGHT HIP"), { knee: "L", ankle: "L", hip: "R" });
  assert.deepEqual(sides("XR SHOULDER RT & LT"), { shoulder: "B" });
  assert.deepEqual(sides("XR L KNEE"), { knee: "L" });
  assert.deepEqual(sides("MR L SPINE, R HIP"), { hip: "R" });
  assert.deepEqual(sides("XR HANDS BILAT"), { hand: "B" });
  assert.deepEqual(sides("XR LEFT KNEE/RIGHT ANKLE"), { knee: "L", ankle: "R" });
  assert.deepEqual(sides("XR KNEE LEFT ANKLE RIGHT"), { knee: "L", ankle: "R" });
  assert.deepEqual(sides("XR L KNEE R ANKLE"), { knee: "L", ankle: "R" });
  assert.deepEqual(sides("XR KNEE RT/LT"), { knee: "B" });
  assert.deepEqual(sides("XR RT/LT KNEE"), { knee: "B" });
  assert.deepEqual(sides("XR LEFT KNEE RIGHT KNEE"), { knee: "B" });
  assert.deepEqual(sides("XR B/L KNEE"), { knee: "B" });
  assert.deepEqual(sides("XR LEFT TIB/FIB"), { lowerleg: "L" });
  assert.deepEqual(sides("XR KNEE"), {});
});

test("the number of a prior and the oldest count among those of the best relevance", () => {
  const open = study(9, "20260601", "XR ANKLE");
  const related = [study(1, "20260501", "XR FOOT"), study(2, "20260401", "XR ANKLE"), study(3, "20260301", "OUTSIDE FILMS"), study(4, "20250101", "XR ANKLE"), study(5, "20200101", "XR FOOT")];
  assert.deepEqual(uids(HP.selectPriors(open, related)), ["1.2.2", "1.2.4"]);
  const protocol = { studies: [{ modalities: ["DX"] }, { prior: 1 }, { prior: "oldest" }], panes: [{ study: "current" }] };
  assert.deepEqual(uids(HP.companionsOf(protocol, open, related)), [null, "1.2.2", "1.2.4"]);
  assert.deepEqual(uids(HP.companionsOf({ ...protocol, priors: { bodyPart: "any" } }, open, related)), [null, "1.2.1", "1.2.5"]);
  // Without `studies` its "prior" panes go by `priors` too.
  assert.deepEqual(uids(HP.companionsOf({ panes: [{ study: "prior" }], priors: { bodyPart: "any" } }, open, related)), [null, "1.2.1"]);
});

test("another kind of study that a protocol asks for isn't held to the rule for priors", () => {
  const open = study(9, "20260601", "XR KNEE");
  const protocol = { studies: [{ modalities: ["DX"] }, { modalities: ["MR"] }], panes: [{ study: "current" }] };
  assert.deepEqual(uids(HP.companionsOf(protocol, open, [study(1, "20250101", "MR BRAIN", { modalities: ["MR"] })])), [null, "1.2.1"]);
});

test("what the headers of a prior say counts beside its row, and doesn't make it fit a protocol's rules", () => {
  const open = study(9, "20260601", "XR CHEST");
  const row = study(1, "20260101", "PORTABLE");
  assert.equal(HP.priorRelevance(open, row), "unknown");
  assert.equal(HP.priorRelevance(open, { ...row, fromHeaders: { bodyParts: ["KNEE"] } }), "other");
  assert.equal(HP.priorRelevance(open, { ...row, fromHeaders: { bodyParts: ["CHEST"] } }), "same");
  // The headers' body part takes the place of the list's; one that says nothing doesn't.
  assert.equal(HP.priorRelevance(open, { ...row, bodyParts: ["CHEST"], fromHeaders: { bodyParts: ["KNEE"] } }), "other");
  assert.equal(HP.priorRelevance(open, { ...row, bodyParts: ["CHEST"], fromHeaders: { bodyParts: ["JOINT"], anatomy: [] } }), "same");
  // So does a description that names one, of a description that doesn't.
  assert.equal(HP.priorRelevance(open, { ...row, fromHeaders: { studyDescription: "XR KNEE" } }), "other");
  assert.equal(HP.priorRelevance(open, { ...row, studyDescription: "XR CHEST", fromHeaders: { studyDescription: "PORTABLE" } }), "same");
  const protocol = { studies: [{ modalities: ["DX"] }, { bodyParts: ["KNEE"] }], panes: [{ study: "current" }] };
  assert.deepEqual(uids(HP.companionsOf(protocol, open, [{ ...row, fromHeaders: { bodyParts: ["KNEE"] } }])), [null, null]);
});

test("the Anatomic Region Sequence names the level of a spine too", () => {
  const mr = (n, date, text, more) => study(n, date, text, { modalities: ["MR"], ...more });
  const open = mr(9, "20260601", "MR", { anatomy: ["Cervical spine"] });
  assert.equal(HP.priorRelevance(open, mr(1, "20250101", "MR LUMBAR SPINE")), "other");
  assert.equal(HP.priorRelevance(open, mr(1, "20250101", "MR CERVICAL SPINE")), "same");
});

test("a protocol's priors are checked and put into words", async () => {
  const { validate, describe } = await import("../src/hanging/index.js");
  const protocol = { name: "Mine", layout: "1x2", panes: [{ study: "current" }, { study: "prior", sameAsPane: 0 }] };
  assert.deepEqual(validate({ ...protocol, priors: { bodyPart: "same", laterality: "any", modality: "any", unknown: "hide", maxYears: 2.5 } }), { valid: true, errors: [] });
  assert.deepEqual(validate({ ...protocol, priors: { bodyPart: "close", maxYears: 0, side: "R" } }).errors, [
    "priors: bodyPart must be one of near, same, any", "priors: maxYears must be a number of years above 0", "priors: side is not known",
  ]);
  assert.deepEqual(validate({ ...protocol, priors: [] }).errors, ["priors must be an object"]);
  assert.match(describe({ ...protocol, priors: { bodyPart: "same", unknown: "hide", maxYears: 5 } }), /1x2, priors of the same body part only, none of an unknown body part, up to 5 years old;/);
  assert.doesNotMatch(describe({ ...protocol, priors: {} }), /priors/);
});

test("saved from the screen: an unlike study beside the open one is another kind of study, unless the protocol takes any prior", () => {
  const series = [{ seriesInstanceUID: "1", modality: "DX", seriesDescription: "AP", imageCount: 1 }];
  const [open, other] = [study(9, "20260601", "XR CHEST"), study(1, "20250101", "XR KNEE")];
  const screen = {
    open: "1.2.9", studies: [open, other].map((summary) => ({ uid: summary.studyInstanceUID, seriesList: series, summary })), related: [other],
    layout: "1x2", link: false, panes: [{ studyUid: "1.2.9", seriesIndex: 0 }, { studyUid: "1.2.1", seriesIndex: 0 }],
  };
  assert.equal(HS.draftOf(screen).roles.paired, true);
  const priors = { bodyPart: "any" };
  const draft = HS.draftOf({ ...screen, priors });
  assert.equal(draft.roles.paired, false);
  const protocol = HS.protocolOf(draft, { name: "Mine", priors });
  assert.deepEqual(protocol.priors, priors);
  assert.deepEqual(HS.replay(draft, protocol), ["", ""]);
  assert.deepEqual(HS.replay(draft, HS.protocolOf(draft, { name: "Mine" })), ["", "Another study would be taken here"]);
});

test("the reader's store keeps priors; a host's gets them only when it says so", async () => {
  const { createStore } = require("../src/viewer/hanging-protocol-client.js");
  const { keep } = require("../src/viewer/hanging-files.js");
  const read = { protocol: { name: "Mine", layout: "1x1", panes: [{ study: "current" }], emptyPanes: "keep", priors: { bodyPart: "any" } }, notes: [] };
  const own = createStore({ storage: null });
  assert.deepEqual((await keep(own, read)).protocol.priors, { bodyPart: "any" });
  const saved = [];
  const host = { list: () => [], save: async (p) => saved.push(p) && p };
  await keep(host, read);
  await keep({ ...host, accepts: ["priors"] }, read);
  assert.deepEqual(saved.map((p) => [p.emptyPanes, p.priors]), [[undefined, undefined], [undefined, { bodyPart: "any" }]]);
});

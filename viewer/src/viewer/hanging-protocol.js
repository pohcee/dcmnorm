/**
 * Hanging protocols - which protocol, which prior and which series go in which pane.
 *
 * Pure: no DOM, no globals read, nothing kept between calls but what a study's words were read as. A script in the browser (names on DV, like
 * study-store.js), a module in node, and loaded as a module by the headless hanging module (src/hanging/rules.js).
 *
 * Series are StudyStore seriesList entries (buildSeriesEntry, src/viewer/study-store.js). The tags this
 * module reads are the entry's raw fields (bodyPart, imageType, protocolName, laterality, viewPosition,
 * imageOrientation, presentationIntent); any of them may be missing, and a missing tag simply matches no rule that asks for it.
 *
 * A protocol holds rules, never UIDs, dates or patient data, so it is safe to cache and works on any study.
 *
 * `studies` says which studies a protocol is for: one rule, or up to four for one that hangs several studies of a patient (a
 * PET/CT and a slide; a mammogram, the one before it and the oldest). Panes name them in the rules' order: "current", "prior",
 * "third", "fourth" (HP_ROLES). A rule is of one of two sorts:
 *   { modalities, bodyParts, descriptions }  another kind of study, whichever is older: the closest in date
 *   { prior: 1 | 2 | ... | "oldest" }        an earlier study like the first rule's (selectPriors): the nth most recent, or the
 *                                            oldest, which is none of the others
 * Any study that a rule of the first sort is for may be the open one: bindProtocol turns the protocol round for it (the open
 * study's panes are then "current") and finds the others. A protocol without a second rule has { prior: 1 } for its "prior"
 * panes, and hangs without one too.
 *
 * `priors` says which earlier studies count as priors, for { prior } rules and "prior" panes (priorRelevance). Without it: the same
 * modality and the same body part or one next to it, not of the other side.
 */
(function (DV, isModule) {
// As a module of the headless hanging entry (src/hanging/rules.js), without the viewer: English.
const { t } = typeof DVI18n !== "undefined" ? DVI18n : typeof require === "function" ? require("./i18n.js") : {
  t: (text, p) => text.replace(/\{(\w+)\}/g, (all, k) => (p && Object.hasOwn(p, k) ? String(p[k]) : all)),
};

// Body parts by their words and tags. As a module: src/hanging/rules.js loads it first.
const { english, partsOfText, partsOfCode, sidesOfText, sideOfText, isSided, isLimb, areNear } = typeof DVBodyParts !== "undefined" ? DVBodyParts : require("./body-parts.js");

// ---- Modality families and prior-matching helpers ----

const MODALITY_FAMILIES = {
  CT: /\b(CT|CAT SCAN|COMPUTED TOMOGRAPHY|CTA)\b/,
  MR: /\b(MR|MRI|MRA|MRCP|MAGNETIC)\b/,
  XR: /\b(XR|X-?RAY|CXR|RADIOGRAPHS?|PLAIN FILM|DX|DR)\b/,
  US: /\b(US|ULTRASOUND|SONO|SONOGRAM|DOPPLER|DUPLEX)\b/,
  MG: /\b(MG|MAMMO|MAMMOGRAM|MAMMOGRAPHY|TOMOSYNTHESIS)\b/,
  NM: /\b(NM|NUCLEAR|SPECT|SCINTIGRAPHY|BONE SCAN|HIDA|MIBI|GATED)\b/,
  PT: /\b(PET|PETCT|PET\/CT)\b/,
  RF: /\b(FLUORO|FLUOROSCOPY|BARIUM|UGI|SWALLOW|ENEMA|VCUG|HSG)\b/,
};
// DICOM Modality codes -> family (CR/DX/DR all read as plain radiography).
const MODALITY_CODE_FAMILY = { CT: "CT", MR: "MR", CR: "XR", DX: "XR", DR: "XR", XR: "XR", US: "US", MG: "MG", NM: "NM", PT: "PT", RF: "RF", XA: "RF" };

// ---- Spine levels: cervical, thoracic, lumbar (with the sacrum and coccyx). A whole spine is all three. ----

const SPINE_LEVELS = ["cervical", "thoracic", "lumbar"];
// A level by its full name; by a short one, in a text that has a full one, a vertebra or SPINE ("CERV/THOR SPINE"); by
// letters, D being dorsal, before SPINE ("C-SPINE", "D/L SPINE") or joined to another level ("C/THORACIC"); by a
// vertebra.
const SPINE_FULL_NAMES = {
  CERVICAL: ["cervical"], THORACIC: ["thoracic"], DORSAL: ["thoracic"], LUMBAR: ["lumbar"], SACRUM: ["lumbar"],
  SACRAL: ["lumbar"], COCCYX: ["lumbar"], COCCYGEAL: ["lumbar"],
};
const SPINE_SHORT_NAMES = {
  CERV: ["cervical"], CERVICO: ["cervical"], THOR: ["thoracic"], THORACO: ["thoracic"], DORS: ["thoracic"],
  DORSO: ["thoracic"], LUMB: ["lumbar"], LUMBO: ["lumbar"], SACRO: ["lumbar"],
};
const SPINE_LETTERS = {
  C: ["cervical"], T: ["thoracic"], D: ["thoracic"], L: ["lumbar"], S: ["lumbar"], LS: ["lumbar"],
  TL: ["thoracic", "lumbar"], TLS: ["thoracic", "lumbar"], DL: ["thoracic", "lumbar"], DLS: ["thoracic", "lumbar"],
  CTL: SPINE_LEVELS, CTLS: SPINE_LEVELS, CDL: SPINE_LEVELS, CDLS: SPINE_LEVELS,
};
const SPINE_VERTEBRA = /^(C[1-8]|[TD]([1-9]|1[0-2])|L[1-6]|S[1-5])$/;
// A word that could be one of these written short or with a mistake ("THRC", "LUMBA", "THORASIC") makes the levels of
// its study uncertain.
const SPINE_MANGLED_NAMES = [
  "CERVICAL", "THORACIC", "DORSAL", "LUMBAR", "SACRAL", "SACRUM", "LUMBOSACRAL", "THORACOLUMBAR", "CERVICOTHORACIC",
];
// Level names too short to be told from other words unless they are joined to a level or to SPINE.
const SPINE_JOINED_NAMES = new Set(["TH", "THX", "LU", "CX", "CV", "CE", "CS", "TS"]);
// The words of study names that only look like a mangled level.
const SPINE_ORDINARY_WORDS = new Set(`
  CAC CAL CCTA COR CORTICAL CTA CTAC CTC CTH CTR CVA CVC DORSUM DOS DSA FACIAL LABRAL LABRUM LAC LBS LOC LOCAL LOS LUL
  LUMBAGO NORMAL NUMBER PORTAL SPIRAL SUM TARSAL THA THROMB THRU THUMB TMA TOO TOOL TRA TRAM TRAUMA VACUUM VERTICAL
`.trim().split(/\s+/));
const SPINE_WHOLE = /\b(SCOLIOSIS|(WHOLE|ENTIRE|FULL|TOTAL)[ -]?(LENGTH )?SPINE)\b/;
// The whole spine only in a description that names no level: "LUMBAR SPINE COMPLETE" is every view of the lumbar spine.
const SPINE_WHOLE_IF_UNNAMED = /\b(COMPLETE[ -]*SPINE|SPINE[ -]*(COMPLETE|WHOLE|ENTIRE|FULL|TOTAL))\b/;
// What else a vertebra's name can stand beside ("XR FINGERS D2-D5", "PICC LINE T4", "BODY COMPOSITION L3"). PORT alone
// is a portable film, but an implanted port by what is done to it ("PORT CHECK T4"), not beside a lumbar or cervical
// vertebra, where no such port is ("L3 PORT CHECK ALIGNMENT"), and not for words of spine surgery too ("T10 PORT
// REVISION"); the body of a vertebra is the spine ("VERT BODY T10", "L3 BODY").
const OTHER_BODY_PARTS = new RegExp("\\b(?:"
  + "(?:FINGER|TOE|THUMB|DIGIT|LINE|TUBE|LEAD|STENT|HAND|KNEE|HIP|WRIST|ELBOW|ANKLE|SHOULDER|LEG|ARM)S?\\b"
  + "|HALLUX|METACARP|METATARS|PHALAN|PICC|CATH|PACEMAKER|MUSCLE|SARCOPENIA"
  + "|(?<!\\b[CL]\\d.*)(?:PORTS?[ -](?:PLACE|PLCM|CHECK|INSERT|REMOV|INJECT)|PORT[AO]CATH"
  + "|(?:POWER[ -]?|MEDI|CHEMO|INFUSA)PORTS?\\b)(?!.*\\b[CL]\\d)"
  + "|(?<!\\b(?:VERT[A-Z]*|[CTLS]\\d{1,2})[ -])BOD(?:Y|IES)\\b|BODY (?:COMP|FAT)|WHOLEBODY"
  + "|DEXA|DXA|AORT|ARTER|VEIN|VENOUS|ESOPHAG|TRACHE|AIRWAY|THIGH|CALF|HEEL|CALCAN|PATELL|TOOTH|TEETH|DENTAL|JAW|MANDIB"
  + "|EYE|EARS?\\b|SKIN|NODE|URETER|COLON|STOMACH)");
// In a description CT is the modality.
const BODYPART_CODE_SPINE_LEVELS = { CTSPINE: ["cervical", "thoracic"] };

// ---- Built-ins ----

const HP_CURRENT_FIRST = { study: "current", rank: 0 };
const HP_PRIOR_LIKE_PANE_0 = { study: "prior", sameAsPane: 0 };
// Mammograms hang chest wall to the centre (right breast facing left, left facing right), lateral side up on a CC and
// the axilla up on an MLO, chest wall justified, every view at one physical scale.
const HP_MG_ORIENT = { RCC: ["P", "L"], RMLO: ["P", "F"], LCC: ["A", "R"], LMLO: ["A", "F"] };
const HP_MG_PANE = (study, laterality, viewPosition) => ({
  study, laterality, viewPosition, display: { orient: HP_MG_ORIENT[laterality + viewPosition], align: ["P"], size: "group" },
});
const hpDeepFreeze = (value) => {
  if (value && typeof value === "object") Object.values(value).forEach(hpDeepFreeze);
  return Object.freeze(value);
};

// selectProtocol scores modality rows above the catch-all, so the catch-all's place in this list does not matter.
const BUILTIN_PROTOCOLS = hpDeepFreeze([
  {
    id: "builtin:ct", scope: "builtin", name: "CT / PET", enabled: true, auto: true, match: { modalities: ["CT", "PT"] }, layout: "1x2", link: false,
    panes: [HP_CURRENT_FIRST, HP_PRIOR_LIKE_PANE_0],
  },
  {
    id: "builtin:mr", scope: "builtin", name: "MR", enabled: true, auto: true, match: { modalities: ["MR"] }, layout: "2x2", link: false,
    panes: [HP_CURRENT_FIRST, { study: "current", rank: 1 }, { study: "current", rank: 2 }, HP_PRIOR_LIKE_PANE_0],
  },
  {
    id: "builtin:xr", scope: "builtin", name: "CR / DX", enabled: true, auto: true, match: { modalities: ["CR", "DX"] }, layout: "1x2", link: false,
    panes: [HP_CURRENT_FIRST, HP_PRIOR_LIKE_PANE_0],
  },
  // The current four views on the primary, the prior hung like them on the second
  // screen; on one window the screens fold to 2x4, the prior row above (IHE MAMMO test 4000).
  {
    id: "builtin:mg", scope: "builtin", name: "Mammography", enabled: true, auto: true, match: { modalities: ["MG"] }, layout: "2x2",
    screens: [{ layout: "2x2" }, { layout: "2x2" }], fold: "rows", link: false,
    panes: [
      HP_MG_PANE("current", "R", "CC"), HP_MG_PANE("current", "L", "CC"), HP_MG_PANE("current", "R", "MLO"), HP_MG_PANE("current", "L", "MLO"),
      ...[0, 1, 2, 3].map((sameAsPane) => ({ study: "prior", sameAsPane, screen: 1 })),
    ],
  },
  // Reading steps for the Protocol menu: one view of both breasts, prior above current. The prior panes name their view
  // rather than follow a pane, so a prior RCC never lands under the current LCC.
  {
    id: "builtin:mg-cc", scope: "builtin", name: "Mammography: CC compare", enabled: true, auto: false, match: { modalities: ["MG"] }, layout: "2x2", link: false,
    panes: [HP_MG_PANE("prior", "R", "CC"), HP_MG_PANE("prior", "L", "CC"), HP_MG_PANE("current", "R", "CC"), HP_MG_PANE("current", "L", "CC")],
  },
  {
    id: "builtin:mg-mlo", scope: "builtin", name: "Mammography: MLO compare", enabled: true, auto: false, match: { modalities: ["MG"] }, layout: "2x2", link: false,
    panes: [HP_MG_PANE("prior", "R", "MLO"), HP_MG_PANE("prior", "L", "MLO"), HP_MG_PANE("current", "R", "MLO"), HP_MG_PANE("current", "L", "MLO")],
  },
  // The current study, the prior and the oldest one, one a screen; on one window 3x4, the oldest row on top.
  {
    id: "builtin:mg-baseline", scope: "builtin", name: "Mammography: with oldest prior", enabled: true, auto: false, match: { modalities: ["MG"] },
    studies: [{ modalities: ["MG"] }, { prior: 1 }, { prior: "oldest" }],
    layout: "2x2", screens: [{ layout: "2x2" }, { layout: "2x2" }, { layout: "2x2" }], fold: "rows", link: false,
    panes: [
      HP_MG_PANE("current", "R", "CC"), HP_MG_PANE("current", "L", "CC"), HP_MG_PANE("current", "R", "MLO"), HP_MG_PANE("current", "L", "MLO"),
      ...["prior", "third"].flatMap((study, i) => [0, 1, 2, 3].map((sameAsPane) => ({ study, sameAsPane, screen: i + 1 }))),
    ],
  },
  {
    id: "builtin:default", scope: "builtin", name: "Single series", enabled: true, auto: true, match: {}, layout: "1x1", link: false,
    panes: [HP_CURRENT_FIRST],
  },
  // The three views share one stack, and pane 3 shows that stack itself: the design's "source stack" (planHanging's
  // exception to one-series-per-pane).
  {
    id: "builtin:mpr-quad", scope: "builtin", name: "MPR quad", enabled: true, auto: false, match: {}, layout: "2x2", link: false,
    panes: [
      { study: "current", view: "axial" },
      { study: "current", view: "coronal" },
      { study: "current", view: "sagittal" },
      { study: "current", sameAsPane: 0 },
    ],
  },
  // MPR + 3D: the three planes and a 3D pane of one stack; the 3D pane can clip at the plane last moved.
  {
    id: "builtin:mpr-3d", scope: "builtin", name: "MPR + 3D", enabled: true, auto: false, match: {}, layout: "2x2", link: false,
    panes: [
      { study: "current", view: "axial" },
      { study: "current", view: "coronal" },
      { study: "current", view: "sagittal" },
      { study: "current", view: "3d" },
    ],
  },
  // PET/CT: the CT with the PET fused beside the PET alone, linked.
  {
    id: "builtin:petct-fusion", scope: "builtin", name: "PET/CT fusion", enabled: true, auto: false, match: { modalities: ["PT"] }, layout: "1x2", link: true,
    panes: [
      { study: "current", modality: "CT", fuse: { modality: "PT" } },
      { study: "current", modality: "PT" },
    ],
  },
  {
    id: "builtin:compare", scope: "builtin", name: "Compare to prior", enabled: true, auto: false, match: {}, layout: "1x2", link: true,
    panes: [{ study: "current", active: true }, HP_PRIOR_LIKE_PANE_0],
  },
]);

// What the reader calls a protocol: a built-in's name in the viewer's language (its id and name stay as they are for a
// host and a store), anyone's own as it was given.
function protocolLabel(protocol) {
  if (!protocol) return "";
  if (protocol.scope === "builtin") {
    switch (protocol.id) {
      case "builtin:mg": return t("Mammography");
      case "builtin:mg-cc": return t("Mammography: CC compare");
      case "builtin:mg-mlo": return t("Mammography: MLO compare");
      case "builtin:mg-baseline": return t("Mammography: with oldest prior");
      case "builtin:default": return t("Single series");
      case "builtin:mpr-quad": return t("MPR quad");
      case "builtin:mpr-3d": return t("MPR + 3D");
      case "builtin:petct-fusion": return t("PET/CT fusion");
      case "builtin:compare": return t("Compare to prior");
      default: break; // modality codes
    }
  }
  return String(protocol.name == null ? "" : protocol.name);
}

// ---- Small helpers ----

const HP_NON_DIAGNOSTIC_MODALITIES = new Set(["SC", "OT", "DOC", "KO", "PR", "SR", "SEG", "RTSTRUCT", "RTPLAN", "RTDOSE", "M3D", "ANN"]);
const HP_STACK_MODALITIES = new Set(["CT", "MR", "PT"]);
// Not letters on either side, so "t1_localizer", "SCOUT2" and "Topogram 0.6" all match but "descout" does not.
const HP_LOCALIZER_DESCRIPTION = /(?<![a-z])(scout|topogram|localizer|localiser|locator|surview|scanogram)s?(?![a-z])/i;
const HP_DOSE_DESCRIPTION = /(?<![a-z])dose(?![a-z])/i;
const HP_LOW_DOSE_DESCRIPTION = /(?<![a-z])(low|reduced)[\s_-]*dose(?![a-z])/i;
const HP_COS_30_DEGREES = Math.cos(Math.PI / 6);
const HP_MONTH_WORDS = new Set([
  "jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "sept", "oct", "nov", "dec",
  "january", "february", "march", "april", "june", "july", "august", "september", "october", "november", "december",
]);
// Rules match any word by substring, so these would match nearly anything ("with" also matches "without").
const HP_FILLER_WORDS = new Set(["with", "and", "the", "for", "without"]);
// Per screen (the largest layout, 4x4); a protocol holds at most HP_MAX_TOTAL_PANES in all (four full 3x3 screens).
// The old 14 came from WebGL alone (one context per pane, ~16 per browser process: 9 + 9 lost the 2 oldest). Since
// a window's panes share one context, so a station shows up to 36; with one context per pane again (?gpuShared=0, or a
// shared context that failed to start) fitToStation is given HP_MAX_PANES_PER_PANE_CONTEXTS (hpStationPaneLimit).
const HP_MAX_PANES = 16;
const HP_MAX_TOTAL_PANES = 36;
const HP_MAX_PANES_PER_PANE_CONTEXTS = 14;

// The most panes the viewer hangs across a station: HP_MAX_TOTAL_PANES when its windows' panes share a context.
function hpStationPaneLimit(sharedContexts = true) {
  return sharedContexts ? HP_MAX_TOTAL_PANES : HP_MAX_PANES_PER_PANE_CONTEXTS;
}
// ViewportGrid's layouts as [rows, columns], in the order "the smallest layout holding n panes" tries them (2x2 before 1x4).
const HP_LAYOUT_SHAPES = { "1x1": [1, 1], "1x2": [1, 2], "1x3": [1, 3], "2x2": [2, 2], "1x4": [1, 4], "2x4": [2, 4], "3x3": [3, 3], "4x4": [4, 4],
  // Last: what a number of panes gets by itself stays what it was before there were these.
  "2x3": [2, 3], "3x2": [3, 2], "3x4": [3, 4] };

const hpText = (value) => String(Array.isArray(value) ? value.join(" ") : value == null ? "" : value).trim();

// A multi-valued DICOM value as a list: dcmnorm gives backslash strings, a caller may hand an array.
function hpValues(value, separator = /[\\,]+/) {
  const list = Array.isArray(value) ? value : value == null ? [] : String(value).split(separator);
  return list.map((v) => String(v == null ? "" : v).trim()).filter(Boolean);
}
const hpModalities = (value) => hpValues(value, /[\\,\s]+/).map((m) => m.toUpperCase());

function hpImageTypeTokens(series) {
  return hpValues(series.imageType, /\\/).map((token) => token.toUpperCase());
}

// Axial/coronal/sagittal from the slice normal (row x column of ImageOrientationPatient): the patient axis the
// normal lies within about 30 degrees of. Anything more oblique has no plane, as has a series with no orientation.
function hpPlaneFromOrientation(orientation) {
  const iop = (Array.isArray(orientation) ? orientation : hpValues(orientation, /\\/)).map(Number);
  if (iop.length < 6 || iop.slice(0, 6).some((v) => !Number.isFinite(v))) return null;
  const nx = iop[1] * iop[5] - iop[2] * iop[4];
  const ny = iop[2] * iop[3] - iop[0] * iop[5];
  const nz = iop[0] * iop[4] - iop[1] * iop[3];
  const length = Math.hypot(nx, ny, nz);
  if (!(length > 0)) return null;
  const [x, y, z] = [Math.abs(nx) / length, Math.abs(ny) / length, Math.abs(nz) / length];
  const largest = Math.max(x, y, z);
  if (largest < HP_COS_30_DEGREES) return null;
  if (largest === z) return "axial";
  return largest === y ? "coronal" : "sagittal";
}

// ---- classifySeries / rankDiagnosticSeries ----

// -> { diagnostic, plane }. Not diagnostic: localizers, dose reports, secondary captures, the document-only series (KOS,
// PR, SR, PDF) and FOR PROCESSING images (raw detector data a mammo unit stores next to the FOR PRESENTATION views).
// A word "dose" alone is not enough on a real image stack or next to "low"/"reduced": "Low Dose Chest" is the study.
function classifySeries(series) {
  const s = series || {};
  const plane = hpPlaneFromOrientation(s.imageOrientation);
  const description = hpText(s.seriesDescription);
  const isDose = HP_DOSE_DESCRIPTION.test(description) && !s.parallelStack && !HP_LOW_DOSE_DESCRIPTION.test(description);
  const noImages = s.imageCount != null && Number(s.imageCount) === 0;
  const notDiagnostic = !series
    || noImages
    || HP_NON_DIAGNOSTIC_MODALITIES.has(hpText(s.modality).toUpperCase())
    || hpImageTypeTokens(s).includes("LOCALIZER")
    || HP_LOCALIZER_DESCRIPTION.test(description)
    || isDose
    || hpIsForProcessing(s);
  return { diagnostic: !notDiagnostic, plane };
}

// PresentationIntentType FOR PROCESSING: not meant to be read, never hung and never warmed.
function hpIsForProcessing(series) {
  return hpText(series && series.presentationIntent).toUpperCase() === "FOR PROCESSING";
}

function hpIsStack(series) {
  return !!(series && series.parallelStack) && HP_STACK_MODALITIES.has(hpText(series.modality).toUpperCase());
}

// Pictures saved as Secondary Capture although their modality is that of a scan: a workstation's color maps and reformats.
// Not one object of many frames: a cine of a system that has no other class for it is often all there is of what was acquired.
const HP_SECONDARY_CAPTURE = /^1\.2\.840\.10008\.5\.1\.4\.1\.1\.7(\.|$)/;
const hpIsSecondaryCapture = (series) => HP_SECONDARY_CAPTURE.test(hpText(series.sopClassUID)) && !(series.instances || []).some((inst) => Number(inst.numberOfFrames) > 1);

// How many images a series has, or will have once all of it is listed (`expected`: {series UID: how many}, of a study that
// is still arriving). Of a part of a series that isn't known: what it has.
function hpImageCount(series, expected) {
  const here = Number(series.imageCount || 0);
  return expected && !series.virtual ? Math.max(here, Number(expected[series.seriesInstanceUID]) || 0) : here;
}

// Whether a series is a stack, or will be one: of its images only the first is listed, and that one has a place in the patient.
function hpWillBeStack(series, expected) {
  if (hpIsStack(series)) return true;
  return Number(series.imageCount) === 1 && !series.slide && hpImageCount(series, expected) > 1
    && HP_STACK_MODALITIES.has(hpText(series.modality).toUpperCase()) && !!hpText(series.imageOrientation);
}

// Ranks a study's series: -> a NEW array of indexes into seriesList: diagnostic first (CT/MR/PT parallel stacks by image count,
// largest first; then the other diagnostic series in list order; then those saved as Secondary Capture, in the same way),
// then the rest in list order. Every index appears, so index 0 of the result is openable whenever the list is not empty,
// even when nothing in the study is diagnostic. expected: hpImageCount's: the answer is then the same whatever has come.
function rankDiagnosticSeries(seriesList, expected = null) {
  const list = seriesList || [];
  const kinds = [[], [], [], [], []]; // stacks, other diagnostic, both of Secondary Capture, the rest
  list.forEach((series, index) => {
    if (!classifySeries(series).diagnostic) kinds[4].push(index);
    else kinds[(hpIsSecondaryCapture(series) ? 2 : 0) + (hpWillBeStack(series, expected) ? 0 : 1)].push(index);
  });
  // Array.prototype.sort is stable: equal stacks stay in list order.
  for (const stacks of [kinds[0], kinds[2]]) stacks.sort((a, b) => hpImageCount(list[b], expected) - hpImageCount(list[a], expected));
  return kinds.flat();
}

// ---- selectProtocol ----

function hpMatchSpecificity(match, study) {
  const m = match || {};
  const modalities = hpModalities(study.modalities);
  const bodyParts = hpValues(study.bodyParts).map((v) => v.toUpperCase());
  const description = hpText(study.description).toLowerCase();
  let score = 0;
  if (m.modalities && m.modalities.length) {
    if (!m.modalities.some((rule) => modalities.includes(String(rule).toUpperCase()))) return -1;
    score += 1;
  }
  if (m.bodyParts && m.bodyParts.length) {
    if (!m.bodyParts.some((rule) => bodyParts.some((part) => part.includes(String(rule).toUpperCase())))) return -1;
    score += 2;
  }
  if (m.descriptions && m.descriptions.length) {
    if (!m.descriptions.some((rule) => description.includes(String(rule).toLowerCase()))) return -1;
    score += 4;
  }
  return score;
}

// A protocol the viewer can hang: a damaged one (no panes, a pane that isn't an object, words that aren't a list) is
// never chosen nor listed.
const hpIsObject = (value) => !!value && typeof value === "object" && !Array.isArray(value);
const hpIsWordList = (value) => value == null || Array.isArray(value);
const hpIsMatch = (match) => ["modalities", "bodyParts", "descriptions"].every((key) => hpIsWordList((match || {})[key]));
const HP_ROLES = Object.freeze(["current", "prior", "third", "fourth"]); // which rule of `studies` a pane goes by
const HP_MAX_STUDIES = HP_ROLES.length;
const HP_MAX_PRIOR = 9; // of { prior: n }
const HP_RELEVANCE = Object.freeze(["same", "near", "unknown", "other"]); // of a prior, the best first
const HP_PRIORS = Object.freeze({ bodyPart: ["near", "same", "any"], laterality: ["same", "any"], modality: ["same", "any"], unknown: ["show", "hide"] }); // a protocol's `priors`: what each may be, the default first
const hpHangable = (protocol) => hpIsObject(protocol) && Array.isArray(protocol.panes) && protocol.panes.length > 0
  && protocol.panes.every((pane) => hpIsObject(pane) && hpIsWordList(pane.descriptions) && hpIsWordList(pane.words) && hpIsWordList(pane.imageTypes))
  && hpIsMatch(protocol.match)
  && (protocol.studies == null || (Array.isArray(protocol.studies) && protocol.studies.length > 0
    && protocol.studies.length <= HP_MAX_STUDIES && protocol.studies.every((rule) => hpIsObject(rule) && hpIsMatch(rule))));

const hpScopeOrder = (protocol) => (protocol.scope === "personal" ? 0 : protocol.scope === "org" ? 1 : 2);

function hpProtocolTime(protocol) {
  const time = Date.parse(protocol.updatedAt || protocol.createdAt || "");
  return Number.isFinite(time) ? time : 0;
}

// A built-in applies unless it says otherwise (the two manual ones); a stored protocol has to say so.
function hpAppliesAutomatically(protocol) {
  if (protocol.scope === "builtin") return protocol.enabled !== false && protocol.auto !== false;
  return protocol.enabled === true && protocol.auto === true;
}

// The order within one scope, as set in "Manage my protocols" or by the host's store: a stored `order` ranks by it; a
// protocol without one ranks ahead of those, newest first. Built-ins have no order and keep their list order (the sort
// is stable).
const hpHasOrder = (protocol) => Number.isInteger(protocol.order);
const hpCompareOrder = (a, b) => {
  if (hpHasOrder(a) && hpHasOrder(b)) return a.order - b.order;
  if (hpHasOrder(a) !== hpHasOrder(b)) return hpHasOrder(a) ? 1 : -1;
  return hpProtocolTime(b) - hpProtocolTime(a);
};

const hpCompareCandidates = (a, b) => hpScopeOrder(a.protocol) - hpScopeOrder(b.protocol)
  || Number(isPaired(b.protocol)) - Number(isPaired(a.protocol))
  || b.score - a.score
  || hpCompareOrder(a.protocol, b.protocol);

// ---- Protocols for several studies ----

// A protocol that says which other studies it needs.
const isPaired = (protocol) => !!protocol && Array.isArray(protocol.studies) && protocol.studies.length >= 2;
const isPriorRule = (rule) => !!rule && rule.prior != null;
const hpRole = (pane) => (pane && HP_ROLES.includes(pane.study) ? pane.study : "current");
const HP_ANY_PRIOR = Object.freeze({ prior: 1 });
// The rule for the study of each role that the protocol's panes can name.
const studyRules = (protocol) => (isPaired(protocol) ? protocol.studies : [((protocol || {}).studies || [])[0] || null, HP_ANY_PRIOR]);

// The roles of the other studies that the protocol's panes show, also as an overlay alone.
function rolesHung(protocol) {
  const shown = new Set(((protocol && protocol.panes) || []).filter((pane) => pane && !pane.blank).flatMap((pane) => [hpRole(pane), (pane.fuse && pane.fuse.study) || "current"]));
  return HP_ROLES.slice(1).filter((role) => shown.has(role));
}

// How well a study fits one rule of `studies`, -1 when it doesn't. Unlike `match`, the study has to have every modality
// that the rule names ("CT, PT" is a PET/CT, not any CT); the more it names, the more specific it is.
function hpFitsStudyRule(rule, study) {
  const wanted = hpModalities((rule || {}).modalities);
  const held = hpModalities(study.modalities);
  if (!wanted.every((modality) => held.includes(modality))) return -1;
  const score = hpMatchSpecificity(rule, { ...study, description: study.description || study.studyDescription });
  return score < 0 ? -1 : score + Math.min(0.9, Math.max(0, wanted.length - 1) * 0.3);
}

const hpDay = (row) => {
  const date = /^(\d{4})(\d{2})(\d{2})$/.exec(String((row && row.studyDate) || ""));
  return date ? Date.UTC(Number(date[1]), Number(date[2]) - 1, Number(date[3])) / 86400000 : null;
};

// The related study that fits `rule`: the closest in date to the open one, of two as close the newer. One without a date
// comes after those with one.
function hpCompanion(rule, study, related) {
  const day = hpDay(study);
  const distance = (row) => (day == null || hpDay(row) == null ? Infinity : Math.abs(hpDay(row) - day));
  const key = (row) => `${row.studyDate || ""}${row.studyTime || ""}`;
  return (related || [])
    .filter((row) => row && row.studyInstanceUID && row.studyInstanceUID !== study.studyInstanceUID && hpFitsStudyRule(rule, row) >= 0)
    .sort((a, b) => {
      const [one, two] = [distance(a), distance(b)];
      return one === two ? key(b).localeCompare(key(a)) : one - two;
    })[0] || null;
}

// The other studies of a protocol as bindProtocol gives it (turned for the open one), among `related`. -> the row for each
// rule of studyRules, null for the first (the open study) and for one that isn't there. No study is taken twice.
function companionsOf(protocol, study, related) {
  const open = study || {};
  const wanted = studyRules(protocol);
  const out = wanted.map(() => null);
  const taken = new Set([open.studyInstanceUID]);
  const take = (i, row) => {
    out[i] = row || null;
    if (row) taken.add(row.studyInstanceUID);
  };
  const left = () => (related || []).filter((row) => row && !taken.has(row.studyInstanceUID));
  wanted.forEach((rule, i) => {
    if (i && !isPriorRule(rule)) take(i, hpCompanion(rule, open, left()));
  });
  // Earlier ones of the first rule's study, which isn't the open one where the protocol was turned.
  const priors = wanted.map((rule, i) => ({ rule, i })).filter(({ rule, i }) => i && isPriorRule(rule));
  if (!priors.length) return out;
  const { of = 0 } = priors[0].rule;
  const anchor = of ? out[of] : open;
  const earlier = anchor ? selectPriors(anchor, left(), protocol && protocol.priors) : [];
  for (const { rule, i } of priors) if (rule.prior !== "oldest") take(i, earlier[rule.prior - 1]);
  for (const { rule, i } of priors) {
    if (rule.prior === "oldest") take(i, earlier.findLast((row) => !taken.has(row.studyInstanceUID)));
  }
  return out;
}

// The protocol with the roles of its first study and of number `k` changed.
function hpTurn(protocol, k) {
  if (!k) return protocol;
  const swapped = (role) => (role === HP_ROLES[0] ? HP_ROLES[k] : role === HP_ROLES[k] ? HP_ROLES[0] : role);
  const studies = protocol.studies.map((rule) => (isPriorRule(rule) ? { ...rule, of: k } : rule));
  [studies[0], studies[k]] = [studies[k], studies[0]];
  return {
    ...protocol,
    studies,
    panes: protocol.panes.map((pane) => ({
      ...pane, study: swapped(hpRole(pane)), ...(pane.fuse && pane.fuse.study ? { fuse: { ...pane.fuse, study: swapped(pane.fuse.study) } } : {}),
    })),
  };
}

// The protocol as it hangs with `study` open -> { protocol, companions, companion, score }: companions as companionsOf gives
// them ([] for a protocol that doesn't say which other studies it needs), companion the second. null: the study fits no rule.
function bindProtocol(protocol, study, related) {
  const open = study || {};
  if (!isPaired(protocol)) return { protocol, companions: [], companion: null, score: hpProtocolScore(protocol, open) };
  const kinds = protocol.studies.map((rule, i) => ({ rule, i })).filter(({ rule }) => !isPriorRule(rule));
  if (!kinds.length || kinds[0].i !== 0 || (kinds.length > 1 && !kinds.every(({ rule }) => hpHasMatchRule(rule)))) return null;
  const ways = kinds.map(({ rule, i }) => ({ i, score: hpFitsStudyRule(rule, open) })).filter((way) => way.score >= 0).map((way) => {
    const turned = hpTurn(protocol, way.i);
    const companions = companionsOf(turned, open, related);
    return { protocol: turned, companions, companion: companions[1], score: way.score };
  });
  const found = (way) => way.companions.filter(Boolean).length;
  return ways.sort((a, b) => found(b) - found(a))[0] || null;
}

// How well the open study fits a protocol, -1 when it doesn't. One that says which other studies
// it needs fits only with all of them among `related`.
function hpProtocolScore(protocol, study, related) {
  if (isPaired(protocol)) {
    const bound = bindProtocol(protocol, study, related);
    return bound && bound.companions.slice(1).every(Boolean) ? bound.score : -1;
  }
  const rule = Array.isArray(protocol.studies) ? protocol.studies[0] : null;
  return rule ? hpFitsStudyRule(rule, study) : hpMatchSpecificity(protocol.match, study);
}

// What applies to the study by itself, the first choice first: personal, then org, then built-in; within a scope a paired
// one first, then the most specific match (description, then body part, then modality), then the order the list is set in.
function hpAutomatic(study, protocols, related) {
  return [...(protocols || []), ...BUILTIN_PROTOCOLS]
    .filter((protocol) => hpHangable(protocol) && hpAppliesAutomatically(protocol))
    .map((protocol) => ({ protocol, score: hpProtocolScore(protocol, study || {}, related) }))
    .filter((candidate) => candidate.score >= 0)
    .sort(hpCompareCandidates)
    .map((candidate) => candidate.protocol);
}

// study: { modalities, bodyParts, description }. protocols: the org and personal ones; BUILTIN_PROTOCOLS are added here,
// so the catch-all guarantees a result and the caller never concatenates. The first choice by what the protocols say of a
// study (hpAutomatic); which one fills its panes is chooseProtocol's. related: the patient's other studies, as selectPrior
// takes them; a paired protocol is chosen only when its other study is among them, and never without them.
function selectProtocol(study, protocols, related = null) {
  return hpAutomatic(study, protocols, related)[0];
}

// How well a study fills a protocol's panes. planned: planSections' answer, made with `complete`. -> { isAsAsked, matched, shown }:
//   isAsAsked  every pane has what it is for, with its view and its overlay: none is empty, and none has a series only
//              because its own isn't there
//   matched    the panes that got what they ask for: a series that they name something of, or for one that follows another
//              pane the series that belongs to it. A pane for "the first series" isn't one: any study fills it.
//   shown      the panes with a series
// What is still looked for counts as there. So does what a study of which more may come has not filled yet.
function hangingFill({ fit, plan }, isCurrentComplete = true) {
  const out = { isAsAsked: true, matched: 0, shown: 0 };
  fit.protocol.panes.forEach((pane, i) => {
    if (pane.blank) return;
    const cell = plan[i] || { empty: true };
    const isComing = !!(cell.pending || cell.waiting || (cell.empty && !cell.missing && !isCurrentComplete));
    const isShown = isComing || Number.isInteger(cell.seriesIndex);
    if (isShown) out.shown += 1;
    if (pane.extra) return; // beyond the protocol: it asks for nothing
    const isRight = isComing || (!!cell.matched && !cell.fallback);
    const isFor = hpNamesSeries(pane) || typeof pane.sameAsPane === "number" || hpSharesSeries(pane);
    if (isFor && isRight) out.matched += 1;
    if (!isShown || (isFor ? !isRight : !!cell.fallback) || (!isComing && ((pane.view && !cell.view) || (pane.fuse && (!cell.fuse || cell.fuse.fallback))))) out.isAsAsked = false;
  });
  return out;
}

// The protocol that a study opens with: selectProtocol's, when the study fills its panes as they ask. Otherwise the one of
// the same scope with the most panes that got what they ask for, of two alike the one with the most panes that show
// something, then the first choice. One that would show no image at all leaves the choice to the next scope.
// hang(protocol) -> planSections' answer for it, made with `complete`; isCurrentComplete: whether all of the study's series are known.
function chooseProtocol(study, protocols, related, hang, isCurrentComplete = true) {
  const candidates = hpAutomatic(study, protocols, related);
  for (const scope of [0, 1, 2]) {
    const own = candidates.filter((protocol) => hpScopeOrder(protocol) === scope);
    let best = null;
    for (const protocol of own) {
      const fill = hangingFill(hang(protocol), isCurrentComplete);
      if (protocol === own[0] && fill.isAsAsked && fill.shown) return protocol;
      if (fill.shown && (!best || fill.matched > best.fill.matched || (fill.matched === best.fill.matched && fill.shown > best.fill.shown))) best = { protocol, fill };
    }
    if (best) return best.protocol;
  }
  return candidates[0];
}

const hpHasMatchRule = (match) => Object.values(match || {}).some((rule) => (Array.isArray(rule) ? rule.length > 0 : !!rule));
const hpManualBuiltin = (protocol) => protocol.scope === "builtin" && protocol.auto === false;

// The Protocol menu's two lists -> { matching, others }. matching: what fits this study, in selectProtocol's order, a
// protocol that does not apply automatically included. others: the rest by name. Disabled protocols are in neither, nor
// are the two generic manual built-ins (Compare to prior, MPR quad: their own menu items). A manual built-in with match
// rules (the mammography reading steps) is a step for its own studies: listed when it fits, never under others.
// related: selectProtocol's; a paired protocol whose other study isn't among them is one of the others.
function protocolCandidates(study, protocols, related = null) {
  const usable = [...(protocols || []), ...BUILTIN_PROTOCOLS].filter((protocol) => hpHangable(protocol)
    && protocol.enabled !== false
    && !(hpManualBuiltin(protocol) && !hpHasMatchRule(protocol.match)));
  const scored = usable.map((protocol) => ({ protocol, score: hpProtocolScore(protocol, study || {}, related) }));
  return {
    matching: scored.filter((c) => c.score >= 0).sort(hpCompareCandidates).map((c) => c.protocol),
    others: scored.filter((c) => c.score < 0 && !hpManualBuiltin(c.protocol)).map((c) => c.protocol)
      .sort((a, b) => String(a.name).localeCompare(String(b.name))),
  };
}

// selectProtocol's and selectPrior's view of a loaded StudyStore entry: every series' modality and body part, once each.
function studySummary(entry) {
  const list = (entry && entry.seriesList) || [];
  const metadata = (entry && entry.metadata) || {};
  const distinct = (values) => [...new Set(values.map(hpText).filter(Boolean))];
  return {
    studyInstanceUID: entry ? entry.studyInstanceUID : null,
    studyDate: metadata.StudyDate || "",
    studyTime: metadata.StudyTime || "",
    studyDescription: metadata.StudyDescription || "",
    description: metadata.StudyDescription || "",
    modalities: distinct(list.map((series) => series.modality)),
    bodyParts: distinct(list.map((series) => series.bodyPart)),
    anatomy: distinct(list.map((series) => series.anatomicRegion)),
    sides: distinct(list.map((series) => series.laterality)),
  };
}

// ---- Screens and fitToStation ----

// A protocol's screens: `screens`, or one screen of `layout` (every protocol stored before screens existed).
function protocolScreens(protocol) {
  const p = protocol || {};
  if (Array.isArray(p.screens) && p.screens.length) return p.screens.map((screen) => ({ layout: (screen && screen.layout) || p.layout || "1x1" }));
  return [{ layout: p.layout || "1x1" }];
}

const paneScreen = (pane) => (pane && Number.isInteger(pane.screen) && pane.screen >= 0 ? pane.screen : 0);

// A pane's display rules: its own, or for a prior pane following another (`sameAsPane`) that pane's own. One hop: the
// pane followed is a current one, with nobody to inherit from.
function paneDisplay(protocol, paneIndex) {
  const panes = (protocol && protocol.panes) || [];
  const pane = panes[paneIndex];
  if (!pane) return null;
  if (pane.display) return pane.display;
  const reference = hpIsPriorPane(pane) && typeof pane.sameAsPane === "number" ? panes[pane.sameAsPane] : null;
  return (reference && reference.display) || null;
}

function hpLayoutShape(layout) {
  if (HP_LAYOUT_SHAPES[layout]) return HP_LAYOUT_SHAPES[layout];
  const shape = /^([1-9])x([1-9])$/.exec(String(layout || ""));
  return shape ? [Number(shape[1]), Number(shape[2])] : [1, 1];
}
const hpLayoutCells = (layout) => hpLayoutShape(layout)[0] * hpLayoutShape(layout)[1];
const hpLayoutOfShape = (rows, columns) => Object.keys(HP_LAYOUT_SHAPES)
  .find((name) => HP_LAYOUT_SHAPES[name][0] === rows && HP_LAYOUT_SHAPES[name][1] === columns) || null;
// The smallest known layout holding count panes; the largest when none does.
const HP_LARGEST_LAYOUT = "4x4";
const hpSmallestLayout = (count) => Object.keys(HP_LAYOUT_SHAPES).find((name) => hpLayoutCells(name) >= count) || HP_LARGEST_LAYOUT;
const hpIsPriorPane = (pane) => hpRole(pane) !== "current"; // of any other study than the open one
// A pane that says which series it wants, rather than only following another pane.
const HP_PLACEMENT_MEMBERS = new Set(["study", "sameAsPane", "sameSeriesAs", "screen", "display", "look", "linked"]);
const hpHasOwnSelector = (pane) => Object.keys(pane || {}).some((key) => !HP_PLACEMENT_MEMBERS.has(key));

function hpCopyDisplay(display) {
  const copy = { ...display };
  if (Array.isArray(display.orient)) copy.orient = [...display.orient];
  if (Array.isArray(display.align)) copy.align = [...display.align];
  return copy;
}

// Pane indexes down to `keep`, order kept: prior panes go first, from the end, then current ones.
function hpDropPanes(indexes, panes, keep) {
  const kept = [...indexes];
  for (const prior of [true, false]) {
    for (let k = kept.length - 1; k >= 0 && kept.length > keep; k -= 1) {
      if (hpIsPriorPane(panes[kept[k]]) === prior) kept.splice(k, 1);
    }
  }
  return kept;
}

// A section of the smallest layout holding the panes, in order; its cells after them stay empty.
function hpSectionInOrder(indexes, panes) {
  const kept = hpDropPanes(indexes, panes, hpLayoutCells(HP_LARGEST_LAYOUT));
  const layout = hpSmallestLayout(kept.length);
  return { layout, cells: Array.from({ length: hpLayoutCells(layout) }, (_, k) => (k < kept.length ? kept[k] : null)) };
}

// Screens beyond the last section, folded into it. rows: one row per screen, prior screens above current ones (IHE MAMMO
// test 4000); columns: side by side, when every screen has the same rows. A shape no layout has: in order.
function hpFoldScreens(screens, fold, panes) {
  if (fold === "rows") {
    const isPrior = (screen) => screen.items.length > 0 && screen.items.every((index) => hpIsPriorPane(panes[index]));
    // The third study above the second: the oldest on top.
    const age = (screen) => Math.max(...screen.items.map((index) => HP_ROLES.indexOf(hpRole(panes[index]))));
    const ordered = [...screens.filter(isPrior).sort((a, b) => age(b) - age(a)), ...screens.filter((screen) => !isPrior(screen))];
    const columns = Math.max(1, ...ordered.map((screen) => screen.items.length));
    const layout = hpLayoutOfShape(ordered.length, columns);
    if (!layout) return hpSectionInOrder(ordered.flatMap((screen) => screen.items), panes);
    return { layout, cells: ordered.flatMap((screen) => Array.from({ length: columns }, (_, k) => screen.items[k] ?? null)) };
  }
  const rows = hpLayoutShape(screens[0].layout)[0];
  const widths = screens.map((screen) => hpLayoutShape(screen.layout)[1]);
  const layout = screens.every((screen) => hpLayoutShape(screen.layout)[0] === rows)
    ? hpLayoutOfShape(rows, widths.reduce((sum, width) => sum + width, 0)) : null;
  if (!layout) return hpSectionInOrder(screens.flatMap((screen) => screen.items), panes);
  const cells = [];
  for (let row = 0; row < rows; row += 1) {
    screens.forEach((screen, k) => {
      for (let column = 0; column < widths[k]; column += 1) cells.push(screen.items[row * widths[k] + column] ?? null);
    });
  }
  return { layout, cells };
}

// A protocol fitted to the viewer's sections (1 = one window, or no station) -> { protocol, sections: [{ layout, panes }] }.
// sections[i].panes holds, per cell of its layout in reading order, an index into the fitted protocol's panes, or null for
// a cell left empty. The fitted panes are in section order (section 0's first), each with `screen` = its section, its
// `sameAsPane` renumbered (dropped with its target, and it may now name a later pane) and the display it inherits written
// into it; `extra: true` marks a pane beyond the protocol (planHanging: the current study's next series). Steps:
//   - One screen hangs as it is on one section. On two or more it is split: its current panes on screen 0 (the smallest
//     layout holding them), on screen 1 its prior panes with selectors of their own (CC compare), else the mirror of
//     screen 0 (the prior hung like each current pane, same layout) in place of priors that only follow a pane (CT 1x1 +
//     1x1, MR 1x3 + 1x3). A protocol with no current pane is left as it is.
//   - Screen i on section i; screens beyond the last section fold into it (`fold`, "columns" by default).
//   - A screen's unused cells take extra current panes when it hangs no prior, else stay empty; a section no screen
//     reaches takes the last screen's layout, all extra panes.
//   - Over maxPanes panes: prior panes go first, from the last section backwards, then current ones; a section keeps one
//     pane and takes the smallest layout holding what is left.
// currentOnMain: a protocol that nobody chose (it was picked by itself) also has a pane of the open study on section 0,
// if it hangs only priors there: in a cell left empty, else in one pane more (with no layout or room for one, the last).
// Pure: the protocol (a frozen built-in, say) is never changed.
function fitToStation({ protocol, sectionCount, maxPanes = HP_MAX_TOTAL_PANES, currentOnMain = false } = {}) {
  const source = protocol || {};
  const sectionTotal = Math.max(1, Math.floor(Number(sectionCount)) || 1);
  const limit = Math.max(1, Math.floor(Number(maxPanes)) || HP_MAX_TOTAL_PANES);
  const panes = (source.panes || []).map((pane) => ({ ...pane }));
  const screens = protocolScreens(source).map((screen) => ({ layout: screen.layout, items: [] }));
  // Panes past their screen's layout are dropped, as planHanging always dropped a protocol's surplus.
  panes.forEach((pane, index) => {
    const screen = screens[Math.min(paneScreen(pane), screens.length - 1)];
    if (screen.items.length < hpLayoutCells(screen.layout)) screen.items.push(index);
  });
  const currentItems = screens[0].items.filter((index) => !hpIsPriorPane(panes[index]));
  // MPR quad and other protocols with MPR views are one stack shown several ways: not split, their secondaries take extras.
  const hasViews = panes.some((pane) => pane.view);
  // Nor a paired protocol: its other study has panes of its own, side by side with the open one's as they were saved.
  if (screens.length === 1 && sectionTotal >= 2 && currentItems.length && !hasViews && !isPaired(source)) {
    // Split: the current panes on the primary, the prior on the secondary. Prior panes with selectors of their own (CC
    // compare's prior RCC/LCC) keep them; otherwise the mirror replaces any that only follow a pane (CT's).
    const ownPriors = screens[0].items.filter((index) => hpIsPriorPane(panes[index]) && hpHasOwnSelector(panes[index]));
    const primary = { layout: hpSmallestLayout(currentItems.length), items: currentItems };
    const secondary = { layout: hpSmallestLayout(ownPriors.length), items: ownPriors };
    if (!ownPriors.length) {
      secondary.layout = primary.layout;
      const mirrored = new Map(currentItems.map((index, k) => [index, panes.length + k]));
      for (const index of currentItems) {
        const { blank, sameSeriesAs, look, linked, fuse } = panes[index];
        const like = mirrored.has(sameSeriesAs) ? { sameSeriesAs: mirrored.get(sameSeriesAs) } : { sameAsPane: index };
        // With how that pane shows its series, where the protocol says so (one from before `look` has nothing to add).
        const shown = look || linked ? { ...(look && { look }), ...(linked && { linked }), ...(fuse && { fuse }) } : {};
        secondary.items.push(mirrored.get(index));
        panes.push(blank ? { study: "prior", blank: true, screen: 1 } : { study: "prior", ...like, screen: 1, ...shown });
      }
    }
    screens.splice(0, 1, primary, secondary);
  }
  // Display before anything moves: sameAsPane still names the original panes here.
  const displays = panes.map((_, index) => paneDisplay({ panes }, index));
  const extra = () => {
    panes.push({ study: "current", extra: true });
    displays.push(null);
    return panes.length - 1;
  };

  const sections = [];
  const direct = screens.length > sectionTotal ? sectionTotal - 1 : screens.length;
  for (const screen of screens.slice(0, direct)) {
    const hangsPrior = screen.items.some((index) => hpIsPriorPane(panes[index]));
    const cells = Array.from({ length: hpLayoutCells(screen.layout) }, (_, k) => {
      if (k < screen.items.length) return screen.items[k];
      return hangsPrior ? null : extra();
    });
    sections.push({ layout: screen.layout, cells });
  }
  if (screens.length > sectionTotal) sections.push(hpFoldScreens(screens.slice(sectionTotal - 1), source.fold, panes));
  const lastLayout = screens[screens.length - 1].layout;
  while (sections.length < sectionTotal) {
    sections.push({ layout: lastLayout, cells: Array.from({ length: hpLayoutCells(lastLayout) }, extra) });
  }

  const filled = (section) => section.cells.filter((index) => index != null);
  let excess = sections.reduce((sum, section) => sum + filled(section).length, 0) - limit;
  for (const prior of [true, false]) {
    for (let s = sections.length - 1; s >= 0 && excess > 0; s -= 1) {
      const kept = filled(sections[s]);
      const before = kept.length;
      for (let k = kept.length - 1; k >= 0 && excess > 0 && kept.length > 1; k -= 1) {
        if (hpIsPriorPane(panes[kept[k]]) !== prior) continue;
        kept.splice(k, 1);
        excess -= 1;
      }
      if (kept.length < before) sections[s] = hpSectionInOrder(kept, panes);
    }
  }

  if (currentOnMain && filled(sections[0]).every((index) => hpIsPriorPane(panes[index]))) {
    const { cells } = sections[0];
    const total = sections.reduce((sum, section) => sum + filled(section).length, 0);
    const lastFilled = cells.findLastIndex((index) => index != null);
    const added = extra();
    const free = cells.indexOf(null);
    const larger = hpSmallestLayout(cells.length + 1);
    if (total >= limit) cells[Math.max(0, lastFilled)] = added;
    else if (free >= 0) cells[free] = added;
    else if (hpLayoutCells(larger) > cells.length) {
      const rest = Array(hpLayoutCells(larger) - cells.length - 1).fill(null);
      sections[0] = { layout: larger, cells: [...cells, added, ...rest] };
    } else cells[cells.length - 1] = added;
  }

  const order = [];
  const sectionOf = new Map();
  sections.forEach((section, s) => filled(section).forEach((index) => {
    sectionOf.set(index, s);
    order.push(index);
  }));
  const renumbered = new Map(order.map((index, k) => [index, k]));
  const fittedPanes = order.map((index) => {
    const pane = { ...panes[index], screen: sectionOf.get(index) };
    for (const key of ["sameAsPane", "sameSeriesAs"]) {
      if (typeof pane[key] !== "number") continue;
      if (renumbered.has(pane[key])) pane[key] = renumbered.get(pane[key]);
      else delete pane[key];
    }
    if (displays[index]) pane.display = hpCopyDisplay(displays[index]);
    else delete pane.display;
    return pane;
  });
  return {
    protocol: { ...source, layout: sections[0].layout, screens: sections.map((section) => ({ layout: section.layout })), panes: fittedPanes },
    sections: sections.map((section) => ({
      layout: section.layout,
      panes: section.cells.map((index) => (index == null ? null : renumbered.get(index))),
    })),
  };
}

// planHanging's assignments over a fitted protocol, per section and cell; an empty cell is { empty: true }.
function sectionAssignments(fit, plan) {
  return ((fit && fit.sections) || []).map((section) => section.panes
    .map((index) => (index == null ? { empty: true } : (plan && plan[index]) || { empty: true })));
}

// ---- selectPrior ----

// Upper-case text with the words of a compound or run-together spine name apart: "CERVICOTHORACIC" is
// "CERVICO THORACIC", "LUMBARSPINE2V" is "LUMBAR SPINE 2V". "THORACICAORTA" stays one word.
const HP_SPINE_FULL = "CERVICAL|THORACIC|DORSAL|LUMBAR|SACRAL|SACRUM";
const HP_SPINE_STEMS = "CERV|THOR|DORS|LUMB";
const HP_SPINE_RUN_TOGETHER = new RegExp(`(?<=\\b|${HP_SPINE_FULL}|${HP_SPINE_STEMS}|SPINE)(?:`
  + `(?:${HP_SPINE_FULL})(?=[A-Z0-9])(?!AORT)`
  + `|(?:${HP_SPINE_STEMS})(?=${HP_SPINE_STEMS}|SACR|SPINE)`
  + `|SPINE(?=${HP_SPINE_STEMS}|SACR|[0-9]))`, "g");
const HP_SPINE_ENDING = new RegExp(`\\b(${HP_SPINE_FULL})[A-Z]\\b`, "g"); // "CERVICALE", "LUMBARR"
const hpSplitSpineNames = (text) => text.replace(/_/g, " ")
  .replace(/(CRANI|OCCIPIT|CERVIC|THORAC|DORS|LUMB|SACR)O(?=CERVIC|THORAC|DORS|LUMB|SACR|COCC)/g, "$& ")
  .replace(HP_SPINE_ENDING, "$1").replace(HP_SPINE_RUN_TOGETHER, "$& ");
const hpNormText = (value) => hpSplitSpineNames(String(value || "").toUpperCase()
  .replace(/[^A-Z0-9/ -]+/g, " ").replace(/\s+/g, " ").trim());

function hpKeywordHits(table, text) {
  const normalized = hpNormText(text);
  return Object.keys(table).filter((key) => table[key].test(normalized));
}

// Modality families from the codes, or from description keywords when the codes say nothing.
function hpStudyFamilies(study) {
  const fromCodes = hpModalities(study.modalities).map((code) => MODALITY_CODE_FAMILY[code]).filter(Boolean);
  return new Set(fromCodes.length ? fromCodes : hpKeywordHits(MODALITY_FAMILIES, study.studyDescription));
}

// Whether texts that name no part are of the spine: "SACROCOCCYGEAL", "C/D SPINES" and "L5-S1", but not "PICC LINE T4".
function hpIsSpineByLevel(named, texts) {
  const isOther = texts.some((text) => OTHER_BODY_PARTS.test(hpNormText(text)));
  return named.some(({ isSpine, hasVertebra }) => isSpine || (hasVertebra && !isOther));
}

const hpIsSubsequence = (word, name) => {
  let at = 0;
  for (const letter of name) if (letter === word[at]) at += 1;
  return at === word.length;
};

function hpEditDistance(a, b) {
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i += 1) {
    const next = [i];
    for (let j = 1; j <= b.length; j += 1) {
      next[j] = Math.min(next[j - 1] + 1, row[j] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    row = next;
  }
  return row[b.length];
}

// Whether a word that names no level could be one written short or with a mistake.
function hpCouldBeSpineLevel(word) {
  if (word.length < 3 || SPINE_ORDINARY_WORDS.has(word)) return false;
  return SPINE_MANGLED_NAMES.some((name) => (word[0] === name[0] && hpIsSubsequence(word, name))
    || word === name.slice(1) // "UMBAR"
    || (word.length >= 6 && hpEditDistance(word, name) <= 2));
}

// What a text is rid of before its levels are read, with "&" for AND and "~" for TO. C, T, D and L go where they mean
// something other than a level, and stay where SPINE or another level makes them one.
const HP_LETTER = `(?:${Object.keys(SPINE_LETTERS).filter((letters) => letters !== "C").join("|")})\\b`;
const HP_NAME = `(?:${HP_SPINE_FULL}|COCC|${HP_SPINE_STEMS}|[CTDLS]\\d)`;
const HP_LEVEL = `(?:${HP_LETTER}|${HP_NAME})`;
const HP_LOOSE = "(?=[\\s,/&~]|$)"; // a sign with no word right after it
const HP_VERTEBRA = "(?:[CDLS]\\d|T(?:[3-9]|1[0-2]))"; // T1 and T2 aside
const HP_NOT_A_LEVEL = `(?!\\s*(?:SPINE|[/&~+-]|${HP_LETTER}))`;
// D/T is the dorsal and thoracic spine at the start of a description or right after the modality, when levels and SPINE
// follow ("XR D/T LUMBAR SPINE", "D/T, L SPINE", but not "XR D/T LUMBAR PAIN"), and as one more level of a list (see
// hpDtInList). Elsewhere it is due to (HP_DUE_TO).
const HP_MODALITY = "(?:MRI?|CT|XR|X-?RAY|CR|DX|DR|RF)";
const HP_LEVEL_NAME = `(?:(?:${HP_SPINE_FULL}|COCCYX|COCCYGEAL|(?:${HP_SPINE_STEMS}|SACR)O?)\\b)`;
const HP_LEVELS_TO_SPINE = `[\\s,~-]*(?:(?:C\\b|${HP_LETTER}|${HP_LEVEL_NAME})[\\s,/&~+-]*)*`
  + `(?:C|${HP_LETTER.replace("\\b", "")})?(?:SPINES?|SPI?N\\b|SP\\b)`;
const HP_DT_FIRST = `(?<=^\\W*(?:${HP_MODALITY}\\W+)*)D/T\\b(?=${HP_LEVELS_TO_SPINE})`;
const HP_DT_AFTER_COMMA = "(?<=\\w\\s*,\\s*)D/T\\b"
  + `(?=\\s*,${HP_LEVELS_TO_SPINE}|${HP_LEVELS_TO_SPINE}\\s*(?:$|[^A-Z\\s]|W(?:O|ITH|ITHOUT)?\\b|VIEW))`;
// "C SPINE, D/T, L SPINE" and "C SPINE, D/T LUMBAR SPINE W/O CONTRAST" are lists: levels and no other body part before
// the comma, other levels after it. "C SPINE, D/T LUMBAR SPINE PAIN", "KNEE, D/T LUMBAR SPINE" and "LUMBAR SPINE, D/T
// LUMBAR SPINE" aren't.
function hpDtInList(dt, at, text) {
  const [before, after] = [text.slice(0, at), text.slice(at + dt.length)].map((part) => hpTextSpineLevels(part, false));
  const isOther = OTHER_BODY_PARTS.test(hpNormText(text.slice(0, at)))
    || partsOfText(hpNormText(text.slice(0, at))).some((part) => part !== "spine");
  const isList = before.levels.length && !isOther && !after.levels.some((level) => before.levels.includes(level));
  return isList ? "THORACIC" : dt;
}
// But not "D/T SPINE", "D/T L SPINE", "C/D/T SPINE" and "D/T/L SPINE".
const HP_DUE_TO = `(?<![/&+]\\s*)\\bD/T\\b(?!\\s*[/&+]\\s*(?:C\\b|[CTDLS]{1,3}SP|SPINE|${HP_LEVEL})`
  + `|[\\s~-]*(?:${HP_LETTER}[\\s/&~+-]*)*SPINE)`;
const HP_SPINE_CLEANING = [
  [/[\u2010-\u2015]/, "-"],
  [/\(([+-])\)/, "$1"], // "C(+)"
  [/[()[\]]/, " "], // "(C+)"
  [/\bAND\b/, "&"],
  [/\b(?:TO|THRU|THROUGH)\b/, "~"],
  [/\b(?:S\/P|C\/O)\b/, " "], // status post, complains of
  [HP_DT_FIRST, "THORACIC"],
  [HP_DT_AFTER_COMMA, hpDtInList],
  [HP_DUE_TO, " "],
  [`\\b(C|${HP_LETTER.replace("\\b", "")})SPINES?(?![A-Z])`, "$1 SPINE "], // "LSPINE2V"
  [/\b([CTDL])(?:SP|[ -]?SPI?N)(?![A-Z])/, "$1 SPINE "], // "CSP", "T-SPN"
  [/SPINES\b/, "SPINE"],
  [/(?<=\b(?:[CTDLS]\d{1,2})+)(?=[CTDLS]\d)/, "-"], // "L5S1"
  [/\b([CTDLS])(\d{1,2}[/-])(?=\d{1,2}\b)/, "$1$2$1"], // "C5/6"
  [/\b([234])[ -]D\b(?![-/&+])/, "$1D"], // "3 D"
  [/\b[CT][ -](?:ARM|COLLAR|CELL|SCORE|TUBE)\b/, " "],
  [`\\b\\d+\\s+T\\b${HP_NOT_A_LEVEL}`, " "], // tesla
  [/\bL(?=\s+(?:KNEE|SHOULDER|HIP|ANKLE|FOOT|HAND|WRIST|ELBOW|ARM|LEG|RIBS?)\b)/, " "], // left
  // "HEAD W/C SPINE", "C+ SPINE": contrast or a cervical spine, so left open (SPINE_JOINED_NAMES).
  [/(?<=(?<!\/)\bWO?\/)C(?=\s+SPINE)|\bC\+(?=\s+SPINE)/, "CX"],
  // Contrast: "W/C", but not "HEAD W/C-SPINE"; "WITH C"; "C+/-".
  [/(?<!\/)\bWO?\/C\b(?!-SPINE)/, " "],
  [`\\b(?:WO?|O|WITH|WITHOUT|NON|NO|IV)\\s+C\\b${HP_NOT_A_LEVEL}`, " "],
  [/\bC\+\/-/, " "],
  // "C- LUMBAR", "C+ LUMBAR": the sign is the C's. "C- AND T-SPINE" and "C-, T- AND L-SPINE" are two and three levels,
  // unless a level stands before the C.
  [`(?<=(?:SPINE|${HP_NAME}[A-Z0-9]*)\\s+)C-${HP_LOOSE}`, " "],
  [`\\bC-${HP_LOOSE}(?!\\s*[/&~]\\s*${HP_LEVEL}|,\\s*${HP_LETTER}|\\s+${HP_LETTER}-[\\s,]|\\s*SPINE)`, " "],
  [`\\bC\\+${HP_LOOSE}`, " "],
  // "+C L SPINE"; "LUMBAR+C", but not "C+T SPINE", "LUMBAR + C T SPINE" or "LUMBAR+T+C"; "C +", but not "C + THORACIC".
  [`(?<=^|\\s)(?<!(?:SPINE|${HP_NAME}[A-Z0-9]*|\\b${HP_LETTER})\\s*)[+-]C(?=\\s+${HP_LETTER})`, " "],
  [`(?<![/&+~-]\\s*${HP_LETTER}\\s*)[+-]\\s*C\\b`
    + `(?!\\s*-?SPINE|\\s*[/&+~-]?\\s*${HP_LETTER}|\\s*[+-]\\s*${HP_NAME})`, " "],
  [`\\bC\\s*[+-]\\s*(?=[A-Z0-9]|$)(?!SPINE|C\\b|${HP_LEVEL})`, " "],
].map(([pattern, text]) => [new RegExp(pattern, "g"), text]);
// T1 and T2 in an MR are weightings unless they belong to a range: "T2-T10", "C7/T1", "T1-4", "CERVICAL TO T2".
const HP_WEIGHTING = new RegExp(`(?<!${HP_VERTEBRA}\\d?\\s*[/&+~-]\\s*|(?:SPINE|${HP_NAME}[A-Z0-9]*)\\s*~\\s*)`
  + "\\bT[12]\\b"
  + `(?!\\s*[/&+~-]\\s*${HP_VERTEBRA}|\\s*~\\s*${HP_NAME}|\\s*-\\s*(?:SACRUM|COCCYX))`, "g");

// The spine levels one text names -> { levels, certain, isSpine, hasVertebra }. certain: no word of it could be one
// more level ("CERVICAL SPINE/THRC"); words that say nothing about levels are passed over. isSpine: a name or letters
// say the text is about the spine; DORSAL alone and D2 don't, a hand has both.
function hpTextSpineLevels(value, isMr) {
  let text = HP_SPINE_CLEANING.reduce((rest, [pattern, by]) => rest.replace(pattern, by),
    hpSplitSpineNames(String(value || "").toUpperCase()));
  if (isMr) text = text.replace(HP_WEIGHTING, " ");
  const tokens = [...text.matchAll(/([^A-Z0-9]*)([A-Z0-9]+)/g)].map(([, gap, word]) => ({
    word,
    isJoined: /[/&+~-]/.test(gap), // to the word before
    isTo: gap.includes("~"),
    isHyphen: gap.includes("-"),
    isSpineWord: word === "SPINE",
    isVertebra: SPINE_VERTEBRA.test(word),
    isLetter: Object.hasOwn(SPINE_LETTERS, word),
    levels: SPINE_FULL_NAMES[word] || (SPINE_VERTEBRA.test(word) ? SPINE_LETTERS[word[0]] : null),
  }));
  const hasSpineName = tokens.some((token) => token.isSpineWord || token.levels);
  for (const token of hasSpineName ? tokens : []) token.levels = token.levels || SPINE_SHORT_NAMES[token.word];
  // Letters before SPINE or a level, right to left ("C T L SPINE", "C/THORACIC"), then those joined to one before them
  // ("THORACIC/L", "C-SPINE/T"; "LUMBAR SPINE - L" is a side).
  for (let i = tokens.length - 2; i >= 0; i -= 1) {
    const [token, next] = [tokens[i], tokens[i + 1]];
    if (token.isLetter && (next.isSpineWord || (next.levels && (next.isLetter || next.isJoined)))) {
      token.levels = SPINE_LETTERS[token.word];
    }
  }
  tokens.forEach((token, i) => {
    const before = tokens[i - 1];
    if (!before || token.levels || !token.isLetter || !token.isJoined) return;
    if (before.levels || (before.isSpineWord && !token.isHyphen)) token.levels = SPINE_LETTERS[token.word];
  });

  const isLevelOrSpine = (token) => !!token && (token.isSpineWord || !!token.levels);
  const couldBeLevel = ({ word, levels, isJoined }, i) => {
    const [before, next] = [tokens[i - 1], tokens[i + 1]];
    if (levels) return false;
    if (/^[CTD]$/.test(word)) return isLevelOrSpine(before) || isLevelOrSpine(next); // "T LUMBAR SPINE"
    if (SPINE_JOINED_NAMES.has(word)) {
      return (isJoined && isLevelOrSpine(before)) || (isLevelOrSpine(next) && (next.isSpineWord || next.isJoined));
    }
    return Object.hasOwn(SPINE_SHORT_NAMES, word) || hpCouldBeSpineLevel(word);
  };
  // "C-SPINE TO L-SPINE", "CERVICAL-LUMBAR" and "C2-S1" have the thoracic spine in them.
  const isWhole = tokens.some(({ levels, isTo, isHyphen }, i) => {
    if (!levels || !(isTo || isHyphen)) return false;
    const before = tokens.slice(0, i).filter((token) => !token.isSpineWord).map((token) => token.levels || []);
    const ends = [...levels, ...(isTo ? before : before.slice(-1)).flat()];
    return ends.includes("cervical") && ends.includes("lumbar");
  });
  return {
    levels: isWhole ? SPINE_LEVELS : tokens.flatMap((token) => token.levels || []),
    certain: !tokens.some(couldBeLevel),
    isSpine: tokens.some(({ levels, isVertebra, word }) => levels && !isVertebra && word !== "DORSAL"),
    hasVertebra: tokens.some(({ isVertebra, word }) => isVertebra && word[0] !== "D"),
  };
}

// What the description, first, and each Body Part Examined say about spine levels.
function hpSpineTexts(study) {
  const parts = hpValues(study.bodyParts).map((part) => {
    const levels = BODYPART_CODE_SPINE_LEVELS[part.toUpperCase().replace(/[^A-Z]/g, "")];
    return levels ? { levels, certain: true, isSpine: true } : hpTextSpineLevels(english(part), false);
  });
  return [hpTextSpineLevels(english(study.studyDescription), hpStudyFamilies(study).has("MR")), ...parts];
}

// The spine levels a study names in its description and BodyPartExamined, as a Set; empty when it names none, or when a
// word could be one more.
function spineLevels(study) {
  const families = hpStudyFamilies(study);
  const [described, ...parts] = hpSpineTexts(study);
  if (![described, ...parts].every((named) => named.certain)) return new Set();
  const levels = new Set([described, ...parts].flatMap((named) => named.levels));
  const [description, ...partTexts] = [study.studyDescription, ...hpValues(study.bodyParts)].map((text) => hpNormText(english(text)));
  if ([description, ...partTexts].some((text) => SPINE_WHOLE.test(text))) return new Set(SPINE_LEVELS);
  if (!described.levels.length && SPINE_WHOLE_IF_UNNAMED.test(description)) {
    // "SPINE COMPLETE" with a level in BodyPartExamined: every view of it on radiographs, the whole spine in an MR or
    // CT.
    const crossSection = (families.has("MR") || families.has("CT")) && !families.has("XR") && !families.has("RF");
    if (!levels.size || crossSection) return new Set(SPINE_LEVELS);
  }
  return levels;
}

const hpIntersects = (a, b) => [...a].some((value) => b.has(value));

// ---- Relevance of a prior ----

// The body parts that the Anatomic Region Sequence of its images names.
const hpRegionParts = (study) => hpValues(study.anatomy).flatMap((text) => partsOfText(hpNormText(english(text))));

// A study's row with what its headers added (`fromHeaders`, a studySummary: the row of a study list often names no body part). The
// body parts that the headers name take the place of the row's.
function hpKnown(row) {
  const { fromHeaders, ...own } = row || {};
  if (!fromHeaders) return own;
  const both = (key) => [...new Set([...hpValues(own[key]), ...hpValues(fromHeaders[key])])];
  const isSaid = hpValues(fromHeaders.bodyParts).some((code) => partsOfCode(code).length) || hpRegionParts(fromHeaders).length > 0;
  const tags = (key) => (isSaid ? hpValues(fromHeaders[key]) : both(key));
  const isNamed = (text) => !!text && (partsOfText(hpNormText(english(text))).length > 0 || hpIsSpineByLevel([hpTextSpineLevels(english(text), false)], [text]));
  const [listed, given] = [own.studyDescription || "", fromHeaders.studyDescription || ""];
  return {
    ...own, studyDescription: !listed || (!isNamed(listed) && isNamed(given)) ? given : listed, modalities: both("modalities"), bodyParts: tags("bodyParts"),
    anatomy: tags("anatomy"), sides: both("sides"),
  };
}

// What a study is of -> { parts: Set, levels: Set of spine levels, sides: Map (sidesOfText), families }. The description says it
// before the tags do, which are often a default of the machine: they count where it names no part, and to say which part of a
// limb "UPPER EXTREMITY" is. No parts: it can't be told.
// Read once for the same words: every protocol tried asks for it of every study of the patient.
const hpAnatomies = new Map();
const HP_MOST_ANATOMIES = 1000;
function hpStudyAnatomy(row) {
  const study = hpKnown(row);
  const key = JSON.stringify([study.studyDescription, study.modalities, study.bodyParts, study.anatomy, study.sides]);
  if (!hpAnatomies.has(key)) {
    if (hpAnatomies.size >= HP_MOST_ANATOMIES) hpAnatomies.clear();
    hpAnatomies.set(key, hpReadAnatomy(study));
  }
  return hpAnatomies.get(key);
}

function hpReadAnatomy(study) {
  const families = hpStudyFamilies(study);
  const description = english(study.studyDescription);
  const [described, ...tagged] = hpSpineTexts(study);
  let parts = partsOfText(hpNormText(description));
  if (!parts.length && hpIsSpineByLevel([described], [description])) parts = ["spine"];
  const isGeneric = parts.length > 0 && parts.every((part) => part === "limb" || part === "upperlimb" || part === "lowerlimb");
  if (!parts.length || isGeneric) {
    const codes = hpValues(study.bodyParts);
    const byTags = [...codes.flatMap(partsOfCode), ...hpRegionParts(study)];
    if (!byTags.length && hpIsSpineByLevel(tagged, [description, ...codes])) byTags.push("spine");
    const finer = isGeneric ? byTags.filter((part) => isLimb(part) && parts.some((whole) => areNear(whole, part))) : byTags;
    if (finer.length) parts = finer;
  }
  if (!parts.length && families.has("MG")) parts = ["breast"];
  if (!parts.length && families.has("PT")) parts = ["whole"];
  const sides = sidesOfText(description);
  // "DIAGNOSTIC RIGHT", "RIGHT LOWER EXTREMITY" of a knee by its tag: the side of what the study turned out to be of.
  const side = parts.some((part) => sides.has(part)) ? "" : sideOfText(description);
  if (side) for (const part of parts.filter(isSided)) sides.set(part, side);
  // The side of a limb's images is not reliably that of the study; a mammogram's is.
  if (parts.includes("breast") && !sides.has("breast")) {
    const seen = new Set(hpValues(study.sides).map((side) => side.toUpperCase()));
    if (seen.size) sides.set("breast", seen.size === 1 && (seen.has("R") || seen.has("L")) ? [...seen][0] : "B");
  }
  return { parts: new Set(parts), levels: parts.includes("spine") ? spineLevels({ ...study, bodyParts: [...hpValues(study.bodyParts), ...hpValues(study.anatomy)] }) : new Set(), sides, families };
}

// How two studies' parts compare -> "same" | "near" | "other", for the pair of parts that fits best.
function hpCompareParts(current, prior, isSideFree) {
  const sideOf = ({ sides }, part) => sides.get(part) || (part === "breast" ? "B" : "");
  const isOpposite = (a, b) => (a === "R" && b === "L") || (a === "L" && b === "R");
  let best = "other";
  for (const a of current.parts) {
    for (const b of prior.parts) {
      const [mine, theirs] = [sideOf(current, a), sideOf(prior, b)];
      if (!isSideFree && isSided(a) && isSided(b) && isOpposite(mine, theirs)) continue;
      if (a !== b) {
        if (areNear(a, b)) best = "near";
        continue;
      }
      // Half of what the open study shows.
      const isOneOfTwo = !isSideFree && mine === "B" && (theirs === "R" || theirs === "L");
      if (a === "spine" && current.levels.size) {
        if (hpIntersects(current.levels, prior.levels)) return "same";
        if (!prior.levels.size) best = "near"; // which level isn't said
      } else if (isOneOfTwo) best = "near";
      else return "same";
    }
  }
  return best;
}

// A protocol's `priors`, what it leaves out as the default. A value that isn't one is the default too.
function hpPriorsRule(priors) {
  const given = hpIsObject(priors) ? priors : {};
  const oneOf = (key, values) => (values.includes(given[key]) ? given[key] : values[0]);
  return {
    bodyPart: oneOf("bodyPart", HP_PRIORS.bodyPart), laterality: oneOf("laterality", HP_PRIORS.laterality), modality: oneOf("modality", HP_PRIORS.modality),
    unknown: oneOf("unknown", HP_PRIORS.unknown), maxYears: typeof given.maxYears === "number" && given.maxYears > 0 ? given.maxYears : Infinity,
  };
}

function hpRelevance(current, prior, study, row, rule) {
  if (rule.modality === "same" && !hpIntersects(current.families, prior.families)) return "other"; // also when one can't be told
  const [day, before] = [hpDay(study), hpDay(row)];
  if (day != null && before != null && day - before > Math.ceil(rule.maxYears * 365.25)) return "other";
  if (rule.bodyPart === "any") return "same";
  if (!current.parts.size || !prior.parts.size) return rule.unknown === "show" ? "unknown" : "other";
  const grade = hpCompareParts(current, prior, rule.laterality === "any");
  return grade === "near" && rule.bodyPart === "same" ? "other" : grade;
}

// How relevant a prior is to `current` by a protocol's `priors` -> one of HP_RELEVANCE:
//   "same"     the same body part (a joint or a bone of a limb, a level of the spine), not of the other side
//   "near"     a part next to it or one that holds it, a spine without its level, a whole-body study, one side of two
//   "unknown"  what one of the two is of can't be told
//   "other"    not to be hung by itself: another part, the other side, another modality, or left out by `priors`
// Which of the two is the earlier isn't looked at. Rows: as selectPriors takes them.
function priorRelevance(current, prior, priors) {
  return hpRelevance(hpStudyAnatomy(current), hpStudyAnatomy(prior), current || {}, prior || {}, hpPriorsRule(priors));
}

// The priors to hang next to `current`, the most recent first; [] for none. Rows: { studyInstanceUID, studyDate, studyTime, studyDescription,
// modalities, accessionNumber } (optionally bodyParts, anatomy, sides, fromHeaders). A prior is dated on or before the current study
// (one without a date is none). Only those of the best relevance there is: with one of the same part, none of a part next to it.
// priors: the protocol's own.
function selectPriors(current, related, priors) {
  const study = current || {};
  const currentKey = `${study.studyDate || ""}${study.studyTime || ""}`;
  const rows = (related || [])
    .filter((row) => row && row.studyInstanceUID && row.studyInstanceUID !== study.studyInstanceUID)
    .filter((row) => /^\d{8}$/.test(String(row.studyDate || "")))
    .filter((row) => !study.studyDate || `${row.studyDate}${row.studyTime || ""}` <= currentKey)
    .sort((a, b) => `${b.studyDate}${b.studyTime || ""}`.localeCompare(`${a.studyDate}${a.studyTime || ""}`));
  if (!rows.length) return [];
  const rule = hpPriorsRule(priors);
  const anatomy = hpStudyAnatomy(study);
  const graded = rows.map((row) => ({ row, grade: hpRelevance(anatomy, hpStudyAnatomy(row), study, row, rule) }));
  const best = HP_RELEVANCE.slice(0, -1).find((grade) => graded.some((one) => one.grade === grade));
  return best ? graded.filter((one) => one.grade === best).map((one) => one.row) : [];
}

// The prior to hang next to `current`, or null.
const selectPrior = (current, related, priors) => selectPriors(current, related, priors)[0] || null;

// ---- planHanging ----

function hpSelectorMatches(pane, series, plane) {
  if (pane.modality && hpText(series.modality).toUpperCase() !== String(pane.modality).toUpperCase()) return false;
  if (pane.bodyPart && !hpText(series.bodyPart).toUpperCase().includes(String(pane.bodyPart).toUpperCase())) return false;
  if (pane.plane && plane !== pane.plane) return false;
  if (pane.laterality && hpText(series.laterality).toUpperCase() !== String(pane.laterality).toUpperCase()) return false;
  if (pane.viewPosition && hpText(series.viewPosition).toUpperCase() !== String(pane.viewPosition).toUpperCase()) return false;
  if (pane.imageTypes && pane.imageTypes.length) {
    const tokens = hpImageTypeTokens(series);
    if (!pane.imageTypes.every((rule) => tokens.includes(String(rule).toUpperCase()))) return false;
  }
  if (pane.descriptions && pane.descriptions.length) {
    const text = `${hpText(series.seriesDescription)} ${hpText(series.protocolName)}`.toLowerCase();
    if (!pane.descriptions.some((rule) => text.includes(String(rule).toLowerCase()))) return false;
  }
  if (pane.words && pane.words.length) {
    const words = `${hpText(series.seriesDescription)} ${hpText(series.protocolName)} ${hpText(series.viewPosition)}`.toLowerCase().split(/[^a-z0-9]+/);
    if (!pane.words.some((rule) => words.includes(String(rule).toLowerCase()))) return false;
  }
  return true;
}

// One study's series in rank order, and which of them have been used in this plan.
function hpPlanContext(study, label) {
  const list = (study && study.seriesList) || [];
  const ranked = rankDiagnosticSeries(list, study && study.expected);
  const info = list.map((series) => classifySeries(series));
  return {
    label,
    studyUid: study ? study.studyUid : null,
    list,
    info,
    ranked,
    diagnostic: ranked.filter((index) => info[index].diagnostic),
    used: new Set(),
    viewStacks: new Map(), // the series that panes with a view show -> whether one without a rank does
  };
}

// A view pane's assignment carries its view, and a 3D pane its preset and camera side when the protocol names them.
function hpTake(ctx, index, view, pane) {
  ctx.used.add(index);
  const assignment = { study: ctx.label, studyUid: ctx.studyUid, seriesIndex: index };
  if (view) assignment.view = view;
  if (view === "3d" && pane) {
    if (typeof pane.preset === "string" && pane.preset) assignment.preset = pane.preset;
    if (typeof pane.camera === "string" && pane.camera) assignment.camera = pane.camera;
  }
  return assignment;
}

const hpNextUnused = (ctx, indexes) => indexes.find((index) => !ctx.used.has(index));

// The next diagnostic series for a pane that asks for none of its own. A PET/CT shows both of its scans: while only one of them
// is hung, the largest stack of the other comes before another PET (one without attenuation correction, say).
const HP_PET_CT = { CT: "PT", PT: "CT" };
function hpNextDiagnostic(ctx) {
  const modality = (index) => hpText(ctx.list[index].modality).toUpperCase();
  const hung = new Set([...ctx.used].map(modality));
  const other = hung.size === 1 ? HP_PET_CT[[...hung][0]] : null;
  const scan = other && ctx.diagnostic.find((index) => !ctx.used.has(index) && hpIsStack(ctx.list[index]) && !hpIsSecondaryCapture(ctx.list[index]) && modality(index) === other);
  return scan ?? hpNextUnused(ctx, ctx.diagnostic);
}

// A pane with `view` shows an MPR of one stack, and every view pane of that study shares it, but for one whose selector
// is for another (the CT's planes beside the PET's). With a rank, the stack of that rank among those that match; a pane
// without one takes that stack only when there is no other.
function hpPickView(ctx, pane) {
  const matches = (index) => hpIsStack(ctx.list[index]) && hpSelectorMatches(pane, ctx.list[index], ctx.info[index].plane);
  const rank = Number(pane.rank) || 0;
  const stack = rank ? ctx.diagnostic.filter(matches)[rank]
    : [...ctx.viewStacks.keys()].find((index) => ctx.viewStacks.get(index) && matches(index))
      ?? ctx.diagnostic.find((index) => !ctx.used.has(index) && matches(index)) ?? [...ctx.viewStacks.keys()].find(matches);
  if (stack == null) return null;
  ctx.viewStacks.set(stack, !rank || ctx.viewStacks.get(stack) === true);
  return hpTake(ctx, stack, pane.view, pane);
}

// The nth diagnostic match of a selector (`rank`, default 0), moving on past series already hung. Null when none.
function hpPickBySelector(ctx, pane) {
  if (pane.view) {
    const view = hpPickView(ctx, pane);
    if (view) return view;
  }
  // A dose is hung where the pane asks for one.
  const from = hpText(pane.modality).toUpperCase() === "RTDOSE" ? ctx.ranked : ctx.diagnostic;
  const matches = from.filter((index) => hpSelectorMatches(pane, ctx.list[index], ctx.info[index].plane));
  const index = hpNextUnused(ctx, matches.slice(Number(pane.rank) || 0));
  return index == null ? null : hpTake(ctx, index);
}

// For a pane that asks for the third slide of a study with two: the last one that matches and hangs nowhere. After every
// pane has had its own (hpPickBySelector).
function hpPickBelowRank(ctx, pane) {
  if (!pane.rank || !hpNamesSeries(pane)) return null;
  const matches = ctx.diagnostic.filter((index) => !ctx.used.has(index) && hpSelectorMatches(pane, ctx.list[index], ctx.info[index].plane));
  return matches.length ? hpTake(ctx, matches[matches.length - 1], hpIsStack(ctx.list[matches[matches.length - 1]]) ? pane.view : undefined, pane) : null;
}

// `sameSeriesAs`: the series of another pane of the same study, shown its own way (a CT in a lung and in a bone window).
// Where that pane is gone or empty, the pane's own selector counts.
function hpPickSameSeries(ctx, slot, slots) {
  const other = slots.find((s) => s.protoIndex === slot.pane.sameSeriesAs && s !== slot && hpRole(s.pane) === hpRole(slot.pane));
  if (other && other.waiting) {
    slot.waiting = true;
    return;
  }
  const shown = other && other.assignment;
  if (!shown || !Number.isInteger(shown.seriesIndex) || shown.study !== ctx.label) {
    slot.assignment = hpMatched(hpPickBySelector(ctx, slot.pane));
    return;
  }
  slot.assignment = hpTake(ctx, shown.seriesIndex, hpIsStack(ctx.list[shown.seriesIndex]) ? slot.pane.view : undefined, slot.pane);
  if (shown.matched) slot.assignment.matched = true;
  if (shown.fallback) slot.assignment.fallback = true;
}
const hpSharesSeries = (pane) => typeof pane.sameSeriesAs === "number";

// Lowercase tokens to compare two descriptions; keeps "t1" against "t2", which a saved protocol's words drop.
function hpComparisonWords(series) {
  const text = hpText(series.seriesDescription) || hpText(series.protocolName);
  return new Set(text.toLowerCase().split(/[^a-z0-9]+/).filter((word) => word.length >= 2 && !/^\d+$/.test(word)));
}

const hpSameView = (a, b) => hpText(a.laterality).toUpperCase() === hpText(b.laterality).toUpperCase()
  && hpText(a.viewPosition).toUpperCase() === hpText(b.viewPosition).toUpperCase();

// `sameAsPane`: the unused prior diagnostic series most like the series in that pane: same modality, then same laterality
// and view position (a prior RCC under the current RCC), then same plane, then most description words in common; ties go
// to the better ranked. Nothing to compare with, or no diagnostic series left: the prior's first unused series in rank
// order. referenceMatched: the pane followed matched its own selector; the prior then counts as matched when it shows the
// same view, so display rules written for the reference (a flip for a right CC) never reach another view.
function hpPickLikeSeries(ctx, reference, referencePlane, referenceMatched = false) {
  const candidates = ctx.diagnostic.filter((index) => !ctx.used.has(index));
  if (!reference || candidates.length === 0) {
    const index = hpNextUnused(ctx, ctx.ranked);
    return index == null ? null : hpTake(ctx, index);
  }
  const words = hpComparisonWords(reference);
  const modality = hpText(reference.modality).toUpperCase();
  const score = (index) => {
    const series = ctx.list[index];
    const shared = [...hpComparisonWords(series)].filter((word) => words.has(word)).length;
    return [
      hpText(series.modality).toUpperCase() === modality ? 1 : 0,
      hpSameView(series, reference) ? 1 : 0,
      referencePlane && ctx.info[index].plane === referencePlane ? 1 : 0,
      shared,
    ];
  };
  let best = candidates[0];
  let bestScore = score(best);
  for (const index of candidates.slice(1)) {
    const candidateScore = score(index);
    const firstDifference = candidateScore.findIndex((value, k) => value !== bestScore[k]);
    if (firstDifference >= 0 && candidateScore[firstDifference] > bestScore[firstDifference]) {
      best = index;
      bestScore = candidateScore;
    }
  }
  const assignment = hpTake(ctx, best);
  if (referenceMatched && bestScore[1]) assignment.matched = true;
  return assignment;
}

// Whether a pane's selector names something of a series (what its header says): such a pane is for a series of its own, and
// without a match it waits while more of the study's series may come.
const HP_NAMING_KEYS = ["modality", "bodyPart", "plane", "laterality", "viewPosition"];
function hpNamesSeries(pane) {
  return HP_NAMING_KEYS.some((key) => pane[key] != null && String(pane[key]) !== "") || ["descriptions", "words", "imageTypes"].some((key) => Array.isArray(pane[key]) && pane[key].length > 0);
}

// Whether the study has an unused diagnostic series of the reference's modality and view: what a prior pane that follows it
// is for.
function hpHasLike(ctx, reference) {
  if (!reference) return true;
  const modality = hpText(reference.modality).toUpperCase();
  return ctx.diagnostic.some((index) => !ctx.used.has(index) && hpText(ctx.list[index].modality).toUpperCase() === modality && hpSameView(ctx.list[index], reference));
}

const hpMatched = (assignment) => {
  if (assignment) assignment.matched = true;
  return assignment;
};

// The panes this plan works on. A protocol longer than paneCount loses its surplus BEFORE planning, so a dropped pane
// never takes a series a kept pane would fall back to; with priorsLast the prior panes are the last to go.
function hpEffectivePanes(protocol, paneCount, priorsLast) {
  const panes = ((protocol && protocol.panes) || []).map((pane, protoIndex) => ({ pane, protoIndex }));
  if (!priorsLast) return panes.slice(0, paneCount);
  const priors = panes.filter((slot) => hpIsPriorPane(slot.pane)).slice(0, paneCount);
  const keep = new Set([...panes.filter((slot) => !hpIsPriorPane(slot.pane)).slice(0, paneCount - priors.length), ...priors]);
  return panes.filter((slot) => keep.has(slot));
}

// Which series goes in which pane. current: { studyUid, seriesList, expected? (rankDiagnosticSeries) }. prior: the same, or "pending" while the related
// search runs, or null when no relevant prior exists. others: { third?, fourth? }, the same for a protocol's further studies. paneCount defaults to the protocol's own panes. A station's protocol
// comes from fitToStation, and its paneCount is that protocol's panes.
// -> an array of length paneCount of { study: "current"|"prior", studyUid, seriesIndex, view?, matched?, display? } |
// { pending: true } | { waiting: true, study } | { empty: true, missing?, blank? }. missing: a paired protocol's other study isn't there; blank: the protocol leaves the pane empty. matched: the series is the one the pane's selector asked for (for a prior pane
// following another, the same view as there); a fallback is not. display: the pane's display rules (its own or inherited,
// paneDisplay), only on a matched assignment: a rule never flips an image it was not written for.
//
// No series is used twice per study, with one deliberate exception, one stack shown several ways: panes with `view`
// share a stack, and a current pane's `sameAsPane` naming such a pane shows the stack itself (MPR quad's source stack).
// No stack to build views from: those panes hang like any other, and nothing repeats.
//
// Current panes are planned before prior panes and never depend on the prior, so a re-run after the related search
// settles gives the current panes the same answer. Selectors are resolved for all panes before any pane falls back, so
// a missing RCC does not take the LCC its own pane wants.
//   - A current selector with no match: next unused diagnostic series, then empty.
//   - A pane beyond the protocol's (`extra: true`, or paneCount larger): next unused current series in rank order,
//     which may be a non-diagnostic one, then empty.
//   - A prior selector with no match: the prior's first unused ranked series. No prior, or nothing left in it: next
//     unused current diagnostic series, then empty.
//   - Nothing at all hung although the study has series (only a KOS, say): the first pane opens its first ranked series.
//     While the study isn't complete (`complete`) that pane is { waiting: true } instead: what it shows doesn't depend on
//     whether a report or the images came first. Once complete, the assignment has `fallback: true` and `standsIn: true`.
//
// Options:
//   priorsLast: true moves prior and pending assignments to the end of the array, after empty ones (a reading station
//     filled the primary window from the front and secondary screens from the back before it laid panes out by screen). fitToStation places
//     panes by screen instead; kept for compatibility.
//   activeSeriesIndex: the series a pane marked `active` shows (Compare to prior); without it, that pane ranks as usual.
//   complete: { current, prior }, whether all of each study's series are known (a study that is still arriving may have
//     more to come). Given, a pane that names its series (a modality, laterality, view, plane, body part or description)
//     and finds no match in a study that isn't complete is { waiting: true }: it takes no other series meanwhile, nor
//     does a pane that follows it (sameAsPane), nor a prior pane following a current one while the prior has no series
//     of that modality and view. Once the study is complete such a pane falls back as above, and its assignment has
//     `fallback: true`. Without it every study counts as complete and nothing is marked.
//   held: the answer of the last plan of the same panes, with its indexes of this seriesList. A pane that names no series
//     keeps the one of the open study that it had, whatever ranks before it now: what came since goes to the other panes, and
//     no series is hung in two of them.
function planHanging({ protocol, current, prior, others = null, paneCount, priorsLast = false, activeSeriesIndex = null, complete = null, held = null }) {
  const marking = !!complete;
  const isAllOf = (role) => !complete || complete[role] !== false;
  const currentComplete = isAllOf("current");
  const count = paneCount != null ? Math.max(0, Number(paneCount) || 0) : ((protocol && protocol.panes) || []).length;
  const cur = hpPlanContext(current, "current");
  const given = { ...others, prior };
  const hasStudy = (role) => !!(given[role] && typeof given[role] === "object" && (given[role].seriesList || []).length > 0);
  const contexts = { current: cur };
  for (const role of HP_ROLES.slice(1)) contexts[role] = hpPlanContext(hasStudy(role) ? given[role] : null, role);

  const slots = hpEffectivePanes(protocol, count, priorsLast);
  const byProtoIndex = new Map(slots.map((slot) => [slot.protoIndex, slot]));
  const paired = isPaired(protocol);
  const hung = slots.filter((slot) => !slot.pane.blank && !hpSharesSeries(slot.pane));
  const currentSlots = hung.filter((slot) => !hpIsPriorPane(slot.pane) && !slot.pane.extra);
  const extraSlots = hung.filter((slot) => !hpIsPriorPane(slot.pane) && slot.pane.extra);
  const sharing = (role) => slots.filter((slot) => !slot.pane.blank && hpSharesSeries(slot.pane) && hpRole(slot.pane) === role);
  const heldAt = (i) => {
    const kept = held && held[i];
    if (!kept || kept.study !== "current" || kept.view || kept.standsIn || !Number.isInteger(kept.seriesIndex) || !cur.list[kept.seriesIndex] || cur.used.has(kept.seriesIndex)) return null;
    const { fallback, matched } = kept;
    return { ...hpTake(cur, kept.seriesIndex), ...(matched ? { matched } : {}), ...(fallback ? { fallback } : {}) };
  };
  // A prior's pane has a series of the open study only while there is no such prior.
  const mayHold = ({ pane }) => (hpIsPriorPane(pane) ? !paired && hpRole(pane) === "prior" && !given.prior : !(pane.active && Number.isInteger(activeSeriesIndex)) && !hpNamesSeries(pane) && typeof pane.sameAsPane !== "number");
  for (const slot of hung) {
    if (slot.pane.view || !mayHold(slot)) continue;
    // A second PET gives way to the CT that has come since, and the other way round.
    const kept = hpIsPriorPane(slot.pane) && held && held[slot.protoIndex] ? cur.list[held[slot.protoIndex].seriesIndex] : null;
    const next = kept ? cur.list[hpNextDiagnostic(cur)] : null;
    const isMissing = next && HP_PET_CT[hpText(kept.modality).toUpperCase()] === hpText(next.modality).toUpperCase() && ![...cur.used].some((index) => cur.list[index].modality === next.modality);
    if (!isMissing) slot.held = heldAt(slot.protoIndex);
  }

  // Current selectors.
  for (const slot of currentSlots) {
    const pane = slot.pane;
    if (slot.held) slot.assignment = slot.held;
    else if (pane.active && Number.isInteger(activeSeriesIndex) && cur.list[activeSeriesIndex] && !cur.used.has(activeSeriesIndex)) {
      slot.assignment = hpMatched(hpTake(cur, activeSeriesIndex));
    } else if (typeof pane.sameAsPane !== "number") {
      slot.assignment = hpMatched(hpPickBySelector(cur, pane));
      if (!slot.assignment && !currentComplete && hpNamesSeries(pane)) slot.waiting = true;
    }
  }
  for (const slot of currentSlots) {
    const reference = typeof slot.pane.sameAsPane === "number" ? byProtoIndex.get(slot.pane.sameAsPane) : null;
    if (reference && reference.assignment && reference.assignment.view) {
      slot.assignment = hpMatched(hpTake(cur, reference.assignment.seriesIndex));
    } else if (reference && reference.waiting) {
      slot.waiting = true;
    }
  }
  for (const slot of currentSlots) {
    if (!slot.assignment && !slot.waiting) slot.assignment = hpMatched(hpPickBelowRank(cur, slot.pane));
  }
  // Current panes that matched nothing, then panes beyond the protocol's.
  for (const slot of currentSlots) {
    if (slot.assignment || slot.waiting) continue;
    const index = hpNextDiagnostic(cur);
    slot.assignment = index == null ? null : hpTake(cur, index);
    if (slot.assignment && marking && hpNamesSeries(slot.pane)) slot.assignment.fallback = true;
  }
  for (const slot of sharing("current")) hpPickSameSeries(cur, slot, slots);
  for (const slot of extraSlots) {
    if (slot.held) {
      slot.assignment = slot.held;
      continue;
    }
    const index = hpNextUnused(cur, cur.ranked);
    slot.assignment = index == null ? null : hpTake(cur, index);
  }
  const extras = [];
  while (slots.length + extras.length < count) {
    const index = hpNextUnused(cur, cur.ranked);
    extras.push({ assignment: index == null ? null : hpTake(cur, index) });
  }
  const openSlots = [...currentSlots, ...extraSlots, ...extras];
  if (openSlots.length && !openSlots.some((slot) => slot.assignment) && !slots.some((slot) => slot.waiting) && cur.ranked.length) {
    // Only a report, say: while more of the study may come, the pane waits for an image. A document that is hung because
    // none came in time (or there is none) stands in for it: it gives way to one that still comes.
    if (!currentComplete && currentSlots.length) openSlots[0].waiting = true;
    else {
      openSlots[0].assignment = hpTake(cur, cur.ranked[0]);
      if (marking) Object.assign(openSlots[0].assignment, { fallback: true, standsIn: true });
    }
  }

  // The other studies' panes: their own selectors first, as for the current panes (a missing prior RCC must not take the
  // LCC). Where the protocol was turned, those that others follow may be of any role: the followed go first.
  const slotsOf = (role) => hung.filter((slot) => hpRole(slot.pane) === role);
  const follows = (role) => slotsOf(role).some((slot) => typeof slot.pane.sameAsPane === "number");
  const roles = HP_ROLES.slice(1).filter((role) => slotsOf(role).length || sharing(role).length);
  for (const role of [...roles.filter((r) => !follows(r)), ...roles.filter(follows)]) {
    const pri = contexts[role];
    const isAll = isAllOf(role);
    const isPending = given[role] === "pending";
    // Of a protocol that says which studies it needs, the pane is for that study, and for nothing of this one.
    const isOnlyFor = paired || role !== "prior";
    const which = role === "prior" ? {} : { study: role };
    if (hasStudy(role)) {
      for (const slot of slotsOf(role)) {
        if (typeof slot.pane.sameAsPane === "number") continue;
        slot.assignment = hpMatched(hpPickBySelector(pri, slot.pane));
        if (!slot.assignment && !isAll && hpNamesSeries(slot.pane)) slot.waiting = true;
      }
      for (const slot of slotsOf(role)) {
        if (!slot.assignment && !slot.waiting) slot.assignment = hpMatched(hpPickBelowRank(pri, slot.pane));
      }
    }
    for (const slot of slotsOf(role)) {
      if (isPending) {
        slot.assignment = { pending: true, ...which };
        continue;
      }
      if (slot.waiting) continue;
      if (hasStudy(role) && !slot.assignment) {
        const pane = slot.pane;
        if (typeof pane.sameAsPane === "number") {
          const reference = byProtoIndex.get(pane.sameAsPane);
          const followed = reference && reference.assignment && reference.assignment.study && reference.assignment.study !== role && Number.isInteger(reference.assignment.seriesIndex) ? reference.assignment : null;
          const ref = followed && contexts[followed.study];
          const like = followed ? hpHasLike(pri, ref.list[followed.seriesIndex]) : true;
          if ((reference && reference.waiting) || (!like && !isAll)) {
            slot.waiting = true;
            continue;
          }
          slot.assignment = followed
            ? hpPickLikeSeries(pri, ref.list[followed.seriesIndex], ref.info[followed.seriesIndex].plane, followed.matched === true)
            : hpPickLikeSeries(pri, null);
          if (slot.assignment && pane.view && hpIsStack(pri.list[slot.assignment.seriesIndex])) {
            slot.assignment = { ...hpTake(pri, slot.assignment.seriesIndex, pane.view, pane), ...slot.assignment };
          }
          if (slot.assignment && marking && !like) slot.assignment.fallback = true;
        } else {
          slot.assignment = hpPickLikeSeries(pri, null);
          if (slot.assignment && marking && hpNamesSeries(pane)) slot.assignment.fallback = true;
        }
      }
      if (isOnlyFor) {
        if (!hasStudy(role)) slot.assignment = { empty: true, missing: true, ...which };
      } else if (!slot.assignment && slot.held) {
        slot.assignment = slot.held;
      } else if (!slot.assignment) {
        const index = hpNextDiagnostic(cur);
        slot.assignment = index == null ? null : hpTake(cur, index);
        // A series of the open study where the prior's is to go: one of the prior that comes later is better.
        if (slot.assignment && marking) slot.assignment.fallback = true;
      }
    }
    for (const slot of sharing(role)) {
      if (isPending) slot.assignment = { pending: true, ...which };
      else if (hasStudy(role)) hpPickSameSeries(pri, slot, slots);
      else if (isOnlyFor) slot.assignment = { empty: true, missing: true, ...which };
    }
  }
  if (slots.length && !slots.some((slot) => slot.assignment || slot.waiting) && !extras.some((slot) => slot.assignment) && cur.ranked.length) {
    // Not over a pane that is empty on purpose, unless there is no other.
    (slots.find((slot) => !slot.pane.blank) || slots[0]).assignment = hpTake(cur, cur.ranked[0]);
  }
  for (const slot of slots) {
    const display = slot.assignment && slot.assignment.matched ? paneDisplay(protocol, slot.protoIndex) : null;
    if (display) slot.assignment.display = hpCopyDisplay(display);
    // How the pane shows its series, for the series it was written for; which panes it is linked with, whatever it shows.
    if (slot.assignment && slot.assignment.matched && slot.pane.look) slot.assignment.look = slot.pane.look;
    if (slot.assignment && slot.pane.linked) slot.assignment.linked = slot.pane.linked;
  }
  // `fuse`: the pane's series fused with the diagnostic stack that its selector asks for, else the first of that modality,
  // in the same study or the one that `fuse.study` names (it may also hang in another pane: fusing uses no pane). None, or only
  // the pane's own series: the pane hangs unfused.
  for (const slot of slots) {
    const a = slot.assignment;
    if (!a || !slot.pane.fuse || !Number.isInteger(a.seriesIndex)) continue;
    const role = slot.pane.fuse.study || a.study;
    const isOther = role !== a.study;
    if (isOther && given[role] === "pending") {
      a.fuse = { pending: true, study: role };
      continue;
    }
    const ctx = contexts[role];
    const modality = hpText(slot.pane.fuse.modality).toUpperCase();
    const stacks = ctx.diagnostic.filter((i) => (isOther || i !== a.seriesIndex) && hpIsStack(ctx.list[i]) && hpText(ctx.list[i].modality).toUpperCase() === modality);
    const matches = stacks.filter((i) => hpSelectorMatches(slot.pane.fuse, ctx.list[i], ctx.info[i].plane));
    const index = matches[Number(slot.pane.fuse.rank) || 0] ?? matches[0] ?? stacks[0];
    if (index == null) continue;
    a.fuse = { seriesIndex: index, ...(isOther ? { study: role, studyUid: ctx.studyUid } : {}) };
    if (!matches.length) a.fuse.fallback = true; // another one than it asks for
    if (slot.pane.fuse.look) a.fuse.look = slot.pane.fuse.look;
  }

  const out = [...slots, ...extras].map((slot) => slot.assignment || (slot.waiting ? { waiting: true, study: hpRole(slot.pane) } : slot.pane && slot.pane.blank ? { empty: true, blank: true } : { empty: true }));
  if (!priorsLast) return out;
  // Series first, so the front (the primary window) gets the same answer however the prior turns out.
  const isPriorAssignment = (assignment) => assignment.pending === true || hpIsPriorPane(assignment);
  const ofOpen = out.filter((a) => !isPriorAssignment(a));
  return [...ofOpen.filter((a) => !a.empty), ...ofOpen.filter((a) => a.empty), ...out.filter(isPriorAssignment)];
}

// What every screen shows: the protocol fitted to sectionCount screens and planned over them. -> { fit, plan, sections }: fit
// is fitToStation's answer, sections[i] the assignments of screen i's cells. The viewer (HangingController) and
// planOpen (src/hanging/plan-open.js) both hang by this.
// prior: planHanging's, or a function of the fitted protocol that gives it: whether a prior is needed depends on the fit. others:
// the same for the third and the fourth study, as { third, fourth }.
// currentOnMain: fitToStation's. complete, held: planHanging's; `plan` is what the next plan's `held` takes.
function planSections({
  protocol, sectionCount = 1, maxPanes, current, prior, others = null, activeSeriesIndex = null, currentOnMain = false, complete = null, held = null,
}) {
  const fit = fitToStation({ protocol, sectionCount, maxPanes, currentOnMain });
  const plan = planHanging({
    protocol: fit.protocol,
    current,
    prior: typeof prior === "function" ? prior(fit.protocol) : prior,
    others: typeof others === "function" ? others(fit.protocol) : others,
    paneCount: fit.protocol.panes.length,
    activeSeriesIndex,
    complete,
    held,
  });
  return { fit, plan, sections: sectionAssignments(fit, plan) };
}

// A cell with nothing in it, and nothing to come or to say: `blank` is empty on purpose, `missing` and `refused` have words.
const hpIsLeftOver = (cell) => !cell || (!!cell.empty && !cell.blank && !cell.missing && !cell.refused);

// The page's own screen (section 0) without the panes that the study leaves empty: an empty pane is room that the images could
// have. Rows and columns with nothing in them go; where empty panes are still left between the others, these move together
// into the layout with the fewest left over. Panes of several studies do that only in one row: in more, a prior would
// stand above another view than its own. Never dropped: a pane that waits, one that says why it is empty, and one that the
// protocol leaves empty on purpose. A protocol with emptyPanes "keep" stays as it is.
// cells: section 0's assignments. -> { layout, kept }: for each pane of the layout the cell it is, null for one with nothing.
function dropEmptyPanes(fit, cells) {
  const { layout, panes } = fit.sections[0];
  const all = cells.map((_, i) => i);
  const full = all.filter((i) => !hpIsLeftOver(cells[i]));
  if (!full.length || full.length === cells.length || fit.protocol.emptyPanes === "keep") return { layout, kept: all };
  const columns = hpLayoutShape(layout)[1];
  const lines = (of) => [...new Set(full.map(of))].sort((a, b) => a - b);
  const [rowsLeft, columnsLeft] = [lines((i) => Math.floor(i / columns)), lines((i) => i % columns)];
  const tight = hpLayoutOfShape(rowsLeft.length, columnsLeft.length);
  const isOfSeveral = new Set(full.map((i) => hpRole(fit.protocol.panes[panes[i]]))).size > 1;
  const packed = Object.keys(HP_LAYOUT_SHAPES)
    .filter((name) => hpLayoutCells(name) >= full.length && (!isOfSeveral || hpLayoutShape(name)[0] === 1))
    .sort((a, b) => hpLayoutCells(a) - hpLayoutCells(b))[0];
  if (packed && hpLayoutCells(packed) < (tight ? hpLayoutCells(tight) : cells.length)) {
    return { layout: packed, kept: Array.from({ length: hpLayoutCells(packed) }, (_, k) => full[k] ?? null) };
  }
  return tight ? { layout: tight, kept: rowsLeft.flatMap((row) => columnsLeft.map((column) => row * columns + column)) } : { layout, kept: all };
}

// A screen other than the first that the plan leaves with nothing at all (a protocol puts the prior there and there is
// none, or the study has fewer series than panes) is never left blank: its panes get the current study's diagnostic
// series that no screen shows, in list order. A screen with something on it, or with a pane that waits for the prior,
// stays as planned. sections: planSections' sections (cells; section 0 is the page's own). current: { studyUid,
// seriesList }. -> new sections, the same cells where nothing changed.
function fillEmptySections(sections, current) {
  const list = (current && current.seriesList) || [];
  if (!current || !list.length) return sections;
  const shown = new Set();
  for (const cells of sections) {
    for (const cell of cells || []) {
      if (cell && cell.studyUid === current.studyUid && Number.isInteger(cell.seriesIndex)) shown.add(cell.seriesIndex);
    }
  }
  const isBlank = (cell) => !!cell && !!cell.blank; // empty on purpose
  const isBare = (cell) => !cell || (cell.empty && !cell.refused && !cell.pending);
  return sections.map((cells, i) => {
    if (i === 0 || !cells || !cells.length || !cells.every(isBare)) return cells;
    return cells.map((cell) => {
      if (isBlank(cell)) return cell;
      const index = list.findIndex((series, at) => !shown.has(at) && classifySeries(series).diagnostic);
      if (index < 0) return cell;
      shown.add(index);
      return { study: "current", studyUid: current.studyUid, seriesIndex: index, extra: true };
    });
  });
}

const protocolHangsPrior = (protocol) => rolesHung(protocol).length > 0;

// Same patient by study metadata: PatientID and PatientBirthDate, both present and equal, and no other issuer of the
// ID where both studies name one. Anything less is "not provably the same patient" and is refused. -> "" for the same
// patient, else what speaks against it, for a person to read. Values that stand for "unknown" ("0", 19000101) are
// compared as they are: a study that is shown has its patient beside it. The automatic registration takes them for no
// proof (registration-controller.js _onePatient).
function patientProblem(a, b) {
  const text = (study, name) => {
    const value = study && study[name];
    return String(Array.isArray(value) ? value[0] : value == null ? "" : value).trim();
  };
  const both = (name) => [text(a, name), text(b, name)];
  const [id, otherId] = both("PatientID");
  if (!id || !otherId) return t("no Patient ID to compare");
  if (id !== otherId) return t("another Patient ID");
  const [birthDate, otherBirthDate] = both("PatientBirthDate");
  if (!birthDate || !otherBirthDate) return t("no birth date to compare");
  if (birthDate !== otherBirthDate) return t("another birth date");
  const [issuer, otherIssuer] = both("IssuerOfPatientID");
  return issuer && otherIssuer && issuer !== otherIssuer ? t("another issuer of the Patient ID") : "";
}

const isSamePatient = (a, b) => patientProblem(a, b) === "";

// What stands where a study would be that isn't shown because of `problem` (patientProblem).
const refusedText = (problem) => t("Not shown: this may be a different patient ({problem})", { problem });

// Why the study `other` may not be shown beside the open one, "" when it may; both as the StudyStore has them
// ({ studyInstanceUID, metadata }). Everything that shows a second study asks here: panes, overlays, a protocol's
// prior, the list of studies, the documents. A source that knows which studies are one patient's says so with
// samePatient(openStudyUid, studyUid), and what their headers say then doesn't count; without it patientProblem does.
function studyRefusal(source, open, other) {
  if (open && other && open.studyInstanceUID === other.studyInstanceUID) return "";
  if (!open || !other) return refusedText(t("no study to compare"));
  if (!source || typeof source.samePatient !== "function") {
    const problem = patientProblem(open.metadata, other.metadata);
    return problem && refusedText(problem);
  }
  let same = false;
  try {
    same = source.samePatient(open.studyInstanceUID, other.studyInstanceUID) === true;
  } catch (error) {
    console.warn("[viewer] the source did not say whose study this is:", (error && error.message) || error);
  }
  return same ? "" : refusedText(t("not among this patient's studies"));
}

// What of `other`, which the source says is of the open study's patient, isn't as in the open study: {differs, unsaid,
// isNews, isOtherIssuer, items}, the first two for a person to read ("Patient ID, name"; "" for none). Where `differs` or `isNews` is there,
// the study's own details stand wherever it is shown: the window, which names the open study's patient, says nothing of
// them.
//   differs  other details, or ones that the open study doesn't have
//   unsaid   ones that the open study has and `other` doesn't
//   isNews   `other` has one that the open study has not said yet
//   isOtherIssuer  `differs` names the issuer of the Patient ID
//   items    each of these details, as the headers have it: [{name (the attribute), kind: "differs" | "unsaid" | "news",
//            open, other}], "" for one that isn't there
// That a study doesn't have a detail is known once a header of it is here (source.headed; a source without that has
// them all). An issuer that only one of them has is neither. Names are compared without case, repeated spaces and empty
// components at the end ("DOE^JANE^").
function otherDetails(source, open, other) {
  const out = { differs: "", unsaid: "", isNews: false, isOtherIssuer: false, items: [] };
  if (!open || !other || open.studyInstanceUID === other.studyInstanceUID || !source || typeof source.samePatient !== "function") return out;
  const value = (study, name) => String([].concat((study.metadata || {})[name] ?? "")[0] ?? "").trim();
  const plain = (name) => name.toUpperCase().replace(/\s*([\^=])\s*/g, "$1").replace(/\s+/g, " ").replace(/\^+(?==|$)/g, "").replace(/=+$/, "");
  const isHeaded = (study) => !!study.metadata && (typeof source.headed !== "function" || source.headed(study.studyInstanceUID));
  const [openSaysAll, otherSaysAll] = [isHeaded(open), isHeaded(other)];
  const differs = [];
  const unsaid = [];
  const add = (name, kind) => out.items.push({ name, kind, open: value(open, name), other: value(other, name) });
  for (const [name, said, as] of [["PatientID", t("Patient ID")], ["PatientBirthDate", t("birth date")], ["PatientName", t("name"), plain]]) {
    const [one, two] = [value(open, name), value(other, name)].map(as || String);
    const [issuer, its] = name === "PatientID" ? [value(open, "IssuerOfPatientID"), value(other, "IssuerOfPatientID")] : [];
    if (one && two ? one !== two : two && openSaysAll) {
      differs.push(said);
      add(name, "differs");
    }
    else if (issuer && its && issuer !== its) {
      out.isOtherIssuer = true;
      differs.push(t("issuer of the Patient ID"));
      add("IssuerOfPatientID", "differs");
    }
    else if (two && !one) {
      out.isNews = true;
      add(name, "news");
    }
    if (one && !two && otherSaysAll) {
      unsaid.push(said);
      add(name, "unsaid");
    }
  }
  return Object.assign(out, { differs: differs.join(", "), unsaid: unsaid.join(", ") });
}

// What otherDetails says, as the lines that stand below the study's own details: [{kind: "differs" | "unsaid", text}].
function detailLines({ differs, unsaid }) {
  return [
    ...(differs ? [{ kind: "differs", text: t("Not as in the open study: {details}", { details: differs }) }] : []),
    ...(unsaid ? [{ kind: "unsaid", text: t("Not said in this study: {details}", { details: unsaid }) }] : []),
  ];
}

// ---- What may be stored of a study (hanging-save.js) ----

// The words of the patient's names and numbers: none of them is stored, should a description carry them.
function hpForbiddenWords(study) {
  const values = [study.patientName, study.PatientName, study.patientId, study.PatientID, study.accessionNumber, study.AccessionNumber];
  return new Set(values.flatMap((value) => hpText(value).toLowerCase().split(/[^a-z0-9]+/)).filter(Boolean));
}

// Tag values copied into a selector are short codes: anything else (a free-text value in a CS tag) stays out.
const hpCodeValue = (value) => {
  const text = hpText(value).toUpperCase();
  return /^[A-Z][A-Z0-9 _-]{0,31}$/.test(text) ? text : null;
};

const HP_DIRECTION_AXIS = { A: "ap", P: "ap", R: "rl", L: "rl", H: "hf", F: "hf" };
const HP_DISPLAY_SIZES = new Set(["fit", "group", "true"]);

// Patient direction letters, each from another axis, at most `most` (and exactly that many when `exact`). Null otherwise.
function hpDirections(value, most, exact) {
  if (!Array.isArray(value) || value.length > most || (exact && value.length !== most)) return null;
  const letters = value.map((letter) => String(letter || "").toUpperCase());
  const axes = letters.map((letter) => HP_DIRECTION_AXIS[letter]);
  return axes.every(Boolean) && new Set(axes).size === axes.length ? letters : null;
}

// A pane's display rules as a protocol holds them: members that do not fit are left
// out, and nothing left means no display.
function hpSavedDisplay(display) {
  if (!display || typeof display !== "object") return null;
  const out = {};
  const orient = hpDirections(display.orient, 2, true);
  if (orient) out.orient = orient;
  const align = hpDirections(display.align, 2, false);
  if (align && align.length) out.align = align;
  if (HP_DISPLAY_SIZES.has(display.size)) out.size = display.size;
  return Object.keys(out).length ? out : null;
}

// The rules as one object: module.exports in node; DVHangingRules for the headless module (src/hanging/rules.js), which
// loads this file as an ES module. A viewer on the same page keeps its own on DV then.
const rules = {
  classifySeries, isForProcessing: hpIsForProcessing, hpPlaneFromOrientation, rankDiagnosticSeries, selectProtocol, chooseProtocol, hangingFill, dropEmptyPanes,
  protocolCandidates, bindProtocol, companionsOf, isPaired, isPriorRule, studyRules, rolesHung, HP_ROLES, studySummary, spineLevels, selectPrior, selectPriors, priorRelevance, hpPriorsRule, HP_RELEVANCE, HP_PRIORS, planHanging,
  protocolScreens, paneScreen, paneDisplay, fitToStation, sectionAssignments, planSections, protocolHangsPrior,
  fillEmptySections, isSamePatient, patientProblem, refusedText, studyRefusal, otherDetails, detailLines,
  BUILTIN_PROTOCOLS, protocolLabel, hpStationPaneLimit, hpDirections, hpLayoutCells, HP_LAYOUT_SHAPES,
  HP_DISPLAY_SIZES, HP_MAX_PANES, HP_MAX_TOTAL_PANES, HP_MAX_PANES_PER_PANE_CONTEXTS, HP_MAX_STUDIES, HP_MAX_PRIOR,
  hpSelectorMatches, hpForbiddenWords, hpCodeValue, hpText, hpModalities, hpValues, hpImageTypeTokens, hpIsStack, hpSavedDisplay, hpHangable,
  HP_NON_DIAGNOSTIC_MODALITIES, HP_MONTH_WORDS, HP_FILLER_WORDS,
};
if (typeof module !== "undefined" && module.exports) module.exports = rules;
if (isModule) globalThis.DVHangingRules = rules;
// What other files use.
else Object.assign(DV, { BUILTIN_PROTOCOLS, hpStationPaneLimit, classifySeries, hpIsForProcessing, selectProtocol, chooseProtocol, dropEmptyPanes,
  protocolCandidates, bindProtocol, companionsOf, isPaired, studyRules, rolesHung, HP_ROLES, hangingRules: rules, studySummary, planSections, fillEmptySections, protocolHangsPrior, selectPrior, priorRelevance, hpHangable,
  isSamePatient, patientProblem, refusedText, studyRefusal, otherDetails, detailLines, hpPlaneFromOrientation, protocolLabel });
// At a file's top level `this` is undefined only in an ES module (a bundler keeps to that too). That one leaves no DV.
})(this === undefined ? {} : (globalThis.DV = globalThis.DV || {}), this === undefined);

// The basic report as a Comprehensive SR (TID 2000 Basic Diagnostic Imaging Report) any viewer shows, with the report's text
// and measurement choice kept in the private block so this viewer's Report tab re-opens it (src/viewer/report-tab.js).
// A trimmed port of the server builder of the product this viewer descends from: one unsigned document, no versions,
// signing, addenda, rich-text sections or figures.
//
//   buildReportSr({facts, metadata, report: {findings, impression}, measurements, by, user, supersedes, predecessor?, now?})
//     -> {kind: "sr", dataset, sopInstanceUid, seriesInstanceUid}
//   buildMeasurementGroup(m, {source, modality}) -> a CONTAINER content item, or null (no value)
//   scoordOf(m) -> {type, points} | null
//
// measurements  RequestMeasurement[] (measurement-save.js toRequestMeasurement: {id, type, series, sop, sopClass, frame?,
//               points, label?, cal?, modality?}), optionally with the viewer's own value ({value, unit: "mm" | "px" |
//               "deg" | "mm2" | "px2"}) and ROI statistics ({stats: {mean, sd, min, max, unit?, ucum?}}); without a value it is
//               computed from the points and the calibration. One without a value (text, arrow) or without its image gets
//               no group and is not in the record's measurementIds.
// supersedes    SOP Instance UIDs of the user's earlier report SR (valid UIDs only; the study's metadata need not list them)
// predecessor   {series, sop} of the SR this one replaces: PredecessorDocumentsSequence
// Document: SR Document General with CompletionFlag COMPLETE, VerificationFlag UNVERIFIED, the user as author observer;
// CurrentRequestedProcedureEvidenceSequence = every image a measurement group selects from.
// Private block: the records {v: 1, kind: "report", findings, impression, measurementIds, savedAt, by: the user's name}
// and the marker {set: "sr"}.
//
// Content tree:
//   CONTAINER (LN 18748-4 Diagnostic Imaging Report), template DCMR 2000
//     HAS CONCEPT MOD  CODE (DCM 121049 Language of Content Item and Descendants) = (RFC5646 en-US)
//     HAS OBS CONTEXT  CODE (DCM 121005 Observer Type) = (DCM 121006 Person), PNAME (DCM 121008 Person Observer Name)
//     CONTAINS CONTAINER (DCM 121070 Findings)        when it has items
//       CONTAINS TEXT (DCM 121071 Finding)            one per non-empty paragraph (paragraphs: separated by blank lines)
//       CONTAINS CONTAINER (DCM 125007 Measurement Group), one per measurement:
//         HAS OBS CONTEXT TEXT (DCM 112039 Tracking Identifier) = the measurement's label
//         HAS OBS CONTEXT UIDREF (DCM 112040 Tracking Unique Identifier) = common.js trackingUidOf: the same as in the
//                                                     measurement report (measurement-report.js) and in a host's own
//         CONTAINS SCOORD (DCM 111030 Image Region)  POLYLINE (length, angle, rectangle and freehand closed) | MULTIPOINT
//                                                     (Cobb: two lines) | ELLIPSE (4 axis end points), image pixels;
//                                                     a polygon as a freehand outline
//           SELECTED FROM IMAGE  the measured image (+ frame)
//         CONTAINS NUM  Length (SCT 410668003) mm | Area (SCT 42798000) mm2 | Angle / Cobb angle (99DV) deg; {pixels}
//                       uncalibrated
//         CONTAINS NUM  Attenuation Coefficient (DCM 112031) [hnsf'U] for HU, else Pixel value (99DV) "1", one per ROI
//           statistic, HAS CONCEPT MOD CODE (DCM 121401 Derivation) = Mean | Standard Deviation | Minimum | Maximum (SCT)
//     CONTAINS CONTAINER (DCM 121072 Impression)      when it has items
//       CONTAINS TEXT (DCM 121073 Impression)         one per non-empty paragraph
import {
  SOP_CLASS, SERIES, el, empty, seq, code, codeSeq, baseDataset, privateRecords, privateMarker, sopRefItem, evidenceSequence,
  daOf, tmOf, lo, sh, pn, ut, isUid, randomUid, seriesUidFor, nextInstanceNumber, trackingUidOf,
} from "./common.js";
import { referencedRequest } from "./kos.js";
import { measurementShapes } from "./gsps.js";

const RECORDS_VERSION = 1;
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const finiteNum = (v) => typeof v === "number" && Number.isFinite(v);

export const FINDINGS = Object.freeze({ container: ["121070", "DCM", "Findings"], text: ["121071", "DCM", "Finding"] });
export const IMPRESSION = Object.freeze({ container: ["121072", "DCM", "Impression"], text: ["121073", "DCM", "Impression"] });

const LANGUAGE_NAMES = Object.freeze({
  en: "English", "en-US": "English (United States)", "en-GB": "English (United Kingdom)", "en-CA": "English (Canada)", "en-AU": "English (Australia)",
  fr: "French", "fr-CA": "French (Canada)", es: "Spanish", "es-US": "Spanish (United States)", de: "German", pt: "Portuguese", "pt-BR": "Portuguese (Brazil)",
});

// Units (UCUM) and concepts of the measurement groups. Angles and raw pixel values have no standard concept: the viewer's
// private coding scheme 99DV names them.
export const UNIT = Object.freeze({
  mm: ["mm", "UCUM", "millimeter"],
  mm2: ["mm2", "UCUM", "square millimeter"],
  deg: ["deg", "UCUM", "degree"],
  px: ["{pixels}", "UCUM", "pixels"],
  px2: ["{square pixels}", "UCUM", "square pixels"],
  HU: ["[hnsf'U]", "UCUM", "Hounsfield unit"],
  SUVbw: ["g/ml{SUVbw}", "UCUM", "Standardized Uptake Value body weight"],
  "Bq/ml": ["Bq/ml", "UCUM", "Becquerels/milliliter"],
  none: ["1", "UCUM", "no units"],
});
export const MEASUREMENT_CONCEPT = Object.freeze({
  length: ["410668003", "SCT", "Length"],
  area: ["42798000", "SCT", "Area"],
  angle: ["DV-ANGLE", "99DV", "Angle"],
  cobb: ["DV-COBB", "99DV", "Cobb angle"],
  attenuation: ["112031", "DCM", "Attenuation Coefficient"],
  suvBw: ["126401", "DCM", "SUVbw"],
  pixelValue: ["DV-PIXVAL", "99DV", "Pixel value"],
});
export const DERIVATION = Object.freeze({
  mean: ["373098007", "SCT", "Mean"],
  sd: ["386136009", "SCT", "Standard Deviation"],
  min: ["255605001", "SCT", "Minimum"],
  max: ["56851009", "SCT", "Maximum"],
});

const item = (rel, type, conceptCode, rest = {}) => ({
  "0040A010": el("CS", rel),
  "0040A040": el("CS", type),
  ...(conceptCode ? { "0040A043": codeSeq(...conceptCode) } : {}),
  ...rest,
});
const withChildren = (it, children) => (children.length ? { ...it, "0040A730": seq(...children) } : it);

// DS: at most 16 characters.
function dsValue(v) {
  let x = Number(Number(v).toPrecision(10));
  if (String(x).length > 16) x = Number(Number(v).toPrecision(6));
  return x === 0 ? 0 : x;
}

const goodPoints = (m) => (Array.isArray(m.points) ? m.points.filter((p) => Array.isArray(p) && p.length >= 2 && finiteNum(p[0]) && finiteNum(p[1])).map((p) => [p[0], p[1]]) : []);

// The calibration of a request measurement: mm per pixel along a row (x) and down a column (y); uncalibrated: pixels.
function calOf(m) {
  const c = isObj(m.cal) ? m.cal : null;
  return c && c.colMm > 0 && c.rowMm > 0 ? { mm: c.calibrated !== false, col: c.colMm, row: c.rowMm } : { mm: false, col: 1, row: 1 };
}

const angleBetween = (u, v) => {
  const nu = Math.hypot(u[0], u[1]);
  const nv = Math.hypot(v[0], v[1]);
  if (nu < 1e-12 || nv < 1e-12) return null;
  return (Math.acos(Math.max(-1, Math.min(1, (u[0] * v[0] + u[1] * v[1]) / (nu * nv)))) * 180) / Math.PI;
};

/** The measurement's value as {value, unit} (the viewer's own when given), or null (text, arrow, too few points). */
export function valueOf(m) {
  if (!isObj(m)) return null;
  if (finiteNum(m.value) && UNIT[m.unit]) return { value: m.value, unit: m.unit };
  const pts = goodPoints(m);
  const cal = calOf(m);
  const d = (a, b) => [(b[0] - a[0]) * cal.col, (b[1] - a[1]) * cal.row];
  const area = cal.mm ? "mm2" : "px2";
  switch (m.type) {
    case "length":
      return pts.length >= 2 ? { value: Math.hypot(...d(pts[0], pts[1])), unit: cal.mm ? "mm" : "px" } : null;
    case "angle": {
      const deg = pts.length >= 3 ? angleBetween(d(pts[1], pts[0]), d(pts[1], pts[2])) : null;
      return deg === null ? null : { value: deg, unit: "deg" };
    }
    case "cobb": {
      if (pts.length < 4) return null;
      const deg = angleBetween(d(pts[0], pts[1]), d(pts[2], pts[3]));
      return deg === null ? null : { value: deg > 90 ? 180 - deg : deg, unit: "deg" };
    }
    case "rect":
    case "ellipse": {
      if (pts.length < 2) return null;
      const [w, h] = d(pts[0], pts[1]).map(Math.abs);
      return { value: m.type === "rect" ? w * h : (Math.PI * w * h) / 4, unit: area };
    }
    case "freehand":
    case "polygon": {
      if (pts.length < 3) return null;
      let twice = 0;
      for (let i = 0; i < pts.length; i += 1) {
        const a = pts[i];
        const b = pts[(i + 1) % pts.length];
        twice += a[0] * b[1] - b[0] * a[1];
      }
      return { value: (Math.abs(twice) / 2) * cal.col * cal.row, unit: area };
    }
    default:
      return null;
  }
}

/**
 * The SCOORD of a measurement's points (the viewer's 2D record: rectangle and ellipse are the two corners of their box, Cobb
 * four points), in image pixels. Null when it has too few.
 */
export function scoordOf(m) {
  const pts = isObj(m) ? goodPoints(m) : [];
  const need = { length: 2, angle: 3, cobb: 4, rect: 2, ellipse: 2, freehand: 3, polygon: 3 }[m && m.type];
  if (!need || pts.length < need) return null;
  if (m.type === "cobb") return { type: "MULTIPOINT", points: pts.slice(0, 4) };
  const [shape] = measurementShapes({ type: m.type, points: pts });
  return shape ? { type: shape.type, points: shape.points } : null;
}

/** The unit of a region's statistics as text; "" is one that isn't known. Who says nothing of it has a CT's in HU. */
export const statsUnit = (stats, modality) => stats.unit ?? (modality === "CT" ? "HU" : "");

/**
 * Measurement group (TID 1500 style, `(DCM, 125007) Measurement Group`) for one measurement; the structure is in the header.
 * Null when it has no value.
 * @param {object} m a request measurement
 * @param {{source: {sop, sopClass, frames: number[]} | null, modality?: string, study?: string, place?: {frameOfReference,
 *   type, points}}} ctx  source: the measured image (no SCOORD without it); study: for the Tracking Unique Identifier; place:
 *   instead of an image, where it is in the patient (SCOORD3D, which only a Comprehensive 3D SR may have)
 */
export function buildMeasurementGroup(m, ctx) {
  const v = valueOf(m);
  if (!v) return null;
  const roi = ["ellipse", "rect", "freehand", "polygon"].includes(m.type);
  const concept = roi ? MEASUREMENT_CONCEPT.area : m.type === "length" ? MEASUREMENT_CONCEPT.length : m.type === "cobb" ? MEASUREMENT_CONCEPT.cobb : MEASUREMENT_CONCEPT.angle;
  const unit = UNIT[v.unit];
  const numItem = (conceptCode, value, u, children = []) =>
    withChildren(item("CONTAINS", "NUM", conceptCode, { "0040A300": seq({ "004008EA": codeSeq(...u), "0040A30A": el("DS", dsValue(value)) }) }), children);

  const children = [
    item("HAS OBS CONTEXT", "TEXT", ["112039", "DCM", "Tracking Identifier"], { "0040A160": el("UT", lo(m.label || m.id || "Measurement")) }),
  ];
  if (ctx && ctx.study) {
    const uid = trackingUidOf({ study: ctx.study, series: m.series, id: m.id, uid: m.uid });
    children.push(item("HAS OBS CONTEXT", "UIDREF", ["112040", "DCM", "Tracking Unique Identifier"], { "0040A124": el("UI", uid) }));
  }
  const src = ctx && ctx.source;
  const sc = src ? scoordOf(m) : null;
  if (sc) {
    const selected = item("SELECTED FROM", "IMAGE", null, { "00081199": seq(sopRefItem({ sopClass: src.sopClass, sop: src.sop, frames: src.frames })) });
    children.push(withChildren(item("CONTAINS", "SCOORD", ["111030", "DCM", "Image Region"], {
      "00700023": el("CS", sc.type),
      "00700022": el("FL", ...sc.points.reduce((out, p) => out.concat([p[0], p[1]]), [])),
    }), [selected]));
  }
  const place = !sc && ctx ? ctx.place : null;
  if (place) {
    children.push(item("CONTAINS", "SCOORD3D", ["111030", "DCM", "Image Region"], {
      "00700023": el("CS", place.type),
      "00700022": el("FL", ...place.points.flat()),
      "30060024": el("UI", place.frameOfReference), // ReferencedFrameOfReferenceUID
    }));
  }
  children.push(numItem(concept, v.value, unit));
  const stats = roi && isObj(m.stats) ? m.stats : null;
  if (stats) {
    const unitText = statsUnit(stats, ctx && ctx.modality);
    const quantity = { HU: MEASUREMENT_CONCEPT.attenuation, SUVbw: MEASUREMENT_CONCEPT.suvBw }[unitText] || MEASUREMENT_CONCEPT.pixelValue;
    const unitCode = !unitText ? UNIT.none : UNIT[unitText] || (stats.ucum ? [stats.ucum, "UCUM", unitText] : UNIT.none);
    for (const k of ["mean", "sd", "min", "max"]) {
      if (!finiteNum(stats[k])) continue;
      children.push(numItem(quantity, stats[k], unitCode, [
        item("HAS CONCEPT MOD", "CODE", ["121401", "DCM", "Derivation"], { "0040A168": seq(code(...DERIVATION[k])) }),
      ]));
    }
  }
  return withChildren(item("CONTAINS", "CONTAINER", ["125007", "DCM", "Measurement Group"], { "0040A050": el("CS", "SEPARATE") }), children);
}

/** The non-empty paragraphs of a text: separated by blank lines, each trimmed. */
export function paragraphs(text) {
  return ut(String(text === undefined || text === null ? "" : text).replace(/\r\n?/g, "\n"))
    .split(/\n[ \t]*\n/)
    .map((p) => p.trim())
    .filter(Boolean);
}

// sop -> {series, sopClass, frames} of the study's instances.
function indexStudy(metadata) {
  const out = new Map();
  const first = (v) => (Array.isArray(v) ? v[0] : v);
  for (const series of (metadata && metadata.series) || []) {
    for (const instance of (series && series.instances) || []) {
      const sop = instance && instance.SOPInstanceUID;
      if (!sop || out.has(sop)) continue;
      const frames = Math.max(1, Math.floor(Number(first(instance.NumberOfFrames)) || 1));
      out.set(sop, { series: series.SeriesInstanceUID, sopClass: first(instance.SOPClassUID) || first(series.SOPClassUID) || "", frames });
    }
  }
  return out;
}

// The one owner string of a save: the user key, else the display name (as gsps.js and kos.js).
const ownerOf = (user, by) => String(user || by || "");

/**
 * @param {object} args see the header
 * @returns {{kind: "sr", dataset: object, sopInstanceUid: string, seriesInstanceUid: string}}
 */
// The coding schemes the content's codes use: every CodingSchemeDesignator (0008,0102) in its items, walked as data (a
// text value that reads "99DV" is no code).
export function codingSchemesOf(items) {
  const out = new Set();
  const walk = (node) => {
    if (Array.isArray(node)) {
      for (const x of node) walk(x);
      return;
    }
    if (!node || typeof node !== "object") return;
    for (const [tag, element] of Object.entries(node)) {
      if (!element || typeof element !== "object" || !Array.isArray(element.Value)) continue;
      if (tag === "00080102") for (const v of element.Value) out.add(String(v));
      else if (element.vr === "SQ") walk(element.Value);
    }
  };
  walk(items);
  return out;
}

/** The Coding Scheme Identification items that `items` need: of the private scheme 99DV, where they use it. */
export const privateSchemes = (items) =>
  codingSchemesOf(items).has("99DV")
    ? [{
        "00080102": el("SH", "99DV"), // CodingSchemeDesignator
        "00080115": el("ST", "dcmnorm viewer measurement concepts"), // CodingSchemeName
        "00080116": el("ST", "dcmnorm"), // CodingSchemeResponsibleOrganization
      }]
    : [];

export function buildReportSr({ facts, metadata, report, measurements = [], by, user, supersedes = [], predecessor, now, lang = "en-US" }) {
  if (!facts || !facts.studyUid) throw new Error("source has no StudyInstanceUID");
  const when = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const studyUid = facts.studyUid;
  const r = isObj(report) ? report : {};
  const findingsText = typeof r.findings === "string" ? r.findings : "";
  const impressionText = typeof r.impression === "string" ? r.impression : "";
  const inStudy = indexStudy(metadata);

  const seriesInstanceUid = seriesUidFor(metadata, "sr") || randomUid();
  const sopInstanceUid = randomUid();
  const ds = baseDataset({
    facts, sopClass: SOP_CLASS.COMPREHENSIVE_SR, sopInstanceUid, seriesInstanceUid, series: SERIES.sr,
    instanceNumber: nextInstanceNumber(metadata, seriesInstanceUid), now: when,
  });

  // ---- measurement groups and evidence ----
  const evidence = [];
  const groups = [];
  const measurementIds = [];
  for (const m of Array.isArray(measurements) ? measurements : []) {
    if (!isObj(m)) continue;
    const known = isUid(m.sop) ? inStudy.get(m.sop) : null;
    // The study is the authority for the series and the SOP class; a measurement without its image has no group.
    if (!known || !isUid(known.series)) continue;
    const sopClass = isUid(known.sopClass) ? known.sopClass : isUid(m.sopClass) ? m.sopClass : "";
    if (!sopClass) continue;
    const frame = Number.isInteger(m.frame) && m.frame >= 1 && m.frame <= known.frames && known.frames > 1 ? m.frame : null;
    const source = { sop: m.sop, sopClass, frames: frame ? [frame] : [] };
    const group = buildMeasurementGroup(m, { source, modality: m.modality, study: studyUid });
    if (!group) continue;
    groups.push(group);
    measurementIds.push(String(m.id));
    evidence.push({ study: studyUid, series: known.series, sop: m.sop, sopClass });
  }

  // ---- content tree ----
  const name = pn(by) || pn(user) || "Unknown";
  const content = [
    item("HAS CONCEPT MOD", "CODE", ["121049", "DCM", "Language of Content Item and Descendants"], {
      "0040A168": seq(code(sh(lang), "RFC5646", lo(LANGUAGE_NAMES[lang] || LANGUAGE_NAMES[lang.split("-")[0]] || lang))),
    }),
    item("HAS OBS CONTEXT", "CODE", ["121005", "DCM", "Observer Type"], { "0040A168": seq(code("121006", "DCM", "Person")) }),
    item("HAS OBS CONTEXT", "PNAME", ["121008", "DCM", "Person Observer Name"], { "0040A123": el("PN", name) }),
  ];
  const textItems = (text, concept) => paragraphs(text).map((p) => item("CONTAINS", "TEXT", concept, { "0040A160": el("UT", p) }));
  const section = (codeOf, children) => {
    if (children.length) content.push(withChildren(item("CONTAINS", "CONTAINER", codeOf, { "0040A050": el("CS", "SEPARATE") }), children));
  };
  section(FINDINGS.container, [...textItems(findingsText, FINDINGS.text), ...groups]);
  section(IMPRESSION.container, textItems(impressionText, IMPRESSION.text));

  // ---- SR Document General ----
  ds["00080023"] = el("DA", daOf(when, facts)); // ContentDate
  ds["00080033"] = el("TM", tmOf(when, facts));
  ds["0040A491"] = el("CS", "COMPLETE"); // CompletionFlag
  ds["0040A493"] = el("CS", "UNVERIFIED"); // VerificationFlag
  // No AuthorObserverSequence (type 3): for a person its Identified Person or Device Macro requires (1C) a
  // PersonIdentificationCodeSequence and an InstitutionName the viewer does not have. The content tree's observer
  // context (TID 1002, above) names the author.
  const request = referencedRequest(facts);
  if (request) ds["0040A370"] = seq(request); // ReferencedRequestSequence
  ds["0040A372"] = empty("SQ"); // PerformedProcedureCodeSequence (2)
  if (evidence.length) ds["0040A375"] = seq(...evidenceSequence(evidence)); // CurrentRequestedProcedureEvidenceSequence
  if (isObj(predecessor) && isUid(predecessor.series) && isUid(predecessor.sop)) {
    ds["0040A360"] = seq(...evidenceSequence([{ study: studyUid, series: predecessor.series, sop: predecessor.sop, sopClass: SOP_CLASS.COMPREHENSIVE_SR }]));
  }

  // ---- SR Document Content (root) ----
  ds["0040A040"] = el("CS", "CONTAINER");
  ds["0040A043"] = codeSeq("18748-4", "LN", "Diagnostic Imaging Report");
  ds["0040A050"] = el("CS", "SEPARATE");
  ds["0040A504"] = seq({ "00080105": el("CS", "DCMR"), "0040DB00": el("CS", "2000") }); // ContentTemplateSequence
  ds["0040A730"] = seq(...content);
  // The private scheme 99DV (angles, Cobb angles, raw pixel values) identified for readers (PS3.3 C.12.1.1.4).
  const schemes = privateSchemes(content);
  if (schemes.length) ds["00080110"] = seq(...schemes);

  const savedAt = when.toISOString();
  privateRecords(ds, { v: RECORDS_VERSION, kind: "report", findings: findingsText, impression: impressionText, measurementIds, savedAt, by: String(by || user || "") });
  // Not filtered by the metadata: this session's previous SR may not be listed in it yet (a source that can't add objects).
  const replaced = [...new Set((Array.isArray(supersedes) ? supersedes : []).filter(isUid))];
  privateMarker(ds, { user: ownerOf(user, by), set: "sr", supersedes: replaced, savedAt });
  return { kind: "sr", dataset: ds, sopInstanceUid, seriesInstanceUid };
}

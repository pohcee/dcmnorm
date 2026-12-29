// The measurement report: a user's saved measurements of a study as one Comprehensive SR (TID 1500 Measurement Report), for
// systems that take values from a report. The presentation states (gsps.js) draw the same measurements and stay what the viewer
// reads back; this is made from them, and replaced whenever they are saved. Without a slide's, whose own report has them
// (slide-sr.js), and without arrows and texts, which have no value.
//
//   buildMeasurementReport({facts, metadata, measurements, emptyImages?, by, user, supersedes, versions, sum, now?})
//     -> {kind: "sr", dataset, sopInstanceUid, seriesInstanceUid}
//   measurementContent(list, {study, coordinates3d?}) -> {groups, images, codingSchemes, included, skipped}
//     the same measurement groups for somebody else's report (session.annotations.toDicom)
//   hasReportValue(m) -> whether it has a value to report
//
// measurements   request measurements as sr.js takes them, on images; each group is sr.js buildMeasurementGroup's
// emptyImages    [{series, sop, sopClass}]: with no measurements left, what the report that it replaces was about
// versions, sum  what the private record says of it: [[id, token]] of the measurements, and a hash of all that is written of them
//
// Content tree:
//   CONTAINER (DCM 126000 Imaging Measurement Report), template DCMR 1500
//     HAS CONCEPT MOD  CODE (DCM 121049 Language of Content Item and Descendants) = (RFC5646 en-US)
//     HAS OBS CONTEXT  CODE (DCM 121005 Observer Type) = (DCM 121006 Person), PNAME (DCM 121008 Person Observer Name)
//     HAS CONCEPT MOD  CODE (DCM 121058 Procedure reported) = CID 100, by the modality; one for each that was measured on
//     CONTAINS CONTAINER (DCM 111028 Image Library) > CONTAINER (DCM 126200 Image Library Group) > IMAGE, each measured one
//     CONTAINS CONTAINER (DCM 126010 Imaging Measurements) > CONTAINER (DCM 125007 Measurement Group), one per measurement
// Private block: {v: 1, kind: "measurement-report", versions, images, sum, savedAt, by} and the marker {set: "measurement-report"}.
import {
  SOP_CLASS, SERIES, el, empty, seq, code, codeSeq, baseDataset, privateRecords, privateMarker, sopRefItem, evidenceSequence,
  daOf, tmOf, pn, isUid, randomUid, seriesUidFor, nextInstanceNumber,
} from "./common.js";
import { referencedRequest } from "./kos.js";
import { buildMeasurementGroup, privateSchemes, valueOf } from "./sr.js";
import { slideGroupsOf } from "./slide-sr.js";

export const MEASUREMENT_REPORT_SET = "measurement-report";
const RECORDS_VERSION = 1;

// CID 100 Quantitative Diagnostic Imaging Procedure.
const X_RAY = ["43468-8", "LN", "XR unspecified body region"];
const PROCEDURES = Object.freeze({
  CT: ["25045-6", "LN", "CT unspecified body region"],
  MR: ["25056-3", "LN", "MRI unspecified body region"],
  NM: ["49118-3", "LN", "NM unspecified body region"],
  PT: ["44136-0", "LN", "PET unspecified body region"],
  CR: X_RAY, DX: X_RAY, RF: X_RAY, RG: X_RAY, XA: X_RAY,
});
const ANY_PROCEDURE = ["363679005", "SCT", "Imaging procedure"];

const item = (rel, type, concept, rest = {}) => ({
  "0040A010": el("CS", rel),
  "0040A040": el("CS", type),
  ...(concept ? { "0040A043": codeSeq(...concept) } : {}),
  ...rest,
});
const container = (concept, children) =>
  item("CONTAINS", "CONTAINER", concept, { "0040A050": el("CS", "SEPARATE"), "0040A730": seq(...children) });

export const hasReportValue = (m) => valueOf(m) !== null;

const uniqueImages = (list) => [
  ...new Map(list.filter((i) => isUid(i.series) && isUid(i.sop) && isUid(i.sopClass)).map((i) => [i.sop, { series: i.series, sop: i.sop, sopClass: i.sopClass }])).values(),
];
const groupOf = (m, study, place) =>
  buildMeasurementGroup(m, {
    source: isUid(m.sop) ? { sop: m.sop, sopClass: m.sopClass, frames: Number.isInteger(m.frame) ? [m.frame] : [] } : null,
    modality: m.modality,
    study,
    place,
  });

export function buildMeasurementReport({ facts, metadata, measurements = [], emptyImages = [], by, user, supersedes = [], versions = [], sum = "", now }) {
  const list = measurements.filter(hasReportValue);
  const images = uniqueImages(list.length ? list : emptyImages);
  if (!images.length) throw new Error("buildMeasurementReport: no measurements");
  const when = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const sopInstanceUid = randomUid();
  const seriesInstanceUid = seriesUidFor(metadata, MEASUREMENT_REPORT_SET) || randomUid();
  const ds = baseDataset({
    facts, sopClass: SOP_CLASS.COMPREHENSIVE_SR, sopInstanceUid, seriesInstanceUid, series: SERIES.measurementSr,
    instanceNumber: nextInstanceNumber(metadata, seriesInstanceUid), now: when,
  });

  const procedures = new Map(list.map((m) => PROCEDURES[m.modality] || ANY_PROCEDURE).map((p) => [p[0], p]));
  if (!procedures.size) procedures.set(ANY_PROCEDURE[0], ANY_PROCEDURE);
  const content = [
    item("HAS CONCEPT MOD", "CODE", ["121049", "DCM", "Language of Content Item and Descendants"], {
      "0040A168": seq(code("en-US", "RFC5646", "English (United States)")),
    }),
    item("HAS OBS CONTEXT", "CODE", ["121005", "DCM", "Observer Type"], { "0040A168": seq(code("121006", "DCM", "Person")) }),
    item("HAS OBS CONTEXT", "PNAME", ["121008", "DCM", "Person Observer Name"], { "0040A123": el("PN", pn(by) || pn(user) || "Unknown") }),
    ...[...procedures.values()].map((p) => item("HAS CONCEPT MOD", "CODE", ["121058", "DCM", "Procedure reported"], { "0040A168": seq(code(...p)) })),
    container(["111028", "DCM", "Image Library"], [
      container(["126200", "DCM", "Image Library Group"], images.map((i) => item("CONTAINS", "IMAGE", null, { "00081199": seq(sopRefItem(i)) }))),
    ]),
  ];
  if (list.length) content.push(container(["126010", "DCM", "Imaging Measurements"], list.map((m) => groupOf(m, facts.studyUid))));

  // SR Document General
  ds["00080023"] = el("DA", daOf(when, facts)); // ContentDate
  ds["00080033"] = el("TM", tmOf(when, facts));
  ds["0040A491"] = el("CS", "COMPLETE"); // CompletionFlag
  ds["0040A493"] = el("CS", "UNVERIFIED"); // VerificationFlag
  const request = referencedRequest(facts);
  if (request) ds["0040A370"] = seq(request); // ReferencedRequestSequence
  ds["0040A372"] = empty("SQ"); // PerformedProcedureCodeSequence (2)
  ds["0040A375"] = seq(...evidenceSequence(images.map((i) => ({ study: facts.studyUid, ...i }))));

  // SR Document Content (root)
  ds["0040A040"] = el("CS", "CONTAINER");
  ds["0040A043"] = codeSeq("126000", "DCM", "Imaging Measurement Report");
  ds["0040A050"] = el("CS", "SEPARATE");
  ds["0040A504"] = seq({ "00080105": el("CS", "DCMR"), "0040DB00": el("CS", "1500") }); // ContentTemplateSequence
  ds["0040A730"] = seq(...content);
  const schemes = privateSchemes(content);
  if (schemes.length) ds["00080110"] = seq(...schemes);

  const savedAt = when.toISOString();
  const owner = String(user || by || "");
  privateRecords(ds, { v: RECORDS_VERSION, kind: MEASUREMENT_REPORT_SET, versions, images, sum, savedAt, by: owner });
  privateMarker(ds, { user: owner, set: MEASUREMENT_REPORT_SET, supersedes: supersedes.filter(isUid), savedAt, empty: !list.length });
  return { kind: "sr", dataset: ds, sopInstanceUid, seriesInstanceUid };
}

/**
 * Measurement groups for a report that isn't the viewer's. list: request measurements, on images and slides, and of a plane
 * ({id, type, series, label, value, unit, stats?, patient?: {frameOfReference, points}}, without `sop`).
 * coordinates3d: the points of those in a plane as SCOORD3D; without it they have their values alone.
 * -> groups, codingSchemes: DICOM JSON items for a Content Sequence and the Coding Scheme Identification Sequence; images: what the
 *    groups refer to, [{study, series, sop, sopClass}]; included: the ids; skipped: [{id, reason: "no-value" | "image-type-unknown"}]
 */
export function measurementContent(list, { study, coordinates3d = false }) {
  const groups = [];
  const images = [];
  const included = [];
  const skipped = [];
  const slides = new Map(); // a slide's sop -> its measurements: count points are one group for each class
  for (const m of list) {
    if (m.sop && !isUid(m.sopClass)) skipped.push({ id: m.id, reason: "image-type-unknown" });
    else if (m.space === "slide" && (m.type === "count" || hasReportValue(m))) slides.set(m.sop, [...(slides.get(m.sop) || []), m]);
    else if (m.space === "slide" || !hasReportValue(m)) skipped.push({ id: m.id, reason: "no-value" });
    else {
      groups.push(groupOf(m, study, coordinates3d && !m.sop ? placeOf(m) : null));
      included.push(m.id);
      if (m.sop) images.push(m);
    }
  }
  for (const of of slides.values()) {
    groups.push(...slideGroupsOf(of, of[0], ""));
    included.push(...of.map((m) => m.id));
    images.push(of[0]);
  }
  return { groups, images: uniqueImages(images).map((i) => ({ study, ...i })), codingSchemes: privateSchemes(groups), included, skipped };
}

// Where one of a plane is in the patient; its points are its outline's.
function placeOf({ type, patient }) {
  if (!patient || !isUid(patient.frameOfReference) || !patient.points.length) return null;
  const { frameOfReference, points } = patient;
  if (type === "ellipse") return { frameOfReference, type: "ELLIPSE", points };
  if (["rect", "freehand", "polygon"].includes(type)) return { frameOfReference, type: "POLYGON", points: [...points, points[0]] };
  return { frameOfReference, type: type === "cobb" ? "MULTIPOINT" : "POLYLINE", points };
}

// The basic report as a printable PDF (pdf-writer.js), saved as an Encapsulated PDF next to the report's SR (sr.js).
//
//   renderReportPdf({facts, report: {findings, impression}, measurements, by, savedAt, branding, metadata?, pages?})
//     -> Uint8Array
//   buildEncapsulatedPdf({facts, metadata, pdf, title, by, user, supersedes, source?, now?})
//     -> {kind: "pdf", dataset, bulk: pdf, sopInstanceUid, seriesInstanceUid}
//
// renderReportPdf: the header (every page) is the patient's name, ID, birth date and sex, then the accession, study date and
// description (from `facts`); the body is FINDINGS, IMPRESSION (paragraphs; a section with no text is left out) and a
// MEASUREMENTS table (label, value, series, image) of the measurements that have a value (sr.js valueOf), then who saved
// it and when. The footer is "<branding.notice> · <branding.name> · Page i of N". `metadata` (optional) names the series
// and images ("Series 2 CT Chest", "Image 14, frame 3"); without it they are left blank. Text outside Latin-1 prints as "?".
// buildEncapsulatedPdf: an Encapsulated PDF (SOP class 104.1, Modality DOC, series "Report PDF") with the document title,
// ConceptNameCodeSequence LN 18748-4, BurnedInAnnotation YES, EncapsulatedDocumentLength the PDF's true length and the bytes
// as an OB bulk value. `source` {sop, sopClass} (the report's SR) is its SourceInstanceSequence. Records {v: 1, kind:
// "report-pdf", savedAt, by, sr: the source SR's SOP or null}; marker {set: "pdf"}, superseding `supersedes` (valid UIDs,
// de-duplicated; the study's metadata need not list them, as for the SR).
import {
  SOP_CLASS, SERIES, EQUIPMENT_DEFAULT, el, empty, seq, codeSeq, baseDataset, privateRecords, privateMarker, daOf, tmOf, lo, st,
  isUid, randomUid, seriesUidFor, nextInstanceNumber, studyTzOf,
} from "./common.js";
import { writePdf } from "./pdf-writer.js";
import { paragraphs, statsUnit, valueOf } from "./sr.js";

export const REPORT_TITLE = "Diagnostic Imaging Report";
const DEFAULT_BRANDING = Object.freeze({ name: "dcmnorm Viewer", notice: "Not for diagnostic use" });
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const first = (v) => (Array.isArray(v) ? v[0] : v);
const str = (v) => (v === undefined || v === null ? "" : String(v)).trim();

// "20261212" -> "2026-12-12"; anything else as given.
const dateText = (da) => (/^\d{8}$/.test(str(da)) ? `${da.slice(0, 4)}-${da.slice(4, 6)}-${da.slice(6, 8)}` : str(da));
// "Family^Given^Middle" -> "Family, Given Middle".
function nameText(v) {
  const p = str(isObj(v) ? v.Alphabetic : v).split("=")[0].split("^").map((s) => s.trim());
  const rest = p.slice(1).filter(Boolean).join(" ");
  return p[0] && rest ? `${p[0]}, ${rest}` : p[0] || rest;
}
// ISO -> "2026-12-12 07:00 -0300": in the study's convention, as the object's DICOM dates (common.js daOf/tmOf): the
// source's TimezoneOffsetFromUTC, named, when it has one, else local time with no offset named.
function whenText(iso, facts) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const da = daOf(d, facts);
  const tm = tmOf(d, facts);
  const tz = studyTzOf(facts);
  return `${da.slice(0, 4)}-${da.slice(4, 6)}-${da.slice(6, 8)} ${tm.slice(0, 2)}:${tm.slice(2, 4)}${tz ? ` ${tz}` : ""}`;
}

const UNIT_TEXT = { mm: "mm", px: "px", deg: "°", mm2: "mm²", px2: "px²" };
const TYPE_TEXT = { length: "Length", angle: "Angle", cobb: "Cobb angle", rect: "Rectangle", ellipse: "Ellipse", freehand: "Freehand" };

function valueText(m) {
  const v = valueOf(m);
  if (!v) return "";
  const n = Math.abs(v.value) >= 100 ? v.value.toFixed(1) : v.value.toFixed(2);
  const unit = UNIT_TEXT[v.unit] || v.unit;
  let out = v.unit === "deg" ? `${n}${unit}` : `${n} ${unit}`;
  const s = isObj(m.stats) ? m.stats : null;
  if (s && Number.isFinite(s.mean)) {
    const u = statsUnit(s, m.modality);
    const digits = u === "SUVbw" ? 2 : 1;
    out += `; mean ${s.mean.toFixed(digits)}${Number.isFinite(s.sd) ? ` ± ${s.sd.toFixed(digits)}` : ""}${u ? ` ${u}` : ""}`;
  }
  return out;
}

// sop -> {series: "Series 2 CT Chest", image: "Image 14"} from the study's metadata.
function whereIndex(metadata) {
  const out = new Map();
  const series = (metadata && metadata.series) || [];
  series.forEach((s, i) => {
    const number = `Series ${str(first(s.SeriesNumber)) || i + 1}`;
    const description = str(first(s.SeriesDescription));
    const label = description && description.toLowerCase() !== number.toLowerCase() ? `${number} ${description}` : number;
    (s.instances || []).forEach((inst, j) => {
      if (inst && inst.SOPInstanceUID) out.set(inst.SOPInstanceUID, { series: label, image: `Image ${str(first(inst.InstanceNumber)) || j + 1}` });
    });
  });
  return out;
}

/**
 * @param {object} args see the header
 * @returns {Uint8Array}
 */
export function renderReportPdf({ facts, report, measurements = [], by, savedAt, branding, metadata, pages = "a4" } = {}) {
  const v = (facts && facts.values) || {};
  const pair = (label, value) => (str(value) ? `${label}: ${str(value)}` : "");
  const join = (parts) => parts.filter(Boolean).join("     ");
  const header = [
    join([nameText(v["00100010"]) || "Unknown patient", pair("ID", v["00100020"]), pair("Born", dateText(v["00100030"])), pair("Sex", v["00100040"])]),
    join([pair("Accession", v["00080050"]), pair("Study date", dateText(v["00080020"])), str(v["00081030"])]),
  ].filter(Boolean);

  const r = isObj(report) ? report : {};
  const blocks = [];
  const section = (heading, text) => {
    const ps = paragraphs(text);
    if (!ps.length) return;
    blocks.push({ h: heading });
    for (const p of ps) blocks.push({ p });
  };
  section("FINDINGS", r.findings);
  section("IMPRESSION", r.impression);
  const where = whereIndex(metadata);
  const rows = [];
  for (const m of Array.isArray(measurements) ? measurements : []) {
    if (!isObj(m)) continue;
    const value = valueText(m);
    if (!value) continue;
    const w = where.get(m.sop) || {};
    const frame = Number.isInteger(m.frame) && m.frame >= 1 ? `, frame ${m.frame}` : "";
    rows.push([str(m.label) || TYPE_TEXT[m.type] || str(m.type), value, w.series || "", w.image ? `${w.image}${frame}` : ""]);
  }
  if (rows.length) {
    blocks.push({ h: "MEASUREMENTS" });
    blocks.push({ table: [["Measurement", "Value", "Series", "Image"], ...rows] });
  }
  if (!blocks.length) blocks.push({ p: "No findings were entered." });
  const who = str(by);
  const at = whenText(savedAt, facts);
  if (who || at) blocks.push({ p: `\nSaved${who ? ` by ${who}` : ""}${at ? ` on ${at}` : ""}. Not verified.` });

  const b = { ...DEFAULT_BRANDING, ...Object.fromEntries(Object.entries(isObj(branding) ? branding : {}).filter(([, x]) => str(x))) };
  const when = new Date(savedAt);
  return writePdf({
    pages,
    title: REPORT_TITLE,
    blocks,
    header,
    footer: (i, n) => [str(b.notice), str(b.name), `Page ${i} of ${n}`].filter(Boolean).join(" · "),
    creationDate: Number.isNaN(when.getTime()) ? new Date(0) : when,
  });
}

/**
 * @param {object} args see the header
 * @returns {{kind: "pdf", dataset: object, bulk: Uint8Array, sopInstanceUid: string, seriesInstanceUid: string}}
 */
export function buildEncapsulatedPdf({ facts, metadata, pdf, title, by, user, supersedes = [], source, now }) {
  if (!facts || !facts.studyUid) throw new Error("source has no StudyInstanceUID");
  if (!(pdf instanceof Uint8Array) || !pdf.length) throw new Error("pdf must be a non-empty Uint8Array");
  if (pdf.length > 0xfffffffe) throw new Error("the PDF is too large");
  const when = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();

  const seriesInstanceUid = seriesUidFor(metadata, "pdf") || randomUid();
  const sopInstanceUid = randomUid();
  const ds = baseDataset({
    facts, sopClass: SOP_CLASS.ENCAPSULATED_PDF, sopInstanceUid, seriesInstanceUid, series: SERIES.pdf,
    instanceNumber: nextInstanceNumber(metadata, seriesInstanceUid), now: when,
  });
  // SC Equipment
  ds["00080064"] = el("CS", "WSD"); // ConversionType: workstation
  ds["00181016"] = el("LO", lo(EQUIPMENT_DEFAULT.manufacturer)); // SecondaryCaptureDeviceManufacturer
  ds["00181018"] = el("LO", lo(EQUIPMENT_DEFAULT.model)); // SecondaryCaptureDeviceManufacturerModelName
  // Encapsulated Document
  ds["00080023"] = el("DA", daOf(when, facts)); // ContentDate
  ds["00080033"] = el("TM", tmOf(when, facts));
  ds["0008002A"] = empty("DT"); // AcquisitionDateTime (2)
  ds["00280301"] = el("CS", "YES"); // BurnedInAnnotation: the PDF names the patient
  const name = st(title || REPORT_TITLE).replace(/[\r\n\t\f]+/g, " ").trim();
  ds["00420010"] = el("ST", name || REPORT_TITLE); // DocumentTitle
  ds["0040A043"] = codeSeq("18748-4", "LN", "Diagnostic Imaging Report"); // ConceptNameCodeSequence
  const src = isObj(source) && isUid(source.sop) && isUid(source.sopClass) ? source : null;
  if (src) ds["00420013"] = seq({ "00081150": el("UI", src.sopClass), "00081155": el("UI", src.sop) }); // SourceInstanceSequence
  ds["00420012"] = el("LO", "application/pdf"); // MIMETypeOfEncapsulatedDocument
  ds["00420015"] = el("UL", pdf.length); // EncapsulatedDocumentLength: the true length (the value is padded to even)
  ds["00420011"] = { vr: "OB", BulkDataURI: "?offset=0&length=0" }; // EncapsulatedDocument: encodeObject points it at `bulk`

  const savedAt = when.toISOString();
  privateRecords(ds, { v: 1, kind: "report-pdf", savedAt, by: String(by || user || ""), sr: src ? src.sop : null });
  const replaced = [...new Set((Array.isArray(supersedes) ? supersedes : []).filter(isUid))];
  privateMarker(ds, { user: String(user || by || ""), set: "pdf", supersedes: replaced, savedAt });
  return { kind: "pdf", dataset: ds, bulk: pdf, sopInstanceUid, seriesInstanceUid };
}

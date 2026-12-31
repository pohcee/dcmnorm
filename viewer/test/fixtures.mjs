// Synthetic DICOM for the local viewer's tests: no real person, written with dcmnorm-wasm's datasetWrite.
//
//   makeLocalFixtures(wasm) -> [{path, bytes, kind, sop?, study?, series?, patient?}]
//     patient SYN-A "SYNTHETIC^ALPHA"
//       study A1 (2026-11-01): series 1: 3 CT, signed, rescale -1024, WindowCenter/Width 40/400 (32x32)
//                              series 2: one multi-frame MR, 3 frames (unsigned, 24x20)
//                              series 3: one RGB US (explicit VR LE, 16x16)
//                              series 4: one MPEG-2 video instance (encapsulated, never decoded)
//                              series 5: one encapsulated PDF
//       study A2 (2025-11-01): series 1: 2 CT
//     patient SYN-B "SYNTHETIC^BRAVO"
//       study B1 (2026-10-01): series 1: 2 CT, plus a third CT cut short in its Pixel Data (truncated)
//     DICOMDIR listing only study A1's series 1 and 2 (half the DICOM files) and a file that isn't there;
//     AUTORUN.INF, VIEWER.EXE, README.TXT next to it.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

export const STUDY_A1 = "1.2.826.0.1.3680043.10.1512.1";
export const STUDY_A2 = "1.2.826.0.1.3680043.10.1512.2";
export const STUDY_B1 = "1.2.826.0.1.3680043.10.1512.3";
export const MPEG2 = "1.2.840.10008.1.2.4.100";
export const PDF = new TextEncoder().encode("%PDF-1.4\n% synthetic\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n");

const el = (tag, vr, value) => ({ tag, vr, value });
const doc = (dataset, transferSyntaxUid = "1.2.840.10008.1.2.1") => ({ transferSyntaxUid, pixelDataElementOffset: null, fileMeta: [], dataset: dataset.sort((a, b) => a.tag - b.tag) });

const ALPHA = { patientId: "SYN-A", patientName: "SYNTHETIC^ALPHA" };
const BRAVO = { patientId: "SYN-B", patientName: "SYNTHETIC^BRAVO" };

function common({ study, series, sop, sopClass, modality, number, seriesNumber, patientId, patientName, date, description }) {
  return [
    el(0x00080016, "UI", sopClass),
    el(0x00080018, "UI", sop),
    el(0x00080020, "DA", date),
    el(0x00080030, "TM", "101500"),
    el(0x00080050, "SH", "ACC-LOCAL"),
    el(0x00080060, "CS", modality),
    el(0x00081030, "LO", description),
    el(0x0008103e, "LO", `Series ${seriesNumber}`),
    el(0x00100010, "PN", patientName),
    el(0x00100020, "LO", patientId),
    el(0x00100030, "DA", "19700101"),
    el(0x00100040, "CS", "O"),
    el(0x0020000d, "UI", study),
    el(0x0020000e, "UI", series),
    el(0x00200011, "IS", String(seriesNumber)),
    el(0x00200013, "IS", String(number)),
  ];
}

function ctPixels(rows, cols, seed) {
  const px = new Int16Array(rows * cols);
  for (let i = 0; i < px.length; i += 1) px[i] = ((i * 37 + seed * 101) % 2400) - 200;
  return new Uint8Array(px.buffer);
}

function ct(opts) {
  const rows = opts.size || 32;
  const cols = opts.size || 32;
  return doc([
    ...common({ sopClass: "1.2.840.10008.5.1.4.1.1.2", modality: "CT", description: "CT CHEST SYNTHETIC", ...opts }),
    el(0x00180050, "DS", "2.5"),
    el(0x00200032, "DS", ["-40", "-40", String(opts.number * 2.5)]),
    el(0x00200037, "DS", ["1", "0", "0", "0", "1", "0"]),
    el(0x00280002, "US", 1),
    el(0x00280004, "CS", "MONOCHROME2"),
    el(0x00280010, "US", rows),
    el(0x00280011, "US", cols),
    el(0x00280030, "DS", ["2.5", "2.5"]),
    el(0x00280100, "US", 16),
    el(0x00280101, "US", 16),
    el(0x00280102, "US", 15),
    el(0x00280103, "US", 1),
    el(0x00281050, "DS", "40"),
    el(0x00281051, "DS", "400"),
    el(0x00281052, "DS", "-1024"),
    el(0x00281053, "DS", "1"),
    el(0x7fe00010, "OW", (opts.pixels || ctPixels)(rows, cols, opts.seed || opts.number)),
  ]);
}

function mrMultiframe(opts) {
  const rows = 20;
  const cols = 24;
  const frames = 3;
  const px = new Uint16Array(rows * cols * frames);
  for (let i = 0; i < px.length; i += 1) px[i] = (i * 13) % 3000;
  return doc([
    ...common({ sopClass: "1.2.840.10008.5.1.4.1.1.4", modality: "MR", description: "CT CHEST SYNTHETIC", ...opts }),
    el(0x00280002, "US", 1),
    el(0x00280004, "CS", "MONOCHROME2"),
    el(0x00280008, "IS", String(frames)),
    el(0x00280010, "US", rows),
    el(0x00280011, "US", cols),
    el(0x00280100, "US", 16),
    el(0x00280101, "US", 12),
    el(0x00280102, "US", 11),
    el(0x00280103, "US", 0),
    el(0x7fe00010, "OW", new Uint8Array(px.buffer)),
  ]);
}

function usRgb(opts) {
  const px = new Uint8Array(16 * 16 * 3).map((_, i) => (i * 7) % 251);
  return doc([
    ...common({ sopClass: "1.2.840.10008.5.1.4.1.1.6.1", modality: "US", description: "CT CHEST SYNTHETIC", ...opts }),
    el(0x00280002, "US", 3),
    el(0x00280004, "CS", "RGB"),
    el(0x00280006, "US", 0),
    el(0x00280010, "US", 16),
    el(0x00280011, "US", 16),
    el(0x00280100, "US", 8),
    el(0x00280101, "US", 8),
    el(0x00280102, "US", 7),
    el(0x00280103, "US", 0),
    el(0x7fe00010, "OB", px),
  ]);
}

function video(opts) {
  return doc(
    [
      ...common({ sopClass: "1.2.840.10008.5.1.4.1.1.77.1.4.1", modality: "XC", description: "CT CHEST SYNTHETIC", ...opts }),
      el(0x00280002, "US", 3),
      el(0x00280004, "CS", "YBR_PARTIAL_420"),
      el(0x00280006, "US", 0),
      el(0x00280008, "IS", "2"),
      el(0x00280010, "US", 16),
      el(0x00280011, "US", 16),
      el(0x00280100, "US", 8),
      el(0x00280101, "US", 8),
      el(0x00280102, "US", 7),
      el(0x00280103, "US", 0),
      el(0x7fe00010, "OB", { offsetTable: [], fragments: [new Uint8Array([0, 0, 1, 0xb3, 1, 2, 3, 4])] }),
    ],
    MPEG2
  );
}

function pdf(opts) {
  return doc([
    ...common({ sopClass: "1.2.840.10008.5.1.4.1.1.104.1", modality: "DOC", description: "CT CHEST SYNTHETIC", ...opts }),
    el(0x00280301, "CS", "NO"),
    el(0x00420010, "ST", "Synthetic report"),
    el(0x00420011, "OB", opts.pdfBytes || PDF),
    el(0x00420012, "LO", "application/pdf"),
  ]);
}

export function makeLocalFixtures(wasm) {
  const out = [];
  const add = (path, document, meta) => out.push({ path, bytes: wasm.datasetWrite(document, {}), kind: "dicom", ...meta });
  const a1 = (n) => `${STUDY_A1}.${n}`;
  const A1 = { ...ALPHA, study: STUDY_A1, date: "20261101", description: "CT CHEST SYNTHETIC" };
  for (let i = 1; i <= 3; i += 1) {
    add(`DISC/DICOM/A1S1/I${i}`, ct({ ...A1, series: a1(1), sop: `${a1(1)}.${i}`, number: i, seriesNumber: 1 }), { sop: `${a1(1)}.${i}`, study: STUDY_A1, series: a1(1), patient: "A" });
  }
  add("DISC/DICOM/A1S2/I1", mrMultiframe({ ...A1, series: a1(2), sop: `${a1(2)}.1`, number: 1, seriesNumber: 2 }), { sop: `${a1(2)}.1`, study: STUDY_A1, series: a1(2), patient: "A" });
  add("DISC/DICOM/A1S3/I1", usRgb({ ...A1, series: a1(3), sop: `${a1(3)}.1`, number: 1, seriesNumber: 3 }), { sop: `${a1(3)}.1`, study: STUDY_A1, series: a1(3), patient: "A" });
  add("DISC/DICOM/A1S4/I1", video({ ...A1, series: a1(4), sop: `${a1(4)}.1`, number: 1, seriesNumber: 4 }), { sop: `${a1(4)}.1`, study: STUDY_A1, series: a1(4), patient: "A", video: true });
  add("DISC/DICOM/A1S5/I1", pdf({ ...A1, series: a1(5), sop: `${a1(5)}.1`, number: 1, seriesNumber: 5 }), { sop: `${a1(5)}.1`, study: STUDY_A1, series: a1(5), patient: "A", pdf: true });

  const a2 = `${STUDY_A2}.1`;
  const A2 = { ...ALPHA, study: STUDY_A2, date: "20251101", description: "CT CHEST PRIOR SYNTHETIC" };
  for (let i = 1; i <= 2; i += 1) add(`DISC/DICOM/A2S1/I${i}`, ct({ ...A2, series: a2, sop: `${a2}.${i}`, number: i, seriesNumber: 1 }), { sop: `${a2}.${i}`, study: STUDY_A2, series: a2, patient: "A" });

  const b1 = `${STUDY_B1}.1`;
  const B1 = { ...BRAVO, study: STUDY_B1, date: "20261001", description: "CT HEAD SYNTHETIC" };
  for (let i = 1; i <= 2; i += 1) add(`DISC/DICOM/B1S1/I${i}`, ct({ ...B1, series: b1, sop: `${b1}.${i}`, number: i, seriesNumber: 1 }), { sop: `${b1}.${i}`, study: STUDY_B1, series: b1, patient: "B" });
  const whole = wasm.datasetWrite(ct({ ...B1, series: b1, sop: `${b1}.3`, number: 3, seriesNumber: 1 }), {});
  out.push({ path: "DISC/DICOM/B1S1/I3", bytes: whole.slice(0, whole.length - 600), kind: "truncated", sop: `${b1}.3`, study: STUDY_B1 });

  const record = (parts) => [el(0x00041430, "CS", "IMAGE"), el(0x00041500, "CS", parts)];
  const dicomdir = doc([
    el(0x00041130, "CS", "SYNTHETIC"),
    el(0x00041220, "SQ", [
      record(["DICOM", "A1S1", "I1"]),
      record(["DICOM", "A1S1", "I2"]),
      record(["DICOM", "A1S1", "I3"]),
      record(["DICOM", "A1S2", "I1"]),
      record(["DICOM", "GONE", "I9"]),
    ]),
    el(0x00080016, "UI", "1.2.840.10008.1.3.10"),
    el(0x00080018, "UI", `${STUDY_A1}.999`),
  ]);
  out.push({ path: "DISC/DICOMDIR", bytes: wasm.datasetWrite(dicomdir, {}), kind: "dicomdir" });
  const text = (s) => new TextEncoder().encode(s);
  out.push({ path: "DISC/AUTORUN.INF", bytes: text("[autorun]\nopen=VIEWER.EXE\n"), kind: "viewer" });
  const exe = new Uint8Array(512);
  exe.set(text("MZ synthetic viewer stub"));
  out.push({ path: "DISC/VIEWER.EXE", bytes: exe, kind: "viewer" });
  out.push({ path: "DISC/README.TXT", bytes: text("Synthetic test disc.\n"), kind: "other" });
  return out;
}

export const STUDY_P1 = "1.2.826.0.1.3680043.10.1512.9";

/**
 * One study of two CTs (series `${STUDY_P1}.1`, SOPs `.1.1` and `.1.2`, UTF-8) for a patient with the given PatientName and
 * PatientID as written (a multi-group name "A=I=P", a multi-valued ID "X\\Y"): the patient identity round trips.
 */
export function makePatientFixtures(wasm, { patientName, patientId }) {
  const series = `${STUDY_P1}.1`;
  const out = [];
  for (let i = 1; i <= 2; i += 1) {
    const sop = `${series}.${i}`;
    const d = ct({ study: STUDY_P1, series, sop, number: i, seriesNumber: 1, patientId, patientName, date: "20261201", description: "CT IDENTITY SYNTHETIC" });
    d.dataset.push(el(0x00080005, "CS", "ISO_IR 192"));
    d.dataset.sort((a, b) => a.tag - b.tag);
    out.push({ path: `P/CT${i}`, bytes: wasm.datasetWrite(d, {}), kind: "dicom", sop, study: STUDY_P1, series });
  }
  return out;
}

// A one-page PDF (pdf.js draws it) with a correct xref table. `content` is what the page draws, `resources` what it draws
// with, `more` the objects they name, from number 5 on: all of them with one byte per character.
function pdfPage(content, resources, more) {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 200] /Contents 4 0 R /Resources << ${resources} >> >>`,
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    ...more,
  ];
  return pdfFile(objects);
}

// The file of a PDF's objects, numbered from 1 in their order; the first is the catalog.
function pdfFile(objects) {
  let body = "%PDF-1.6\n";
  const offsets = [];
  objects.forEach((o, i) => {
    offsets.push(body.length);
    body += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const at of offsets) body += `${String(at).padStart(10, "0")} 00000 n \n`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Uint8Array.from(body, (c) => c.charCodeAt(0));
}

// A one-page PDF with a line of text.
export function onePagePdf(text = "SYNTHETIC REPORT") {
  const font = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>";
  return pdfPage(`BT /F1 24 Tf 40 100 Td (${text}) Tj ET`, "/Font << /F1 5 0 R >>", [font]);
}

/**
 * A PDF of several pages: `pages` is [{ width, height, rotate, userUnit, content, scan }], sizes in points (1/72 inch) before
 * the rotation. `scan`: { width, height } of a gray picture in px that covers the page, as a scanner writes it, or with
 * `jpeg` (bytes as a latin1 string) that picture. `content` is drawn over it ("/F1" is Helvetica).
 */
export function pagesPdf(pages) {
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>", "", "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"];
  const add = (object) => objects.push(object);
  const stream = (dict, data) => `<< ${dict} /Length ${data.length} >>\nstream\n${data}\nendstream`;
  const kids = pages.map(({ width, height, rotate = 0, userUnit = 1, content = "", scan = null }) => {
    const picture = scan && add(stream(
      `/Type /XObject /Subtype /Image /Width ${scan.width} /Height ${scan.height} /BitsPerComponent 8 ${scan.jpeg ? "/ColorSpace /DeviceRGB /Filter /DCTDecode" : "/ColorSpace /DeviceGray"}`,
      scan.jpeg || "\xdd".repeat(scan.width * scan.height),
    ));
    const drawn = add(stream("", `${scan ? `q ${width} 0 0 ${height} 0 0 cm /Scan Do Q ` : ""}${content}`));
    return add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Rotate ${rotate} /UserUnit ${userUnit} /Contents ${drawn} 0 R ` +
      `/Resources << /Font << /F1 3 0 R >> ${scan ? `/XObject << /Scan ${picture} 0 R >>` : ""} >> >>`);
  });
  objects[1] = `<< /Type /Pages /Kids [${kids.map((n) => `${n} 0 R`).join(" ")}] /Count ${kids.length} >>`;
  return pdfFile(objects);
}

/**
 * A page of three black squares, for which pdf.js needs files of its own: at the left a JPEG 2000 picture, in the middle
 * a JBIG2 one, at the right a character of ZapfDingbats, a font that a PDF needn't have in it. PICTURES_AT: where the middle of
 * each is, as [x, y] fractions of the page from its top left.
 */
export const PICTURES_AT = { jpeg2000: [0.175, 0.5], jbig2: [0.475, 0.5], font: [0.8, 0.5] };
export function picturesPdf(wasm) {
  const latin1 = (bytes) => Array.from(bytes, (b) => String.fromCharCode(b)).join("");
  const size = 64;
  const of = { study: "1.2.3", series: "1.2.3.4", sop: "1.2.3.4.5", date: "20261101", description: "BLACK", number: 1, seriesNumber: 1 };
  const black = doc([
    ...common({ ...ALPHA, ...of, sopClass: "1.2.840.10008.5.1.4.1.1.7", modality: "OT" }),
    el(0x00280002, "US", 1), el(0x00280004, "CS", "MONOCHROME2"), el(0x00280010, "US", size), el(0x00280011, "US", size),
    el(0x00280100, "US", 8), el(0x00280101, "US", 8), el(0x00280102, "US", 7), el(0x00280103, "US", 0),
    el(0x7fe00010, "OB", new Uint8Array(size * size)),
  ]);
  const encoded = latin1(wasm.transcode(wasm.datasetWrite(black, {}), "1.2.840.10008.1.2.4.90"));
  const jpeg2000 = encoded.slice(encoded.indexOf("\xff\x4f\xff\x51"), encoded.lastIndexOf("\xff\xd9") + 2);

  // ISO/IEC 14492: the segment of the page, and that of one region in MMR coding (ITU-T T.6). Its first line is "no white,
  // 64 black", each further one "as the line above".
  const u32 = (n) => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
  const segment = (number, type, data) => [...u32(number), type, 0, 1, ...u32(data.length), ...data];
  const bits = `001${"00110101"}${"0000001111"}${"0000110111"}${"11".repeat(size - 1)}`;
  const lines = (bits.match(/.{1,8}/g) || []).map((b) => parseInt(b.padEnd(8, "0"), 2));
  const jbig2 = latin1([
    ...segment(0, 48, [...u32(size), ...u32(size), ...u32(0), ...u32(0), 0, 0, 0]),
    ...segment(1, 38, [...u32(size), ...u32(size), ...u32(0), ...u32(0), 0, 1, ...lines]),
  ]);

  const picture = (filter, depth, data) =>
    `<< /Type /XObject /Subtype /Image /Width ${size} /Height ${size} /ColorSpace /DeviceGray /BitsPerComponent ${depth} ` +
    `/Filter /${filter} /Length ${data.length} >>\nstream\n${data}\nendstream`;
  return pdfPage(
    "q 80 0 0 80 30 60 cm /A Do Q q 80 0 0 80 150 60 cm /B Do Q BT /F 100 Tf 282 65 Td (n) Tj ET",
    "/XObject << /A 5 0 R /B 6 0 R >> /Font << /F 7 0 R >>",
    [picture("JPXDecode", 8, jpeg2000), picture("JBIG2Decode", 1, jbig2), "<< /Type /Font /Subtype /Type1 /BaseFont /ZapfDingbats >>"],
  );
}

// A round phantom for the viewer's UI tests: air outside, water body, a bright rod whose radius changes with the slice
// (so MPR shows something), stored values = HU + 1024 (rescale -1024).
function phantomPixels(rows, cols, slice) {
  const px = new Int16Array(rows * cols);
  const cx = (cols - 1) / 2;
  const cy = (rows - 1) / 2;
  for (let y = 0; y < rows; y += 1) {
    for (let x = 0; x < cols; x += 1) {
      const r = Math.hypot(x - cx, y - cy);
      let hu = -1000;
      if (r < cols * 0.42) hu = 40;
      if (Math.hypot(x - cx - cols * 0.12, y - cy) < 3 + (slice % 6)) hu = 900;
      px[y * cols + x] = hu + 1024;
    }
  }
  return new Uint8Array(px.buffer);
}

/**
 * The local viewer's UI test set: makeLocalFixtures' disc (two patients, DICOMDIR, viewer files, a truncated file,
 * video, a PDF, here with a real page) plus, in patient SYN-A's study A1, a 12-slice 64x64 CT phantom (series 6, MPR-eligible).
 * `patient`: "A" or "B" keeps one patient's files (and the non-DICOM ones).
 */
export function makeViewerFixtures(wasm, { patient } = {}) {
  const out = makeLocalFixtures(wasm);
  const series = `${STUDY_A1}.6`;
  const A1 = { ...ALPHA, study: STUDY_A1, date: "20261101", description: "CT CHEST SYNTHETIC" };
  // The PDF instance with a real page (makeLocalFixtures' is only a header).
  const pdfAt = out.findIndex((f) => f.pdf);
  const pdfSop = out[pdfAt].sop;
  out[pdfAt] = { ...out[pdfAt], bytes: wasm.datasetWrite(pdf({ ...A1, series: `${STUDY_A1}.5`, sop: pdfSop, number: 1, seriesNumber: 5, pdfBytes: onePagePdf() }), {}) };
  for (let i = 1; i <= 12; i += 1) {
    const sop = `${series}.${i}`;
    const dataset = ct({ ...A1, series, sop, number: i, seriesNumber: 6, size: 64, seed: i, pixels: (r, c) => phantomPixels(r, c, i) });
    out.push({ path: `DISC/DICOM/A1S6/I${String(i).padStart(2, "0")}`, bytes: wasm.datasetWrite(dataset, {}), kind: "dicom", sop, study: STUDY_A1, series, patient: "A", phantom: true });
  }
  return patient ? out.filter((f) => !f.patient || f.patient === patient || (f.kind !== "dicom" && f.kind !== "truncated")) : out;
}

/** Another one-page PDF of study STUDY_A1: its series 7, which says `text`, or the PDF `pdfBytes`. */
export function secondPdf(wasm, text = "SECOND REPORT", pdfBytes = onePagePdf(text)) {
  const series = `${STUDY_A1}.7`;
  const sop = `${series}.1`;
  const A1 = { ...ALPHA, study: STUDY_A1, date: "20261101", description: "CT CHEST SYNTHETIC" };
  const dataset = pdf({ ...A1, series, sop, number: 1, seriesNumber: 7, pdfBytes });
  return { path: "DISC/DICOM/A1S7/I1", bytes: wasm.datasetWrite(dataset, {}), kind: "dicom", sop, study: STUDY_A1, series, patient: "A", pdf: true };
}

export const STUDY_TILTED = "1.2.826.0.1.3680043.10.1512.32";

/**
 * Two 12-slice 64x64 CT phantoms (study STUDY_TILTED, series 1 and 2, patient SYN-A) in one frame of reference, whose
 * slices are tilted +20 and -20 degrees about the patient's x axis: each is named axial (within 30 degrees of it), and
 * their planes are 40 degrees apart.
 */
export function tiltedPair(wasm) {
  const out = [];
  for (const [n, degrees] of [[1, 20], [2, -20]]) {
    const t = (degrees * Math.PI) / 180;
    const series = `${STUDY_TILTED}.${n}`;
    for (let i = 1; i <= 12; i += 1) {
      const sop = `${series}.${i}`;
      const document = ct({
        ...ALPHA, study: STUDY_TILTED, series, sop, number: i, seriesNumber: n, size: 64, date: "20261206",
        description: "TILTED SYNTHETIC", pixels: (r, c) => phantomPixels(r, c, i),
      });
      const own = {
        // The slices are 2.5 mm apart along their normal, (0, sin, cos), and centred on the same point.
        0x00200032: [-80, -80 * Math.cos(t) + (i - 6.5) * 2.5 * Math.sin(t), 80 * Math.sin(t) + (i - 6.5) * 2.5 * Math.cos(t)],
        0x00200037: [1, 0, 0, 0, Math.cos(t), -Math.sin(t)],
      };
      for (const element of document.dataset) if (own[element.tag]) element.value = own[element.tag].map((v) => v.toFixed(4));
      document.dataset.push(el(0x00200052, "UI", `${STUDY_TILTED}.9`));
      document.dataset.sort((a, b) => a.tag - b.tag);
      out.push({ name: `TILTED/S${n}I${String(i).padStart(2, "0")}`, bytes: wasm.datasetWrite(document, {}), sop, series, kind: "dicom" });
    }
  }
  return out;
}

/**
 * A patient disc's DICOM part, laid out as a disc writer lays it out: patient SYN-A's DICOM files of
 * makeViewerFixtures (both studies: CTs, MR, US, the MPEG-2 video as received, the PDF, the CT phantom) at
 * `DICOM/ST000001/SE000001/IM000001` (counters in study, series, instance order) and a DICOMDIR listing every one of them
 * (Referenced File IDs, a listing only: no record offsets). Paths are relative to the disc's root.
 */
export function makeDiscFixtures(wasm) {
  const dicom = makeViewerFixtures(wasm, { patient: "A" }).filter((f) => f.kind === "dicom");
  const studies = [...new Set(dicom.map((f) => f.study))];
  const out = [];
  const records = [];
  const pad = (n) => String(n).padStart(6, "0");
  studies.forEach((study, s) => {
    const series = [...new Set(dicom.filter((f) => f.study === study).map((f) => f.series))];
    series.forEach((uid, e) => {
      dicom.filter((f) => f.series === uid).forEach((f, i) => {
        const parts = ["DICOM", `ST${pad(s + 1)}`, `SE${pad(e + 1)}`, `IM${pad(i + 1)}`];
        out.push({ ...f, path: parts.join("/") });
        records.push([el(0x00041430, "CS", "IMAGE"), el(0x00041500, "CS", parts)]);
      });
    });
  });
  const dicomdir = doc([
    el(0x00041130, "CS", "DVTESTDISC"),
    el(0x00041220, "SQ", records),
    el(0x00080016, "UI", "1.2.840.10008.1.3.10"),
    el(0x00080018, "UI", `${STUDY_A1}.998`),
  ]);
  out.push({ path: "DICOMDIR", bytes: wasm.datasetWrite(dicomdir, {}), kind: "dicomdir" });
  return out;
}

/** A File that keeps its bytes, so the Node env reads it synchronously (the worker uses FileReaderSync). */
export class MemFile extends File {
  constructor(bytes, path) {
    super([bytes], path.split("/").pop());
    this.bytes = bytes;
    Object.defineProperty(this, "webkitRelativePath", { value: path });
  }

  slice(start = 0, end = this.bytes.length) {
    return new MemBlob(this.bytes.subarray(start, end));
  }
}

export class MemBlob extends Blob {
  constructor(bytes) {
    super([bytes]);
    this.bytes = bytes;
  }

  slice(start = 0, end = this.bytes.length) {
    return new MemBlob(this.bytes.subarray(start, end));
  }
}

/** The index pass's archive spool for the Node tests: entries as MemBlobs. */
export function memSpool() {
  return {
    writer: async () => {
      const parts = [];
      return {
        write: (b) => parts.push(Uint8Array.from(b)),
        close: async () => {
          const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
          let at = 0;
          for (const p of parts) out.set(p, (at += p.length) - p.length);
          return new MemBlob(out);
        },
        abort: async () => {},
      };
    },
  };
}

/**
 * The decode env over WorkerReadables of MemFile/MemBlob bytes, or "bytes" readables (the worker's is toSyncSource:
 * FileReaderSync over the File). A `{kind: "test-virtual", source}` readable (virtualNative, virtualEncapsulated) is read
 * through its own `{size, read}` only: a whole read of it throws.
 */
export function memEnv(wasm) {
  const bytesOf = (readable) => {
    if (readable && readable.kind === "test-virtual") throw new Error("whole read of a virtual file");
    if (readable && readable.kind === "bytes") return readable.bytes;
    const blob = readable && readable.kind === "file" ? readable.file : null;
    if (!blob || !(blob.bytes instanceof Uint8Array)) throw new Error("test env reads MemFile/MemBlob/bytes readables only");
    return blob.bytes;
  };
  return {
    wasm,
    syncSource: (readable) => {
      if (readable && readable.kind === "test-virtual") return readable.source;
      const bytes = bytesOf(readable);
      return { size: bytes.length, read: (offset, length) => bytes.subarray(offset, Math.min(bytes.length, offset + length)) };
    },
    readWhole: (readable) => bytesOf(readable),
  };
}

/**
 * The vendored dcmnorm-wasm directory (absolute): the one the decode worker loads, from its DCMNORM_WASM_MODULE, so a
 * bump names the version in wasm-module.js only.
 *
 * DV_WASM_DIR overrides it with another wasm-bindgen --target web directory, e.g.
 * `DV_WASM_DIR=bindings/wasm/pkg-simd node --test test/wasm-frames.test.js`. A relative path is taken from the
 * current directory when it exists there, else from the repo root.
 */
export async function vendoredWasmDir() {
  const path = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const override = process.env.DV_WASM_DIR;
  if (override) {
    const { existsSync } = await import("node:fs");
    if (path.isAbsolute(override)) return override;
    const fromCwd = path.resolve(override);
    if (existsSync(fromCwd)) return fromCwd;
    return path.resolve(fileURLToPath(new URL("../../", import.meta.url)), override);
  }
  const workerUrl = new URL("../src/core/decode/decode-worker.js", import.meta.url);
  const { DCMNORM_WASM_MODULE } = await import(workerUrl.href);
  return path.dirname(fileURLToPath(new URL(DCMNORM_WASM_MODULE, workerUrl)));
}

/** Loads the vendored dcmnorm-wasm (vendoredWasmDir) for a test, with initSync. */
export async function loadWasm() {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const dir = await vendoredWasmDir();
  const wasm = await import(path.join(dir, "dcmnorm_wasm.js"));
  wasm.initSync({ module: fs.readFileSync(path.join(dir, "dcmnorm_wasm_bg.wasm")) });
  return wasm;
}

/** The 3-frame synthetic MR instance of makeLocalFixtures (24x20, 12 bits stored, unsigned), transcoded to `ts`. */
export function transcodedMultiframe(wasm, ts) {
  const mr = makeLocalFixtures(wasm).find((f) => f.path === "DISC/DICOM/A1S2/I1");
  return wasm.transcode(mr.bytes, ts);
}

/** The bytes of the repo's test/files/<name>, resolved from this file. */
export function repoFile(name) {
  const path = fileURLToPath(new URL(`../../test/files/${name}`, import.meta.url));
  return new Uint8Array(readFileSync(path));
}

/**
 * An MR series of `count` slices, stored as JPEG 2000: [{path, bytes, sop}] in order, with `study` and `series`. Those whose
 * index is in `lacking` lack most of their image data, those in `endless` only their end marker.
 */
export function missingDataSeries(wasm, { count = 6, lacking = [2], endless = [] } = {}) {
  const file = repoFile("jpeg2000_missing_data.dcm"); // its frames: whole, without most of its data, without its end marker
  const index = wasm.indexFrames(file);
  const [study, series] = ["2.25.4001", "2.25.4002"];
  const files = Array.from({ length: count }, (_, i) => {
    const frame = lacking.includes(i) ? 1 : endless.includes(i) ? 2 : 0;
    const [offset, length] = [index.spans[frame * 2], index.spans[frame * 2 + 1]];
    const one = wasm.singleFrameObject(file.subarray(0, index.pixelDataOffset), frame, file.subarray(offset, offset + length), index.pixel);
    const sop = `2.25.41${String(i).padStart(2, "0")}`;
    const set = {
      SOPClassUID: "1.2.840.10008.5.1.4.1.1.4", SOPInstanceUID: sop, StudyInstanceUID: study, SeriesInstanceUID: series, Modality: "MR",
      InstanceNumber: String(i + 1), PixelSpacing: "1\\1", SliceThickness: "2", ImageOrientationPatient: "1\\0\\0\\0\\1\\0", ImagePositionPatient: `0\\0\\${i * 2}`,
    };
    return { path: `MR/${i + 1}.dcm`, sop, bytes: wasm.editTags(one, { set, remove: ["FrameIncrementPointer", "FrameTime", "NumberOfFrames"] }) };
  });
  return Object.assign(files, { study, series });
}

const explicit = (group, element, vr, value) => {
  const long = vr === "OB" || vr === "OW";
  const head = new Uint8Array(long ? 12 : 8);
  const view = new DataView(head.buffer);
  view.setUint16(0, group, true);
  view.setUint16(2, element, true);
  head[4] = vr.charCodeAt(0);
  head[5] = vr.charCodeAt(1);
  if (long) view.setUint32(8, value.length, true);
  else view.setUint16(6, value.length, true);
  const out = new Uint8Array(head.length + value.length);
  out.set(head);
  out.set(value, head.length);
  return out;
};
const us = (n) => new Uint8Array([n & 255, (n >> 8) & 255]);
const text = (s, pad = " ") => new TextEncoder().encode(s.length % 2 ? `${s}${pad}` : s);
const concat = (parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

/**
 * A `{size, read(offset, length)}` source that synthesizes, on demand, a Part 10 file (JPEG baseline, 8-bit grey, 8x8,
 * NumberOfFrames `frames`) whose encapsulated Pixel Data has an empty Basic Offset Table and `fragments` fragments of
 * `fragmentBytes` bytes (each starting with an SOI marker), without allocating the whole file. `.prefix` is the bytes before
 * Pixel Data's value (Task 5 reuses this).
 */
export function virtualEncapsulated({ fragments, fragmentBytes, frames }) {
  const ts = "1.2.840.10008.1.2.4.50";
  const uid = "1.2.826.0.1.3680043.10.1512.10";
  const meta = concat([explicit(2, 2, "UI", text("1.2.840.10008.5.1.4.1.1.7", "\0")), explicit(2, 3, "UI", text(`${uid}.1.1`, "\0")), explicit(2, 16, "UI", text(ts, "\0"))]);
  const metaGroup = concat([explicit(2, 0, "UL", new Uint8Array(new Uint32Array([meta.length]).buffer)), meta]);
  const dataset = concat([
    explicit(0x8, 0x16, "UI", text("1.2.840.10008.5.1.4.1.1.7", "\0")),
    explicit(0x8, 0x18, "UI", text(`${uid}.1.1`, "\0")),
    explicit(0x20, 0xd, "UI", text(uid, "\0")),
    explicit(0x20, 0xe, "UI", text(`${uid}.1`, "\0")),
    explicit(0x28, 0x2, "US", us(1)),
    explicit(0x28, 0x4, "CS", text("MONOCHROME2")),
    explicit(0x28, 0x8, "IS", text(String(frames))),
    explicit(0x28, 0x10, "US", us(8)),
    explicit(0x28, 0x11, "US", us(8)),
    explicit(0x28, 0x100, "US", us(8)),
    explicit(0x28, 0x101, "US", us(8)),
    explicit(0x28, 0x102, "US", us(7)),
    explicit(0x28, 0x103, "US", us(0)),
  ]);
  const pixelHeader = new Uint8Array([0xe0, 0x7f, 0x10, 0x00, 0x4f, 0x42, 0, 0, 0xff, 0xff, 0xff, 0xff]);
  const item = (tag, length) => new Uint8Array([0xfe, 0xff, tag & 255, tag >> 8, length & 255, (length >> 8) & 255, (length >> 16) & 255, (length >>> 24) & 255]);
  const prefix = concat([new Uint8Array(128), text("DICM"), metaGroup, dataset, pixelHeader, item(0xe000, 0)]);
  const fragmentSize = 8 + fragmentBytes;
  const total = prefix.length + fragments * fragmentSize + 8;
  const tail = item(0xe0dd, 0);
  return {
    prefix,
    size: total,
    read(offset, length) {
      const end = Math.min(total, offset + length);
      const out = new Uint8Array(Math.max(0, end - offset));
      const fill = (bytes, at) => {
        const from = Math.max(offset, at);
        const to = Math.min(end, at + bytes.length);
        if (to > from) out.set(bytes.subarray(from - at, to - at), from - offset);
      };
      fill(prefix, 0);
      const first = Math.max(0, Math.floor((offset - prefix.length) / fragmentSize));
      for (let k = first; k < fragments; k += 1) {
        const at = prefix.length + k * fragmentSize;
        if (at >= end) break;
        fill(item(0xe000, fragmentBytes), at);
        fill(new Uint8Array([0xff, 0xd8]), at + 8);
      }
      fill(tail, total - 8);
      return out;
    },
  };
}

/**
 * A `{size, read(offset, length)}` source that synthesizes, on demand, a Part 10 file (explicit VR little endian, grey,
 * `rows` x `cols`, `bitsAllocated` 8 or 16, NumberOfFrames `frames`, synthetic UIDs and patient) whose native Pixel Data is
 * zeros, without allocating the whole file (Task 5: a file far past the whole-read bound). `.prefix` is the bytes before
 * Pixel Data's value.
 */
export function virtualNative({ frames, rows, cols, bitsAllocated }) {
  const ts = "1.2.840.10008.1.2.1";
  const uid = "1.2.826.0.1.3680043.10.1512.9";
  const meta = concat([explicit(2, 2, "UI", text("1.2.840.10008.5.1.4.1.1.7", "\0")), explicit(2, 3, "UI", text(`${uid}.1.1`, "\0")), explicit(2, 16, "UI", text(ts, "\0"))]);
  const metaGroup = concat([explicit(2, 0, "UL", new Uint8Array(new Uint32Array([meta.length]).buffer)), meta]);
  const dataset = concat([
    explicit(0x8, 0x16, "UI", text("1.2.840.10008.5.1.4.1.1.7", "\0")),
    explicit(0x8, 0x18, "UI", text(`${uid}.1.1`, "\0")),
    explicit(0x8, 0x60, "CS", text("OT")),
    explicit(0x10, 0x10, "PN", text("SYNTHETIC^VIRTUAL")),
    explicit(0x10, 0x20, "LO", text("SYN-V")),
    explicit(0x20, 0xd, "UI", text(uid, "\0")),
    explicit(0x20, 0xe, "UI", text(`${uid}.1`, "\0")),
    explicit(0x28, 0x2, "US", us(1)),
    explicit(0x28, 0x4, "CS", text("MONOCHROME2")),
    explicit(0x28, 0x8, "IS", text(String(frames))),
    explicit(0x28, 0x10, "US", us(rows)),
    explicit(0x28, 0x11, "US", us(cols)),
    explicit(0x28, 0x100, "US", us(bitsAllocated)),
    explicit(0x28, 0x101, "US", us(bitsAllocated)),
    explicit(0x28, 0x102, "US", us(bitsAllocated - 1)),
    explicit(0x28, 0x103, "US", us(0)),
  ]);
  const length = frames * rows * cols * (bitsAllocated / 8);
  const pixelHeader = new Uint8Array(12);
  pixelHeader.set([0xe0, 0x7f, 0x10, 0x00, 0x4f, bitsAllocated > 8 ? 0x57 : 0x42]);
  new DataView(pixelHeader.buffer).setUint32(8, length, true);
  const prefix = concat([new Uint8Array(128), text("DICM"), metaGroup, dataset, pixelHeader]);
  const total = prefix.length + length;
  return {
    prefix,
    size: total,
    read(offset, length) {
      const end = Math.min(total, offset + length);
      const out = new Uint8Array(Math.max(0, end - offset));
      if (offset < prefix.length) out.set(prefix.subarray(offset, Math.min(prefix.length, end)));
      return out;
    },
  };
}

export const STUDY_MIXED = "1.2.826.0.1.3680043.10.1512.4";

/**
 * Two single-frame 24x20 MR files in one series (patient SYN-A, study STUDY_MIXED), RescaleSlope 1 and 2 (intercept 0):
 * a frame stack whose layers' rescale differs. [{path, bytes, kind, sop, study, series, patient}].
 * opts: slopes (default [1, 2]); signed: per file, PixelRepresentation 1 with negative values (default [false, false]):
 * a stack of uint16 and int16 layers.
 */
export function mixedSlopeStack(wasm, { slopes = [1, 2], signed = [false, false] } = {}) {
  const series = `${STUDY_MIXED}.1`;
  const base = { ...ALPHA, study: STUDY_MIXED, series, date: "20261102", description: "MR SYNTHETIC" };
  return slopes.map((slope, i) => {
    const sop = `${series}.${i + 1}`;
    const px = signed[i] ? new Int16Array(20 * 24).map((_, j) => ((j * 11 + i * 7) % 2000) - 1000) : new Uint16Array(20 * 24).map((_, j) => (j * 11 + i * 7) % 2000);
    const document = doc([
      ...common({ ...base, sop, sopClass: "1.2.840.10008.5.1.4.1.1.4", modality: "MR", number: i + 1, seriesNumber: 1 }),
      el(0x00280002, "US", 1),
      el(0x00280004, "CS", "MONOCHROME2"),
      el(0x00280010, "US", 20),
      el(0x00280011, "US", 24),
      el(0x00280100, "US", 16),
      el(0x00280101, "US", 12),
      el(0x00280102, "US", 11),
      el(0x00280103, "US", signed[i] ? 1 : 0),
      el(0x00281052, "DS", "0"),
      el(0x00281053, "DS", String(slope)),
      el(0x7fe00010, "OW", new Uint8Array(px.buffer)),
    ]);
    return { path: `MIXED/I${i + 1}`, bytes: wasm.datasetWrite(document, {}), kind: "dicom", sop, study: STUDY_MIXED, series, patient: "A" };
  });
}

export const STUDY_CLIP = "1.2.826.0.1.3680043.10.1512.31";

// The colour of a frame of colourClip at (row, column): red, green and blue quarters, and one that tells the frame.
export function clipColour(k, r, c, { rows, cols }) {
  const right = c >= cols / 2;
  if (r < rows / 2) return right ? [40, 180, 60] : [200, 40, 40];
  return right ? [16 + (90 * k) % 200, 16 + (90 * k) % 200, 16 + (90 * k) % 200] : [40, 60, 200];
}

/**
 * A multi-frame that is no video and has no volume geometry (patient SYN-A, study STUDY_CLIP): 8-bit RGB frames of
 * clipColour, or with `overlay` grey ones (the mean of the three) with one graphic overlay plane over the top left
 * quarter. No frame rate. `profile`: its ICC profile. Written native, then transcoded to `ts`. {path, bytes, kind, sop, study, series, patient}.
 */
export function colourClip(wasm, { frames = 30, rows = 96, cols = 128, ts = "1.2.840.10008.1.2.1", overlay = false, instance = 1, profile = null } = {}) {
  const series = `${STUDY_CLIP}.1`;
  const sop = `${series}.${instance}`;
  const samples = overlay ? 1 : 3;
  const px = new Uint8Array(frames * rows * cols * samples);
  const bits = new Uint8Array(2 * Math.ceil((rows * cols) / 16));
  let at = 0;
  for (let k = 0; k < frames; k += 1) for (let r = 0; r < rows; r += 1) for (let c = 0; c < cols; c += 1) {
    const rgb = clipColour(k, r, c, { rows, cols });
    if (overlay) px[at++] = Math.round((rgb[0] + rgb[1] + rgb[2]) / 3);
    else for (const v of rgb) px[at++] = v;
    if (r < rows / 2 && c < cols / 2) bits[(r * cols + c) >> 3] |= 1 << ((r * cols + c) & 7);
  }
  const plane = !overlay ? [] : [
    el(0x60000010, "US", rows), el(0x60000011, "US", cols), el(0x60000040, "CS", "G"), el(0x60000050, "SS", [1, 1]),
    el(0x60000100, "US", 1), el(0x60000102, "US", 0), el(0x60003000, "OW", bits),
  ];
  const document = doc([
    ...common({ ...ALPHA, study: STUDY_CLIP, series, sop, sopClass: "1.2.840.10008.5.1.4.1.1.3.1", modality: "US", number: instance, seriesNumber: 1, date: "20261206", description: "CLIP SYNTHETIC" }),
    el(0x00280002, "US", samples),
    el(0x00280004, "CS", overlay ? "MONOCHROME2" : "RGB"),
    ...(overlay ? [] : [el(0x00280006, "US", 0)]),
    el(0x00280008, "IS", String(frames)),
    el(0x00280010, "US", rows),
    el(0x00280011, "US", cols),
    el(0x00280100, "US", 8),
    el(0x00280101, "US", 8),
    el(0x00280102, "US", 7),
    el(0x00280103, "US", 0),
    ...(profile ? [el(0x00282000, "OB", profile)] : []),
    ...plane,
    el(0x7fe00010, "OB", px),
  ]);
  const native = wasm.datasetWrite(document, {});
  const bytes = ts === "1.2.840.10008.1.2.1" ? native : wasm.transcode(native, ts);
  return { path: `CLIP/I${instance}`, bytes, kind: "dicom", sop, study: STUDY_CLIP, series, patient: "A" };
}

/**
 * A copy of encapsulated DICOM `bytes` (one fragment per frame) whose frame `k` is no JPEG any more: the markers after its
 * SOI are overwritten, its length kept, so the file and its frame index still read.
 */
export function damageJpegFrame(bytes, k) {
  const out = Uint8Array.from(bytes);
  const items = [];
  for (let i = out.length - 8; i >= 0 && items.length === 0; i -= 1) {
    // The Pixel Data element (7FE0,0010) OB with undefined length.
    if (out[i] === 0xe0 && out[i + 1] === 0x7f && out[i + 2] === 0x10 && out[i + 3] === 0x00 && out[i + 4] === 0x4f && out[i + 5] === 0x42) {
      let at = i + 12;
      while (at + 8 <= out.length && out[at] === 0xfe && out[at + 1] === 0xff && out[at + 2] === 0x00 && out[at + 3] === 0xe0) {
        const length = out[at + 4] | (out[at + 5] << 8) | (out[at + 6] << 16) | (out[at + 7] << 24);
        items.push({ at: at + 8, length });
        at += 8 + length;
      }
    }
  }
  const item = items[k + 1]; // the first item is the offset table
  if (!item || out[item.at] !== 0xff || out[item.at + 1] !== 0xd8) throw new Error(`no JPEG fragment for frame ${k}`);
  out.fill(0x11, item.at + 2, item.at + Math.min(item.length, 64));
  return out;
}

/**
 * A grey 8-bit multi-frame whose frames each have a window and a rescale of their own (patient SYN-A, study STUDY_CLIP): all
 * frames hold the same ramp of 0 to 255 from left to right; frame n has the window 60 + 3n / 80 and RescaleIntercept -n. So a
 * frame drawn with another frame's numbers has another brightness. Extra elements: `extra`. Written native, then
 * transcoded to `ts` (a video's too). `windows` false: no frame has a window, and frame n's ramp ends at 255 - 4n.
 * {path, bytes, kind, sop, study, series, patient}.
 */
export function perFrameWindows(wasm, { frames = 40, rows = 64, cols = 128, ts = "1.2.840.10008.1.2.1", extra = [], windows = true } = {}) {
  const series = `${STUDY_CLIP}.2`;
  const sop = `${series}.1`;
  const px = new Uint8Array(frames * rows * cols).map((_, i) => Math.round(((i % cols) * (windows ? 255 : 255 - 4 * Math.floor(i / (rows * cols)))) / (cols - 1)));
  const perFrame = Array.from({ length: frames }, (_, n) => [
    ...(windows ? [el(0x00289132, "SQ", [[el(0x00281050, "DS", String(60 + 3 * n)), el(0x00281051, "DS", "80")]])] : []),
    el(0x00289145, "SQ", [[el(0x00281052, "DS", String(-n)), el(0x00281053, "DS", "1"), el(0x00281054, "LO", "US")]]),
  ]);
  const document = doc([
    ...common({ ...ALPHA, study: STUDY_CLIP, series, sop, sopClass: "1.2.840.10008.5.1.4.1.1.7.2", modality: "OT", number: 1, seriesNumber: 2, date: "20261206", description: "CLIP SYNTHETIC" }),
    el(0x00280002, "US", 1),
    el(0x00280004, "CS", "MONOCHROME2"),
    el(0x00280008, "IS", String(frames)),
    el(0x00280010, "US", rows),
    el(0x00280011, "US", cols),
    el(0x00280100, "US", 8),
    el(0x00280101, "US", 8),
    el(0x00280102, "US", 7),
    el(0x00280103, "US", 0),
    el(0x52009230, "SQ", perFrame),
    ...extra,
    el(0x7fe00010, "OB", px),
  ]);
  const native = wasm.datasetWrite(document, {});
  const bytes = ts === "1.2.840.10008.1.2.1" ? native : wasm.transcode(native, ts);
  return { path: "CLIP/I2", bytes, kind: "dicom", sop, study: STUDY_CLIP, series, patient: "A" };
}

export const STUDY_ENHANCED = "1.2.826.0.1.3680043.10.1512.5";

/**
 * An Enhanced CT-like multi-frame (patient SYN-A, study STUDY_ENHANCED, one series): `frames` frames of rows x cols,
 * signed 16-bit (a smooth phantom, -1000..about 1500). Shared Functional Groups: Pixel Measures (0.8 mm) and Plane
 * Orientation (identity, or rotated about x by `tilt` degrees: a gantry tilt, since the positions stay on z). Per-frame
 * Functional Groups: Plane Position (z = k mm) and, with `slopes`, Pixel Value Transformation (slope slopes[k % n],
 * intercept 0; the stored values are the phantom over that slope). Written native, then transcoded to `ts`.
 * `zs`: each frame's z (default k: 1 mm apart; uneven values make an irregularly spaced stack). `rgb`: 8-bit RGB
 * (the phantom's grey in every channel, 0..255) instead of signed 16-bit grey: a colour series with volume geometry.
 * {path, bytes, kind, sop, study, series, patient}.
 */
export function enhancedVolume(wasm, { frames, rows, cols, ts = "1.2.840.10008.1.2.1", slopes = null, tilt = 0, zs = null, rgb = false }) {
  const series = `${STUDY_ENHANCED}.1`;
  const sop = `${series}.1`;
  const t = (tilt * Math.PI) / 180;
  const iop = [1, 0, 0, 0, Math.cos(t), -Math.sin(t)].map((v) => String(Number(v.toFixed(6))));
  const px = new Int16Array(rows * cols * frames);
  const perFrame = [];
  for (let k = 0; k < frames; k += 1) {
    const slope = slopes ? slopes[k % slopes.length] : 1;
    for (let r = 0; r < rows; r += 1) {
      for (let c = 0; c < cols; c += 1) {
        const d = Math.hypot(r - rows / 2, c - cols / 2, (k - frames / 2) * 2);
        const value = Math.round(1500 * Math.exp(-(d * d) / (rows * cols * 0.05)) - 1000 + ((r * 7 + c * 3 + k * 5) % 40));
        px[(k * rows + r) * cols + c] = Math.round(value / slope);
      }
    }
    const item = [el(0x00209113, "SQ", [[el(0x00200032, "DS", ["-50", "-50", String(zs ? zs[k] : k)])]])];
    if (slopes) item.push(el(0x00289145, "SQ", [[el(0x00281052, "DS", "0"), el(0x00281053, "DS", String(slope)), el(0x00281054, "LO", "HU")]]));
    perFrame.push(item);
  }
  const shared = [
    el(0x00209116, "SQ", [[el(0x00200037, "DS", iop)]]),
    el(0x00289110, "SQ", [[el(0x00180050, "DS", "1"), el(0x00280030, "DS", ["0.8", "0.8"])]]),
  ];
  const base = { ...ALPHA, study: STUDY_ENHANCED, series, sop, date: "20261103", description: "CT ENHANCED SYNTHETIC" };
  const document = doc([
    ...common({ ...base, sopClass: "1.2.840.10008.5.1.4.1.1.2.1", modality: "CT", number: 1, seriesNumber: 1 }),
    el(0x00200052, "UI", `${STUDY_ENHANCED}.9`),
    ...(rgb ? [el(0x00280002, "US", 3), el(0x00280004, "CS", "RGB"), el(0x00280006, "US", 0)] : [el(0x00280002, "US", 1), el(0x00280004, "CS", "MONOCHROME2")]),
    el(0x00280008, "IS", String(frames)),
    el(0x00280010, "US", rows),
    el(0x00280011, "US", cols),
    ...(rgb
      ? [el(0x00280100, "US", 8), el(0x00280101, "US", 8), el(0x00280102, "US", 7), el(0x00280103, "US", 0)]
      : [el(0x00280100, "US", 16), el(0x00280101, "US", 16), el(0x00280102, "US", 15), el(0x00280103, "US", 1)]),
    el(0x52009229, "SQ", [shared]),
    el(0x52009230, "SQ", perFrame),
    el(0x7fe00010, rgb ? "OB" : "OW", rgb ? rgbOf(px) : new Uint8Array(px.buffer)),
  ]);
  const native = wasm.datasetWrite(document, {});
  const bytes = ts === "1.2.840.10008.1.2.1" ? native : wasm.transcode(native, ts);
  return { path: "ENHANCED/I1", bytes, kind: "dicom", sop, study: STUDY_ENHANCED, series, patient: "A" };
}

// Signed grey (-1000..about 1500) as 8-bit RGB, the same level in each channel.
function rgbOf(px) {
  const out = new Uint8Array(px.length * 3);
  for (let i = 0; i < px.length; i += 1) out.fill(Math.max(0, Math.min(255, Math.round(((px[i] + 1000) * 255) / 2600))), 3 * i, 3 * i + 3);
  return out;
}

const SLIDE_ALPHA = { patientId: "SYN-SLIDE", patientName: "SYNTHETIC^SLIDE" };
export const SLIDE_STUDY = "1.2.826.0.1.3680043.10.1512.20";
const WSI_SOP_CLASS = "1.2.840.10008.5.1.4.1.1.77.1.6";

/**
 * The flat RGB of the tile at (`column`, `row`) of pyramid level `level` (0 = base) on optical path `path` and focal plane
 * `plane` of a syntheticSlide: R identifies the level, path and plane, G the column and B the row (distinct for columns and rows
 * below 15 and levels below 7), so a test can tell which tile is drawn.
 */
export function slideTileColour(level, column, row, path = 0, plane = 0) {
  return [8 + level * 32 + plane * 16 + path * 8, (10 + column * 17) % 256, (10 + row * 23) % 256];
}

/** The 8-bit grey of a monochrome syntheticSlide's tile (the same arguments as slideTileColour). */
export function slideTileGray(level, column, row, path = 0, plane = 0) {
  return (40 + level * 53 + column * 29 + row * 47 + plane * 13 + path * 3) % 256;
}

/** The flat RGB of a syntheticSlide's LABEL and OVERVIEW images. */
export const SLIDE_EXTRA_COLOUR = Object.freeze({ LABEL: [200, 20, 20], OVERVIEW: [20, 200, 20] });

/**
 * The first three bytes of a decoded texture's first pixel (a flat tile's colour: RGB, or the R, G and B of RGBA8). Pass a
 * wsiTile / imageTexture response, or a texture and its bytes.
 */
export function tileColour(textureOrResponse, dataBytes = textureOrResponse && textureOrResponse.dataBytes) {
  assert.ok(dataBytes && dataBytes.length >= 3, "tileColour needs the texture's bytes (pass the whole response)");
  return [dataBytes[0], dataBytes[1], dataBytes[2]];
}

/**
 * A synthetic VL Whole Slide Microscopy series (native 8-bit, patient SYNTHETIC^SLIDE, study SLIDE_STUDY, one series), built
 * in memory: one instance per level (TILED_FULL, tiles of `tile` x `tile`, frames in the order path, focal plane, row, column),
 * the base level and then each of `levels` (downsample factors, [1, 4, 16] by default, each a per-axis round(columns / factor)
 * and round(rows / factor)). Every tile is one flat colour that encodes its level, column and row (slideTileColour, or
 * slideTileGray when `monochrome`).
 *   extras        ["LABEL", "OVERVIEW"]: one single-frame instance each, a flat SLIDE_EXTRA_COLOUR
 *   thumbnail     true: one more, THUMBNAIL, single-tile, smaller than every level (its tile colour is level `levels.length`)
 *   opticalPaths  1 or 2 (identifiers "1" and "2", the second with a description)
 *   pathFiles     true: each level is one instance per optical path, which describes and holds that path alone (fluorescence)
 *   focalPlanes   1 or 2 (TotalPixelMatrixFocalPlanes; sparse frames carry Z offsets 0 and 0.001 mm)
 *   sparseHoles   [[column, row], ...]: the base level is TILED_SPARSE (in grid order, per-frame positions) without those tiles
 *   aspectSkew    { level, rows }: that level's TotalPixelMatrixRows (an index into `levels`, not 0), so its aspect ratio differs
 *   series        the series number (1 by default): the series UID is SLIDE_STUDY.<series>, so one study can hold several slides
 *   pixelSpacingMm  null: no PixelSpacing at all; else the base level's PixelSpacing (both axes, SharedFunctionalGroups PixelMeasures); a level's is that value times
 *                   its per-axis scale (rows / level rows for the row spacing, columns / level columns for the column spacing)
 *   objectiveLensPower  written as ObjectiveLensPower in each OpticalPathSequence item
 *   monochrome    one 8-bit grey sample per pixel (MONOCHROME2) instead of RGB
 *   specimen      { id, shortDescription, stains: [CodeMeaning, ...], container }: the Specimen module on every instance
 *                 (Container Identifier, one Specimen Description Sequence item with its identifier, short description and
 *                 one preparation step of "Using substance" (SCT 424361007) items, one per stain); none by default
 *   place         { frameOfReference, corner: [x, y] (mm on the glass of the matrix's corner), orientation (6 numbers) }: where it lies; none by default
 *   study, patient, date   the study's UID, { patientId, patientName } and its date, for a slide of another patient
 * -> [{ name, bytes, sop, kind: "dicom" }], the levels first (base first), then THUMBNAIL, LABEL, OVERVIEW.
 */
export function syntheticSlide(
  wasm,
  { columns, rows, tile, levels = [1, 4, 16], extras = [], thumbnail = false, opticalPaths = 1, pathFiles = false, focalPlanes = 1, sparseHoles = [], aspectSkew = null, pixelSpacingMm = 0.0005, objectiveLensPower = null, monochrome = false, series = 1, specimen = null, place = null, study = SLIDE_STUDY, patient = SLIDE_ALPHA, date = "20261201" }
) {
  const seriesUid = `${study}.${series}`;
  const sorted = (items) => items.sort((a, b) => a.tag - b.tag);
  const codeItem = (value, scheme, meaning) => sorted([el(0x00080100, "SH", value), el(0x00080102, "SH", scheme), el(0x00080104, "LO", meaning)]);
  const specimenModule = !specimen ? [] : [
    ...(specimen.container ? [el(0x00400512, "LO", specimen.container)] : []),
    el(0x00400560, "SQ", [sorted([
      el(0x00400551, "LO", specimen.id || "SPECIMEN-1"),
      el(0x00400554, "UI", `${seriesUid}.900`),
      ...(specimen.shortDescription ? [el(0x00400600, "LO", specimen.shortDescription)] : []),
      ...((specimen.stains || []).length ? [el(0x00400610, "SQ", [[el(0x00400612, "SQ", specimen.stains.map((meaning, i) => sorted([
        el(0x0040a040, "CS", "CODE"),
        el(0x0040a043, "SQ", [codeItem("424361007", "SCT", "Using substance")]),
        el(0x0040a168, "SQ", [codeItem(`STAIN-${i + 1}`, "99SYN", meaning)]),
      ])))]])] : []),
    ])]),
  ];
  const out = [];
  const spp = monochrome ? 1 : 3;
  const num = (v) => String(Number(Number(v).toPrecision(10)));
  const pathIds = Array.from({ length: opticalPaths }, (_, i) => String(i + 1));
  const opticalPathSequence = pathIds.map((id, i) => [
    ...(objectiveLensPower != null ? [el(0x00480112, "DS", num(objectiveLensPower))] : []),
    el(0x00480106, "SH", id),
    ...(i === 1 ? [el(0x00480107, "LO", "Second path")] : []),
  ].sort((a, b) => a.tag - b.tag));
  // DICOM's origin is the middle of the level's first pixel.
  const placed = (cols, rowsOfLevel) => {
    if (!place) return [];
    const { frameOfReference, corner, orientation: o } = place;
    const [across, down] = [(pixelSpacingMm * columns) / cols, (pixelSpacingMm * rows) / rowsOfLevel];
    const [x, y] = [0, 1].map((i) => corner[i] + 0.5 * across * o[i] + 0.5 * down * o[3 + i]);
    return [el(0x00200052, "UI", frameOfReference), el(0x00480008, "SQ", [[el(0x0040072a, "DS", num(x)), el(0x0040073a, "DS", num(y))]]), el(0x00480102, "DS", o.map(num))];
  };
  const instance = (n, { sop, imageType, cols, rowsOfLevel, tileCols, tileRows, frameCount, organization, fill, perFrame, onlyPath = null }) => {
    // pixelSpacingMm: one number, or [row, col] (DICOM's order) for non-square pixels.
    const spacing = (axisTotal, levelTotal, axis) => num((Array.isArray(pixelSpacingMm) ? pixelSpacingMm[axis] : pixelSpacingMm) * (axisTotal / levelTotal));
    const document = doc([
      ...common({ ...patient, study, series: seriesUid, sop, sopClass: WSI_SOP_CLASS, modality: "SM", number: n, seriesNumber: series, date, description: "SLIDE SYNTHETIC" }),
      el(0x00080008, "CS", imageType),
      el(0x00209311, "CS", organization),
      ...specimenModule,
      el(0x00280002, "US", spp),
      el(0x00280004, "CS", monochrome ? "MONOCHROME2" : "RGB"),
      ...(monochrome ? [] : [el(0x00280006, "US", 0)]),
      el(0x00280008, "IS", String(frameCount)),
      el(0x00280010, "US", tileRows),
      el(0x00280011, "US", tileCols),
      el(0x00280100, "US", 8),
      el(0x00280101, "US", 8),
      el(0x00280102, "US", 7),
      el(0x00280103, "US", 0),
      el(0x00480006, "UL", cols),
      el(0x00480007, "UL", rowsOfLevel),
      ...placed(cols, rowsOfLevel),
      el(0x00480105, "SQ", onlyPath === null ? opticalPathSequence : [opticalPathSequence[onlyPath]]),
      el(0x00480302, "UL", onlyPath === null ? opticalPaths : 1),
      el(0x00480303, "UL", focalPlanes),
      ...(pixelSpacingMm == null ? [] : [el(0x52009229, "SQ", [[el(0x00289110, "SQ", [[el(0x00280030, "DS", [spacing(rows, rowsOfLevel, 0), spacing(columns, cols, 1)])]])]])]),
      ...(perFrame ? [el(0x52009230, "SQ", perFrame)] : []),
      el(0x7fe00010, "OB", fill),
    ]);
    document.dataset.sort((a, b) => a.tag - b.tag);
    return wasm.datasetWrite(document, {});
  };
  const flat = (frameCount, tilePixels, valueOf) => {
    const data = new Uint8Array(frameCount * tilePixels * spp);
    for (let f = 0; f < frameCount; f += 1) {
      const v = valueOf(f);
      for (let p = 0; p < tilePixels; p += 1) for (let s = 0; s < spp; s += 1) data[(f * tilePixels + p) * spp + s] = monochrome ? v : v[s];
    }
    return data;
  };
  const colourOf = (level, c, r, path, plane) => (monochrome ? slideTileGray(level, c, r, path, plane) : slideTileColour(level, c, r, path, plane));
  const dims = levels.map((factor, i) => {
    const skew = aspectSkew && aspectSkew.level === i && i > 0;
    return { cols: Math.max(1, Math.round(columns / factor)), rows: skew ? aspectSkew.rows : Math.max(1, Math.round(rows / factor)) };
  });
  let n = 0;
  const add = (name, bytes, sop) => out.push({ name, bytes, sop, kind: "dicom" });
  dims.forEach((d, level) => {
    n += 1;
    const sop = `${seriesUid}.${n}`;
    const across = Math.ceil(d.cols / tile);
    const down = Math.ceil(d.rows / tile);
    const imageType = level === 0 ? ["ORIGINAL", "PRIMARY", "VOLUME", "NONE"] : ["DERIVED", "PRIMARY", "VOLUME", "RESAMPLED"];
    const holes = new Set(level === 0 ? sparseHoles.map(([c, r]) => `${c},${r}`) : []);
    const base = { sop, imageType, cols: d.cols, rowsOfLevel: d.rows, tileCols: tile, tileRows: tile };
    if (level === 0 && sparseHoles.length) {
      const frames = [];
      for (let path = 0; path < opticalPaths; path += 1) {
        for (let plane = 0; plane < focalPlanes; plane += 1) {
          for (let r = 0; r < down; r += 1) for (let c = 0; c < across; c += 1) if (!holes.has(`${c},${r}`)) frames.push({ c, r, path, plane });
        }
      }
      const perFrame = frames.map(({ c, r, path, plane }) => [
        el(0x00480207, "SQ", [[el(0x00480106, "SH", pathIds[path])]]),
        el(0x0048021a, "SQ", [[el(0x0048021e, "SL", c * tile + 1), el(0x0048021f, "SL", r * tile + 1), el(0x0040074a, "DS", num(plane * 0.001))]]),
      ].sort((a, b) => a.tag - b.tag));
      const fill = flat(frames.length, tile * tile, (f) => colourOf(0, frames[f].c, frames[f].r, frames[f].path, frames[f].plane));
      add(`SLIDE/L${level}`, instance(n, { ...base, frameCount: frames.length, organization: "TILED_SPARSE", fill, perFrame }), sop);
      return;
    }
    if (pathFiles) {
      for (let path = 0; path < opticalPaths; path += 1) {
        if (path) n += 1;
        const fill = flat(focalPlanes * down * across, tile * tile, (f) => colourOf(level, f % across, Math.floor(f / across) % down, path, Math.floor(f / (across * down))));
        const own = `${seriesUid}.${n}`;
        add(`SLIDE/L${level}P${path}`, instance(n, { ...base, sop: own, frameCount: focalPlanes * down * across, organization: "TILED_FULL", fill, onlyPath: path }), own);
      }
      return;
    }
    const frameCount = opticalPaths * focalPlanes * down * across;
    const fill = flat(frameCount, tile * tile, (f) => {
      const c = f % across;
      const r = Math.floor(f / across) % down;
      const plane = Math.floor(f / (across * down)) % focalPlanes;
      const path = Math.floor(f / (across * down * focalPlanes));
      return colourOf(level, c, r, path, plane);
    });
    add(`SLIDE/L${level}`, instance(n, { ...base, frameCount, organization: "TILED_FULL", fill }), sop);
  });
  if (thumbnail) {
    n += 1;
    const sop = `${seriesUid}.${n}`;
    const side = (total) => Math.max(8, Math.floor(total / (Math.max(...levels) * 4)));
    const w = side(columns);
    const h = side(rows);
    const fill = flat(1, w * h, () => colourOf(levels.length, 0, 0, 0, 0));
    add("SLIDE/THUMBNAIL", instance(n, { sop, imageType: ["DERIVED", "PRIMARY", "THUMBNAIL", "RESAMPLED"], cols: w, rowsOfLevel: h, tileCols: w, tileRows: h, frameCount: 1, organization: "TILED_FULL", fill }), sop);
  }
  for (const kind of extras) {
    n += 1;
    const sop = `${seriesUid}.${n}`;
    const w = kind === "LABEL" ? 32 : 48;
    const h = 32;
    const rgb = SLIDE_EXTRA_COLOUR[kind];
    const fill = flat(1, w * h, () => (monochrome ? rgb[0] : rgb));
    add(`SLIDE/${kind}`, instance(n, { sop, imageType: ["ORIGINAL", "PRIMARY", kind, "NONE"], cols: w, rowsOfLevel: h, tileCols: w, tileRows: h, frameCount: 1, organization: "TILED_FULL", fill }), sop);
  }
  return out;
}

/**
 * A CT stack of `count` images (32x32, as makeLocalFixtures' series 1) in the slide's study and patient (SLIDE_STUDY, series
 * SLIDE_STUDY.<series>, number `series`), so a slide and a CT open in one study, each in a pane.
 * -> [{ name: "CT/I<n>", bytes, sop, kind: "dicom" }]
 */
export function slideStudyCt(wasm, { count = 3, series = 9 } = {}) {
  const seriesUid = `${SLIDE_STUDY}.${series}`;
  const out = [];
  for (let i = 1; i <= count; i += 1) {
    const sop = `${seriesUid}.${i}`;
    const document = ct({ ...SLIDE_ALPHA, study: SLIDE_STUDY, series: seriesUid, sop, number: i, seriesNumber: series, date: "20261201", description: "SLIDE SYNTHETIC" });
    out.push({ name: `CT/I${i}`, bytes: wasm.datasetWrite(document, {}), sop, kind: "dicom" });
  }
  return out;
}

/**
 * `bytes` (a Part 10 file in Explicit VR Little Endian) without its preamble and File Meta: the dataset alone, as a
 * file with no File Meta (nometa_explicit_le.dcm-style), which indexFrames can't take (no frame index: the no-span path).
 */
export function stripMeta(bytes) {
  let at = 132;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  while (at < bytes.length && view.getUint16(at, true) === 0x0002) {
    const vr = String.fromCharCode(bytes[at + 4], bytes[at + 5]);
    const long = ["OB", "OW", "OF", "SQ", "UT", "UN", "UC", "UR", "OD", "OL", "OV", "SV", "UV"].includes(vr);
    at += long ? 12 + view.getUint32(at + 8, true) : 8 + view.getUint16(at + 6, true);
  }
  return bytes.slice(at);
}

/**
 * Asserts two byte arrays are equal without printing them: a failure names the lengths and the first differing offset
 * (a large texture in a deepEqual diff can exhaust memory).
 */
export function assertBytesEqual(actual, expected, message = "bytes differ") {
  const view = (bytes) => (ArrayBuffer.isView(bytes) ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) : new Uint8Array(bytes));
  const a = view(actual);
  const b = view(expected);
  const shared = Math.min(a.length, b.length);
  let at = 0;
  while (at < shared && a[at] === b[at]) at += 1;
  if (a.length === b.length && at === shared) return;
  throw new assert.AssertionError({
    message: `${message}: lengths ${a.length} / ${b.length}, first difference at byte ${at}${at < shared ? ` (${a[at]} vs ${b[at]})` : ""}`,
    stackStartFn: assertBytesEqual,
  });
}

export const STUDY_OVERLAY = "1.2.826.0.1.3680043.10.1512.30";
// The burned-in overlay square of overlayCtStack: rows and columns OVERLAY_SQUARE.from .. .to - 1 of each 64 x 64 image.
export const OVERLAY_SQUARE = Object.freeze({ from: 16, to: 48 });

/**
 * A 2-image 64 x 64 CT series (study STUDY_OVERLAY, series 1, patient SYN-A) whose pixels ramp across the columns, 8 HU
 * per column from -256 HU at column 0 (rescale -1024, window 40/400), each with one graphic overlay plane (group 6000)
 * covering OVERLAY_SQUARE: an image that a source without the capability `overlays` renders, with the plane in it.
 */
export function overlayCtStack(wasm, { count = 2 } = {}) {
  const series = `${STUDY_OVERLAY}.1`;
  const size = 64;
  const bits = new Uint8Array((size * size) / 8);
  for (let r = OVERLAY_SQUARE.from; r < OVERLAY_SQUARE.to; r += 1) {
    for (let c = OVERLAY_SQUARE.from; c < OVERLAY_SQUARE.to; c += 1) {
      const i = r * size + c;
      bits[i >> 3] |= 1 << (i & 7);
    }
  }
  const out = [];
  for (let i = 1; i <= count; i += 1) {
    const sop = `${series}.${i}`;
    const document = ct({
      ...ALPHA, study: STUDY_OVERLAY, series, sop, number: i, seriesNumber: 1, size, date: "20261205", description: "OVERLAY SYNTHETIC",
      pixels: () => {
        const px = new Int16Array(size * size);
        for (let k = 0; k < px.length; k += 1) px[k] = 1024 + ((k % size) - 32) * 8;
        return new Uint8Array(px.buffer);
      },
    });
    document.dataset.push(
      el(0x60000010, "US", size),
      el(0x60000011, "US", size),
      el(0x60000040, "CS", "G"),
      el(0x60000050, "SS", [1, 1]),
      el(0x60000100, "US", 1),
      el(0x60000102, "US", 0),
      el(0x60003000, "OW", bits),
    );
    document.dataset.sort((a, b) => a.tag - b.tag);
    out.push({ name: `OVL/I${i}`, bytes: wasm.datasetWrite(document, {}), sop, kind: "dicom" });
  }
  return out;
}

/** Where the planes of overlayVariations are set, as [from, to) in rows and in columns of the image; of the moving one on frame k. */
export const PLANES = Object.freeze({ wide: { rows: [8, 12], cols: [4, 60] }, tall: { rows: [20, 60], cols: [30, 34] }, moving: (k) => ({ rows: [16, 24], cols: [8 + 12 * k, 16 + 12 * k] }) });
/** The series of overlayVariations, by what they are, and the value of every pixel under the planes. */
export const OVERLAY_SERIES = Object.freeze({ separate: 1, embedded: 2, frames: 3, colour: 4, area: 5, compressed: 6 });

/**
 * The ways a file can hold overlay planes, one series each of study STUDY_OVERLAY, 64 x 64, patient SYN-A, every pixel black:
 *   separate    3 images, each with two planes of their own data: "Scale" (group 6000, `wide`) and an unnamed one (group 6002, `tall`)
 *               that is smaller than the image and begins at row 21, column 31
 *   embedded    2 images of 12 bits stored in 16, whose planes ("Outline", `wide`; "Text", `tall`) are bits 12 and 14 of Pixel Data
 *   frames      an image of 4 frames with a plane of 4 frames (`moving`), which ends a frame early
 *   colour      an RGB image with one plane (`wide`)
 *   area        an image whose only plane says which area of the detector was active (all of it)
 *   compressed  `embedded`'s first image as RLE
 */
export function overlayVariations(wasm) {
  const size = 64;
  const isIn = ({ rows, cols }, r, c) => r >= rows[0] && r < rows[1] && c >= cols[0] && c < cols[1];
  const bitsOf = (test, rows = size, cols = size, frames = 1) => {
    const bits = new Uint8Array(2 * Math.ceil((rows * cols * frames) / 16));
    for (let k = 0, i = 0; k < frames; k += 1) for (let r = 0; r < rows; r += 1) for (let c = 0; c < cols; c += 1, i += 1) if (test(r, c, k)) bits[i >> 3] |= 1 << (i & 7);
    return bits;
  };
  const plane = (group, { rows = size, cols = size, origin = [1, 1], type = "G", label = null, subtype = null, data = null, bit = null, frames = null }) => {
    const at = (element) => group * 0x10000 + element;
    return [
      el(at(0x0010), "US", rows), el(at(0x0011), "US", cols), ...(frames ? [el(at(0x0015), "IS", String(frames))] : []), el(at(0x0040), "CS", type), ...(subtype ? [el(at(0x0045), "LO", subtype)] : []),
      el(at(0x0050), "SS", origin), ...(frames ? [el(at(0x0051), "US", 1)] : []), el(at(0x0100), "US", data ? 1 : 16), el(at(0x0102), "US", data ? 0 : bit), ...(label ? [el(at(0x1500), "LO", label)] : []),
      ...(data ? [el(at(0x3000), "OW", data)] : []),
    ];
  };
  const { wide, tall, moving } = PLANES;
  const image = (kind, number, own, planes) => {
    const seriesNumber = OVERLAY_SERIES[kind];
    const series = `${STUDY_OVERLAY}.${seriesNumber}`;
    const document = ct({ ...ALPHA, study: STUDY_OVERLAY, series, sop: `${series}.${number}`, number, seriesNumber, size, date: "20261205", description: "OVERLAY SYNTHETIC", pixels: () => new Uint8Array(size * size * 2) });
    for (const element of document.dataset) if (own[element.tag] !== undefined) element.value = own[element.tag];
    const had = new Set(document.dataset.map(({ tag }) => tag));
    for (const [tag, value] of Object.entries(own)) if (!had.has(Number(tag))) document.dataset.push(el(Number(tag), Number(tag) === 0x00280008 ? "IS" : "US", value));
    document.dataset.push(...planes);
    document.dataset.sort((a, b) => a.tag - b.tag);
    return { name: `OVL-${kind}-${number}.dcm`, kind, bytes: wasm.datasetWrite(document, {}), sop: `${series}.${number}`, series };
  };
  const grey = { 0x00281052: "0", 0x00281050: "100", 0x00281051: "100" };
  const scale = plane(0x6000, { label: "Scale", data: bitsOf((r, c) => isIn(wide, r, c)) });
  const separate = [1, 2, 3].map((n) => image("separate", n, grey, [
    ...scale, ...plane(0x6002, { rows: 40, cols: 4, origin: [tall.rows[0] + 1, tall.cols[0] + 1], data: bitsOf(() => true, 40, 4) }),
  ]));
  const inside = new Uint16Array(size * size);
  for (let i = 0; i < inside.length; i += 1) inside[i] = (isIn(wide, Math.floor(i / size), i % size) ? 1 << 12 : 0) | (isIn(tall, Math.floor(i / size), i % size) ? 1 << 14 : 0);
  const embedded = [1, 2].map((n) => image("embedded", n, { ...grey, 0x00280101: 12, 0x00280102: 11, 0x00280103: 0, 0x7fe00010: new Uint8Array(inside.buffer) }, [
    ...plane(0x6000, { label: "Outline", bit: 12 }), ...plane(0x6002, { label: "Text", bit: 14 }),
  ]));
  const frames = image("frames", 1, { ...grey, 0x00280008: "4", 0x7fe00010: new Uint8Array(size * size * 2 * 4) }, plane(0x6000, { label: "Moving", frames: 3, data: bitsOf((r, c, k) => isIn(moving(k), r, c), size, size, 3) }));
  const colour = image("colour", 1, { 0x00280002: 3, 0x00280004: "RGB", 0x00280006: 0, 0x00280100: 8, 0x00280101: 8, 0x00280102: 7, 0x00280103: 0, 0x7fe00010: new Uint8Array(size * size * 3) }, scale);
  const area = image("area", 1, grey, plane(0x6000, { subtype: "ACTIVE IMAGE AREA", data: bitsOf(() => true) }));
  const [{ sop, series }] = embedded;
  const compressed = { name: "OVL-compressed-1.dcm", kind: "compressed", bytes: wasm.transcode(embedded[0].bytes, "1.2.840.10008.1.2.5"), sop, series };
  return { separate, embedded, frames: [frames], colour: [colour], area: [area], compressed: [compressed] };
}

/**
 * A grey 16-bit multi-frame without a window (patient SYN-A, study STUDY_MIXED): `frames` frames of 32x32, black, with a
 * 15x15 square of 500 in the middle and one pixel of 1000 + 200 * frame in the corner. So the square's brightness says
 * which frames the automatic window was made from. -> {path, bytes, sop}
 */
// `blank`: the frames that hold one value; `tags`: elements added to the file's.
export function untaggedLoop(wasm, { frames = 12, blank = [], photometric = "MONOCHROME2", tags = [] } = {}) {
  const size = 32;
  const px = new Uint16Array(frames * size * size);
  for (let k = 0; k < frames; k += 1) {
    if (blank.includes(k)) {
      px.fill(700, k * size * size, (k + 1) * size * size);
      continue;
    }
    px[k * size * size] = 1000 + 200 * k;
    for (let r = 9; r < 24; r += 1) px.fill(500, (k * size + r) * size + 9, (k * size + r) * size + 24);
  }
  const series = `${STUDY_MIXED}.2`;
  const sop = `${series}.1`;
  const document = doc([
    ...common({ ...ALPHA, study: STUDY_MIXED, series, sop, sopClass: "1.2.840.10008.5.1.4.1.1.4", modality: "MR", number: 1, seriesNumber: 1, date: "20261102", description: "MR SYNTHETIC" }),
    el(0x00280002, "US", 1),
    el(0x00280004, "CS", photometric),
    el(0x00280008, "IS", String(frames)),
    el(0x00280010, "US", size),
    el(0x00280011, "US", size),
    el(0x00280100, "US", 16),
    el(0x00280101, "US", 12),
    el(0x00280102, "US", 11),
    el(0x00280103, "US", 0),
    ...tags,
    el(0x7fe00010, "OW", new Uint8Array(px.buffer)),
  ]);
  return { path: "LOOP/I1", bytes: wasm.datasetWrite(document, {}), sop };
}

/** `file`, an H.264 or HEVC DICOM file with a bare stream, with another stream of `frames` square frames. */
export function h264File(file, stream, size, frames) {
  const bytes = Buffer.from(file);
  const at = bytes.lastIndexOf(Buffer.from([0xe0, 0x7f, 0x10, 0x00, 0x4f, 0x42, 0, 0, 0xff, 0xff, 0xff, 0xff]));
  if (at < 0) throw new Error("no encapsulated pixel data");
  const header = Buffer.from(bytes.subarray(0, at + 12));
  const set = (element, vr, value) => {
    const tag = header.indexOf(Buffer.concat([Buffer.from([0x28, 0, element, 0]), Buffer.from(vr)]));
    if (tag < 0) throw new Error(`no (0028,00${element.toString(16)})`);
    const length = header.readUInt16LE(tag + 6);
    if (vr === "US") header.writeUInt16LE(value, tag + 8);
    else header.write(String(value).padEnd(length), tag + 8, length, "latin1");
  };
  set(0x08, "IS", frames);
  set(0x10, "US", size);
  set(0x11, "US", size);
  const item = (data) => {
    const head = Buffer.from([0xfe, 0xff, 0x00, 0xe0, 0, 0, 0, 0]);
    head.writeUInt32LE(data.length, 4);
    return Buffer.concat([head, data]);
  };
  const even = stream.length % 2 ? Buffer.concat([stream, Buffer.alloc(1)]) : Buffer.from(stream);
  return new Uint8Array(Buffer.concat([header, item(Buffer.alloc(0)), item(even), Buffer.from([0xfe, 0xff, 0xdd, 0xe0, 0, 0, 0, 0])]));
}

/**
 * Four H.264 frames of 16x16 and one colour each: 10 and 20; a keyframe of 30, whose recovery point promises that nothing
 * behind it depends on those two; and a copy of the 20 all the same. As in src/dicom_io/video_segments_tests.rs.
 */
export function brokenPromise() {
  const coded = (header, luma) => Buffer.concat([Buffer.from([0, 0, 0, 1, ...header]), Buffer.alloc(384, luma), Buffer.from([0x80])]);
  return Buffer.concat([
    Buffer.from([0, 0, 0, 1, 0x67, 0x4d, 0x00, 0x28, 0xec, 0xaf, 0x20]),
    Buffer.from([0, 0, 0, 1, 0x68, 0xce, 0x38, 0x80]),
    coded([0x45, 0x88, 0x84, 0x02, 0x1a], 10),
    coded([0x41, 0x88, 0x88, 0x48, 0x68], 20),
    Buffer.from([0, 0, 0, 1, 0x06, 0x06, 0x01, 0xc4, 0x80]),
    coded([0x41, 0x88, 0x91, 0x08, 0x68], 30),
    Buffer.from([0, 0, 0, 1, 0x01, 0x9e, 0x66, 0x74, 0x6f, 0xe0]),
  ]);
}

export const STUDY_GRID = "1.2.826.0.1.3680043.10.1512.33";
export const GRID = Object.freeze({ columns: 16, rows: 12, slices: 10 });
export const gridValue = (column, row, slice) => slice * 192 + row * 16 + column;

/**
 * A stack of GRID.slices images, GRID.columns x GRID.rows, for tests of which voxel is where. `value(column, row, slice)`
 * is the voxel's value (by default each voxel has its own), `rowMm` and `colMm` are the pixel's height and width, `stepMm`
 * is the slices' distance; `rowDir`, `colDir` and `origin` (the centre of the first voxel) are the patient's. The series of
 * one study share a frame of reference, unless `frame` says another. `slope(slice)`: each slice's own rescale slope. `tiltMm`: how far
 * each slice is moved along its columns against the one before, as a tilted gantry does.
 */
export function gridStack(wasm, { series = 1, modality = "CT", rowMm = 3, colMm = 3, stepMm = 3, rowDir = [1, 0, 0], colDir = [0, 1, 0], origin = [0, 0, 0], value = gridValue, slope = null, frame = 9, tiltMm = 0 } = {}) {
  const normal = [0, 1, 2].map((i) => rowDir[(i + 1) % 3] * colDir[(i + 2) % 3] - rowDir[(i + 2) % 3] * colDir[(i + 1) % 3]);
  return Array.from({ length: GRID.slices }, (_, k) => {
    const px = Int16Array.from({ length: GRID.rows * GRID.columns }, (_v, i) => value(i % GRID.columns, Math.floor(i / GRID.columns), k) / (slope ? slope(k) : 1) + (slope ? 0 : 1024));
    const sop = `${STUDY_GRID}.${series}.${k + 1}`;
    const document = ct({
      ...ALPHA, study: STUDY_GRID, series: `${STUDY_GRID}.${series}`, sop, number: k + 1, seriesNumber: series, modality,
      size: GRID.rows, date: "20261206", description: "GRID SYNTHETIC", pixels: () => new Uint8Array(px.buffer),
    });
    const own = {
      0x00200032: origin.map((o, i) => (o + normal[i] * k * stepMm + colDir[i] * k * tiltMm).toFixed(6)),
      0x00200037: [...rowDir, ...colDir].map((v) => v.toFixed(8)),
      0x00280011: GRID.columns,
      0x00280030: [String(rowMm), String(colMm)],
      ...(slope ? { 0x00281052: "0", 0x00281053: String(slope(k)) } : {}),
    };
    for (const element of document.dataset) if (own[element.tag] !== undefined) element.value = own[element.tag];
    document.dataset.push(el(0x00200052, "UI", `${STUDY_GRID}.${frame}`));
    document.dataset.sort((a, b) => a.tag - b.tag);
    return { name: `GRID-S${series}I${String(k + 1).padStart(2, "0")}.dcm`, bytes: wasm.datasetWrite(document, {}), sop };
  });
}

/**
 * An encapsulated Part 10 file (explicit VR little endian, a Basic Offset Table item first, as wasm.transcode writes it)
 * rewritten with other offset tables, its fragments unchanged:
 *   table  "bot": a Basic Offset Table of every frame (what transcode wrote); "none": an empty one, no Extended Offset Table
 *          (a reader has to walk the fragments); "eot": an empty one beside an Extended Offset Table and its lengths
 *          (7FE0,0001 / 7FE0,0002, OV) just before Pixel Data
 * -> the new file's bytes.
 */
export function withOffsetTables(wasm, bytes, { table }) {
  const index = wasm.indexFrames({ size: bytes.length, read: (o, l) => bytes.subarray(o, o + l) }, {});
  assert.ok(index.pixel && index.pixel.encapsulated && index.spans, "withOffsetTables needs an encapsulated file it can index");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const botLength = view.getUint32(index.valueOffset + 4, true);
  const firstItem = index.valueOffset + 8 + botLength;
  const fragments = bytes.subarray(firstItem);
  const starts = [];
  for (let k = 0; 2 * k < index.spans.length; k += 1) starts.push(index.spans[2 * k] - firstItem);
  const item = (values) => {
    const out = new Uint8Array(8 + values.length * 4);
    const v = new DataView(out.buffer);
    v.setUint32(0, 0xe000fffe, true);
    v.setUint32(4, values.length * 4, true);
    values.forEach((n, i) => v.setUint32(8 + 4 * i, n, true));
    return out;
  };
  const ov = (element, values) => {
    const value = new Uint8Array(values.length * 8);
    const v = new DataView(value.buffer);
    values.forEach((n, i) => v.setBigUint64(8 * i, BigInt(n), true));
    return explicitLong(0x7fe0, element, "OV", value);
  };
  const lengths = starts.map((at, k) => index.spans[2 * k + 1] - 8);
  const tables = table === "eot" ? concat([ov(1, starts), ov(2, lengths)]) : new Uint8Array(0);
  const header = bytes.subarray(0, index.pixelDataOffset);
  const pixel = bytes.subarray(index.pixelDataOffset, index.valueOffset);
  return concat([header, tables, pixel, item(table === "bot" ? starts : []), fragments]);
}

const explicitLong = (group, element, vr, value) => {
  const head = new Uint8Array(12);
  const view = new DataView(head.buffer);
  view.setUint16(0, group, true);
  view.setUint16(2, element, true);
  head[4] = vr.charCodeAt(0);
  head[5] = vr.charCodeAt(1);
  view.setUint32(8, value.length, true);
  return concat([head, value]);
};

/**
 * Two patients, each with a PET/CT and, some days later, a study of two slides (H&E and an immunostain), as different scanners
 * write them: the first PET is in g/ml, the second in Bq/ml with its dose; the series come in another order, with other
 * numbers, and the second PET/CT has one CT more. `which`: "C" or "D".
 * -> { petCt, slides: the studies' UIDs, files: [{ path, bytes }] }
 */
export const PAIR = Object.freeze({
  C: { petCt: "1.2.826.0.1.3680043.10.1512.41", slides: "1.2.826.0.1.3680043.10.1512.42" },
  D: { petCt: "1.2.826.0.1.3680043.10.1512.43", slides: "1.2.826.0.1.3680043.10.1512.44" },
});
export function petCtWithSlides(wasm, which) {
  const isFirst = which === "C";
  const patient = isFirst ? { patientId: "SYN-C", patientName: "SYNTHETIC^CHARLIE" } : { patientId: "SYN-D", patientName: "SYNTHETIC^DELTA" };
  const { petCt, slides } = PAIR[which];
  const files = [];
  const stack = ({ number, modality, name, value, size, spacing, header = [] }) => {
    const slices = 12;
    const series = `${petCt}.${number}`;
    for (let k = 1; k <= slices; k += 1) {
      const px = Int16Array.from({ length: size * size }, (_, i) => value(((i % size) - size / 2) * spacing, (Math.floor(i / size) - size / 2) * spacing, k - slices / 2));
      const sop = `${series}.${k}`;
      const document = ct({ ...patient, study: petCt, series, sop, number: k, seriesNumber: number, modality, size, date: isFirst ? "20260901" : "20261010", description: "PET CT WHOLE BODY", pixels: () => new Uint8Array(px.buffer) });
      const own = {
        0x0008103e: name,
        0x00200032: [String((-size / 2) * spacing), String((-size / 2) * spacing), String(k * 5)],
        0x00280030: [String(spacing), String(spacing)],
        ...(modality === "PT" ? { 0x00080016: "1.2.840.10008.5.1.4.1.1.128", 0x00281050: "2500", 0x00281051: "5000", 0x00281052: "0", 0x00281053: isFirst ? "0.001" : "2" } : {}),
      };
      for (const element of document.dataset) if (own[element.tag] !== undefined) element.value = own[element.tag];
      document.dataset.push(el(0x00200052, "UI", `${petCt}.99`), ...header);
      document.dataset.sort((a, b) => a.tag - b.tag);
      files.push({ path: `PAIR/${which}/S${number}/I${String(k).padStart(2, "0")}`, bytes: wasm.datasetWrite(document, {}) });
    }
  };
  const body = (x, y) => (Math.hypot(x, y) < 60 ? 1064 : 24);
  // The hot spot has an SUV of 10 in both: 10 g/ml, or 50000 Bq/ml at 70 kg and 350 MBq.
  const uptake = (x, y, z) => (Math.hypot(x - 20, y - 10, z * 5) < 15 ? (isFirst ? 10000 : 25000) : Math.hypot(x, y) < 60 ? (isFirst ? 1000 : 2500) : 0);
  const dose = [el(0x00541001, "CS", "BQML"), el(0x00541102, "CS", "ADMIN"), el(0x00101030, "DS", "70"), el(0x00540016, "SQ", [[el(0x00181074, "DS", "350000000")]])];
  const units = isFirst ? [el(0x00541001, "CS", "GML"), el(0x00541006, "CS", "BW")] : dose;
  const ctStack = (number, name) => stack({ number, modality: "CT", name, value: body, size: 64, spacing: 2.5 });
  const pet = (number, name) => stack({ number, modality: "PT", name, value: uptake, size: 32, spacing: 5, header: units });
  if (isFirst) {
    ctStack(2, "CT LOW DOSE");
    pet(3, "PET CORRECTED");
    pet(4, "PET UNCORRECTED");
  } else {
    pet(101, "PET WB UNCORRECTED");
    pet(102, "PET WB CORRECTED");
    ctStack(203, "CT LOW DOSE WB");
  }
  const slideDate = isFirst ? "20260910" : "20261020";
  const slide = (series, stain, columns) => syntheticSlide(wasm, { columns, rows: 768, tile: 256, levels: [1, 4], series, study: slides, patient, date: slideDate, specimen: { id: `S-${series}`, stains: [stain] } })
    .forEach((f) => files.push({ path: `PAIR/${which}/SM${series}/${f.name}`, bytes: f.bytes }));
  slide(1, "Hematoxylin", 1024);
  slide(2, "Ki67", 1280);
  return { petCt, slides, files };
}

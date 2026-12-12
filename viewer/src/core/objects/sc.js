// Secondary Capture: the rendered viewport saved as a single-frame RGB image any viewer shows.
//
//   buildSecondaryCapture({facts, metadata, rgb, width, height, source?, caption?, by, user, now?})
//     -> {kind: "sc", dataset, bulk: rgb, sopInstanceUid, seriesInstanceUid}
//
// rgb      width * height * 3 bytes, interleaved (PlanarConfiguration 0), the screen pixels as shown (window, zoom, pan,
//          rotation and presentation graphics applied). Width and height are 1..65535 (US).
// source   {series?, sop, sopClass?, frame?} the image shown: SourceImageSequence. Resolved against `metadata`: the study
//          is the authority for the SOP class, and a frame is kept only for a multi-frame image that has it (otherwise the image is
//          referenced whole). An image that is not in the study is not referenced.
// caption  free text for Image Comments (LT; written with the ST rules: at most 1024 characters, controls dropped).
// Lossy Image Compression is "01" when the shown image is lossy (its own (0028,2110) is "01", or its transfer syntax is a lossy
// one), with its ratio and method copied when present (PS3.3 C.7.6.1.1.5); else "00".
// Patient and Study attributes come from `facts` (the source study). The pixels are screen pixels: no Pixel Spacing or other
// calibration of the source is copied. Marker {set: "sc", supersedes: []}: a Secondary Capture is never replaced.
import {
  SOP_CLASS, SERIES, EQUIPMENT_DEFAULT, el, empty, seq, cs, baseDataset, privateMarker, sopRefItem, daOf, tmOf, lo, st, seriesUidFor,
  nextInstanceNumber, randomUid,
} from "./common.js";
import { resolveKosReferences } from "./kos.js";

// Transfer syntaxes that discard pixel data: JPEG Baseline/Extended, JPEG-LS near-lossless, lossy JPEG 2000 and HTJ2K, video.
const LOSSY_SYNTAX = new Set([
  "1.2.840.10008.1.2.4.50", "1.2.840.10008.1.2.4.51", "1.2.840.10008.1.2.4.81", "1.2.840.10008.1.2.4.91", "1.2.840.10008.1.2.4.93",
  "1.2.840.10008.1.2.4.100", "1.2.840.10008.1.2.4.101", "1.2.840.10008.1.2.4.102", "1.2.840.10008.1.2.4.103", "1.2.840.10008.1.2.4.104",
  "1.2.840.10008.1.2.4.105", "1.2.840.10008.1.2.4.106", "1.2.840.10008.1.2.4.107", "1.2.840.10008.1.2.4.108", "1.2.840.10008.1.2.4.203",
]);
const list = (v) => (Array.isArray(v) ? v : v === undefined || v === null ? [] : [v]);
const text = (v) => String(list(v)[0] === undefined || list(v)[0] === null ? "" : list(v)[0]).trim();

// The lossy-compression facts of the shown image: {lossy, ratio: string[], method: string[]}.
function lossyOf(metadata, sop) {
  for (const series of (metadata && metadata.series) || []) {
    for (const inst of (series && series.instances) || []) {
      if (!inst || inst.SOPInstanceUID !== sop) continue;
      const get = (k) => (inst[k] !== undefined ? inst[k] : series[k]);
      const lossy = text(get("LossyImageCompression")) === "01" || LOSSY_SYNTAX.has(text(get("TransferSyntaxUID")));
      const num = (v) => (typeof v === "object" && v !== null ? "" : String(v).trim());
      const ratio = list(get("LossyImageCompressionRatio")).map(num).filter((v) => v !== "" && Number.isFinite(Number(v)));
      const method = list(get("LossyImageCompressionMethod")).map((v) => cs(v)).filter(Boolean);
      return { lossy, ratio: lossy ? ratio : [], method: lossy ? method : [] };
    }
  }
  return { lossy: false, ratio: [], method: [] };
}

const DESCRIPTION = "Viewer image saved as displayed (window, zoom, pan, rotation and presentation graphics applied)";
const validSize = (n) => Number.isInteger(n) && n >= 1 && n <= 65535;

// The image shown, resolved against the study; a frame the image does not have falls back to the whole image.
function shownImage(metadata, studyUid, source) {
  if (!source || !source.sop) return null;
  const at = (frame) => resolveKosReferences(metadata, [{ sop: source.sop, frame }], { studyUid }).groups[0] || null;
  return at(source.frame) || (source.frame !== undefined ? at(undefined) : null);
}

/**
 * @param {object} args see the header
 * @returns {{kind: "sc", dataset: object, bulk: Uint8Array, sopInstanceUid: string, seriesInstanceUid: string}}
 */
export function buildSecondaryCapture({ facts, metadata, rgb, width, height, source, caption, by, user, now }) {
  if (!facts || !facts.studyUid) throw new Error("source has no StudyInstanceUID");
  if (!validSize(width) || !validSize(height)) throw new Error(`image size ${width}x${height} is not 1..65535`);
  if (!(rgb instanceof Uint8Array) || rgb.length !== width * height * 3) throw new Error(`rgb must hold ${width * height * 3} bytes`);
  const when = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();

  const seriesInstanceUid = seriesUidFor(metadata, "sc") || randomUid();
  const sopInstanceUid = randomUid();
  const ds = baseDataset({
    facts, sopClass: SOP_CLASS.SECONDARY_CAPTURE, sopInstanceUid, seriesInstanceUid, series: SERIES.sc,
    instanceNumber: nextInstanceNumber(metadata, seriesInstanceUid), now: when,
  });

  // SC Equipment
  ds["00080064"] = el("CS", "WSD"); // ConversionType: workstation
  ds["00181016"] = el("LO", lo(EQUIPMENT_DEFAULT.manufacturer)); // SecondaryCaptureDeviceManufacturer
  ds["00181018"] = el("LO", lo(EQUIPMENT_DEFAULT.model)); // SecondaryCaptureDeviceManufacturerModelName
  // General Image
  ds["00080008"] = el("CS", "DERIVED", "SECONDARY"); // ImageType
  ds["00080023"] = el("DA", daOf(when)); // ContentDate
  ds["00080033"] = el("TM", tmOf(when));
  ds["00200020"] = empty("CS"); // PatientOrientation (type 2C: this IOD has no Image Plane module)
  ds["00082111"] = el("ST", st(DESCRIPTION)); // DerivationDescription
  const shown = shownImage(metadata, facts.studyUid, source);
  if (shown) ds["00082112"] = seq(sopRefItem({ sopClass: shown.sopClass, sop: shown.sop, frames: shown.frames })); // SourceImageSequence
  const note = st(caption).trim();
  if (note) ds["00204000"] = el("LT", note); // ImageComments
  ds["00280301"] = el("CS", "YES"); // BurnedInAnnotation: the source may carry burned-in text, and graphics are composited in
  const lossy = shown ? lossyOf(metadata, shown.sop) : { lossy: false, ratio: [], method: [] };
  ds["00282110"] = el("CS", lossy.lossy ? "01" : "00"); // LossyImageCompression
  if (lossy.ratio.length) ds["00282112"] = el("DS", ...lossy.ratio); // LossyImageCompressionRatio
  if (lossy.method.length) ds["00282114"] = el("CS", ...lossy.method); // LossyImageCompressionMethod
  // SC Image
  ds["00181012"] = el("DA", daOf(when)); // DateOfSecondaryCapture
  ds["00181014"] = el("TM", tmOf(when));
  // Image Pixel
  ds["00280002"] = el("US", 3);
  ds["00280004"] = el("CS", "RGB");
  ds["00280006"] = el("US", 0);
  ds["00280010"] = el("US", height);
  ds["00280011"] = el("US", width);
  ds["00280100"] = el("US", 8);
  ds["00280101"] = el("US", 8);
  ds["00280102"] = el("US", 7);
  ds["00280103"] = el("US", 0);
  ds["7FE00010"] = { vr: "OB", BulkDataURI: "?offset=0&length=0" }; // encodeObject points it at `bulk`

  privateMarker(ds, { user: String(user || by || ""), set: "sc", supersedes: [], savedAt: when.toISOString() });
  return { kind: "sc", dataset: ds, bulk: rgb, sopInstanceUid, seriesInstanceUid };
}

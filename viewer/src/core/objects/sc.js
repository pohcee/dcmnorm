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
// caption  free text for Image Comments (ST rules: at most 1024 characters, controls dropped).
// Patient and Study attributes come from `facts` (the source study). The pixels are screen pixels: no Pixel Spacing or other
// calibration of the source is copied. Marker {set: "sc", supersedes: []}: a Secondary Capture is never replaced.
import {
  SOP_CLASS, SERIES, EQUIPMENT_DEFAULT, el, empty, seq, baseDataset, privateMarker, sopRefItem, daOf, tmOf, lo, st, seriesUidFor,
  nextInstanceNumber, randomUid,
} from "./common.js";
import { resolveKosReferences } from "./kos.js";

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
  ds["00280301"] = el("CS", "YES"); // BurnedInAnnotation: presentation graphics are in the pixels
  ds["00282110"] = el("CS", "00"); // LossyImageCompression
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

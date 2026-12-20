// The import engine's DICOM work: dcmnorm-wasm's typed dataset API
// over synchronous random-access sources, the header edit the server decided (`edits`), the splice that keeps Pixel Data
// untouched, and each instance's header line `dicom` (lineDicom).
//
// Nothing here touches the DOM, OPFS or FileReaderSync: a source is `{size, read(offset, length)}` (worker.js makes them over
// Blobs with FileReaderSync; the Node tests over Buffers), so the same code runs in the worker and under `node --test`.
//
// PHI: values are only ever returned to the caller. Errors carry codes and dcmnorm's message, never a value.

import * as wasm from "../../../app/vendor/dcmnorm-wasm/dcmnorm_wasm.js";
import { loadWasmModule } from "../decode/wasm-module.js";
import { cleanDicom } from "./clean-dicom.js";

export const IMPLICIT_LE = "1.2.840.10008.1.2";
export const DEFLATED = "1.2.840.10008.1.2.1.99";
const PIXEL_DATA = 0x7fe00010;
// A file that can't be spliced (deflated, no File Meta, no Pixel Data) is read and written whole: up to this size.
export const WHOLE_FILE_MAX_BYTES = 256 * 1024 * 1024;

// The VR of each attribute that `edits.set` can hold.
export const EDIT_VR = Object.freeze({
  "00080020": "DA",
  "00080030": "TM",
  "00080050": "SH",
  "00080080": "LO",
  "00080090": "PN",
  "00081030": "LO",
  "00100010": "PN",
  "00100020": "LO",
  "00100030": "DA",
  "00100021": "LO",
  "00100040": "CS",
});

// Transfer syntaxes that are lossy by their process (PS3.5 Table A-1): the scan warning, and the Secondary Capture's
// LossyImageCompression "01" (objects/sc.js) when the shown image has one of them. A syntax that may be lossless or lossy
// (JPEG 2000 .91/.93, JPEG XL .112, HTJ2K .203) is lossy only by the header's (0028,2110) "01", which both also read.
// Equal to src/viewer/lib/utils.js LOSSY_TRANSFER_SYNTAX_UIDS (test/lossy-syntax.test.js).
export const LOSSY_TS = new Set([
  "1.2.840.10008.1.2.4.50",
  "1.2.840.10008.1.2.4.51",
  "1.2.840.10008.1.2.4.52",
  "1.2.840.10008.1.2.4.53",
  "1.2.840.10008.1.2.4.54",
  "1.2.840.10008.1.2.4.55",
  "1.2.840.10008.1.2.4.56",
  "1.2.840.10008.1.2.4.59",
  "1.2.840.10008.1.2.4.60",
  "1.2.840.10008.1.2.4.61",
  "1.2.840.10008.1.2.4.62",
  "1.2.840.10008.1.2.4.63",
  "1.2.840.10008.1.2.4.64",
  "1.2.840.10008.1.2.4.81",
  "1.2.840.10008.1.2.4.100",
  "1.2.840.10008.1.2.4.101",
  "1.2.840.10008.1.2.4.102",
  "1.2.840.10008.1.2.4.103",
  "1.2.840.10008.1.2.4.104",
  "1.2.840.10008.1.2.4.105",
  "1.2.840.10008.1.2.4.106",
  "1.2.840.10008.1.2.4.107",
  "1.2.840.10008.1.2.4.108",
  "1.2.840.10008.1.2.4.111",
  "1.2.840.10008.1.2.4.100.1",
  "1.2.840.10008.1.2.4.101.1",
  "1.2.840.10008.1.2.4.102.1",
  "1.2.840.10008.1.2.4.103.1",
  "1.2.840.10008.1.2.4.104.1",
  "1.2.840.10008.1.2.4.105.1",
  "1.2.840.10008.1.2.4.106.1",
]);

export class EngineError extends Error {
  constructor(code, message) {
    super(message || code);
    this.code = code;
  }
}

let ready = null;
/**
 * Loads the wasm module once; one that can't be loaded (DV_LOAD_FAILED) is loaded again by the next call. `module`
 * (tests): bytes or a WebAssembly.Module for initSync.
 */
export function initDicom(module) {
  if (!ready) {
    ready = module ? Promise.resolve(wasm.initSync({ module })) : loadWasmModule();
    ready.catch(() => (ready = null));
  }
  return ready;
}

export { wasm };

// ---- sources -----------------------------------------------------------------------------------------------------

const EMPTY = new Uint8Array(0);

/**
 * A cached random-access source over anything with a synchronous `readAt(offset, length) -> Uint8Array`. Small reads come out
 * of one block (a header is read in a few hundred small calls), big ones go straight through.
 */
export function cachedSource(size, readAt, blockBytes = 256 * 1024) {
  let start = -1;
  let block = null;
  return {
    size,
    read(offset, length) {
      if (offset >= size || length <= 0) return EMPTY;
      const n = Math.min(length, size - offset);
      if (block && offset >= start && offset + n <= start + block.length) return block.subarray(offset - start, offset - start + n);
      if (n > blockBytes) return readAt(offset, n);
      block = readAt(offset, Math.min(blockBytes, size - offset));
      start = offset;
      return block.subarray(0, n);
    },
  };
}

/** A source over bytes in memory. */
export function bytesSource(bytes) {
  return { size: bytes.length, read: (offset, length) => bytes.subarray(offset, Math.min(bytes.length, offset + length)) };
}

/** `header` followed by `source` from `from`: the spliced instance, readable without composing a Blob. */
export function splicedSource(header, source, from) {
  const size = header.length + (source.size - from);
  return {
    size,
    read(offset, length) {
      if (offset >= size || length <= 0) return EMPTY;
      const end = Math.min(size, offset + length);
      if (end <= header.length) return header.subarray(offset, end);
      if (offset >= header.length) return toBytes(source.read(offset - header.length + from, end - offset));
      const out = new Uint8Array(end - offset);
      out.set(header.subarray(offset), 0);
      out.set(toBytes(source.read(from, end - header.length)), header.length - offset);
      return out;
    },
  };
}

function toBytes(value) {
  return value instanceof Uint8Array ? value : new Uint8Array(value);
}

// ---- reading -----------------------------------------------------------------------------------------------------

/** The first 132 bytes say: "part10" (DICM at 128), "raw" (a plausible dataset start, no preamble), or null. */
export function sniff(head) {
  if (!head || head.length < 4) return null;
  if (head.length >= 132 && head[128] === 0x44 && head[129] === 0x49 && head[130] === 0x43 && head[131] === 0x4d) return "part10";
  // No preamble: a file meta group (0002) or an identifying group (0008) first, element number small, little endian.
  const group = head[0] | (head[1] << 8);
  const element = head[2] | (head[3] << 8);
  if ((group === 0x0002 || group === 0x0008) && element < 0x0200) return "raw";
  return null;
}

/** The header up to Pixel Data. `w`: another loaded dcmnorm-wasm (the local viewer's worker); default this module's. */
export function readHeader(source, w = wasm) {
  return w.datasetRead(source, { untilPixelData: true, loadBulkData: false });
}

const tagHex = (tag) => (tag >>> 0).toString(16).toUpperCase().padStart(8, "0");

/** The element `tag` (a number) of a document's dataset (or an item), or undefined. */
export function element(elements, tag) {
  if (!Array.isArray(elements)) return undefined;
  for (const e of elements) if (e.tag === tag) return e;
  return undefined;
}

/** An element's first value as a trimmed string ("" when empty). PN components as written (A^B). */
export function str(elements, tag) {
  const e = element(elements, tag);
  if (!e || e.value === null || e.value === undefined) return "";
  let v = Array.isArray(e.value) ? e.value[0] : e.value;
  if (v === undefined || v === null) return "";
  if (typeof v === "object" && v.Alphabetic !== undefined) v = v.Alphabetic;
  return String(v).replace(/\0+$/, "").trim();
}

/** All values of a multi-valued string element. */
export function strs(elements, tag) {
  const e = element(elements, tag);
  if (!e || e.value === null || e.value === undefined) return [];
  return (Array.isArray(e.value) ? e.value : [e.value]).map((v) => String(v).replace(/\0+$/, "").trim());
}

/**
 * An element's whole value as one string, several values joined by a backslash (a PN as dcmnorm reads it: its groups joined by
 * "="). The values a study is declared with use it, so a multi-valued Patient ID or name compares whole.
 */
export function flat(elements, tag) {
  const e = element(elements, tag);
  if (!e || e.value === null || e.value === undefined) return "";
  const values = Array.isArray(e.value) ? e.value : [e.value];
  const one = (v) => {
    if (v === null || v === undefined) return "";
    if (typeof v === "object") return [v.Alphabetic, v.Ideographic, v.Phonetic].map((g) => (g == null ? "" : String(g))).join("=").replace(/=+$/, "");
    return String(v);
  };
  return values.map((v) => one(v).replace(/\0+$/, "").trim()).join("\\").trim();
}

/** What the scan needs from one header. */
export function headerFacts(doc) {
  const d = doc.dataset;
  const ts = (doc.transferSyntaxUid || "").trim() || IMPLICIT_LE;
  const frames = Number.parseInt(str(d, 0x00280008), 10);
  return {
    study: str(d, 0x0020000d),
    series: str(d, 0x0020000e),
    sop: str(d, 0x00080018),
    sopClass: str(d, 0x00080016),
    modality: str(d, 0x00080060),
    patientId: flat(d, 0x00100020),
    patientName: flat(d, 0x00100010),
    birthDate: flat(d, 0x00100030),
    sex: flat(d, 0x00100040),
    issuer: flat(d, 0x00100021),
    accession: flat(d, 0x00080050),
    institution: flat(d, 0x00080080),
    studyDate: str(d, 0x00080020),
    studyTime: str(d, 0x00080030),
    studyDescription: str(d, 0x00081030),
    seriesNumber: str(d, 0x00200011),
    seriesDescription: str(d, 0x0008103e),
    instanceNumber: str(d, 0x00200013),
    ts,
    frames: Number.isSafeInteger(frames) && frames > 0 ? frames : 1,
    lossy: LOSSY_TS.has(ts) || str(d, 0x00282110) === "01",
    spliceable: doc.pixelDataElementOffset !== null && doc.pixelDataElementOffset !== undefined,
  };
}

// One value of dcmnorm's flat readJson metadata as flat() reads it from a document: several values joined by a backslash
// (readJson's own string form), a PN's groups by "=".
function flatJson(value) {
  if (value === null || value === undefined) return "";
  const values = Array.isArray(value) ? value : typeof value === "object" ? [value] : String(value).split("\\");
  const one = (v) => {
    if (v === null || v === undefined) return "";
    if (typeof v === "object") return [v.Alphabetic, v.Ideographic, v.Phonetic].map((g) => (g == null ? "" : String(g))).join("=").replace(/=+$/, "");
    return String(v);
  };
  return values.map((v) => one(v).replace(/\0+$/, "").trim()).join("\\").trim();
}

// str()'s first value, from flat readJson metadata.
function firstJson(value) {
  if (value === null || value === undefined) return "";
  let v = Array.isArray(value) ? value[0] : typeof value === "object" ? value : String(value).split("\\")[0];
  if (v === undefined || v === null) return "";
  if (typeof v === "object") v = v.Alphabetic !== undefined ? v.Alphabetic : "";
  return String(v).replace(/\0+$/, "").trim();
}

/**
 * What headerFacts(doc) returns, from dcmnorm's flat readJson metadata (keyword keys) of the same file: the local viewer's
 * header pass parses the header once (readJson), not twice. `spliceable`: the metadata has Pixel Data.
 */
export function factsFromMetadata(metadata) {
  const m = metadata || {};
  const ts = firstJson(m.TransferSyntaxUID) || IMPLICIT_LE;
  const frames = Number.parseInt(firstJson(m.NumberOfFrames), 10);
  return {
    study: firstJson(m.StudyInstanceUID),
    series: firstJson(m.SeriesInstanceUID),
    sop: firstJson(m.SOPInstanceUID),
    sopClass: firstJson(m.SOPClassUID),
    modality: firstJson(m.Modality),
    patientId: flatJson(m.PatientID),
    patientName: flatJson(m.PatientName),
    birthDate: flatJson(m.PatientBirthDate),
    sex: flatJson(m.PatientSex),
    issuer: flatJson(m.IssuerOfPatientID),
    accession: flatJson(m.AccessionNumber),
    institution: flatJson(m.InstitutionName),
    studyDate: firstJson(m.StudyDate),
    studyTime: firstJson(m.StudyTime),
    studyDescription: firstJson(m.StudyDescription),
    seriesNumber: firstJson(m.SeriesNumber),
    seriesDescription: firstJson(m.SeriesDescription),
    instanceNumber: firstJson(m.InstanceNumber),
    ts,
    frames: Number.isSafeInteger(frames) && frames > 0 ? frames : 1,
    lossy: LOSSY_TS.has(ts) || firstJson(m.LossyImageCompression) === "01",
    spliceable: m.PixelData !== undefined && m.PixelData !== null,
  };
}

// ---- edits -------------------------------------------------------------------------------------------------------

const base64ToBytes = (b64) => {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
};

/** One DICOM JSON attribute ({vr, Value | InlineBinary}) as a wasm document element. */
export function jsonAttributeToElement(hex, attribute) {
  if (!/^[0-9A-Fa-f]{8}$/.test(hex) || !attribute || typeof attribute.vr !== "string") throw new EngineError("invalid_edits", `bad attribute ${hex}`);
  const tag = Number.parseInt(hex, 16);
  const vr = attribute.vr;
  if (vr === "SQ") return { tag, vr, value: (attribute.Value || []).map(jsonItemToElements) };
  if (attribute.InlineBinary !== undefined) return { tag, vr, value: base64ToBytes(attribute.InlineBinary) };
  const values = Array.isArray(attribute.Value) ? attribute.Value : [];
  if (values.length === 0) return { tag, vr, value: null };
  const plain = values.map((v) => (v && typeof v === "object" && v.Alphabetic !== undefined ? String(v.Alphabetic) : v));
  return { tag, vr, value: plain.length === 1 ? plain[0] : plain };
}

/** A DICOM JSON item ({"<hex>": attribute}) as a wasm item: elements in ascending tag order. */
export function jsonItemToElements(item) {
  if (!item || typeof item !== "object" || Array.isArray(item)) throw new EngineError("invalid_edits", "bad sequence item");
  return Object.entries(item)
    .map(([hex, attribute]) => jsonAttributeToElement(hex, attribute))
    .sort((a, b) => a.tag - b.tag);
}

// Puts `el` into `elements` (ascending tag order), replacing an element with its tag.
function put(elements, el) {
  const at = elements.findIndex((e) => e.tag >= el.tag);
  if (at < 0) elements.push(el);
  else if (elements[at].tag === el.tag) elements[at] = el;
  else elements.splice(at, 0, el);
}

/**
 * Applies the server's `edits` ({set: {"<hex>": value}, sequences: {"<hex>": [item]}}) to a document, in place. `set` replaces
 * the value (the VR from EDIT_VR, else the element's own, else LO); each sequence's items are appended to the file's own items
 * (IHE IRWF: an Other Patient IDs Sequence or Original Attributes Sequence the source already has is history, kept).
 * Returns the document.
 */
export function applyEdits(doc, edits) {
  const set = (edits && edits.set) || {};
  const sequences = (edits && edits.sequences) || {};
  const elements = doc.dataset;
  for (const [hex, value] of Object.entries(set)) {
    if (!/^[0-9A-Fa-f]{8}$/.test(hex)) throw new EngineError("invalid_edits", `bad tag ${hex}`);
    const tag = Number.parseInt(hex, 16);
    if (tag >>> 16 === 0x0002) throw new EngineError("invalid_edits", "file meta can't be edited");
    const own = element(elements, tag);
    const vr = EDIT_VR[hex.toUpperCase()] || (own && own.vr !== "UN" ? own.vr : "LO");
    const text = value === null || value === undefined ? "" : String(value);
    put(elements, { tag, vr, value: text === "" ? null : text });
  }
  for (const [hex, items] of Object.entries(sequences)) {
    if (!/^[0-9A-Fa-f]{8}$/.test(hex) || !Array.isArray(items)) throw new EngineError("invalid_edits", `bad sequence ${hex}`);
    const tag = Number.parseInt(hex, 16);
    const added = items.map(jsonItemToElements);
    const own = element(elements, tag);
    const kept = own && own.vr === "SQ" && Array.isArray(own.value) ? own.value : [];
    put(elements, { tag, vr: "SQ", value: kept.concat(added) });
  }
  return doc;
}

// ---- the edited instance and its line ----------------------------------------------------------------------------

// The value length of an encapsulated (undefined length) element whose value starts at `offset`: the items up to the
// Sequence Delimitation Item, as dcmnorm's file reader reports it (BulkDataURI `length`). One 8-byte read per fragment.
export function encapsulatedLength(source, offset) {
  let at = offset;
  for (let guard = 0; guard < 10_000_000; guard += 1) {
    const h = toBytes(source.read(at, 8));
    if (h.length < 8) return source.size - offset;
    const group = h[0] | (h[1] << 8);
    const elem = h[2] | (h[3] << 8);
    const len = (h[4] | (h[5] << 8) | (h[6] << 16) | (h[7] << 24)) >>> 0;
    if (group !== 0xfffe) return at - offset;
    if (elem === 0xe0dd) return at - offset;
    if (elem !== 0xe000 || len === 0xffffffff) return at - offset;
    at += 8 + len;
  }
  return at - offset;
}

/**
 * The header line's `dicom` for an instance readable through `source` (the edited bytes): dcmnorm DICOM JSON with the
 * options (`format: standard, keyStyle: hex, bulkData: uri, omitKeywordVm`, file meta included), offsets in BulkDataURI
 * relative to the instance, then header-format's cleanDicom (no Keyword/VM, no InlineBinary over 1 KB). A deflated instance
 * gets its bulk values inline (their offsets would be in the inflated stream, not in the file).
 */
export function lineDicom(doc, source) {
  const deflated = (doc.transferSyntaxUid || "").trim() === DEFLATED;
  const json = deflated
    ? wasm.datasetToJson({ ...doc, dataset: withoutBigBinary(doc.dataset) }, { includeFileMeta: true, bulkData: "inline", bulkDataSource: source })
    : wasm.datasetToJson(doc, {
        includeFileMeta: true,
        bulkData: "uri",
        bulkDataUriBuilder: (ref) => `?offset=${ref.offset}&length=${ref.length >= 0 ? ref.length : encapsulatedLength(source, ref.offset)}`,
      });
  return cleanDicom(JSON.parse(json)).dicom;
}

// cleanDicom's rule (an InlineBinary over 1 KB decoded is left as {vr}), applied before the JSON so a deflated instance's
// Pixel Data is never base64'd only to be dropped.
const MAX_INLINE_BINARY_BYTES = 1024;
function withoutBigBinary(elements) {
  return elements.map((e) => {
    if (e.value instanceof Uint8Array && Math.ceil(e.value.length / 3) * 3 > MAX_INLINE_BINARY_BYTES) return { tag: e.tag, vr: e.vr, value: null };
    if (e.vr === "SQ" && Array.isArray(e.value)) return { ...e, value: e.value.map(withoutBigBinary) };
    return e;
  });
}

/**
 * The edited instance: `{header, from, whole, source, doc, ts, frames}`.
 *   spliced: `header` (new bytes up to Pixel Data) + the original from `from` on; `whole` null.
 *   whole:   `whole` (the rewritten file), for one that can't be spliced (read whole: up to WHOLE_FILE_MAX_BYTES).
 * `source` reads the edited instance; `doc` is its header as read back (for the line); `readWhole()` gives the original's bytes
 * when needed (the caller's FileReaderSync).
 */
export function editInstance({ source, readWhole, edits }) {
  const doc = readHeader(source);
  if (doc.pixelDataElementOffset !== null && doc.pixelDataElementOffset !== undefined) {
    applyEdits(doc, edits);
    const header = wasm.datasetWriteHeader(doc, { bulkDataSource: source, zeroPreamble: true });
    const from = doc.pixelDataElementOffset;
    const edited = splicedSource(header, source, from);
    const back = readHeader(edited);
    return { header, from, whole: null, source: edited, doc: back, size: edited.size };
  }
  if (source.size > WHOLE_FILE_MAX_BYTES) throw new EngineError("too_big_unspliceable", "deflated or no Pixel Data, over the whole-file limit");
  const bytes = toBytes(readWhole());
  const full = wasm.datasetRead(bytes, { loadBulkData: true });
  applyEdits(full, edits);
  const out = wasm.datasetWrite(full, { bulkDataSource: bytes });
  const edited = bytesSource(out);
  // A deflated file is read whole (its bulk values inline); any other up to Pixel Data.
  const deflated = (full.transferSyntaxUid || "").trim() === DEFLATED;
  const back = deflated ? wasm.datasetRead(out, { loadBulkData: true }) : wasm.datasetRead(out, { untilPixelData: true, loadBulkData: false });
  return { header: null, from: 0, whole: out, source: edited, doc: back, size: out.length };
}

/** The line fields known before the ZIP: `{sop, ts, frames, dicom}`. */
export function instanceLine(edited) {
  const dicom = lineDicom(edited.doc, edited.source);
  const ts = String(dicom["00020010"]?.Value?.[0] || edited.doc.transferSyntaxUid || IMPLICIT_LE).trim();
  const frames = Number.parseInt(dicom["00280008"]?.Value?.[0], 10);
  return { sop: String(dicom["00080018"]?.Value?.[0] || "").trim(), ts, frames: Number.isSafeInteger(frames) && frames > 0 ? frames : 1, dicom };
}

/** A thumbnail (PNG bytes, 128 px) of an instance's first frame, or null. */
export function thumbnail(bytes) {
  try {
    const frame = wasm.renderFrame(bytes, { format: "png", scaleMaxSize: 128 });
    return frame && frame.data && frame.data.length ? frame.data : null;
  } catch {
    return null;
  }
}

/** The files a DICOMDIR's directory records reference (ReferencedFileID components joined by "/"). `w` as readHeader's. */
export function dicomdirFiles(source, w = wasm) {
  const doc = w.datasetRead(source, { loadBulkData: false });
  const records = element(doc.dataset, 0x00041220);
  const out = [];
  if (!records || !Array.isArray(records.value)) return out;
  for (const item of records.value) {
    const parts = strs(item, 0x00041500).filter(Boolean);
    if (parts.length) out.push(parts.join("/"));
  }
  return out;
}

export { tagHex, PIXEL_DATA };

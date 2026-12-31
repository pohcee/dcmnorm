// Synthetic studies for the conformance kit: DICOM objects made from nothing, each as the Part 10 file a host stores and as
// the DICOM JSON header it gives (docs/viewer-host-contract.md 3.3). Every frame is one flat grey level with a frame around
// it, so which image is on the screen can be read from its pixels. Nothing here needs dcmnorm.

const ROOT = "1.2.826.0.1.3680043.10.1512.90";
const EXPLICIT_LITTLE = "1.2.840.10008.1.2.1";
const CT_IMAGE = "1.2.840.10008.5.1.4.1.1.2";
const MULTIFRAME_WORD = "1.2.840.10008.5.1.4.1.1.7.3";
const LONG_VRS = new Set(["OB", "OD", "OF", "OL", "OV", "OW", "SQ", "SV", "UC", "UN", "UR", "UT", "UV"]);
const TEXT = new TextEncoder();

/** A UID of the kit's own root. */
export const uid = (...numbers) => [ROOT, ...numbers].join(".");

// ---- Part 10 ------------------------------------------------------------------------------------------------------------

function join(chunks) {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

function numbers(values, bytes, write) {
  const out = new Uint8Array(values.length * bytes);
  const view = new DataView(out.buffer);
  values.forEach((v, i) => write(view, i * bytes, v));
  return out;
}

const textOf = (value) => (value && typeof value === "object" ? value.Alphabetic || "" : String(value));

// The items of encapsulated Pixel Data, after an empty offset table.
function encapsulated(fragments) {
  const item = (low, body) => [Uint8Array.of(0xfe, 0xff, low, 0xe0), numbers([body.length], 4, (view, at, v) => view.setUint32(at, v, true)), body];
  return join([[], ...fragments].flatMap((body) => item(0x00, Uint8Array.from(body))).concat(item(0xdd, new Uint8Array(0))));
}

function valueBytes({ vr, Value = [], bytes, fragments }) {
  if (fragments) return encapsulated(fragments);
  if (bytes) return bytes;
  if (vr === "US") return numbers(Value, 2, (view, at, v) => view.setUint16(at, v, true));
  if (vr === "UL") return numbers(Value, 4, (view, at, v) => view.setUint32(at, v, true));
  if (vr === "SQ") {
    return join(Value.flatMap((item) => {
      const body = dataset(item);
      return [Uint8Array.of(0xfe, 0xff, 0x00, 0xe0), numbers([body.length], 4, (view, at, v) => view.setUint32(at, v, true)), body];
    }));
  }
  const text = TEXT.encode(Value.map(textOf).join("\\"));
  return text.length % 2 ? join([text, Uint8Array.of(vr === "UI" ? 0 : 0x20)]) : text;
}

function element(tag, given) {
  const { vr } = given;
  const value = valueBytes(given);
  const long = LONG_VRS.has(vr);
  const head = new Uint8Array(long ? 12 : 8);
  const view = new DataView(head.buffer);
  view.setUint16(0, parseInt(tag.slice(0, 4), 16), true);
  view.setUint16(2, parseInt(tag.slice(4), 16), true);
  head.set(TEXT.encode(vr), 4);
  if (long) view.setUint32(8, given.fragments ? 0xffffffff : value.length, true);
  else view.setUint16(6, value.length, true);
  return join([head, value]);
}

// Elements in tag order, Explicit VR Little Endian.
function dataset(elements) {
  return join(Object.keys(elements).sort().map((tag) => element(tag, elements[tag])));
}

/**
 * A Part 10 file (Explicit VR Little Endian) of DICOM JSON elements; binary ones have `bytes`, encapsulated Pixel Data has
 * `fragments` (one for each frame) and its `transferSyntax`.
 */
export function part10(elements, transferSyntax = EXPLICIT_LITTLE) {
  const text = (vr, value) => ({ vr, Value: [value] });
  const meta = dataset({
    "00020001": { vr: "OB", bytes: Uint8Array.of(0, 1) },
    "00020002": text("UI", elements["00080016"].Value[0]),
    "00020003": text("UI", elements["00080018"].Value[0]),
    "00020010": text("UI", transferSyntax),
    "00020012": text("UI", uid(0)),
  });
  const length = element("00020000", { vr: "UL", Value: [meta.length] });
  return join([new Uint8Array(128), TEXT.encode("DICM"), length, meta, dataset(elements)]);
}

// ---- codestreams that dcmnorm-wasm reads and doesn't write -------------------------------------------------------------------

/** Frames of 16-bit samples as RLE fragments: literal runs only, the high bytes first. */
export function rleFragments(samples, frameBytes) {
  const literal = (plane) => {
    const out = [];
    for (let at = 0; at < plane.length; at += 128) {
      const run = plane.subarray(at, at + 128);
      out.push(run.length - 1, ...run);
    }
    if (out.length % 2) out.push(0x80); // nothing, to an even length
    return out;
  };
  return Array.from({ length: samples.length / frameBytes }, (_, k) => {
    const frame = samples.subarray(k * frameBytes, (k + 1) * frameBytes);
    const [high, low] = [1, 0].map((odd) => literal(frame.filter((_v, i) => i % 2 === odd)));
    const header = numbers([2, 64, 64 + high.length, ...new Array(13).fill(0)], 4, (view, at, v) => view.setUint32(at, v, true));
    return Uint8Array.from([...header, ...high, ...low]);
  });
}

/**
 * Frames of 16-bit samples as JPEG Lossless codestreams (first-order prediction). Their one Huffman table has a code of five
 * bits for each size of a difference.
 */
export function jpegLosslessFragments(samples, { rows, cols }) {
  const segment = (marker, ...body) => [0xff, marker, (body.length + 2) >> 8, (body.length + 2) & 255, ...body];
  const pixels = new Uint16Array(samples.slice().buffer);
  return Array.from({ length: pixels.length / (rows * cols) }, (_, k) => {
    const frame = pixels.subarray(k * rows * cols, (k + 1) * rows * cols);
    const out = [0xff, 0xd8];
    out.push(...segment(0xc3, 16, rows >> 8, rows & 255, cols >> 8, cols & 255, 1, 1, 0x11, 0));
    out.push(...segment(0xc4, 0, 0, 0, 0, 0, 17, ...new Array(11).fill(0), ...Array.from({ length: 17 }, (_v, size) => size)));
    out.push(...segment(0xda, 1, 1, 0, 1, 0, 0));
    let held = 0;
    let bits = 0;
    const write = (value, length) => {
      for (let bit = length - 1; bit >= 0; bit -= 1) {
        held = (held << 1) | ((value >> bit) & 1);
        bits += 1;
        if (bits < 8) continue;
        out.push(held);
        if (held === 0xff) out.push(0);
        held = bits = 0;
      }
    };
    frame.forEach((value, at) => {
      const before = at === 0 ? 0x8000 : at % cols ? frame[at - 1] : frame[at - cols];
      const difference = ((value - before + 0x7fff) & 0xffff) - 0x7fff; // -32767 to 32768
      const size = 32 - Math.clz32(Math.abs(difference));
      write(size, 5);
      if (size < 16) write(difference < 0 ? difference - 1 + (1 << size) : difference, size);
    });
    if (bits) write(255, 8 - bits);
    out.push(0xff, 0xd9);
    if (out.length % 2) out.push(0);
    return Uint8Array.from(out);
  });
}

// ---- objects --------------------------------------------------------------------------------------------------------------

const PATIENT = Object.freeze({ name: "SYNTHETIC^ALPHA", id: "SYN-90", birthDate: "19600101", sex: "O" });

/**
 * One synthetic image object -> TestObject {study, series, sop, sopClass, transferSyntax, frames, size, header, bytes,
 * levels}. `levels`: the grey level (0 to 255, as displayed under the object's own window) of each frame; `rows` x `cols`
 * samples of 16 bits with a border 4 samples wide of level 0. `profile`: bytes of filler in its ICC Profile, which the header
 * marks as left out.
 */
export function syntheticImage({ study, series, sop, levels, number = 1, seriesNumber = 1, rows = 64, cols = 64, description = "SYNTHETIC", seriesDescription = `SERIES ${seriesNumber}`, date = "20261101", patient = PATIENT, padding = 0, profile = 0 }) {
  const one = (vr, value) => ({ vr, Value: [value] });
  const header = {
    "00080005": one("CS", "ISO_IR 192"),
    "00080008": { vr: "CS", Value: ["ORIGINAL", "PRIMARY", "AXIAL"] },
    "00080016": one("UI", levels.length > 1 ? MULTIFRAME_WORD : CT_IMAGE),
    "00080018": one("UI", sop),
    "00080020": one("DA", date),
    "00080030": one("TM", "101500"),
    "00080050": one("SH", "SYN0090"),
    "00080060": one("CS", "CT"),
    ...(levels.length > 1 ? { "00080064": one("CS", "SD") } : {}), // the pages of a scanned document
    "00081030": one("LO", description),
    "0008103E": one("LO", seriesDescription),
    "00100010": { vr: "PN", Value: [{ Alphabetic: patient.name }] },
    "00100020": one("LO", patient.id),
    "00100030": one("DA", patient.birthDate),
    "00100040": one("CS", patient.sex),
    "00180050": one("DS", "1"),
    "0020000D": one("UI", study),
    "0020000E": one("UI", series),
    "00200010": one("SH", "90"),
    "00200011": one("IS", String(seriesNumber)),
    "00200013": one("IS", String(number)),
    "00200032": { vr: "DS", Value: ["0", "0", String(number)] },
    "00200037": { vr: "DS", Value: ["1", "0", "0", "0", "1", "0"] },
    "00200052": one("UI", `${series}.9`),
    "00280002": one("US", 1),
    "00280004": one("CS", "MONOCHROME2"),
    ...(levels.length > 1 ? { "00280008": one("IS", String(levels.length)) } : {}),
    "00280010": one("US", rows),
    "00280011": one("US", cols),
    "00280030": { vr: "DS", Value: ["1", "1"] },
    "00280100": one("US", 16),
    "00280101": one("US", 16),
    "00280102": one("US", 15),
    "00280103": one("US", 0),
    "00281050": one("DS", "128"),
    "00281051": one("DS", "256"),
    "00281052": one("DS", "0"),
    "00281053": one("DS", "1"),
    ...(padding ? { "00204000": one("LT", "x".repeat(padding)) } : {}),
  };
  const object = { study, series, sop, sopClass: header["00080016"].Value[0], transferSyntax: EXPLICIT_LITTLE, header };
  if (profile) header["00282000"] = { vr: "OB" };
  return withLevels(object, levels, profile ? { "00282000": { vr: "OB", bytes: new Uint8Array(profile).fill(7) } } : {});
}

/** The same object with other pixels: its frames have these grey levels. `binary`: elements that its header marks as left out. */
export function withLevels(object, levels, binary = {}) {
  const [rows, cols] = ["00280010", "00280011"].map((tag) => object.header[tag].Value[0]);
  const px = new Uint16Array(rows * cols * levels.length);
  levels.forEach((level, k) => {
    for (let r = 4; r < rows - 4; r += 1) px.fill(level, (k * rows + r) * cols + 4, (k * rows + r + 1) * cols - 4);
  });
  const bytes = part10({ ...object.header, ...binary, "7FE00010": { vr: "OW", bytes: new Uint8Array(px.buffer) } });
  return { ...object, frames: levels.length, size: bytes.length, bytes, levels };
}

/** A syntheticImage with its Pixel Data encapsulated: `fragments`, one for each frame, in `transferSyntax`. */
export function encapsulatedImage(object, transferSyntax, fragmentsOf) {
  const { rows, cols } = { rows: object.header["00280010"].Value[0], cols: object.header["00280011"].Value[0] };
  const samples = object.bytes.slice(object.bytes.length - rows * cols * 2 * object.frames);
  const fragments = fragmentsOf(samples, { rows, cols, frameBytes: rows * cols * 2 });
  const bytes = part10({ ...object.header, "7FE00010": { vr: "OB", fragments } }, transferSyntax);
  return { ...object, transferSyntax, bytes, size: bytes.length };
}

/** A StudySummary (3.1) of TestObjects. */
export function summaryOf(studyUid, objects, patient = PATIENT) {
  const first = objects.length ? objects[0].header : {};
  const text = (tag) => (first[tag] && first[tag].Value ? textOf(first[tag].Value[0]) : undefined);
  return {
    studyInstanceUID: studyUid,
    studyDate: text("00080020"),
    studyTime: text("00080030"),
    studyDescription: text("00081030"),
    accessionNumber: text("00080050"),
    modalities: objects.length ? ["CT"] : [],
    patientName: text("00100010") || patient.name,
    patientId: text("00100020") || patient.id,
    patientBirthDate: text("00100030") || patient.birthDate,
    patientSex: text("00100040") || patient.sex,
  };
}

/** A header with some text elements set (a correction): `values` is tag -> text, or null for one that was removed. */
export function corrected(header, values) {
  const out = { ...header };
  for (const [tag, value] of Object.entries(values)) {
    if (value === null) delete out[tag];
    else out[tag] = { vr: header[tag] ? header[tag].vr : "LO", Value: [tag === "00100010" ? { Alphabetic: value } : value] };
  }
  return out;
}

/**
 * The kit's study `n`: series 1 of `slices` single images, series 2 one object of `frames` frames, series 3 one single
 * image. Every frame's level is its own -> {studyUid, objects, stack, multiframe, single}.
 */
export function syntheticStudy(n = 1, { slices = 5, frames = 8, rows = 64, cols = 64, date, description = `SYNTHETIC STUDY ${n}`, patient } = {}) {
  const studyUid = uid(n);
  const common = { study: studyUid, rows, cols, description, ...(date ? { date } : {}), ...(patient ? { patient } : {}) };
  const stack = Array.from({ length: slices }, (_, i) => syntheticImage({ ...common, series: uid(n, 1), sop: uid(n, 1, i + 1), number: i + 1, seriesNumber: 1, levels: [40 + 8 * i] }));
  const multiframe = syntheticImage({ ...common, series: uid(n, 2), sop: uid(n, 2, 1), seriesNumber: 2, levels: Array.from({ length: frames }, (_, i) => 120 + 8 * i) });
  const single = syntheticImage({ ...common, series: uid(n, 3), sop: uid(n, 3, 1), seriesNumber: 3, levels: [230] });
  return { studyUid, objects: [...stack, multiframe, single], stack, multiframe, single };
}

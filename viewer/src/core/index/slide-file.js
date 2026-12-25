// Vendor whole slide files (Aperio SVS, tiled TIFF, OME-TIFF, Philips TIFF, Leica SCN, Ventana BIF, Hamamatsu NDPI: what the workers'
// dcmnorm-wasm reads, isSlideFile / slideOpen) opened as they are, without a DICOM copy. One file becomes one
// series of VL Whole Slide Microscopy instances that are the viewer's own (modality SM): one per pyramid level, one per
// label, overview or thumbnail. Their flat metadata is what a converted file's header would say about the image, so the
// series list, the slide pane and its HUD take them as they take DICOM slides; nothing about them is in the file but the
// pixels. Their tiles are read in the decode workers (decode-worker.js slideFrame / slideRender) from the file, one tile
// at a time, and decoded by the same frame route as a DICOM frame of that transfer syntax.
//
// Identity: the file says nothing about a patient. Every vendor slide opened is of the one patient with no name and no ID;
// the slides of one folder are one study (its UID from the folder's path, its description the folder's name); a file
// is one series (its UID from the file's path, size and time; its description the file's name). UIDs are 2.25 ones,
// made here, stable for the same file.
//
// Pure: env.wasm is the worker's dcmnorm-wasm; the tests call it in-process.

import * as D from "../import/dicom.js";
import { entryFacts } from "./header-result.js";

export const WSI_SOP_CLASS_UID = "1.2.840.10008.5.1.4.1.1.77.1.6";
export const NATIVE_LE = "1.2.840.10008.1.2.1";

// File names a vendor slide is opened under: the file chooser's list (detection is by content, isSlideFile).
export const SLIDE_EXTENSIONS = Object.freeze([".svs", ".tif", ".tiff", ".ome.tif", ".ome.tiff", ".scn", ".bif", ".ndpi"]);

// Slide formats known by their names that dcmnorm doesn't read (3DHISTECH MIRAX, Zeiss CZI, Hamamatsu VMS/VMU). An NDPI
// is read (isSlideFile knows it from its first bytes only by its .ndpi name).
const UNSUPPORTED_SLIDE_RE = /\.(mrxs|czi|vms|vmu)$/i;

// ---- UIDs -----------------------------------------------------------------------------------------------------------

// A 2.25 UID from a text: 128 bits of four FNV-1a lanes (not a secret, only stable and unlikely to meet another).
export function uidFrom(text) {
  const bytes = new TextEncoder().encode(String(text));
  let value = 0n;
  for (const seed of [0x811c9dc5, 0x01000193, 0x9e3779b9, 0x85ebca6b]) {
    let h = seed >>> 0;
    for (const b of bytes) h = Math.imul(h ^ b, 0x01000193) >>> 0;
    h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d) >>> 0;
    value = (value << 32n) | BigInt(h);
  }
  return `2.25.${value === 0n ? 1n : value}`;
}

const folderOf = (path) => {
  const parts = String(path).split("/");
  parts.pop();
  return parts.join("/");
};
const nameOf = (path) => String(path).split("/").pop();

// ---- the layout and its instances -------------------------------------------------------------------------------------

/**
 * The handle's layout with the instance UIDs this file's series has: a level's inputIndex stays its index (readTile's
 * level), an extra's becomes levels.length + its index (readExtra's index is inputIndex - levels.length), so that one
 * sopByInputIndex covers both.
 */
export function slideSeriesLayout(layout, seriesUid) {
  const levels = (layout.levels || []).map((entry, i) => ({ ...entry, level: { ...entry.level, inputIndex: i, sopInstanceUid: `${seriesUid}.${i + 1}`, seriesInstanceUid: seriesUid } }));
  const extras = (layout.extras || []).map((extra, j) => ({ ...extra, inputIndex: levels.length + j, sopInstanceUid: `${seriesUid}.${levels.length + j + 1}` }));
  const { vendor, ...rest } = layout;
  return { ...rest, levels, extras, skipped: [], vendor: vendor ? { ...vendor, properties: undefined } : undefined };
}

// DICOM's date and time out of a DT.
const dateOf = (dt) => (/^\d{8}/.test(dt || "") ? dt.slice(0, 8) : "");
const timeOf = (dt) => (/^\d{8}\d{2,6}/.test(dt || "") ? dt.slice(8, 14) : "");

/**
 * The flat metadata of each instance of a slide file's series, in inputIndex order: [{metadata, slide}], `slide` the
 * instance's place in the file: {level} or {extra}. `layout`: slideSeriesLayout's. `file`: {path}.
 */
export function slideInstances(layout, file) {
  const studyUid = uidFrom(`vendor-slide-study\n${folderOf(file.path)}`);
  const seriesUid = layout.levels.length ? layout.levels[0].level.seriesInstanceUid : "";
  const vendor = layout.vendor || {};
  const dt = vendor.acquisitionDateTime || "";
  const common = {
    StudyInstanceUID: studyUid,
    SeriesInstanceUID: seriesUid,
    SOPClassUID: WSI_SOP_CLASS_UID,
    Modality: "SM",
    PatientName: "",
    PatientID: "",
    StudyDescription: nameOf(folderOf(file.path)),
    SeriesDescription: nameOf(file.path),
    ...(dateOf(dt) ? { StudyDate: dateOf(dt), SeriesDate: dateOf(dt), AcquisitionDateTime: dt } : {}),
    ...(timeOf(dt) ? { StudyTime: timeOf(dt) } : {}),
    ...(vendor.vendor ? { Manufacturer: vendor.vendor } : {}),
    ...(vendor.scanner ? { ManufacturerModelName: vendor.scanner } : {}),
    ...(vendor.software ? { SoftwareVersions: vendor.software } : {}),
    BitsAllocated: 8,
    BitsStored: 8,
    HighBit: 7,
    PixelRepresentation: 0,
  };
  const out = [];
  layout.levels.forEach((entry, i) => {
    const l = entry.level;
    out.push({
      slide: { level: i },
      metadata: {
        ...common,
        SOPInstanceUID: l.sopInstanceUid,
        InstanceNumber: String(i + 1),
        ImageType: (l.imageType || []).join("\\"),
        Rows: l.tileRows,
        Columns: l.tileColumns,
        TotalPixelMatrixColumns: l.totalColumns,
        TotalPixelMatrixRows: l.totalRows,
        TotalPixelMatrixFocalPlanes: l.focalPlanes || 1,
        NumberOfOpticalPaths: l.opticalPaths || 1,
        NumberOfFrames: String(l.numberOfFrames),
        DimensionOrganizationType: l.dimensionOrganization,
        SamplesPerPixel: l.samplesPerPixel,
        PhotometricInterpretation: l.photometricInterpretation,
        ...(l.samplesPerPixel > 1 ? { PlanarConfiguration: 0 } : {}),
        TransferSyntaxUID: l.transferSyntaxUid,
        ...(Array.isArray(l.pixelSpacingMm) ? { SharedFunctionalGroupsSequence: [{ PixelMeasuresSequence: [{ PixelSpacing: l.pixelSpacingMm.join("\\") }] }] } : {}),
      },
    });
  });
  layout.extras.forEach((extra, j) => {
    const kind = extra.kind;
    out.push({
      slide: { extra: j },
      metadata: {
        ...common,
        SOPInstanceUID: extra.sopInstanceUid,
        InstanceNumber: String(layout.levels.length + j + 1),
        ImageType: `ORIGINAL\\PRIMARY\\${kind}\\NONE`,
        Rows: extra.rows,
        Columns: extra.columns,
        TotalPixelMatrixColumns: extra.columns,
        TotalPixelMatrixRows: extra.rows,
        NumberOfFrames: "1",
        // What readExtra gives is known when it is read: colour is what every vendor extra is.
        SamplesPerPixel: 3,
        PhotometricInterpretation: "RGB",
        PlanarConfiguration: 0,
        TransferSyntaxUID: NATIVE_LE,
      },
    });
  });
  return out;
}

/**
 * The header pass's result for a file that dcmnorm-wasm reads as a slide (isSlideFile), or null when it says it is none:
 * {id, path, kind: "slide", size, format, layout (slideSeriesLayout's), instances: [{facts, metadata, slide}]}, or
 * {kind: "unreadable", reason: "not_a_slide" (a TIFF that is no slide) | "slide_unreadable" | "slide_unsupported" (MIRAX,
 * CZI, VMS: by the file's name)}.
 * `source`: {size, read(offset, length)}; `head`: the file's first bytes (>= 132 of them when it has them).
 */
export function readSlideHeader(item, env, source, head) {
  const { wasm } = env;
  if (!wasm || typeof wasm.isSlideFile !== "function") return null;
  const base = { id: item.id, path: item.path };
  // Formats dcmnorm knows by name and doesn't read yet: said so, not taken for pictures.
  if (UNSUPPORTED_SLIDE_RE.test(nameOf(item.path))) return { ...base, kind: "unreadable", reason: "slide_unsupported" };
  let format;
  try {
    format = wasm.isSlideFile(head, nameOf(item.path));
  } catch {
    return null;
  }
  if (!format) return null;
  let handle = null;
  let layout;
  try {
    handle = wasm.slideOpen(readAtOf(source), source.size, nameOf(item.path));
    layout = handle.layout();
  } catch (error) {
    const message = String((error && error.message) || error);
    return { ...base, kind: "unreadable", reason: /not a supported slide file/i.test(message) ? "not_a_slide" : "slide_unreadable" };
  } finally {
    if (handle) handle.free();
  }
  if (!layout || !layout.levels || !layout.levels.length) return { ...base, kind: "unreadable", reason: "not_a_slide" };
  const seriesUid = uidFrom(`vendor-slide-series\n${item.path}\n${source.size}\n${item.lastModified || 0}`);
  const own = slideSeriesLayout(layout, seriesUid);
  const instances = slideInstances(own, item).map(({ metadata, slide }) => ({ facts: entryFacts(D.factsFromMetadata(metadata)), metadata, slide }));
  return { ...base, kind: "slide", size: source.size, format, layout: own, instances };
}

/** readAt(offset, length) for slideOpen over a {read(offset, length)} source: exactly `length` bytes, or it throws. */
export function readAtOf(sourceOrGetter) {
  return (offset, length) => {
    const source = typeof sourceOrGetter === "function" ? sourceOrGetter() : sourceOrGetter;
    const bytes = source.read(offset, length);
    const out = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (out.length !== length) throw new Error(`read ${out.length} of ${length} bytes at ${offset}: the file is shorter`);
    return out;
  };
}

// ---- tiles --------------------------------------------------------------------------------------------------------------

/**
 * Where frame `k` of an instance of a slide file is: {level, column, row, opticalPath} for a level (its tile layout:
 * TILED_FULL by the frame order, TILED_SPARSE by its frame list), {extra} for a label, overview or thumbnail. null: no
 * such frame. `slide`: the record's ({level} | {extra}); `layout`: the series' (slideSeriesLayout's).
 */
export function slideTileOf(slide, layout, k) {
  if (slide.extra != null) return k === 0 ? { extra: slide.extra } : null;
  const entry = layout.levels[slide.level];
  if (!entry || !Number.isInteger(k) || k < 0) return null;
  const { level, tiles } = entry;
  if (tiles.kind === "sparse") {
    const frame = tiles.frames.find((f) => f.frame === k);
    if (!frame || frame.focalPlane) return null;
    return { level: slide.level, column: Math.floor(frame.columnPx / level.tileColumns), row: Math.floor(frame.rowPx / level.tileRows), opticalPath: frame.opticalPath || 0 };
  }
  const perPlane = tiles.tilesAcross * tiles.tilesDown;
  const planes = level.focalPlanes || 1;
  if (k >= perPlane * planes * (level.opticalPaths || 1)) return null;
  const plane = Math.floor(k / perPlane) % planes;
  if (plane !== 0) return null; // a vendor file's tiles are of one focal plane
  const inPlane = k % perPlane;
  return { level: slide.level, column: inPlane % tiles.tilesAcross, row: Math.floor(inPlane / tiles.tilesAcross), opticalPath: Math.floor(k / (perPlane * planes)) };
}

// The bit depth of a JPEG (SOF precision) or JPEG 2000 codestream (SIZ Ssiz), or null.
function codestreamBits(data) {
  if (data.length > 43 && data[0] === 0xff && data[1] === 0x4f && data[2] === 0xff && data[3] === 0x51) return (data[42] & 0x7f) + 1;
  if (data.length > 4 && data[0] === 0xff && data[1] === 0xd8) {
    let at = 2;
    while (at + 4 < data.length && data[at] === 0xff) {
      const marker = data[at + 1];
      const length = (data[at + 2] << 8) | data[at + 3];
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return data[at + 4];
      if (marker === 0xda) break;
      at += 2 + length;
    }
  }
  return null;
}

const el = (tag, vr, value) => ({ tag, vr, value });

/**
 * One tile (or extra) of a slide file as its own one-frame DICOM object, which the worker's frame route and renderFrame
 * then take as any other: `image` {data, transferSyntax, columns, rows, samplesPerPixel, photometricInterpretation,
 * bitsAllocated?}. The bit depth of native samples is told by their size, of a codestream by its header.
 */
export function slideFrameObject(wasm, image) {
  const { data, transferSyntax, columns, rows, samplesPerPixel } = image;
  const native = transferSyntax === NATIVE_LE;
  const bits = native ? (8 * data.length) / (columns * rows * samplesPerPixel) : image.bitsAllocated || codestreamBits(data) || 8;
  const allocated = bits > 8 ? 16 : 8;
  const stored = native ? allocated : Math.min(bits, allocated);
  const dataset = [
    el(0x00080016, "UI", WSI_SOP_CLASS_UID),
    el(0x00080018, "UI", "2.25.1"),
    el(0x00280002, "US", samplesPerPixel),
    el(0x00280004, "CS", image.photometricInterpretation),
    ...(samplesPerPixel > 1 ? [el(0x00280006, "US", 0)] : []),
    el(0x00280008, "IS", "1"),
    el(0x00280010, "US", rows),
    el(0x00280011, "US", columns),
    el(0x00280100, "US", allocated),
    el(0x00280101, "US", stored),
    el(0x00280102, "US", stored - 1),
    el(0x00280103, "US", 0),
    el(0x7fe00010, native && allocated === 16 ? "OW" : "OB", native ? data : { offsetTable: [], fragments: [data] }),
  ];
  return wasm.datasetWrite({ transferSyntaxUid: transferSyntax, pixelDataElementOffset: null, fileMeta: [], dataset }, {});
}

/**
 * The worker's slideFrame / slideRender message for frame k of a slide file's instance record ({id, readable, size,
 * slide: {level | extra, file: {key, name, layout}}}): null when the instance has no frame k. `extra`: the op's own
 * fields (output, icc, targetMaxDim, options).
 */
export function slideMessage(record, k, extra = {}) {
  const { file } = record.slide;
  const tile = slideTileOf(record.slide, file.layout, k);
  if (!tile) return null;
  const level = tile.extra == null ? file.layout.levels[tile.level].level : null;
  const facts = level ? { columns: level.tileColumns, rows: level.tileRows, samplesPerPixel: level.samplesPerPixel, photometricInterpretation: level.photometricInterpretation } : {};
  const msg = { file: { id: record.id, readable: record.readable, size: record.size }, slide: { key: file.key, name: file.name, tile, ...facts }, frameIndex: k, ...extra };
  if (msg.targetMaxDim == null) delete msg.targetMaxDim;
  return msg;
}

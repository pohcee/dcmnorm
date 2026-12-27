// Segmentations of the reader's own as DICOM SEG or label map (dcmnorm-wasm's writeSegmentation, through encode.js).
//
//   buildSegmentation({facts, metadata, model, title, headerOf, by, user, supersedes, now, seriesInstanceUid?, number?, empty?, sum?, copyOf?})
//     -> {kind: "seg", dataset, spec, sources, data, sopInstanceUid, seriesInstanceUid}
//
// model      src/viewer/segmentation-model.js: its grid, segments and tiles. Only the planes that hold something are written.
// headerOf   (sop) -> that image's flat metadata; an image without it can't be named, and the build is refused (code "not_in_study")
// number     how many segmentations of the same save come before it, for the instance number
// sum        which version of the reader's segmentation it is (segmentation-part.js)
// copyOf     {sop, sopClass} of the segmentation that it was copied from
// empty      a tombstone: nothing is left of it. The file has one frame without a pixel, as one without frames is no SEG. Where the image that it was
//            of isn't in the study any more, the frame is of none: it lies where the segmentation did, or, without a place, at 0, 0, 0.
//
// The marker's set is "seg:<model.id>": the next save of the same segmentation names the ones it replaces. Segments are numbered from 1
// without gaps, so a number can be another after a save; the tracking UID stays.
// On a slide each tile of the model that holds something is a frame, of the total pixel matrix of the level that it was painted at. The container
// and the specimen are the slide's. Without its pixels' size it can't be said how large anything is: refused (code "seg_slide").
// Pixel for pixel ("image" grids: X-ray, clips, photographs) no Frame of Reference is written, also where the image has one: with it, planes
// would be required.
import { SOP_CLASS, SERIES, el, seq, code, sopRefItem, baseDataset, privateMarker, randomUid, seriesUidFor, nextInstanceNumber, daOf, tmOf, lo, pn, isUid, EQUIPMENT_DEFAULT } from "./common.js";

const first = (v) => (Array.isArray(v) ? v[0] : v);
export const refuse = (code) => {
  throw Object.assign(new Error(code), { code });
};
const codeOf = (c) => (c && c.value && c.scheme ? { codeValue: String(c.value), codingSchemeDesignator: String(c.scheme), codeMeaning: lo(c.meaning) || String(c.value) } : undefined);
const hex = (rgb) => `#${rgb.map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0")).join("")}`;
const TILE = 256; // of the model, src/viewer/segmentation-model.js
// What a slide's segmentation has from the slide itself (PS3.3 C.7.6.22), as its header has it.
export const OF_SLIDE = [
  "FrameOfReferenceUID", "ContainerIdentifier", "IssuerOfTheContainerIdentifierSequence", "AlternateContainerIdentifierSequence", "ContainerTypeCodeSequence",
  "ContainerDescription", "ContainerComponentSequence", "SpecimenDescriptionSequence",
];
const TISSUE = { codeValue: "85756007", codingSchemeDesignator: "SCT", codeMeaning: "Tissue" };
const LATERALITY = { R: "R", L: "L", B: "B", U: "U", right: "R", left: "L", both: "B", unilateral: "U" };

/** How a segment came to be: a model's that a reader has changed is no longer the model's alone. */
function algorithmOf({ source, edited }) {
  const { kind, name, version } = source || {};
  if (!kind || kind === "manual" || !name) return { algorithmType: "MANUAL" };
  return {
    algorithmType: kind === "automatic" && !edited ? "AUTOMATIC" : "SEMIAUTOMATIC",
    algorithmName: lo(name), ...(version ? { algorithmVersion: lo(version) } : {}),
  };
}

export const segmentOf = (segment, number) => ({
  number,
  label: lo(segment.name) || lo(segment.type && segment.type.meaning) || `Segment ${number}`,
  ...(segment.description ? { description: String(segment.description) } : {}),
  category: codeOf(segment.category) || TISSUE,
  type: codeOf(segment.type) || TISSUE,
  ...(codeOf(segment.anatomicRegion) ? { anatomicRegion: codeOf(segment.anatomicRegion) } : {}),
  ...(LATERALITY[segment.laterality] ? { laterality: LATERALITY[segment.laterality] } : {}),
  color: hex(segment.color),
  ...(isUid(segment.uid) ? { trackingUid: segment.uid, trackingId: lo(segment.trackingId || segment.name) || `Segment ${number}` } : {}),
  ...algorithmOf(segment),
});

// The images that the planes lie on -> {sources: their headers, indexOf(sop)}
export function imagesOf(planes, headerOf, facts) {
  const at = new Map();
  const sources = [];
  for (const { sources: [source] } of planes) {
    if (!source || at.has(source.sop)) continue;
    const m = headerOf(source.sop);
    const sopClass = m && first(m.SOPClassUID);
    if (!isUid(source.sop) || !isUid(sopClass) || !isUid(first(m.SeriesInstanceUID))) refuse("not_in_study");
    const frames = Number(first(m.NumberOfFrames)) || 0;
    at.set(source.sop, sources.length);
    sources.push({
      SOPClassUID: sopClass, SOPInstanceUID: source.sop, StudyInstanceUID: facts.studyUid, SeriesInstanceUID: first(m.SeriesInstanceUID),
      Rows: Number(first(m.Rows)), Columns: Number(first(m.Columns)), ...(frames > 0 ? { NumberOfFrames: frames } : {}),
      ...(Number(first(m.SliceThickness)) > 0 ? { SliceThickness: Number(first(m.SliceThickness)) } : {}),
    });
  }
  return { sources, indexOf: (sop) => at.get(sop) };
}

// A label map's frame: the number of the segment at each pixel. Two at one pixel can't be said there.
function labelsOf(numbers, maskOf, size) {
  const out = numbers.length > 255 ? new Uint16Array(size) : new Uint8Array(size);
  for (const [slot, number] of numbers) {
    const mask = maskOf(slot);
    if (!mask) continue;
    for (let i = 0; i < mask.length; i++) {
      if (!mask[i]) continue;
      if (out[i]) refuse("seg_overlap");
      out[i] = number;
    }
  }
  return new Uint8Array(out.buffer);
}

// The tiles of a slide's model that are written: [{segment, slot, plane, index, x, y}]; numbers null: those that any segment is on.
function tilesOf(model, numbers, planes) {
  const out = [];
  for (const [slot, segment] of numbers || [[null, 1]]) {
    for (const plane of planes) {
      const across = model.tilesAcross(plane);
      for (const index of model.tilesWith(slot, plane)) out.push({ segment, slot, plane, index, x: (index % across) * TILE, y: Math.floor(index / across) * TILE });
    }
  }
  return out.length ? out : [{ segment: 1, slot: null, plane: 0, index: 0, x: 0, y: 0 }];
}

// Where its matrix lies on the glass. A slide that is no DICOM file doesn't say: then it is a place of its own.
function slideOf(grid, { rows, columns, spacing }) {
  const { origin = [0, 0], orientation = [0, -1, 0, -1, 0, 0] } = grid.matrix || {};
  return { totalPixelMatrix: { columns, rows, origin, orientation }, pixelSpacing: spacing, frameOfReferenceUid: isUid(grid.frameOfReference) ? grid.frameOfReference : randomUid() };
}

// What an object of either kind has beside its own: when it was made, which of the reader's segmentations it is, and what it is a copy of.
export function markOf(dataset, { facts, model, prefix = "seg:", user, by, supersedes = [], empty = false, sum = "", copyOf = null, when }) {
  for (const tag of ["00020001", "00020002", "00020003"]) delete dataset[tag]; // the writer's
  dataset["00080023"] = el("DA", daOf(when, facts)); // ContentDate
  dataset["00080033"] = el("TM", tmOf(when, facts));
  privateMarker(dataset, {
    user: String(user || by || ""), set: `${prefix}${model.id}`, supersedes: [...new Set(supersedes.filter(isUid))], savedAt: when.toISOString(), empty, sum,
  });
  if (copyOf && isUid(copyOf.sop) && isUid(copyOf.sopClass)) {
    // The one that it is a copy of, which stays as it is.
    dataset["0008114A"] = seq({ ...sopRefItem(copyOf), "0040A170": seq(code("121322", "DCM", "Source image for image processing operation")) });
  }
}

// Whether a tombstone can name none of the images: they have left the study. What it takes the place of is known, so it needs none.
export const isWithoutImages = ({ empty, model, headerOf, supersedes = [] }) => !!empty && supersedes.length > 0 && !model.grid.planes.some(({ sources: [source] }) => source && headerOf(source.sop));

const NOWHERE = { position: [0, 0, 0], row: [1, 0, 0], column: [0, 1, 0], spacing: [1, 1] };
// The grid of a tombstone that is of none of the images.
export function gridOfNone({ planes, frameOfReference }) {
  const own = planes.find((p) => p.geometry);
  const [rows, columns] = own ? [own.rows, own.columns] : [16, 16];
  return { kind: "planes", planes: [{ rows, columns, sources: [], geometry: own ? own.geometry : NOWHERE }], frameOfReference: own && isUid(frameOfReference) ? frameOfReference : randomUid(), stepMm: null };
}

export function buildSegmentation({ facts, metadata, model, title, headerOf, by, user, supersedes = [], now, seriesInstanceUid: series, number = 0, empty = false, sum = "", copyOf = null }) {
  if (!facts || !facts.studyUid) throw new Error("source has no StudyInstanceUID");
  const when = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  // A tombstone of surfaces is of an image that they name.
  const isAlone = isWithoutImages({ empty, model, headerOf, supersedes });
  const grid = isAlone ? gridOfNone(model.grid) : model.isSurfaces ? { ...model.grid, kind: "image" } : model.grid;
  const isSlide = grid.kind === "slide";
  if (isSlide && !grid.planes[0].spacing) refuse("seg_slide");
  const type = empty ? "binary" : model.encoding;
  const isLabels = type === "labelmap";
  const numbers = model.segments.map((s, i) => [s.slot, i + 1]);
  const segments = model.segments.length ? model.segments.map((s, i) => segmentOf(s, i + 1)) : [{ number: 1, label: "Tissue", category: TISSUE, type: TISSUE, algorithmType: "MANUAL" }];

  const found = []; // [segment's number, slot, plane of the model]
  if (!empty) for (const [slot, n] of numbers) for (const plane of planesWith(model, slot)) found.push([n, slot, plane]);
  const used = [...new Set(found.map(([, , plane]) => plane))].sort((a, b) => a - b);
  // Of a tombstone any image that is still there.
  if (!used.length) used.push(empty ? Math.max(0, grid.planes.findIndex(({ sources: [source] }) => source && headerOf(source.sop))) : 0);
  const planes = used.map((plane) => grid.planes[plane]);
  const { sources, indexOf } = imagesOf(planes, headerOf, facts);
  if (!sources.length && !isAlone) refuse("not_in_study");
  if (isSlide) {
    const header = headerOf(sources[0].SOPInstanceUID);
    for (const name of OF_SLIDE) if (header[name] != null) sources[0][name] = header[name];
  }
  const isPlaned = grid.kind === "planes";
  const at = new Map(used.map((plane, i) => [plane, i]));
  const frames = isSlide ? tilesOf(model, isLabels || empty ? null : numbers, empty ? [] : used) : isLabels || empty ? used.map((plane) => ({ plane })) : found.map(([n, slot, plane]) => ({ segment: n, slot, plane }));

  const sopInstanceUid = randomUid();
  const seriesInstanceUid = series || seriesUidFor(metadata, "seg", SOP_CLASS.SEG, SOP_CLASS.LABELMAP) || randomUid();
  const sopClass = isLabels ? SOP_CLASS.LABELMAP : SOP_CLASS.SEG;
  const instanceNumber = nextInstanceNumber(metadata, seriesInstanceUid) + number;
  const dataset = baseDataset({ facts, sopClass, sopInstanceUid, seriesInstanceUid, series: SERIES.seg, instanceNumber, now: when });
  markOf(dataset, { facts, model, user, by, supersedes, empty, sum, copyOf, when });
  const spec = {
    type, layout: grid.kind, sopInstanceUid, seriesInstanceUid, studyInstanceUid: facts.studyUid,
    seriesNumber: SERIES.seg.number, seriesDescription: SERIES.seg.description, instanceNumber,
    contentLabel: "SEGMENTATION", contentDescription: lo(title), ...(pn(by) ? { contentCreator: pn(by) } : {}),
    manufacturer: EQUIPMENT_DEFAULT.manufacturer, manufacturerModelName: EQUIPMENT_DEFAULT.model,
    rows: isSlide ? TILE : planes[0].rows || sources[0].Rows, columns: isSlide ? TILE : planes[0].columns || sources[0].Columns,
    segments,
    planes: isSlide ? planes.map(({ zOffset }) => (Number.isFinite(zOffset) ? { zOffset } : {})) : planes.map(({ sources: [source], geometry }) => ({
      ...(source ? { source: indexOf(source.sop), sourceFrame: source.frame } : {}),
      ...(isPlaned ? { position: geometry.position, orientation: [...geometry.row, ...geometry.column] } : {}),
    })),
    frames: { plane: frames.map((f) => at.get(f.plane)), ...(isLabels ? {} : { segment: frames.map((f) => f.segment || 1) }), ...(isSlide ? { column: frames.map((f) => f.x), row: frames.map((f) => f.y) } : {}) },
    ...(isSlide ? slideOf(grid, planes[0]) : {}),
    ...(isLabels && segments.length > 255 ? { bytesPerPixel: 2 } : {}),
    ...(type === "fractional" ? { fractionalType: model.fractionalType === "OCCUPANCY" ? "OCCUPANCY" : "PROBABILITY", maxFractionalValue: 255 } : {}),
    ...(isPlaned ? { frameOfReferenceUid: grid.frameOfReference, pixelSpacing: planes[0].geometry.spacing } : {}),
    ...(isPlaned && grid.stepMm > 0 ? { spacingBetweenSlices: grid.stepMm, sliceThickness: Number(sources[0].SliceThickness) || grid.stepMm } : {}),
    ...(grid.isOfImages && !isSlide ? { spatialLocationsPreserved: true } : {}),
    attributes: dataset,
  };
  const data = (i) => {
    const { plane, slot, index } = frames[i];
    if (isSlide && empty) return new Uint8Array(TILE * TILE);
    if (isSlide) return isLabels ? labelsOf(numbers, (s) => model.tileMask(s, plane, index), TILE * TILE) : model.tileMask(slot, plane, index, { fraction: type === "fractional" });
    if (empty) return new Uint8Array(spec.rows * spec.columns);
    return isLabels ? labelsOf(numbers, (s) => model.maskOf(s, plane), planes[0].rows * planes[0].columns) : model.maskOf(slot, plane, { fraction: type === "fractional" });
  };
  return { kind: "seg", dataset, spec, sources, data, sopInstanceUid, seriesInstanceUid };
}

export function planesWith(model, slot) {
  const layer = model.layerOf(slot);
  if (!layer) return [];
  const planes = layer.fraction ? [...layer.planes.keys()].filter((plane) => model.tilesWith(slot, plane).length) : [...model.pixelsByPlane(slot).keys()];
  return planes.sort((a, b) => a - b);
}

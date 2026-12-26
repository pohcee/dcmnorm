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
// empty      a tombstone: nothing is left of it. The file has one frame without a pixel, as one without frames is no SEG.
//
// The marker's set is "seg:<model.id>": the next save of the same segmentation names the ones it replaces. Segments are numbered from 1
// without gaps, so a number can be another after a save; the tracking UID stays.
// Pixel for pixel ("image" grids: X-ray, clips, photographs) no Frame of Reference is written, also where the image has one: with it, planes
// would be required.
import { SOP_CLASS, SERIES, el, seq, code, sopRefItem, baseDataset, privateMarker, randomUid, seriesUidFor, nextInstanceNumber, daOf, tmOf, lo, pn, isUid, EQUIPMENT_DEFAULT } from "./common.js";

const first = (v) => (Array.isArray(v) ? v[0] : v);
export const refuse = (code) => {
  throw Object.assign(new Error(code), { code });
};
const codeOf = (c) => (c && c.value && c.scheme ? { codeValue: String(c.value), codingSchemeDesignator: String(c.scheme), codeMeaning: lo(c.meaning) || String(c.value) } : undefined);
const hex = (rgb) => `#${rgb.map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0")).join("")}`;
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
function labelsOf(model, plane, numbers) {
  const { rows, columns } = model.grid.planes[plane];
  const out = numbers.length > 255 ? new Uint16Array(rows * columns) : new Uint8Array(rows * columns);
  for (const [slot, number] of numbers) {
    const mask = model.maskOf(slot, plane);
    if (!mask) continue;
    for (let i = 0; i < mask.length; i++) {
      if (!mask[i]) continue;
      if (out[i]) refuse("seg_overlap");
      out[i] = number;
    }
  }
  return new Uint8Array(out.buffer);
}

// What an object of either kind has beside its own: when it was made, which of the reader's segmentations it is, and what it is a copy of.
export function markOf(dataset, { facts, model, user, by, supersedes = [], empty = false, sum = "", copyOf = null, when }) {
  for (const tag of ["00020001", "00020002", "00020003"]) delete dataset[tag]; // the writer's
  dataset["00080023"] = el("DA", daOf(when, facts)); // ContentDate
  dataset["00080033"] = el("TM", tmOf(when, facts));
  privateMarker(dataset, {
    user: String(user || by || ""), set: `seg:${model.id}`, supersedes: [...new Set(supersedes.filter(isUid))], savedAt: when.toISOString(), empty, sum,
  });
  if (copyOf && isUid(copyOf.sop) && isUid(copyOf.sopClass)) {
    // The one that it is a copy of, which stays as it is.
    dataset["0008114A"] = seq({ ...sopRefItem(copyOf), "0040A170": seq(code("121322", "DCM", "Source image for image processing operation")) });
  }
}

export function buildSegmentation({ facts, metadata, model, title, headerOf, by, user, supersedes = [], now, seriesInstanceUid: series, number = 0, empty = false, sum = "", copyOf = null }) {
  if (!facts || !facts.studyUid) throw new Error("source has no StudyInstanceUID");
  const when = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const { grid } = model;
  if (grid.kind === "slide") refuse("seg_slide");
  const type = empty ? "binary" : model.encoding;
  const isLabels = type === "labelmap";
  const numbers = model.segments.map((s, i) => [s.slot, i + 1]);
  const segments = model.segments.length ? model.segments.map((s, i) => segmentOf(s, i + 1)) : [{ number: 1, label: "Tissue", category: TISSUE, type: TISSUE, algorithmType: "MANUAL" }];

  const found = []; // [segment's number, slot, plane of the model]
  if (!empty) for (const [slot, n] of numbers) for (const plane of planesWith(model, slot)) found.push([n, slot, plane]);
  const used = [...new Set(found.map(([, , plane]) => plane))].sort((a, b) => a - b);
  if (!used.length) used.push(0);
  const planes = used.map((plane) => grid.planes[plane]);
  const { sources, indexOf } = imagesOf(planes, headerOf, facts);
  if (!sources.length) refuse("not_in_study");
  const isPlaned = grid.kind === "planes";
  const at = new Map(used.map((plane, i) => [plane, i]));
  const frames = isLabels || empty ? used.map((plane) => ({ plane })) : found.map(([n, slot, plane]) => ({ segment: n, slot, plane }));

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
    rows: planes[0].rows, columns: planes[0].columns,
    segments,
    planes: planes.map(({ sources: [source], geometry }) => ({
      ...(source ? { source: indexOf(source.sop), sourceFrame: source.frame } : {}),
      ...(isPlaned ? { position: geometry.position, orientation: [...geometry.row, ...geometry.column] } : {}),
    })),
    frames: { plane: frames.map((f) => at.get(f.plane)), ...(isLabels ? {} : { segment: frames.map((f) => f.segment || 1) }) },
    ...(isLabels && segments.length > 255 ? { bytesPerPixel: 2 } : {}),
    ...(type === "fractional" ? { fractionalType: "PROBABILITY", maxFractionalValue: 255 } : {}),
    ...(isPlaned ? { frameOfReferenceUid: grid.frameOfReference, pixelSpacing: planes[0].geometry.spacing } : {}),
    ...(isPlaned && grid.stepMm > 0 ? { spacingBetweenSlices: grid.stepMm, sliceThickness: Number(sources[0].SliceThickness) || grid.stepMm } : {}),
    ...(grid.isOfImages ? { spatialLocationsPreserved: true } : {}),
    attributes: dataset,
  };
  const data = (i) => {
    const { plane, slot } = frames[i];
    if (empty) return new Uint8Array(planes[0].rows * planes[0].columns);
    return isLabels ? labelsOf(model, plane, numbers) : model.maskOf(slot, plane, { fraction: type === "fractional" });
  };
  return { kind: "seg", dataset, spec, sources, data, sopInstanceUid, seriesInstanceUid };
}

export function planesWith(model, slot) {
  const layer = model.layerOf(slot);
  if (!layer) return [];
  const planes = layer.fraction ? [...layer.planes.keys()].filter((plane) => model.maskOf(slot, plane, { fraction: true })) : [...model.pixelsByPlane(slot).keys()];
  return planes.sort((a, b) => a - b);
}

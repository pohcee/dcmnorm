// Parametric maps that code made (src/viewer/parametric-map-own.js) as DICOM Parametric Maps of 32 bit floats (dcmnorm-wasm's writeParametricMap, through encode.js).
//
//   buildParametricMap({facts, metadata, model, title, headerOf, by, user, supersedes, now, seriesInstanceUid?, number?, empty?, sum?})
//     -> {kind: "pm", dataset, spec, sources, data, sopInstanceUid, seriesInstanceUid}
//
// As buildSegmentation (seg.js), but the marker's set is "pm:<model.id>". The values are stored as they are, with slope 1 and intercept 0. What made them is equipment that
// contributed to the object (C.12.1.1.5): the name and the version that code gave. A tombstone has one frame, without a value; when none of the images is left, it names none.
import { SOP_CLASS, SERIES, el, seq, codeSeq, baseDataset, randomUid, seriesUidFor, nextInstanceNumber, lo, pn, isUid, EQUIPMENT_DEFAULT } from "./common.js";
import { refuse, imagesOf, markOf, isWithoutImages, gridOfNone, OF_SLIDE } from "./seg.js";

export function buildParametricMap({ facts, metadata, model, title, headerOf, by, user, supersedes = [], now, seriesInstanceUid: series, number = 0, empty = false, sum = "" }) {
  if (!facts || !facts.studyUid) throw new Error("source has no StudyInstanceUID");
  const when = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const { made } = model;
  const isAlone = isWithoutImages({ empty, model, headerOf, supersedes });
  const grid = isAlone ? gridOfNone(model.grid) : model.grid;
  const isSlide = grid.kind === "slide";
  const isPlaned = grid.kind === "planes";
  if (isSlide && !grid.planes[0].spacing) refuse("seg_slide");
  // Of a tombstone any image that is still there.
  const isHere = ({ plane }) => grid.planes[plane].sources.some(({ sop }) => headerOf(sop));
  const frames = isAlone ? [{ plane: 0 }] : empty ? [made.frames.find(isHere) || made.frames[0]] : made.frames;
  const used = [...new Set(frames.map((f) => f.plane))].sort((a, b) => a - b);
  const planes = used.map((plane) => grid.planes[plane]);
  const { sources, indexOf } = imagesOf(planes, headerOf, facts);
  if (!sources.length && !isAlone) refuse("not_in_study");
  if (isSlide) {
    const header = headerOf(sources[0].SOPInstanceUID);
    for (const name of OF_SLIDE) if (header[name] != null) sources[0][name] = header[name];
  }

  const sopInstanceUid = randomUid();
  const seriesInstanceUid = series || seriesUidFor(metadata, "pm", SOP_CLASS.PM) || randomUid();
  const instanceNumber = nextInstanceNumber(metadata, seriesInstanceUid) + number;
  const dataset = baseDataset({ facts, sopClass: SOP_CLASS.PM, sopInstanceUid, seriesInstanceUid, series: SERIES.pm, instanceNumber, now: when });
  markOf(dataset, { facts, model, prefix: "pm:", user, by, supersedes, empty, sum, when });
  const { name, version } = made.source || {};
  if (name) {
    dataset["0018A001"] = seq({
      "00080070": el("LO", lo(name)), "00081090": el("LO", lo(name)), ...(version ? { "00181020": el("LO", lo(version)) } : {}),
      "0040A170": codeSeq("109102", "DCM", "Processing Equipment"),
    });
  }
  const { matrix } = grid;
  const { name: quantityName, quantity, unit, range } = made.info;
  const spec = {
    layout: grid.kind, sopInstanceUid, seriesInstanceUid, studyInstanceUid: facts.studyUid,
    seriesNumber: SERIES.pm.number, seriesDescription: SERIES.pm.description, instanceNumber,
    contentLabel: "PARAMETRIC_MAP", contentDescription: lo(title), ...(pn(by) ? { contentCreator: pn(by) } : {}),
    manufacturer: EQUIPMENT_DEFAULT.manufacturer, manufacturerModelName: EQUIPMENT_DEFAULT.model,
    rows: isAlone ? planes[0].rows : made.size.rows, columns: isAlone ? planes[0].columns : made.size.columns,
    maps: [{ name: quantityName, quantity, unit, range: range || null, frames: frames.map((_, i) => i) }],
    planes: isSlide ? planes.map(() => ({})) : planes.map(({ sources: [source], geometry }) => ({
      ...(source ? { source: indexOf(source.sop), sourceFrame: source.frame } : {}),
      ...(isPlaned ? { position: geometry.position, orientation: [...geometry.row, ...geometry.column] } : {}),
    })),
    frames: { plane: frames.map((f) => used.indexOf(f.plane)), ...(isSlide ? { column: frames.map((f) => f.x), row: frames.map((f) => f.y) } : {}) },
    ...(isSlide ? {
      totalPixelMatrix: { columns: matrix.columns, rows: matrix.rows, origin: matrix.origin || [0, 0], orientation: matrix.orientation || [0, -1, 0, -1, 0, 0] }, pixelSpacing: grid.planes[0].spacing,
      frameOfReferenceUid: isUid(grid.frameOfReference) ? grid.frameOfReference : randomUid(),
    } : {}),
    ...(isPlaned ? { frameOfReferenceUid: grid.frameOfReference, pixelSpacing: planes[0].geometry.spacing } : {}),
    ...(isPlaned && grid.stepMm > 0 ? { spacingBetweenSlices: grid.stepMm, sliceThickness: Number(sources[0].SliceThickness) || grid.stepMm } : {}),
    ...(!isSlide && !isAlone && planes[0].rows === sources[0].Rows && planes[0].columns === sources[0].Columns ? { spatialLocationsPreserved: true } : {}),
    attributes: dataset,
  };
  const data = (i) => (empty ? new Float32Array(spec.rows * spec.columns).fill(NaN) : made.values[i]);
  return { kind: "pm", dataset, spec, sources, data, sopInstanceUid, seriesInstanceUid };
}

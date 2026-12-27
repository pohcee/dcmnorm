// Shapes of the reader's own on a slide as Microscopy Bulk Simple Annotations (dcmnorm-wasm's writeAnnotations, through encode.js): a group for each
// segment that has any, in the total pixel matrix of the level that they were drawn on.
//
//   buildAnnotations(the same as buildSegmentation, seg.js) -> {kind: "ann", dataset, spec, sources, shapes, sopInstanceUid, seriesInstanceUid}
//     shapes: {points, offsets}
//
// The marker is that of a SEG ("seg:<model.id>"). Annotations can't be of nothing, so a tombstone is a SEG (segmentation-part.js).
import { SOP_CLASS, SERIES, baseDataset, randomUid, seriesUidFor, nextInstanceNumber, lo, pn, isUid, EQUIPMENT_DEFAULT } from "./common.js";
import { segmentOf, imagesOf, markOf, refuse, OF_SLIDE } from "./seg.js";

const codeOf = (c) => (c && c.value && c.scheme ? { codeValue: String(c.value), codingSchemeDesignator: String(c.scheme), codeMeaning: lo(c.meaning) || String(c.value) } : null);

export function buildAnnotations(given) {
  const { facts, metadata, model, title, headerOf, by, now, seriesInstanceUid: series, number = 0 } = given;
  if (!facts || !facts.studyUid) throw new Error("source has no StudyInstanceUID");
  const when = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const { sources } = imagesOf(model.grid.planes, headerOf, facts);
  if (!sources.length) refuse("not_in_study");
  const [source] = sources;
  const header = headerOf(source.SOPInstanceUID);
  for (const name of [...OF_SLIDE, "TotalPixelMatrixColumns", "TotalPixelMatrixRows"]) if (header[name] != null) source[name] = header[name];
  const flats = model.segments.map((segment) => ({ segment, flat: model.flat(segment.slot) })).filter(({ flat }) => flat && flat.offsets.length > 1);
  if (!flats.length) throw new Error("there are no shapes");
  const points = new (flats.some(({ flat }) => flat.points instanceof Float64Array) ? Float64Array : Float32Array)(flats.reduce((n, { flat }) => n + flat.points.length, 0));
  const offsets = new Uint32Array(flats.reduce((n, { flat }) => n + flat.offsets.length - 1, 1));
  let [at, shape] = [0, 0];
  const groups = flats.map(({ segment, flat }, i) => {
    points.set(flat.points, 2 * at);
    for (let k = 1; k < flat.offsets.length; k++) offsets[++shape] = at + flat.offsets[k];
    at += flat.points.length / 2;
    const { trackingUid, trackingId, number: _, ...words } = segmentOf(segment, i + 1); // eslint-disable-line no-unused-vars
    return {
      ...words, ...(isUid(segment.uid) ? { uid: segment.uid } : {}), graphicType: flat.type, shapes: flat.offsets.length - 1,
      measurements: flat.measurements.filter((m) => codeOf(m.type) && codeOf(m.unit)).map((m) => ({ type: codeOf(m.type), unit: codeOf(m.unit), values: Array.from(m.values, (v) => (Number.isFinite(v) ? v : null)), shapes: null })),
    };
  });
  const sopInstanceUid = randomUid();
  const seriesInstanceUid = series || seriesUidFor(metadata, "seg", SOP_CLASS.ANN) || randomUid();
  const instanceNumber = nextInstanceNumber(metadata, seriesInstanceUid) + number;
  const dataset = baseDataset({ facts, sopClass: SOP_CLASS.ANN, sopInstanceUid, seriesInstanceUid, series: SERIES.ann, instanceNumber, now: when });
  markOf(dataset, { ...given, when });
  const spec = {
    sopInstanceUid, seriesInstanceUid, studyInstanceUid: facts.studyUid, seriesNumber: SERIES.ann.number, seriesDescription: SERIES.ann.description, instanceNumber,
    contentLabel: "ANNOTATIONS", contentDescription: lo(title), ...(pn(by) ? { contentCreator: pn(by) } : {}),
    manufacturer: EQUIPMENT_DEFAULT.manufacturer, manufacturerModelName: EQUIPMENT_DEFAULT.model, dimensions: 2, pixelOrigin: "VOLUME", groups,
    attributes: dataset,
  };
  return { kind: "ann", dataset, spec, sources, shapes: { points, offsets }, sopInstanceUid, seriesInstanceUid };
}

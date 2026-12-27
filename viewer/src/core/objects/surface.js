// Surfaces of the reader's own as a DICOM Surface Segmentation (dcmnorm-wasm's writeSurfaceSegmentation, through encode.js): a segment for each that has any.
//
//   buildSurfaces(the same as buildSegmentation, seg.js) -> {kind: "surface", dataset, spec, sources, surfaces, sopInstanceUid, seriesInstanceUid}
//     surfaces: {points, triangles}, one after the other
//
// The marker is that of a SEG ("seg:<model.id>"). A segment needs a surface, so a tombstone is a SEG (segmentation-part.js).
import { SOP_CLASS, SERIES, baseDataset, randomUid, seriesUidFor, nextInstanceNumber, lo, pn, isUid, EQUIPMENT_DEFAULT } from "./common.js";
import { segmentOf, imagesOf, markOf, refuse } from "./seg.js";

export function buildSurfaces(given) {
  const { facts, metadata, model, title, headerOf, by, now, seriesInstanceUid: series, number = 0 } = given;
  if (!facts || !facts.studyUid) throw new Error("source has no StudyInstanceUID");
  const when = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const { sources } = imagesOf(model.grid.planes, headerOf, facts);
  if (!sources.length || !isUid(model.grid.frameOfReference)) refuse("not_in_study");
  const segments = model.segments.filter((s) => model.meshesOf(s.slot).length);
  if (!segments.length) throw new Error("there are no surfaces");
  const all = segments.flatMap((s, i) => model.meshesOf(s.slot).map((mesh) => ({ mesh, segment: i + 1, opacity: s.opacity })));
  const points = new Float32Array(all.reduce((n, { mesh }) => n + mesh.points.length, 0));
  const triangles = new Uint32Array(all.reduce((n, { mesh }) => n + mesh.triangles.length, 0));
  let [p, t] = [0, 0];
  const surfaces = all.map(({ mesh, segment, opacity }) => {
    points.set(mesh.points, p);
    for (const i of mesh.triangles) triangles[t++] = i + p / 3;
    p += mesh.points.length;
    return {
      segment, points: mesh.points.length / 3, triangles: mesh.triangles.length / 3, opacity,
      ...Object.fromEntries(["processing", "algorithmName", "algorithmVersion", "algorithmFamily", "comments"].filter((k) => mesh[k]).map((k) => [k, mesh[k]])),
    };
  });
  const sopInstanceUid = randomUid();
  const seriesInstanceUid = series || seriesUidFor(metadata, "seg", SOP_CLASS.SURFACE) || randomUid();
  const instanceNumber = nextInstanceNumber(metadata, seriesInstanceUid) + number;
  const dataset = baseDataset({ facts, sopClass: SOP_CLASS.SURFACE, sopInstanceUid, seriesInstanceUid, series: SERIES.surface, instanceNumber, now: when });
  markOf(dataset, { ...given, when });
  const spec = {
    sopInstanceUid, seriesInstanceUid, studyInstanceUid: facts.studyUid, frameOfReferenceUid: model.grid.frameOfReference,
    seriesNumber: SERIES.surface.number, seriesDescription: SERIES.surface.description, instanceNumber,
    contentLabel: "SURFACES", contentDescription: lo(title), ...(pn(by) ? { contentCreator: pn(by) } : {}),
    manufacturer: EQUIPMENT_DEFAULT.manufacturer, manufacturerModelName: EQUIPMENT_DEFAULT.model,
    segments: segments.map((s, i) => segmentOf(s, i + 1)), surfaces, attributes: dataset,
  };
  return { kind: "surface", dataset, spec, sources, surfaces: { points, triangles }, sopInstanceUid, seriesInstanceUid };
}

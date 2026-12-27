// Segmentations of the reader's own as an RT Structure Set (dcmnorm-wasm's writeStructureSet, through encode.js): a contour for each piece of a
// segment on each image, along the edges of its pixels.
//
//   buildStructureSet(the same as buildSegmentation, seg.js) -> {kind: "rtstruct", dataset, spec, sources, trace, sopInstanceUid, seriesInstanceUid}
//     trace(wasm) -> {roi, source, sourceFrame (of each contour), points, offsets}
//
// A hole goes into the line around it, by a channel without a width: files with contours inside each other are read in more than one way. The marker is
// that of a SEG ("seg:<model.id>"), so one can take the place of the other. A tombstone has its regions, without contours.
import { SOP_CLASS, SERIES, baseDataset, randomUid, seriesUidFor, nextInstanceNumber, lo, pn, EQUIPMENT_DEFAULT } from "./common.js";
import { cropOf } from "../decode/segmentation-ops.js";
import { segmentOf, imagesOf, planesWith, markOf, refuse } from "./seg.js";

export function buildStructureSet(given) {
  const { facts, metadata, model, title, headerOf, by, now, seriesInstanceUid: series, number = 0, empty = false } = given;
  if (!facts || !facts.studyUid) throw new Error("source has no StudyInstanceUID");
  const when = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const { grid } = model;
  if (grid.kind !== "planes" || !grid.frameOfReference) refuse("seg_no_place");
  const { sources, indexOf } = imagesOf(grid.planes, headerOf, facts);
  if (!sources.length) refuse("not_in_study");
  const sopInstanceUid = randomUid();
  const seriesInstanceUid = series || seriesUidFor(metadata, "seg", SOP_CLASS.RTSTRUCT) || randomUid();
  const instanceNumber = nextInstanceNumber(metadata, seriesInstanceUid) + number;
  const dataset = baseDataset({ facts, sopClass: SOP_CLASS.RTSTRUCT, sopInstanceUid, seriesInstanceUid, series: SERIES.rtstruct, instanceNumber, now: when });
  markOf(dataset, { ...given, when });
  const rois = model.segments.map((s, i) => ({ ...segmentOf(s, i + 1), ...(s.interpretedType ? { interpretedType: s.interpretedType } : {}) }));
  const spec = {
    sopInstanceUid, seriesInstanceUid, studyInstanceUid: facts.studyUid, seriesNumber: SERIES.rtstruct.number, seriesDescription: SERIES.rtstruct.description, instanceNumber,
    contentLabel: "CONTOURS", structureSetName: lo(title), contentDescription: lo(title), ...(pn(by) ? { contentCreator: pn(by) } : {}),
    manufacturer: EQUIPMENT_DEFAULT.manufacturer, manufacturerModelName: EQUIPMENT_DEFAULT.model, frameOfReferenceUid: grid.frameOfReference,
    rois: rois.length ? rois : [segmentOf({}, 1)],
    attributes: dataset,
  };
  const trace = (wasm) => {
    const contours = { roi: [], source: [], sourceFrame: [] };
    const parts = [];
    model.segments.forEach(({ slot }, i) => {
      for (const plane of empty ? [] : planesWith(model, slot)) {
        const { rows, columns, geometry: g, sources: [source] } = grid.planes[plane];
        const crop = cropOf(model.maskOf(slot, plane), columns, rows);
        const outlines = wasm.maskToContours(crop.data, crop.w, crop.h);
        const { points, offsets } = wasm.joinHoles(outlines.points, outlines.offsets, outlines.parents);
        for (let line = 0; line + 1 < offsets.length; line++) {
          const out = new Float64Array(3 * (offsets[line + 1] - offsets[line]));
          for (let p = offsets[line], at = 0; p < offsets[line + 1]; p++) {
            const x = (points[2 * p] + crop.x - 0.5) * g.spacing[1];
            const y = (points[2 * p + 1] + crop.y - 0.5) * g.spacing[0];
            for (let k = 0; k < 3; k++) out[at++] = g.position[k] + x * g.row[k] + y * g.column[k];
          }
          parts.push(out);
          contours.roi.push(i + 1);
          contours.source.push(source ? indexOf(source.sop) : -1);
          contours.sourceFrame.push(source ? source.frame : 0);
        }
      }
    });
    const offsets = new Uint32Array(parts.length + 1);
    parts.forEach((p, i) => (offsets[i + 1] = offsets[i] + p.length / 3));
    const points = new Float64Array(3 * offsets[parts.length]);
    parts.forEach((p, i) => points.set(p, 3 * offsets[i]));
    return { contours, points, offsets };
  };
  return { kind: "rtstruct", dataset, spec, sources, trace, sopInstanceUid, seriesInstanceUid };
}

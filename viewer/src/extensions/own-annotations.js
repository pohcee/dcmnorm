// The annotations that an extension has itself (docs/viewer.md "Extensions", annotations.add and tools.use): shapes on the
// images with a label of the extension's. They are records of the viewer's measurements (src/viewer/measurements.js) with
// `extension`, its id, and `label`. The reader moves and deletes them as their own; the extension keeps them: they are in no
// draft and no save (measurement-save.js ownRecords), and leaving the study doesn't ask about them.
//
//   readAnnotation(given), readChange(given), readLabel(given)   what an extension gave, checked; throws a TypeError
//   createOwnAnnotations({ DV, live, allowed }) -> { annotate, change, remove, use, release, tool }
//     annotate(extension, annotation) -> its id, or null: the image isn't in the open study
//     change(extension, id, change), remove(extension, id) -> whether there was one of this extension's
//     use(extension, tool, label, { keep })     the left button draws `tool` with `label`, in every pane, until the reader takes another
//                                     tool; null gives it back. -> whether the active pane has it now
//     tool()                          { tool, extension?, label? } of the active pane, or null

/** The shapes, and how many points each is made of: [least, most]. A box and an ellipse: two opposite corners. */
export const SHAPES = Object.freeze({
  length: [2, 2],
  angle: [3, 3],
  cobb: [4, 4],
  rect: [2, 2],
  ellipse: [2, 2],
  freehand: [3, 500],
  polygon: [3, 500],
  arrow: [2, 2],
});

function need(right, what) {
  if (!right) throw new TypeError(what);
}
const isText = (value) => typeof value === "string" && value.trim() !== "";

export function readLabel(given) {
  if (given === undefined || given === null) return null;
  const { id, name, color, dashed, values } = given;
  need(isText(name), "a label's name must be text");
  need(id === undefined || isText(id), "a label's id must be text");
  need(color === undefined || /^#[0-9a-f]{6}$/i.test(color), 'a label\'s color must be written as "#rrggbb"');
  return {
    ...(id === undefined ? {} : { id }),
    name: name.trim().slice(0, 64),
    ...(color ? { color: color.toLowerCase() } : {}),
    ...(dashed ? { dashed: true } : {}),
    ...(values === false ? { values: false } : {}),
  };
}

function readPoints(points, type) {
  const isPoint = (p) => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite);
  need(Array.isArray(points) && points.every(isPoint), "an annotation's points must be [[column, row], ...]");
  const [least, most] = SHAPES[type];
  need(points.length >= least && points.length <= most, `an annotation "${type}" has ${least === most ? least : `${least} to ${most}`} points, not ${points.length}`);
  return points.map(([x, y]) => [x, y]);
}

export function readAnnotation(given) {
  need(given && typeof given === "object", "an annotation must be an object");
  const { id, type, sop, frame, points, label, readOnly } = given;
  need(Object.hasOwn(SHAPES, type), `an annotation's type must be one of ${Object.keys(SHAPES).join(", ")}`);
  need(isText(sop), "an annotation's sop must be the SOP Instance UID of its image");
  need(id === undefined || isText(id), "an annotation's id must be text");
  need(frame === undefined || frame === null || (Number.isInteger(frame) && frame >= 1), "an annotation's frame counts from 1");
  return { id, type, sop, frame: frame || 1, points: readPoints(points, type), label: readLabel(label), readOnly: !!readOnly };
}

export function readChange(given) {
  need(given && typeof given === "object", "an object must be given");
  const { points, label } = given;
  if (points !== undefined) need(Array.isArray(points), "an annotation's points must be [[column, row], ...]");
  return { ...(points === undefined ? {} : { points }), ...(label === undefined ? {} : { label: readLabel(label) }) };
}

export function createOwnAnnotations({ DV, live, allowed }) {
  const M = () => globalThis.DVMeasurements;
  const records = () => (live() && DV.studyStore ? DV.studyStore.getMeasurementStore() : null);
  const panes = () => (live() && DV.viewportGrid ? DV.viewportGrid.controllers : []);

  // The open study's image with this SOP Instance UID: { entry, series, instance, slide }. Of a slide, its base level.
  function imageOf(sop) {
    const entry = live() ? DV.studyStore.getEntry(DV.getStudyUid()) : null;
    for (const series of (entry && entry.seriesList) || []) {
      const base = series.slide && series.slide.levels && series.slide.levels[0];
      if (base && base.sopInstanceUID === sop) return { entry, series, instance: base, slide: true };
      if (series.slide) continue;
      const instance = DV.getSeriesImageInstances(series).find((i) => i.sopInstanceUID === sop);
      if (instance) return { entry, series, instance, slide: false };
    }
    return null;
  }

  function calibration(metadata, slide, frameIndex, points) {
    const cal = M().resolveCalibration(metadata, { frameIndex, points });
    if (!slide) return cal;
    return cal.calibrated ? { rowMm: cal.rowMm, colMm: cal.colMm, calibrated: true, source: "slide" } : null;
  }
  const headerOf = ({ entry, instance }) => DV.findInstanceMetadataInStudy(entry.metadata, instance.seriesInstanceUID, instance.sopInstanceUID) || {};

  function annotate(extension, given) {
    const store = records();
    const image = store && allowed("measure") ? imageOf(given.sop) : null;
    if (!image) return null;
    const { entry, series, instance, slide } = image;
    const frameCount = slide ? 1 : DV.getFrameCountForInstance(instance);
    if (given.frame > frameCount) return null;
    if (given.id && store.get(given.id)) throw new Error(`there is an annotation "${given.id}" already`);
    const metadata = headerOf(image);
    const frameIndex = given.frame - 1;
    DV.viewerConfig.drawsForExtension();
    const record = store.add({
      id: given.id,
      type: given.type,
      studyUid: entry.studyInstanceUID,
      seriesUid: instance.seriesInstanceUID,
      seriesNumber: series.seriesNumber,
      modality: slide ? "SM" : String(instance.modality || series.modality || "").trim().toUpperCase(),
      space: slide ? "slide" : "image",
      sopUid: instance.sopInstanceUID,
      sopClass: instance.sopClassUID,
      frameIndex,
      ...(slide ? { uid: M().newTrackingUid() } : { frameCount, instanceNumber: instance.InstanceNumber }),
      points: given.points,
      text: "",
      view: null,
      cal: calibration(metadata, slide, frameIndex, given.points),
      stats: null,
      statsState: null,
      statsSig: null,
      geom: 1,
      extension,
      label: given.label,
      ...(given.readOnly ? { readOnly: true } : {}),
    });
    return record.id;
  }

  const ownOf = (extension, id) => {
    const record = records() && typeof id === "string" ? records().get(id) : null;
    return record && record.extension === extension ? record : null;
  };

  function change(extension, id, { points, label }) {
    const record = ownOf(extension, id);
    if (!record) return false;
    const patch = label === undefined ? {} : { label };
    if (points !== undefined) {
      const image = record.space === "patient" ? null : imageOf(record.sopUid);
      if (!image) return false;
      const read = readPoints(points, record.type);
      const cal = calibration(headerOf(image), image.slide, record.frameIndex || 0, read);
      Object.assign(patch, { points: read, cal, geom: (record.geom || 0) + 1, stats: null, statsSig: null, statsState: null });
    }
    records().update(id, patch);
    return true;
  }

  function remove(extension, id) {
    if (!ownOf(extension, id)) return false;
    for (const { measureOverlay } of panes()) if (measureOverlay && measureOverlay.selectedId === id) measureOverlay.selectedId = null;
    return records().remove(id);
  }

  function giveBack(extension) {
    const pen = DV.viewerConfig.pen();
    if (!pen || pen.extension !== extension) return;
    DV.viewerConfig.setPen(null);
    DV.eachPane(panes(), "the tool", (c) => {
      if (c.viewerToolMode === pen.mode) c.setViewerToolMode(c.getDefaultToolMode());
    });
  }

  function use(extension, name, label, { keep = true } = {}) {
    if (!live()) return false;
    if (name === null) {
      giveBack(extension);
      return true;
    }
    const isSegment = name.startsWith("segment-");
    if (!allowed(isSegment ? "segment" : "measure")) return false;
    const mode = isSegment ? name : `measure-${name}`;
    if (isSegment && DV.viewerConfig.modeOff(mode)) return false;
    DV.viewerConfig.setPen({ extension, mode, label, keep });
    DV.eachPane(panes(), "the tool", (c) => {
      if (c._canUseMode(mode)) c.setViewerToolMode(mode);
    });
    const active = DV.viewportGrid.activeController;
    return !!active && active.viewerToolMode === mode;
  }

  function tool() {
    const active = live() && DV.viewportGrid ? DV.viewportGrid.activeController : null;
    const mode = active && active.viewerToolMode;
    if (!mode || mode === "browse") return null;
    const pen = DV.viewerConfig.pen();
    const isPen = !!pen && pen.mode === mode;
    return { tool: mode === "mpr-rotate" ? "rotate" : mode, ...(isPen ? { extension: pen.extension, ...(pen.label ? { label: pen.label } : {}) } : {}) };
  }

  return { annotate, change, remove, use, release: giveBack, tool };
}

/**
 * What an algorithm marked on a mammogram, over the image: Mammography CAD SRs of the study (PS3.16 TID 4000), in every pane.
 *
 * Reading: DV.cadMarks
 *   readReport(sr)     a report's header -> { sop, algorithm, marks, looked, images }
 *       marks:  [{ sop, frame (from 0; null: every frame), label, certainty (percent), algorithm, intent: "required" | "optional",
 *               shapes: [{ type, points }], center, isPart }]. One that is "not for presentation" is left out, and so is what is in it.
 *       looked: [{ what, isDone, algorithm, sops }]   each detection and analysis; sops: null when it names no image,
 *               and empty when it names one that the report doesn't list
 *       images: Map sop -> { orientation }   the images that the report is about
 *   reportsOf(metadata)   those of a study, without the ones that a later one replaces
 *   placeOf(header, sop, find)   how marks of image `sop` lie on the image with `header`: { flipX, flipY }, null when it isn't made
 *       from that image, "unknown" when it is and nothing says where a point of the one is on the other
 *   framesOf(header, sop, find)   which frame of image `sop` each frame of the image with `header` is: null when they are the same
 *       ones, a list of frames from 0, "unknown"
 *   resultsOf(study, header)   [{ report, looked, marks, hasUnplaced }] of one image, null when no report is about it. The marks have
 *       the frames of this image, and `place`. hasUnplaced: there are marks for it that nothing says the place of
 *
 * Marks are off until the reader turns them on, for the whole study (config.cadMarks: on from the start), so that the images can
 * be read first. Until then the icon over an image that a report is about says that there are results, and not what they are.
 */
(function (DV) {
const { t, tn } = typeof DVI18n !== "undefined" ? DVI18n : require("./i18n.js");

const CAD_SR = "1.2.840.10008.5.1.4.1.1.88.50";
const COLOR = "#4dd0e1";
const CENTER_RADIUS = 14; // screen pixels, of a mark that has only a centre
const POINT_RADIUS = 3;

// Codes of the scheme DCM.
const IMAGE_LIBRARY = "111028";
const SUMMARY = "111017";
const IMPRESSION = "111034";
const COMPOSITE = "111015";
const SINGLE = "111059";
const INTENT = "111056";
const INTENTS = { 111150: "required", 111151: "optional", 111152: "none" };
const CENTER = "111010";
const CERTAINTY = { [COMPOSITE]: "111011", [SINGLE]: "111012" };
const ORIENTATION = ["111044", "111043"]; // along a row, along a column
const SERIES_UID = "112002";
const PERFORMED = [
  { summary: "111064", done: "111063", failed: "111025", item: "111022" }, // detections
  { summary: "111065", done: "111062", failed: "111024", item: "111004" }, // analyses
];

const listOf = (v) => (Array.isArray(v) ? v : v == null ? [] : [v]);
const textOf = (v) => String(Array.isArray(v) ? v[0] ?? "" : v ?? "").trim();
const partsOf = (v) => (Array.isArray(v) ? v : String(v ?? "").split("\\")).map((x) => String(x).trim()).filter((x) => x !== "");
const numbersOf = (v) => partsOf(v).map(Number);
const codeIn = (sequence) => {
  const code = listOf(sequence)[0] || {};
  return { value: textOf(code.CodeValue) || textOf(code.LongCodeValue), meaning: textOf(code.CodeMeaning), scheme: textOf(code.CodingSchemeDesignator) };
};
// Of the scheme DCM alone: a vendor's code can have the same value and mean something else.
const nameOf = (item) => {
  const { value, scheme } = codeIn(item.ConceptNameCodeSequence);
  return scheme && scheme !== "DCM" ? "" : value;
};
const valueOf = (item) => codeIn(item && item.ConceptCodeSequence);
const children = (item) => listOf(item && item.ContentSequence);
const child = (item, name) => children(item).find((x) => nameOf(x) === name);
const typeOf = (item) => textOf(item && item.ValueType).toUpperCase();

function numberOf(item) {
  const text = textOf((listOf(item && item.MeasuredValueSequence)[0] || {}).NumericValue);
  return text !== "" && Number.isFinite(Number(text)) ? Number(text) : null;
}

function readReport(sr) {
  // The item that `item` stands for, when it names one by its place in the tree.
  const targetOf = (item) => {
    const path = numbersOf(item.ReferencedContentItemIdentifier);
    if (!path.length) return item;
    return path[0] === 1 ? path.slice(1).reduce((at, n) => at && children(at)[n - 1], sr) || null : null;
  };
  const imageOf = (item) => {
    const target = targetOf(item);
    const ref = typeOf(target) === "IMAGE" && listOf(target.ReferencedSOPSequence)[0];
    const sop = ref && textOf(ref.ReferencedSOPInstanceUID);
    if (!sop) return null;
    const frame = numbersOf(ref.ReferencedFrameNumber)[0];
    return { sop, frame: frame >= 1 ? frame - 1 : null };
  };
  const algorithmOf = (item) => ["111001", "111003"].map((name) => textOf((child(item, name) || {}).TextValue)).filter(Boolean).join(" ");

  const images = new Map();
  for (const entry of children(child(sr, IMAGE_LIBRARY))) {
    const image = imageOf(entry);
    if (!image || images.has(image.sop)) continue;
    const along = ORIENTATION.map((name) => textOf((child(entry, name) || {}).TextValue));
    images.set(image.sop, { orientation: along.every(Boolean) ? along : null });
  }

  const marks = [];
  const readFinding = (item, above) => {
    const kind = nameOf(item);
    const intent = INTENTS[valueOf(child(item, INTENT)).value] || above.intent;
    if (intent === "none") return;
    let place = null;
    let center = null;
    let hasOutline = false;
    const shapes = [];
    for (const one of children(item)) {
      const type = typeOf(targetOf(one) || one);
      if (type === "IMAGE") place = place || imageOf(one);
      if (type !== "SCOORD") continue;
      const of = children(one).map(imageOf).find(Boolean);
      const numbers = numbersOf(one.GraphicData);
      if (!of || !numbers.length || numbers.length % 2 || !numbers.every(Number.isFinite)) continue;
      place = place || of;
      if (place.sop !== of.sop || place.frame !== of.frame) continue;
      const points = Array.from({ length: numbers.length / 2 }, (_, i) => [numbers[2 * i], numbers[2 * i + 1]]);
      if (nameOf(one) === CENTER) center = points[0];
      else {
        shapes.push({ type: textOf(one.GraphicType).toUpperCase(), points });
        hasOutline = true;
      }
    }
    const algorithm = algorithmOf(item) || above.algorithm;
    const isMark = !!place && (!!center || hasOutline);
    if (isMark) {
      marks.push({ ...place, label: valueOf(item).meaning, certainty: numberOf(child(item, CERTAINTY[kind])), algorithm, intent, shapes, center, isPart: above.isMark });
    }
    // What a mark is made of, such as each calcification of a cluster, needs no words of its own.
    readFindings(item, { intent, algorithm, isMark: isMark || above.isMark });
  };
  const readFindings = (item, above) => {
    for (const one of children(item)) if ([COMPOSITE, SINGLE].includes(nameOf(one))) readFinding(one, above);
  };
  for (const impression of children(child(sr, SUMMARY)).filter((item) => nameOf(item) === IMPRESSION)) {
    const intent = INTENTS[valueOf(child(impression, INTENT)).value] || "required";
    if (intent !== "none") readFindings(impression, { intent, algorithm: algorithmOf(impression), isMark: false });
  }

  const seriesOf = new Map(); // series -> its images, by what the report says it is about
  for (const study of [...listOf(sr.CurrentRequestedProcedureEvidenceSequence), ...listOf(sr.PertinentOtherEvidenceSequence)]) {
    for (const series of listOf(study.ReferencedSeriesSequence)) {
      seriesOf.set(textOf(series.SeriesInstanceUID), listOf(series.ReferencedSOPSequence).map((ref) => textOf(ref.ReferencedSOPInstanceUID)));
    }
  }
  const looked = [];
  for (const names of PERFORMED) {
    for (const list of children(child(sr, names.summary))) {
      const isDone = nameOf(list) === names.done;
      if (!isDone && nameOf(list) !== names.failed) continue;
      for (const item of children(list).filter((x) => nameOf(x) === names.item)) {
        const sops = new Set();
        let isOfSome = false;
        for (const one of children(item)) {
          isOfSome = isOfSome || nameOf(one) === SERIES_UID || ["IMAGE", "SCOORD"].includes(typeOf(targetOf(one) || one));
          if (nameOf(one) === SERIES_UID) for (const sop of seriesOf.get(textOf(one.UID)) || []) sops.add(sop);
          const image = typeOf(one) === "SCOORD" ? children(one).map(imageOf).find(Boolean) : imageOf(one);
          if (image) sops.add(image.sop);
        }
        looked.push({ what: valueOf(item).meaning, isDone, algorithm: algorithmOf(item), sops: isOfSome ? sops : null });
      }
    }
  }
  for (const sop of [...marks.map((mark) => mark.sop), ...looked.flatMap(({ sops }) => [...(sops || [])])]) if (!images.has(sop)) images.set(sop, { orientation: null });
  const named = [...new Set([...looked, ...marks].map((x) => x.algorithm).filter(Boolean))];
  return { sop: textOf(sr.SOPInstanceUID), algorithms: named, marks, looked, images };
}

function reportsOf(metadata) {
  const all = listOf(metadata && metadata.series).flatMap((series) =>
    listOf(series.instances).filter((inst) => textOf(inst.SOPClassUID || series.SOPClassUID) === CAD_SR && Array.isArray(inst.ContentSequence)));
  const replaced = new Set(DV.supersededSopUids ? DV.supersededSopUids(metadata) : []);
  for (const sr of all) {
    for (const study of listOf(sr.PredecessorDocumentsSequence)) {
      for (const series of listOf(study.ReferencedSeriesSequence)) {
        for (const ref of listOf(series.ReferencedSOPSequence)) replaced.add(textOf(ref.ReferencedSOPInstanceUID));
      }
    }
  }
  return all.filter((sr) => !replaced.has(textOf(sr.SOPInstanceUID))).map(readReport);
}

// ---- the image that was analysed, and the one that is shown ----

const OPPOSITE = { L: "R", R: "L", A: "P", P: "A", H: "F", F: "H" };
// Patient directions such as "A" and "FL": 1 the same way, -1 the opposite one, 0 neither.
function alongEachOther(a, b) {
  const [x, y] = [a, b].map((v) => String(v).trim().toUpperCase());
  if (x && x === y) return 1;
  return x && x === [...y].map((letter) => OPPOSITE[letter] || "?").join("") ? -1 : 0;
}

// What has to be the same for a pixel of one image to be where the pixel of another is, when neither says so.
const GEOMETRY = [
  "ImagerPixelSpacing", "PixelSpacing", "ImagePositionPatient", "ImageOrientationPatient",
  "FieldOfViewOrigin", "FieldOfViewRotation", "FieldOfViewHorizontalFlip", "DetectorActiveOrigin",
];
const isAlike = (a, b, key) => {
  const [x, y] = [a, b].map((header) => partsOf(header[key]));
  return x.length === y.length && x.every((v, i) => v === y[i] || (Number.isFinite(Number(v)) && Number(v) === Number(y[i])));
};

// Algorithms read the image as the detector gave it ("for processing"); the one that people read is made from it.
function placeOf(header, sop, find, orientation = null) {
  if (textOf(header.SOPInstanceUID) === sop) return { flipX: false, flipY: false };
  const from = listOf(header.SourceImageSequence).find((item) => textOf(item.ReferencedSOPInstanceUID) === sop);
  if (!from) return null;
  const kept = textOf(from.SpatialLocationsPreserved).toUpperCase();
  if (kept === "YES") return { flipX: false, flipY: false };
  const source = find(sop);
  const isSameGrid = !!source && ["Rows", "Columns"].every((key) => Number(source[key]) > 0 && Number(source[key]) === Number(header[key]))
    && GEOMETRY.every((key) => isAlike(source, header, key));
  if (kept !== "REORIENTED_ONLY" && (kept || !isSameGrid)) return "unknown";
  const was = [from.PatientOrientation, source && source.PatientOrientation, orientation].map(partsOf).find((v) => v.length === 2);
  const is = partsOf(header.PatientOrientation);
  if (!was || is.length !== 2) return "unknown";
  const [x, y] = [alongEachOther(was[0], is[0]), alongEachOther(was[1], is[1])];
  return x && y ? { flipX: x < 0, flipY: y < 0 } : "unknown";
}

function framesOf(header, sop, find) {
  if (textOf(header.SOPInstanceUID) === sop) return null;
  const count = Number(textOf(header.NumberOfFrames)) || 1;
  const named = listOf(header.SourceImageSequence).filter((item) => textOf(item.ReferencedSOPInstanceUID) === sop).flatMap((item) => numbersOf(item.ReferencedFrameNumber));
  if (named.length) return named.length === count ? named.map((n) => n - 1) : "unknown";
  const source = find(sop);
  return source && (Number(textOf(source.NumberOfFrames)) || 1) === count ? null : "unknown";
}

// ---- a study's reports, and whether its marks are on ----

const read = new WeakMap(); // metadata -> { reports, find }
function studyOf(entry) {
  const metadata = entry && entry.metadata;
  if (!metadata) return null;
  if (!read.has(metadata)) {
    const headers = new Map();
    const find = (sop) => {
      if (!headers.size) for (const series of listOf(metadata.series)) for (const inst of listOf(series.instances)) headers.set(textOf(inst.SOPInstanceUID), inst);
      return headers.get(sop) || null;
    };
    let reports = [];
    try {
      reports = reportsOf(metadata);
    } catch (error) {
      console.error("[viewer] a CAD report can't be read", error);
    }
    read.set(metadata, { reports, find });
  }
  return read.get(metadata);
}

// Objects of a study that have other content by now, or are gone, while its metadata is still the old one: study entry -> their SOP UIDs.
const outdated = new WeakMap();
const isOutdated = (entry, ...sops) => outdated.has(entry) && sops.some((sop) => outdated.get(entry).has(sop));
function objectsReplaced(entry, sops) {
  outdated.set(entry, new Set([...(outdated.get(entry) || []), ...sops]));
}
function metadataRead(entry, isBehind) {
  const left = [...(outdated.get(entry) || [])].filter(isBehind);
  if (left.length) outdated.set(entry, new Set(left));
  else outdated.delete(entry);
}

const chosen = new WeakMap(); // study store -> Map study -> { marks, optional }
function choiceOf(controller) {
  const uid = controller.studyEntry && controller.studyEntry.studyInstanceUID;
  const of = chosen.get(controller.studyStore);
  const config = DV.viewerConfig && DV.viewerConfig.cadMarks ? DV.viewerConfig.cadMarks() : false;
  return { marks: !!config, optional: false, ...(of && of.get(uid)) };
}
function choose(controller, change) {
  const uid = controller.studyEntry && controller.studyEntry.studyInstanceUID;
  if (!chosen.has(controller.studyStore)) chosen.set(controller.studyStore, new Map());
  const of = chosen.get(controller.studyStore);
  of.set(uid, { ...of.get(uid), ...change });
  CadLayer.renderAll();
  if (DV.studyObjects) DV.studyObjects.changed();
}

// The image and those that it is made from.
const sopsOf = (header) => [...new Set([header.SOPInstanceUID, ...listOf(header.SourceImageSequence).map((item) => item.ReferencedSOPInstanceUID)].map(textOf))];

/** What the reports have of one image: null when none is about it. */
function resultsOf(study, header) {
  const results = [];
  const all = sopsOf(header);
  for (const report of study.reports) {
    // A report can be about the image and about the one it is made from, with marks on either.
    const sops = all.filter((sop) => report.images.has(sop));
    if (!sops.length) continue;
    const marks = [];
    let hasUnplaced = false;
    for (const sop of sops) {
      const place = placeOf(header, sop, study.find, report.images.get(sop).orientation);
      const frames = framesOf(header, sop, study.find);
      for (const mark of report.marks.filter((x) => x.sop === sop)) {
        // The only frame of an image needs no number to be found.
        const isWhole = mark.frame == null;
        if (place === "unknown" || (!isWhole && frames === "unknown")) hasUnplaced = true;
        else if (isWhole || !frames) marks.push({ ...mark, place });
        else frames.forEach((from, frame) => from === mark.frame && marks.push({ ...mark, frame, place }));
      }
    }
    results.push({ report, looked: report.looked.filter((x) => !x.sops || sops.some((sop) => x.sops.has(sop))), marks, hasUnplaced });
  }
  return results.length ? results : null;
}

/** The reports of a study that no later one replaces: their SOP Instance UIDs. */
const reportSopsOf = (entry) => new Set(((studyOf(entry) || {}).reports || []).map((report) => report.sop));

/** Whether the report `sop` is about the image with `header`. */
function isAbout(entry, sop, header) {
  const study = studyOf(entry);
  const all = study && study.reports.find((report) => report.sop === sop);
  return !!all && sopsOf(header).some((one) => all.images.has(one));
}

/** Whether the report has marks for that image that can't be placed on it. */
const isUnplaced = (entry, sop, header) => ((studyOf(entry) && resultsOf(studyOf(entry), header)) || []).some(({ report, hasUnplaced }) => report.sop === sop && hasUnplaced);

// ---- drawing ----

const ring = ([x, y], radius) => Array.from({ length: 24 }, (_, i) => [x + radius * Math.cos((i * Math.PI) / 12), y + radius * Math.sin((i * Math.PI) / 12)]);
const between = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];

// A shape's lines in the image's pixels, or its points alone.
function linesOf({ type, points }) {
  if (type === "CIRCLE" && points.length >= 2) {
    const [c, on] = points;
    return { pts: ring(c, Math.hypot(on[0] - c[0], on[1] - c[1])), closed: true };
  }
  if (type === "ELLIPSE" && points.length >= 4) {
    const c = between(points[0], points[1]);
    const [u, v] = [points[1], points[3]].map((p) => [p[0] - c[0], p[1] - c[1]]);
    return { pts: ring([0, 0], 1).map(([x, y]) => [c[0] + x * u[0] + y * v[0], c[1] + x * u[1] + y * v[1]]), closed: true };
  }
  if (type === "POLYLINE" && points.length >= 2) return { pts: points, closed: false };
  return null;
}

const wordsOf = (mark) => [mark.label || t("Mark"), ...(mark.certainty == null ? [] : [`${Number(mark.certainty.toFixed(1))}%`])].join(" · ");

/** The marks as measurements.js draws groups. project: image -> screen. */
function groupsOf(marks, { project, areaWidth = Infinity, says = () => [] }) {
  const { STYLE } = DVMeasurements;
  return marks.map((mark, i) => {
    const polys = [];
    for (const shape of mark.shapes) {
      const lines = linesOf(shape);
      if (lines) polys.push({ pts: lines.pts.map(project), closed: lines.closed });
      else for (const p of shape.points) polys.push({ pts: ring(project(p), POINT_RADIUS), closed: true });
    }
    if (!polys.length && mark.center) polys.push({ pts: ring(project(mark.center), mark.isPart ? POINT_RADIUS : CENTER_RADIUS), closed: true });
    const lines = mark.isPart ? [] : [wordsOf(mark), ...says(mark)];
    let label = null;
    if (lines.length) {
      let [least, most, top] = [Infinity, -Infinity, Infinity];
      for (const { pts } of polys) for (const [x, y] of pts) [least, most, top] = [Math.min(least, x), Math.max(most, x), Math.min(top, y)];
      const width = Math.max(...lines.map((line) => line.length)) * STYLE.fontSize * 0.6;
      const right = most + 8;
      const isLeft = right + width > areaWidth - 4 && least - 8 - width >= 4;
      label = { x: isLeft ? least - 8 : Math.max(4, Math.min(right, areaWidth - 4 - width)), y: Math.max(STYLE.lineHeight, top), anchor: isLeft ? "end" : "start", lines, baseline: "middle" };
    }
    return { id: `cad-${i}`, type: "cad", aria: [wordsOf(mark), mark.algorithm].filter(Boolean).join(", "), color: COLOR, dashed: mark.intent === "optional", polys, ticks: [], heads: [], label, handles: [] };
  });
}

class CadLayer {
  static all = new Set();
  static renderAll() {
    for (const layer of CadLayer.all) layer.render();
  }

  constructor(controller) {
    this.c = controller;
    this.svg = controller.$root.find(".viewer-cad-marks")[0];
    this.line = controller.$root.find(".hud-cad")[0];
    this._said = "";
    CadLayer.all.add(this);
  }

  destroy() {
    CadLayer.all.delete(this);
  }

  /** The images that the pane shows, with what the reports have of each: [{ ctx, results }]. */
  shown() {
    const entry = this.c.studyEntry;
    const study = studyOf(entry);
    if (!study || !study.reports.length || !this.c.measureOverlay) return [];
    // Without a report that is read again, nothing can be said of the results: not that there are none either.
    if (isOutdated(entry, ...study.reports.map((report) => report.sop))) return [];
    const isCurrent = ({ metadata }) => !isOutdated(entry, ...sopsOf(metadata));
    return this.c.measureOverlay._shownContexts().filter((ctx) => ctx.mode === "2d" && isCurrent(ctx)).map((ctx) => ({ ctx, results: resultsOf(study, ctx.metadata) }));
  }

  _marksOf({ ctx, results }, { optional }) {
    return (results || []).flatMap(({ marks }) => marks)
      .filter((mark) => (mark.frame == null || mark.frame === ctx.frameIndex) && (optional || mark.intent !== "optional"));
  }

  _groups(image, choice) {
    const { ctx } = image;
    const marks = this._marksOf(image, choice);
    if (!marks.length) return [];
    const hasSeveral = new Set(marks.map((mark) => mark.algorithm)).size > 1;
    return marks.flatMap((mark, i) => {
      const { place } = mark;
      const project = ([x, y]) => ctx.projection.toScreen([place.flipX ? ctx.imageWidth - x : x, place.flipY ? ctx.imageHeight - y : y]);
      const areaWidth = ctx.cell ? ctx.cell.x + ctx.cell.w : ctx.rect.width;
      return groupsOf([mark], { project, areaWidth, says: (m) => (hasSeveral && m.algorithm ? [m.algorithm] : []) }).map((g) => ({ ...g, id: `cad-${i}` }));
    });
  }

  render() {
    if (!this.svg) return;
    const images = this.shown();
    const choice = choiceOf(this.c);
    this._sayLine(images, choice);
    if (this.svg.firstChild) this.svg.replaceChildren();
    if (!choice.marks) return;
    for (const image of images) {
      const groups = this._groups(image, choice);
      if (!groups.length) continue;
      const { cell } = image.ctx;
      // A tile's own marks stay in it.
      const into = this.svg.ownerDocument.createElementNS("http://www.w3.org/2000/svg", cell ? "svg" : "g");
      if (cell) {
        const box = { x: cell.x, y: cell.y, width: cell.w, height: cell.h, viewBox: `${cell.x} ${cell.y} ${cell.w} ${cell.h}` };
        for (const [key, value] of Object.entries(box)) into.setAttribute(key, value);
      }
      DVMeasurements.drawGroupsSvg(into, groups, { showHandles: false });
      this.svg.appendChild(into);
    }
  }

  /** Over a saved picture, as on the screen. */
  drawToCanvas(ctx2d) {
    const choice = choiceOf(this.c);
    if (!choice.marks) return;
    for (const image of this.shown()) {
      const groups = this._groups(image, choice);
      if (!groups.length) continue;
      const { cell } = image.ctx;
      ctx2d.save();
      if (cell) {
        ctx2d.beginPath();
        ctx2d.rect(cell.x, cell.y, cell.w, cell.h);
        ctx2d.clip();
      }
      DVMeasurements.drawGroupsCanvas(ctx2d, groups);
      ctx2d.restore();
    }
  }

  // ---- words ----

  /** The pane's line: { text, tone, title }, or null. */
  lineOf(images, choice) {
    const about = images.filter(({ results }) => results);
    const title = t("Click: CAD results");
    if (!about.length) {
      // Beside images that were analysed, one that wasn't must not look like one where nothing was found.
      const isOther = choice.marks && images.length > 0 && images.every(({ ctx }) => ctx.modality === "MG");
      return isOther ? { text: t("CAD: this image wasn't analyzed"), tone: "muted", title } : null;
    }
    if (!choice.marks) return null; // there are some: the icons say so (study-objects.js), and turn them on
    const results = about.flatMap((image) => image.results);
    const marks = about.flatMap((image) => image.results.flatMap((one) => one.marks.filter((mark) => !mark.isPart).map((mark) => ({ mark, ctx: image.ctx }))));
    const wanted = marks.filter(({ mark }) => choice.optional || mark.intent !== "optional");
    const here = wanted.filter(({ mark, ctx }) => mark.frame == null || mark.frame === ctx.frameIndex).length;
    const isMissing = results.some((one) => one.hasUnplaced);
    const hidden = marks.length - wanted.length;
    const looked = results.flatMap((one) => one.looked);
    const failed = looked.filter((x) => !x.isDone);
    const said = [];
    if (isMissing) said.push(t("marks can't be placed on this version of the image"));
    const lost = [...new Set(failed.map((x) => x.what).filter(Boolean))];
    if (wanted.length) said.push(tn("{n} mark", "{n} marks", here));
    else if (!isMissing && !hidden) {
      if (!looked.length) said.push(t("this image wasn't analyzed"));
      else if (failed.length < looked.length) said.push(t("nothing marked"));
      else if (!lost.length) said.push(t("failed"));
    }
    if (wanted.length > here) said.push(tn("{n} on another frame", "{n} on other frames", wanted.length - here));
    if (hidden) said.push(tn("{n} optional mark hidden", "{n} optional marks hidden", hidden));
    if (lost.length) said.push(t("failed: {what}", { what: lost.join(", ") }));
    const by = [...new Set(results.flatMap(({ report }) => report.algorithms))];
    return { text: `CAD: ${said.join(" · ")}`, tone: isMissing || failed.length ? "warn" : "", title: [by.join(", "), title].filter(Boolean).join("\n") };
  }

  _sayLine(images, choice) {
    if (!this.line) return;
    const line = this.lineOf(images, choice);
    const key = line ? [line.text, line.tone, line.title].join("|") : "";
    if (key === this._said) return;
    this._said = key;
    this.line.classList.toggle("hidden", !line);
    this.line.textContent = line ? line.text : "";
    this.line.title = line ? line.title : "";
    this.line.dataset.tone = line ? line.tone : "";
    if (line) this.line.setAttribute("aria-label", `${line.text}. ${line.title}`);
  }
}

/** The pane's CAD menu (viewport-context-menu.js), or null: { items } in the shape of PaneFusion.menuState. */
function menuState(controller) {
  const layer = controller && controller.cadLayer;
  const images = layer ? layer.shown() : [];
  const choice = choiceOf(controller || {});
  if (!images.some(({ results }) => results) && !(layer && layer.lineOf(images, choice))) return null;
  const items = [{ id: "marks", label: t("Show CAD marks"), checkable: true, checked: choice.marks }];
  if (!choice.marks) return { items };
  const { reports } = studyOf(controller.studyEntry);
  if (reports.some((report) => report.marks.some((mark) => mark.intent === "optional"))) {
    items.push({ id: "optional", label: t("Optional marks too"), checkable: true, checked: choice.optional });
  }
  const image = images[0];
  if (images.length !== 1 || !image.results) return { items };
  const say = (id, label) => ({ id, label, disabled: true });
  image.results.forEach(({ report, looked }, i) => {
    items.push({ separator: true });
    if (report.algorithms.length) items.push(say(`by-${i}`, report.algorithms.join(", ")));
    const what = (isDone) => [...new Set(looked.filter((x) => x.isDone === isDone).map((x) => x.what).filter(Boolean))].join(", ");
    if (what(true)) items.push(say(`done-${i}`, t("Looked for: {what}", { what: what(true) })));
    if (what(false)) items.push(say(`failed-${i}`, t("Failed: {what}", { what: what(false) })));
  });
  // The frames that have marks, of an image with several.
  if (image.ctx.frameCount > 1 && !image.ctx.cell) {
    const marks = image.results.flatMap((one) => one.marks)
      .filter((mark) => mark.frame != null && mark.frame < image.ctx.frameCount && !mark.isPart && (choice.optional || mark.intent !== "optional"))
      .sort((a, b) => a.frame - b.frame);
    if (marks.length) items.push({ separator: true });
    marks.forEach((mark) => items.push({
      id: `frame:${mark.frame}`, label: t("{mark} · frame {frame}", { mark: wordsOf(mark), frame: mark.frame + 1 }), checkable: true, checked: mark.frame === image.ctx.frameIndex,
    }));
  }
  return { items };
}

function perform(id, controller) {
  const choice = choiceOf(controller);
  if (id === "marks") return choose(controller, { marks: !choice.marks });
  if (id === "optional") return choose(controller, { optional: !choice.optional });
  if (!id.startsWith("frame:")) return undefined;
  controller.stopMultiframePlayback();
  controller.selectedFrameIndex = Number(id.slice(6));
  controller.paintToolbar();
  controller._notifyLinkInteraction("scroll");
  return controller.renderCurrentSeriesImage();
}

if (DV.studyViews) {
  const follow = ({ grid, studyUid }) => DV.eachPane(grid.controllers, "CAD marks after a change of a study", (c) => {
    if (!c.studyEntry || c.studyEntry.studyInstanceUID !== studyUid || !c.cadLayer) return;
    read.delete(c.studyEntry.metadata);
    c.cadLayer.render();
  });
  const entryOf = ({ studyStore, studyUid }) => studyStore && studyStore.getEntry(studyUid);
  DV.studyViews.register({
    name: "CAD marks",
    shows: [".viewer-cad-marks", ".hud-cad"],
    replaced: (change) => {
      const entry = entryOf(change);
      if (entry) objectsReplaced(entry, change.sops);
      follow(change);
    },
    reread: (change) => {
      if (change.metadata) metadataRead(change.entry, (sop) => !!DV.studyArrival && DV.studyArrival.isBehind(change.studyUid, sop));
      follow(change);
    },
  });
}

DV.cadMarks = { readReport, reportsOf, placeOf, framesOf, resultsOf, reportSopsOf, isAbout, isUnplaced, isOn: (of) => choiceOf(of).marks, show: (of, marks) => choose(of, { marks: !!marks }), linesOf, groupsOf, menuState, perform, CadLayer };
if (typeof module !== "undefined" && module.exports) module.exports = DV.cadMarks;
})((globalThis.DV = globalThis.DV || {}));

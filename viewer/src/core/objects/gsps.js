// Measurement presentation states: the viewer's own 2D measurements as Grayscale Softcopy Presentation States (GSPS), and on
// colour images as Color Softcopy Presentation States (PS3.3 A.33.2), that any viewer draws, with
// the records themselves kept in the private block so this viewer re-opens them as editable measurements
// (src/viewer/measurement-save.js recordsFromMetadata).
//
//   planMeasurementGsps({facts, metadata, saveId, plan, by, user, now?}) -> {objects, skipped: [{id, reason}], later}
//   buildMeasurementGsps({...}) -> one object: {kind: "gsps", dataset, sopInstanceUid, seriesInstanceUid, imageSeriesUid}
//
// plan is the save plan (SeriesPlan): {[imageSeriesUid]: {measurements: RequestMeasurement[], supersedesSops: string[],
// emptyImages: EmptyImage[], supersedesIds?: {oldSop: record ids}}} with EmptyImage = {sop, sopClass, image} (image: measurement-save.js imageFacts) and
// RequestMeasurement = measurement-save.js toRequestMeasurement's output. One GSPS per image series per save, split further
// only when the series' images need different Modality LUTs or presentation LUT shapes, or some are in colour ("presentation
// groups"). A colour one has no Modality, VOI or Presentation LUT, but the ICC profile that it must have: sRGB's. A plan
// entry with no drawable measurements (none, or every one skipped) but earlier objects to supersede becomes a tombstone: it
// references `emptyImages` (a GSPS must reference images), has no graphic layer, an empty record list and a marker with
// `empty: true`.
//
// Every measurement is drawn on its own image (and frame) in PIXEL units (PS3.3 C.10.5: sub-pixel, (0,0) the top-left
// corner of the top-left pixel, (Columns,Rows) the bottom-right corner of the last; the viewer's 2D record points use the
// same convention, so they are written as they are) on the graphic layer "DV MEASUREMENTS": length/angle/arrow/rect/
// freehand as POLYLINE (closed shapes repeat the first point), ellipse as ELLIPSE (major axis end points first), Cobb as
// two POLYLINEs, plus a TEXT object with the value next to the shape; text annotations are TEXT only. The displayed area
// is the whole image in 1-based pixel indices (C.10.4: 1\1 to Columns\Rows).
// MPR measurements (no source image) get no presentation state: `skipped`, as is a measurement filed under
// another series' plan entry ("series_mismatch").
//
// A slide series' entry (`slide: true`, or measurements with space "slide") is no GSPS: its measurements and count points
// go into one slide SR (slide-sr.js buildSlideSr) per series per save, in the slide measurement series (common.js
// SERIES.slideSr), marker set "slide:<image series>"; with nothing left but objects to supersede, an empty one.
import {
  SOP_CLASS, SERIES, el, empty, seq, baseDataset, privateRecords, privateMarker, sopRefItem, lo, pn, cs, isUid,
  randomUid, seriesUidFor, nextInstanceNumber, st,
} from "./common.js";
import { buildSlideSr, slideMeasurementSkip, SLIDE_SET } from "./slide-sr.js";
import { srgbInputProfile } from "./srgb-profile.js";

export const MEASUREMENT_LAYER = "DV MEASUREMENTS";
export const MEASUREMENT_LABEL = "DV_MEASURE";
const LAYER_DESCRIPTION = "Measurements";
const RECORDS_VERSION = 1;
const POINTS_BY_TYPE = Object.freeze({ length: 2, angle: 3, cobb: 4, ellipse: 2, rect: 2, arrow: 2, text: 1 });

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : null);
const fl = (v) => Math.round(v * 1000) / 1000;
const flat = (pts) => pts.reduce((out, p) => out.concat([fl(p[0]), fl(p[1])]), []);

function bboxOf(pts) {
  const xs = pts.map((p) => p[0]);
  const ys = pts.map((p) => p[1]);
  return { minX: Math.min(...xs), minY: Math.min(...ys), maxX: Math.max(...xs), maxY: Math.max(...ys) };
}

/** The shapes a measurement draws, in image pixels: [{type: "POLYLINE" | "ELLIPSE", points, closed?}]. */
export function measurementShapes(m) {
  const p = m.points;
  switch (m.type) {
    case "length":
    case "angle":
      return [{ type: "POLYLINE", points: p.slice(0, m.type === "length" ? 2 : 3) }];
    case "cobb":
      return [{ type: "POLYLINE", points: p.slice(0, 2) }, { type: "POLYLINE", points: p.slice(2, 4) }];
    case "rect": {
      const b = bboxOf(p.slice(0, 2));
      const corners = [[b.minX, b.minY], [b.maxX, b.minY], [b.maxX, b.maxY], [b.minX, b.maxY]];
      return [{ type: "POLYLINE", points: [...corners, corners[0]], closed: true }];
    }
    case "ellipse": {
      // DICOM ELLIPSE: the major axis end points, then the minor axis end points.
      const b = bboxOf(p.slice(0, 2));
      const cx = (b.minX + b.maxX) / 2;
      const cy = (b.minY + b.maxY) / 2;
      const h = [[b.minX, cy], [b.maxX, cy]];
      const v = [[cx, b.minY], [cx, b.maxY]];
      return [{ type: "ELLIPSE", points: b.maxX - b.minX >= b.maxY - b.minY ? [...h, ...v] : [...v, ...h], closed: true }];
    }
    case "freehand":
    case "polygon":
      return [{ type: "POLYLINE", points: [...p, p[0]], closed: true }];
    case "arrow": {
      // Point 0 is the tip (measurements.js). The head: two strokes back from the tip, a quarter of the shaft long.
      const [tip, tail] = p;
      const d = Math.hypot(tail[0] - tip[0], tail[1] - tip[1]);
      const out = [{ type: "POLYLINE", points: [tip, tail] }];
      if (d > 1e-6) {
        const ux = (tail[0] - tip[0]) / d;
        const uy = (tail[1] - tip[1]) / d;
        const len = Math.max(2, Math.min(d * 0.25, 40));
        const wid = len * 0.45;
        out.push({ type: "POLYLINE", points: [[tip[0] + ux * len - uy * wid, tip[1] + uy * len + ux * wid], tip, [tip[0] + ux * len + uy * wid, tip[1] + uy * len - ux * wid]] });
      }
      return out;
    }
    default:
      return [];
  }
}

/**
 * Where the value text goes: right of the shape (left when it would leave the image), sized to the image so it reads at
 * fit-to-window on any viewer. Text annotations sit at their point. PIXEL units; the box is kept inside the image.
 */
export function textBox(m, label, image) {
  const C = image.columns;
  const R = image.rows;
  const h = Math.max(8, Math.round(Math.max(C, R) * 0.03));
  const w = Math.min(C, Math.max(h, Math.ceil(label.length * h * 0.6)));
  const pts = m.type === "text" ? [m.points[0]] : m.type === "arrow" ? [m.points[1]] : m.points;
  const b = bboxOf(pts);
  let x = m.type === "text" ? b.minX : b.maxX + h * 0.5;
  if (m.type !== "text" && x + w > C) x = b.minX - h * 0.5 - w;
  let y = m.type === "text" ? b.minY - h / 2 : b.minY;
  x = Math.max(0, Math.min(x, C - w));
  y = Math.max(0, Math.min(y, R - h));
  return { tlhc: [fl(x), fl(y)], brhc: [fl(x + w), fl(y + h)] };
}

function graphicObject(shape) {
  const o = {
    "00700005": el("CS", "PIXEL"), // GraphicAnnotationUnits
    "00700020": el("US", 2), // GraphicDimensions
    "00700021": el("US", shape.points.length), // NumberOfGraphicPoints
    "00700022": el("FL", ...flat(shape.points)), // GraphicData: column\row pairs
    "00700023": el("CS", shape.type), // GraphicType
  };
  if (shape.closed) o["00700024"] = el("CS", "N"); // GraphicFilled (1C: closed shapes)
  return o;
}

function textObject(text, box) {
  return {
    "00700003": el("CS", "PIXEL"), // BoundingBoxAnnotationUnits
    "00700006": el("ST", st(text)), // UnformattedTextValue
    "00700010": el("FL", ...box.tlhc), // BoundingBoxTopLeftHandCorner
    "00700011": el("FL", ...box.brhc), // BoundingBoxBottomRightHandCorner
    "00700012": el("CS", "LEFT"), // BoundingBoxTextHorizontalJustification
  };
}

// The text a measurement shows on other viewers: its value label, or an annotation's own text.
export function measurementText(m) {
  if (m.type === "text" || m.type === "arrow") return String(m.text || "").trim();
  return String(m.label || "").trim();
}

// PresentationPixelAspectRatio (vertical\\horizontal): the image's own aspect (measurement-save.js imageFacts), 1\\1 when
// square or unknown. With SCALE TO FIT a viewer applies this ratio, not the image's, so it must be the image's.
const aspectOf = (image) => {
  const a = isObj(image) && Array.isArray(image.pixelAspect) ? image.pixelAspect : null;
  return a && a.length === 2 && a.every((n) => Number.isInteger(n) && n > 0) ? [a[0], a[1]] : [1, 1];
};

// An image that isn't known to be a grayscale one: a colour presentation state's (PALETTE COLOR too).
const isColour = (image) => !!image.photometric && !/^MONOCHROME[12]$/.test(String(image.photometric));

const rescaleKey = (image) => {
  if (isColour(image)) return "colour";
  const slope = num(image.rescaleSlope);
  const intercept = num(image.rescaleIntercept);
  const mono1 = String(image.photometric || "") === "MONOCHROME1";
  return `${slope === null || intercept === null ? "-" : `${slope}/${intercept}`}|${mono1 ? 1 : 2}`;
};

function rescaleOf(image, modality) {
  if (!isObj(image)) return null;
  const slope = num(image.rescaleSlope);
  const intercept = num(image.rescaleIntercept);
  if (slope === null || intercept === null) return null;
  return { slope, intercept, type: lo(image.rescaleType) || (modality === "CT" ? "HU" : "US") };
}

function windowOf(image) {
  const w = isObj(image) && isObj(image.window) ? image.window : {};
  const center = num(w.center);
  const width = num(w.width);
  return center !== null && width > 0 ? { center, width } : null;
}

/**
 * Why a measurement gets no GSPS, or null when it can have one: "mpr" | "sop_class_unknown" | "image_size_unknown" |
 * "not_drawable".
 * @param {object} m a request measurement: {id, type, series, sop, sopClass, frame?, points, image}
 */
export function measurementGspsSkip(m) {
  // A slide's measurement is written as a slide SR (slide-sr.js), not as a GSPS: its own rule.
  if (isObj(m) && m.space === "slide") return slideMeasurementSkip(m);
  if (!isObj(m) || !isUid(m.sop) || !isUid(m.series)) return "mpr";
  if (m.type === "count") return "not_drawable";
  if (!isUid(m.sopClass)) return "sop_class_unknown";
  const image = m.image;
  if (!isObj(image) || !(num(image.rows) > 0) || !(num(image.columns) > 0)) return "image_size_unknown";
  if (!Array.isArray(m.points) || !m.points.every((p) => Array.isArray(p) && num(p[0]) !== null && num(p[1]) !== null)) return "not_drawable";
  const need = POINTS_BY_TYPE[m.type];
  if (need ? m.points.length < need : m.points.length < 3) return "not_drawable";
  if (m.type === "text" && !measurementText(m)) return "not_drawable";
  return null;
}

/**
 * What the private JSON keeps of a measurement (the viewer's record, minus derived values and the image facts), and what it
 * had that this viewer doesn't know (`more`). made: what the mean in its label was made from, {factor, unit, content?}; stats: that
 * mean and its fellows, not rounded, for a report that is made when the image isn't shown.
 */
export function storedRecord(m) {
  const out = { ...(isObj(m.more) ? m.more : {}), id: m.id, type: m.type, series: m.series, sop: m.sop, sopClass: m.sopClass, points: m.points };
  for (const k of ["frame", "allFrames", "frameCount", "instanceNumber", "seriesNumber", "modality", "label", "text", "cal", "versionOf", "made", "stats", "space", "uid", "cls"]) {
    if (m[k] !== undefined && m[k] !== null && m[k] !== "") out[k] = m[k];
  }
  return out;
}

const base64 = (bytes) => btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(""));

function factsModality(facts) {
  const v = facts && (facts.modality || (facts.values && facts.values["00080060"]));
  return cs(v || "");
}

/**
 * One presentation state for the measurements of one image series (one presentation group of it) in one save, or a tombstone
 * (`measurements: []`, `emptyImages` given).
 * @param {{facts, saveId: string, imageSeriesUid: string, seriesInstanceUid: string, measurements: object[],
 *          emptyImages?: object[], instanceNumber: number, now: Date, by?: string, user?: string, marker: object}} args
 *   measurements: drawable (measurementGspsSkip null), all in `imageSeriesUid`, sharing their rescale/photometric. On colour
 *   images it is a Color Softcopy Presentation State; its kind is "gsps" all the same.
 *   marker: {user, set, supersedes, savedAt, empty?} (common.js privateMarker).
 *   deleted: [{id, token}]: what the save deletes of the series' measurements, in every object of the save for it.
 */
export function buildMeasurementGsps({
  facts, saveId, imageSeriesUid, seriesInstanceUid, measurements, emptyImages, instanceNumber = 1, now, by, user,
  marker, deleted,
}) {
  const hasEmpty = Array.isArray(emptyImages) && emptyImages.length > 0;
  if (!Array.isArray(measurements) || (!measurements.length && !hasEmpty)) throw new Error("buildMeasurementGsps: no measurements");
  const when = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const sopInstanceUid = randomUid();
  const first = measurements.length ? measurements[0] : null;
  const firstImage = first ? first.image : emptyImages[0].image;
  const colour = isColour(firstImage);
  const ds = baseDataset({ facts, sopClass: colour ? SOP_CLASS.COLOR_PS : SOP_CLASS.GSPS, sopInstanceUid, seriesInstanceUid, series: SERIES.measurements, instanceNumber, now: when });

  // Presentation State Identification
  ds["00700080"] = el("CS", MEASUREMENT_LABEL); // ContentLabel
  ds["00700081"] = el("LO", lo(`Measurements (${measurements.length})`)); // ContentDescription
  ds["00700082"] = el("DA", ds["00080012"].Value[0]); // PresentationCreationDate
  ds["00700083"] = el("TM", ds["00080013"].Value[0]);
  ds["00700084"] = pn(by) ? el("PN", pn(by)) : empty("PN"); // ContentCreatorName
  if (pn(by)) ds["00081070"] = el("PN", pn(by)); // OperatorsName

  // Images (first-seen facts per SOP), the first window seen (the reader may have set it after the first measurement) and
  // the frames each one is annotated on.
  const images = new Map(); // sop -> {sopClass, image, window, frames: Set}
  for (const i of measurements.length ? measurements : emptyImages) {
    if (!images.has(i.sop)) images.set(i.sop, { sopClass: i.sopClass, image: i.image, window: null, frames: new Set() });
    const seen = images.get(i.sop);
    seen.window = seen.window || windowOf(i.image);
  }
  for (const m of measurements) {
    if (Number.isInteger(m.frame) && m.frame >= 1) images.get(m.sop).frames.add(m.frame);
  }
  // One on all frames: the presentation state is about the whole image, which is said by naming no frame.
  for (const m of measurements) if (m.allFrames) images.get(m.sop).frames.clear();
  const imageRef = (sop, frames) => sopRefItem({ sopClass: images.get(sop).sopClass, sop, frames: frames || [] });

  // Presentation State Relationship
  ds["00081115"] = seq({ "0020000E": el("UI", imageSeriesUid), "00081140": seq(...[...images].map(([sop, i]) => imageRef(sop, [...i.frames]))) });

  // Displayed Area: the whole image (1-based pixel indices, C.10.4), one item per image size and pixel aspect.
  const bySize = new Map();
  for (const [sop, i] of images) {
    const aspect = aspectOf(i.image);
    const key = `${num(i.image.columns)}x${num(i.image.rows)}|${aspect.join("/")}`;
    if (!bySize.has(key)) bySize.set(key, { columns: num(i.image.columns), rows: num(i.image.rows), aspect, sops: [] });
    bySize.get(key).sops.push(sop);
  }
  ds["0070005A"] = seq(
    ...[...bySize.values()].map((g) => ({
      "00081140": seq(...g.sops.map((sop) => imageRef(sop))),
      "00700052": el("SL", 1, 1), // DisplayedAreaTopLeftHandCorner
      "00700053": el("SL", g.columns, g.rows), // DisplayedAreaBottomRightHandCorner
      "00700100": el("CS", "SCALE TO FIT"), // PresentationSizeMode
      "00700102": el("IS", ...g.aspect), // PresentationPixelAspectRatio
    })),
  );

  // Modality LUT (the group shares it), Softcopy VOI LUT per window: of grayscale images only.
  const rescale = colour ? null : rescaleOf(firstImage, cs((first && first.modality) || "") || factsModality(facts));
  if (rescale) {
    ds["00281052"] = el("DS", rescale.intercept);
    ds["00281053"] = el("DS", rescale.slope);
    ds["00281054"] = el("LO", rescale.type);
  }
  const byWindow = new Map();
  for (const [sop, i] of images) {
    if (colour || !i.window) continue;
    const key = `${i.window.center}/${i.window.width}`;
    if (!byWindow.has(key)) byWindow.set(key, { ...i.window, sops: [] });
    byWindow.get(key).sops.push(sop);
  }
  if (byWindow.size) {
    ds["00283110"] = seq(
      ...[...byWindow.values()].map((g) => ({
        "00081140": seq(...g.sops.map((sop) => imageRef(sop))),
        "00281050": el("DS", g.center),
        "00281051": el("DS", Math.max(1, g.width)),
      })),
    );
  }

  // Graphic Layer + Graphic Annotation: one annotation item per image (and frame).
  if (measurements.length) {
    ds["00700060"] = seq({
      "00700002": el("CS", MEASUREMENT_LAYER),
      "00700062": el("IS", 1), // GraphicLayerOrder
      "00700066": el("US", 65535), // GraphicLayerRecommendedDisplayGrayscaleValue
      "00700401": el("US", 65535, 32768, 52428), // GraphicLayerRecommendedDisplayCIELabValue: a light orange
      "00700068": el("LO", LAYER_DESCRIPTION),
    });
    const perImage = new Map(); // "sop|frame" -> {sop, frame, graphics[], texts[]}
    for (const m of measurements) {
      const key = `${m.sop}|${m.frame || 0}`;
      if (!perImage.has(key)) perImage.set(key, { sop: m.sop, frame: m.frame || null, graphics: [], texts: [] });
      const entry = perImage.get(key);
      for (const shape of measurementShapes(m)) entry.graphics.push(graphicObject(shape));
      const text = measurementText(m);
      if (text) entry.texts.push(textObject(text, textBox(m, text, { columns: num(m.image.columns), rows: num(m.image.rows) })));
    }
    ds["00700001"] = seq(
      ...[...perImage.values()].map((e) => {
        const it = { "00081140": seq(imageRef(e.sop, e.frame ? [e.frame] : [])), "00700002": el("CS", MEASUREMENT_LAYER) };
        if (e.texts.length) it["00700008"] = seq(...e.texts);
        if (e.graphics.length) it["00700009"] = seq(...e.graphics);
        return it;
      }),
    );
  }

  // ICC Profile of colour images: what their stored colours are. sRGB, which an image without a profile of its own is taken for.
  if (colour) {
    ds["00282000"] = { vr: "OB", InlineBinary: base64(srgbInputProfile()) };
    ds["00282002"] = el("CS", "SRGB"); // ColorSpace
  }
  // Softcopy Presentation LUT
  else ds["20500020"] = el("CS", String(firstImage.photometric || "") === "MONOCHROME1" ? "INVERSE" : "IDENTITY");

  // The records, so the viewer can edit them again. `by` is the user key: the reader's owner (measurement-save.js), the
  // same string as the marker's user.
  privateRecords(ds, {
    v: RECORDS_VERSION,
    saveId,
    savedAt: when.toISOString(),
    by: ownerOf(user, by),
    series: imageSeriesUid,
    measurements: measurements.map(storedRecord),
    ...(Array.isArray(deleted) && deleted.length
      ? { deleted: deleted.map(({ id, token }) => ({ id: String(id), token: String(token) })) }
      : {}),
  });
  if (marker) privateMarker(ds, marker);
  return { kind: "gsps", dataset: ds, sopInstanceUid, seriesInstanceUid, imageSeriesUid };
}

// The one owner string of a save: the user key, else the display name.
const ownerOf = (user, by) => String(user || by || "");

const usableImage = (i) => isObj(i) && isUid(i.sop) && isUid(i.sopClass) && isObj(i.image) && num(i.image.rows) > 0 && num(i.image.columns) > 0;

// A series split into presentation groups: which group's object supersedes which old object. Each old object goes to the
// group holding most of its records (none: the first group), so a group whose object fails to store leaves the old
// objects it replaces current: a marker never supersedes an object whose replacement failed. An old object whose records
// are in two or more groups ("spanning") goes to no group here: it is superseded only once every group holding its records
// stored (planMeasurementGsps `later`). Without supersedesIds ({oldSop: [record ids]}) or with one group, every object
// supersedes them all. -> {share: [sops per group], spanning: [{sop, holders: [group indexes]}]}
function supersedesByGroup(supersedes, idsBySop, groups) {
  if (groups.length < 2 || !isObj(idsBySop)) return { share: groups.map(() => supersedes.slice()), spanning: [] };
  const groupIds = groups.map((list) => new Set(list.map((m) => String(m.id))));
  const share = groups.map(() => []);
  const spanning = [];
  for (const sop of supersedes) {
    const ids = Array.isArray(idsBySop[sop]) ? idsBySop[sop].map(String) : [];
    const counts = groupIds.map((set) => ids.filter((id) => set.has(id)).length);
    const holders = counts.map((n, i) => (n > 0 ? i : -1)).filter((i) => i >= 0);
    if (holders.length > 1) {
      spanning.push({ sop, holders });
      continue;
    }
    share[holders.length ? holders[0] : 0].push(sop);
  }
  return { share, spanning };
}

/**
 * Every GSPS one save writes: per image series of `plan` (in its order), then per presentation group, in first-seen order.
 * All objects of a save share one SeriesInstanceUID: the study's existing measurement series, else a new one.
 * An old object whose records are in several groups of a series (supersedesByGroup's "spanning") must only be superseded
 * once every group holding its records is stored: the series' first group is then left out of `objects` and comes from
 * `later` instead, which the caller runs after storing `objects`, with the SOP Instance UIDs that were stored: its marker
 * supersedes such an old object only when every other group holding its records was stored (and, being in its marker,
 * only when it is stored itself).
 * @returns {{objects: Array<{kind: "gsps", dataset, sopInstanceUid, seriesInstanceUid, imageSeriesUid}>,
 *            skipped: Array<{id: string, reason: string}>,
 *            later: Array<(stored: Set<string>) => {object, kept: string[]}>}}   kept: the spanning old objects it leaves current
 */
// A plan entry's `deleted` ([{id, token}]: what the save deletes of the series) goes into each of its objects.
export function planMeasurementGsps({ facts, metadata, saveId, plan, by, user, now }) {
  const when = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const savedAt = when.toISOString();
  const skipped = [];
  const objects = [];
  const later = [];
  let seriesInstanceUid = null;
  let instanceStart = 1;
  const target = () => {
    if (!seriesInstanceUid) {
      seriesInstanceUid = seriesUidFor(metadata, "measurements") || randomUid();
      instanceStart = nextInstanceNumber(metadata, seriesInstanceUid);
    }
    return seriesInstanceUid;
  };
  // A slide series' measurements: one slide SR (slide-sr.js) per series per save, in the slide measurement series.
  let slideSeriesUid = null;
  let slideStart = 1;
  let slideCount = 0;
  const slideTarget = () => {
    if (!slideSeriesUid) {
      slideSeriesUid = seriesUidFor(metadata, "slide") || randomUid();
      slideStart = nextInstanceNumber(metadata, slideSeriesUid);
    }
    return slideSeriesUid;
  };
  for (const [imageSeriesUid, entry] of Object.entries(isObj(plan) ? plan : {})) {
    const supersedes = (entry && Array.isArray(entry.supersedesSops) ? entry.supersedesSops : []).filter((s) => typeof s === "string" && s);
    const entryList = entry && Array.isArray(entry.measurements) ? entry.measurements : [];
    if ((entry && entry.slide) || entryList.some((m) => isObj(m) && m.space === "slide")) {
      const marker = { user: ownerOf(user, by), set: `${SLIDE_SET}${imageSeriesUid}`, supersedes, savedAt };
      const deleted = Array.isArray(entry.deleted) ? entry.deleted : [];
      const measurements = [];
      for (const m of entryList) {
        const reason = (isObj(m) && m.space !== "slide" ? "series_mismatch" : null) || measurementGspsSkip(m) || (m.series !== imageSeriesUid ? "series_mismatch" : null);
        if (reason) skipped.push({ id: m && m.id, reason });
        else measurements.push(m);
      }
      const emptyImages = (Array.isArray(entry.emptyImages) ? entry.emptyImages : []).filter((i) => isObj(i) && isUid(i.sop) && isUid(i.sopClass));
      if (!measurements.length && (!supersedes.length || !emptyImages.length)) {
        if (supersedes.length) skipped.push({ id: imageSeriesUid, reason: "image_size_unknown" });
        continue;
      }
      const s = slideTarget();
      objects.push(buildSlideSr({
        facts, saveId, imageSeriesUid, seriesInstanceUid: s, measurements, emptyImages, instanceNumber: slideStart + slideCount,
        now: when, by, user, deleted, marker: measurements.length ? marker : { ...marker, empty: true },
      }));
      slideCount += 1;
      continue;
    }
    const marker = { user: ownerOf(user, by), set: `gsps:${imageSeriesUid}`, supersedes, savedAt };
    // What the save deletes of the series goes with every one of its objects: one that is stored alone says it too.
    const deleted = entry && Array.isArray(entry.deleted) ? entry.deleted : [];
    const common = { facts, saveId, imageSeriesUid, now: when, by, user, deleted };
    const groups = new Map(); // rescaleKey -> measurements[]
    const list = entry && Array.isArray(entry.measurements) ? entry.measurements : [];
    for (const m of list) {
      // A measurement filed under another series' entry would be drawn into the wrong series' object.
      const reason = measurementGspsSkip(m) || (m.series !== imageSeriesUid ? "series_mismatch" : null);
      if (reason) {
        skipped.push({ id: m && m.id, reason });
        continue;
      }
      const key = rescaleKey(m.image);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(m);
    }
    if (groups.size) {
      const lists = [...groups.values()];
      const { share, spanning } = supersedesByGroup(supersedes, entry && entry.supersedesIds, lists);
      const built = lists.map((measurements, g) => {
        if (spanning.length && g === 0) return null; // the deferred group: built by `later`
        const s = target();
        const object = buildMeasurementGsps({ ...common, seriesInstanceUid: s, measurements, instanceNumber: instanceStart + objects.length, marker: { ...marker, supersedes: share[g] } });
        objects.push(object);
        return object;
      });
      if (spanning.length) {
        const s = target();
        const slot = later.length;
        later.push((stored) => {
          const done = (g) => g === 0 || (built[g] && stored.has(built[g].sopInstanceUid));
          const take = spanning.filter((x) => x.holders.every(done)).map((x) => x.sop);
          const kept = spanning.map((x) => x.sop).filter((sop) => !take.includes(sop));
          const object = buildMeasurementGsps({ ...common, seriesInstanceUid: s, measurements: lists[0], instanceNumber: instanceStart + objects.length + slot, marker: { ...marker, supersedes: [...share[0], ...take] } });
          return { object, kept };
        });
      }
    } else if (supersedes.length) {
      // Nothing drawable is left on the series (none at all, or every one skipped: those are reported in `skipped` and stay
      // the caller's unsaved work): a tombstone over the images of what it replaces, so the old GSPS no longer shows a state
      // the user has since changed (the product this descends from decided on the storable measurements only, too).
      const usable = (entry && Array.isArray(entry.emptyImages) ? entry.emptyImages : []).filter(usableImage);
      const emptyImages = usable.filter((i) => isColour(i.image) === isColour(usable[0].image)); // of the one kind that it can be about
      if (!emptyImages.length) {
        skipped.push({ id: imageSeriesUid, reason: "image_size_unknown" });
        continue;
      }
      const s = target();
      objects.push(buildMeasurementGsps({ ...common, seriesInstanceUid: s, measurements: [], emptyImages, instanceNumber: instanceStart + objects.length, marker: { ...marker, empty: true } }));
    }
  }
  return { objects, skipped, later };
}


// Slide measurements as a Comprehensive SR (TID 1500 Imaging Measurement Report) any viewer reads, with the records kept in
// the private block so this viewer re-opens them as editable measurements (src/viewer/measurement-save.js
// recordsFromMetadata). A whole slide image has no grayscale presentation state to draw on (it is tiled, often colour, and a
// GSPS can't address the total pixel matrix), so the measurements of a slide series are written here instead of as a GSPS.
//
//   slideMeasurementSkip(m) -> why a slide measurement can't be written, or null
//   buildSlideSr({facts, saveId, imageSeriesUid, seriesInstanceUid, measurements, emptyImages?, instanceNumber, now, by,
//                 user, marker, deleted?}) -> {kind: "sr", dataset, sopInstanceUid, seriesInstanceUid, imageSeriesUid}
//   countsIn(region, points) -> Map class -> how many of the count points are inside the region
//
// measurements: RequestMeasurement[] (measurement-save.js toRequestMeasurement) with space "slide": points in base-level
// pixels (the Total Pixel Matrix of the base level, (0,0) its top-left corner), cal its spacing in mm, uid the Tracking
// Unique Identifier minted once for the record, cls the class of a count point (type "count") and text its class name.
//
// Content tree:
//   CONTAINER (DCM 126000 Imaging Measurement Report), template DCMR 1500
//     HAS CONCEPT MOD  CODE (DCM 121049 Language of Content Item and Descendants) = (RFC5646 en-US)
//     HAS OBS CONTEXT  CODE (DCM 121005 Observer Type) = (DCM 121006 Person), PNAME (DCM 121008 Person Observer Name)
//     HAS CONCEPT MOD  CODE (DCM 121058 Procedure reported) = (DCM 112703 Whole Slide Imaging)
//     CONTAINS CONTAINER (DCM 111028 Image Library) > CONTAINER (DCM 126200 Image Library Group) > IMAGE, each base level
//     CONTAINS CONTAINER (DCM 126010 Imaging Measurements), when there are any
//       CONTAINS CONTAINER (DCM 125007 Measurement Group), one per measurement, one per count class:
//         HAS OBS CONTEXT TEXT    (DCM 112039 Tracking Identifier) = the measurement's label, or "Count: <class>"
//         HAS OBS CONTEXT UIDREF  (DCM 112040 Tracking Unique Identifier) = the record's uid (a class's: derived from the
//                                 slide, the owner and the class, the same in every save)
//         CONTAINS SCOORD (DCM 111030 Image Region): POLYLINE (length, angle, arrow; rectangle, freehand and polygon closed,
//                         the first point repeated) | ELLIPSE (4 axis end points) | POINT (text, one count point) |
//                         MULTIPOINT (a class's count points), in base-level pixels
//           SELECTED FROM IMAGE  the base level, its ReferencedSOPSequence item with Pixel Origin Interpretation
//                                (0048,0301) VOLUME: the coordinates are in the Total Pixel Matrix
//         CONTAINS NUM  Length (SCT 410668003) um | mm, Area (SCT 42798000) um2 | mm2, Angle (99DV) deg; {pixels} without a
//                       spacing
//         CONTAINS NUM  Count (99DV DV-COUNT) {count}, of a class's points, and of a region per class of the points in it,
//                       HAS CONCEPT MOD TEXT (99DV DV-CLASS Count class) = the class's name
//         CONTAINS NUM  Count density (99DV DV-DENSITY) {count}/mm2, of a region per class (a calibrated slide only)
//         CONTAINS TEXT (DCM 121106 Comment) the text of a text annotation or an arrow
// Private block: the records {v: 1, kind: "slide", saveId, savedAt, by, series, measurements, deleted?} and the marker
// {set: "slide:<image series>"}.
import {
  SOP_CLASS, SERIES, el, empty, seq, code, codeSeq, baseDataset, privateRecords, privateMarker, sopRefItem, evidenceSequence,
  daOf, tmOf, lo, sh, pn, isUid, randomUid,
} from "./common.js";
import { referencedRequest } from "./kos.js";
import { measurementShapes, storedRecord } from "./gsps.js";

const RECORDS_VERSION = 1;
export const SLIDE_SET = "slide:";
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const finiteNum = (v) => typeof v === "number" && Number.isFinite(v);

// Units (UCUM) and concepts, as sr.js has them (not imported from it: gsps.js, which sr.js imports, imports this file).
export const SLIDE_UNIT = Object.freeze({
  mm: ["mm", "UCUM", "millimeter"],
  mm2: ["mm2", "UCUM", "square millimeter"],
  deg: ["deg", "UCUM", "degree"],
  px: ["{pixels}", "UCUM", "pixels"],
  px2: ["{square pixels}", "UCUM", "square pixels"],
  um: ["um", "UCUM", "micrometer"],
  um2: ["um2", "UCUM", "square micrometer"],
  count: ["{count}", "UCUM", "count"],
  density: ["{count}/mm2", "UCUM", "count per square millimeter"],
});
export const SLIDE_CONCEPT = Object.freeze({
  length: ["410668003", "SCT", "Length"],
  area: ["42798000", "SCT", "Area"],
  angle: ["DV-ANGLE", "99DV", "Angle"],
  report: ["126000", "DCM", "Imaging Measurement Report"],
  imagingMeasurements: ["126010", "DCM", "Imaging Measurements"],
  group: ["125007", "DCM", "Measurement Group"],
  trackingId: ["112039", "DCM", "Tracking Identifier"],
  trackingUid: ["112040", "DCM", "Tracking Unique Identifier"],
  region: ["111030", "DCM", "Image Region"],
  procedure: ["121058", "DCM", "Procedure reported"],
  wholeSlide: ["112703", "DCM", "Whole Slide Imaging"],
  library: ["111028", "DCM", "Image Library"],
  libraryGroup: ["126200", "DCM", "Image Library Group"],
  comment: ["121106", "DCM", "Comment"],
  count: ["DV-COUNT", "99DV", "Count"],
  density: ["DV-DENSITY", "99DV", "Count density"],
  countClass: ["DV-CLASS", "99DV", "Count class"],
});

const REGION_TYPES = Object.freeze(["rect", "ellipse", "freehand", "polygon"]);
const NEED = Object.freeze({ length: 2, angle: 3, arrow: 2, rect: 2, ellipse: 2, freehand: 3, polygon: 3, text: 1, count: 1 });

const goodPoints = (m) => (Array.isArray(m.points) ? m.points.filter((p) => Array.isArray(p) && p.length >= 2 && finiteNum(p[0]) && finiteNum(p[1])).map((p) => [p[0], p[1]]) : []);

/**
 * Why a slide measurement can't be written, or null: "mpr" (no image), "sop_class_unknown", "not_drawable" (too few
 * points, a type the SR has no shape for, a text without text).
 */
export function slideMeasurementSkip(m) {
  if (!isObj(m) || !isUid(m.sop) || !isUid(m.series)) return "mpr";
  if (!isUid(m.sopClass)) return "sop_class_unknown";
  const need = NEED[m.type];
  const pts = goodPoints(m);
  if (!need || pts.length < need || pts.length !== (Array.isArray(m.points) ? m.points.length : 0)) return "not_drawable";
  if (m.type === "text" && !String(m.text || "").trim()) return "not_drawable";
  return null;
}

// mm per base pixel along a row (x) and down a column (y); null without a spacing.
function calOf(m) {
  const c = isObj(m.cal) ? m.cal : null;
  return c && c.calibrated !== false && c.colMm > 0 && c.rowMm > 0 ? { col: c.colMm, row: c.rowMm } : null;
}

function polygonArea(pts) {
  let twice = 0;
  for (let i = 0; i < pts.length; i += 1) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    twice += a[0] * b[1] - b[0] * a[1];
  }
  return Math.abs(twice) / 2;
}

// A region's area in base pixels.
function areaPx(m, pts) {
  if (m.type === "rect" || m.type === "ellipse") {
    const w = Math.abs(pts[1][0] - pts[0][0]);
    const h = Math.abs(pts[1][1] - pts[0][1]);
    return m.type === "rect" ? w * h : (Math.PI * w * h) / 4;
  }
  return polygonArea(pts);
}

/** The value of a slide measurement in the unit it is shown in ({value, unit}: um | mm | um2 | mm2 | deg | px | px2), or null. */
export function slideValueOf(m) {
  const pts = goodPoints(m);
  const cal = calOf(m);
  const step = (a, b) => [(b[0] - a[0]) * (cal ? cal.col : 1), (b[1] - a[1]) * (cal ? cal.row : 1)];
  if (m.type === "length") {
    if (pts.length < 2) return null;
    const d = Math.hypot(...step(pts[0], pts[1]));
    if (!cal) return { value: d, unit: "px" };
    return d * 1000 < 999.5 ? { value: d * 1000, unit: "um" } : { value: d, unit: "mm" };
  }
  if (m.type === "angle") {
    if (pts.length < 3) return null;
    const u = step(pts[1], pts[0]);
    const v = step(pts[1], pts[2]);
    const nu = Math.hypot(...u);
    const nv = Math.hypot(...v);
    if (nu < 1e-12 || nv < 1e-12) return null;
    return { value: (Math.acos(Math.max(-1, Math.min(1, (u[0] * v[0] + u[1] * v[1]) / (nu * nv)))) * 180) / Math.PI, unit: "deg" };
  }
  if (REGION_TYPES.includes(m.type)) {
    if (pts.length < (m.type === "rect" || m.type === "ellipse" ? 2 : 3)) return null;
    const a = areaPx(m, pts);
    if (!cal) return { value: a, unit: "px2" };
    const mm2 = a * cal.col * cal.row;
    return mm2 * 1e6 < 999999.5 ? { value: mm2 * 1e6, unit: "um2" } : { value: mm2, unit: "mm2" };
  }
  return null;
}

/** The area of a region in mm², or null (no spacing, not a region). */
function areaMm2(m) {
  const cal = calOf(m);
  const pts = goodPoints(m);
  if (!cal || !REGION_TYPES.includes(m.type) || pts.length < 2) return null;
  return areaPx(m, pts) * cal.col * cal.row;
}

function pointInPolygon(x, y, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i];
    const [xj, yj] = pts[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** Whether base point (x, y) is inside region `m` (rect, ellipse: the box of its two points; freehand, polygon: its outline). */
export function regionContains(m, x, y) {
  const pts = goodPoints(m);
  if (m.type === "rect" || m.type === "ellipse") {
    if (pts.length < 2) return false;
    const [x0, x1] = [Math.min(pts[0][0], pts[1][0]), Math.max(pts[0][0], pts[1][0])];
    const [y0, y1] = [Math.min(pts[0][1], pts[1][1]), Math.max(pts[0][1], pts[1][1])];
    if (m.type === "rect") return x >= x0 && x <= x1 && y >= y0 && y <= y1;
    const rx = (x1 - x0) / 2;
    const ry = (y1 - y0) / 2;
    if (!(rx > 0) || !(ry > 0)) return false;
    const dx = (x - (x0 + rx)) / rx;
    const dy = (y - (y0 + ry)) / ry;
    return dx * dx + dy * dy <= 1;
  }
  if (m.type === "freehand" || m.type === "polygon") return pts.length >= 3 && pointInPolygon(x, y, pts);
  return false;
}

/** Of the count points `points` (measurements of type "count"), how many of each class are inside region `region`: Map cls -> n. */
export function countsIn(region, points) {
  const out = new Map();
  for (const p of points || []) {
    if (!isObj(p) || p.type !== "count") continue;
    const [at] = goodPoints(p);
    if (!at || !regionContains(region, at[0], at[1])) continue;
    const cls = Number.isInteger(p.cls) ? p.cls : 0;
    out.set(cls, (out.get(cls) || 0) + 1);
  }
  return out;
}

// The name of a count class: the text its points carry, else "Class n".
const classNameOf = (points, cls) => {
  const named = (points || []).find((p) => p.type === "count" && (Number.isInteger(p.cls) ? p.cls : 0) === cls && String(p.text || "").trim());
  return named ? String(named.text).trim() : `Class ${cls + 1}`;
};

// A UID made from `text`: 2.25. and a 128-bit hash of it, the same wherever it is made (a count class's tracking UID).
export function derivedUid(text) {
  const s = String(text);
  const fnv = (seed) => {
    let h = seed;
    for (let i = 0; i < s.length; i += 1) {
      h ^= BigInt(s.charCodeAt(i));
      h = (h * 0x100000001b3n) & 0xffffffffffffffffn;
    }
    return h;
  };
  const n = (fnv(0xcbf29ce484222325n) << 64n) | fnv(0x84222325cbf29ce4n);
  return `2.25.${n.toString()}`;
}

// DS: at most 16 characters.
function dsValue(v) {
  let x = Number(Number(v).toPrecision(10));
  if (String(x).length > 16) x = Number(Number(v).toPrecision(6));
  return x === 0 ? 0 : x;
}

const item = (rel, type, conceptCode, rest = {}) => ({
  "0040A010": el("CS", rel),
  "0040A040": el("CS", type),
  ...(conceptCode ? { "0040A043": codeSeq(...conceptCode) } : {}),
  ...rest,
});
const withChildren = (it, children) => (children.length ? { ...it, "0040A730": seq(...children) } : it);
const numItem = (concept, value, unit, children = []) =>
  withChildren(item("CONTAINS", "NUM", concept, { "0040A300": seq({ "004008EA": codeSeq(...unit), "0040A30A": el("DS", dsValue(value)) }) }), children);
const classMod = (name) => item("HAS CONCEPT MOD", "TEXT", SLIDE_CONCEPT.countClass, { "0040A160": el("UT", lo(name)) });

// The Referenced Image item of a slide's base level: coordinates in its Total Pixel Matrix.
const volumeRef = (image) => ({ ...sopRefItem({ sopClass: image.sopClass, sop: image.sop }), "00480301": el("CS", "VOLUME") });

function scoordItem(type, points, image) {
  const selected = item("SELECTED FROM", "IMAGE", null, { "00081199": seq(volumeRef(image)) });
  return withChildren(item("CONTAINS", "SCOORD", SLIDE_CONCEPT.region, {
    "00700023": el("CS", type),
    "00700022": el("FL", ...points.reduce((out, p) => out.concat([p[0], p[1]]), [])),
  }), [selected]);
}

// The SCOORD of a slide measurement (not a count point's: the class's group has them): {type, points} or null.
function shapeOf(m) {
  const pts = goodPoints(m);
  if (m.type === "text") return pts.length ? { type: "POINT", points: [pts[0]] } : null;
  if (m.type === "arrow") return pts.length >= 2 ? { type: "POLYLINE", points: pts.slice(0, 2) } : null;
  const [shape] = measurementShapes({ type: m.type === "polygon" ? "freehand" : m.type, points: pts });
  return shape ? { type: shape.type, points: shape.points } : null;
}

function group(children) {
  return withChildren(item("CONTAINS", "CONTAINER", SLIDE_CONCEPT.group, { "0040A050": el("CS", "SEPARATE") }), children);
}

function trackingItems(label, uid) {
  return [
    item("HAS OBS CONTEXT", "TEXT", SLIDE_CONCEPT.trackingId, { "0040A160": el("UT", lo(label)) }),
    item("HAS OBS CONTEXT", "UIDREF", SLIDE_CONCEPT.trackingUid, { "0040A124": el("UI", uid) }),
  ];
}

// The groups of one base image's measurements: one per measurement, then one per count class.
function groupsOf(list, image, owner) {
  const out = [];
  const points = list.filter((m) => m.type === "count");
  for (const m of list) {
    if (m.type === "count") continue;
    const sc = shapeOf(m);
    if (!sc) continue;
    const uid = isUid(m.uid) ? m.uid : derivedUid(`${image.sop}\n${owner}\n${m.id}`);
    const text = String(m.text || "").trim();
    const label = m.type === "text" ? text : m.type === "arrow" ? (text ? `Arrow: ${text}` : "Arrow") : String(m.label || m.id || "Measurement");
    const children = [...trackingItems(label, uid), scoordItem(sc.type, sc.points, image)];
    const v = slideValueOf(m);
    if (v) {
      const concept = REGION_TYPES.includes(m.type) ? SLIDE_CONCEPT.area : m.type === "length" ? SLIDE_CONCEPT.length : SLIDE_CONCEPT.angle;
      children.push(numItem(concept, v.value, SLIDE_UNIT[v.unit]));
    }
    if (REGION_TYPES.includes(m.type)) {
      const counts = countsIn(m, points);
      const mm2 = areaMm2(m);
      for (const cls of [...counts.keys()].sort((a, b) => a - b)) {
        const name = classNameOf(points, cls);
        const n = counts.get(cls);
        children.push(numItem(SLIDE_CONCEPT.count, n, SLIDE_UNIT.count, [classMod(name)]));
        if (mm2 > 0) children.push(numItem(SLIDE_CONCEPT.density, n / mm2, SLIDE_UNIT.density, [classMod(name)]));
      }
    }
    if ((m.type === "text" || m.type === "arrow") && text) children.push(item("CONTAINS", "TEXT", SLIDE_CONCEPT.comment, { "0040A160": el("UT", text) }));
    out.push(group(children));
  }
  const classes = [...new Set(points.map((p) => (Number.isInteger(p.cls) ? p.cls : 0)))].sort((a, b) => a - b);
  for (const cls of classes) {
    const of = points.filter((p) => (Number.isInteger(p.cls) ? p.cls : 0) === cls).map((p) => goodPoints(p)[0]).filter(Boolean);
    if (!of.length) continue;
    const name = classNameOf(points, cls);
    out.push(group([
      ...trackingItems(`Count: ${name}`, derivedUid(`${image.sop}\n${owner}\ncount\n${cls}`)),
      scoordItem(of.length === 1 ? "POINT" : "MULTIPOINT", of, image),
      numItem(SLIDE_CONCEPT.count, of.length, SLIDE_UNIT.count, [classMod(name)]),
    ]));
  }
  return out;
}

// The coding schemes the content's codes use (as sr.js).
function usesScheme(items, scheme) {
  let found = false;
  const walk = (node) => {
    if (found) return;
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== "object") return;
    for (const [tag, element] of Object.entries(node)) {
      if (!element || typeof element !== "object" || !Array.isArray(element.Value)) continue;
      if (tag === "00080102" && element.Value.includes(scheme)) found = true;
      else if (element.vr === "SQ") walk(element.Value);
    }
  };
  walk(items);
  return found;
}

const ownerOf = (user, by) => String(user || by || "");

/**
 * One Comprehensive SR for the measurements of one slide series in one save, or a tombstone (`measurements: []`,
 * `emptyImages` given: [{sop, sopClass}] of what the objects it replaces referenced).
 * marker: {user, set, supersedes, savedAt, empty?} (common.js privateMarker). deleted: [{id, token}] as gsps.js.
 */
export function buildSlideSr({
  facts, saveId, imageSeriesUid, seriesInstanceUid, measurements, emptyImages, instanceNumber = 1, now, by, user, marker,
  deleted, lang = "en-US",
}) {
  const list = (Array.isArray(measurements) ? measurements : []).filter(isObj);
  const empties = (Array.isArray(emptyImages) ? emptyImages : []).filter((i) => isObj(i) && isUid(i.sop) && isUid(i.sopClass));
  if (!list.length && !empties.length) throw new Error("buildSlideSr: no measurements");
  const when = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const sopInstanceUid = randomUid();
  const ds = baseDataset({ facts, sopClass: SOP_CLASS.COMPREHENSIVE_SR, sopInstanceUid, seriesInstanceUid, series: SERIES.slideSr, instanceNumber, now: when });
  const owner = ownerOf(user, by);

  // The base images, in first-seen order.
  const images = new Map();
  for (const i of list.length ? list : empties) if (!images.has(i.sop)) images.set(i.sop, { sop: i.sop, sopClass: i.sopClass });
  const groups = [];
  for (const image of images.values()) groups.push(...groupsOf(list.filter((m) => m.sop === image.sop), image, owner));

  const name = pn(by) || pn(user) || "Unknown";
  const content = [
    item("HAS CONCEPT MOD", "CODE", ["121049", "DCM", "Language of Content Item and Descendants"], {
      "0040A168": seq(code(sh(lang), "RFC5646", lang === "en-US" ? "English (United States)" : lo(lang))),
    }),
    item("HAS OBS CONTEXT", "CODE", ["121005", "DCM", "Observer Type"], { "0040A168": seq(code("121006", "DCM", "Person")) }),
    item("HAS OBS CONTEXT", "PNAME", ["121008", "DCM", "Person Observer Name"], { "0040A123": el("PN", name) }),
    item("HAS CONCEPT MOD", "CODE", SLIDE_CONCEPT.procedure, { "0040A168": seq(code(...SLIDE_CONCEPT.wholeSlide)) }),
    withChildren(item("CONTAINS", "CONTAINER", SLIDE_CONCEPT.library, { "0040A050": el("CS", "SEPARATE") }), [
      withChildren(item("CONTAINS", "CONTAINER", SLIDE_CONCEPT.libraryGroup, { "0040A050": el("CS", "SEPARATE") }),
        [...images.values()].map((image) => item("CONTAINS", "IMAGE", null, { "00081199": seq(sopRefItem({ sopClass: image.sopClass, sop: image.sop })) }))),
    ]),
  ];
  if (groups.length) content.push(withChildren(item("CONTAINS", "CONTAINER", SLIDE_CONCEPT.imagingMeasurements, { "0040A050": el("CS", "SEPARATE") }), groups));

  // SR Document General
  ds["00080023"] = el("DA", daOf(when, facts)); // ContentDate
  ds["00080033"] = el("TM", tmOf(when, facts));
  ds["0040A491"] = el("CS", "COMPLETE"); // CompletionFlag
  ds["0040A493"] = el("CS", "UNVERIFIED"); // VerificationFlag
  const request = referencedRequest(facts);
  if (request) ds["0040A370"] = seq(request); // ReferencedRequestSequence
  ds["0040A372"] = empty("SQ"); // PerformedProcedureCodeSequence (2)
  ds["0040A375"] = seq(...evidenceSequence([...images.values()].map((i) => ({ study: facts.studyUid, series: imageSeriesUid, sop: i.sop, sopClass: i.sopClass }))));

  // SR Document Content (root)
  ds["0040A040"] = el("CS", "CONTAINER");
  ds["0040A043"] = codeSeq(...SLIDE_CONCEPT.report);
  ds["0040A050"] = el("CS", "SEPARATE");
  ds["0040A504"] = seq({ "00080105": el("CS", "DCMR"), "0040DB00": el("CS", "1500") }); // ContentTemplateSequence
  ds["0040A730"] = seq(...content);
  if (usesScheme(content, "99DV")) {
    ds["00080110"] = seq({
      "00080102": el("SH", "99DV"), // CodingSchemeDesignator
      "00080115": el("ST", "dcmnorm viewer measurement concepts"), // CodingSchemeName
      "00080116": el("ST", "dcmnorm"), // CodingSchemeResponsibleOrganization
    });
  }

  privateRecords(ds, {
    v: RECORDS_VERSION,
    kind: "slide",
    saveId,
    savedAt: when.toISOString(),
    by: owner,
    series: imageSeriesUid,
    measurements: list.map(storedRecord),
    ...(Array.isArray(deleted) && deleted.length ? { deleted: deleted.map(({ id, token }) => ({ id: String(id), token: String(token) })) } : {}),
  });
  if (marker) privateMarker(ds, marker);
  return { kind: "sr", dataset: ds, sopInstanceUid, seriesInstanceUid, imageSeriesUid };
}


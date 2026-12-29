// How a pane showed what it showed, as an extension keeps it and gives it back (docs/viewer-host-contract.md section 9.3:
// view.state().view, an annotation's view, view.open({ view })). Plain JSON that a host keeps, and may read: of version 1 each
// member keeps its name and meaning (types/contract.d.ts SavedView has the units). A member may be added in version 1; one
// that goes or gets another meaning makes version 2.
//
//   { version: 1, study, series, sop, frame,   the image; of a plane, a volume or tiles the one under it (the first one)
//     view,    view-state.js' view without `layout`; null for a slide
//     slide,   SlideViewport.getSlideView(), or null
//     tiles,   the grid of tiles, "2x2", or null: it is said, not restored
//     fusion,  { base: the series' colour map or null, overlay: { study, series, sop, colormap, opacity, window, hidden } or
//              null }, PaneFusion.kept(); null without colours, and in 3D, where none are drawn. Absent: it isn't known
//     segmentations,  the segmentations of the study that were shown, by their SOP Instance UIDs; absent: it isn't known, or there were none to show
//     frameOfReference }  the image's, or null: a plane's and a camera's place is in it
//
// `version`, `study`, `series`, `sop` and `frame` mean the same in every version. What it is of is shown exactly or not at
// all; how it was shown is restored part by part, and the parts that couldn't be are named (PARTS). Pure: node tests in
// test/saved-view.test.js.

export const VERSION = 1;
export const PARTS = Object.freeze([
  "version", "study", "series", "image", "window", "zoom", "pan", "rotation", "invert", "plane", "slab", "camera", "preset",
  "crop", "presentation", "fusion", "tiles", "slide", "time", "segmentations",
]);

const PLANES = ["axial", "coronal", "sagittal", "oblique", "3d"];
const PROJECTIONS = ["mip", "minip", "average"];
const MAX_SLAB_MM = 50;
const MAX_MM = 1e5; // farther from the origin than any patient is
const MAX_PIXELS = 1e7; // more than the widest slide has
const MAX_PAN = 1e5; // image pixels
const MAX_VALUE = 1e9; // of a window: pixel values are far below
const MIN_WIDTH = 1e-6;
const MAX_SEGMENTATIONS = 1000;
const UID = /^[0-9]+(\.[0-9]+)*$/;

const isObject = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const isNumber = (v) => typeof v === "number" && Number.isFinite(v);
const isUid = (v) => typeof v === "string" && v.length <= 64 && UID.test(v);
const isPositive = (v) => isNumber(v) && v > 0;
const areNumbers = (v, n) => Array.isArray(v) && v.length === n && v.every(isNumber);
const areSwitches = (...all) => all.every((v) => typeof v === "boolean");
const length = (v) => Math.hypot(...v);
const dot = (a, b) => a.reduce((sum, x, i) => sum + x * b[i], 0);

export function saveView({ study, series, sop = null, frame = null, view = null, slide = null, tiles = null, fusion, frameOfReference = null, segmentations = [], hasSegmentations = false }) {
  const { layout, ...shown } = view || {};
  const colours = fusion === undefined ? {} : { fusion };
  const frameOf = isUid(frameOfReference) ? frameOfReference : null;
  return { version: VERSION, study, series, sop, frame, view: view && !slide ? shown : null, slide, tiles, ...colours, ...(hasSegmentations ? { segmentations } : {}), frameOfReference: frameOf };
}

const isWithin = (v, most) => isNumber(v) && Math.abs(v) <= most;
const isWindow = (w) => isObject(w) && isWithin(w.center, MAX_VALUE) && isWithin(w.width, MAX_VALUE) && w.width >= MIN_WIDTH;

// Two directions that span a plane.
function isBasis(basis) {
  if (!Array.isArray(basis) || !areNumbers(basis[0], 3) || !areNumbers(basis[1], 3)) return false;
  const [a, b] = [length(basis[0]), length(basis[1])];
  return a > 1e-6 && b > 1e-6 && Math.abs(dot(basis[0], basis[1])) < 0.1 * a * b;
}

function readVolume(given, lacks) {
  const vr = isObject(given) ? given : {};
  const out = { preset: null, shading: vr.shading !== false, clip: null };
  if (typeof vr.preset === "string" && typeof vr.shading === "boolean") out.preset = vr.preset;
  else lacks.add("preset");
  if (isPositive(vr.spacingMm)) out.spacingMm = vr.spacingMm;
  else lacks.add("zoom");
  if (areNumbers(vr.crop, 6) && [0, 1, 2].every((i) => vr.crop[i] >= 0 && vr.crop[i] < vr.crop[i + 3] && vr.crop[i + 3] <= 1)) out.crop = vr.crop;
  else if (vr.crop !== undefined) lacks.add("crop");
  if (isObject(vr.clip)) out.clip = { flip: !!vr.clip.flip };
  return out;
}

/** How many volumes the series `uid` of a study entry has: each image of many frames is one, and the single-frame images of
 * each part of it (a series the study list split) together one. */
export function volumesOf(entry, uid) {
  let volumes = 0;
  for (const part of ((entry && entry.seriesList) || []).filter((s) => s.seriesInstanceUID === uid)) {
    const images = part.instances || [];
    const many = images.filter((i) => Number(i.numberOfFrames) > 1).length;
    volumes += many + (images.length > many ? 1 : 0);
  }
  return volumes;
}

/** What the place of a plane, or of a volume's camera, is called in PARTS. */
export const placeName = (mpr) => (mpr.plane === "3d" ? "camera" : "plane");

function readPlane(mpr, lacks) {
  const isVolume = isObject(mpr) && mpr.plane === "3d";
  if (!isObject(mpr) || !PLANES.includes(mpr.plane)) {
    lacks.add("plane");
    return null;
  }
  const out = { plane: mpr.plane, slabMm: 0, projection: "mip" };
  if (isUid(mpr.seriesUid)) out.seriesUid = mpr.seriesUid;
  const { timePoint } = mpr;
  if (isObject(timePoint) && isUid(timePoint.sop)) out.timePoint = { sop: timePoint.sop, ...(Number.isInteger(timePoint.frame) && timePoint.frame > 0 ? { frame: timePoint.frame } : {}) };
  else if (timePoint) lacks.add("time");
  if (isBasis(mpr.basis) && areNumbers(mpr.origin, 3) && mpr.origin.every((x) => Math.abs(x) <= MAX_MM)) {
    out.basis = mpr.basis;
    out.origin = mpr.origin;
  } else lacks.add(placeName(mpr));
  if (isVolume) out.vr = readVolume(mpr.vr, lacks);
  else if (isNumber(mpr.slabMm) && mpr.slabMm >= 0 && mpr.slabMm <= MAX_SLAB_MM && PROJECTIONS.includes(mpr.projection)) {
    out.slabMm = mpr.slabMm;
    out.projection = mpr.projection;
  } else lacks.add("slab");
  return out;
}

function readShown(given, lacks) {
  if (!isObject(given)) {
    for (const part of ["window", "zoom", "pan", "rotation", "invert"]) lacks.add(part);
    return null;
  }
  const out = { window: null, zoom: 1, pan: [0, 0], rotation: 0, flipH: false, flipV: false, invert: false, presentationState: null, mpr: null };
  const take = (part, isRight, ...names) => {
    if (isRight) for (const name of names) out[name] = given[name];
    else lacks.add(part);
  };
  take("window", given.window === null || isWindow(given.window), "window");
  take("zoom", isPositive(given.zoom), "zoom");
  take("pan", areNumbers(given.pan, 2) && given.pan.every((v) => isWithin(v, MAX_PAN)), "pan");
  take("rotation", [0, 90, 180, 270].includes(given.rotation) && areSwitches(given.flipH, given.flipV), "rotation", "flipH", "flipV");
  take("invert", areSwitches(given.invert), "invert");
  take("presentation", given.presentationState === null || isUid(given.presentationState), "presentationState");
  if (given.mpr !== null) out.mpr = readPlane(given.mpr, lacks);
  return out;
}

// The colours, or null when they can't be told.
function readFusion(given) {
  const isName = (v) => typeof v === "string" && v.length <= 64;
  const isBase = isObject(given) && (given.base === null || isName(given.base));
  if (!isBase) return null;
  const { base, overlay } = given;
  if (overlay === null) return { base, overlay };
  if (!isObject(overlay)) return null;
  const { study, series, sop, colormap, opacity, window, hidden } = overlay;
  const isPlaced = isUid(study) && isUid(series) && (sop === null || isUid(sop));
  const isRange = window === null || (isObject(window) && isWithin(window.low, MAX_VALUE) && isWithin(window.width, MAX_VALUE) && window.width >= MIN_WIDTH);
  if (!isPlaced || !isRange || !isName(colormap) || !isNumber(opacity) || opacity < 0 || opacity > 1 || !areSwitches(hidden)) return null;
  return { base, overlay: { study, series, sop, colormap, opacity, window: window && { low: window.low, width: window.width }, hidden } };
}

const SLIDE_NUMBERS = ["centerX", "centerY", "focalPlane", "opticalPath", "rotation"];
const isSlide = (s) =>
  isObject(s) && SLIDE_NUMBERS.every((name) => isWithin(s[name], MAX_PIXELS)) && isPositive(s.scale) && areSwitches(s.flipH, s.flipV) &&
  (s.level === "auto" || (Number.isInteger(s.level) && s.level >= 0));

/**
 * What can be used of a saved view, whatever it is: never throws.
 * -> { place: { study, series, sop, frame }, each null when it isn't said, view, slide, fusion (undefined: not said),
 *      frameOfReference, lacks: Set of PARTS }
 */
export function readView(given) {
  const lacks = new Set();
  const saved = isObject(given) ? given : {};
  const { study, series, sop, frame } = saved;
  const place = {
    study: isUid(study) ? study : null,
    series: isUid(series) ? series : null,
    sop: isUid(sop) ? sop : null,
    frame: Number.isInteger(frame) && frame >= 1 ? frame : null,
  };
  if ((sop !== null && !place.sop) || (frame !== null && !place.frame)) lacks.add("image");
  if (saved.version !== VERSION) {
    lacks.add("version");
    return { place, view: null, slide: null, segmentations: null, frameOfReference: null, lacks };
  }
  if (saved.tiles !== null) lacks.add("tiles");
  const { segmentations: listed } = saved;
  const segmentations = Array.isArray(listed) && listed.length <= MAX_SEGMENTATIONS && listed.every(isUid) ? listed : null;
  if (listed !== undefined && !segmentations) lacks.add("segmentations");
  if (saved.slide !== null) {
    if (!isSlide(saved.slide)) lacks.add("slide");
    return { place, view: null, slide: isSlide(saved.slide) ? saved.slide : null, segmentations, frameOfReference: null, lacks };
  }
  const view = readShown(saved.view, lacks);
  const { frameOfReference = undefined, fusion: colours } = saved;
  const fusion = colours ? readFusion(colours) : colours;
  if (colours && !fusion) lacks.add("fusion");
  // A place in a frame that can't be told is none.
  if (view && view.mpr && view.mpr.basis && frameOfReference !== null && !isUid(frameOfReference)) {
    lacks.add(placeName(view.mpr));
    delete view.mpr.basis;
    delete view.mpr.origin;
  }
  return { place, view, slide: null, fusion, segmentations, frameOfReference: isUid(frameOfReference) ? frameOfReference : null, lacks };
}

const near = (a, b, by) => Math.abs(a - b) <= by;
const allNear = (a, b, by) => a.every((x, i) => near(x, b[i], by));
const isSameWindow = (a, b) => (a && b ? near(a.center, b.center, 0.5) && near(a.width, b.width, 0.5) : !a && !b);
const isSameSize = (a, b) => near(a, b, 0.01 * Math.max(a, b));
const isSamePlace = (a, b) => [0, 1].every((i) => allNear(unit(a.basis[i]), b.basis[i], 1e-3)) && allNear(a.origin, b.origin, 0.1);
const unit = (v) => v.map((x) => x / length(v));

/** The parts of `wanted` (readView's view) that the pane doesn't show, by what it says now (`now`: its own view). */
export function lacking(wanted, now) {
  const lacks = new Set();
  if (!now) return new Set(["window", "zoom", "pan", "rotation", "invert"]);
  const need = (part, holds) => holds || lacks.add(part);
  need("window", isSameWindow(wanted.window, now.window));
  need("zoom", isSameSize(wanted.zoom, now.zoom));
  need("pan", allNear(wanted.pan, now.pan, 1));
  need("rotation", wanted.rotation === now.rotation && wanted.flipH === now.flipH && wanted.flipV === now.flipV);
  need("invert", wanted.invert === now.invert);
  need("presentation", wanted.presentationState === now.presentationState);
  const [plane, shown] = [wanted.mpr, now.mpr];
  if (!plane) return lacks;
  const isThere = !!shown && shown.plane === plane.plane;
  const at = (isThere && shown.timePoint) || {};
  need("time", !plane.timePoint || (plane.timePoint.sop === at.sop && plane.timePoint.frame === at.frame));
  if (plane.plane !== "3d") {
    need("plane", isThere && (!plane.basis || isSamePlace(plane, shown)));
    need("slab", isThere ? near(plane.slabMm, shown.slabMm, 0.01) && plane.projection === shown.projection : !plane.slabMm);
    return lacks;
  }
  const { vr } = plane;
  const is = isThere ? shown.vr : null;
  need("camera", isThere && (!plane.basis || isSamePlace(plane, shown)));
  need("preset", !!is && (!vr.preset || (vr.preset === is.preset && vr.shading === is.shading)));
  need("zoom", !!is && (!vr.spacingMm || (!!is.spacingMm && isSameSize(vr.spacingMm, is.spacingMm))));
  const isSameCrop = !!is && (vr.crop && is.crop ? allNear(vr.crop, is.crop, 1e-3) : !vr.crop && !is.crop);
  need("crop", is ? isSameCrop && !!vr.clip === !!is.clip : !vr.crop && !vr.clip);
  return lacks;
}

/**
 * Whether nothing of a volume can be seen in `mpr` (readView's, with its place).
 * box: { center, halves: the half edges as three vectors }, mm; field: [width, height] of what the pane shows, mm
 */
export function missesVolume(mpr, { center, halves }, field) {
  const [row, col] = mpr.basis.map(unit);
  const normal = unit([row[1] * col[2] - row[2] * col[1], row[2] * col[0] - row[0] * col[2], row[0] * col[1] - row[1] * col[0]]);
  const off = mpr.origin.map((v, i) => v - center[i]);
  const isOut = (direction, seen) => Math.abs(dot(off, direction)) > halves.reduce((sum, half) => sum + Math.abs(dot(half, direction)), 0) + seen / 2;
  // A camera sees all of the depth.
  return isOut(row, field[0]) || isOut(col, field[1]) || (mpr.plane !== "3d" && isOut(normal, 0));
}

/** The parts of `wanted` (readView's slide) that the slide in the pane doesn't show (`now`: its getSlideView()). */
export function lackingSlide(wanted, now) {
  if (!now) return new Set(["slide"]);
  const lacks = new Set();
  const turn = Math.abs((((wanted.rotation - now.rotation) % 360) + 540) % 360 - 180);
  if (["level", "focalPlane", "opticalPath"].some((name) => wanted[name] !== now[name])) lacks.add("slide");
  if (!isSameSize(wanted.scale, now.scale)) lacks.add("zoom");
  if (!["centerX", "centerY"].every((name) => near(wanted[name], now[name], Math.max(1, 2 / now.scale)))) lacks.add("pan");
  if (!(turn < 0.1) || wanted.flipH !== now.flipH || wanted.flipV !== now.flipV) lacks.add("rotation");
  return lacks;
}

/** The parts' names, in the order of PARTS. */
export const inOrder = (lacks) => PARTS.filter((part) => lacks.has(part));

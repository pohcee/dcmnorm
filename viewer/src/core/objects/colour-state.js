// Colour presentation states: a series in the colours of a map as a Pseudo-Color Softcopy Presentation State (PS3.3 A.33.3),
// and a series in colour over another one in gray as a Blending Softcopy Presentation State (A.33.4), so that any viewer that knows them
// shows a PET, or a PET over its CT, as it was seen here (src/viewer/colour-state.js reads them).
//
//   buildColourState({facts, metadata, base, overlay?, colormap, lut, registrations?, by, user, supersedes, now?})
//     -> {kind: "gsps", dataset, sopInstanceUid, seriesInstanceUid}
//
// base, overlay   {study, series, images: [{sop, sopClass, header}], window: {low, width} | null}: all images of a series, header the
//                 instance's metadata, the window in the values that the header's rescale gives. overlay also has `opacity`, 0 to 1,
//                 and `transparentBelow`: whether nothing of it is drawn below its window, which the object can't say but for the records
// colormap, lut   the name of the map (colormaps.js) and its table, RGBA8: of the overlay when there is one, else of the base
// registrations   [{study, series, sop, sopClass}] the REG objects that say where the overlay is, in another frame of reference
//
// The rescale is part of a presentation state: one without it is applied to the stored values, whatever the images say. Images that
// don't share one (a PET with a slope for each slice) therefore have none here, and a window in stored values each: the same picture.
// Marker set "colours:<base series>", or "colours:<base series>|<overlay series>". The private records name the map.
import {
  SOP_CLASS, SERIES, el, empty, seq, baseDataset, privateRecords, privateMarker, sopRefItem, evidenceSequence, lo, pn, isUid,
  randomUid, seriesUidFor, nextInstanceNumber,
} from "./common.js";
import { srgbInputProfile } from "./srgb-profile.js";

export const COLOUR_LABEL = "DV_COLOUR";

const textOf = (v) => String(Array.isArray(v) ? v[0] ?? "" : v ?? "").trim();
const first = (v) => (Array.isArray(v) ? v[0] : v);
const num = (v) => (textOf(v) !== "" && Number.isFinite(Number(textOf(v).split("\\")[0])) ? Number(textOf(v).split("\\")[0]) : null);
const base64 = (bytes) => btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(""));
// A DS has 16 characters.
const ds = (v) => el("DS", Number(Number(v).toPrecision(9)));

/** The marker set of the colours of a series, or of one over another. */
export const colourSetOf = (base, overlay) => `colours:${base}${overlay ? `|${overlay}` : ""}`;

// The rescale of each frame: [{frames: [k...] | null (all), slope, intercept, type}].
function rescalesOf(header) {
  const read = (from) => {
    const [slope, intercept] = [num(from && from.RescaleSlope), num(from && from.RescaleIntercept)];
    return slope === null || slope === 0 || intercept === null ? null : { slope, intercept, type: textOf(from.RescaleType) };
  };
  const group = (from) => read(first((from || {}).PixelValueTransformationSequence));
  const all = read(header) || group(first(header.SharedFunctionalGroupsSequence));
  if (all) return [{ frames: null, ...all }];
  const frames = Array.isArray(header.PerFrameFunctionalGroupsSequence) ? header.PerFrameFunctionalGroupsSequence.map(group) : [];
  if (!frames.length || frames.some((f) => !f)) return [{ frames: null, slope: 1, intercept: 0, type: "", none: true }];
  const by = new Map();
  frames.forEach((f, i) => {
    const key = `${f.slope}/${f.intercept}`;
    if (!by.has(key)) by.set(key, { ...f, frames: [] });
    by.get(key).frames.push(i + 1);
  });
  return by.size === 1 ? [{ ...[...by.values()][0], frames: null }] : [...by.values()];
}

const refOf = ({ sop, sopClass }, frames) => sopRefItem({ sopClass, sop, frames: frames || [] });

// Presentation State Relationship: the images, one item for each SOP class.
function relationship({ series, images }) {
  const byClass = new Map();
  for (const image of images) byClass.set(image.sopClass, [...(byClass.get(image.sopClass) || []), image]);
  return seq(...[...byClass.values()].map((list) => ({ "0020000E": el("UI", series), "00081140": seq(...list.map((image) => refOf(image))) })));
}

// Modality LUT and Softcopy VOI LUT of a series. LINEAR_EXACT: from the window's lower edge to its upper one, however narrow.
function look({ images, window }, modality) {
  const parts = images.flatMap((image) => rescalesOf(image.header || {}).map((rescale) => ({ image, ...rescale })));
  const one = parts.every((p) => p.slope === parts[0].slope && p.intercept === parts[0].intercept);
  const out = {};
  if (one && !parts[0].none) {
    Object.assign(out, { "00281052": ds(parts[0].intercept), "00281053": ds(parts[0].slope), "00281054": el("LO", lo(parts[0].type) || (modality === "CT" ? "HU" : "US")) });
  }
  if (!window) return out;
  const item = (low, width) => ({ "00281050": ds(low + width / 2), "00281051": ds(width), "00281056": el("CS", "LINEAR_EXACT") });
  out["00283110"] = one
    ? seq(item(window.low, window.width))
    : seq(...parts.map((p) => {
      const ends = [window.low, window.low + window.width].map((v) => (v - p.intercept) / p.slope);
      return { "00081140": seq(refOf(p.image, p.frames)), ...item(Math.min(...ends), Math.abs(ends[1] - ends[0])) };
    }));
  return out;
}

// The whole of each image, one item for each size.
function displayedArea({ images }) {
  const bySize = new Map();
  for (const image of images) {
    const { Columns, Rows, PixelSpacing, ImagerPixelSpacing } = image.header || {};
    const size = [num(Columns), num(Rows)];
    if (!(size[0] > 0) || !(size[1] > 0)) throw new Error("the size of an image isn't known");
    const spacing = [PixelSpacing, ImagerPixelSpacing].map((v) => (Array.isArray(v) ? v : String(v ?? "").split("\\")).map(Number)).find((v) => v.length === 2 && v.every((x) => x > 0));
    const aspect = spacing && spacing[0] !== spacing[1] ? spacing.map((v) => Math.round(v * 1000)) : [1, 1];
    const key = [...size, ...aspect].join("/");
    if (!bySize.has(key)) bySize.set(key, { size, aspect, images: [] });
    bySize.get(key).images.push(image);
  }
  return seq(...[...bySize.values()].map((g) => ({
    ...(bySize.size > 1 ? { "00081140": seq(...g.images.map((image) => refOf(image))) } : {}),
    "00700052": el("SL", 1, 1), // DisplayedAreaTopLeftHandCorner
    "00700053": el("SL", ...g.size), // DisplayedAreaBottomRightHandCorner
    "00700100": el("CS", "SCALE TO FIT"), // PresentationSizeMode
    "00700102": el("IS", ...g.aspect), // PresentationPixelAspectRatio
  })));
}

// Palette Color Lookup Table: 16 bits an entry, the most widely read form.
function palette(lut) {
  const size = lut.length / 4;
  const out = {};
  for (let c = 0; c < 3; c += 1) {
    const bytes = new Uint8Array(size * 2);
    for (let i = 0; i < size; i += 1) bytes.fill(lut[i * 4 + c], i * 2, i * 2 + 2);
    out[`0028110${c + 1}`] = el("US", size, 0, 16);
    out[`0028120${c + 1}`] = { vr: "OW", InlineBinary: base64(bytes) };
  }
  return out;
}

export function buildColourState({ facts, metadata, base, overlay = null, colormap, lut, registrations = [], label, by, user, supersedes = [], now }) {
  const sides = overlay ? [base, overlay] : [base];
  for (const { series, images } of sides) {
    if (!isUid(series) || !images.length) throw new Error("the series has no images");
    if (images.some(({ sop, sopClass }) => !isUid(sop) || !isUid(sopClass))) throw new Error("the type of an image isn't known");
  }
  const when = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const sopClass = overlay ? SOP_CLASS.BLENDING_PS : SOP_CLASS.PSEUDO_COLOR_PS;
  const seriesInstanceUid = seriesUidFor(metadata, "colours") || randomUid();
  const sopInstanceUid = randomUid();
  const out = baseDataset({ facts, sopClass, sopInstanceUid, seriesInstanceUid, series: SERIES.colours, instanceNumber: nextInstanceNumber(metadata, seriesInstanceUid), now: when });

  // Presentation State Identification
  out["00700080"] = el("CS", COLOUR_LABEL);
  out["00700081"] = el("LO", lo(label || (overlay ? "Fusion" : "Colour map")));
  out["00700082"] = el("DA", out["00080012"].Value[0]);
  out["00700083"] = el("TM", out["00080013"].Value[0]);
  out["00700084"] = pn(by) ? el("PN", pn(by)) : empty("PN");
  if (pn(by)) out["00081070"] = el("PN", pn(by));

  const modalityOf = ({ images }) => textOf((images[0].header || {}).Modality).toUpperCase();
  if (overlay) {
    const item = (side, position) => ({
      "00700405": el("CS", position),
      "0020000D": el("UI", side.study),
      "00081115": relationship(side),
      ...look(side, modalityOf(side)),
    });
    out["00700402"] = seq(item(base, "UNDERLYING"), item(overlay, "SUPERIMPOSED"));
    out["00700403"] = el("FL", Math.max(0, Math.min(1, Number(overlay.opacity))));
    const named = evidenceSequence(registrations);
    if (named.length) out["00700404"] = seq(...named);
  } else {
    out["00081115"] = relationship(base);
    Object.assign(out, look(base, modalityOf(base)));
  }
  out["0070005A"] = displayedArea(base);
  Object.assign(out, palette(lut));
  out["00282000"] = { vr: "OB", InlineBinary: base64(srgbInputProfile()) };
  out["00282002"] = el("CS", "SRGB");

  privateRecords(out, { v: 1, savedAt: when.toISOString(), by: String(user || by || ""), colormap: String(colormap || ""), ...(overlay ? { transparentBelow: !!overlay.transparentBelow } : {}) });
  privateMarker(out, { user: String(user || by || ""), set: colourSetOf(base.series, overlay && overlay.series), supersedes: [...new Set(supersedes.filter(isUid))], savedAt: when.toISOString() });
  return { kind: "gsps", dataset: out, sopInstanceUid, seriesInstanceUid };
}

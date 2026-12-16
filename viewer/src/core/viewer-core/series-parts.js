// What the images of a series are listed as: one entry, or several parts (clips, mammography views), or one slide; and
// the picture that stands for each. The one rule of the viewer's series list (src/viewer/study-store.js, which adds the
// other kinds of object) and of the headless preparer (src/prepare/plan.js). Pure functions over image records:
// {sopClassUID, InstanceNumber, numberOfFrames, imageType, totalPixelMatrixColumns, totalPixelMatrixRows, columns,
// rows, laterality, viewPosition}, with values as the flat metadata has them.

export const WSI_SOP_CLASS_UID = "1.2.840.10008.5.1.4.1.1.77.1.6";

export function parseDicomNumeric(value) {
  if (Array.isArray(value)) {
    if (value.length === 0) return null;
    return parseDicomNumeric(value[0]);
  }
  if (value != null && typeof value === "object") {
    if (Object.prototype.hasOwnProperty.call(value, "Value")) {
      return parseDicomNumeric(value.Value);
    }
  }
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

export function dicomText(value) {
  if (Array.isArray(value)) return value.length > 0 ? dicomText(value[0]) : "";
  if (value != null && typeof value === "object") {
    if (Object.prototype.hasOwnProperty.call(value, "Alphabetic")) return dicomText(value.Alphabetic);
    if (Object.prototype.hasOwnProperty.call(value, "Value")) return dicomText(value.Value);
    return "";
  }
  return value == null ? "" : String(value).trim();
}

export function getFrameCountForInstance(instanceInfo) {
  const count = Math.floor(parseDicomNumeric(instanceInfo && instanceInfo.numberOfFrames));
  if (!Number.isFinite(count) || count <= 1) return 1;
  return count;
}

/** A record's place in its series: its InstanceNumber, or `fallback`. */
export function instanceOrderValue(instance, fallback) {
  const numeric = Number(instance.InstanceNumber);
  if (Number.isFinite(numeric)) return numeric;
  return fallback;
}

/** An image record's laterality and viewPosition, from the instance's own metadata (not its series' first one's). */
export function viewFields(metadata) {
  const laterality = dicomText(metadata.ImageLaterality) || dicomText(metadata.Laterality);
  const viewPosition = dicomText(metadata.ViewPosition);
  return { laterality: laterality || null, viewPosition: viewPosition || null };
}

/** "R CC", "L MLO", "R" or "CC" for an image record, "" with neither value. */
export function getImageViewLabel(inst) {
  return [inst.laterality, inst.viewPosition]
    .map((v) => dicomText(v).toUpperCase())
    .filter(Boolean)
    .join(" ");
}

/** Value 3 of a record's ImageType ("A\\B\\C" string or array): VOLUME, THUMBNAIL, LABEL, OVERVIEW, or "". */
export function wsiImageTypeValue3(instance) {
  const raw = instance ? instance.imageType : null;
  const parts = Array.isArray(raw) ? raw : String(raw == null ? "" : raw).split("\\");
  return String(parts[2] == null ? "" : parts[2]).trim().toUpperCase();
}

/**
 * The slide an all-WSI series is, or null (no image, or any image that is not a whole slide image: a
 * mixed series stays a normal series). Levels are everything but LABEL and OVERVIEW, base first (largest
 * total pixel matrix columns, then rows; stable, so of two same-size instances the first given wins),
 * same-size duplicates dropped - the same order and tie-breaks as the core's pyramid_from. The per-axis
 * aspect filter is not here (slide-model). The thumbnail is the THUMBNAIL level, else the smallest level: never the
 * label, and never the OVERVIEW (a macro image of the whole glass, which often shows the label and so the patient's
 * name; it stays behind its button like the label). A series of only a LABEL and an OVERVIEW has none. Known limit:
 * when it is a multi-tile level, the thumbnail is its first tile.
 */
export function groupSlideSeries(images) {
  if (images.length === 0 || !images.every((inst) => inst.sopClassUID === WSI_SOP_CLASS_UID)) return null;
  const size = (inst) => {
    const cols = parseDicomNumeric(inst.totalPixelMatrixColumns);
    const rows = parseDicomNumeric(inst.totalPixelMatrixRows);
    return [
      cols != null ? cols : parseDicomNumeric(inst.columns) || 0,
      rows != null ? rows : parseDicomNumeric(inst.rows) || 0,
    ];
  };
  let label = null;
  let overview = null;
  const candidates = [];
  for (const inst of images) {
    const type = wsiImageTypeValue3(inst);
    if (type === "LABEL") label = label || inst;
    else if (type === "OVERVIEW") overview = overview || inst;
    else candidates.push(inst);
  }
  const sorted = candidates
    .map((inst, order) => ({ inst, size: size(inst), order }))
    .sort((a, b) => b.size[0] - a.size[0] || b.size[1] - a.size[1] || a.order - b.order);
  const levels = [];
  let previous = null;
  for (const entry of sorted) {
    if (previous && previous[0] === entry.size[0] && previous[1] === entry.size[1]) continue;
    previous = entry.size;
    levels.push(entry.inst);
  }
  // A lone THUMBNAIL series makes the thumbnail its own base level. The THUMBNAIL is chosen before same-size
  // levels are dropped, so one the size of a level is still the thumbnail.
  const thumbnails = sorted.map((entry) => entry.inst).filter((inst) => wsiImageTypeValue3(inst) === "THUMBNAIL");
  const thumbnail = thumbnails.pop() || (levels.length ? levels[levels.length - 1] : null);
  // Every instance of the slide, a dropped same-size one included: a reference to any of them is to this slide.
  return { levels, label, overview, thumbnail, members: images };
}

/**
 * Which of a series' images (in display order) are listed apart: {multiframes, views, splitViews}.
 *   multiframes  each is a part of its own: every multiframe image, when there are two images or more;
 *   views        Map of view label -> its stills, in order of first appearance: when the images differ in (laterality,
 *                view position), >= 2 distinct pairs among those with a value (splitViews).
 * The others stay together. The images of a slide are never apart.
 */
export function splitImages(images) {
  const isSlide = groupSlideSeries(images) !== null;
  const multiframes = !isSlide && images.length >= 2 ? images.filter((i) => getFrameCountForInstance(i) > 1) : [];
  const splitViews = !isSlide && new Set(images.map(getImageViewLabel).filter(Boolean)).size >= 2;
  const clips = new Set(multiframes);
  const views = new Map();
  for (const inst of splitViews ? images : []) {
    const label = getImageViewLabel(inst);
    if (!label || clips.has(inst)) continue;
    if (!views.has(label)) views.set(label, []);
    views.get(label).push(inst);
  }
  return { multiframes, views, splitViews };
}

/** The picture of each entry that a series' images (in display order) are listed as, in the list's order. */
export function seriesPictures(images) {
  const slide = groupSlideSeries(images);
  if (slide) return slide.thumbnail ? [slide.thumbnail] : [];
  const { multiframes, views } = splitImages(images);
  const apart = new Set(multiframes);
  for (const stills of views.values()) for (const inst of stills) apart.add(inst);
  const rest = images.find((inst) => !apart.has(inst));
  return [...(rest ? [rest] : []), ...Array.from(views.values(), ([first]) => first), ...multiframes];
}

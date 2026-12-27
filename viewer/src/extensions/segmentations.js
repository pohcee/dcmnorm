// The segmentations as an extension and the host's page read and change them (docs/viewer-host-contract.md "Segments from
// code"), over the session's store and editor (src/viewer/segmentation-store.js, segmentation-edit.js).
//
//   createSegmentations({ DV, live }) -> { segmentations, showSegment, goToSegment, segments }
//     segments   { create, add, update, remove, mask, setActive, importObject, labelOf, release }: `owner` first, the id of the
//                extension that calls, or null for the page. A refusal is an error with a code (DV_SEG_...), and then nothing was changed.
//                release(owner): the extension is gone; what it made is the reader's from then on
//
// Whatever a call needs is read and checked before anything is changed; then all of it is one step of the undo.
import { readSegmentLabel } from "../config/schema.js";

const KINDS = ["manual", "semiautomatic", "automatic"];
const MODES = ["replace", "add", "subtract"];
const HALF = 128;
const SHAPES = "it is of shapes or surfaces, not of pixels";
const TILE = 256; // of what mask() gives of a slide
const MAX_PIXELS = 2 ** 26; // of one plane's mask, on the segmentation's own grid

export function createSegmentations({ DV, live }) {
  const masks = () => globalThis.DVSegmentationMask; // a script of the viewer's, which come after this
  const need = (ok, code, text) => {
    if (!ok) throw masks().segError(code, text);
  };
  const store = () => {
    need(live() && DV.segmentations && DV.segmentationEditor, "DV_SEG_GRID", "no study is open");
    return DV.segmentations;
  };
  const editor = () => store() && DV.segmentationEditor;

  // ---- what is given ----

  function readSource(source) {
    const { kind, name, version } = source || {};
    need(KINDS.includes(kind), "DV_SEG_LABEL", `source.kind must be one of ${KINDS.join(", ")}`);
    const isNamed = typeof name === "string" && name.trim() !== "";
    need(kind === "manual" || isNamed, "DV_SEG_LABEL", `source.name: a segment that is ${kind} needs the name of its algorithm`);
    return { kind, ...(isNamed ? { name: name.trim() } : {}), ...(version ? { version: String(version) } : {}) };
  }

  function readLabel(label) {
    const list = editor().labels;
    const listed = list && label && list.find((l) => l.id === label.id);
    if (list) {
      need(listed, "DV_SEG_LABEL", `there is no label "${label && label.id}" in config.segmentation.labels`);
      return listed;
    }
    const problems = [];
    const read = readSegmentLabel(label, "label", (text) => problems.push(text));
    need(read, "DV_SEG_LABEL", problems[0]);
    return read;
  }

  function found(ref, owner, { isSegment = true } = {}) {
    const one = ref && typeof ref === "object" ? store().find(ref) : null;
    need(one && (one.segment || !isSegment), "DV_SEG_GRID", isSegment ? "there is no such segment" : "there is no such segmentation");
    return owner === undefined ? one : mine(one, owner);
  }

  // While the page holds the unsaved work of another user none is made, changed or removed; what its maker keeps isn't such work.
  const needFree = ({ isKeptElsewhere, readOnly }) => need(isKeptElsewhere || readOnly || !editor().heldFor, "DV_SEG_LOCKED", "the page holds another user's unsaved segments");

  // Read-only is for the reader; of an object that was handed over it is for all.
  function mine(one, owner) {
    const { record, segment } = one;
    need(record.isOwn && !(record.model.readOnly && record.isGiven), "DV_SEG_LOCKED", "it is read-only");
    need((record.model.extension || null) === owner, "DV_SEG_LOCKED", record.model.extension ? `it belongs to the extension "${record.model.extension}"` : "no extension made it");
    need(!segment || !segment.locked, "DV_SEG_LOCKED", "the segment is locked");
    needFree(record.model);
    return one;
  }

  const frameOf = (on) => {
    const { sop, frame = 0 } = on || {};
    need(typeof sop === "string" && sop && Number.isInteger(frame) && frame >= 0, "DV_SEG_GRID", "on must be { sop, frame }, the frame from 0");
    return { sop, frame };
  };
  const planeOf = (model, on) => {
    const { sop, frame } = frameOf(on);
    if (model.grid.kind === "slide") {
      need(slideImages(model).includes(sop), "DV_SEG_GRID", `${sop} is no image of this segmentation`);
      return 0;
    }
    const plane = model.grid.planes.findIndex((p) => p.sources.some((s) => s.sop === sop && s.frame === frame));
    need(plane >= 0, "DV_SEG_GRID", `frame ${frame} of ${sop} is no image of this segmentation`);
    return plane;
  };

  // The images of a slide that name its segmentation's one plane: those of its file, or the level that it was made on.
  function slideImages(model) {
    const { slide } = DV.segmentations.all().find((r) => r.model === model) || {};
    return [...(slide ? slide.references : []), ...model.grid.planes[0].sources.map((s) => s.sop)];
  }

  // Where a plane of a mask goes: all of an image, or on a slide a rectangle of it. {x, y, rows, columns}
  function placeOf(given, mask, { rows, columns }, isSlide) {
    if (!given || given.tile === undefined) {
      const corners = given && given.encoding === "polygons" && Array.isArray(given.polygons) ? given.polygons.flat() : null;
      const of = (k) => corners.reduce((m, p) => Math.max(m, p && p[k]), 0) - corners.reduce((m, p) => Math.min(m, p && p[k]), Infinity);
      const [r, c] = Array.isArray(mask.size) ? mask.size : [];
      const pixels = corners && corners.length ? (of(0) * of(1) * rows * columns) / (r * c) : rows * columns;
      need(!isSlide || !(pixels > MAX_PIXELS), "DV_SEG_LIMIT", `the mask has more than ${MAX_PIXELS} pixels on the slide: give it in tiles`);
      return { x: 0, y: 0, rows, columns };
    }
    const { row, column } = given.tile || {};
    need(isSlide, "DV_SEG_GRID", "only a slide has tiles");
    need([row, column].every((v) => Number.isInteger(v) && v >= 0) && row < rows && column < columns, "DV_SEG_GRID", "tile must be { row, column }: its first pixel in the level's matrix, from 0");
    const size = mask.sourceSize || mask.size;
    need(Array.isArray(size) && size.length === 2 && size.every((v) => Number.isInteger(v) && v > 0), "DV_SEG_GRID", "size must be [rows, columns]");
    need(size[0] * size[1] <= MAX_PIXELS, "DV_SEG_LIMIT", `a tile has at most ${MAX_PIXELS} pixels`);
    return { x: column, y: row, rows: size[0], columns: size[1] };
  }

  // A mask on the segmentation's own planes: [{plane, crop}]; crop null: nothing on it.
  async function readMask(mask, model, isFraction) {
    need(mask && typeof mask === "object" && Array.isArray(mask.planes), "DV_SEG_ENCODING", "a mask is { size, planes }");
    const seen = new Set();
    const isSlide = model.grid.kind === "slide";
    // All at once: the data is taken as it is now, whatever its owner does with it afterwards.
    return Promise.all(mask.planes.map(async (given) => {
      const plane = planeOf(model, given && given.on);
      const image = placeOf(given, mask, model.grid.planes[plane], isSlide);
      const name = `${plane}/${image.x}/${image.y}`;
      need(!seen.has(name), "DV_SEG_GRID", `a ${isSlide ? "tile" : "frame"} is named twice`);
      seen.add(name);
      need(masks().ENCODINGS.includes(given.encoding), "DV_SEG_ENCODING", `encoding must be one of ${masks().ENCODINGS.join(", ")}`);
      masks().checkSize(mask.size, mask.sourceSize, image, !!mask.anyAspect);
      const inside = await masks().decodePlane(given, mask.size, image);
      const crop = inside && { ...inside, x: inside.x + image.x, y: inside.y + image.y };
      if (crop && given.encoding !== "fraction" && isFraction) crop.data = crop.data.map((v) => (v ? 255 : 0));
      if (crop && given.encoding === "fraction" && !isFraction) crop.data = crop.data.map((v) => (v >= HALF ? 1 : 0));
      return { plane, crop };
    }));
  }

  function draw(step, record, segment, planes, mode) {
    const edit = step.draw(record);
    // What the page keeps itself is as it was kept: nothing that code adds takes a pixel from another segment.
    const overlap = record.model.isKeptElsewhere ? "allow" : editor().overlapOf(record);
    if (mode === "replace") for (const plane of record.model.layerOf(segment.slot).planes.keys()) edit.clear(segment.slot, plane);
    for (const { plane, crop } of planes) if (crop) edit.paint(segment.slot, plane, crop, { erase: mode === "subtract", overlap });
  }

  const room = () => need(store().bytes() < DV.SEGMENTATION_MAX_BYTES, "DV_SEG_LIMIT", "there is no room for more segments");

  // ---- the calls ----

  const segments = {
    async create(owner, options) {
      const { on, title = "", readOnly = false, keep = true, encoding, level = null } = options || {};
      need(on && typeof on.series === "string", "DV_SEG_GRID", "on must be { series }, with `sop` for one image of it");
      need(encoding === undefined || ["binary", "labelmap", "fractional", "rtstruct"].includes(encoding), "DV_SEG_ENCODING", 'encoding must be "binary", "labelmap", "fractional" or "rtstruct"');
      const e = editor();
      needFree({ isKeptElsewhere: keep === false, readOnly });
      room();
      const entry = DV.studyStore.getEntry(on.study || DV.getStudyUid());
      const series = ((entry && entry.seriesList) || []).find((s) => s.seriesInstanceUID === on.series && (!on.sop || s.slide || DV.getSeriesImageInstances(s).some((i) => i.sopInstanceUID === on.sop)));
      need(series, "DV_SEG_GRID", "there is no such series in the studies that are open");
      need(!level || (series.slide && level.totalRows > 0 && level.totalColumns > 0), "DV_SEG_GRID", "level is { totalRows, totalColumns } of a slide's image");
      const grid = e.gridFor(entry, { series, sop: on.sop || null, level: level && { rows: level.totalRows, columns: level.totalColumns } });
      const record = e.newRecord(entry.studyInstanceUID, { ...grid, title: String(title || ""), extension: owner, isKeptElsewhere: keep === false });
      need(encoding !== "rtstruct" || (record.model.grid.kind === "planes" && record.model.grid.frameOfReference), "DV_SEG_ENCODING", 'encoding "rtstruct": the images have no place in the patient');
      record.model.readOnly = !!readOnly;
      if (encoding) record.model.encoding = record.kind = encoding;
      e.change("code", (step) => step.addRecord(record));
      return record.id;
    },

    async add(owner, id, given, mask) {
      const { record } = foundOwn({ segmentation: id }, owner);
      const label = readLabel((given || {}).label);
      const source = readSource((given || {}).source);
      room();
      const { model } = record;
      const isFraction = model.encoding === "fractional";
      need(!(model.isShapes || model.isSurfaces) || !mask, "DV_SEG_ENCODING", SHAPES);
      const planes = mask === undefined || mask === null ? [] : await readMask(mask, model, isFraction);
      need(store().record(id) === record, "DV_SEG_GRID", "the segmentation is gone");
      mine({ record }, owner); // the user may be another one by now
      const e = editor();
      return e.change("code", (step) => {
        const segment = step.addSegment(record, e.segmentProps({ label, source }), { fraction: isFraction });
        draw(step, record, segment, planes, "add");
        return segment;
      }).uid;
    },

    async update(owner, ref, change) {
      const { mask, mode = "replace", label, source, dashed } = change || {};
      need(MODES.includes(mode), "DV_SEG_ENCODING", `mode must be one of ${MODES.join(", ")}`);
      const { record, segment } = foundOwn(ref, owner, true);
      const props = {};
      if (label !== undefined) {
        const { name, color, type, category, anatomicRegion, laterality, label: kept } = editor().segmentProps({ label: readLabel(label) });
        Object.assign(props, { name, color: color || segment.color, type, category, anatomicRegion, laterality, label: kept });
      }
      if (source !== undefined) props.source = readSource(source);
      need(!(record.model.isShapes || record.model.isSurfaces) || !mask, "DV_SEG_ENCODING", SHAPES);
      const planes = mask === undefined || mask === null ? null : await readMask(mask, record.model, segment.fraction);
      need(dashed === undefined || Array.isArray(dashed), "DV_SEG_GRID", "dashed must be a list of { sop, frame }");
      const unsure = dashed === undefined ? null : new Set(dashed.map((on) => planeOf(record.model, on)));
      const now = foundOwn(ref, owner, true);
      need(now.record === record && now.segment === segment, "DV_SEG_GRID", "the segment is gone");
      const { dashed: before } = segment;
      if (unsure) segment.dashed = unsure; // drawn with the change
      try {
        if (planes || Object.keys(props).length) {
          editor().change("code", (step) => {
            if (Object.keys(props).length) step.set(record, segment, props);
            if (planes) draw(step, record, segment, planes, mode);
          });
        } else store().redraw();
      } catch (error) {
        segment.dashed = before;
        throw error;
      }
    },

    async remove(owner, ref) {
      const { record, segment } = foundOwn(ref, owner, !!(ref && ref.segment));
      need(segment || !record.model.segments.some((s) => s.locked), "DV_SEG_LOCKED", "a segment of it is locked");
      editor().remove({ segmentation: ref.segmentation, ...(segment ? { segment: segment.uid } : {}) }, "code");
    },

    async mask(owner, ref, options) {
      const { frames, encoding = "bytes", order = "rows" } = options || {};
      need(["bytes", "bits", "rle", "fraction"].includes(encoding), "DV_SEG_ENCODING", 'encoding must be "bytes", "bits", "rle" or "fraction"');
      need(order === "rows" || order === "columns", "DV_SEG_ENCODING", 'order must be "rows" or "columns"');
      const { record, segment } = found(ref);
      need(!record.model || !(record.model.isShapes || record.model.isSurfaces), "DV_SEG_ENCODING", SHAPES);
      await store().whole(record);
      record.keepsAll = false;
      need(record.state === "ready" && !record.isPartial && store().isWhole(record), "DV_SEG_LIMIT", "it is too large to be read whole");
      const { model } = record;
      const wanted = frames ? frames.map((on) => planeOf(model, on)) : [...model.layerOf(segment.slot).planes.keys()].sort((a, b) => a - b);
      const [{ rows, columns }] = model.grid.planes;
      const planes = [];
      if (record.slide) {
        const across = model.tilesAcross(0);
        const on = { sop: store().slideImageOf(record), frame: 0 };
        for (const plane of new Set(wanted)) {
          for (const index of model.tilesWith(segment.slot, plane)) {
            const bytes = model.tileMask(segment.slot, plane, index, { fraction: encoding === "fraction" });
            planes.push({ on, tile: { row: Math.floor(index / across) * TILE, column: (index % across) * TILE }, ...masks().encodePlane(bytes, TILE, TILE, encoding, order) });
          }
        }
        return { size: [TILE, TILE], planes };
      }
      for (const plane of wanted) {
        const bytes = model.maskOf(segment.slot, plane, { fraction: encoding === "fraction" });
        const [source] = model.grid.planes[plane].sources;
        if (bytes && source) planes.push({ on: { sop: source.sop, frame: source.frame }, ...masks().encodePlane(bytes, rows, columns, encoding, order) });
      }
      return { size: [rows, columns], planes };
    },

    setActive(owner, ref) {
      const e = editor();
      if (ref === null || ref === undefined) return void e.setActive(null);
      found(ref);
      return void e.setActive(ref);
    },

    async importObject(owner, given) {
      const isBytes = given instanceof ArrayBuffer || ArrayBuffer.isView(given);
      need(isBytes, "DV_SEG_ENCODING", "the bytes of a DICOM object must be given");
      room();
      const record = await store().readGiven(new Blob([given]), { studyUid: DV.getStudyUid(), extension: owner });
      const image = record.slide ? store()._slideSeriesOf(record) : store().imagesOfGrid(record).next().value;
      need(image, "DV_SEG_GRID", "the images it belongs to are not in the studies that are open");
      needFree(record.model);
      record.studyUid = image.entry.studyInstanceUID;
      editor().change("code", (step) => step.addRecord(record));
      return record.id;
    },

    /** A label as tools.use takes it, checked. */
    labelOf: (label) => readLabel(label),

    release(owner) {
      if (DV.segmentations) DV.segmentations.releaseOwner(owner);
    },
  };

  function foundOwn(ref, owner, isSegment = false) {
    return found(ref, owner, { isSegment });
  }

  // The study's own, and those of the priors that are open.
  const segmentations = () => (live() && DV.segmentations ? DV.segmentations.list() : []);
  const showSegment = (ref, visible) => {
    if (live() && DV.segmentations) DV.segmentations.setVisible(ref, visible);
    return null;
  };
  const activeSegment = () => (live() && DV.segmentationEditor ? DV.segmentationEditor.active : null);
  const goToSegment = async (ref) => live() && !!DV.segmentations && (await DV.segmentations.goTo(ref)) === true;
  return { segmentations, showSegment, goToSegment, activeSegment, segments };
}

/** The calls of `segments` for one owner, as a host sees them. `ask(fn)`: runs it, or says why not. */
export const segmentCalls = (ask) => ({
  create: (options) => ask((s, owner) => s.create(owner, options)),
  add: (id, segment, mask) => ask((s, owner) => s.add(owner, id, segment, mask)),
  update: (ref, change) => ask((s, owner) => s.update(owner, ref, change)),
  remove: (ref) => ask((s, owner) => s.remove(owner, ref)),
  mask: (ref, options) => ask((s, owner) => s.mask(owner, ref, options)),
  importObject: (bytes) => ask((s, owner) => s.importObject(owner, bytes)),
});

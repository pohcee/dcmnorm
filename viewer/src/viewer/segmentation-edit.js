/**
 * Changing segmentations: new ones and their segments, strokes, undo. One per session (viewer-main.js), at DV.segmentationEditor, over the
 * session's store (segmentation-store.js), whose records with isOwn are the ones that are made here. The reader's tools
 * (segmentation-tools.js), the Segments tab and the host's calls (src/extensions/segmentations.js) all go through it.
 *
 *   change(by, fn) -> what fn gives     everything that fn does with the step it is given is one step of the history
 *     step.addRecord, removeRecord, addSegment, removeSegment, set (properties), draw(record) -> an edit of its pixels (segmentation-model.js)
 *     convert (what it is saved as)
 *   beginStroke(at, {erase, extension, label, range}) -> Stroke | null    what the reader draws on an image; null: refused, and said why
 *     at.slide: on a slide (segmentation-layer.js slideOf); at.image is its base level then
 *   levelOn(slide), setLevel(slide, level)   the size that a slide is painted at, {columns, rows, spacing, sop}: that of the segment that is drawn, if there is one
 *   addShape(at, {type, label, extension}, points), changeShape(record, segment, {remove, add}, matrix)   shapes on a slide (segmentation-shapes.js), in
 *     points of the base level; whyNoShape(at, options)
 *   undo(), redo(), canUndo, canRedo
 *   active, setActive(ref, by)          the segment that is drawn; {segmentation, segment} or null
 *   gridFor(entry, {series, image, sop})  the grid of a new segmentation on images of a series
 *   copyOf(id)                          a copy of one that can't be changed, to be changed
 *   on(fn) -> off                       the active segment, the history or the tool's settings are others
 *
 * Refusals are errors with a code (DV_SEG_...), which the host gets as they are and the reader as the status line.
 */
(function (DV) {
  "use strict";
  const { t, tn } = typeof DVI18n !== "undefined" ? DVI18n : require("./i18n.js");
  const M = typeof DVSegmentationModel !== "undefined" ? DVSegmentationModel : require("./segmentation-model.js");
  const Masks = typeof DVSegmentationMask !== "undefined" ? DVSegmentationMask : require("./segmentation-mask.js");
  const Space = typeof DVSegmentationSpace !== "undefined" ? DVSegmentationSpace : require("./segmentation-space.js");
  const { segError } = Masks;
  const slides = () => (typeof DVSegmentationSlide !== "undefined" ? DVSegmentationSlide : require("./segmentation-slide.js")); // eslint-disable-line no-undef

  const shapes = () => (typeof DVSegmentationShapes !== "undefined" ? DVSegmentationShapes : require("./segmentation-shapes.js")); // eslint-disable-line no-undef
  const surfaces = () => (typeof DVSegmentationSurfaces !== "undefined" ? DVSegmentationSurfaces : require("./segmentation-surfaces.js")); // eslint-disable-line no-undef

  const MAX_STEPS = 100;
  const MAX_HISTORY_BYTES = 128 * 1024 * 1024;
  const TOOL_KEY = "dv-viewer-segment-tool";
  const KEPT_TOOL = Object.freeze({ size: 0.04, ball: false, spread: 0.1, through: false }); // what is remembered of the brush
  const SAME_MM = 0.02;
  const MAX_FILL = 2 ** 27; // pixels of an outline's rectangle on a slide
  const FILL_ROWS = 1024; // of it at once
  const MAX_VOLUME = 2 ** 28; // and that a surface is made of
  const SMOOTHING = 10; // times, of a surface
  const MAX_BLOCK = 2 ** 26; // pixels that islands, holes and smoothing work on at once
  const TISSUE = Object.freeze({ value: "85756007", scheme: "SCT", meaning: "Tissue" });

  // The names of the reader's own tools that go by the images' values: what the file says a segment was made with. Not words of the page.
  const BY_VALUE = Object.freeze({ range: "Value range", grow: "Region growing" });
  const isByReader = ({ kind, name }) => kind === "manual" || (kind === "semiautomatic" && Object.values(BY_VALUE).includes(name));

  const near = (a, b, by) => Math.abs(a - b) <= by;
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const isSameSize = (a, b) => a.columns === b.columns && a.rows === b.rows;
  // Where the first pixel of a file's grid is on the images, when its pixels are theirs and it only left out what is empty around them; else null.
  function partOf(places, file, images) {
    const [first] = places.filter(Boolean);
    if (!first) return null;
    const [dx, dy] = [-Math.round(first.matrix[4]) || 0, -Math.round(first.matrix[5]) || 0];
    const isIn = (p) => {
      const { rows, columns } = file.planes[p.plane];
      const [of] = images.planes;
      return [1, 0, 0, 1, -dx, -dy].every((v, i) => near(p.matrix[i], v, i < 4 ? 0.02 / Math.max(rows, columns) : 0.02)) && dx >= 0 && dy >= 0 && dx + columns <= of.columns && dy + rows <= of.rows;
    };
    return places.every((p) => !p || isIn(p)) ? [dx, dy] : null;
  }
  const isIdentity = (m) => [1, 0, 0, 1, 0, 0].every((v, i) => near(m[i], v, 0.01));

  function newUid() {
    return DVMeasurements.newTrackingUid(); // eslint-disable-line no-undef
  }

  /**
   * The grid of the frames `images` (segmentation-store.js imageOf): "planes" when they are parallel, of one size and each at a place of its own, else
   * "image", a plane for each frame. null: they aren't of one size.
   */
  function gridOf(images) {
    const [first] = images;
    if (!first) return null;
    const { rows, columns } = first;
    if (!images.every((i) => i.rows === rows && i.columns === columns && rows > 0 && columns > 0)) return null;
    const plane = (image, geometry) => ({ rows, columns, sources: [{ sop: image.sop, frame: image.frame }], geometry, spacing: image.geometry ? image.geometry.spacing : image.spacing || null });
    const isOne = (image) => {
      const [g, h] = [first.geometry, image.geometry];
      return h && image.frameOfReference === first.frameOfReference && near(dot(g.row, h.row), 1, 1e-4) && near(dot(g.column, h.column), 1, 1e-4) && g.spacing.every((v, k) => near(v, h.spacing[k], 1e-4 * v));
    };
    if (first.geometry && first.frameOfReference && images.every(isOne)) {
      const normal = cross(first.geometry.row, first.geometry.column);
      const sorted = images.map((image) => ({ image, at: dot(image.geometry.position, normal) })).sort((a, b) => a.at - b.at);
      const steps = sorted.slice(1).map((s, i) => s.at - sorted[i].at);
      if (steps.every((step) => step > SAME_MM)) {
        return {
          kind: "planes", isOfImages: true, frameOfReference: first.frameOfReference, matrix: null, planes: sorted.map(({ image }) => plane(image, image.geometry)),
          stepMm: steps.length ? [...steps].sort((a, b) => a - b)[steps.length >> 1] : null,
        };
      }
    }
    return { kind: "image", isOfImages: true, frameOfReference: null, matrix: null, stepMm: null, planes: images.map((image) => plane(image, null)) };
  }

  const hasPlace = (grid) => grid.kind === "planes" && !!grid.frameOfReference;

  // Points of the slide's base level in a record's own.
  const shapesOn = (matrix, points) => {
    const out = [];
    for (let i = 0; i < points.length; i += 2) out.push(...M.apply(matrix, [points[i], points[i + 1]]));
    return out;
  };

  // Pixels that are wholly there, in a segment of fractions.
  const full = (crop) => ({ ...crop, data: crop.data.map((v) => (v ? 255 : 0)) });

  /** One step of the history while it is made, and after. */
  class Step {
    constructor(editor, by) {
      Object.assign(this, { editor, by, parts: [], changes: [], bytes: 0, edits: [], records: new Set() });
    }

    _note(change) {
      const same = this.changes.find((c) => c.segmentation === change.segmentation && c.segment === change.segment && c.what === change.what);
      if (!same) this.changes.push(change);
      else if (change.frames) same.frames = [...(same.frames || []), ...change.frames.filter((f) => !(same.frames || []).some((g) => g.sop === f.sop && g.frame === f.frame))];
    }

    _do(part) {
      part.redo();
      this.parts.push(part);
    }

    addRecord(record) {
      this.records.add(record);
      const { store } = this.editor;
      this._do({ redo: () => store.addOwn(record), undo: () => store.removeOwn(record) });
      this._note({ segmentation: record.id, what: "added" });
      return record;
    }

    removeRecord(record) {
      this.records.add(record);
      const { store } = this.editor;
      this._do({ redo: () => store.removeOwn(record, { isDeleted: true }), undo: () => store.addOwn(record) });
      this._note({ segmentation: record.id, what: "removed" });
    }

    addSegment(record, props, options) {
      this.records.add(record);
      const { model } = record;
      const segment = model.addSegment(props, options);
      this.parts.push({ redo: () => model.segments.push(segment) && model.touch(), undo: () => model.segments.splice(model.segments.indexOf(segment), 1) && model.touch() });
      this._note({ segmentation: record.id, segment: segment.uid, what: "added" });
      return segment;
    }

    removeSegment(record, segment) {
      const { model } = record;
      const edit = this.draw(record);
      for (const plane of [...model.pixelsByPlane(segment.slot).keys(), ...(segment.fraction ? model.layerOf(segment.slot).planes.keys() : [])]) edit.clear(segment.slot, plane);
      const at = model.segments.indexOf(segment);
      this._do({ redo: () => model.segments.splice(model.segments.indexOf(segment), 1) && model.touch(), undo: () => model.segments.splice(at, 0, segment) && model.touch() });
      this._note({ segmentation: record.id, segment: segment.uid, what: "removed" });
    }

    /** Shapes of a segment that come and go: segmentation-shapes.js change(). -> the ids of those that came */
    shapes(record, segment, change) {
      this.records.add(record);
      const { ids, redo, undo } = record.model.change(segment.slot, change);
      this.parts.push({ redo, undo });
      this._note({ segmentation: record.id, segment: segment.uid, what: "mask" });
      if (this.by === "reader" && !isByReader(segment.source) && !segment.edited) this.set(record, segment, { edited: true }, "mask");
      return ids;
    }

    /** Properties of a segment or a record. */
    set(record, segment, change, what = "properties") {
      this.records.add(record);
      const target = segment || record;
      const before = Object.fromEntries(Object.keys(change).map((key) => [key, target[key]]));
      const put = (values) => () => {
        Object.assign(target, values);
        if (what !== "visible") record.model.touch();
      };
      this._do({ redo: put(change), undo: put(before) });
      this._note({ segmentation: record.id, ...(segment ? { segment: segment.uid } : {}), what });
    }

    /** What the record is saved as: "binary", "labelmap", "fractional" or "rtstruct". */
    convert(record, encoding) {
      const { model } = record;
      let other = model.converted(encoding);
      const swap = () => {
        other = model.as(other);
        record.kind = model.encoding;
      };
      this._do({ redo: swap, undo: swap });
      this._note({ segmentation: record.id, what: "properties" });
    }

    /** An edit of the record's pixels; done() ends it. */
    draw(record) {
      this.records.add(record);
      const edit = record.model.beginEdit();
      this.edits.push({ record, edit });
      return edit;
    }

    // Ends the edits: what of each segment is another now is told, and one that a model made is changed by the reader from here on.
    _finish() {
      for (const { record, edit } of this.edits) {
        const { model } = record;
        const changed = edit.changedSlots();
        if (!edit.commit()) continue;
        this.parts.push({ redo: () => edit.swap(), undo: () => edit.swap() });
        for (const [slot, planes] of changed) {
          const segment = model.bySlot(slot);
          if (!segment) continue;
          const frames = [...planes].sort((a, b) => a - b).flatMap((p) => model.grid.planes[p].sources.slice(0, 1).map((s) => ({ sop: s.sop, frame: s.frame })));
          this._note({ segmentation: record.id, segment: segment.uid, what: "mask", ...(model.grid.kind === "slide" ? {} : { frames }) });
          if (this.by === "reader" && !isByReader(segment.source) && !segment.edited) this.set(record, segment, { edited: true }, "mask");
        }
      }
      this.edits = [];
      return this.parts.length > 0;
    }

    undo() {
      for (const part of [...this.parts].reverse()) part.undo();
    }

    redo() {
      for (const part of this.parts) part.redo();
    }
  }

  /**
   * What the reader draws, from the press to the release. On an image, points are the image's; on a plane through the stack (`view`, as in
   * segmentation-space.js) they are patient positions, and a brush's radius is in mm. byValue: {values, range}: only pixels whose value is in it.
   */
  class Stroke {
    constructor(editor, step, { record, segment, place, image, erase, view = null, byValue = null }) {
      Object.assign(this, { editor, step, record, segment, place, image, erase, view, byValue, any: false, isOn: false, isOff: false }); // isOn: some of it met the segmentation's own pixels; isOff: it was on the image
      this.edit = step.draw(record);
      const plane = record.model.grid.planes[place.plane];
      this.planes = [{ plane: place.plane, away: 0, rows: plane.rows, columns: plane.columns, matrix: place.matrix, inverse: M.invert(place.matrix) }];
      this.ratio = image.geometry ? image.geometry.spacing[0] / image.geometry.spacing[1] : image.spacing ? image.spacing[0] / image.spacing[1] : 1;
    }

    /** The planes that a ball of `radius` columns reaches. */
    reachedBy(radius) {
      const mm = this.image.geometry && M.isVolume(this.record.model.grid) ? radius * this.image.geometry.spacing[1] : 0;
      return mm > 0 ? this._reached(mm).map((p) => p.plane) : [this.place.plane];
    }

    // The planes that a ball of `mm` reaches, each with where the image is on it.
    _reached(mm) {
      const { grid } = this.record.model;
      if (this.reached && this.reached.mm === mm) return this.reached.planes;
      const planes = grid.planes.map((p, plane) => {
        const at = M.toGrid(this.image.geometry, p.geometry);
        return at && at.away < mm ? { plane, away: at.away, rows: p.rows, columns: p.columns, matrix: at.matrix, inverse: M.invert(at.matrix) } : null;
      }).filter(Boolean);
      this.reached = { mm, planes };
      return planes;
    }

    /** From one point to the next with a round brush; `radius` in columns of the image. ball: through the planes too; soft: less towards the edge. */
    line(from, to, { radius, ball = false, soft = false }) {
      const isSoft = soft && !!this.segment.fraction;
      const { rows, columns } = this.image;
      this.isOff = this.isOff || (!this.view && [from, to].some(([x, y]) => x >= 0 && y >= 0 && x < columns && y < rows));
      if (this.view) {
        const { grid } = this.record.model;
        const parts = ball ? Space.ball(grid, from, to, radius, isSoft) : Space.disc(grid, this.view, from, to, radius, isSoft);
        for (const { plane, crop } of parts) this._paint(plane, crop, isSoft);
        this.editor.store.redraw();
        return;
      }
      if (this.record.slide) return this._lineOnSlide(from, to, radius, isSoft);
      const mmColumn = this.image.geometry && this.image.geometry.spacing[1];
      const mm = radius * mmColumn;
      const isBall = ball && M.isVolume(this.record.model.grid) && mm > 0;
      for (const plane of isBall ? this._reached(mm) : this.planes) {
        const r = isBall ? Math.sqrt(mm * mm - plane.away * plane.away) / mmColumn : radius;
        this._paint(plane.plane, Masks.strokeCrop(from, to, { radius: r, ratio: this.ratio, soft: isSoft ? { radius, lift: isBall ? plane.away / mmColumn : 0 } : null }, plane), isSoft);
      }
      this.editor.store.redraw();
    }

    // In pieces, so that a long stroke across doesn't take its whole rectangle.
    _lineOnSlide(from, to, radius, isSoft) {
      const [plane] = this.planes;
      const scale = Math.hypot(plane.matrix[0], plane.matrix[1]);
      const n = Math.max(1, Math.ceil((Math.hypot(to[0] - from[0], to[1] - from[1]) * scale) / Math.max(2 * radius * scale, M.TILE)));
      const at = (i) => [from[0] + ((to[0] - from[0]) * i) / n, from[1] + ((to[1] - from[1]) * i) / n];
      for (let i = 0; i < n; i++) this._paint(plane.plane, Masks.strokeCrop(at(i), at(i + 1), { radius, ratio: this.ratio, soft: isSoft ? { radius, lift: 0 } : null }, plane), isSoft);
      this.editor.store.redraw();
    }

    _fillOnSlide(points) {
      const { plane, rows, columns, matrix } = this.planes[0];
      const own = points.map((p) => M.apply(matrix, p));
      const range = (k, size) => [Math.max(0, Math.floor(own.reduce((m, p) => Math.min(m, p[k]), Infinity))), Math.min(size, Math.ceil(own.reduce((m, p) => Math.max(m, p[k]), 0)))];
      const [[left, right], [top, bottom]] = [range(0, columns), range(1, rows)];
      if ((right - left) * (bottom - top) > MAX_FILL) {
        this.isOff = false; // this says enough
        return void this.editor.setStatus(t("This area is too large at this magnification: choose a lower one to paint at"));
      }
      for (let y = top; y < bottom; y += FILL_ROWS) {
        const crop = Masks.fillPolygons([own.map((p) => [p[0], p[1] - y])], Math.min(FILL_ROWS, bottom - y), columns);
        this._paint(plane, crop && { ...crop, y: crop.y + y });
        this.edit.settle();
      }
      this.editor.store.redraw();
    }

    /** The inside of an outline. */
    fill(points) {
      this.isOff = !this.view;
      if (this.record.slide) return void this._fillOnSlide(points);
      if (this.view) {
        for (const { plane, crop } of Space.outline(this.record.model.grid, this.view, points)) this._paint(plane, crop);
        this.editor.store.redraw();
        return;
      }
      const [{ plane, rows, columns, matrix: [a, b, c, d, e, f] }] = this.planes;
      this._paint(plane, Masks.fillPolygons([points.map(([x, y]) => [a * x + c * y + e, b * x + d * y + f])], rows, columns));
      this.editor.store.redraw();
    }

    /** Pixels of planes: Map(plane -> crop). */
    region(crops) {
      for (const [plane, crop] of crops) this._paint(plane, crop);
      this.editor.store.redraw();
    }

    _paint(plane, given, hasParts = false) {
      const { segment, erase, editor, byValue } = this;
      this.isOn = this.isOn || !!given;
      const crop = given && byValue ? DV.segmentValuesWithin(given, byValue.values.read(plane, given), byValue.range) : given;
      if (!crop) return;
      this.any = this.edit.paint(segment.slot, plane, segment.fraction && !hasParts ? full(crop) : crop, { erase, overlap: editor.overlapOf(this.record) }) || this.any;
    }

    // tool: of BY_VALUE, if it went by the values.
    end({ tool = this.byValue ? "range" : null } = {}) {
      if (this.isOver) return;
      const { editor, erase, record } = this;
      this.isOver = true;
      // The pixels of a copy can be of a part of the images only.
      const isBeside = this.isOff && !this.isOn && !erase;
      if (isBeside) editor.setStatus(t("{title} covers only a part of this image: nothing can be drawn here", { title: record.title }));
      else if (editor.saidBeside) editor.setStatus("");
      editor.saidBeside = isBeside;
      if (this.any && tool && this.segment.source.kind === "manual") this.step.set(this.record, this.segment, { source: { kind: "semiautomatic", name: BY_VALUE[tool] } }, "mask");
      if (!this.any && !this.step.changes.length) this.abortParts();
      else this.editor._close(this.step);
    }

    abortParts() {
      this.editor._busy = null;
      this.edit.abort();
      this.step.edits = [];
      this.step.undo();
      this.editor.store.redraw();
    }

    abort() {
      if (this.isOver) return;
      this.isOver = true;
      this.abortParts();
      this.editor._leaveMissing();
    }
  }

  class SegmentationEditor {
    // values: DV.SegmentValues; ask(action, payload): of the study source, for "studies.shape"
    constructor({ store, studyStore, grid = null, storage = null, setStatus = () => {}, values = null, ask = null }) {
      Object.assign(this, { store, studyStore, grid, storage, setStatus });
      this.active = null;
      this.done = [];
      this.undone = [];
      this.ownOverlap = null; // the reader's own choice; null: the config's
      this.labelId = null; // of the config's list, for the next new segment
      // range: only pixels whose value is in it, {from, to} by unit; spread: how far a grown region's values are from the point's, in parts of the window's width
      this.tool = { ...KEPT_TOOL, cut: false, soft: false, isByRange: false, ranges: {}, isHere: false, shape: "polygon", ...this._readTool() };
      this.values = values;
      this.ask = ask;
      this.slideLevels = new Map(); // key of a slide -> {columns, rows}
      this.growing = null; // {isOver} of the region that is being grown
      this._listeners = new Set();
      this._busy = null;
      this.heldFor = "";
      this._offStore = store.on(({ changes }) => changes.some((c) => c.what === "removed") && this._leaveMissing());
    }

    close() {
      this.stopGrowing();
      this._offStore();
      this._listeners.clear();
      this.done = this.undone = [];
    }

    on(fn) {
      this._listeners.add(fn);
      return () => this._listeners.delete(fn);
    }

    _tell(what) {
      for (const fn of [...this._listeners]) {
        try {
          fn(what);
        } catch (error) {
          console.error("[viewer] a listener of the segment tools failed", error);
        }
      }
    }

    // ---- the host's config ----

    get config() {
      return (DV.viewerConfig && DV.viewerConfig.segmentation && DV.viewerConfig.segmentation()) || {};
    }

    /** The labels that the reader picks from; null: names are free. */
    get labels() {
      return this.config.labels || null;
    }

    /** What a stroke does to the other segments of `record` (the active one). Where segments overlap already, as targets and organs of a plan do, they may go on. */
    overlapOf(record = this.active && this.store.record(this.active.segmentation)) {
      if (this.ownOverlap || this.config.overlap) return this.ownOverlap || this.config.overlap;
      if (!record || !record.model || !record.isOwn) return "replace";
      if (record.hadOverlap === undefined) record.hadOverlap = record.model.hasOverlap; // once: not after every stroke
      return record.hadOverlap ? "allow" : "replace";
    }

    get overlap() {
      return this.overlapOf();
    }

    setOverlap(isAllowed) {
      this.ownOverlap = isAllowed ? "allow" : "replace";
      this._tell("tool");
    }

    /** The segments on the page are the unsaved work of `name`, who isn't the user any more (study-save.js): they stay as they are. "" ends that. */
    setHeld(name) {
      if (name === this.heldFor) return;
      this.heldFor = name;
      this._setActive(null, "code");
      this._tell("tool");
    }

    /** Whether the reader may draw. */
    get canDraw() {
      return !this.heldFor && (!DV.viewerConfig || (DV.viewerConfig.allowed("segment") && !DV.viewerConfig.toolOff("segment")));
    }

    setTool(change) {
      const next = { ...this.tool, ...change };
      next.size = Math.max(0.0005, Math.min(1, Number(next.size) || 0.04));
      next.spread = Math.max(0, Math.min(1, Number(next.spread) || 0));
      this.tool = next;
      try {
        if (this.storage) this.storage().setItem(TOOL_KEY, JSON.stringify({ size: next.size, ball: next.ball, spread: next.spread, through: next.through }));
      } catch {
        // a private window: it isn't remembered
      }
      this._tell("tool");
    }

    /** As SegmentationStore.settingsChanged. */
    settingsChanged() {
      const next = { ...this.tool, ...KEPT_TOOL, ...this._readTool() };
      if (Object.keys(KEPT_TOOL).every((name) => next[name] === this.tool[name])) return;
      this.tool = next;
      this._tell("tool");
    }

    _readTool() {
      try {
        const kept = this.storage && JSON.parse(this.storage().getItem(TOOL_KEY) || "null");
        if (!kept || typeof kept !== "object") return {};
        return { ...(kept.size > 0 && kept.size <= 1 ? { size: kept.size } : {}), ...(kept.spread >= 0 && kept.spread <= 1 ? { spread: kept.spread } : {}), ...(typeof kept.ball === "boolean" ? { ball: kept.ball } : {}), ...(typeof kept.through === "boolean" ? { through: kept.through } : {}) };
      } catch {
        return {};
      }
    }

    /** The brush on an image: its radius in columns. Of the smaller side, so that it is as large on an X-ray as on a CT slice. */
    radiusOn({ rows, columns }) {
      return Math.max(0.5, (this.tool.size * Math.min(rows, columns)) / 2);
    }

    // ---- the history ----

    get canUndo() {
      return this.done.length > 0;
    }
    get canRedo() {
      return this.undone.length > 0;
    }

    change(by, fn) {
      if (this._busy) throw segError("DV_SEG_LOCKED", "a stroke is being drawn");
      const step = new Step(this, by);
      let result;
      try {
        result = fn(step);
      } catch (error) {
        for (const { edit } of step.edits) edit.abort();
        step.undo();
        throw error;
      }
      this._close(step);
      return result;
    }

    _close(step) {
      this._busy = null;
      const edits = step.edits.map(({ edit }) => edit);
      if (!step._finish()) return;
      if (step.by !== "code" || [...step.records].some((r) => !r.model.isKeptElsewhere)) {
        step.bytes = edits.reduce((n, edit) => n + edit.bytes, 0);
        this.done.push(step);
        this.undone = [];
        this._trim();
      } else this._outdate(step.changes);
      this._told(step, step.by);
    }

    // Steps on pixels that code has changed since, of a segmentation whose changes by code are no steps: taken back, they would bring back what was
    // there before the code. With each go those that share pixels with it.
    _outdate(changes) {
      const hit = changes.filter((c) => c.what === "mask");
      const isHit = (step) => step.changes.some((c) => hit.some((h) => c.what === "mask" && c.segmentation === h.segmentation && (!c.frames || !h.frames || c.frames.some((f) => h.frames.some((g) => g.sop === f.sop && g.frame === f.frame)))));
      if (!hit.length) return;
      for (;;) {
        const gone = [...this.done, ...this.undone].filter(isHit);
        if (!gone.length) return;
        for (const step of gone) hit.push(...step.changes.filter((c) => c.what === "mask"));
        this.done = this.done.filter((s) => !gone.includes(s));
        this.undone = this.undone.filter((s) => !gone.includes(s));
      }
    }

    _trim() {
      let bytes = 0;
      let from = this.done.length;
      while (from > 0 && this.done.length - from < MAX_STEPS && (from === this.done.length || bytes + this.done[from - 1].bytes <= MAX_HISTORY_BYTES)) bytes += this.done[--from].bytes;
      if (from) this.done.splice(0, from);
    }

    _told(step, by) {
      this._leaveMissing(false);
      this.store.changed(step.changes.map((c) => ({ ...c, by })));
      this._tell("history");
    }

    undo(by = "reader") {
      return this._turn(this.done, this.undone, "undo", by);
    }
    redo(by = "reader") {
      return this._turn(this.undone, this.done, "redo", by);
    }

    _turn(from, to, how, by) {
      if (this._busy || !from.length) return false;
      const step = from.pop();
      step[how]();
      to.push(step);
      const other = { added: "removed", removed: "added" };
      const changes = step.changes.map((c) => (how === "undo" ? { ...c, what: other[c.what] || c.what } : c));
      this._leaveMissing(false);
      this.store.changed(changes.map((c) => ({ ...c, by })));
      this._tell("history");
      return true;
    }

    /** Steps of a segmentation that is gone for good (saved as another, its study closed) can't be taken back any more. */
    forget(record) {
      const isOf = (step) => step.changes.some((c) => c.segmentation === record.id);
      this.done = this.done.filter((s) => !isOf(s));
      this.undone = this.undone.filter((s) => !isOf(s));
      this._tell("history");
    }

    // ---- which one is drawn ----

    setActive(ref, by = "code") {
      const found = ref ? this.store.find(ref) : null;
      if (ref && (!found || !found.segment)) throw segError("DV_SEG_GRID", "there is no such segment");
      this._setActive(found ? { segmentation: found.record.id, segment: found.segment.uid } : null, by);
    }

    _setActive(ref, by) {
      const now = this.active;
      if ((!now && !ref) || (now && ref && now.segmentation === ref.segmentation && now.segment === ref.segment)) return;
      this.active = ref;
      if (ref) {
        const { record, segment } = this.store.find(ref);
        record.lastSegment = segment.uid;
        if (record.slide && !record.model.isShapes) for (const key of (record.slide.places || new Map()).keys()) this.slideLevels.set(key, record.model.grid.planes[0]);
        if (segment.label) this.labelId = segment.label.id;
      }
      this._tell("active");
      if (DV.viewerExtensions && DV.viewerExtensions.activeSegmentChanged) DV.viewerExtensions.activeSegmentChanged(ref, by);
    }

    _leaveMissing() {
      if (!this.active) return;
      const found = this.store.find(this.active);
      if (!found || !found.segment) this._setActive(null, "code");
    }

    get activeFound() {
      const found = this.active && this.store.find(this.active);
      return found && found.segment ? found : null;
    }

    // ---- on a slide ----

    levelOn(slide) {
      const found = this.activeFound;
      const [drawn] = found && found.record.isOwn && found.record.slide && !found.record.model.isShapes && this.store.placeOnSlide(found.record, slide) ? found.record.model.grid.planes : [];
      const wanted = drawn || this.slideLevels.get(slide.key);
      const level = wanted && slide.levels.find((l) => isSameSize(l, wanted));
      if (level) return level;
      // One of no level's size is a copy of somebody else's.
      return drawn ? { sop: null, columns: drawn.columns, rows: drawn.rows, spacing: drawn.spacing } : slides().usualLevel(slide);
    }

    /** What is painted at another level is another segmentation: the last one of that level is the active one then, or none is. */
    setLevel(slide, level) {
      if (isSameSize(this.levelOn(slide), level)) return;
      this.slideLevels.set(slide.key, { columns: level.columns, rows: level.rows });
      const there = this.store.all().filter((r) => r.isOwn && !r.model.readOnly && r.slide && !r.model.isShapes && isSameSize(r.model.grid.planes[0], level) && this.store.placeOnSlide(r, slide) && r.model.segments.length).pop();
      const segment = there && (there.model.segment(there.lastSegment) || there.model.segments[there.model.segments.length - 1]);
      this._setActive(there ? { segmentation: there.id, segment: segment.uid } : null, "reader");
      this._tell("tool");
    }

    _gridOnSlide(entry, { series, sop, slide, level }) {
      const of = slide || DV.segmentationSlideOfSeries(entry, series);
      if (!of) throw segError("DV_SEG_GRID", t("Segments can't be drawn on this image"));
      const wanted = level || (sop ? null : this.levelOn(of));
      const at = of.levels.find((l) => (wanted ? isSameSize(l, wanted) : l.sop === sop)) || (level || sop ? null : slides().usualLevel(of));
      if (!at) throw segError("DV_SEG_GRID", "the slide has no such level");
      return { grid: slides().gridOn(of, at), on: { study: entry.studyInstanceUID, series: series.seriesInstanceUID, sop: at.sop } };
    }

    // Where a record is on what `at` shows: {plane, matrix} or null.
    _placeAt(record, { entry, image, slide = null }) {
      if (slide) return record.state === "ready" && record.studyUid === entry.studyInstanceUID ? this.store.placeOnSlide(record, slide) : null;
      return !record.slide && this.store.isOnImage(record, entry.studyInstanceUID, image) ? this.store.placeOn(record, image) : null;
    }

    // Whether a new stroke there may go on with a record that isn't the active one.
    _isAtLevel(record, { slide = null }) {
      return !slide || isSameSize(record.model.grid.planes[0], this.levelOn(slide));
    }

    // ---- new ones ----

    _framesOf(entry, instances) {
      const out = [];
      for (const inst of instances) {
        const metadata = DV.findInstanceMetadataInStudy(entry.metadata, inst.seriesInstanceUID, inst.sopInstanceUID);
        for (let frame = 0; frame < DV.getFrameCountForInstance(inst); frame++) out.push(DV.segmentationImageOf(inst.sopInstanceUID, frame, metadata));
      }
      return out;
    }

    /**
     * The grid for a segmentation on a series: {grid, on}. `sop`: only on that instance. `image` ({sop, frame}): the one the reader draws on, when
     * the series' images don't fit one grid: then those that go with it, or it alone. Of a slide: `level` {columns, rows}, else levelOn's.
     */
    gridFor(entry, { series, sop = null, image = null, slide = null, level = null }) {
      if (series.slide) return this._gridOnSlide(entry, { series, sop, slide, level });
      const all = DV.getSeriesImageInstances(series);
      const on = { study: entry.studyInstanceUID, series: series.seriesInstanceUID };
      const make = (instances, only) => {
        const grid = gridOf(this._framesOf(entry, instances));
        return grid && { grid, on: only ? { ...on, sop: only } : on };
      };
      if (sop) {
        const inst = all.find((i) => i.sopInstanceUID === sop);
        const made = inst && make([inst], sop);
        if (!made) throw segError("DV_SEG_GRID", "there is no such image in the series");
        return made;
      }
      if (!image) {
        const made = all.length ? make(all) : null;
        if (!made) throw segError("DV_SEG_GRID", all.length ? "the images of the series have different sizes: name one with `sop`" : "the series has no images");
        return made;
      }
      const shown = all.find((i) => i.sopInstanceUID === image.sop);
      const frames = this._framesOf(entry, all);
      const mine = frames.find((f) => f.sop === image.sop && f.frame === image.frame);
      if (!mine) throw segError("DV_SEG_GRID", t("Segments can't be drawn on this image"));
      const whole = gridOf(frames);
      if (whole && whole.kind === "planes") return { grid: whole, on };
      // The stack that the image is in, of a series with several.
      const isWith = (f) => f.rows === mine.rows && f.columns === mine.columns && f.frameOfReference === mine.frameOfReference && !!f.geometry && !!mine.geometry && dot(f.geometry.row, mine.geometry.row) > 0.9999 && dot(f.geometry.column, mine.geometry.column) > 0.9999;
      const stack = mine.geometry ? gridOf(frames.filter(isWith)) : null;
      if (stack && stack.kind === "planes" && stack.planes.length > 1) return { grid: stack, on };
      // A clip has its own; single images of one size share one.
      if (DV.getFrameCountForInstance(shown) > 1 || !whole) return make([shown], image.sop);
      return { grid: whole, on };
    }

    // What a new one is saved as: contours only where a place in the patient is known.
    _encodingOn(grid) {
      const wanted = this.config.encoding || "binary";
      return wanted === "rtstruct" && !(hasPlace(grid) && M.isVolume(grid)) ? "binary" : wanted;
    }

    /** The record of a new segmentation, not in the store yet. */
    newRecord(studyUid, { grid, on, title = "", readOnly = false, extension = null, id = newUid(), isShapes = false, isSurfaces = false, isKeptElsewhere = false }) {
      const own = this.store.all().filter((r) => r.isOwn).length;
      const name = title || (own ? t("Segmentation {number}", { number: own + 1 }) : t("Segmentation"));
      const Model = isSurfaces ? surfaces().Surfaces : isShapes ? shapes().Shapes : M.Segmentation;
      const model = new Model({ id, title: name, grid, on, readOnly, extension, encoding: isKeptElsewhere ? "binary" : this._encodingOn(grid), isKeptElsewhere });
      const record = {
        id, studyUid, seriesUid: "", sop: null, sopClass: null, seriesNumber: null, title: name, state: "ready", visible: true, model, isOwn: true,
        problem: "", loading: null, kind: model.encoding, warnings: [], patientId: "", savedVersion: null, savedAs: "", savedIsEmpty: false, from: "",
      };
      if (grid.kind === "slide") {
        // The model can become another: a draft's.
        const level = { sop: null, ids: null, reader: null, get model() { return record.model; } };
        record.slide = { levels: [level], references: [...new Set(grid.planes.flatMap((p) => p.sources.map((s) => s.sop)))], frames: [] };
      }
      return record;
    }

    /** A segment's properties from what is known of it; what is missing is "Tissue". */
    segmentProps({ label = null, name = "", color = null, source = { kind: "manual" } } = {}) {
      const of = label || {};
      const code = (c) => (c ? { value: c.value, scheme: c.scheme, meaning: c.meaning } : null);
      return {
        uid: newUid(), name: String(name || of.name || "").slice(0, 64), color: M.hexToRgb(color || of.color) || null, label: label ? { ...label } : null,
        type: code(of.type) || TISSUE, category: code(of.category) || TISSUE, anatomicRegion: code(of.anatomicRegion), laterality: of.laterality || null, source: { ...source },
      };
    }

    // The label that the reader's next new segment has, of a list.
    get _nextLabel() {
      const { labels } = this;
      return labels && labels.length ? labels.find((l) => l.id === this.labelId) || labels[0] : null;
    }

    _nextName(record) {
      const taken = new Set(record.model.segments.map((s) => s.name));
      let number = 1;
      while (taken.has(t("Segment {number}", { number }))) number += 1;
      return t("Segment {number}", { number });
    }

    _addSegment(step, record, { label = null, name = "" } = {}) {
      return step.addSegment(record, this.segmentProps({ label, name: name || (label ? "" : this._nextName(record)) }), { fraction: record.model.encoding === "fractional" });
    }

    /** What the reader sees and draws on: {entry, series, image} of a pane. */
    _onScreen() {
      const c = this.grid && this.grid.activeController;
      if (c && c.mprController && c.mprController.active) {
        const image = DV.imageOfVolume(c);
        return image && { entry: c.studyEntry, series: c.selectedSeries, image, isVolume: true };
      }
      const slide = c && DV.segmentationSlideOf ? DV.segmentationSlideOf(c) : null;
      if (slide) return { entry: c.studyEntry, series: c.selectedSeries, image: slides().imageOf(slide), slide };
      const inst = c && c.studyEntry && c.selectedSeries && c.isImageSelectionActive() ? c.getSelectedImageInstance() : null;
      if (!inst) return null;
      return { entry: c.studyEntry, series: c.selectedSeries, image: { sop: inst.sopInstanceUID, frame: c.selectedFrameIndex || 0 } };
    }

    /**
     * A new, empty segment for the reader: in `into` (the id of a segmentation), else in the active one, if it is of what the pane shows and can be
     * changed, else in a new one. isShapes: one of shapes, on a slide.
     */
    addForReader({ into: id = null, name = "", labelId = null, isShapes = false } = {}) {
      const at = this._onScreen();
      const given = id ? this._own({ segmentation: id }).record : null;
      if (!at && !given) throw segError("DV_SEG_GRID", t("Segments can't be drawn on this image"));
      if (labelId) this.labelId = labelId;
      const found = this.activeFound;
      const shown = given ? null : { ...at, image: this._imageAt(at) };
      const isHere = (r) => r.isOwn && !r.model.readOnly && !!r.model.isShapes === isShapes && !!this._placeAt(r, shown);
      const record = given || (found && isHere(found.record) ? found.record : this.store.all().filter((r) => isHere(r) && (isShapes || this._isAtLevel(r, at))).pop());
      const segment = this.change("reader", (step) => {
        const into = record || step.addRecord(isShapes ? this._newShapes(at) : this.newRecord(at.entry.studyInstanceUID, this.gridFor(at.entry, at)));
        const made = this._addSegment(step, into, { label: this._nextLabel, name });
        this._made = { segmentation: into.id, segment: made.uid };
        return made;
      });
      this._setActive(this._made, "reader");
      return segment;
    }

    _imageAt({ entry, image, slide = null }) {
      if (slide) return image;
      const metadata = DV.findInstanceMetadataInStudy(entry.metadata, null, image.sop);
      return DV.segmentationImageOf(image.sop, image.frame, metadata);
    }

    // ---- strokes ----

    /** Whether its planes are the slices of one volume. */
    isVolume(record) {
      return M.isVolume(record.model.grid);
    }

    /** Why the reader can't draw there, as text; "" when they can. */
    whyNot(at, options) {
      try {
        this._target(at, options);
        return "";
      } catch (error) {
        if (!error.code) throw error;
        return error.message;
      }
    }

    // Whether its planes are of images of a series.
    _isOfSeries({ model }, series) {
      const sops = new Set(((series && series.instances) || []).map((i) => i.sopInstanceUID));
      return model.grid.planes.some((p) => p.sources.some((s) => sops.has(s.sop)));
    }

    // What a stroke on `at` changes: {record, segment}, either of them null when it is still to be made.
    _target(at, { erase = false, label = null, extension = null } = {}) {
      const { store } = this;
      const { view = null } = at;
      if (store.bytes() > DV.SEGMENTATION_MAX_BYTES) throw segError("DV_SEG_LIMIT", t("There is no room for more segments: save or remove some"));
      const isHere = (record) => !record.model.isShapes && !!this._placeAt(record, at) && (!view || M.isVolume(record.model.grid));
      const isMine = (r) => r.isOwn && r.state === "ready" && !r.model.readOnly && (!label || (r.model.extension || null) === extension);
      const has = (s) => !label || (!!s.label && s.label.id === label.id);
      const found = this.activeFound;
      let target = { record: null, segment: null };
      // Which of the images at one place a plane through them all is of isn't the reader's choice. One of another series is no matter here.
      if (view && found && M.sharedPlanes(found.record.model.grid).size && this._isOfSeries(found.record, at.series)) throw segError("DV_SEG_GRID", t("These images are not slices of one volume"));
      if (found && isHere(found.record)) {
        if (!label && !isMine(found.record)) throw segError("DV_SEG_LOCKED", t("{title} can't be changed. Edit a copy of it in the Segments tab.", { title: found.record.title }));
        if (isMine(found.record) && has(found.segment)) target = found;
      }
      if (!target.segment) {
        // The one drawn last on this image: of the label, or whichever it was.
        for (const record of store.all().filter((r) => isMine(r) && isHere(r) && this._isAtLevel(r, at)).reverse()) {
          const segments = record.model.segments.filter(has);
          const segment = segments.find((s) => s.uid === record.lastSegment) || segments[segments.length - 1] || null;
          if (segment || !target.record) target = { record, segment };
          if (segment) break;
        }
      }
      if (erase && !target.segment) throw segError("DV_SEG_LOCKED", t("There is no segment of yours on this image to erase"));
      if (target.segment && target.segment.locked) throw segError("DV_SEG_LOCKED", t("{name} is locked", { name: target.segment.name }));
      if (view && !target.record && !M.isVolume(this.gridFor(at.entry, at).grid)) throw segError("DV_SEG_GRID", t("These images are not slices of one volume"));
      return { record: target.record, segment: target.segment };
    }

    /**
     * Begins what the reader draws. at: {entry, series, image} with image as segmentation-store.js imageOf has it. label, extension: of a tool that code gave
     * the reader. view: a plane through the stack that `image` is of, for an MPR pane, with its `volume` {renderer, meta}. range: [from, to] in the unit of
     * the images: only pixels of such a value. null when it can't be drawn; the status line says why.
     */
    beginStroke(at, options = {}) {
      const { erase = false, label = null, extension = null, isKeptElsewhere = false } = options;
      if (this._busy) this._busy.end();
      const step = new Step(this, "reader");
      try {
        let { record, segment } = this._target(at, options);
        if (!record) record = step.addRecord(this.newRecord(at.entry.studyInstanceUID, { ...this.gridFor(at.entry, { series: at.series, image: at.image, slide: at.slide || null }), extension: label ? extension : null, isKeptElsewhere: !!label && isKeptElsewhere }));
        if (!segment) segment = this._addSegment(step, record, { label: label || this._nextLabel });
        if (!record.visible) step.set(record, null, { visible: true }, "visible");
        if (!segment.visible) step.set(record, segment, { visible: true }, "visible");
        const place = this._placeAt(record, at);
        if (!place) throw segError("DV_SEG_GRID", t("Segments can't be drawn on this image"));
        const byValue = options.range && !at.slide ? { values: this._valuesFor(record.model.grid, at), range: options.range } : null;
        const stroke = new Stroke(this, step, { record, segment, place, image: at.image, erase, view: at.view || null, byValue });
        if (byValue) this._needValues(byValue.values, at.view ? null : options.ball ? stroke.reachedBy(options.radius) : [place.plane]);
        this._busy = stroke;
        this._setActive({ segmentation: record.id, segment: segment.uid }, "reader");
        return stroke;
      } catch (error) {
        step.undo();
        this._busy = null;
        if (!error.code) throw error;
        this.setStatus(error.message);
        return null;
      }
    }

    // ---- shapes on a slide ----

    _newShapes({ entry, series, slide }, extension = null, isKeptElsewhere = false) {
      const { base } = slide;
      return this.newRecord(entry.studyInstanceUID, { grid: slides().gridOn(slide, base), on: { study: entry.studyInstanceUID, series: series.seriesInstanceUID, sop: base.sop }, extension, isShapes: true, isKeptElsewhere });
    }

    // Where a new shape goes: {record, segment, like}, either null when it is still to be made. All of a segment are of one type; `like` is one that differs only in that.
    _shapeTarget(at, { type, label = null, extension = null }) {
      const { store } = this;
      if (store.bytes() > DV.SEGMENTATION_MAX_BYTES) throw segError("DV_SEG_LIMIT", t("There is no room for more segments: save or remove some"));
      const isMine = (r) => r.isOwn && r.state === "ready" && r.model.isShapes && !r.model.readOnly && (!label || (r.model.extension || null) === extension) && !!this._placeAt(r, at);
      const has = (s) => !label || (!!s.label && s.label.id === label.id);
      const isOfType = (s) => !s.shape || s.shape === type;
      const found = this.activeFound;
      const isActive = !!found && isMine(found.record) && has(found.segment);
      const like = isActive ? found.segment : null;
      const isAlike = (s) => has(s) && isOfType(s) && (!like || (s.name === like.name && (s.label || {}).id === (like.label || {}).id));
      let target = isActive ? { record: found.record, segment: isOfType(like) ? like : [...found.record.model.segments].reverse().find(isAlike) || null } : null;
      for (const record of target ? [] : store.all().filter(isMine).reverse()) {
        const segments = record.model.segments.filter(isAlike);
        const segment = segments.find((s) => s.uid === record.lastSegment) || segments[segments.length - 1] || null;
        if (segment || !target) target = { record, segment };
        if (segment) break;
      }
      target = target || { record: null, segment: null };
      if (target.segment && target.segment.locked) throw segError("DV_SEG_LOCKED", t("{name} is locked", { name: target.segment.name }));
      return { ...target, like };
    }

    /** Why the reader can't add a shape there, as text; "" when they can. */
    whyNoShape(at, options) {
      try {
        this._shapeTarget(at, options);
        return "";
      } catch (error) {
        if (!error.code) throw error;
        return error.message;
      }
    }

    addShape(at, options, points) {
      const { type, label = null, extension = null, isKeptElsewhere = false } = options;
      const target = this._shapeTarget(at, options);
      const made = this.change("reader", (step) => {
        const record = target.record || step.addRecord(this._newShapes(at, label ? extension : null, !!label && isKeptElsewhere));
        let { segment } = target;
        if (!segment && target.like) {
          const { name, color, type: code, category, anatomicRegion, laterality, label: kept } = target.like;
          segment = step.addSegment(record, { ...this.segmentProps({ name }), color, type: code, category, anatomicRegion, laterality, label: kept });
        } else if (!segment) segment = this._addSegment(step, record, { label: label || this._nextLabel });
        if (!record.visible) step.set(record, null, { visible: true }, "visible");
        if (!segment.visible) step.set(record, segment, { visible: true }, "visible");
        const { matrix } = this._placeAt(record, at);
        const [id] = step.shapes(record, segment, { type, add: [shapesOn(matrix, points)] });
        return { segmentation: record.id, segment: segment.uid, id };
      });
      this._setActive({ segmentation: made.segmentation, segment: made.segment }, "reader");
      return made;
    }

    /** remove: ids; add: points of the base level, with `matrix` from there to the record's own. -> the ids of those that came */
    changeShape(record, segment, { remove = [], add = [] }, matrix = [1, 0, 0, 1, 0, 0]) {
      this._own({ segmentation: record.id });
      if (segment.locked) throw segError("DV_SEG_LOCKED", t("{name} is locked", { name: segment.name }));
      return this.change("reader", (step) => step.shapes(record, segment, { remove, add: add.map((points) => shapesOn(matrix, points)) }));
    }

    // Shapes that are others', in the pixels of the slide's base level from here on.
    _copyShapes(record, given) {
      const found = this.store._slideSeriesOf(record);
      const slide = found && DV.segmentationSlideOfSeries(found.entry, found.series);
      const place = slide && this.store.placeOnSlide(record, slide);
      if (!place) throw segError("DV_SEG_GRID", record.problem || t("The images it belongs to are not in this study"));
      const { grid, on } = this._newShapes({ ...found, slide }).model;
      const copy = this.newRecord(record.studyUid, { grid, on, isShapes: true, ...given });
      const left = copy.model.copyShapes(record.model, M.invert(place.matrix));
      if (left) this.setStatus(tn("{n} shape has no area and is left out", "{n} shapes have no area and are left out", left));
      return copy;
    }

    // ---- by the images' values ----

    // The values of the images of a grid (segmentation-values.js), or a refusal.
    _valuesFor(grid, at) {
      const values = grid.kind === "slide" ? { why: t("A slide's colors are no values to go by") } : this.values.valuesOf(grid, at);
      if (values.why) throw segError("DV_SEG_GRID", values.why);
      return values;
    }

    // Refused until they are here: a stroke can't wait for them.
    _needValues(values, planes) {
      if (values.isReady(planes)) return;
      values.load(planes).catch(() => {});
      throw segError("DV_SEG_GRID", t("The values of the images are being read: try again in a moment"));
    }

    /** The unit of the images' values at a place, or why there are none: {unit, digits} or {why}. They are asked for, so that they are there when they are needed. */
    valuesAt(at) {
      try {
        if (at.slide) return { why: t("A slide's colors are no values to go by") };
        const { record } = this._target(at);
        const { grid } = record ? record.model : this.gridFor(at.entry, at);
        const values = this.values.valuesOf(grid, at);
        const place = values.why || at.view ? null : M.planeFor(grid, at.image);
        if (place || (at.view && !values.why && this.tool.isByRange)) values.load(place ? [place.plane] : null).catch(() => {});
        return values;
      } catch (error) {
        if (!error.code) throw error;
        return { why: error.message };
      }
    }

    stopGrowing() {
      if (!this.growing) return false;
      this.growing.isOver = true;
      this.growing = null;
      this.setStatus("");
      return true;
    }

    /**
     * What hangs together with a point and is like it becomes the segment's, or ceases to be. point: of the image, or a patient position with at.view.
     * range: [from, to]; without it, `spread` (in the images' unit) around the point's own value. through: through the slices too.
     * Resolves with the record, or null: nothing came of it.
     */
    async growAt(at, point, { range = null, spread = 0, through = false, ...options }) {
      this.stopGrowing();
      const work = (this.growing = { isOver: false });
      try {
        const { record } = this._target(at, options);
        const { grid } = record ? record.model : this.gridFor(at.entry, at);
        const seed = this._seedAt(grid, at, point);
        if (!seed) return null;
        const values = this._valuesFor(grid, at);
        this.setStatus(t("Growing the region..."));
        await values.load([seed.plane]);
        if (work.isOver) return null;
        const { rows, columns } = grid.planes[seed.plane];
        const around = DV.segmentValueAround(values, seed.plane, seed.x, seed.y, { rows, columns });
        const [from, to] = range || [around - spread, around + spread];
        const only = at.view && !through ? new Map(Space.cut(grid, at.view, [-1e5, -1e5, 1e5, 1e5], () => 1).map(({ plane, crop }) => [plane, crop])) : null;
        const crops = await Space.grow({
          grid, seed, through: M.isVolume(grid) && (through || !!at.view),
          wanted: async (plane) => {
            const whole = only ? only.get(plane) : { x: 0, y: 0, w: columns, h: rows, data: new Uint8Array(rows * columns).fill(1) };
            if (!whole) return null;
            await values.load([plane]);
            const crop = DV.segmentValuesWithin(whole, values.read(plane, whole), [from, to]);
            const out = new Uint8Array(rows * columns);
            if (crop) for (let y = 0; y < crop.h; y++) out.set(crop.data.subarray(y * crop.w, (y + 1) * crop.w), (crop.y + y) * columns + crop.x);
            // The point itself can be a noisy one.
            if (!range && plane === seed.plane) out[seed.y * columns + seed.x] = 1;
            return out;
          },
          turn: () => new Promise((resolve) => setTimeout(() => resolve(!work.isOver), 0)),
        });
        if (!crops || work.isOver) return null;
        this.growing = null;
        const text = (v) => v.toFixed(values.digits);
        if (!crops.size) {
          this.setStatus(t("The point is outside the value range"));
          return null;
        }
        const stroke = this.beginStroke(at, options);
        if (!stroke) return null;
        if (stroke.record.model.grid.planes.length !== grid.planes.length) return stroke.abort() || null;
        stroke.region(crops);
        stroke.end({ tool: "grow" });
        this.setStatus(t("Grown by values from {from} to {to} {unit}", { from: text(from), to: text(to), unit: values.unit }).trim());
        return stroke.record;
      } catch (error) {
        if (work.isOver) return null;
        this.growing = null;
        if (!error.code) console.warn("[viewer] a region could not be grown", error);
        this.setStatus(error.message || String(error));
        return null;
      }
    }

    _seedAt(grid, at, point) {
      if (at.view) return Space.voxelAt(grid, point);
      const place = M.planeFor(grid, at.image);
      if (!place) return null;
      const [x, y] = M.apply(place.matrix, point).map(Math.floor);
      const { rows, columns } = grid.planes[place.plane];
      return x >= 0 && y >= 0 && x < columns && y < rows ? { plane: place.plane, x, y } : null;
    }

    // ---- work on a whole segment ----

    /** What the active segment can be worked on: {record, segment, model}, or why not, as an error. */
    _whole() {
      const found = this.activeFound;
      if (!found || found.record.model.isShapes || found.record.model.isSurfaces) throw segError("DV_SEG_GRID", t("Choose a segment first"));
      const { record, segment } = this._own(this.active);
      if (segment.locked) throw segError("DV_SEG_LOCKED", t("{name} is locked", { name: segment.name }));
      return { record, segment, model: record.model };
    }

    // The segment on `planes` as one block of bytes, with room around it: {mask, size, x, y}.
    _block(model, slot, planes, room = 3) {
      const crops = planes.map((plane) => {
        const crop = model.cropOf(slot, plane, { isTooLarge: (pixels) => pixels > MAX_BLOCK });
        if (crop && !crop.data) throw segError("DV_SEG_LIMIT", t("{name} is too large for this", { name: model.bySlot(slot).name }));
        const inner = crop && Masks.cropOf(crop.data, crop.h, crop.w);
        return inner && { ...inner, x: inner.x + crop.x, y: inner.y + crop.y };
      });
      const there = crops.filter(Boolean);
      if (!there.length) return null;
      const { rows, columns } = model.grid.planes[planes[0]];
      const x = Math.max(0, Math.min(...there.map((c) => c.x)) - room);
      const y = Math.max(0, Math.min(...there.map((c) => c.y)) - room);
      const w = Math.min(columns, Math.max(...there.map((c) => c.x + c.w)) + room) - x;
      const h = Math.min(rows, Math.max(...there.map((c) => c.y + c.h)) + room) - y;
      const mask = new Uint8Array(w * h * planes.length);
      crops.forEach((c, z) => {
        if (c) for (let j = 0; j < c.h; j++) mask.set(c.data.subarray(j * c.w, (j + 1) * c.w), (z * h + c.y - y + j) * w + c.x - x);
      });
      return { mask, size: [w, h, planes.length], x, y };
    }

    // The shape function's answer in place of the block. What comes to the segment is only what is nobody's.
    async _replaceBlock({ record, segment, model }, planes, block, name, ...args) {
      const { version } = model;
      this.setStatus(t("Working on {name}...", { name: segment.name }));
      const result = await this.ask("studies.shape", { name, args: [block.mask, block.size, ...args] });
      if (this.store.record(record.id) !== record || model.version !== version) throw segError("DV_SEG_LOCKED", t("{name} was changed in the meantime: try again", { name: segment.name }));
      const [w, h] = block.size;
      const pick = (test) => planes.map((plane, z) => {
        const data = new Uint8Array(w * h);
        let any = false;
        for (let i = 0; i < data.length; i++) {
          const at = z * w * h + i;
          if (!test(block.mask[at], result[at])) continue;
          data[i] = segment.fraction ? 255 : 1;
          any = true;
        }
        return any ? { plane, crop: { x: block.x, y: block.y, w, h, data } } : null;
      }).filter(Boolean);
      const [more, less] = [pick((was, is) => !was && is), pick((was, is) => was && !is)];
      let any = false;
      this.change("reader", (step) => {
        const edit = step.draw(record);
        for (const { plane, crop } of more) any = edit.paint(segment.slot, plane, crop, { overlap: "leave" }) || any;
        for (const { plane, crop } of less) any = edit.paint(segment.slot, plane, crop, { erase: true }) || any;
      });
      this.setStatus(any ? "" : t("Nothing to change in {name}", { name: segment.name }));
      return any;
    }

    /** Fills the empty planes between those that the active segment is on, by the shapes on both sides. */
    async fillBetween() {
      const of = this._whole();
      const { segment, model } = of;
      const { grid } = model;
      if (!M.isVolume(grid)) throw segError("DV_SEG_GRID", t("These images are not slices of one volume"));
      const used = [...model.pixelsByPlane(segment.slot).keys()].sort((a, b) => a - b);
      const [first, last] = [used[0], used[used.length - 1]];
      if (used.length < 2 || last - first + 1 === used.length) return this.setStatus(t("{name} has no empty slices between drawn ones", { name: segment.name })) || false;
      const planes = Array.from({ length: last - first + 1 }, (_, i) => first + i);
      const { spacing, row, column, position } = grid.planes[first].geometry;
      const normal = cross(row, column);
      const heights = planes.map((p) => dot(grid.planes[p].geometry.position.map((v, k) => v - position[k]), normal));
      return this._replaceBlock(of, planes, this._block(model, segment.slot, planes), "interpolateSlices", spacing, heights);
    }

    /**
     * how: "islands" (only the largest piece stays), "holes" (closed ones are filled) or "smooth". Through the slices of a volume; of images
     * that are none, each by itself. isHere: only on the image that the pane shows.
     */
    async clean(how, { isHere = false } = {}) {
      const of = this._whole();
      const { record, segment, model } = of;
      const { grid } = model;
      let planes = [...model.pixelsByPlane(segment.slot).keys()].sort((a, b) => a - b);
      const at = isHere && grid.kind !== "slide" ? this._onScreen() : null;
      if (at && !at.isVolume) {
        const image = this._imageAt(at);
        const place = this.store.isOnImage(record, at.entry.studyInstanceUID, image) ? this.store.placeOn(record, image) : null;
        planes = planes.filter((p) => place && p === place.plane);
      }
      if (!planes.length) return this.setStatus(at ? t("{name} is not on this image", { name: segment.name }) : t("Nothing to change in {name}", { name: segment.name })) || false;
      const flat = !M.isVolume(grid) || !!(at && !at.isVolume);
      if (!flat) {
        const [first, last] = [Math.max(0, planes[0] - 2), Math.min(grid.planes.length - 1, planes[planes.length - 1] + 2)];
        planes = Array.from({ length: last - first + 1 }, (_, i) => first + i);
      }
      const { spacing } = grid.planes[planes[0]].geometry || grid.planes[planes[0]];
      const [mmRow, mmColumn] = spacing || [1, 1];
      const args = {
        islands: ["removeIslands", { flat, keep: "largest" }],
        holes: ["fillHoles", { flat }],
        smooth: ["smoothMask", [1, mmColumn / mmRow, flat || !(grid.stepMm > 0) ? 0 : mmColumn / grid.stepMm]],
      }[how];
      return this._replaceBlock(of, planes, this._block(model, segment.slot, planes), ...args);
    }

    // ---- what the Segments tab does ----

    /** Why a segmentation can't be saved as `encoding`; "" when it can. */
    whyNotAs(record, encoding) {
      if (encoding === "rtstruct" && !hasPlace(record.model.grid)) return t("Contours need images with a place in the patient");
      // A contour lies in the patient: over images at one place nothing would tell whose it is.
      if (encoding === "rtstruct" && !M.isVolume(record.model.grid)) return t("These images are not slices of one volume");
      if (encoding === "labelmap" && M.hasUnknownMoment(record.model.grid)) return t("Some of it doesn't say which of several images at one place it is of: a label map can't hold that");
      return encoding === "labelmap" && record.model.hasOverlap ? t("In a label map a pixel can be of one segment only, and here some are of two") : "";
    }

    setEncoding(id, encoding) {
      const { record } = this._own({ segmentation: id });
      if (record.model.encoding === encoding) return;
      const why = this.whyNotAs(record, encoding);
      if (why) throw segError("DV_SEG_ENCODING", why);
      this.change("reader", (step) => step.convert(record, encoding));
    }

    /** A segment's properties, by the reader; undone like a stroke. */
    setProperties(ref, change, by = "reader") {
      const { record, segment } = this._own(ref);
      this.change(by, (step) => step.set(record, segment, change));
    }

    setTitle(id, title) {
      const { record } = this._own({ segmentation: id });
      this.change("reader", (step) => step.set(record, null, { title }));
    }

    remove(ref, by = "reader") {
      const { record, segment } = by === "code" ? this.store.find(ref) : this._own(ref); // code has been asked whose it is
      this.change(by, (step) => (segment ? step.removeSegment(record, segment) : step.removeRecord(record)));
    }

    _own(ref) {
      const found = this.store.find(ref);
      if (!found) throw segError("DV_SEG_GRID", "there is no such segment");
      if (!found.record.isOwn || found.record.model.readOnly) throw segError("DV_SEG_LOCKED", t("{title} can't be changed. Edit a copy of it in the Segments tab.", { title: found.record.title }));
      return found;
    }

    /** The active segment of the shown image on the next (1) or previous (-1) image too, which is then shown. */
    async copyToNext(direction) {
      const c = this.grid && this.grid.activeController;
      const at = this._onScreen();
      if (at && (at.isVolume || at.slide)) return undefined;
      const found = this.activeFound;
      if (!at || !found) return this.setStatus(t("Choose a segment to copy first"));
      this._own(this.active);
      const { record, segment } = found;
      if (segment.locked) return this.setStatus(t("{name} is locked", { name: segment.name }));
      const { model } = record;
      const place = this.store.isOnImage(record, at.entry.studyInstanceUID, this._imageAt(at)) ? this.store.placeOn(record, this._imageAt(at)) : null;
      const mask = place && model.maskOf(segment.slot, place.plane, { fraction: segment.fraction });
      if (!mask) return this.setStatus(t("{name} is not on this image", { name: segment.name }));
      if (!c.stepImageSelection(direction)) return undefined;
      const next = this._onScreen();
      const to = next && this.store.isOnImage(record, next.entry.studyInstanceUID, this._imageAt(next)) ? this.store.placeOn(record, this._imageAt(next)) : null;
      if (!to || to.plane === place.plane) return undefined;
      const { rows, columns } = model.grid.planes[place.plane];
      this.change("reader", (step) => step.draw(record).paint(segment.slot, to.plane, Masks.cropOf(mask, rows, columns), { overlap: this.overlapOf(record) }));
      return undefined;
    }

    // The images of a record's grid, and which of its planes is on which: {own: {grid, planeOf}, on}.
    _copyGrid(record) {
      const { store } = this;
      const shown = [...store.imagesOf(record)];
      if (!shown.length) throw segError("DV_SEG_GRID", t("The images it belongs to are not in this study"));
      const { model: from } = record;
      const [{ entry, series, instance, frame }] = shown;
      const { grid, on } = this.gridFor(entry, { series, image: { sop: instance.sopInstanceUID, frame } });
      const metadataOf = (sop) => DV.findInstanceMetadataInStudy(entry.metadata, null, sop);
      const places = grid.planes.map(({ sources: [{ sop, frame: at }] }) => store.placeOn(record, DV.segmentationImageOf(sop, at, metadataOf(sop))));
      const used = new Set(from.layers.flatMap((l) => [...l.planes.keys()]));
      const reached = new Set(places.filter(Boolean).map((p) => p.plane));
      const isSame = [...used].every((p) => reached.has(p)) && places.every((p) => !p || (isIdentity(p.matrix) && from.grid.planes[p.plane].rows === grid.planes[0].rows && from.grid.planes[p.plane].columns === grid.planes[0].columns));
      const planeOf = places.map((p) => (p ? p.plane : -1));
      const by = isSame ? [0, 0] : [...used].every((p) => reached.has(p)) && partOf(places, from.grid, grid);
      const own = by ? { grid, planeOf, by } : M.extendGrid(from.grid, grid);
      // Images that lie in one place several times (diffusion, dynamic series) are no stack to extend it with: what its pixels are on is looked up.
      for (const [i, plane] of own.grid.planes.entries()) {
        if (plane.sources.length || !used.has(own.planeOf[i])) continue;
        const of = store.imageOfPlane(record, own.planeOf[i]);
        if (of) own.grid.planes[i] = { ...plane, sources: [{ sop: of.instance.sopInstanceUID, frame: of.frame }] };
      }
      return { own, on };
    }

    // As large as a level it is that level's from here on, else it stays as large as it is.
    _copyGridOnSlide(record) {
      const found = this.store._slideSeriesOf(record);
      const slide = found && DV.segmentationSlideOfSeries(found.entry, found.series);
      if (!slide) throw segError("DV_SEG_GRID", t("The images it belongs to are not in this study"));
      const { grid: own } = record.model;
      const level = slide.levels.find((l) => isSameSize(l, own.planes[0]));
      const { sop } = level || slide.base;
      const like = level && slides().gridOn(slide, level);
      const planes = own.planes.map((p) => ({ ...p, ...(like ? { spacing: like.planes[0].spacing } : {}), sources: [{ sop, frame: 0 }] }));
      const grid = { ...own, ...(like || {}), isOfImages: !!like, frameOfReference: own.frameOfReference || slide.frameOfReference, planes };
      return { own: { grid, planeOf: planes.map((_, i) => i) }, on: { study: found.entry.studyInstanceUID, series: found.series.seriesInstanceUID, sop } };
    }

    // ---- a copy to edit ----

    /** Resolves with the record of the copy, which takes the place of the original on the screen; of the reader's own, also with the next save. */
    async copyOf(id, { by = "reader", extension = null } = {}) {
      const { store } = this;
      const record = store.record(id);
      if (!record) throw segError("DV_SEG_GRID", "there is no such segmentation");
      await store.whole(record);
      record.keepsAll = false;
      if (record.state !== "ready" || record.isPartial || !store.isWhole(record)) throw segError("DV_SEG_LIMIT", t("{title} is too large to show whole", { title: record.title }));
      const { model: from } = record;
      const mine = store.mine.get(record.sop);
      const given = { title: record.title, extension, ...(mine && !store.record(mine) ? { id: mine } : {}) };
      const copy = from.isSurfaces ? this._copySurfaces(record, given) : from.isShapes ? this._copyShapes(record, given) : this._copyPixels(record, given, !!mine);
      if (mine) Object.assign(copy, { from: record.sop, savedVersion: copy.model.version });
      else copy.copyOf = { sop: record.sop, sopClass: record.sopClass, seriesUid: record.seriesUid };
      this.change(by, (step) => {
        step.addRecord(copy);
        if (!mine) step.set(record, null, { visible: false }, "visible");
      });
      const [first] = copy.model.segments;
      if (first) this._setActive({ segmentation: copy.id, segment: first.uid }, by);
      return copy;
    }

    _copySurfaces(record, given) {
      const { grid, on } = record.model;
      const copy = this.newRecord(record.studyUid, { grid, on, isSurfaces: true, ...given });
      copy.model.copySurfaces(record.model);
      return copy;
    }

    // ---- surfaces ----

    canMakeSurfaces(record) {
      return record.state === "ready" && !record.isPartial && !record.model.isSurfaces && hasPlace(record.model.grid) && this.store.hasPixels(record);
    }

    /**
     * The surfaces of a segmentation's segments, smoothed, as one of its own: the mask stays as it is, and is hidden. Slices needn't be even: the mesh is made on
     * even ones and its points are moved to where they are. -> the new record
     */
    async makeSurfaces(id, { by = "reader" } = {}) {
      const { store } = this;
      const record = store.record(id);
      if (!record) throw segError("DV_SEG_GRID", "there is no such segmentation");
      await store.whole(record);
      if (record.state !== "ready" || record.isPartial || !store.isWhole(record)) throw segError("DV_SEG_LIMIT", t("{title} is too large to show whole", { title: record.title }));
      const { model } = record;
      if (!hasPlace(model.grid)) throw segError("DV_SEG_GRID", t("Surfaces need slices of one volume"));
      const { version } = model;
      const S = surfaces();
      const made = this.newRecord(record.studyUid, {
        grid: S.gridOf(model.grid.frameOfReference, model.grid.planes.flatMap((p) => p.sources.slice(0, 1).map((s) => s.sop))), on: model.on, isSurfaces: true,
        title: t("{title}, surfaces", { title: record.title }).slice(0, 64),
      });
      const stacks = DV.segmentStacksOf(model.grid, store.placesOfSource(record));
      const wide = 2; // pixels of room: the mesh of what ends at the block's edge would be closed there all the same, but not smoothed alike
      for (const segment of model.segments) {
        this.setStatus(t("Working on {name}...", { name: segment.name }));
        const meshes = [];
        const used = [...model.pixelsByPlane(segment.slot).keys()];
        if (!M.isOneStack(model.grid, used)) throw segError("DV_SEG_GRID", t("Surfaces need slices of one volume"));
        for (const stack of stacks) {
          const [first, last] = [stack.entries.findIndex((e) => used.includes(e.plane)), stack.entries.findLastIndex((e) => used.includes(e.plane))];
          if (first < 0) continue;
          const part = { ...stack, entries: stack.entries.slice(Math.max(0, first - 1), last + 2) };
          const planes = part.entries.filter((e) => e.plane >= 0).map((e) => e.plane);
          const block = this._block(model, segment.slot, planes, wide);
          if (!block) continue;
          const [w, h] = block.size;
          if (w * h * part.entries.length > MAX_VOLUME) throw segError("DV_SEG_LIMIT", t("{name} is too large for this", { name: segment.name }));
          const mask = new Uint8Array(w * h * part.entries.length);
          part.entries.forEach((e, k) => {
            const z = planes.indexOf(e.plane);
            if (z >= 0) mask.set(block.mask.subarray(z * w * h, (z + 1) * w * h), k * w * h);
          });
          const { positions, triangles } = await this.ask("studies.shape", { name: "maskToMesh", args: [mask, [w, h, part.entries.length], { toPatient: S.affineOfStack(part, block), smoothing: SMOOTHING }] });
          if (this.store.record(record.id) !== record || model.version !== version) throw segError("DV_SEG_LOCKED", t("{name} was changed in the meantime: try again", { name: segment.name }));
          if (!triangles.length) continue;
          const points = S.placeOnStack(part, positions);
          meshes.push({ points, triangles, volumeMl: S.volumeOf({ points, triangles }), processing: `Taubin smoothing, ${SMOOTHING} times`, algorithmName: "Marching cubes" });
        }
        if (!meshes.length) continue;
        const { slot, number, uid, layer, fraction, label, ...props } = segment; // eslint-disable-line no-unused-vars
        const own = made.model.addSegment({ ...props, uid: newUid(), visible: true, locked: false });
        for (const mesh of meshes) made.model.addMesh(own.slot, mesh);
      }
      if (!made.model.hasMeshes) throw segError("DV_SEG_GRID", t("There is nothing to make a surface of"));
      this.change(by, (step) => {
        step.addRecord(made);
        step.set(record, null, { visible: false }, "visible");
      });
      this.setStatus(t("The surfaces are made. The segments they were made from are hidden, not gone."));
      return made;
    }

    _copyPixels(record, given, mine) {
      const { model: from } = record;
      const { own, on } = record.slide ? this._copyGridOnSlide(record) : this._copyGrid(record);
      const copy = this.newRecord(record.studyUid, { grid: own.grid, on, ...given });
      const wanted = mine || ["fractional", "rtstruct"].includes(record.kind) ? record.kind : this._encodingOn(own.grid);
      copy.model.encoding = copy.kind = wanted === "fractional" && record.kind !== "fractional" ? "binary" : wanted; // its pixels are yes or no
      if (from.fractionalType) copy.model.fractionalType = from.fractionalType;
      copy.model.copyFrom(from, own.planeOf, own.by);
      if (copy.model.encoding === "labelmap" && this.whyNotAs(copy, "labelmap")) copy.model.encoding = copy.kind = "binary";
      return copy;
    }
  }

  Object.assign(DV, { SegmentationEditor, segmentationGridOf: gridOf, SEGMENT_TISSUE: TISSUE });
  if (typeof module !== "undefined" && module.exports) module.exports = { SegmentationEditor, gridOf, TISSUE };
})((globalThis.DV = globalThis.DV || {}));

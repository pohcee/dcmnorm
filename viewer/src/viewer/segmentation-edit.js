/**
 * Changing segmentations: new ones and their segments, strokes, undo. One per session (viewer-main.js), at DV.segmentationEditor, over the
 * session's store (segmentation-store.js), whose records with isOwn are the ones that are made here. The reader's tools
 * (segmentation-tools.js), the Segments tab and the host's calls (src/extensions/segmentations.js) all go through it.
 *
 *   change(by, fn) -> what fn gives     everything that fn does with the step it is given is one step of the history
 *     step.addRecord, removeRecord, addSegment, removeSegment, set (properties), draw(record) -> an edit of its pixels (segmentation-model.js)
 *   beginStroke(at, {erase, extension, label}) -> Stroke | null    what the reader draws on an image; null: refused, and said why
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
  const { t } = typeof DVI18n !== "undefined" ? DVI18n : require("./i18n.js");
  const M = typeof DVSegmentationModel !== "undefined" ? DVSegmentationModel : require("./segmentation-model.js");
  const Masks = typeof DVSegmentationMask !== "undefined" ? DVSegmentationMask : require("./segmentation-mask.js");
  const { segError } = Masks;

  const MAX_STEPS = 100;
  const MAX_HISTORY_BYTES = 128 * 1024 * 1024;
  const TOOL_KEY = "dv-viewer-segment-tool";
  const SAME_MM = 0.02;
  const TISSUE = Object.freeze({ value: "85756007", scheme: "SCT", meaning: "Tissue" });

  const near = (a, b, by) => Math.abs(a - b) <= by;
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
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

  /** One step of the history while it is made, and after. */
  class Step {
    constructor(editor, by) {
      Object.assign(this, { editor, by, parts: [], changes: [], bytes: 0, edits: [] });
    }

    _note(change) {
      const same = this.changes.find((c) => c.segmentation === change.segmentation && c.segment === change.segment && c.what === change.what);
      if (!same) this.changes.push(change);
      else if (change.frames) same.frames = [...same.frames, ...change.frames.filter((f) => !same.frames.some((g) => g.sop === f.sop && g.frame === f.frame))];
    }

    _do(part) {
      part.redo();
      this.parts.push(part);
    }

    addRecord(record) {
      const { store } = this.editor;
      this._do({ redo: () => store.addOwn(record), undo: () => store.removeOwn(record) });
      this._note({ segmentation: record.id, what: "added" });
      return record;
    }

    removeRecord(record) {
      const { store } = this.editor;
      this._do({ redo: () => store.removeOwn(record, { isDeleted: true }), undo: () => store.addOwn(record) });
      this._note({ segmentation: record.id, what: "removed" });
    }

    addSegment(record, props, options) {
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

    /** Properties of a segment or a record. */
    set(record, segment, change, what = "properties") {
      const target = segment || record;
      const before = Object.fromEntries(Object.keys(change).map((key) => [key, target[key]]));
      const put = (values) => () => {
        Object.assign(target, values);
        if (what !== "visible") record.model.touch();
      };
      this._do({ redo: put(change), undo: put(before) });
      this._note({ segmentation: record.id, ...(segment ? { segment: segment.uid } : {}), what });
    }

    /** An edit of the record's pixels; done() ends it. */
    draw(record) {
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
          this._note({ segmentation: record.id, segment: segment.uid, what: "mask", frames });
          if (this.by === "reader" && segment.source.kind !== "manual" && !segment.edited) this.set(record, segment, { edited: true }, "mask");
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

  /** What the reader draws, from the press to the release. */
  class Stroke {
    constructor(editor, step, { record, segment, place, image, erase }) {
      Object.assign(this, { editor, step, record, segment, place, image, erase, any: false });
      this.edit = step.draw(record);
      const plane = record.model.grid.planes[place.plane];
      this.planes = [{ plane: place.plane, away: 0, rows: plane.rows, columns: plane.columns, matrix: place.matrix, inverse: M.invert(place.matrix) }];
      this.ratio = image.geometry ? image.geometry.spacing[0] / image.geometry.spacing[1] : image.spacing ? image.spacing[0] / image.spacing[1] : 1;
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

    /** From one point of the image to the next with a round brush; `radius` in columns of the image. ball: through the planes too. */
    line(from, to, { radius, ball = false }) {
      const mmColumn = this.image.geometry && this.image.geometry.spacing[1];
      const mm = radius * mmColumn;
      const isBall = ball && this.record.model.grid.kind === "planes" && mm > 0;
      for (const plane of isBall ? this._reached(mm) : this.planes) {
        const r = isBall ? Math.sqrt(mm * mm - plane.away * plane.away) / mmColumn : radius;
        this._paint(plane.plane, Masks.strokeCrop(from, to, { radius: r, ratio: this.ratio }, plane));
      }
      this.editor.store.redraw();
    }

    /** The inside of an outline on the image. */
    fill(points) {
      const [{ plane, rows, columns, matrix: [a, b, c, d, e, f] }] = this.planes;
      this._paint(plane, Masks.fillPolygons([points.map(([x, y]) => [a * x + c * y + e, b * x + d * y + f])], rows, columns));
      this.editor.store.redraw();
    }

    _paint(plane, crop) {
      if (!crop) return;
      const { segment, erase, editor } = this;
      const slot = segment ? segment.slot : null;
      this.any = this.edit.paint(slot, plane, segment && segment.fraction ? { ...crop, data: crop.data.map((v) => (v ? 255 : 0)) } : crop, { erase, overlap: editor.overlap }) || this.any;
    }

    end() {
      if (this.isOver) return;
      this.isOver = true;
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
    constructor({ store, studyStore, grid = null, storage = null, setStatus = () => {} }) {
      Object.assign(this, { store, studyStore, grid, storage, setStatus });
      this.active = null;
      this.done = [];
      this.undone = [];
      this.ownOverlap = null; // the reader's own choice; null: the config's
      this.labelId = null; // of the config's list, for the next new segment
      this.tool = { size: 0.04, ball: false, cut: false, ...this._readTool() };
      this._listeners = new Set();
      this._busy = null;
      this.heldFor = "";
      this._offStore = store.on(({ changes }) => changes.some((c) => c.what === "removed") && this._leaveMissing());
    }

    close() {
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

    get overlap() {
      return this.ownOverlap || this.config.overlap || "replace";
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
      this.tool = next;
      try {
        if (this.storage) this.storage().setItem(TOOL_KEY, JSON.stringify({ size: next.size, ball: next.ball }));
      } catch {
        // a private window: it isn't remembered
      }
      this._tell("tool");
    }

    _readTool() {
      try {
        const kept = this.storage && JSON.parse(this.storage().getItem(TOOL_KEY) || "null");
        if (!kept || typeof kept !== "object") return {};
        return { ...(kept.size > 0 && kept.size <= 1 ? { size: kept.size } : {}), ball: kept.ball === true };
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
      step.bytes = edits.reduce((n, edit) => n + edit.bytes, 0);
      this.done.push(step);
      this.undone = [];
      this._trim();
      this._told(step, step.by);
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
     * the series' images don't fit one grid: then those that go with it, or it alone.
     */
    gridFor(entry, { series, sop = null, image = null }) {
      if (series.slide) throw segError("DV_SEG_GRID", t("Segments can't be drawn on this image"));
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

    /** The record of a new segmentation, not in the store yet. */
    newRecord(studyUid, { grid, on, title = "", readOnly = false, extension = null, id = newUid() }) {
      const own = this.store.all().filter((r) => r.isOwn).length;
      const name = title || (own ? t("Segmentation {number}", { number: own + 1 }) : t("Segmentation"));
      const model = new M.Segmentation({ id, title: name, grid, on, readOnly, extension, encoding: this.config.encoding || "binary" });
      return {
        id, studyUid, seriesUid: "", sop: null, sopClass: null, seriesNumber: null, title: name, state: "ready", visible: true, model, isOwn: true,
        problem: "", loading: null, kind: model.encoding, warnings: [], patientId: "", savedVersion: null, savedAs: "", savedIsEmpty: false, from: "",
      };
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
      const inst = c && c.studyEntry && c.selectedSeries && c.isImageSelectionActive() ? c.getSelectedImageInstance() : null;
      if (!inst) return null;
      return { entry: c.studyEntry, series: c.selectedSeries, image: { sop: inst.sopInstanceUID, frame: c.selectedFrameIndex || 0 } };
    }

    /**
     * A new, empty segment for the reader: in `into` (the id of a segmentation), else in the active one, if it is of what the pane shows and can be
     * changed, else in a new one.
     */
    addForReader({ into: id = null, name = "", labelId = null } = {}) {
      const at = this._onScreen();
      const given = id ? this._own({ segmentation: id }).record : null;
      if (!at && !given) throw segError("DV_SEG_GRID", t("Segments can't be drawn on this image"));
      if (labelId) this.labelId = labelId;
      const found = this.activeFound;
      const image = given ? null : this._imageAt(at);
      const isHere = (r) => r.isOwn && !r.model.readOnly && this.store.isOnImage(r, at.entry.studyInstanceUID, image);
      const record = given || (found && isHere(found.record) ? found.record : this.store.all().filter(isHere).pop());
      const segment = this.change("reader", (step) => {
        const into = record || step.addRecord(this.newRecord(at.entry.studyInstanceUID, this.gridFor(at.entry, at)));
        const made = this._addSegment(step, into, { label: this._nextLabel, name });
        this._made = { segmentation: into.id, segment: made.uid };
        return made;
      });
      this._setActive(this._made, "reader");
      return segment;
    }

    _imageAt({ entry, image }) {
      const metadata = DV.findInstanceMetadataInStudy(entry.metadata, null, image.sop);
      return DV.segmentationImageOf(image.sop, image.frame, metadata);
    }

    // ---- strokes ----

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

    // What a stroke on `at` changes: {record, segment}, either of them null when it is still to be made.
    _target({ entry, image }, { erase = false, label = null, extension = null } = {}) {
      const { store } = this;
      if (store.bytes() > DV.SEGMENTATION_MAX_BYTES) throw segError("DV_SEG_LIMIT", t("There is no room for more segments: save or remove some"));
      const isHere = (record) => store.isOnImage(record, entry.studyInstanceUID, image);
      const isMine = (r) => r.isOwn && r.state === "ready" && !r.model.readOnly && (!label || (r.model.extension || null) === extension);
      const has = (s) => !label || (!!s.label && s.label.id === label.id);
      const found = this.activeFound;
      let target = { record: null, segment: null };
      if (found && isHere(found.record)) {
        if (!label && !isMine(found.record)) throw segError("DV_SEG_LOCKED", t("{title} can't be changed. Edit a copy of it in the Segments tab.", { title: found.record.title }));
        if (isMine(found.record) && has(found.segment)) target = found;
      }
      if (!target.segment) {
        // The one drawn last on this image: of the label, or whichever it was.
        for (const record of store.all().filter((r) => isMine(r) && isHere(r)).reverse()) {
          const segments = record.model.segments.filter(has);
          const segment = segments.find((s) => s.uid === record.lastSegment) || segments[segments.length - 1] || null;
          if (segment || !target.record) target = { record, segment };
          if (segment) break;
        }
      }
      if (erase && !target.segment) throw segError("DV_SEG_LOCKED", t("There is no segment of yours on this image to erase"));
      if (target.segment && target.segment.locked) throw segError("DV_SEG_LOCKED", t("{name} is locked", { name: target.segment.name }));
      return { record: target.record, segment: target.segment };
    }

    /**
     * Begins what the reader draws. at: {entry, series, image} with image as segmentation-store.js imageOf has it. label, extension: of a tool that code gave
     * the reader. null when it can't be drawn; the status line says why.
     */
    beginStroke(at, options = {}) {
      const { erase = false, label = null, extension = null } = options;
      if (this._busy) this._busy.end();
      const step = new Step(this, "reader");
      try {
        let { record, segment } = this._target(at, options);
        if (!record) record = step.addRecord(this.newRecord(at.entry.studyInstanceUID, { ...this.gridFor(at.entry, { series: at.series, image: at.image }), extension: label ? extension : null }));
        if (!segment) segment = this._addSegment(step, record, { label: label || this._nextLabel });
        if (!record.visible) step.set(record, null, { visible: true }, "visible");
        if (!segment.visible) step.set(record, segment, { visible: true }, "visible");
        const place = this.store.isOnImage(record, at.entry.studyInstanceUID, at.image) ? this.store.placeOn(record, at.image) : null;
        if (!place) throw segError("DV_SEG_GRID", t("Segments can't be drawn on this image"));
        const stroke = new Stroke(this, step, { record, segment, place, image: at.image, erase });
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

    // ---- what the Segments tab does ----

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
      const { record, segment } = this._own(ref);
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
      this.change("reader", (step) => step.draw(record).paint(segment.slot, to.plane, Masks.cropOf(mask, rows, columns), { overlap: this.overlap }));
      return undefined;
    }

    // ---- a copy to edit ----

    /** Resolves with the record of the copy, which takes the place of the original on the screen; of the reader's own, also with the next save. */
    async copyOf(id, { by = "reader", extension = null } = {}) {
      const { store } = this;
      const record = store.record(id);
      if (!record) throw segError("DV_SEG_GRID", "there is no such segmentation");
      await store.whole(record);
      if (record.state !== "ready" || record.isPartial) throw segError("DV_SEG_LIMIT", t("{title} is too large to show whole", { title: record.title }));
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
      const mine = store.mine.get(record.sop);
      const own = isSame ? { grid, planeOf: places.map((p) => (p ? p.plane : -1)) } : M.extendGrid(from.grid, grid);
      const copy = this.newRecord(record.studyUid, { grid: own.grid, on, title: record.title, extension, ...(mine && !store.record(mine) ? { id: mine } : {}) });
      copy.model.encoding = copy.kind = mine || record.kind === "fractional" ? record.kind : this.config.encoding || "binary";
      copy.model.copyFrom(from, own.planeOf);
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
  }

  Object.assign(DV, { SegmentationEditor, segmentationGridOf: gridOf, SEGMENT_TISSUE: TISSUE });
  if (typeof module !== "undefined" && module.exports) module.exports = { SegmentationEditor, gridOf, TISSUE };
})((globalThis.DV = globalThis.DV || {}));

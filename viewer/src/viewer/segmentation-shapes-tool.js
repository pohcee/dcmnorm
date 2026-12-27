/**
 * Drawing shapes on a slide: the part of SegmentTool (segmentation-tools.js) for the mode "segment-shape". What is drawn goes through the
 * session's editor (addShape, changeShape), in points of the slide's base level.
 *
 *   new DV.ShapeTool(tool)     tool: the pane's SegmentTool
 *     down(ctx, s, event), move(s, event), up(), finish(), drop(), back(), marks(ctx) -> what is drawn of it: [{points, isClosed, handles}]
 *   DV.shapeNames()            [{id, label, type}] of editor.tool.shape: "polygon", "ellipse", "rectangle", "line", "point", "change"
 *
 * A line and a polygon are made by clicks, or by a drag along them; a double click, or Enter, ends one. "change" picks a shape: its points can be
 * dragged, or all of it, and Delete removes it. Shift and a press removes the shape that is there, whatever is chosen.
 */
(function (DV) {
  "use strict";
  const { t } = DVI18n; // eslint-disable-line no-undef
  const M = DVSegmentationModel; // eslint-disable-line no-undef
  const S = DVSegmentationShapes; // eslint-disable-line no-undef

  const CLOSE_PX = 8;
  const NEAR_PX = 5;
  const STEP_PX = 3; // between the points of a line that is dragged
  const LEAST_PX = 3;
  const MAX_HANDLES = 300;

  const shapeNames = () => [
    { id: "polygon", label: t("Polygon"), type: "POLYGON" }, { id: "ellipse", label: t("Ellipse"), type: "ELLIPSE" }, { id: "rectangle", label: t("Rectangle"), type: "RECTANGLE" },
    { id: "line", label: t("Line"), type: "POLYLINE" }, { id: "point", label: t("Point"), type: "POINT" }, { id: "change", label: t("Change a shape"), type: null },
  ];
  const typeOf = (id) => (shapeNames().find((n) => n.id === id) || {}).type || null;
  const far = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const editor = () => DV.segmentationEditor;

  class ShapeTool {
    constructor(tool) {
      this.tool = tool;
      this.drawn = null; // {type, points: [[x, y]], cursor, pressed, isFree, key}
      this.drag = null; // {found, handle, from, now}
      this.picked = null; // {segmentation, segment, id}
    }

    get isBusy() {
      return !!(this.drawn || this.drag);
    }

    // The picked shape as it is now: {record, segment, id, matrix, type, points of the base}, or null.
    _found(slide) {
      const found = this.picked && editor() && DV.segmentations.find(this.picked);
      const group = found && found.segment && found.record.isOwn && found.record.model.isShapes && found.record.model.groups.get(found.segment.slot);
      const place = group && !group.gone.has(this.picked.id) && group.n + group.extra.length > this.picked.id ? DV.segmentations.placeOnSlide(found.record, slide) : null;
      if (!place || !found.record.visible || !found.segment.visible) return null;
      const back = M.invert(place.matrix);
      const own = group.points(this.picked.id);
      const points = [];
      for (let i = 0; i < own.length; i += 2) points.push(...M.apply(back, [own[i], own[i + 1]]));
      return { ...found, id: this.picked.id, type: group.type, matrix: place.matrix, points };
    }

    // The shape at a place, of those that the reader can change; one of the others is said to be so.
    _at(ctx, p) {
      const { store } = editor();
      const near = NEAR_PX / ctx.projection.scale;
      let other = null;
      for (const record of store.all().filter((r) => r.state === "ready" && r.visible && r.model.isShapes).reverse()) {
        const place = store.placeOnSlide(record, ctx.slide);
        if (!place) continue;
        const isMine = record.isOwn && !record.model.readOnly;
        const slots = record.model.segments.filter((s) => !isMine || !s.locked).map((s) => s.slot);
        const hit = record.model.hit(M.apply(place.matrix, p), near * Math.hypot(place.matrix[0], place.matrix[1]), { slots });
        if (hit && isMine) return { segmentation: record.id, segment: record.model.bySlot(hit.slot).uid, id: hit.id };
        if (hit && !other) other = record;
      }
      if (other) editor().setStatus(t("{title} can't be changed. Edit a copy of it in the Segments tab.", { title: other.title }));
      return null;
    }

    _do(fn) {
      try {
        return fn();
      } catch (error) {
        if (!error.code) throw error;
        editor().setStatus(error.message);
        return null;
      }
    }

    // ---- the pointer ----

    down(ctx, s, event) {
      const e = editor();
      const p = ctx.projection.toImage(s);
      if (this.drawn) return void this._corner(ctx, s, p);
      if (event.shiftKey) {
        this.picked = this._at(ctx, p);
        this.remove();
        return;
      }
      if (e.tool.shape === "change") return void this._pick(ctx, s, p);
      this.picked = null;
      const type = typeOf(e.tool.shape);
      const { label = null, extension = null } = this.tool._pen;
      const options = { type, label, extension };
      const why = e.whyNoShape(this.tool._on(ctx), options);
      if (why) return void e.setStatus(why);
      if (type === "POINT") return void this._add(ctx, options, p);
      this.drawn = { type, options, points: [p], cursor: p, pressed: s, last: s, isFree: false, key: ctx.key, from: s };
    }

    _corner(ctx, s, p) {
      const { drawn } = this;
      const at = (q) => ctx.projection.toScreen(q);
      const { points, type } = drawn;
      const isLast = far(at(points[points.length - 1]), s) <= CLOSE_PX / 2;
      if (isLast || (type === "POLYGON" && points.length >= 3 && far(at(points[0]), s) <= CLOSE_PX)) return void this.finish();
      points.push(p);
      Object.assign(drawn, { cursor: p, pressed: s, last: s });
    }

    move(ctx, s, event) {
      const p = ctx.projection.toImage(s);
      if (this.drag) {
        if (event.buttons === 0) return void this.up();
        const { type, points } = this.drag.found;
        const [dx, dy] = [p[0] - this.drag.from[0], p[1] - this.drag.from[1]];
        this.drag.now = this.drag.handle === null ? points.map((v, i) => v + (i % 2 ? dy : dx)) : S.moved(type, points, this.drag.handle, p);
        this.drag.isMoved = this.drag.isMoved || far(ctx.projection.toScreen(this.drag.from), s) >= LEAST_PX;
        return;
      }
      const { drawn } = this;
      if (!drawn) return;
      Object.assign(drawn, { cursor: p, at: s });
      const isDragged = event.buttons & 1 && drawn.pressed;
      if (drawn.type === "ELLIPSE" || drawn.type === "RECTANGLE") {
        if (!isDragged) return void this.finish();
        return;
      }
      if (!isDragged || far(drawn.last, s) < STEP_PX) return;
      drawn.isFree = true;
      drawn.points.push(p);
      drawn.last = s;
    }

    up() {
      if (this.drag) {
        const { found, now, isMoved } = this.drag;
        this.drag = null;
        if (!isMoved) return;
        const own = found.type === "POLYGON" ? S.uncrossed(now) : now;
        if (!own.length) return;
        const ids = this._do(() => editor().changeShape(found.record, found.segment, { remove: [found.id], add: [own] }, found.matrix));
        if (ids) this.picked = { ...this.picked, id: ids[0] };
        return;
      }
      const { drawn } = this;
      if (!drawn) return;
      drawn.pressed = null;
      if (drawn.isFree || drawn.type === "ELLIPSE" || drawn.type === "RECTANGLE") this.finish();
    }

    // Presses that change: on a point of the picked shape, on it, or on another.
    _pick(ctx, s, p) {
      const now = this._found(ctx.slide);
      const handles = now && now.points.length <= 2 * MAX_HANDLES ? now.points.length / 2 : 0;
      let [handle, least] = [null, CLOSE_PX];
      for (let i = 0; i < handles; i++) {
        const away = far(ctx.projection.toScreen([now.points[2 * i], now.points[2 * i + 1]]), s);
        if (away <= least) [handle, least] = [i, away];
      }
      if (handle === null) {
        this.picked = this._at(ctx, p);
        if (!this.picked) return;
        this._do(() => editor().setActive(this.picked, "reader"));
      }
      const found = this._found(ctx.slide);
      if (found) this.drag = { found, handle: found.type === "POINT" ? 0 : handle, from: p, now: found.points, isMoved: false };
    }

    // ---- what comes of it ----

    _add(ctx, options, points) {
      const made = this._do(() => editor().addShape(this.tool._on(ctx), options, points));
      if (made) this.picked = null;
    }

    // Two corners on the screen as the points of a shape that lies as the screen does, on the slide as it is turned.
    _across(ctx, { type, from, at }) {
      const [a, b] = [from, at || from];
      const [x, y] = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
      const on = type === "RECTANGLE" ? [a, [b[0], a[1]], b, [a[0], b[1]]] : [[a[0], y], [b[0], y], [x, a[1]], [x, b[1]]];
      return on.flatMap((q) => ctx.projection.toImage(q));
    }

    /** Ends what is drawn. -> whether there was anything */
    finish() {
      const { drawn } = this;
      if (!drawn) return false;
      this.drawn = null;
      const ctx = this.tool._context(drawn.at || drawn.last, drawn.key);
      if (!ctx) return true;
      const isBox = drawn.type === "ELLIPSE" || drawn.type === "RECTANGLE";
      let points = drawn.points.flat();
      if (isBox) {
        const { from, at = from } = drawn;
        points = Math.min(Math.abs(at[0] - from[0]), Math.abs(at[1] - from[1])) >= LEAST_PX ? this._across(ctx, drawn) : [];
      } else if (drawn.type === "POLYGON") points = S.uncrossed(points);
      if (points.length < 2 * S.LEAST[drawn.type]) editor().setStatus(t("Too small: draw it larger, or zoom in"));
      else this._add(ctx, drawn.options, points);
      this.tool.render();
      return true;
    }

    /** Backspace or Delete: the last corner goes, or the picked shape. */
    back() {
      if (this.drawn) {
        this.drawn.points.pop();
        if (!this.drawn.points.length) this.drawn = null;
        return true;
      }
      return this.remove();
    }

    remove() {
      const slide = DV.segmentationSlideOf(this.tool.c);
      const found = slide && this._found(slide);
      if (!found) return false;
      this._do(() => editor().changeShape(found.record, found.segment, { remove: [found.id] }));
      this.picked = null;
      return true;
    }

    /** Escape. -> whether there was something */
    drop() {
      const was = !!(this.drawn || this.drag || this.picked);
      this.drawn = this.drag = this.picked = null;
      return was;
    }

    marks(ctx) {
      const { drawn, drag } = this;
      if (drawn && (drawn.type === "ELLIPSE" || drawn.type === "RECTANGLE")) return [S.outlineOf(drawn.type, this._across(ctx, drawn))];
      if (drawn) return [{ points: [...drawn.points, drawn.cursor].flat(), isClosed: drawn.type === "POLYGON", handles: drawn.points[0] }];
      const found = drag ? { ...drag.found, points: drag.now } : this._found(ctx.slide);
      if (!found) return [];
      return [{ ...S.outlineOf(found.type, found.points), handles: found.points.length <= 2 * MAX_HANDLES ? found.points : [] }];
    }
  }

  Object.assign(DV, { ShapeTool, shapeNames, shapeTypeOf: typeOf });
})((globalThis.DV = globalThis.DV || {}));

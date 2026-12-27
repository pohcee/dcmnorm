/**
 * Segmentations on a whole slide: where one lies on it, which of its frames a view needs, and what is drawn of it at a zoom. No DOM.
 *
 * A mask of a slide can be as large as the slide. So nothing here is of the whole of it: a view asks for the frames that it shows, and what is
 * drawn when zoomed out is made of the tiles there are, halved again and again (Reductions).
 *
 *   slideFrom({key, levels, sops, headerOf, spacing}) -> slide    {key, levels: [{sop, columns, rows, spacing, place}], base, geometry, frameOfReference, sops: Set}
 *       geometry: of the base level, on the glass, or null. place: {origin, orientation} of the level as its header has it, or null
 *   gridOn(slide, level)                                  the grid of a segmentation that is painted at a level
 *   imageOf(slide)                                        its base level as segmentation-store.js's imageOf has an image: strokes are in its points
 *   usualLevel(slide), levelName(level, slide)            the level that is painted at if none is chosen; "5x"
 *   matrixOn(grid, slide) -> [a, b, c, d, e, f] | null    points of the slide's base level to those of the segmentation's own matrix
 *   seemsWhole(grid, slide)                               whether it may be of the whole slide, though its coordinates say a part
 *   isOf(record's grid and references, slide)
 *   new SlideReader({grid, frames, batch, ask})           the frames of one file; see there
 *   new Reductions(model).at(k, plane, box)               the tiles of 1 / 2^k of the size that a box needs, as a model and layers to draw
 *   levelFor(levels, scale)                               which file, and k: the coarsest whose pixels are no larger than a screen's
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(require("./segmentation-model.js"));
  else root.DVSegmentationSlide = factory(root.DVSegmentationModel);
})(typeof self !== "undefined" ? self : this, function (M) {
  "use strict";
  const { TILE } = M;
  const MAX_VIEW_FRAMES = 16384; // of one view
  const BATCH = 32;
  const RUNNING = 2;
  const SAME_SIZE = 0.01; // of the extents

  // ---- where it lies ----

  const extentOf = (g, size) => [size.columns * g.spacing[1], size.rows * g.spacing[0]];
  const near = (a, b) => Math.abs(a / b - 1) <= SAME_SIZE;

  /** The geometry on the glass as segmentation-model.js has that in the patient, or null when it isn't said. */
  function geometryOf({ origin, orientation, spacing }) {
    if (!origin || !orientation || !spacing || !(spacing[0] > 0) || !(spacing[1] > 0)) return null;
    return { position: [origin[0], origin[1], 0], row: orientation.slice(0, 3), column: orientation.slice(3, 6), spacing };
  }

  const numbers = (value) => [].concat(value == null ? [] : value).flatMap((v) => String(v).split("\\")).map(Number);
  const textOf = (value) => String([].concat(value || "")[0] || "").trim();

  /** What a slide's headers say of it. levels: [{sop, columns, rows}], the largest first; headerOf(sop) -> flat metadata; spacing: of the base level, [mm between rows, columns] or null. */
  function slideFrom({ key, levels: given, sops = [], headerOf, spacing: said = null }) {
    const headers = given.map((l) => headerOf(l.sop) || {});
    const [first] = headers;
    const measures = [].concat(first.SharedFunctionalGroupsSequence || []).flatMap((g) => [].concat((g && g.PixelMeasuresSequence) || []))[0];
    const own = numbers(measures && measures.PixelSpacing);
    const isSpacing = (v) => !!v && v.length === 2 && v.every((x) => x > 0);
    const spacing = isSpacing(said) ? [...said] : isSpacing(own) ? own : null;
    const placeOf = (m) => {
      const [at] = [].concat(m.TotalPixelMatrixOriginSequence || []);
      const origin = at ? [at.XOffsetInSlideCoordinateSystem, at.YOffsetInSlideCoordinateSystem].map((v) => numbers(v)[0]) : [];
      const orientation = numbers(m.ImageOrientationSlide);
      const isThere = origin.length === 2 && orientation.length === 6 && [...origin, ...orientation].every(Number.isFinite);
      return isThere ? { origin, orientation } : null;
    };
    const [base] = given;
    const levels = given.map(({ sop, columns, rows }, i) => ({
      sop, columns, rows, place: placeOf(headers[i]), spacing: spacing && [(spacing[0] * base.rows) / rows, (spacing[1] * base.columns) / columns],
    }));
    return {
      key, levels, base: levels[0], sops: new Set([...sops, ...given.map((l) => l.sop)]), frameOfReference: textOf(first.FrameOfReferenceUID) || null,
      geometry: geometryOf({ ...(levels[0].place || {}), spacing }), focalPlane: 0,
    };
  }

  // One plane, for all of the slide's focal planes.
  function gridOn(slide, level) {
    const { columns, rows, spacing, sop } = level;
    let { place } = level;
    // A level that doesn't say where it lies begins at the base's corner. An origin is the middle of the first pixel.
    if (!place && slide.base.place && spacing) {
      const { origin, orientation: o } = slide.base.place;
      const [down, across] = [0, 1].map((i) => (spacing[i] - slide.base.spacing[i]) / 2);
      place = { orientation: o, origin: origin.map((v, i) => v + across * o[i] + down * o[3 + i]) };
    }
    return {
      kind: "slide", isOfImages: true, frameOfReference: slide.frameOfReference, stepMm: null, matrix: { columns, rows, ...(place || {}) },
      planes: [{ rows, columns, geometry: null, spacing, sources: [{ sop, frame: 0 }] }],
    };
  }

  function imageOf({ base, frameOfReference }) {
    return { sop: base.sop, frame: 0, rows: base.rows, columns: base.columns, frameOfReference, geometry: null, spacing: base.spacing };
  }

  const USUAL_MM = 0.002;
  /** The smallest level whose pixels are 2 micrometers or finer; where sizes aren't known, the smallest of an eighth or more. */
  function usualLevel({ levels, base }) {
    const isFine = (l) => (l.spacing ? l.spacing[1] <= USUAL_MM * 1.01 : l.columns * 8.1 >= base.columns);
    return levels.filter(isFine).pop() || base;
  }

  /** What a level is called: its magnification (0.25 micrometers are 40x), or its part of the base. */
  function levelName(level, slide) {
    if (level.spacing) return `${Number((0.01 / level.spacing[1]).toPrecision(2))}×`;
    return `1/${Number((slide.base.columns / level.columns).toPrecision(2))}`;
  }

  /**
   * A mask from the slide's own corner, each pixel of it the same whole number of the slide's both ways up to the last one, but of another size on the glass:
   * one of the two files may give a wrong pixel size. It stays where its coordinates say; this is for a note only.
   */
  function seemsWhole(grid, { levels, base, geometry }) {
    const [plane] = grid.planes;
    if (!plane || !base || !geometry || levels.some((l) => l.columns === plane.columns && l.rows === plane.rows)) return false;
    const own = geometryOf({ ...(grid.matrix || {}), spacing: plane.spacing });
    const times = base.columns / plane.columns;
    if (!own || !Number.isInteger(times) || base.rows !== times * plane.rows) return false;
    const [mine, whole] = [extentOf(own, plane), extentOf(geometry, base)];
    if (near(mine[0], whole[0]) && near(mine[1], whole[1])) return false;
    const isTurned = [...own.row, ...own.column].some((v, i) => Math.abs(v - [...geometry.row, ...geometry.column][i]) > SAME_SIZE);
    const reach = Math.max(...plane.spacing, times * geometry.spacing[0]) / 2;
    return !isTurned && own.position.every((v, i) => Math.abs(v - geometry.position[i]) <= reach);
  }

  function matrixOn(grid, slide) {
    const { base } = slide;
    const [plane] = grid.planes;
    if (!plane || !base) return null;
    const scaled = [plane.columns / base.columns, 0, 0, plane.rows / base.rows, 0, 0];
    // Of the size of a level it is that level's, pixel for pixel.
    if (slide.levels.some((l) => l.columns === plane.columns && l.rows === plane.rows)) return scaled;
    const own = geometryOf({ ...(grid.matrix || {}), spacing: plane.spacing });
    if (own && slide.geometry) {
      const [mine, whole] = [extentOf(own, plane), extentOf(slide.geometry, base)];
      if (near(mine[0], whole[0]) && near(mine[1], whole[1])) return scaled;
      const placed = M.toGrid(slide.geometry, own);
      if (placed) return placed.matrix;
    }
    return near(plane.columns / plane.rows, base.columns / base.rows) ? scaled : null;
  }

  /** Whether a segmentation is of the slide: it names an image of it, or it is in its frame of reference. */
  function isOf({ grid, references }, slide) {
    if (grid.kind !== "slide") return false;
    if (references.some((sop) => slide.sops.has(sop))) return true;
    return !!grid.frameOfReference && grid.frameOfReference === slide.frameOfReference;
  }

  /** What of `size` is under a rectangle of the slide ({x, y, w, h} in base pixels): {x0, y0, x1, y1}, or null. */
  function boxOn(matrix, rect, size) {
    const points = [[rect.x, rect.y], [rect.x + rect.w, rect.y], [rect.x, rect.y + rect.h], [rect.x + rect.w, rect.y + rect.h]].map((p) => M.apply(matrix, p));
    const xs = points.map((p) => p[0]);
    const ys = points.map((p) => p[1]);
    const box = { x0: Math.max(0, Math.min(...xs)), y0: Math.max(0, Math.min(...ys)), x1: Math.min(size.columns, Math.max(...xs)), y1: Math.min(size.rows, Math.max(...ys)) };
    return box.x1 > box.x0 && box.y1 > box.y0 ? box : null;
  }

  // ---- reading ----

  /**
   * The frames of a file: which are read, and what is asked for next. frames: fromDescription's list; size: {rows, columns} of a frame.
   * ask(frames) -> a promise, done when they are in the model; told() after each. free() makes room: it is asked when there is none left.
   *   want(box, plane)   the view is another: what it needs is read, the nearest to its middle first; what was asked for and isn't on its way is forgotten
   *   wantAll()          every frame, those of the view first
   *   forget(test)       frames that are to be read again if a view needs them
   */
  class SlideReader {
    constructor({ frames, size, ask, told = () => {}, hasRoom = () => true }) {
      Object.assign(this, { frames, size, ask, told, hasRoom });
      this.state = new Uint8Array(frames.length); // 0: not read, 1: on its way, 2: read
      this.queue = [];
      this.running = 0;
      this.read = 0;
      this.isShort = false; // the view has more than can be read of it
      this.stopped = false;
    }

    get isAll() {
      return this.read === this.frames.length;
    }

    /** Frames that are asked for and not here yet. */
    get left() {
      return this.queue.length + this.coming;
    }

    get coming() {
      return this._coming || 0;
    }

    _in(box, plane) {
      const out = [];
      const { rows, columns } = this.size;
      this.frames.forEach((f, i) => {
        if (f.plane === plane && f.x < box.x1 && f.y < box.y1 && f.x + columns > box.x0 && f.y + rows > box.y0) out.push(i);
      });
      return out;
    }

    /** Whether all that the box has is read. */
    has(box, plane) {
      return this.isAll || this._in(box, plane).every((i) => this.state[i] === 2);
    }

    want(box, plane) {
      const key = `${plane}/${box.x0}/${box.y0}/${box.x1}/${box.y1}/${this.read}`;
      if (this.stopped || this.isAll || key === this._wanted) return;
      this._wanted = key;
      const missing = this._in(box, plane).filter((i) => this.state[i] === 0);
      const [cx, cy] = [(box.x0 + box.x1 - this.size.columns) / 2, (box.y0 + box.y1 - this.size.rows) / 2];
      const away = (i) => (this.frames[i].x - cx) ** 2 + (this.frames[i].y - cy) ** 2;
      const byDistance = missing.map((i) => [away(i), i]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
      this.isShort = byDistance.length > MAX_VIEW_FRAMES;
      this.queue = byDistance.slice(0, MAX_VIEW_FRAMES).map(([, i]) => i);
      if (this.all) this.queue.push(...this._unread(new Set(this.queue)));
      this._pump();
    }

    wantAll() {
      if (this.stopped || this.isAll) return;
      this.all = true;
      this.queue.push(...this._unread(new Set(this.queue)));
      this._pump();
    }

    _unread(but) {
      return Array.from(this.state.keys()).filter((i) => this.state[i] === 0 && !but.has(i));
    }

    forget(test) {
      let n = 0;
      this.frames.forEach((f, i) => {
        if (this.state[i] !== 2 || !test(f)) return;
        this.state[i] = 0;
        n += 1;
      });
      this.read -= n;
      this._wanted = "";
      return n;
    }

    _pump() {
      while (!this.stopped && this.running < RUNNING && this.queue.length) {
        if (!this.hasRoom()) {
          this.queue = [];
          this.all = false;
          this.isShort = true;
          this.told();
          return;
        }
        const batch = this.queue.splice(0, BATCH);
        for (const i of batch) this.state[i] = 1;
        this._coming = this.coming + batch.length;
        this.running += 1;
        this.ask(batch.map((i) => this.frames[i])).then(
          () => {
            for (const i of batch) this.state[i] = 2;
            this.read += batch.length;
          },
          () => {
            this.stopped = true;
          }
        ).finally(() => {
          this._coming -= batch.length;
          this.running -= 1;
          this._pump();
          this.told();
        });
      }
    }
  }

  // ---- smaller ----

  // The value of 2 x 2 pixels: what most of those that have any are of. A segment of one pixel stays to be seen.
  const ofFour = (a, b, c, d) => {
    if (a && (a === b || a === c || a === d)) return a;
    if (b && (b === c || b === d)) return b;
    if (c && c === d) return c;
    return a || b || c || d;
  };

  class Reductions {
    constructor(model) {
      this.model = model;
      this.kept = new WeakMap(); // layer -> Map("plane/k" -> Map(index -> {version, key, tile}))
    }

    _across(plane, k) {
      return Math.ceil(Math.ceil(this.model.grid.planes[plane].columns / 2 ** k) / TILE);
    }

    /** The tile of a layer at 1 / 2^k, or null: nothing of it is there. */
    tile(layer, plane, k, tx, ty) {
      const { model } = this;
      const { rows, columns } = model.grid.planes[plane];
      if (tx < 0 || ty < 0 || tx * TILE * 2 ** k >= columns || ty * TILE * 2 ** k >= rows) return null;
      const index = ty * this._across(plane, k) + tx;
      if (!k) return (layer.planes.get(plane) || new Map()).get(index) || null;
      let levels = this.kept.get(layer);
      if (!levels) this.kept.set(layer, (levels = new Map()));
      const name = `${plane}/${k}`;
      if (!levels.has(name)) levels.set(name, new Map());
      const tiles = levels.get(name);
      let entry = tiles.get(index);
      if (entry && entry.version === model.version) return entry.tile;
      const four = [this.tile(layer, plane, k - 1, 2 * tx, 2 * ty), this.tile(layer, plane, k - 1, 2 * tx + 1, 2 * ty), this.tile(layer, plane, k - 1, 2 * tx, 2 * ty + 1), this.tile(layer, plane, k - 1, 2 * tx + 1, 2 * ty + 1)];
      const key = four.map((t) => (t ? t.rev : 0)).join();
      if (!entry || entry.key !== key) tiles.set(index, (entry = { key, tile: this._half(layer, four, plane, k, tx, ty) }));
      entry.version = model.version;
      return entry.tile;
    }

    _half(layer, four, plane, k, tx, ty) {
      const { model } = this;
      if (four.every((t) => !t)) return null;
      const { rows, columns } = model.grid.planes[plane];
      // Beyond the right and lower edge nothing is filled: there a tile of one value isn't all of it.
      const isFull = (tx + 1) * TILE * 2 ** k <= columns && (ty + 1) * TILE * 2 ** k <= rows;
      if (isFull && four.every((t) => t && typeof t.v === "number" && t.v === four[0].v)) return model.newTile(four[0].v);
      const v = model._array(layer);
      const half = TILE / 2;
      four.forEach((t, q) => {
        if (!t) return;
        const [ox, oy] = [(q % 2) * half, (q >> 1) * half];
        for (let y = 0; y < half; y++) {
          const to = (oy + y) * TILE + ox;
          if (typeof t.v === "number") {
            v.fill(t.v, to, to + half);
            continue;
          }
          for (let x = 0; x < half; x++) {
            const i = 2 * y * TILE + 2 * x;
            const [a, b, c, d] = [t.v[i], t.v[i + 1], t.v[i + TILE], t.v[i + TILE + 1]];
            if (a || b || c || d) v[to + x] = layer.fraction ? Math.max(a, b, c, d) : a === b && b === c && c === d ? a : ofFour(a, b, c, d);
          }
        }
      });
      return model.newTile(v);
    }

    /**
     * What to draw of a box ({x0, y0, x1, y1} in pixels of the model's plane) at 1 / 2^k: {model, layers, box (in tiles)}, as segmentation-layer.js draws a
     * plane. Each layer has the tiles of the box and one more on each side, so that an outline doesn't end at the edge of the view.
     */
    at(k, plane, { x0, y0, x1, y1 }) {
      const { model } = this;
      const size = model.grid.planes[plane];
      const across = this._across(plane, k);
      const step = TILE * 2 ** k;
      const box = { x0: Math.floor(x0 / step), y0: Math.floor(y0 / step), x1: Math.ceil(x1 / step), y1: Math.ceil(y1 / step) };
      const small = {
        segments: model.segments, _lastSlot: model._lastSlot, bySlot: (slot) => model.bySlot(slot), tilesAcross: () => across,
        grid: { ...model.grid, planes: { [plane]: { rows: Math.ceil(size.rows / 2 ** k), columns: Math.ceil(size.columns / 2 ** k) } } },
      };
      const layers = model.layers.map((layer) => {
        const tiles = new Map();
        for (let ty = box.y0 - 1; ty <= box.y1; ty++) {
          for (let tx = box.x0 - 1; tx <= box.x1; tx++) {
            const tile = this.tile(layer, plane, k, tx, ty);
            if (tile) tiles.set(ty * across + tx, tile);
          }
        }
        return { slots: layer.slots, fraction: layer.fraction, planes: new Map([[plane, tiles]]) };
      });
      return { model: small, layers, box };
    }
  }

  /** levels: [{columns}], the largest first; scale: pixels of the screen for one of the largest. -> {level, k} */
  function levelFor(levels, scale) {
    let level = 0;
    levels.forEach((l, i) => {
      if ((scale * levels[0].columns) / l.columns <= 1 + 1e-6) level = i;
    });
    const own = (scale * levels[0].columns) / levels[level].columns;
    return { level, k: own >= 1 ? 0 : Math.floor(Math.log2(1 / own) + 1e-6) };
  }

  return { MAX_VIEW_FRAMES, geometryOf, slideFrom, gridOn, seemsWhole, imageOf, usualLevel, levelName, matrixOn, isOf, boxOn, SlideReader, Reductions, levelFor };
});

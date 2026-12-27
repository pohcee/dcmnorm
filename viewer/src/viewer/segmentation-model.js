/**
 * A segmentation as the viewer holds it: which segment each pixel of the source images' own grid is of. Pure: no DOM, no
 * requests (segmentation-store.js loads one, segmentation-layer.js draws it).
 *
 * grid    {kind: "planes" | "image" | "slide", frameOfReference, planes: [{rows, columns, geometry?, sources: [{sop, frame}]}], stepMm}
 *         geometry: {position, row, column, spacing: [mm between rows, mm between columns]}, of the first pixel's centre as in
 *         DICOM. "image": a plane is one frame of an image, pixel for pixel. "slide": one level of a slide. Planes can share a place: the
 *         moments of a 4D scan, each of its own image. isStepGuessed: a file that says neither how thick its slices are nor how far apart.
 *         imagePlaces: where the images are that a file's planes are of, as [x, y, z], once that is known.
 * segment {slot, number, uid, name, color: [r, g, b], opacity, visible, locked, category, type, anatomicRegion, laterality,
 *         source: {kind, name?, version?}, edited, labelId}. slot: its value in the tiles, from 1, never given twice.
 * layer   {slots: Set, fraction, planes: Map(plane -> Map(tile index -> tile))}. The segments of a layer don't overlap: a pixel has
 *         one slot. A fractional segment has a layer of its own (fraction: true), with 0 to 255 for 0 to 1.
 * tile    {v: one number for all of it, or TILE * TILE of them; rev}. No tile: nothing there. `rev` is new with every change,
 *         so that who made something of a tile can tell whether it still holds.
 *
 * Pixel positions count from the image's outer corner: the first pixel is 0 to 1 and its centre 0.5. DICOM positions are of that
 * centre. toGrid() below is where the two meet, and nothing else converts.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.DVSegmentationModel = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const TILE = 256;
  const HALF = 128; // of 255: a fractional segment is there from here up, where only yes or no can be said
  const PLANE_TOLERANCE_MM = 0.02;
  const PARALLEL = 0.9995; // cosine: under 2 degrees apart

  let lastRev = 0;
  const nextRev = () => (lastRev += 1);

  // Far apart in hue and in lightness, so that they can also be told apart with a colour vision deficiency (after Okabe and Ito).
  const COLORS = ["#e69f00", "#56b4e9", "#009e73", "#f0e442", "#0072b2", "#d55e00", "#cc79a7", "#b2df8a", "#cab2d6", "#fb9a99", "#a6761d", "#66c2a5"];

  const hexToRgb = (hex) => {
    const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(String(hex || "").trim());
    return m ? [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)] : null;
  };
  const rgbToHex = (rgb) => `#${rgb.map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0")).join("")}`;

  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const minus = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];

  /** Patient millimetres of the point (x, y) of an image, counted from its corner. */
  function patientPoint(g, x, y) {
    const [mmRow, mmColumn] = g.spacing;
    return [0, 1, 2].map((k) => g.position[k] + (x - 0.5) * mmColumn * g.row[k] + (y - 0.5) * mmRow * g.column[k]);
  }

  /** Where a patient position is on the plane of `g`: {x, y, away (mm along its normal)}. */
  function imagePoint(g, p) {
    const d = minus(p, g.position);
    const [mmRow, mmColumn] = g.spacing;
    return { x: dot(d, g.row) / mmColumn + 0.5, y: dot(d, g.column) / mmRow + 0.5, away: dot(d, cross(g.row, g.column)) };
  }

  /**
   * The affine [a, b, c, d, e, f] from points of the image with geometry `image` to those of the plane with geometry `plane`
   * (x' = a x + c y + e, y' = b x + d y + f), and how far apart they are: {matrix, away}. null when they aren't parallel.
   */
  function toGrid(image, plane) {
    if (!image || !plane) return null;
    if (Math.abs(dot(cross(image.row, image.column), cross(plane.row, plane.column))) < PARALLEL) return null;
    const at = (x, y) => imagePoint(plane, patientPoint(image, x, y));
    const o = at(0, 0);
    const u = at(1, 0);
    const v = at(0, 1);
    return { matrix: [u.x - o.x, u.y - o.y, v.x - o.x, v.y - o.y, o.x, o.y], away: Math.abs(o.away) };
  }

  /** The inverse of an affine as toGrid gives it. */
  function invert([a, b, c, d, e, f]) {
    const n = a * d - b * c;
    return [d / n, -b / n, -c / n, a / n, (c * f - d * e) / n, (b * e - a * f) / n];
  }
  const apply = ([a, b, c, d, e, f], [x, y]) => [a * x + c * y + e, b * x + d * y + f];

  // The step between planes that are next to each other: the smallest there is, as a file leaves out planes that hold nothing, or
  // what the file says itself (`stated`, else how thick a slice is) when that is smaller still.
  function stepOf(planes, spacing, thickness = 0) {
    const stated = spacing > 0 ? spacing : thickness;
    const first = planes.find((p) => p.geometry);
    if (!first) return null;
    const normal = cross(first.geometry.row, first.geometry.column);
    const at = planes.filter((p) => p.geometry).map((p) => dot(p.geometry.position, normal)).sort((a, b) => a - b);
    const steps = at.slice(1).map((v, i) => v - at[i]).filter((v) => v > PLANE_TOLERANCE_MM).sort((a, b) => a - b);
    if (!steps.length) return stated > 0 ? stated : null;
    const smallest = steps[0];
    return stated > 0 && stated < smallest ? stated : smallest;
  }

  const shared = new WeakMap(); // grid -> {planes: how many it had, groups}

  /** The planes that have their place with others, as the moments of a 4D scan do: Map(plane -> a number for the place). */
  function sharedPlanes(grid) {
    const held = shared.get(grid);
    if (held && held.planes === grid.planes.length) return held.groups;
    const groups = new Map();
    const first = grid.planes.find((p) => p.geometry);
    const normal = first && cross(first.geometry.row, first.geometry.column);
    const all = grid.planes.map((p, plane) => (p.geometry ? { plane, g: p.geometry, at: dot(p.geometry.position, normal) } : null)).filter(Boolean).sort((a, b) => a.at - b.at || a.plane - b.plane);
    const isSame = (a, b) => dot(a.row, b.row) > PARALLEL && dot(a.column, b.column) > PARALLEL && a.position.every((v, k) => Math.abs(v - b.position[k]) <= PLANE_TOLERANCE_MM);
    all.forEach((p, i) => {
      for (let k = i + 1; k < all.length && all[k].at - p.at <= 2 * PLANE_TOLERANCE_MM; k++) {
        if (groups.has(all[k].plane) || !isSame(p.g, all[k].g)) continue;
        if (!groups.has(p.plane)) groups.set(p.plane, i);
        groups.set(all[k].plane, groups.get(p.plane));
      }
    });
    shared.set(grid, { planes: grid.planes.length, groups });
    return groups;
  }

  /** Whether one of several planes at a place names no image: which moment it is of isn't known. */
  function hasUnknownMoment(grid) {
    return grid.kind === "planes" && [...sharedPlanes(grid).keys()].some((plane) => !grid.planes[plane].sources.length);
  }

  /** Whether planes are each at a place of their own: those of several moments are no one volume. */
  function isOneStack(grid, planes) {
    const groups = [...planes].map((plane) => sharedPlanes(grid).get(plane)).filter((g) => g !== undefined);
    return new Set(groups).size === groups.length;
  }

  /** Whether what is drawn can go from plane to plane: they are slices, and at one place there is one of them. */
  function isVolume(grid) {
    return grid.kind === "planes" && !sharedPlanes(grid).size;
  }

  /**
   * How thick each plane counts, in mm: half of the way to the next one on both sides, so that slices unevenly far apart have the volume that they stand for.
   * Of a file, which may leave out planes that have nothing, a way of two steps or more is taken for such a gap and not for a thick slice, unless it is
   * known where its images are.
   */
  function thicknessOf({ planes, stepMm, isOfImages = false, imagePlaces = [] }) {
    const first = planes.find((p) => p.geometry);
    if (!first || !(stepMm > 0)) return planes.map(() => stepMm);
    const normal = cross(first.geometry.row, first.geometry.column);
    const at = planes.map((p) => (p.geometry ? dot(p.geometry.position, normal) : null));
    const inOrder = (list) => [...list].sort((a, b) => a - b).filter((v, i, all) => !i || v - all[i - 1] > PLANE_TOLERANCE_MM);
    const own = at.filter((v) => v !== null);
    const known = isOfImages ? [] : inOrder(imagePlaces.map((p) => dot(p, normal)));
    const isKnown = known.length > 1 && inOrder(own).every((v) => known.some((k) => Math.abs(k - v) <= 2 * PLANE_TOLERANCE_MM));
    const places = isKnown ? known : inOrder(own);
    const way = (i) => {
      const mm = i > 0 && i < places.length ? places[i] - places[i - 1] : null;
      return mm !== null && (isOfImages || isKnown || mm < 1.9 * stepMm) ? mm : null;
    };
    const mm = places.map((_, i) => {
      const [before, after] = [way(i), way(i + 1)];
      return ((before ?? after ?? stepMm) + (after ?? before ?? stepMm)) / 2;
    });
    return at.map((v) => {
      if (v === null) return stepMm;
      let [low, high] = [0, places.length - 1];
      while (low < high) {
        const half = (low + high + 1) >> 1;
        if (places[half] <= v + 2 * PLANE_TOLERANCE_MM) low = half;
        else high = half - 1;
      }
      return mm[low];
    });
  }

  class Segmentation {
    constructor({ id, title = "", grid, wide = false, readOnly = false, origin = null, extension = null, on = null, encoding = "binary", isKeptElsewhere = false }) {
      // isKeptElsewhere: by the code that made it: in no draft, no save and, what code does with it, no undo.
      Object.assign(this, { id, title, grid, wide, readOnly, origin, extension, on, encoding, isKeptElsewhere });
      this.segments = [];
      this.layers = [];
      this.version = nextRev(); // of anything in it
      this.bytes = 0; // of its tiles
      this._lastSlot = 0;
    }

    /** Something about it is another than before, other than its pixels: a name, a colour. */
    touch() {
      this.version = nextRev();
    }

    // ---- segments ----

    /** Adds a segment; `slot` and what isn't given are filled in. */
    addSegment(props = {}, { fraction = false } = {}) {
      const slot = (this._lastSlot += 1);
      if (slot > 255 && !this.wide) this._widen();
      const color = props.color || hexToRgb(COLORS[(slot - 1) % COLORS.length]);
      const segment = {
        number: slot, uid: "", name: "", opacity: 1, visible: true, locked: false, category: null, type: null, anatomicRegion: null,
        laterality: null, source: { kind: "manual" }, edited: false, labelId: null, ...props, color, slot, fraction,
      };
      this.segments.push(segment);
      const free = fraction ? null : this.layers.find((l) => !l.fraction && !l.own);
      const layer = free || this._addLayer(fraction);
      layer.slots.add(slot);
      this.version = nextRev();
      return segment;
    }

    segment(uid) {
      return this.segments.find((s) => s.uid === uid) || null;
    }

    bySlot(slot) {
      return this.segments.find((s) => s.slot === slot) || null;
    }

    layerOf(slot) {
      return this.layers.find((l) => l.slots.has(slot)) || null;
    }

    _addLayer(fraction = false) {
      const layer = { slots: new Set(), fraction, planes: new Map() };
      this.layers.push(layer);
      return layer;
    }

    _widen() {
      this.wide = true;
      for (const layer of this.layers) {
        if (layer.fraction) continue;
        for (const tiles of layer.planes.values()) {
          for (const [index, tile] of tiles) {
            if (typeof tile.v === "number") continue;
            tiles.set(index, { v: Uint16Array.from(tile.v), rev: nextRev() });
            this.bytes += TILE * TILE;
          }
        }
      }
    }

    // ---- tiles ----

    tilesAcross(plane) {
      return Math.ceil(this.grid.planes[plane].columns / TILE);
    }

    tiles(layer, plane) {
      return layer.planes.get(plane) || null;
    }

    _array(layer) {
      return this.wide && !layer.fraction ? new Uint16Array(TILE * TILE) : new Uint8Array(TILE * TILE);
    }

    static sizeOf(tile) {
      return tile && typeof tile.v !== "number" ? tile.v.byteLength : 0;
    }

    /** A tile with these values, one number or all of them. */
    newTile(v) {
      return { v, rev: nextRev() };
    }

    /** Puts `tile` (or nothing) in its place; what was there is returned. */
    putTile(layer, plane, index, tile) {
      let tiles = layer.planes.get(plane);
      const before = (tiles && tiles.get(index)) || null;
      if (tile) {
        if (!tiles) layer.planes.set(plane, (tiles = new Map()));
        tiles.set(index, tile);
      } else if (tiles) {
        tiles.delete(index);
        if (!tiles.size) layer.planes.delete(plane);
      }
      this.bytes += Segmentation.sizeOf(tile) - Segmentation.sizeOf(before);
      return before;
    }

    // A tile whose values can be written, in its place. `edit` keeps what was there.
    _writable(layer, plane, index, edit) {
      const tiles = layer.planes.get(plane);
      const tile = (tiles && tiles.get(index)) || null;
      if (tile && typeof tile.v !== "number" && (!edit || edit.owns(tile))) return tile;
      if (edit) edit.keep(layer, plane, index, tile);
      const v = this._array(layer);
      if (tile) {
        if (typeof tile.v === "number") v.fill(tile.v);
        else v.set(tile.v);
      }
      const mine = { v, rev: nextRev() };
      if (edit) edit.made.add(mine);
      this.putTile(layer, plane, index, mine);
      return mine;
    }

    // One value all over becomes one number, nothing at all no tile.
    pack(layer, plane, index) {
      const tiles = layer.planes.get(plane);
      const tile = tiles && tiles.get(index);
      if (!tile || typeof tile.v === "number") return;
      const { v } = tile;
      const first = v[0];
      if (first !== 0) {
        // A tile at the edge isn't filled beyond the image: it stays.
        for (let i = 1; i < v.length; i++) if (v[i] !== first) return;
        this.putTile(layer, plane, index, { v: first, rev: tile.rev });
        return;
      }
      for (let i = 1; i < v.length; i++) if (v[i] !== 0) return;
      this.putTile(layer, plane, index, null);
    }

    /** The value of `layer` at a pixel. */
    valueAt(layer, plane, x, y) {
      const g = this.grid.planes[plane];
      if (!g || x < 0 || y < 0 || x >= g.columns || y >= g.rows) return 0;
      const tiles = layer.planes.get(plane);
      const tile = tiles && tiles.get((y >> 8) * this.tilesAcross(plane) + (x >> 8));
      if (!tile) return 0;
      return typeof tile.v === "number" ? tile.v : tile.v[(y & 255) * TILE + (x & 255)];
    }

    /** The segments at a pixel, the topmost first. */
    segmentsAt(plane, x, y) {
      const found = [];
      for (const layer of this.layers) {
        const value = this.valueAt(layer, plane, x, y);
        if (!value) continue;
        const segment = layer.fraction ? (value >= HALF ? this.bySlot([...layer.slots][0]) : null) : this.bySlot(value);
        if (segment) found.unshift(segment);
      }
      return found;
    }

    /**
     * Whether pixels are of the segment, as rows * columns bytes (0 or 1; 0 to 255 with `fraction`), or null when the plane has
     * none of it.
     */
    maskOf(slot, plane, { fraction = false } = {}) {
      const layer = this.layerOf(slot);
      const tiles = layer && layer.planes.get(plane);
      if (!tiles) return null;
      const { rows, columns } = this.grid.planes[plane];
      const across = this.tilesAcross(plane);
      const out = new Uint8Array(rows * columns);
      let any = false;
      const convert = layer.fraction ? (v) => (fraction ? v : v >= HALF ? 1 : 0) : (v) => (v === slot ? (fraction ? 255 : 1) : 0);
      for (const [index, tile] of tiles) {
        const x0 = (index % across) * TILE;
        const y0 = Math.floor(index / across) * TILE;
        const w = Math.min(TILE, columns - x0);
        const h = Math.min(TILE, rows - y0);
        for (let y = 0; y < h; y++) {
          for (let x = 0; x < w; x++) {
            const value = convert(typeof tile.v === "number" ? tile.v : tile.v[y * TILE + x]);
            if (!value) continue;
            out[(y0 + y) * columns + x0 + x] = value;
            any = true;
          }
        }
      }
      return any ? out : null;
    }

    /** What there is of a segment on a plane as a crop, as large as the tiles that have some of it: {x, y, w, h, data} as maskOf's, or null. isTooLarge(pixels) -> true: without its data. */
    cropOf(slot, plane, { fraction = false, isTooLarge = () => false } = {}) {
      const layer = this.layerOf(slot);
      const tiles = layer && layer.planes.get(plane);
      if (!tiles) return null;
      const { rows, columns } = this.grid.planes[plane];
      const across = this.tilesAcross(plane);
      const mine = [...tiles].filter(([index, tile]) => layer.fraction || this._countsOf(layer, plane, index, tile).get(slot));
      if (!mine.length) return null;
      const xs = mine.map(([index]) => index % across);
      const ys = mine.map(([index]) => Math.floor(index / across));
      const least = (list) => list.reduce((a, b) => Math.min(a, b)) * TILE;
      const most = (list) => (list.reduce((a, b) => Math.max(a, b)) + 1) * TILE;
      const [x, y] = [least(xs), least(ys)];
      const [w, h] = [Math.min(columns, most(xs)) - x, Math.min(rows, most(ys)) - y];
      if (isTooLarge(w * h)) return { x, y, w, h, data: null };
      const data = new Uint8Array(w * h);
      const convert = layer.fraction ? (v) => (fraction ? v : v >= HALF ? 1 : 0) : (v) => (v === slot ? (fraction ? 255 : 1) : 0);
      mine.forEach(([, { v }], i) => {
        const [tx, ty] = [xs[i] * TILE, ys[i] * TILE];
        const [tw, th] = [Math.min(TILE, columns - tx), Math.min(TILE, rows - ty)];
        for (let j = 0; j < th; j++) {
          const to = (ty - y + j) * w + tx - x;
          if (typeof v === "number") data.fill(convert(v), to, to + tw);
          else for (let k = 0; k < tw; k++) data[to + k] = convert(v[j * TILE + k]);
        }
      });
      return { x, y, w, h, data };
    }

    /** The tiles of a plane that hold something of a segment, or of any with slot null: [index], in order. */
    tilesWith(slot, plane) {
      const found = new Set();
      for (const layer of slot === null ? this.layers : [this.layerOf(slot)].filter(Boolean)) {
        for (const [index, tile] of layer.planes.get(plane) || []) {
          const has = layer.fraction ? typeof tile.v === "number" || tile.v.some((v) => v > 0) : slot === null ? this._countsOf(layer, plane, index, tile).size : this._countsOf(layer, plane, index, tile).get(slot);
          if (has) found.add(index);
        }
      }
      return [...found].sort((a, b) => a - b);
    }

    /** One tile's pixels of a segment, TILE * TILE of them as maskOf's; nothing is filled beyond the plane's edge. */
    tileMask(slot, plane, index, { fraction = false } = {}) {
      const out = new Uint8Array(TILE * TILE);
      const layer = this.layerOf(slot);
      const tile = layer && (layer.planes.get(plane) || new Map()).get(index);
      if (!tile) return out;
      const { rows, columns } = this.grid.planes[plane];
      const across = this.tilesAcross(plane);
      const [w, h] = [Math.min(TILE, columns - (index % across) * TILE), Math.min(TILE, rows - Math.floor(index / across) * TILE)];
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const v = typeof tile.v === "number" ? tile.v : tile.v[y * TILE + x];
          out[y * TILE + x] = layer.fraction ? (fraction ? v : v >= HALF ? 1 : 0) : v === slot ? (fraction ? 255 : 1) : 0;
        }
      }
      return out;
    }

    /** How many pixels of each slot a tile has: Map(slot -> n). Of a fraction, those from one half up. */
    _countsOf(layer, plane, index, tile) {
      if (tile.counts && tile.countsRev === tile.rev) return tile.counts;
      const { rows, columns } = this.grid.planes[plane];
      const across = this.tilesAcross(plane);
      const w = Math.min(TILE, columns - (index % across) * TILE);
      const h = Math.min(TILE, rows - Math.floor(index / across) * TILE);
      const counts = new Map();
      const own = layer.fraction ? [...layer.slots][0] : 0;
      const add = (value, n) => {
        const slot = layer.fraction ? (value >= HALF ? own : 0) : value;
        if (slot) counts.set(slot, (counts.get(slot) || 0) + n);
      };
      if (typeof tile.v === "number") add(tile.v, w * h);
      else {
        for (let y = 0; y < h; y++) {
          let from = y * TILE;
          const end = from + w;
          while (from < end) {
            const value = tile.v[from];
            let to = from + 1;
            while (to < end && tile.v[to] === value) to += 1;
            if (value) add(value, to - from);
            from = to;
          }
        }
      }
      tile.counts = counts;
      tile.countsRev = tile.rev;
      return counts;
    }

    /** Pixels of the segment by plane: Map(plane -> n), planes without any left out. */
    pixelsByPlane(slot) {
      const layer = this.layerOf(slot);
      const out = new Map();
      if (!layer) return out;
      for (const [plane, tiles] of layer.planes) {
        let n = 0;
        for (const [index, tile] of tiles) n += this._countsOf(layer, plane, index, tile).get(slot) || 0;
        if (n) out.set(plane, n);
      }
      return out;
    }

    /**
     * What there is of a segment: {pixels, planes, volumeMl, areaMm2, middle}. A volume only over planes with a step between them, each at a place of
     * its own (several moments are no one volume), an area only on one plane whose pixels have a size; else null. middle: the plane that has the most of it.
     */
    measure(slot) {
      const byPlane = this.pixelsByPlane(slot);
      const { planes, kind, stepMm } = this.grid;
      let pixels = 0;
      let most = 0;
      let middle = null;
      let mm2 = 0;
      let mm3 = 0;
      let isSized = true;
      const isStack = kind === "planes" && stepMm > 0;
      const thickness = isStack && byPlane.size ? this._thickness() : null;
      for (const [plane, n] of byPlane) {
        pixels += n;
        if (n > most) [most, middle] = [n, plane];
        const spacing = planes[plane].geometry ? planes[plane].geometry.spacing : planes[plane].spacing;
        if (!spacing) isSized = false;
        else {
          mm2 += n * spacing[0] * spacing[1];
          if (thickness) mm3 += n * spacing[0] * spacing[1] * thickness[plane];
        }
      }
      const isVolume = isStack && isSized && isOneStack(this.grid, byPlane.keys());
      return {
        pixels, planes: byPlane.size, middle,
        volumeMl: isVolume ? mm3 / 1000 : null,
        areaMm2: !isVolume && isSized && byPlane.size === 1 ? mm2 : null,
      };
    }

    _thickness() {
      const held = this._thick;
      if (!held || held.grid !== this.grid || held.places !== this.grid.imagePlaces || held.mm.length !== this.grid.planes.length) this._thick = { grid: this.grid, places: this.grid.imagePlaces, mm: thicknessOf(this.grid) };
      return this._thick.mm;
    }

    /** The patient position of the middle of a segment on a plane (of all of them with slot null), or null: nothing there, or no geometry. */
    middleOf(plane, slot = null) {
      const g = this.grid.planes[plane] && this.grid.planes[plane].geometry;
      if (!g) return null;
      const { columns } = this.grid.planes[plane];
      let [n, x, y] = [0, 0, 0];
      for (const s of this.segments) {
        const mask = slot === null || s.slot === slot ? this.maskOf(s.slot, plane) : null;
        if (!mask) continue;
        for (let i = 0; i < mask.length; i++) {
          if (!mask[i]) continue;
          n += 1;
          x += i % columns;
          y += Math.floor(i / columns);
        }
      }
      return n ? patientPoint(g, x / n + 0.5, y / n + 0.5) : null;
    }

    // ---- what a file holds ----

    /**
     * A frame of one segment as it was read: `crop` {x, y, w, h, data} is where it isn't 0. Where it would lie over another segment of its
     * layer, it moves to a layer where it doesn't.
     */
    addFrame(slot, plane, crop, { scale = 1 } = {}) {
      if (!crop || !crop.w || !crop.h) return;
      let layer = this.layerOf(slot);
      if (layer.fraction) {
        this._write(layer, plane, crop, (value) => Math.min(255, Math.round(value * scale + 1e-6)));
      } else {
        if (this._isTaken(layer, plane, crop, slot)) {
          const other = this.layers.find((l) => l !== layer && !l.fraction && !this._collides(layer, l, slot) && !this._isTaken(l, plane, crop, slot));
          layer = this.moveSegment(slot, other || this._addLayer());
        }
        this._write(layer, plane, crop, (value) => (value ? slot : 0));
      }
      this.version = nextRev();
    }

    /** Every value of the fractional segments that isn't 0 becomes all of the pixel. */
    fillFractions() {
      for (const layer of this.layers) {
        if (!layer.fraction) continue;
        for (const [plane, tiles] of layer.planes) {
          for (const [index, { v }] of [...tiles]) {
            this.putTile(layer, plane, index, { v: typeof v === "number" ? 255 : v.map((value) => (value ? 255 : 0)), rev: nextRev() });
            this.pack(layer, plane, index);
          }
        }
      }
      this.version = nextRev();
    }

    /** A frame of a label map: `slots` maps its values to slots, any other value is nothing, and is put into `unknown` unless it is the background (slots.background). */
    addLabels(plane, crop, slots, unknown = null) {
      if (!crop || !crop.w || !crop.h) return;
      const layer = this.layers.find((l) => !l.fraction);
      if (!layer) return;
      const background = slots.background ?? 0;
      this._write(layer, plane, crop, (value) => {
        const slot = slots.get(value) || 0;
        if (!slot && value && unknown && value !== background) unknown.add(value);
        return slot;
      });
      this.version = nextRev();
    }

    // fn(tile index, x and y in the tile, width, height, x and y in the crop) for the tiles under a rectangle, cut to the plane.
    _eachTile(plane, { x, y, w, h }, fn) {
      const { rows, columns } = this.grid.planes[plane];
      const across = this.tilesAcross(plane);
      const x1 = Math.min(columns, x + w);
      const y1 = Math.min(rows, y + h);
      for (let ty = Math.max(0, y) >> 8; ty * TILE < y1; ty++) {
        for (let tx = Math.max(0, x) >> 8; tx * TILE < x1; tx++) {
          const left = Math.max(x, tx * TILE, 0);
          const top = Math.max(y, ty * TILE, 0);
          const width = Math.min(x1, (tx + 1) * TILE) - left;
          const height = Math.min(y1, (ty + 1) * TILE) - top;
          if (width > 0 && height > 0) fn(ty * across + tx, left - tx * TILE, top - ty * TILE, width, height, left - x, top - y);
        }
      }
    }

    _write(layer, plane, crop, convert) {
      this._eachTile(plane, crop, (index, tx, ty, w, h, cx, cy) => {
        let tile = null;
        for (let y = 0; y < h; y++) {
          for (let x = 0; x < w; x++) {
            const value = convert(crop.data[(cy + y) * crop.w + cx + x]);
            if (!value) continue;
            if (!tile) tile = this._writable(layer, plane, index, null);
            tile.v[(ty + y) * TILE + tx + x] = value;
          }
        }
        if (!tile) return;
        tile.rev = nextRev();
        this.pack(layer, plane, index);
      });
    }

    _isTaken(layer, plane, crop, slot) {
      const tiles = layer.planes.get(plane);
      if (!tiles) return false;
      let taken = false;
      this._eachTile(plane, crop, (index, tx, ty, w, h, cx, cy) => {
        const tile = taken ? null : tiles.get(index);
        if (!tile) return;
        for (let y = 0; y < h && !taken; y++) {
          for (let x = 0; x < w; x++) {
            if (!crop.data[(cy + y) * crop.w + cx + x]) continue;
            const there = typeof tile.v === "number" ? tile.v : tile.v[(ty + y) * TILE + tx + x];
            if (there && there !== slot) {
              taken = true;
              break;
            }
          }
        }
      });
      return taken;
    }

    // Whether what `from` has of the slot would lie over something in `to`.
    _collides(from, to, slot) {
      for (const [plane, tiles] of from.planes) {
        const others = to.planes.get(plane);
        if (!others) continue;
        for (const [index, tile] of tiles) {
          const other = others.get(index);
          if (!other) continue;
          if (typeof tile.v === "number" && tile.v !== slot) continue;
          for (let i = 0; i < TILE * TILE; i++) {
            if ((typeof tile.v === "number" ? tile.v : tile.v[i]) === slot && (typeof other.v === "number" ? other.v : other.v[i])) return true;
          }
        }
      }
      return false;
    }

    /** All of a segment in another layer, over whatever is there. `edit` as in beginEdit. -> that layer */
    moveSegment(slot, to, edit = null) {
      const from = this.layerOf(slot);
      if (from === to) return to;
      if (edit) edit.keepLayers();
      for (const [plane, tiles] of [...from.planes]) {
        for (const [index, tile] of [...tiles]) {
          if (!this._countsOf(from, plane, index, tile).get(slot)) continue;
          const there = this._writable(to, plane, index, edit);
          const mine = this._writable(from, plane, index, edit);
          for (let i = 0; i < TILE * TILE; i++) {
            if (mine.v[i] !== slot) continue;
            there.v[i] = slot;
            mine.v[i] = 0;
          }
          there.rev = nextRev();
          mine.rev = nextRev();
          if (edit) continue;
          this.pack(from, plane, index);
          this.pack(to, plane, index);
        }
      }
      from.slots.delete(slot);
      to.slots.add(slot);
      return to;
    }

    /**
     * The segments and pixels of another segmentation, on this one's grid: planeOf[plane here] is the plane there, or -1. Tiles are shared
     * until one of the two changes (_writable makes its own). `by`: where the first pixel there is here; both have it on a pixel.
     */
    copyFrom(other, planeOf, by = [0, 0]) {
      const here = new Map(planeOf.map((there, plane) => [there, plane]).filter(([there]) => there >= 0));
      this.wide = other.wide;
      this._lastSlot = other._lastSlot;
      this.segments = other.segments.map((s) => ({ ...s, visible: true, locked: false }));
      this.layers = other.layers.map((layer) => {
        const planes = new Map();
        for (const [plane, tiles] of layer.planes) {
          if (!here.has(plane)) continue;
          planes.set(here.get(plane), new Map(tiles));
          for (const tile of tiles.values()) this.bytes += Segmentation.sizeOf(tile);
        }
        return { ...layer, slots: new Set(layer.slots), planes };
      });
      if (by[0] || by[1]) this._move(other, here, by);
      this.version = nextRev();
    }

    _move(other, here, [dx, dy]) {
      this.bytes = 0;
      this.layers.forEach((layer, i) => {
        layer.planes = new Map();
        for (const [from, tiles] of other.layers[i].planes) {
          if (!here.has(from)) continue;
          const { rows, columns } = other.grid.planes[from];
          const across = other.tilesAcross(from);
          for (const [index, { v }] of tiles) {
            const [x, y] = [(index % across) * TILE, Math.floor(index / across) * TILE];
            const [w, h] = [Math.min(TILE, columns - x), Math.min(TILE, rows - y)];
            const data = new (typeof v === "number" ? Uint16Array : v.constructor)(w * h);
            if (typeof v === "number") data.fill(v);
            else for (let k = 0; k < h; k++) data.set(v.subarray(k * TILE, k * TILE + w), k * w);
            this._write(layer, here.get(from), { x: x + dx, y: y + dy, w, h, data }, (value) => value);
          }
        }
      });
    }

    // ---- what it is saved as ----

    /** Whether a pixel is of two segments. */
    get hasOverlap() {
      if (!this._overlap || this._overlap.version !== this.version) {
        const used = this.layers.filter((l) => l.planes.size);
        this._overlap = { version: this.version, any: used.some((a, i) => used.slice(i + 1).some((b) => Segmentation._meet(a, b))) };
      }
      return this._overlap.any;
    }

    static _meet(a, b) {
      const isIn = (layer, tile) => {
        const { v } = tile;
        const least = layer.fraction ? HALF : 1;
        return typeof v === "number" ? () => v >= least : (i) => v[i] >= least;
      };
      for (const [plane, tiles] of a.planes) {
        const others = b.planes.get(plane);
        if (!others) continue;
        for (const [index, tile] of tiles) {
          if (!others.has(index)) continue;
          const [here, there] = [isIn(a, tile), isIn(b, others.get(index))];
          for (let i = 0; i < TILE * TILE; i++) if (here(i) && there(i)) return true;
        }
      }
      return false;
    }

    /**
     * The same pixels as another encoding holds them: {encoding, layers, bytes, fraction}, for as(). To fractions a pixel is 0 or 1, from them it is the segment's
     * from one half up.
     */
    converted(encoding) {
      const fraction = encoding === "fractional";
      if (fraction === (this.encoding === "fractional")) return { encoding, layers: this.layers, bytes: this.bytes, fraction };
      const other = new Segmentation({ id: this.id, grid: this.grid, wide: this.wide, encoding });
      for (const { slot } of this.segments) {
        if (!other.layers.length || fraction) other._addLayer(fraction);
        other.layers[fraction ? other.layers.length - 1 : 0].slots.add(slot);
        const from = this.layerOf(slot);
        const isIn = from.fraction ? (v) => v >= HALF : (v) => v === slot;
        for (const [plane, tiles] of from.planes) {
          const { rows, columns } = this.grid.planes[plane];
          const across = this.tilesAcross(plane);
          for (const [index, { v }] of tiles) {
            const [x, y] = [(index % across) * TILE, Math.floor(index / across) * TILE];
            const [w, h] = [Math.min(TILE, columns - x), Math.min(TILE, rows - y)];
            const data = new Uint8Array(w * h);
            let any = false;
            for (let j = 0; j < h; j++) {
              for (let i = 0; i < w; i++) {
                if (!isIn(typeof v === "number" ? v : v[j * TILE + i])) continue;
                data[j * w + i] = fraction ? 255 : 1;
                any = true;
              }
            }
            if (any) other.addFrame(slot, plane, { x, y, w, h, data });
          }
        }
      }
      if (!other.layers.length && !fraction) other._addLayer();
      return { encoding, layers: other.layers, bytes: other.bytes, fraction };
    }

    /** Becomes what converted() gave. -> what it was, to be given back the same way */
    as({ encoding, layers, bytes, fraction }) {
      const before = { encoding: this.encoding, layers: this.layers, bytes: this.bytes, fraction: this.encoding === "fractional" };
      Object.assign(this, { encoding, layers, bytes });
      for (const segment of this.segments) segment.fraction = fraction;
      this.version = nextRev();
      return before;
    }

    // ---- changes ----

    /** A change of the pixels that can be taken back: write with it, then commit(). One at a time. */
    beginEdit() {
      return new Edit(this);
    }
  }

  /**
   * One change, a stroke or a call: what the tiles were before it. commit() -> a step for the history, or null when nothing
   * changed. swap() takes the step back, and again brings it back.
   */
  class Edit {
    constructor(model) {
      this.model = model;
      this.kept = new Map(); // "layer/plane/tile" -> {layer, plane, index, tile}
      this.made = new Set();
      this.layers = null; // [{layer, slots}] as they were, where that changed
      this.bytes = 0;
    }

    owns(tile) {
      return this.made.has(tile);
    }

    keep(layer, plane, index, tile) {
      const key = `${this.model.layers.indexOf(layer)}/${plane}/${index}`;
      if (this.kept.has(key)) return;
      this.kept.set(key, { layer, plane, index, tile });
      this.bytes += Segmentation.sizeOf(tile) + 64;
    }

    keepLayers() {
      if (!this.layers) this.layers = this.model.layers.map((layer) => ({ layer, slots: new Set(layer.slots) }));
    }

    /**
     * Pixels under `crop` ({x, y, w, h, data}: where data isn't 0) become the segment's, or cease to be with `erase`. slot null with
     * erase: whatever is there. overlap: "replace" takes them from the other segments, "allow" leaves them those too, "leave" takes only what is nobody's.
     * Locked segments keep theirs in any case. In a label map nothing overlaps.
     * Of a fractional segment data holds the values themselves, 0 to 255: the higher of what is there and what comes counts, and erasing
     * leaves at most what the eraser does not take.
     */
    paint(slot, plane, crop, { erase = false, overlap = "replace" } = {}) {
      const { model } = this;
      const own = slot == null ? null : model.layerOf(slot);
      const locked = new Set(model.segments.filter((s) => s.locked).map((s) => s.slot));
      if (slot != null && locked.has(slot)) return false;
      if (own && own.fraction) return this._paintFraction(own, plane, crop, erase);
      if (erase) {
        let changed = false;
        for (const layer of own ? [own] : model.layers) {
          if (layer.fraction) {
            if (!locked.has([...layer.slots][0])) changed = this._paintFraction(layer, plane, crop, true) || changed;
          } else changed = this._change(layer, plane, crop, (v) => (v && (own ? v === slot : !locked.has(v)) ? 0 : v)) || changed;
        }
        return changed;
      }
      if (overlap === "leave") {
        const isFree = (x, y) => model.layers.every((l) => l.fraction || [0, slot].includes(model.valueAt(l, plane, x, y)));
        const data = crop.data.map((v, i) => (v && isFree(crop.x + (i % crop.w), crop.y + Math.floor(i / crop.w)) ? v : 0));
        return this._change(own, plane, { ...crop, data }, () => slot);
      }
      if (overlap === "allow" && model.encoding !== "labelmap") {
        let layer = own;
        if (own.slots.size > 1 && model._isTaken(own, plane, crop, slot)) layer = this._ownLayer(slot);
        return this._change(layer, plane, crop, (v) => (v && v !== slot ? v : slot));
      }
      const free = this._withoutLocked(plane, crop, locked, own);
      let changed = this._change(own, plane, free, (v) => (v && v !== slot && locked.has(v) ? v : slot));
      for (const layer of model.layers) {
        if (layer === own || layer.fraction) continue;
        changed = this._change(layer, plane, free, () => 0) || changed;
      }
      return changed;
    }

    // The crop without the pixels that a locked segment of another layer has.
    _withoutLocked(plane, crop, locked, own) {
      const { model } = this;
      const others = model.layers.filter((l) => l !== own && !l.fraction && [...l.slots].some((slot) => locked.has(slot)));
      if (!others.length) return crop;
      const data = Uint8Array.from(crop.data);
      for (let i = 0; i < data.length; i++) {
        if (data[i] && others.some((l) => locked.has(model.valueAt(l, plane, crop.x + (i % crop.w), crop.y + Math.floor(i / crop.w))))) data[i] = 0;
      }
      return { ...crop, data };
    }

    _ownLayer(slot) {
      const { model } = this;
      this.keepLayers();
      const from = model.layerOf(slot);
      const to = model.layers.find((l) => !l.fraction && !l.slots.size) || model._addLayer();
      to.own = true;
      return from === to ? to : model.moveSegment(slot, to, this);
    }

    _paintFraction(layer, plane, crop, erase) {
      const { data } = crop;
      return this._change(layer, plane, crop, (v, at) => (erase ? Math.min(v, 255 - data[at]) : Math.max(v, data[at])));
    }

    // next(value there, index in the crop) under the pixels of the crop that aren't 0.
    _change(layer, plane, crop, next) {
      const { model } = this;
      let changed = false;
      model._eachTile(plane, crop, (index, tx, ty, w, h, cx, cy) => {
        let tile = (layer.planes.get(plane) || new Map()).get(index) || null;
        let touched = false;
        for (let y = 0; y < h; y++) {
          for (let x = 0; x < w; x++) {
            const at = (cy + y) * crop.w + cx + x;
            if (!crop.data[at]) continue;
            const i = (ty + y) * TILE + tx + x;
            const before = tile ? (typeof tile.v === "number" ? tile.v : tile.v[i]) : 0;
            const after = next(before, at);
            if (after === before) continue;
            if (!touched) {
              tile = model._writable(layer, plane, index, this);
              touched = true;
            }
            tile.v[i] = after;
          }
        }
        if (!touched) return;
        tile.rev = nextRev();
        changed = true;
      });
      if (changed) model.version = nextRev();
      return changed;
    }

    /** Everything of the segment on the plane goes. */
    clear(slot, plane) {
      const layer = this.model.layerOf(slot);
      const tiles = layer && layer.planes.get(plane);
      if (!tiles) return false;
      const { rows, columns } = this.model.grid.planes[plane];
      const across = this.model.tilesAcross(plane);
      let changed = false;
      for (const index of [...tiles.keys()]) {
        const x = (index % across) * TILE;
        const y = Math.floor(index / across) * TILE;
        const w = Math.min(TILE, columns - x);
        const h = Math.min(TILE, rows - y);
        const all = { x, y, w, h, data: Edit._ones(w * h) };
        changed = this._change(layer, plane, all, (v) => (layer.fraction || v === slot ? 0 : v)) || changed;
      }
      return changed;
    }

    static _ones(n) {
      if (!Edit._full || Edit._full.length < n) Edit._full = new Uint8Array(Math.max(n, TILE * TILE)).fill(1);
      return Edit._full;
    }

    /** Which segments have other pixels than before, and on which planes: Map(slot -> Set of planes). Before commit(). */
    changedSlots() {
      const out = new Map();
      const add = (slot, plane) => {
        if (!out.has(slot)) out.set(slot, new Set());
        out.get(slot).add(plane);
      };
      for (const { layer, plane, index, tile } of this.kept.values()) {
        const now = (layer.planes.get(plane) || new Map()).get(index) || null;
        const own = layer.fraction ? [...layer.slots][0] : 0;
        const read = (of) => (!of ? () => 0 : typeof of.v === "number" ? () => of.v : (i) => of.v[i]);
        const [a, b] = [read(tile), read(now)];
        let last = 0; // a slot that is noted already, so that a large area is quick
        for (let i = 0; i < TILE * TILE; i++) {
          const [was, is] = [a(i), b(i)];
          if (was === is) continue;
          for (const value of [was, is]) {
            if (!value || value === last) continue;
            add(own || value, plane);
            last = value;
          }
        }
      }
      // Moved to a layer of its own, a segment has the same pixels as before.
      return out;
    }

    /** Tiles of one value become one number, also before the edit is done: a large area takes no room then. */
    settle() {
      for (const { layer, plane, index } of this.kept.values()) this.model.pack(layer, plane, index);
    }

    commit() {
      this.settle();
      this.made.clear();
      return this.kept.size || this.layers ? this : null;
    }

    /** What was changed and isn't to be: as before the edit. */
    abort() {
      this.made.clear();
      this.swap();
    }

    swap() {
      const { model } = this;
      let bytes = 0;
      for (const item of this.kept.values()) {
        const before = model.putTile(item.layer, item.plane, item.index, item.tile);
        item.tile = before;
        bytes += Segmentation.sizeOf(before) + 64;
      }
      if (this.layers) {
        const now = model.layers.map((layer) => ({ layer, slots: new Set(layer.slots) }));
        const known = new Set(this.layers.map(({ layer }) => layer));
        for (const { layer, slots } of this.layers) layer.slots = new Set(slots);
        for (const { layer } of now) if (!known.has(layer)) layer.slots = new Set();
        this.layers = now;
      }
      this.bytes = bytes;
      model.version = nextRev();
    }

    /** Planes that it changed. */
    get planes() {
      return [...new Set([...this.kept.values()].map((k) => k.plane))];
    }
  }

  // ---- grids ----

  /**
   * The grid of a file with, besides its own planes, one for each image of `images` (a grid of parallel planes) that it has none for: a file
   * leaves out what is empty. A plane that names no image is of the nearest one. {grid, planeOf} as copyFrom takes it.
   */
  function extendGrid(file, images) {
    const same = { grid: { ...file, planes: [...file.planes] }, planeOf: file.planes.map((_, i) => i) };
    const [first] = file.planes;
    if (file.kind !== "planes" || images.kind !== "planes" || !first.geometry) return same;
    const { row, column, position } = first.geometry;
    const normal = cross(row, column);
    const heightOf = (p) => dot(minus(p, position), normal);
    const all = file.planes.map((plane, from) => ({ plane, from, at: heightOf(plane.geometry.position) }));
    const reach = (file.stepMm || images.stepMm || 1) / 4;
    const nearest = new Map(); // plane of the file without an image -> how far the nearest is
    for (const { geometry, sources } of images.planes) {
      if (Math.abs(dot(cross(geometry.row, geometry.column), normal)) < PARALLEL) return same;
      const at = heightOf(geometry.position);
      for (const p of all) {
        const away = Math.abs(p.at - at);
        if (p.from < 0 || file.planes[p.from].sources.length || away > Math.max(file.stepMm || 0, images.stepMm || 0) / 2 + PLANE_TOLERANCE_MM || away >= (nearest.get(p) ?? Infinity)) continue;
        nearest.set(p, away);
        p.plane = { ...p.plane, sources };
      }
      if (all.some((p) => Math.abs(p.at - at) < reach)) continue;
      all.push({ from: -1, at, plane: { ...first, sources, geometry: { ...first.geometry, position: [0, 1, 2].map((k) => position[k] + at * normal[k]) } } });
    }
    all.sort((a, b) => a.at - b.at);
    // With a plane for each image its step is theirs, whatever the file has for how thick a slice is.
    const { imagePlaces, isStepGuessed, ...rest } = file; // eslint-disable-line no-unused-vars
    const stepMm = stepOf(all.map((p) => p.plane), images.stepMm || 0) || file.stepMm;
    return { grid: { ...rest, stepMm, planes: all.map((p) => p.plane) }, planeOf: all.map((p) => p.from) };
  }

  // ---- from a file ----

  const codeOf = (c) => (c && c.codeValue ? { value: c.codeValue, scheme: c.codingSchemeDesignator || "", meaning: c.codeMeaning || "" } : null);
  const SOURCE_KINDS = { MANUAL: "manual", SEMIAUTOMATIC: "semiautomatic", AUTOMATIC: "automatic" };

  /** The grid of a file's description: of a segmentation, or of a parametric map, whose frames lie in the same ways. */
  function gridOf(d) {
    const refs = d.references || [];
    const sourcesOf = new Map(); // plane -> [{sop, frame}]
    const { frames } = d;
    for (let i = 0; i < d.numberOfFrames; i++) {
      const source = refs[frames.source[i]];
      if (!source) continue;
      const plane = frames.plane[i];
      const list = sourcesOf.get(plane) || [];
      const frame = Math.max(0, frames.sourceFrame[i]);
      if (!list.some((s) => s.sop === source.sopInstanceUid && s.frame === frame)) list.push({ sop: source.sopInstanceUid, frame });
      sourcesOf.set(plane, list);
    }
    const matrix = d.totalPixelMatrix;
    const planes = (d.planes || []).map((p, i) => {
      const size = d.layout === "slide" && matrix ? { rows: matrix.rows, columns: matrix.columns } : { rows: d.rows, columns: d.columns };
      const plane = { ...size, sources: sourcesOf.get(i) || [], geometry: null, spacing: d.pixelSpacing || null };
      if (d.layout === "planes" && d.pixelSpacing) {
        plane.geometry = { position: p.position, row: p.orientation.slice(0, 3), column: p.orientation.slice(3, 6), spacing: d.pixelSpacing };
      }
      if (d.layout === "slide" && p.zOffset != null) plane.zOffset = p.zOffset;
      if (d.layout === "image" && refs[p.source]) plane.sources = [{ sop: refs[p.source].sopInstanceUid, frame: p.sourceFrame }];
      return plane;
    });
    const isStated = d.spacingBetweenSlices > 0 || d.sliceThickness > 0;
    return {
      kind: d.layout, planes, frameOfReference: d.frameOfReferenceUid || null, matrix: matrix || null,
      stepMm: d.layout === "planes" ? stepOf(planes, d.spacingBetweenSlices || 0, d.sliceThickness || 0) : null,
      ...(d.layout === "planes" && !isStated ? { isStepGuessed: true } : {}),
    };
  }

  /**
   * The empty model of a file's description (dcmnorm-wasm readSegmentation().describe()), and what its frames are:
   * {model, frames: [{index, plane, slot | null (a label map), x, y (where it goes on a slide)}], values: Map(value -> slot) | null}.
   */
  function fromDescription(d, { id, title }) {
    const refs = d.references || [];
    const { frames } = d;
    const grid = gridOf(d);
    const series = refs.find((r) => r.seriesInstanceUid);
    const model = new Segmentation({
      id, title, grid, readOnly: true, encoding: d.type,
      wide: d.bytesPerPixel > 1 || d.segments.length > 255,
      origin: { sop: d.sopInstanceUid, series: d.seriesInstanceUid, creator: d.contentCreator || "", date: d.contentDate || "", time: d.contentTime || "", manufacturer: d.manufacturer || "" },
      on: series ? { study: d.studyInstanceUid, series: series.seriesInstanceUid } : null,
    });
    const slots = new Map(); // segment number -> slot
    slots.background = d.background ?? 0;
    for (const s of d.segments) {
      if (d.type === "labelmap" && s.number === d.background) continue;
      const rgb = hexToRgb(s.color);
      const segment = model.addSegment({
        number: s.number, uid: s.trackingUid || `${d.sopInstanceUid}#${s.number}`, name: s.label || (s.type && s.type.codeMeaning) || "",
        description: s.description || "", trackingId: s.trackingId || "",
        ...(rgb ? { color: rgb } : {}),
        category: codeOf(s.category), type: codeOf(s.type), anatomicRegion: codeOf(s.anatomicRegion), laterality: s.laterality || null,
        source: { kind: SOURCE_KINDS[s.algorithmType] || "manual", ...(s.algorithmName ? { name: s.algorithmName } : {}), ...(s.algorithmVersion ? { version: s.algorithmVersion } : {}) },
      }, { fraction: d.type === "fractional" });
      // Two segments of a file with one tracking UID (a lesion's parts): each is told apart all the same.
      if (model.segments.some((o) => o !== segment && o.uid === segment.uid)) segment.uid = `${segment.uid}#${s.number}`;
      slots.set(s.number, segment.slot);
    }
    const list = [];
    for (let i = 0; i < d.numberOfFrames; i++) {
      const slot = d.type === "labelmap" ? null : slots.get(frames.segment[i]);
      if (slot === undefined || frames.plane[i] < 0) continue;
      list.push({ index: i, plane: frames.plane[i], slot, x: frames.column ? frames.column[i] : 0, y: frames.row ? frames.row[i] : 0 });
    }
    return { model, frames: list, values: d.type === "labelmap" ? slots : null };
  }

  /**
   * The plane of `grid` that belongs to a frame of an image, and how points go from the image to it: {plane, matrix} or null.
   * image: {sop, frame, rows, columns, geometry (as above, or null), frameOfReference}.
   * By the source the file names; else, in one Frame of Reference, the nearest parallel plane within half a step. Not a plane that names another image
   * of the same series which lies as near to it (`isOfAnother(plane, away)`): the segment was drawn on that one. Of planes that share a place, as the
   * moments of a 4D scan do, none is an image's that they don't name. seriesStep(): how far apart the images are, for a file that doesn't say its own step.
   */
  function planeFor(grid, image, { isOfAnother = () => false, seriesStep = () => 0 } = {}) {
    const guessed = grid.isStepGuessed ? seriesStep() : 0;
    const half = (guessed > 0 ? Math.min(guessed, grid.stepMm || guessed) : grid.stepMm || 0) / 2;
    let best = null;
    const take = (i, most, isOut) => {
      const g = toGrid(image.geometry, grid.planes[i].geometry);
      if (!g || g.away > most || (best && g.away > best.away + PLANE_TOLERANCE_MM) || (isOut && isOut(grid.planes[i], g.away))) return;
      if (!best || g.away < best.away) best = { plane: i, matrix: g.matrix, away: g.away };
    };
    for (const [i, plane] of grid.planes.entries()) {
      if (!plane.sources.some((s) => s.sop === image.sop && s.frame === image.frame)) continue;
      if (plane.geometry && image.geometry) take(i, Math.max(PLANE_TOLERANCE_MM, half));
      else if (!best && plane.rows === image.rows && plane.columns === image.columns) return { plane: i, matrix: [1, 0, 0, 1, 0, 0] };
    }
    if (best) return { plane: best.plane, matrix: best.matrix };
    if (grid.kind !== "planes" || !image.geometry || !grid.frameOfReference || grid.frameOfReference !== image.frameOfReference) return null;
    grid.planes.forEach((_, i) => take(i, half + PLANE_TOLERANCE_MM, isOfAnother));
    return best && !sharedPlanes(grid).has(best.plane) ? { plane: best.plane, matrix: best.matrix } : null;
  }

  return { TILE, HALF, COLORS, Segmentation, Edit, extendGrid, gridOf, fromDescription, planeFor, sharedPlanes, hasUnknownMoment, isOneStack, isVolume, toGrid, invert, apply, patientPoint, imagePoint, stepOf, thicknessOf, hexToRgb, rgbToHex };
});

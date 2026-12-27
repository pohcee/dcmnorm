/**
 * Shapes on a slide (Microscopy Bulk Simple Annotations) as a segmentation: a group of the file is a segment, and has shapes in place of pixels. Pure.
 *
 *   new Shapes({id, title, grid, ...})    a Segmentation (segmentation-model.js) without tiles. space: what its points are in, "pixels" of the image that
 *                                         its grid names, counted from the corner, or "mm" on the glass
 *   addShapes(segment, {type, points, offsets, measurements})   what a file has of a group, all at once
 *   change(slot, {add: [points], remove: [id]}) -> {ids, redo, undo}   done already; ids of those that were added
 *   count(slot), points(slot, id), eachIn(slot, box, fn(id, box)), hit(point, near, {slots}) -> {slot, id} | null, valuesOf(slot, id)
 *   fromAnnotations({description, points, offsets}, {id, title}) -> Shapes    dcmnorm-wasm's readAnnotations
 *   matrixOn(model, slide, frame, size) -> [a, b, c, d, e, f] | null    points of the slide's base level to those of the shapes. size: of the image that they were drawn on, by its header
 *   outlineOf(type, points) -> {points, isClosed}   what is drawn of one: of an ellipse, points along it
 *   uncrossed(points)      a polygon without the loops that it makes with itself: the standard has no crossed ones
 *   moved(type, points, handle, to)      a shape with one of its points elsewhere, and still of its type
 *
 * A segment's `shape` is its type (POINT, POLYLINE, POLYGON, ELLIPSE, RECTANGLE), null until it has one. Points are [x, y, x, y, ...]. An ellipse has the
 * ends of its two axes, a rectangle its corners. There can be a million shapes: those of a file stay in its own arrays, with a box for each, and a box for
 * every BLOCK of them. What is drawn here is beside them, and what is removed is only marked: an id is of one shape for good, so a step can be taken back.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(require("./segmentation-model.js"));
  else root.DVSegmentationShapes = factory(root.DVSegmentationModel);
})(typeof self !== "undefined" ? self : this, function (M) {
  "use strict";

  const TYPES = Object.freeze(["POINT", "POLYLINE", "POLYGON", "ELLIPSE", "RECTANGLE"]);
  const CLOSED = new Set(["POLYGON", "ELLIPSE", "RECTANGLE"]);
  const LEAST = { POINT: 1, POLYLINE: 2, POLYGON: 3, ELLIPSE: 4, RECTANGLE: 4 }; // points
  const KINDS = { MANUAL: "manual", SEMIAUTOMATIC: "semiautomatic", AUTOMATIC: "automatic" };
  const BLOCK = 512;
  const ROUND = 48; // points of an ellipse's outline

  // ---- one shape ----

  function axesOf(p) {
    return { x: (p[0] + p[2]) / 2, y: (p[1] + p[3]) / 2, a: [(p[2] - p[0]) / 2, (p[3] - p[1]) / 2], b: [(p[6] - p[4]) / 2, (p[7] - p[5]) / 2] };
  }

  function outlineOf(type, points) {
    if (type !== "ELLIPSE") return { points, isClosed: CLOSED.has(type) };
    const { x, y, a, b } = axesOf(points);
    const out = new Float64Array(2 * ROUND);
    for (let i = 0; i < ROUND; i++) {
      const [c, s] = [Math.cos((2 * Math.PI * i) / ROUND), Math.sin((2 * Math.PI * i) / ROUND)];
      out[2 * i] = x + a[0] * c + b[0] * s;
      out[2 * i + 1] = y + a[1] * c + b[1] * s;
    }
    return { points: out, isClosed: true };
  }

  function boxOf(type, points, into = new Float32Array(4), at = 0) {
    let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
    if (type === "ELLIPSE") {
      const { x, y, a, b } = axesOf(points);
      const [w, h] = [Math.hypot(a[0], b[0]), Math.hypot(a[1], b[1])];
      [x0, y0, x1, y1] = [x - w, y - h, x + w, y + h];
    } else {
      for (let i = 0; i < points.length; i += 2) {
        const [x, y] = [points[i], points[i + 1]];
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
    into[at] = x0;
    into[at + 1] = y0;
    into[at + 2] = x1;
    into[at + 3] = y1;
    return into;
  }

  function isInside(p, x, y) {
    let is = false;
    for (let i = 0, j = p.length - 2; i < p.length; j = i, i += 2) {
      if (p[i + 1] > y !== p[j + 1] > y && x < ((p[j] - p[i]) * (y - p[i + 1])) / (p[j + 1] - p[i + 1]) + p[i]) is = !is;
    }
    return is;
  }

  function awayFrom({ points: p, isClosed }, x, y) {
    let least = p.length === 2 ? Math.hypot(p[0] - x, p[1] - y) : Infinity;
    for (let i = isClosed ? 0 : 2; i < p.length; i += 2) {
      const j = i ? i - 2 : p.length - 2;
      const [dx, dy] = [p[i] - p[j], p[i + 1] - p[j + 1]];
      const n = dx * dx + dy * dy;
      const k = n ? Math.max(0, Math.min(1, ((x - p[j]) * dx + (y - p[j + 1]) * dy) / n)) : 0;
      least = Math.min(least, Math.hypot(x - p[j] - k * dx, y - p[j + 1] - k * dy));
    }
    return least;
  }

  const areaOf = (p) => {
    let sum = 0;
    for (let i = 0, j = p.length - 1; i < p.length; j = i++) sum += p[j][0] * p[i][1] - p[i][0] * p[j][1];
    return Math.abs(sum / 2);
  };

  // Where a line from a to b meets one from c to d, or null. Lines along each other meet at an end of one.
  function meeting(a, b, c, d) {
    const turn = (p, q, r) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
    const within = (p, q, r) => Math.min(p[0], q[0]) <= r[0] && r[0] <= Math.max(p[0], q[0]) && Math.min(p[1], q[1]) <= r[1] && r[1] <= Math.max(p[1], q[1]);
    const [s, t, u, v] = [turn(a, b, c), turn(a, b, d), turn(c, d, a), turn(c, d, b)];
    if (((s > 0 && t < 0) || (s < 0 && t > 0)) && ((u > 0 && v < 0) || (u < 0 && v > 0))) {
      const k = u / (u - v);
      return [Math.fround(a[0] + k * (b[0] - a[0])), Math.fround(a[1] + k * (b[1] - a[1]))];
    }
    if (s === 0 && within(a, b, c)) return c;
    if (t === 0 && within(a, b, d)) return d;
    if (u === 0 && within(c, d, a)) return a;
    if (v === 0 && within(c, d, b)) return b;
    return null;
  }

  function uncrossed(points) {
    let p = [];
    for (let i = 0; i < points.length; i += 2) p.push([Math.fround(points[i]), Math.fround(points[i + 1])]);
    const isSame = (a, b) => a[0] === b[0] && a[1] === b[1];
    // The same point again, and a line that goes back on itself.
    const tidy = () => {
      for (let i = 0; i < p.length && p.length > 2; ) {
        const [a, b, c] = [p[(i + p.length - 1) % p.length], p[i], p[(i + 1) % p.length]];
        const isBack = (b[0] - a[0]) * (c[1] - b[1]) === (b[1] - a[1]) * (c[0] - b[0]) && (b[0] - a[0]) * (c[0] - b[0]) + (b[1] - a[1]) * (c[1] - b[1]) < 0;
        if (isSame(a, b) || isBack) {
          p.splice(i, 1);
          i = Math.max(0, i - 1);
        } else i += 1;
      }
    };
    const crossing = (from) => {
      const n = p.length;
      for (let i = from; i < n; i++) {
        const [a, b] = [p[i], p[(i + 1) % n]];
        const [x0, x1, y0, y1] = [Math.min(a[0], b[0]), Math.max(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[1], b[1])];
        for (let j = i + 2; j < n; j++) {
          if (i === 0 && j === n - 1) continue; // it ends where this one begins
          const [c, d] = [p[j], p[(j + 1) % n]];
          if (Math.min(c[0], d[0]) > x1 || Math.max(c[0], d[0]) < x0 || Math.min(c[1], d[1]) > y1 || Math.max(c[1], d[1]) < y0) continue;
          const at = meeting(a, b, c, d);
          if (at) return { i, j, at };
        }
      }
      return null;
    };
    tidy();
    for (let from = 0, found = crossing(0); found && p.length > 3; found = crossing(from) || (from ? crossing(0) : null)) {
      const { i, j, at } = found;
      const loop = [at, ...p.slice(i + 1, j + 1)];
      const rest = [...p.slice(0, i + 1), at, ...p.slice(j + 1)];
      const isRest = areaOf(rest) >= areaOf(loop);
      p = isRest ? rest : loop;
      const before = p.length;
      tidy();
      from = isRest && before === p.length ? Math.max(0, i - 1) : 0;
    }
    return p.length >= 3 && areaOf(p) > 0 ? p.flat() : [];
  }

  function moved(type, points, handle, [x, y]) {
    const out = Array.from(points);
    const at = (i) => [out[2 * i], out[2 * i + 1]];
    const put = (i, v) => ([out[2 * i], out[2 * i + 1]] = v);
    if (type === "RECTANGLE") {
      const [o, p, q] = [2, 1, 3].map((k) => (handle + k) % 4);
      const from = at(o);
      const along = (i) => {
        const [dx, dy] = [at(i)[0] - from[0], at(i)[1] - from[1]];
        const n = Math.hypot(dx, dy) || 1;
        const k = Math.max(1e-3, ((x - from[0]) * dx + (y - from[1]) * dy) / n);
        return [(dx / n) * k, (dy / n) * k];
      };
      const [a, b] = [along(p), along(q)];
      put(p, [from[0] + a[0], from[1] + a[1]]);
      put(q, [from[0] + b[0], from[1] + b[1]]);
      put(handle, [from[0] + a[0] + b[0], from[1] + a[1] + b[1]]);
    } else if (type === "ELLIPSE") {
      // The other end of the axis stays; the other axis goes with the middle.
      const other = handle ^ 1;
      const from = at(other);
      const [dx, dy] = [at(handle)[0] - from[0], at(handle)[1] - from[1]];
      const n = Math.hypot(dx, dy) || 1;
      const k = Math.max(1e-3, ((x - from[0]) * dx + (y - from[1]) * dy) / n);
      const shift = [((dx / n) * k - dx) / 2, ((dy / n) * k - dy) / 2];
      put(handle, [from[0] + (dx / n) * k, from[1] + (dy / n) * k]);
      for (const i of handle < 2 ? [2, 3] : [0, 1]) put(i, [at(i)[0] + shift[0], at(i)[1] + shift[1]]);
    } else put(handle, [x, y]);
    return out;
  }

  // ---- all of them ----

  class Group {
    constructor(type) {
      Object.assign(this, { type, given: new Float32Array(0), offsets: new Uint32Array(1), n: 0, boxes: new Float32Array(0), blocks: new Float32Array(0), extra: [], gone: new Set(), measurements: [] });
    }

    take({ points, offsets, measurements = [] }) {
      const n = offsets.length - 1;
      const boxes = new Float32Array(4 * n);
      const blocks = new Float32Array(4 * Math.ceil(n / BLOCK));
      for (let i = 0; i < n; i++) boxOf(this.type, points.subarray(2 * offsets[i], 2 * offsets[i + 1]), boxes, 4 * i);
      for (let b = 0; b * BLOCK < n; b++) {
        const of = boxes.subarray(4 * b * BLOCK, 4 * Math.min(n, (b + 1) * BLOCK));
        const [a, c] = [boxOf("", of.filter((_, i) => i % 4 < 2)), boxOf("", of.filter((_, i) => i % 4 > 1))];
        blocks.set([a[0], a[1], c[2], c[3]], 4 * b);
      }
      Object.assign(this, { given: points, offsets, n, boxes, blocks, measurements });
    }

    get count() {
      return this.n + this.extra.length - this.gone.size;
    }

    get bytes() {
      return this.given.byteLength + this.offsets.byteLength + this.boxes.byteLength + this.measurements.reduce((n, m) => n + m.values.byteLength, 0);
    }

    points(id) {
      return id < this.n ? this.given.subarray(2 * this.offsets[id], 2 * this.offsets[id + 1]) : this.extra[id - this.n].points;
    }

    box(id) {
      return id < this.n ? this.boxes.subarray(4 * id, 4 * id + 4) : this.extra[id - this.n].box;
    }

    eachIn([x0, y0, x1, y1], fn) {
      const { boxes, blocks, gone, n } = this;
      const isIn = (of, at) => of[at] <= x1 && of[at + 2] >= x0 && of[at + 1] <= y1 && of[at + 3] >= y0;
      for (let b = 0; b * BLOCK < n; b++) {
        if (!isIn(blocks, 4 * b)) continue;
        for (let i = b * BLOCK; i < Math.min(n, (b + 1) * BLOCK); i++) if (isIn(boxes, 4 * i) && !(gone.size && gone.has(i))) fn(i, boxes, 4 * i);
      }
      this.extra.forEach(({ box }, i) => isIn(box, 0) && !gone.has(n + i) && fn(n + i, box, 0));
    }

    *ids() {
      for (let i = 0; i < this.n + this.extra.length; i++) if (!this.gone.has(i)) yield i;
    }
  }

  const codeOf = (c) => (c && c.codeValue ? { value: c.codeValue, scheme: c.codingSchemeDesignator || "", meaning: c.codeMeaning || "" } : null);

  class Shapes extends M.Segmentation {
    constructor({ space = "pixels", ...given }) {
      super({ ...given, encoding: "ann" });
      Object.assign(this, { isShapes: true, space, frame: null, groups: new Map() });
    }

    _groupOf(segment, type = null) {
      if (!this.groups.has(segment.slot) && type) {
        segment.shape = type;
        this.groups.set(segment.slot, new Group(type));
      }
      return this.groups.get(segment.slot) || null;
    }

    addSegment(props, options) {
      const segment = super.addSegment(props, options);
      if (!segment.shape) segment.shape = null;
      return segment;
    }

    addShapes(segment, { type, ...given }) {
      const group = this._groupOf(segment, type);
      group.take(given);
      this.bytes += group.bytes;
      this.touch();
    }

    get hasShapes() {
      return this.segments.some((s) => this.count(s.slot) > 0);
    }

    count(slot) {
      const group = this.groups.get(slot);
      return group ? group.count : 0;
    }

    points(slot, id) {
      return this.groups.get(slot).points(id);
    }

    eachIn(slot, box, fn) {
      const group = this.groups.get(slot);
      if (group) group.eachIn(box, fn);
    }

    /** The box around all of a segment, or of every one: [x0, y0, x1, y1] or null. */
    extent(slot = null) {
      let out = null;
      for (const s of this.segments) {
        if (slot !== null && s.slot !== slot) continue;
        this.eachIn(s.slot, [-Infinity, -Infinity, Infinity, Infinity], (_, b, at) => {
          if (!out) out = [b[at], b[at + 1], b[at + 2], b[at + 3]];
          else out = [Math.min(out[0], b[at]), Math.min(out[1], b[at + 1]), Math.max(out[2], b[at + 2]), Math.max(out[3], b[at + 3])];
        });
      }
      return out;
    }

    /** What there is of a segment, in the words of a mask's: `pixels` says whether there is any. */
    measure(slot) {
      const shapes = this.count(slot);
      return { pixels: shapes, shapes, planes: shapes ? 1 : 0, middle: shapes ? 0 : null, volumeMl: null, areaMm2: null };
    }

    /** The shape at a point: one whose line is within `near`, the nearest; else the smallest that the point is in. */
    hit([x, y], near, { slots = null } = {}) {
      let [onLine, inside] = [null, null];
      for (const s of this.segments) {
        if (!s.visible || (slots && !slots.includes(s.slot))) continue;
        const { type } = this.groups.get(s.slot) || {};
        this.eachIn(s.slot, [x - near, y - near, x + near, y + near], (id, box, at) => {
          const outline = outlineOf(type, this.points(s.slot, id));
          const away = awayFrom(outline, x, y);
          if (away <= near && (!onLine || away <= onLine.away)) onLine = { slot: s.slot, id, away };
          if (!outline.isClosed || onLine || !isInside(outline.points, x, y)) return;
          const size = (box[at + 2] - box[at]) * (box[at + 3] - box[at + 1]);
          if (!inside || size <= inside.size) inside = { slot: s.slot, id, size };
        });
      }
      const found = onLine || inside;
      return found && { slot: found.slot, id: found.id };
    }

    /** What the file measured of a shape: [{type, unit, value}]. One that was drawn or changed here has none. */
    valuesOf(slot, id) {
      const group = this.groups.get(slot);
      if (!group || id >= group.n) return [];
      return group.measurements.filter((m) => Number.isFinite(m.values[id])).map((m) => ({ type: m.type, unit: m.unit, value: m.values[id] }));
    }

    /** The same of all: [{type, unit, n, least, most, mean}]. */
    measuredOf(slot) {
      const group = this.groups.get(slot);
      return ((group && group.measurements) || []).map(({ type, unit, values }) => {
        let [n, least, most, sum] = [0, Infinity, -Infinity, 0];
        for (let i = 0; i < values.length; i++) {
          const v = values[i];
          if (!Number.isFinite(v) || group.gone.has(i)) continue;
          n += 1;
          least = Math.min(least, v);
          most = Math.max(most, v);
          sum += v;
        }
        return { type, unit, n, least, most, mean: sum / n };
      }).filter((m) => m.n);
    }

    change(slot, { type = null, add = [], remove = [] }) {
      const segment = this.bySlot(slot);
      const isNew = !this.groups.has(slot);
      const group = this._groupOf(segment, type);
      const ids = add.map((points) => {
        const kept = Float32Array.from(points);
        return group.n + group.extra.push({ points: kept, box: boxOf(group.type, kept) }) - 1;
      });
      const step = (now, before) => () => {
        for (const id of now) group.gone.delete(id);
        for (const id of before) group.gone.add(id);
        // One whose first shape is taken back can be of any type again.
        if (isNew && !group.count) {
          this.groups.delete(slot);
          segment.shape = null;
        } else {
          this.groups.set(slot, group);
          segment.shape = group.type;
        }
        this.touch();
      };
      const redo = step(ids, remove);
      redo();
      return { ids, redo, undo: step(remove, ids) };
    }

    /** The shapes of a segment that are there, one after the other: {type, points, offsets, measurements}. */
    flat(slot) {
      const group = this.groups.get(slot);
      if (!group) return null;
      if (!group.gone.size && !group.extra.length) return { type: group.type, points: group.given, offsets: group.offsets, measurements: group.measurements };
      const ids = [...group.ids()];
      const offsets = new Uint32Array(ids.length + 1);
      ids.forEach((id, i) => (offsets[i + 1] = offsets[i] + group.points(id).length / 2));
      const isDouble = group.given instanceof Float64Array;
      const points = new (isDouble ? Float64Array : Float32Array)(2 * offsets[ids.length]);
      ids.forEach((id, i) => points.set(group.points(id), 2 * offsets[i]));
      const measurements = group.measurements.map((m) => ({ ...m, values: Float64Array.from(ids, (id) => (id < group.n ? m.values[id] : NaN)) })).filter((m) => m.values.some(Number.isFinite));
      return { type: group.type, points, offsets, measurements };
    }

    /**
     * The groups and shapes of another, its points through `place` (an affine). What can't be written is mended or left out. -> how many were left out
     */
    copyShapes(other, place) {
      const isAsItIs = place.every((v, i) => v === [1, 0, 0, 1, 0, 0][i]);
      let left = 0;
      this._lastSlot = other._lastSlot;
      this.segments = other.segments.map((s) => ({ ...s, visible: true, locked: false }));
      this.layers = [];
      for (const segment of this.segments) {
        const flat = other.flat(segment.slot);
        if (!flat) continue;
        const { type } = flat;
        const parts = [];
        const kept = [];
        for (let i = 0; i + 1 < flat.offsets.length; i++) {
          let p = flat.points.subarray(2 * flat.offsets[i], 2 * flat.offsets[i + 1]);
          if (!isAsItIs) {
            const q = new Float64Array(p.length);
            for (let k = 0; k < p.length; k += 2) [q[k], q[k + 1]] = M.apply(place, [p[k], p[k + 1]]);
            p = q;
          }
          if (type === "POLYGON") p = uncrossed(p);
          if (p.length < 2 * LEAST[type]) {
            left += 1;
            continue;
          }
          parts.push(p);
          kept.push(i);
        }
        const offsets = new Uint32Array(parts.length + 1);
        parts.forEach((p, i) => (offsets[i + 1] = offsets[i] + p.length / 2));
        const points = new Float32Array(2 * offsets[parts.length]);
        parts.forEach((p, i) => points.set(p, 2 * offsets[i]));
        this.addShapes(segment, { type, points, offsets, measurements: flat.measurements.map((m) => ({ ...m, values: Float64Array.from(kept, (i) => m.values[i]) })) });
      }
      this.touch();
      return left;
    }
  }

  // ---- from a file ----

  function fromAnnotations({ description: d, points, offsets }, { id, title }) {
    const [source] = d.references;
    const model = new Shapes({
      id, title, readOnly: true, space: d.dimensions === 3 ? "mm" : "pixels", wide: d.groups.length > 255,
      grid: {
        kind: "slide", isOfImages: true, frameOfReference: d.frameOfReferenceUid || null, stepMm: null, matrix: null,
        planes: [{ rows: 0, columns: 0, geometry: null, spacing: null, sources: source ? [{ sop: source.sopInstanceUid, frame: 0 }] : [] }],
      },
      origin: { sop: d.sopInstanceUid, series: d.seriesInstanceUid, creator: d.contentCreator || "", date: d.contentDate || "", time: d.contentTime || "", manufacturer: d.manufacturer || "" },
    });
    model.frame = d.pixelOrigin === "FRAME" ? d.frame : null;
    const size = d.dimensions;
    for (const g of d.groups) {
      if (!TYPES.includes(g.graphicType)) continue;
      const rgb = M.hexToRgb(g.color);
      const segment = model.addSegment({
        number: g.number, uid: g.uid || `${d.sopInstanceUid}#${g.number}`, name: g.label || "", description: g.description || "", ...(rgb ? { color: rgb } : {}),
        category: codeOf(g.category), type: codeOf(g.type), anatomicRegion: codeOf(g.anatomicRegion), laterality: g.laterality || null,
        source: { kind: KINDS[g.algorithmType] || "manual", ...(g.algorithmName ? { name: g.algorithmName } : {}), ...(g.algorithmVersion ? { version: g.algorithmVersion } : {}) },
      });
      if (model.segments.some((o) => o !== segment && o.uid === segment.uid)) segment.uid = `${segment.uid}#${g.number}`;
      const [from, to] = [offsets[g.firstShape], offsets[g.firstShape + g.shapes]];
      const own = new Uint32Array(g.shapes + 1).map((_, i) => offsets[g.firstShape + i] - from);
      let flat = points.slice(size * from, size * to);
      if (size === 3) {
        flat = new points.constructor(2 * (to - from));
        for (let i = 0; i < to - from; i++) {
          flat[2 * i] = points[3 * (from + i)];
          flat[2 * i + 1] = points[3 * (from + i) + 1];
        }
      }
      const measurements = (g.measurements || []).map(({ type, unit, values, shapes }) => {
        const all = new Float64Array(g.shapes).fill(NaN);
        values.forEach((v, i) => {
          const at = shapes ? shapes[i] : i;
          if (v !== null && at < g.shapes) all[at] = v;
        });
        return { type: codeOf(type), unit: codeOf(unit), values: all };
      });
      model.addShapes(segment, { type: g.graphicType, points: flat, offsets: own, measurements });
    }
    return model;
  }

  /** `frame`: {x, y} of the tile that the points are counted from, where they are of one tile. */
  function matrixOn(model, slide, frame = null, size = null) {
    const { base } = slide;
    if (model.space === "mm") {
      const g = slide.geometry;
      if (!g) return null;
      const at = (x, y) => [0, 1].map((k) => g.position[k] + (x - 0.5) * g.spacing[1] * g.row[k] + (y - 0.5) * g.spacing[0] * g.column[k]);
      const [o, u, v] = [at(0, 0), at(1, 0), at(0, 1)];
      return [u[0] - o[0], u[1] - o[1], v[0] - o[0], v[1] - o[1], o[0], o[1]];
    }
    if (model.frame !== null && !frame) return null;
    const { sop } = model.grid.planes[0].sources[0] || {};
    // Of an image of the slide that is no level here, only its size tells which one it is as large as.
    const level = slide.levels.find((l) => l.sop === sop) || (size && slide.levels.find((l) => l.columns === size.columns && l.rows === size.rows));
    if (!level) return null;
    return [level.columns / base.columns, 0, 0, level.rows / base.rows, frame ? -frame.x : 0, frame ? -frame.y : 0];
  }

  // ---- as bytes ----

  /** What segmentation-pack.js keeps of one: {head, parts}, the parts being the bytes of its arrays. */
  function toParts(model) {
    const parts = [];
    const put = (array) => parts.push(new Uint8Array(array.buffer, array.byteOffset, array.byteLength)) && array.byteLength;
    const groups = model.segments.flatMap(({ slot }) => {
      const flat = model.flat(slot);
      if (!flat) return [];
      const { type, points, offsets, measurements } = flat;
      return [{ slot, type, wide: points instanceof Float64Array, points: put(points), offsets: put(offsets), measurements: measurements.map((m) => ({ type: m.type, unit: m.unit, values: put(m.values) })) }];
    });
    return { head: { space: model.space, groups }, parts };
  }

  /** take(length): the next bytes. */
  function fromParts(head, model, take) {
    const array = (Type, length) => new Type(take(length).slice().buffer);
    for (const g of head.groups) {
      const segment = model.bySlot(g.slot);
      if (!segment || !TYPES.includes(g.type)) throw new Error("shapes of no segment");
      const points = array(g.wide ? Float64Array : Float32Array, g.points);
      const offsets = array(Uint32Array, g.offsets);
      if (2 * offsets[offsets.length - 1] !== points.length) throw new Error("the shapes have other points than they say");
      model.addShapes(segment, { type: g.type, points, offsets, measurements: g.measurements.map((m) => ({ type: m.type, unit: m.unit, values: array(Float64Array, m.values) })) });
    }
  }

  return { TYPES, CLOSED, LEAST, Shapes, fromAnnotations, matrixOn, outlineOf, boxOf, uncrossed, moved, toParts, fromParts };
});

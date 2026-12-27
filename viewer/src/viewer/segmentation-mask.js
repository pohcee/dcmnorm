/**
 * The masks that code hands over and gets back (docs/viewer-host-contract.md "Segmentations"), and shapes as masks. Pure: no DOM.
 *
 *   decodePlane(plane, {rows, columns, target, anyAspect})  -> Promise<crop | null>: the plane's data on the source image's own grid
 *   decodeNow(plane, size, {rows, columns})                 the same at once, of all but "png"
 *   encodePlane(bytes, rows, columns, encoding, order)      "bytes", "bits" or "rle" of a mask, for mask()
 *   checkSize(size, sourceSize, image, anyAspect)           throws unless a mask of that size can be the image's
 *   fillPolygons(polygons, rows, columns)  -> crop | null   by the even-odd rule; a pixel is inside when its centre is. A centre right
 *                                                            on an edge counts for the shape to its right or below
 *   strokeCrop(from, to, brush, plane)     -> crop | null   the pixels under a round brush that is drawn along a line
 *   cropOf(data, rows, columns)            -> crop | null   where a mask isn't 0
 *   segError(code, message)
 * crop {x, y, w, h, data}: rows of bytes, 0 outside. Points count from the outer corner of the first pixel, x to the right, y down.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  root.DVSegmentationMask = api; // the labeling mode (src/labeling/) imports it for this
})(typeof globalThis !== "undefined" ? globalThis : self, function () {
  "use strict";

  const ENCODINGS = Object.freeze(["rle", "png", "polygons", "bytes", "bits", "fraction"]);

  const segError = (code, message) => Object.assign(new Error(message), { code });
  const badEncoding = (message) => segError("DV_SEG_ENCODING", message);
  const badGrid = (message) => segError("DV_SEG_GRID", message);
  const isCount = (v) => Number.isInteger(v) && v > 0;

  function cropOf(data, rows, columns) {
    let [x0, y0, x1, y1] = [columns, rows, -1, -1];
    for (let y = 0; y < rows; y++) {
      const from = y * columns;
      let a = 0;
      while (a < columns && !data[from + a]) a += 1;
      if (a === columns) continue;
      let b = columns - 1;
      while (!data[from + b]) b -= 1;
      if (a < x0) x0 = a;
      if (b > x1) x1 = b;
      if (y < y0) y0 = y;
      y1 = y;
    }
    if (y1 < 0) return null;
    const w = x1 - x0 + 1;
    const h = y1 - y0 + 1;
    const out = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) out.set(data.subarray((y0 + y) * columns + x0, (y0 + y) * columns + x1 + 1), y * w);
    return { x: x0, y: y0, w, h, data: out };
  }

  // ---- shapes ----

  function fillPolygons(polygons, rows, columns) {
    const edges = [];
    let [left, top, right, bottom] = [Infinity, Infinity, -Infinity, -Infinity];
    for (const points of polygons) {
      for (let i = 0; i < points.length; i++) {
        const [ax, ay] = points[i];
        const [bx, by] = points[(i + 1) % points.length];
        left = Math.min(left, ax);
        right = Math.max(right, ax);
        top = Math.min(top, ay);
        bottom = Math.max(bottom, ay);
        if (ay !== by) edges.push(ay < by ? [ax, ay, bx, by] : [bx, by, ax, ay]);
      }
    }
    const x0 = Math.max(0, Math.floor(left));
    const y0 = Math.max(0, Math.floor(top));
    const w = Math.min(columns, Math.ceil(right)) - x0;
    const h = Math.min(rows, Math.ceil(bottom)) - y0;
    if (!(w > 0) || !(h > 0)) return null;
    const data = new Uint8Array(w * h);
    // By the row they begin in, so that a row looks only at the edges that can cross it.
    edges.sort((a, b) => a[1] - b[1]);
    let active = [];
    let next = 0;
    let any = false;
    for (let y = 0; y < h; y++) {
      const at = y0 + y + 0.5;
      while (next < edges.length && edges[next][1] <= at) active.push(edges[next++]);
      active = active.filter((e) => e[3] > at);
      const cuts = active.map(([ax, ay, bx, by]) => ax + ((at - ay) * (bx - ax)) / (by - ay)).sort((a, b) => a - b);
      for (let i = 0; i + 1 < cuts.length; i += 2) {
        // The first pixel whose centre isn't left of the cut, up to the last whose centre is.
        const from = Math.max(0, Math.ceil(cuts[i] - 0.5) - x0);
        const to = Math.min(w, Math.ceil(cuts[i + 1] - 0.5) - x0);
        if (to > from) {
          data.fill(1, y * w + from, y * w + to);
          any = true;
        }
      }
    }
    return any ? { x: x0, y: y0, w, h, data } : null;
  }

  /**
   * from, to: [x, y] in points of the image that is on the screen. brush: {radius, ratio}: the radius in columns of that image, and how many
   * columns a row is high (1 for square pixels). plane: {rows, columns, matrix, inverse}: the plane that is painted, the affine from the
   * image's points to its own and back. The pixels under `from` and `to` are always there, however small the brush.
   * soft: {radius, lift}: 255 in the inner half and less towards the edge, by the whole brush's radius and how far (in columns) the plane is from its middle.
   */
  function strokeCrop(from, to, { radius, ratio = 1, soft = null }, { rows, columns, matrix, inverse }) {
    const [a, b, c, d, e, f] = matrix;
    const toPlane = ([x, y]) => [a * x + c * y + e, b * x + d * y + f];
    const ry = radius / ratio;
    // How far the ellipse of the brush reaches on the plane.
    const reachX = Math.hypot(a * radius, c * ry);
    const reachY = Math.hypot(b * radius, d * ry);
    const p = toPlane(from);
    const q = toPlane(to);
    const x0 = Math.max(0, Math.floor(Math.min(p[0], q[0]) - reachX));
    const y0 = Math.max(0, Math.floor(Math.min(p[1], q[1]) - reachY));
    const w = Math.min(columns, Math.ceil(Math.max(p[0], q[0]) + reachX) + 1) - x0;
    const h = Math.min(rows, Math.ceil(Math.max(p[1], q[1]) + reachY) + 1) - y0;
    if (!(w > 0) || !(h > 0)) return null;
    const data = new Uint8Array(w * h);
    let any = false;
    const dx = to[0] - from[0];
    const dy = (to[1] - from[1]) * ratio;
    const length2 = dx * dx + dy * dy;
    const r2 = radius * radius + 1e-9;
    const [ia, ib, ic, id, ie, iF] = inverse;
    for (let y = 0; y < h; y++) {
      const py = y0 + y + 0.5;
      for (let x = 0; x < w; x++) {
        const px = x0 + x + 0.5;
        const u = ia * px + ic * py + ie - from[0];
        const v = (ib * px + id * py + iF - from[1]) * ratio;
        const t = length2 ? Math.max(0, Math.min(1, (u * dx + v * dy) / length2)) : 0;
        const mx = u - t * dx;
        const my = v - t * dy;
        const away2 = mx * mx + my * my;
        if (away2 > r2) continue;
        data[y * w + x] = soft ? Math.max(1, Math.round(255 * Math.min(1, 2 * (1 - Math.sqrt(away2 + soft.lift * soft.lift) / soft.radius)))) : 1;
        any = true;
      }
    }
    for (const [x, y] of [p, q]) {
      const cx = Math.floor(x) - x0;
      const cy = Math.floor(y) - y0;
      if (cx < 0 || cy < 0 || cx >= w || cy >= h || x < 0 || y < 0) continue;
      data[cy * w + cx] = soft ? Math.max(data[cy * w + cx], Math.round(255 * Math.max(0, Math.min(1, 2 * (1 - soft.lift / soft.radius))))) : 1;
      any = true;
    }
    return any ? { x: x0, y: y0, w, h, data } : null;
  }

  // ---- sizes ----

  const isSize = (v) => Array.isArray(v) && v.length === 2 && v.every(isCount);

  function checkSize(size, sourceSize, { rows, columns }, anyAspect = false) {
    if (!isSize(size)) throw badGrid("size must be [rows, columns]");
    if (sourceSize !== undefined && sourceSize !== null && !isSize(sourceSize)) throw badGrid("sourceSize must be [rows, columns]");
    const said = sourceSize || size;
    if (said[0] !== rows || said[1] !== columns) {
      throw badGrid(`${sourceSize ? "sourceSize" : "size"} is ${said[0]} x ${said[1]} (rows x columns), the image is ${rows} x ${columns}${sourceSize ? "" : "; a smaller mask needs sourceSize"}`);
    }
    if (anyAspect) return;
    // The side that was rounded to whole pixels may be off by one.
    const byRows = (columns * size[0]) / rows;
    const byColumns = (rows * size[1]) / columns;
    if (Math.abs(byRows - size[1]) > 1 && Math.abs(byColumns - size[0]) > 1) {
      throw badGrid(`a mask of ${size[0]} x ${size[1]} has other proportions than the image of ${rows} x ${columns}: was the picture cropped or padded? (anyAspect: true takes it all the same)`);
    }
  }

  /** The bytes of a mask of size [rows, columns] on a grid of other size: the pixel whose centre is nearest, in whole numbers. */
  function scale(data, [fromRows, fromColumns], rows, columns) {
    if (fromRows === rows && fromColumns === columns) return data;
    const out = new Uint8Array(rows * columns);
    const xs = Uint32Array.from({ length: columns }, (_, x) => Math.floor(((2 * x + 1) * fromColumns) / (2 * columns)));
    for (let y = 0; y < rows; y++) {
      const from = Math.floor(((2 * y + 1) * fromRows) / (2 * rows)) * fromColumns;
      for (let x = 0; x < columns; x++) out[y * columns + x] = data[from + xs[x]];
    }
    return out;
  }

  // ---- encodings ----

  const bytesOf = (data) => {
    if (data instanceof ArrayBuffer) return new Uint8Array(data);
    if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    throw badEncoding("data must be a Uint8Array");
  };

  function fromRuns({ counts, order }, rows, columns) {
    if (order !== "rows" && order !== "columns") throw badEncoding('rle: order must be "rows" or "columns": how the pixels are counted');
    if (!Array.isArray(counts) && !ArrayBuffer.isView(counts)) throw badEncoding("rle: counts must be a list of numbers");
    const total = rows * columns;
    const out = new Uint8Array(total);
    let at = 0;
    for (let i = 0; i < counts.length; i++) {
      const n = counts[i];
      if (!Number.isInteger(n) || n < 0 || (n === 0 && i > 0)) throw badEncoding(`rle: counts[${i}] is ${n}; a run has at least one pixel, only the first may be 0`);
      if (at + n > total) throw badEncoding(`rle: the runs are longer than ${rows} x ${columns}`);
      if (i % 2) {
        if (order === "rows") out.fill(1, at, at + n);
        else for (let k = at; k < at + n; k++) out[(k % rows) * columns + Math.floor(k / rows)] = 1;
      }
      at += n;
    }
    if (at !== total) throw badEncoding(`rle: the runs add up to ${at}, the mask has ${total} pixels`);
    return out;
  }

  function toRuns(bytes, rows, columns, order = "rows") {
    const counts = [];
    let inside = 0;
    let n = 0;
    const total = rows * columns;
    for (let k = 0; k < total; k++) {
      const value = bytes[order === "rows" ? k : (k % rows) * columns + Math.floor(k / rows)] ? 1 : 0;
      if (value !== inside) {
        counts.push(n);
        n = 0;
        inside = value;
      }
      n += 1;
    }
    counts.push(n);
    return counts;
  }

  // ---- PNG: 8 bit grey, by a decoder of our own, since a canvas may change values by the file's colour profile ----

  async function inflate(parts, limit) {
    const reader = new Blob(parts).stream().pipeThrough(new DecompressionStream("deflate")).getReader();
    const chunks = [];
    let n = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      n += value.length;
      if (n > limit) {
        reader.cancel().catch(() => {});
        throw new Error("more data than its size needs");
      }
      chunks.push(value);
    }
    const out = new Uint8Array(n);
    let at = 0;
    for (const chunk of chunks) {
      out.set(chunk, at);
      at += chunk.length;
    }
    return out;
  }

  // Rows of `width` bytes, each after its filter's byte, from `at` on. -> where they end
  function unfilter(data, at, width, height, put) {
    let above = new Uint8Array(width);
    let row = new Uint8Array(width);
    for (let y = 0; y < height; y++) {
      const filter = data[at++];
      if (filter > 4) throw new Error("an unknown filter");
      for (let x = 0; x < width; x++) {
        const a = x ? row[x - 1] : 0;
        const b = above[x];
        const c = x ? above[x - 1] : 0;
        let add = 0;
        if (filter === 1) add = a;
        else if (filter === 2) add = b;
        else if (filter === 3) add = (a + b) >> 1;
        else if (filter === 4) {
          const p = a + b - c;
          const [pa, pb, pc] = [Math.abs(p - a), Math.abs(p - b), Math.abs(p - c)];
          add = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        }
        row[x] = data[at++] + add;
        put(x, y, row[x]);
      }
      [above, row] = [row, above];
    }
    return at;
  }

  const ADAM7 = [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]];

  async function fromPng(given, rows, columns) {
    const bytes = typeof Blob !== "undefined" && given instanceof Blob ? new Uint8Array(await given.arrayBuffer()) : bytesOf(given);
    const bad = (reason) => badEncoding(`png: ${reason}`);
    if ([137, 80, 78, 71, 13, 10, 26, 10].some((v, i) => bytes[i] !== v)) throw bad("the data is no PNG");
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let header = null;
    const parts = [];
    let hasEnd = false;
    for (let at = 8; at + 12 <= bytes.length && !hasEnd; ) {
      const length = view.getUint32(at);
      const type = String.fromCharCode(...bytes.subarray(at + 4, at + 8));
      if (at + 12 + length > bytes.length) throw bad("it is cut off");
      if (type === "IHDR") header = { width: view.getUint32(at + 8), height: view.getUint32(at + 12), depth: bytes[at + 16], colour: bytes[at + 17], interlace: bytes[at + 20] };
      if (type === "IDAT") parts.push(bytes.subarray(at + 8, at + 8 + length));
      hasEnd = type === "IEND";
      at += 12 + length;
    }
    if (!header || !hasEnd) throw bad("it is cut off");
    if (header.depth !== 8 || header.colour !== 0) throw bad("only 8 bit grey without transparency is taken");
    if (header.width !== columns || header.height !== rows) throw bad(`it is ${header.height} x ${header.width}, size says ${rows} x ${columns}`);
    const passes = header.interlace ? ADAM7.map(([x, y, dx, dy]) => ({ x, y, dx, dy, w: Math.ceil((columns - x) / dx), h: Math.ceil((rows - y) / dy) })).filter((p) => p.w > 0 && p.h > 0) : [{ x: 0, y: 0, dx: 1, dy: 1, w: columns, h: rows }];
    const needed = passes.reduce((n, p) => n + (p.w + 1) * p.h, 0);
    let data;
    try {
      data = await inflate(parts, needed);
    } catch (error) {
      throw bad(`it can't be unpacked (${error.message})`);
    }
    if (data.length < needed) throw bad("it is cut off");
    const out = new Uint8Array(rows * columns);
    let at = 0;
    try {
      for (const p of passes) {
        at = unfilter(data, at, p.w, p.h, (x, y, value) => {
          out[(p.y + y * p.dy) * columns + p.x + x * p.dx] = value ? 1 : 0;
        });
      }
    } catch (error) {
      throw bad(`it can't be unpacked (${error.message})`);
    }
    return out;
  }

  function readPolygons(polygons) {
    const isPoint = (p) => (Array.isArray(p) || ArrayBuffer.isView(p)) && p.length === 2 && Number.isFinite(p[0]) && Number.isFinite(p[1]);
    if (!Array.isArray(polygons)) throw badEncoding("polygons: must be a list of outlines");
    polygons.forEach((points, i) => {
      if (!Array.isArray(points) || points.length < 3) throw badEncoding(`polygons[${i}]: an outline has 3 points or more`);
      if (!points.every(isPoint)) throw badEncoding(`polygons[${i}]: a point is [x, y]`);
    });
    return polygons;
  }

  /**
   * What a plane of a mask has inside, on the image's grid ({rows, columns}); null: nothing. With `fraction` the values stay 0 to 255, else
   * they are 0 and 1. The data is copied: what the caller does with it afterwards changes nothing.
   */
  async function decodePlane(plane, size, image) {
    if (plane.encoding !== "png") return decodeNow(plane, size, image);
    return onImage(await fromPng(plane.data, ...size), size, image);
  }

  const onImage = (bytes, size, { rows, columns }) => cropOf(scale(bytes, size, rows, columns), rows, columns);

  function decodeNow(plane, size, image) {
    const [r, c] = size;
    const { rows, columns } = image;
    const { encoding } = plane;
    if (encoding === "polygons") {
      const scaled = readPolygons(plane.polygons).map((points) => points.map(([x, y]) => [(x * columns) / c, (y * rows) / r]));
      return fillPolygons(scaled, rows, columns);
    }
    let bytes;
    if (encoding === "rle") bytes = fromRuns(plane, r, c);
    else if (encoding === "bytes" || encoding === "fraction") {
      const given = bytesOf(plane.data);
      if (given.length !== r * c) throw badEncoding(`${encoding}: ${given.length} bytes for ${r} x ${c} pixels`);
      bytes = encoding === "fraction" ? Uint8Array.from(given) : Uint8Array.from(given, (v) => (v ? 1 : 0));
    } else if (encoding === "bits") {
      const given = bytesOf(plane.data);
      if (given.length !== Math.ceil((r * c) / 8)) throw badEncoding(`bits: ${given.length} bytes for ${r} x ${c} pixels, not ${Math.ceil((r * c) / 8)}`);
      bytes = Uint8Array.from({ length: r * c }, (_, i) => (given[i >> 3] >> (i & 7)) & 1);
    } else throw badEncoding(`encoding must be one of ${ENCODINGS.join(", ")}`);
    return onImage(bytes, size, image);
  }

  function encodePlane(bytes, rows, columns, encoding, order) {
    if (encoding === "rle") return { encoding, order: order || "rows", counts: toRuns(bytes, rows, columns, order || "rows") };
    if (encoding === "bits") {
      const data = new Uint8Array(Math.ceil((rows * columns) / 8));
      for (let i = 0; i < rows * columns; i++) if (bytes[i]) data[i >> 3] |= 1 << (i & 7);
      return { encoding, data };
    }
    return { encoding, data: bytes };
  }

  return { ENCODINGS, segError, cropOf, fillPolygons, strokeCrop, checkSize, scale, decodePlane, decodeNow, encodePlane, toRuns, fromRuns, fromPng };
});

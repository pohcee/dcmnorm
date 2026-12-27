/**
 * A segmentation that is being drawn, as bytes for a draft, and back. Pure: segmentation-part.js keeps the bytes.
 *
 *   pack(record)           -> Uint8Array   all of it: grid, segments, tiles
 *   unpack(bytes)          -> {id, studyUid, title, model, copyOf}, or an error
 *   sumOf(bytes)           -> a text that is another for other bytes
 *   deflate(bytes), inflate(bytes) -> Promise<Uint8Array>   as they are where the browser can't compress
 *
 * Bytes: "DVSG", the length of the head (4, little-endian), the head (JSON, UTF-8), then the tiles' runs, or the arrays of its
 * shapes or surfaces. A tile's runs are kept with it until it
 * changes, so that after a stroke only the tiles under it are gone through.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(require("./segmentation-model.js"), require("./segmentation-shapes.js"), require("./segmentation-surfaces.js"));
  else root.DVSegmentationPack = factory(root.DVSegmentationModel, root.DVSegmentationShapes, root.DVSegmentationSurfaces);
})(typeof self !== "undefined" ? self : this, function (M, Shapes, Surfaces) {
  "use strict";

  const MAGIC = [0x44, 0x56, 0x53, 0x47];
  const VERSION = 1;
  const { TILE } = M;

  // Pairs of a value and how often it comes: each a number of 7 bits a byte, the high bit saying that more follow.
  function runsOf(tile) {
    if (tile.runs && tile.runsRev === tile.rev) return tile.runs;
    const out = [];
    const put = (n) => {
      while (n > 127) {
        out.push((n & 127) | 128);
        n >>>= 7;
      }
      out.push(n);
    };
    const { v } = tile;
    for (let from = 0; from < v.length; ) {
      let to = from + 1;
      while (to < v.length && v[to] === v[from]) to += 1;
      put(v[from]);
      put(to - from);
      from = to;
    }
    tile.runs = Uint8Array.from(out);
    tile.runsRev = tile.rev;
    return tile.runs;
  }

  function fillFrom(bytes, v) {
    let at = 0;
    const next = () => {
      let n = 0;
      for (let shift = 0; ; shift += 7) {
        if (at >= bytes.length) throw new Error("the tiles end too early");
        const b = bytes[at++];
        n += (b & 127) * 2 ** shift;
        if (b < 128) return n;
      }
    };
    let to = 0;
    while (to < v.length) {
      const value = next();
      const count = next();
      if (!count || to + count > v.length) throw new Error("a tile is larger than it can be");
      v.fill(value, to, to + count);
      to += count;
    }
    if (at !== bytes.length) throw new Error("a tile has more than it can");
  }

  function pack(record) {
    const { model } = record;
    const parts = [];
    let length = 0;
    const layers = model.layers.map((layer) => ({
      slots: [...layer.slots], fraction: !!layer.fraction, own: !!layer.own,
      // [plane, [[tile, value] or [tile, -1, length of its runs]]]
      planes: [...layer.planes].map(([plane, tiles]) => [plane, [...tiles].map(([index, tile]) => {
        if (typeof tile.v === "number") return [index, tile.v];
        const runs = runsOf(tile);
        parts.push(runs);
        length += runs.length;
        return [index, -1, runs.length];
      })]),
    }));
    const shapes = model.isShapes ? Shapes.toParts(model) : null;
    const surfaces = model.isSurfaces ? Surfaces.toParts(model) : null;
    if (shapes || surfaces) {
      parts.push(...(shapes || surfaces).parts);
      length = parts.reduce((n, p) => n + p.length, 0);
    }
    const head = new TextEncoder().encode(JSON.stringify({
      v: VERSION, id: record.id, studyUid: record.studyUid, title: record.title, copyOf: record.copyOf || null,
      model: {
        grid: model.grid, on: model.on, wide: model.wide, readOnly: model.readOnly, extension: model.extension, encoding: model.encoding, ...(model.fractionalType ? { fractionalType: model.fractionalType } : {}),
        segments: model.segments.map(({ visible, ...s }) => s), lastSlot: model._lastSlot, layers, ...(shapes ? { shapes: shapes.head } : {}), ...(surfaces ? { surfaces: surfaces.head } : {}),
      },
    }));
    const out = new Uint8Array(8 + head.length + length);
    out.set(MAGIC);
    new DataView(out.buffer).setUint32(4, head.length, true);
    out.set(head, 8);
    let at = 8 + head.length;
    for (const runs of parts) {
      out.set(runs, at);
      at += runs.length;
    }
    return out;
  }

  function unpack(bytes) {
    if (bytes.length < 8 || MAGIC.some((b, i) => bytes[i] !== b)) throw new Error("these are no segments");
    const size = new DataView(bytes.buffer, bytes.byteOffset).getUint32(4, true);
    const head = JSON.parse(new TextDecoder().decode(bytes.subarray(8, 8 + size)));
    if (head.v !== VERSION) throw new Error("a newer version of the viewer wrote them");
    const m = head.model;
    const model = new (m.shapes ? Shapes.Shapes : m.surfaces ? Surfaces.Surfaces : M.Segmentation)({ ...(m.shapes ? { space: m.shapes.space } : {}), id: head.id, title: head.title, grid: m.grid, on: m.on, wide: m.wide, readOnly: m.readOnly, extension: m.extension, encoding: m.encoding });
    if (m.fractionalType) model.fractionalType = m.fractionalType;
    model.segments = m.segments.map((s) => ({ ...s, visible: true }));
    model._lastSlot = m.lastSlot;
    let at = 8 + size;
    model.layers = m.layers.map((l) => ({ slots: new Set(l.slots), fraction: l.fraction, ...(l.own ? { own: true } : {}), planes: new Map() }));
    m.layers.forEach((l, n) => {
      const layer = model.layers[n];
      for (const [plane, tiles] of l.planes) {
        if (!m.grid.planes[plane]) throw new Error("a tile is on no plane");
        for (const [index, value, length] of tiles) {
          let v = value;
          if (value < 0) {
            v = m.wide && !l.fraction ? new Uint16Array(TILE * TILE) : new Uint8Array(TILE * TILE);
            fillFrom(bytes.subarray(at, at + length), v);
            at += length;
          }
          model.putTile(layer, plane, index, model.newTile(v));
        }
      }
    });
    if (m.shapes || m.surfaces) {
      (m.shapes ? Shapes : Surfaces).fromParts(m.shapes || m.surfaces, model, (size) => {
        if (at + size > bytes.length) throw new Error("the shapes end too early");
        return bytes.subarray(at, (at += size));
      });
    }
    if (at !== bytes.length) throw new Error("there is more than the segments");
    return { id: head.id, studyUid: head.studyUid, title: head.title, copyOf: head.copyOf, model };
  }

  /** Two hashes (cyrb53 with two seeds) as 26 hex digits: tells versions of a segmentation apart, and damaged bytes from whole ones. */
  function sumOf(bytes) {
    const one = (seed) => {
      let h1 = 0xdeadbeef ^ seed;
      let h2 = 0x41c6ce57 ^ seed;
      for (let i = 0; i < bytes.length; i++) {
        h1 = Math.imul(h1 ^ bytes[i], 2654435761);
        h2 = Math.imul(h2 ^ bytes[i], 1597334677);
      }
      h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
      h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
      return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(14, "0");
    };
    return `${one(0)}${one(bytes.length || 1)}`;
  }

  async function through(bytes, Stream, ...how) {
    return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new Stream(...how))).arrayBuffer());
  }
  // The first byte says which: 1 compressed, 0 as it is.
  async function deflate(bytes) {
    const canCompress = typeof CompressionStream === "function";
    const body = canCompress ? await through(bytes, CompressionStream, "deflate") : bytes;
    const out = new Uint8Array(1 + body.length);
    out[0] = canCompress ? 1 : 0;
    out.set(body, 1);
    return out;
  }
  async function inflate(bytes) {
    const body = bytes.subarray(1);
    return bytes[0] === 1 ? through(body, DecompressionStream, "deflate") : body.slice();
  }

  return { pack, unpack, sumOf, deflate, inflate };
});

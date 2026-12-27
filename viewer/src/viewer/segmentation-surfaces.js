/**
 * Surfaces (DICOM Surface Segmentation) as a segmentation: a segment has meshes in the patient in place of pixels. Pure.
 *
 *   new Surfaces({id, title, grid, ...})   a Segmentation (segmentation-model.js) without tiles. Its grid has the images that it names, and nothing lies on them:
 *                                          {kind: "surface", frameOfReference, planes: [{sources: [{sop, frame}]}]}
 *   addMesh(slot, mesh), meshesOf(slot), hasMeshes
 *     mesh {points: Float32Array of x, y, z in mm, triangles: Uint32Array of three points each, anticlockwise from outside; none: a cloud of points,
 *           volumeMl | null, processing, algorithmName, ..., box: [x0, y0, z0, x1, y1, z1]}
 *   gridOf(frameOfReference, sops)
 *   fromSurfaces({description, points, triangles}, {id, title}) -> Surfaces     dcmnorm-wasm's readSurfaceSegmentation
 *   sectionOf(mesh, {origin, u, v}) -> Float32Array [x0, y0, x1, y1, ...]     the lines in which a plane cuts a mesh: a point is origin + x * u + y * v
 *   sectionOnImage(mesh, geometry) -> the same in the pixels of an image, counted from its corner
 *   affineOfStack(stack), placeOnStack(stack, at, positions)      from a mask's slices, which needn't be even, to the patient (makeSurfaces, segmentation-edit.js)
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(require("./segmentation-model.js"));
  else root.DVSegmentationSurfaces = factory(root.DVSegmentationModel);
})(typeof self !== "undefined" ? self : this, function (M) {
  "use strict";

  const KINDS = { MANUAL: "manual", SEMIAUTOMATIC: "semiautomatic", AUTOMATIC: "automatic" };
  const MAX_SECTIONS = 64; // of a mesh, kept

  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const codeOf = (c) => (c && c.codeValue ? { value: c.codeValue, scheme: c.codingSchemeDesignator || "", meaning: c.codeMeaning || "" } : null);

  function boxOf(points) {
    const box = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
    for (let i = 0; i < points.length; i++) {
      const k = i % 3;
      if (points[i] < box[k]) box[k] = points[i];
      if (points[i] > box[k + 3]) box[k + 3] = points[i];
    }
    return box;
  }

  /** The volume that a closed mesh is around, in mL. */
  function volumeOf({ points: p, triangles }) {
    if (!triangles.length) return 0;
    const [ox, oy, oz] = p;
    let sum = 0;
    for (let i = 0; i < triangles.length; i += 3) {
      const [a, b, c] = [3 * triangles[i], 3 * triangles[i + 1], 3 * triangles[i + 2]];
      const [ax, ay, az] = [p[a] - ox, p[a + 1] - oy, p[a + 2] - oz];
      const [bx, by, bz] = [p[b] - ox, p[b + 1] - oy, p[b + 2] - oz];
      const [cx, cy, cz] = [p[c] - ox, p[c + 1] - oy, p[c + 2] - oz];
      sum += ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx);
    }
    return Math.abs(sum) / 6000;
  }

  const gridOf = (frameOfReference, sops) => ({
    kind: "surface", isOfImages: true, frameOfReference: frameOfReference || null, stepMm: null,
    planes: [...new Set(sops)].map((sop) => ({ rows: 0, columns: 0, geometry: null, spacing: null, sources: [{ sop, frame: 0 }] })),
  });

  class Surfaces extends M.Segmentation {
    constructor(given) {
      super({ ...given, encoding: "surface" });
      Object.assign(this, { isSurfaces: true, meshes: new Map() }); // slot -> [mesh]
    }

    addMesh(slot, { points, triangles, ...about }) {
      const mesh = { volumeMl: null, ...about, points, triangles, box: boxOf(points), sections: new Map() };
      this.meshes.set(slot, [...this.meshesOf(slot), mesh]);
      this.bytes += points.byteLength + triangles.byteLength;
      this.touch();
      return mesh;
    }

    meshesOf(slot) {
      return this.meshes.get(slot) || [];
    }

    get hasMeshes() {
      return this.segments.some((s) => this.meshesOf(s.slot).length > 0);
    }

    /** What there is of a segment, in the words of a mask's: `pixels` says whether there is any. */
    measure(slot) {
      const meshes = this.meshesOf(slot);
      const isClosed = meshes.length > 0 && meshes.every((m) => m.volumeMl !== null);
      return {
        pixels: meshes.reduce((n, m) => n + m.points.length / 3, 0), triangles: meshes.reduce((n, m) => n + m.triangles.length / 3, 0), planes: 0, middle: null,
        volumeMl: isClosed ? meshes.reduce((n, m) => n + m.volumeMl, 0) : null, areaMm2: null,
      };
    }

    /** The middle of a segment, or of all, in the patient; null when it has nothing. */
    middleOf(_plane, slot = null) {
      const boxes = this.segments.filter((s) => slot === null || s.slot === slot).flatMap((s) => this.meshesOf(s.slot)).filter((m) => m.points.length).map((m) => m.box);
      if (!boxes.length) return null;
      return [0, 1, 2].map((k) => (Math.min(...boxes.map((b) => b[k])) + Math.max(...boxes.map((b) => b[k + 3]))) / 2);
    }

    /** The segments and meshes of another. */
    copySurfaces(other) {
      this._lastSlot = other._lastSlot;
      this.wide = other.wide;
      this.segments = other.segments.map((s) => ({ ...s, visible: true, locked: false }));
      for (const s of this.segments) for (const mesh of other.meshesOf(s.slot)) this.addMesh(s.slot, mesh);
    }
  }

  function fromSurfaces({ description: d, points, triangles }, { id, title }) {
    const model = new Surfaces({
      id, title, readOnly: true, wide: d.segments.length > 255, grid: gridOf(d.frameOfReferenceUid, d.references.map((r) => r.sopInstanceUid).filter(Boolean)),
      origin: { sop: d.sopInstanceUid, series: d.seriesInstanceUid, creator: d.contentCreator || "", date: d.contentDate || "", time: d.contentTime || "", manufacturer: d.manufacturer || "" },
    });
    for (const s of d.segments) {
      const rgb = M.hexToRgb(s.color);
      const own = d.surfaces.filter((f) => f.segment === s.number);
      const segment = model.addSegment({
        number: s.number, uid: s.trackingUid || `${d.sopInstanceUid}#${s.number}`, name: s.label || "", description: s.description || "", trackingId: s.trackingId || "", ...(rgb ? { color: rgb } : {}),
        category: codeOf(s.category), type: codeOf(s.type), anatomicRegion: codeOf(s.anatomicRegion), laterality: s.laterality || null,
        source: { kind: KINDS[s.algorithmType] || "manual", ...(s.algorithmName ? { name: s.algorithmName } : {}), ...(s.algorithmVersion ? { version: s.algorithmVersion } : {}) },
        opacity: own.length && own[0].opacity >= 0.05 && own[0].opacity <= 1 ? own[0].opacity : 1,
      });
      if (model.segments.some((o) => o !== segment && o.uid === segment.uid)) segment.uid = `${segment.uid}#${s.number}`;
      for (const f of own) {
        const mesh = {
          points: points.slice(3 * f.firstPoint, 3 * (f.firstPoint + f.points)),
          triangles: triangles.slice(3 * f.firstTriangle, 3 * (f.firstTriangle + f.triangles)).map((i) => i - f.firstPoint),
          processing: f.processing || null, algorithmName: f.algorithmName || null, algorithmVersion: f.algorithmVersion || null, algorithmFamily: f.algorithmFamily || null, comments: f.comments || null,
        };
        model.addMesh(segment.slot, { ...mesh, volumeMl: f.finiteVolume === "YES" ? volumeOf(mesh) : null });
      }
    }
    return model;
  }

  // ---- cut by a plane ----

  /** Coordinates on a plane are found by the vectors that give 1 along one of its directions and 0 along the other: u and v needn't be at right angles. */
  function sectionOf(mesh, { origin, u, v }) {
    const normal = cross(u, v);
    const size = dot(normal, normal);
    const { points: p, triangles, box } = mesh;
    const level = dot(normal, origin);
    // The box is on one side: nothing to go through.
    let [low, high] = [-level, -level];
    for (let k = 0; k < 3; k++) {
      const [a, b] = [normal[k] * box[k], normal[k] * box[k + 3]];
      low += Math.min(a, b);
      high += Math.max(a, b);
    }
    if (!triangles.length || !size || low > 0 || high < 0) return new Float32Array(0);
    const [nx, ny, nz] = normal;
    const away = new Float64Array(p.length / 3);
    for (let i = 0, k = 0; i < away.length; i++, k += 3) away[i] = nx * p[k] + ny * p[k + 1] + nz * p[k + 2] - level;
    const [cu, cv] = [cross(v, normal).map((c) => c / size), cross(normal, u).map((c) => c / size)];
    const [ou, ov] = [dot(cu, origin), dot(cv, origin)];
    const out = [];
    const put = (i, j) => {
      const f = away[i] / (away[i] - away[j]);
      const [a, b] = [3 * i, 3 * j];
      const x = p[a] + f * (p[b] - p[a]);
      const y = p[a + 1] + f * (p[b + 1] - p[a + 1]);
      const z = p[a + 2] + f * (p[b + 2] - p[a + 2]);
      out.push(cu[0] * x + cu[1] * y + cu[2] * z - ou, cv[0] * x + cv[1] * y + cv[2] * z - ov);
    };
    for (let i = 0; i < triangles.length; i += 3) {
      const [a, b, c] = [triangles[i], triangles[i + 1], triangles[i + 2]];
      // A point on the plane counts as above it, so every line goes on in the next triangle.
      const [ia, ib, ic] = [away[a] >= 0, away[b] >= 0, away[c] >= 0];
      if (ia === ib && ib === ic) continue;
      if (ia !== ib) put(a, b);
      if (ib !== ic) put(b, c);
      if (ic !== ia) put(c, a);
    }
    return Float32Array.from(out);
  }

  function sectionOnImage(mesh, g) {
    const key = [...g.position, ...g.row, ...g.column, ...g.spacing].join();
    const { sections } = mesh;
    let lines = sections.get(key);
    if (lines) return lines;
    const [u, v] = [g.row.map((c) => c * g.spacing[1]), g.column.map((c) => c * g.spacing[0])];
    lines = sectionOf(mesh, { origin: g.position.map((p, k) => p - 0.5 * (u[k] + v[k])), u, v });
    sections.set(key, lines);
    if (sections.size > MAX_SECTIONS) sections.delete(sections.keys().next().value);
    return lines;
  }

  // ---- from a mask ----

  // The even stack nearest to one of gpu-segments.js's stacksOf: {first, step} of its entries along the normal.
  function evenOf({ entries }) {
    return { first: entries[0], step: entries.length > 1 ? (entries[entries.length - 1].s - entries[0].s) / (entries.length - 1) : 1 };
  }

  /** For maskToMesh: three rows of four, from column, row and entry of a block that begins at `at` {x, y} of the images to mm. */
  function affineOfStack(stack, at) {
    const { origin, row, column, normal, spacing } = stack;
    const { first, step } = evenOf(stack);
    const [x, y] = [(at.x + 0.5 - first.u) * spacing[1], (at.y + 0.5 - first.v) * spacing[0]];
    return [0, 1, 2].flatMap((k) => [row[k] * spacing[1], column[k] * spacing[0], normal[k] * step, origin[k] + row[k] * x + column[k] * y + normal[k] * first.s]);
  }

  /** Moves points that affineOfStack placed to where the slices really are. */
  function placeOnStack(stack, positions) {
    const { origin, row, column, normal, spacing, entries } = stack;
    const { first, step } = evenOf(stack);
    const out = new Float32Array(positions.length);
    for (let i = 0; i < positions.length; i += 3) {
      const d = [positions[i] - origin[0], positions[i + 1] - origin[1], positions[i + 2] - origin[2]];
      const at = (dot(d, normal) - first.s) / step;
      const k = Math.max(0, Math.min(entries.length - 2, Math.floor(at)));
      const [a, b, f] = [entries[k], entries[k + 1], at - k];
      const x = dot(d, row) + (first.u - a.u - f * (b.u - a.u)) * spacing[1];
      const y = dot(d, column) + (first.v - a.v - f * (b.v - a.v)) * spacing[0];
      const s = a.s + f * (b.s - a.s);
      for (let c = 0; c < 3; c++) out[i + c] = origin[c] + row[c] * x + column[c] * y + normal[c] * s;
    }
    return out;
  }

  // ---- as bytes ----

  /** What segmentation-pack.js keeps of one: {head, parts}, the parts being the bytes of its arrays. */
  function toParts(model) {
    const parts = [];
    const put = (array) => parts.push(new Uint8Array(array.buffer, array.byteOffset, array.byteLength)) && array.byteLength;
    const meshes = model.segments.flatMap(({ slot }) => model.meshesOf(slot).map(({ points, triangles, box, sections, ...about }) => ({ ...about, slot, points: put(points), triangles: put(triangles) }))); // eslint-disable-line no-unused-vars
    return { head: { meshes }, parts };
  }

  /** take(length): the next bytes. */
  function fromParts(head, model, take) {
    for (const { slot, points: n, triangles: m, ...about } of head.meshes) {
      if (!model.bySlot(slot)) throw new Error("a surface of no segment");
      const points = new Float32Array(take(n).slice().buffer);
      const triangles = new Uint32Array(take(m).slice().buffer);
      if (triangles.some((i) => 3 * i >= points.length)) throw new Error("a triangle has a point that isn't there");
      model.addMesh(slot, { ...about, points, triangles });
    }
  }

  return { Surfaces, gridOf, fromSurfaces, sectionOf, sectionOnImage, affineOfStack, placeOnStack, volumeOf, toParts, fromParts };
});

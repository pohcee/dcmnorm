/**
 * An RT Structure Set as a segmentation (segmentation-model.js): its regions are the segments, its contours lie on the planes of the images that
 * they were drawn on. Pure.
 *
 *   fromStructureSet({description, points, offsets}, {id, title, grid, on}) -> {model, contours, off, elsewhere}
 *       (dcmnorm-wasm's readStructureSet; grid: of the images, "planes")
 *       contours  Map(plane -> [{slot, type, points}]): points [x, y, ...] of the plane, counted from its corner, not rounded: what is drawn on an image
 *       off       how many contours are on none of the images, or aren't in their plane
 *       elsewhere how many regions are in another Frame of Reference than the images: their positions mean nothing here, so they are left out
 *   seamsOf(line) -> Set of the points from which a closed line runs to its own hole or back: that way isn't drawn
 *   fillsOf(contours) -> [{plane, slot, points, offsets}]   the closed lines of a segment on a plane together, whose inside becomes the model's pixels:
 *       those are what MPR, 3D, sizes and a copy to edit go by
 *
 * Of a region with contours closer together than the images, an image has those nearest to it. A line inside another of the same region is a
 * hole, whichever way the file says it.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(require("./segmentation-model.js"));
  else root.DVSegmentationContours = factory(root.DVSegmentationModel);
})(typeof self !== "undefined" ? self : this, function (M) {
  "use strict";

  const SAME_MM = 0.05;
  const CLOSED = new Set(["CLOSED_PLANAR", "CLOSEDPLANAR_XOR", "INTERPOLATED_PLANAR"]);
  const KINDS = { MANUAL: "manual", SEMIAUTOMATIC: "semiautomatic", AUTOMATIC: "automatic" };

  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const codeOf = (c) => (c && c.codeValue ? { value: c.codeValue, scheme: c.codingSchemeDesignator || "", meaning: c.codeMeaning || "" } : null);

  function segmentOf(roi, d) {
    const rgb = M.hexToRgb(roi.color);
    return {
      number: roi.number, uid: roi.trackingUid || `${d.sopInstanceUid}#${roi.number}`, name: roi.label || "", description: roi.description || "", trackingId: roi.trackingId || "",
      ...(rgb ? { color: rgb } : {}),
      category: codeOf(roi.category), type: codeOf(roi.type), anatomicRegion: codeOf(roi.anatomicRegion), laterality: roi.laterality || null,
      ...(roi.interpretedType ? { interpretedType: roi.interpretedType } : {}),
      source: { kind: KINDS[roi.algorithmType] || "manual", ...(roi.algorithmName ? { name: roi.algorithmName } : {}), ...(roi.algorithmVersion ? { version: roi.algorithmVersion } : {}) },
    };
  }

  // -> at(height): {plane, away} of the nearest plane, or null: none within half the distance to the next.
  function planesByHeight(grid) {
    const { position, row, column } = grid.planes[0].geometry;
    const normal = cross(row, column);
    const heightOf = (p) => dot([p[0] - position[0], p[1] - position[1], p[2] - position[2]], normal);
    const all = grid.planes.map((p, plane) => ({ plane, height: heightOf(p.geometry.position) })).sort((a, b) => a.height - b.height);
    const gap = (i, j) => (all[i] && all[j] ? Math.abs(all[i].height - all[j].height) : 0);
    const nearest = (height) => {
      let [from, to] = [0, all.length - 1];
      while (to - from > 1) {
        const middle = (from + to) >> 1;
        if (all[middle].height <= height) from = middle;
        else to = middle;
      }
      const i = Math.abs(all[from].height - height) <= Math.abs(all[to].height - height) ? from : to;
      const away = Math.abs(all[i].height - height);
      const reach = (height > all[i].height ? gap(i, i + 1) || gap(i, i - 1) : gap(i, i - 1) || gap(i, i + 1)) || grid.stepMm || 0;
      return away <= Math.max(reach / 2, SAME_MM) + SAME_MM ? { plane: all[i].plane, away } : null;
    };
    return { heightOf, nearest };
  }

  function fromStructureSet({ description: d, points, offsets }, { id, title, grid, on = null }) {
    const model = new M.Segmentation({
      id, title, grid, on, readOnly: true, encoding: "rtstruct", wide: d.rois.length > 255,
      origin: { sop: d.sopInstanceUid, series: d.seriesInstanceUid, creator: d.contentCreator || "", date: d.contentDate || "", time: d.contentTime || "", manufacturer: d.manufacturer || "" },
    });
    const slots = new Map();
    let elsewhere = 0;
    for (const roi of d.rois) {
      const frame = roi.frameOfReferenceUid || d.frameOfReferenceUid;
      if (frame && grid.frameOfReference && frame !== grid.frameOfReference) {
        elsewhere += 1;
        continue;
      }
      const segment = model.addSegment(segmentOf(roi, d));
      if (model.segments.some((o) => o !== segment && o.uid === segment.uid)) segment.uid = `${segment.uid}#${roi.number}`;
      slots.set(roi.number, segment.slot);
    }
    const { heightOf, nearest } = planesByHeight(grid);
    const found = new Map(); // "plane/slot" -> {plane, slot, away, lines}
    let off = 0;
    for (let i = 0; i + 1 < offsets.length; i++) {
      const slot = slots.get(d.contours.roi[i]);
      const [from, to] = [offsets[i], offsets[i + 1]];
      if (slot === undefined || to <= from) continue;
      let [low, high] = [Infinity, -Infinity];
      for (let p = from; p < to; p++) {
        const h = heightOf(points.subarray(3 * p, 3 * p + 3));
        low = Math.min(low, h);
        high = Math.max(high, h);
      }
      const at = high - low <= 1 ? nearest((low + high) / 2) : null; // a file rounds; one across the images is on none
      if (!at) {
        off += 1;
        continue;
      }
      const g = grid.planes[at.plane].geometry;
      const line = new Float64Array(2 * (to - from));
      for (let p = from; p < to; p++) {
        const { x, y } = M.imagePoint(g, points.subarray(3 * p, 3 * p + 3));
        line[2 * (p - from)] = x;
        line[2 * (p - from) + 1] = y;
      }
      const key = `${at.plane}/${slot}`;
      let there = found.get(key);
      if (!there || at.away < there.away - SAME_MM) found.set(key, (there = { plane: at.plane, slot, away: at.away, lines: [] }));
      if (at.away <= there.away + SAME_MM) there.lines.push({ slot, type: d.contours.type[i], points: line });
    }
    const contours = new Map();
    for (const { plane, lines } of found.values()) contours.set(plane, [...(contours.get(plane) || []), ...lines]);
    return { model, contours, off, elsewhere };
  }

  function fillsOf(contours) {
    const out = [];
    for (const [plane, lines] of contours) {
      const bySlot = new Map();
      for (const line of lines) if (CLOSED.has(line.type) && line.points.length >= 6) bySlot.set(line.slot, [...(bySlot.get(line.slot) || []), line.points]);
      for (const [slot, all] of bySlot) {
        const offsets = new Uint32Array(all.length + 1);
        all.forEach((points, i) => (offsets[i + 1] = offsets[i] + points.length / 2));
        const points = new Float64Array(2 * offsets[all.length]);
        all.forEach((line, i) => points.set(line, 2 * offsets[i]));
        out.push({ plane, slot, points, offsets });
      }
    }
    return out.sort((a, b) => a.plane - b.plane);
  }

  const isClosed = (line) => CLOSED.has(line.type);

  // The points of a closed line from which the way to the next one is gone twice, there and back: the seam from an outline to the hole in it
  // (a "keyhole"). It is no edge of the region.
  function seamsOf({ points }) {
    const n = points.length / 2;
    const name = (i) => `${Math.round(1000 * points[2 * i])},${Math.round(1000 * points[2 * i + 1])}`;
    const edges = new Map();
    for (let i = 0; i < n; i++) {
      const [a, b] = [name(i), name((i + 1) % n)];
      const key = a < b ? `${a} ${b}` : `${b} ${a}`;
      if (a !== b) edges.set(key, [...(edges.get(key) || []), i]);
    }
    return new Set([...edges.values()].filter((list) => list.length > 1).flat());
  }

  return { fromStructureSet, fillsOf, isClosed, seamsOf };
});

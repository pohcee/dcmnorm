/**
 * Drawing in patient space: which pixels of a stack's images a brush, a ball or an outline on any plane through them is over, and the region
 * that hangs together with a pixel. Pure: no DOM, no requests.
 *
 *   cut(grid, view, box, value)          -> [{plane, crop}]   the pixels whose voxel the plane of `view` goes through
 *       view {point, row, column}: a position in mm and two directions; box [u0, v0, u1, v1]: mm along them from there;
 *       value(u, v) -> 0 to 255 for a pixel whose centre is there, seen along the plane's normal
 *   disc(grid, view, from, to, mm, soft), outline(grid, view, points)   what cut gives for a brush drawn along a line, and for an outline
 *   ball(grid, from, to, mm, soft)       -> [{plane, crop}]
 *   voxelAt(grid, point)                 -> {plane, x, y} | null
 *   grow({grid, seed, wanted, through, turn}) -> Promise<Map(plane -> crop) | null>
 *
 * A voxel is as high as its plane has room between its neighbours. So a drawing on a plane across the images is one voxel thick there, and
 * none is left out on an oblique one: what is drawn is what the plane shows then.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(require("./segmentation-model.js"), require("./segmentation-mask.js"));
  else root.DVSegmentationSpace = factory(root.DVSegmentationModel, root.DVSegmentationMask);
})(typeof self !== "undefined" ? self : this, function (M, Masks) {
  "use strict";

  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const minus = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const TURN_MS = 24;

  const kept = new WeakMap(); // grid -> stackOf

  /** Of each plane with a place: {geometry, normal, below, above}: how far its voxels reach along its normal, in mm. */
  function stackOf(grid) {
    if (kept.has(grid)) return kept.get(grid);
    const first = grid.planes.find((p) => p.geometry);
    const out = grid.planes.map(() => null);
    if (first) {
      const normal = cross(first.geometry.row, first.geometry.column);
      const order = grid.planes.map((p, plane) => (p.geometry ? { plane, at: dot(p.geometry.position, normal) } : null)).filter(Boolean).sort((a, b) => a.at - b.at);
      const single = (grid.stepMm > 0 ? grid.stepMm : Math.max(...first.geometry.spacing)) / 2;
      // A file leaves out planes that hold nothing: a voxel isn't higher for it.
      const most = grid.isOfImages ? Infinity : single;
      order.forEach(({ plane, at }, i) => {
        const [before, after] = [order[i - 1], order[i + 1]];
        const below = before ? Math.min(most, (at - before.at) / 2) : null;
        const above = after ? Math.min(most, (after.at - at) / 2) : null;
        out[plane] = { geometry: grid.planes[plane].geometry, normal, below: below ?? above ?? single, above: above ?? below ?? single };
      });
    }
    kept.set(grid, out);
    return out;
  }

  // The rectangle of pixels that the points (patient mm) are in, cut to the plane; null: outside.
  function rectangle(g, { rows, columns }, points) {
    let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
    for (const p of points) {
      const { x, y } = M.imagePoint(g, p);
      x0 = Math.min(x0, x);
      x1 = Math.max(x1, x);
      y0 = Math.min(y0, y);
      y1 = Math.max(y1, y);
    }
    const x = Math.max(0, Math.floor(x0 - 0.5));
    const y = Math.max(0, Math.floor(y0 - 0.5));
    const w = Math.min(columns, Math.ceil(x1 + 0.5)) - x;
    const h = Math.min(rows, Math.ceil(y1 + 0.5)) - y;
    return w > 0 && h > 0 ? { x, y, w, h } : null;
  }

  function cut(grid, { point, row, column }, [u0, v0, u1, v1], value) {
    const n = cross(row, column);
    const out = [];
    stackOf(grid).forEach((of, plane) => {
      if (!of) return;
      const { geometry: g, normal, below, above } = of;
      const [mmRow, mmColumn] = g.spacing;
      // d(x, y): how far the centre of a pixel is from the plane; its voxel reaches `half` to both sides, and as far as the planes have room.
      const [dx, dy, s] = [dot(g.row, n) * mmColumn, dot(g.column, n) * mmRow, dot(normal, n)];
      const half = (Math.abs(dx) + Math.abs(dy)) / 2;
      const up = half + Math.max(above * s, -below * s);
      const down = half + Math.max(below * s, -above * s);
      // Between two voxels the plane shows the one that comes first (gpu-segments.js): that one is taken, and not both.
      const main = Math.abs(s) * (above + below) >= Math.max(Math.abs(dx), Math.abs(dy)) ? s : Math.abs(dx) >= Math.abs(dy) ? dx : dy;
      const slack = 1e-3 * (up + down) * Math.sign(main || 1);
      const start = minus(g.position, point);
      const d0 = dot(start, n);
      const at = (u, v, w) => [0, 1, 2].map((k) => point[k] + u * row[k] + v * column[k] + w * n[k]);
      const rect = rectangle(g, grid.planes[plane], [u0, u1].flatMap((u) => [v0, v1].flatMap((v) => [at(u, v, -down), at(u, v, up)])));
      if (!rect) return;
      const { x: left, y: top, w, h } = rect;
      const corners = [left, left + w - 1].flatMap((x) => [top, top + h - 1].map((y) => d0 + x * dx + y * dy));
      if (Math.min(...corners) - down > Math.abs(slack) || Math.max(...corners) + up < -Math.abs(slack)) return;
      const [uStart, uX, uY] = [dot(start, row), dot(g.row, row) * mmColumn, dot(g.column, row) * mmRow];
      const [vStart, vX, vY] = [dot(start, column), dot(g.row, column) * mmColumn, dot(g.column, column) * mmRow];
      const data = new Uint8Array(w * h);
      let any = false;
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const d = d0 + (left + x) * dx + (top + y) * dy + slack;
          if (d - down >= 0 || d + up < 0) continue;
          const px = left + x;
          const py = top + y;
          const got = value(uStart + px * uX + py * uY, vStart + px * vX + py * vY);
          if (!got) continue;
          data[y * w + x] = got;
          any = true;
        }
      }
      if (any) out.push({ plane, crop: { ...rect, data } });
    });
    return out;
  }

  const edge = (distance, mm, soft) => (distance > mm + 1e-9 ? 0 : soft ? Math.max(1, Math.round(255 * Math.min(1, 2 * (1 - distance / mm)))) : 1);

  // How far a point is from the line from a to b.
  function lineDistance(a, b) {
    const d = b.map((v, i) => v - a[i]);
    const length2 = d.reduce((n, v) => n + v * v, 0);
    return (p) => {
      let along = 0;
      for (let i = 0; i < d.length; i++) along += (p[i] - a[i]) * d[i];
      const t = length2 ? Math.max(0, Math.min(1, along / length2)) : 0;
      let sum = 0;
      for (let i = 0; i < d.length; i++) sum += (p[i] - a[i] - t * d[i]) ** 2;
      return Math.sqrt(sum);
    };
  }

  // However small the brush, the voxel under it is there.
  function withVoxels(grid, crops, points, soft) {
    for (const point of points) {
      const at = voxelAt(grid, point);
      if (at && !crops.some(({ plane, crop: c }) => plane === at.plane && at.x >= c.x && at.y >= c.y && at.x < c.x + c.w && at.y < c.y + c.h && c.data[(at.y - c.y) * c.w + at.x - c.x])) {
        crops.push({ plane: at.plane, crop: { x: at.x, y: at.y, w: 1, h: 1, data: Uint8Array.of(soft ? 255 : 1) } });
      }
    }
    return crops;
  }

  function onView({ point, row, column }, p) {
    const d = minus(p, point);
    return [dot(d, row), dot(d, column)];
  }

  function disc(grid, view, from, to, mm, soft = false) {
    const [a, b] = [onView(view, from), onView(view, to)];
    const away = lineDistance(a, b);
    const box = [Math.min(a[0], b[0]) - mm, Math.min(a[1], b[1]) - mm, Math.max(a[0], b[0]) + mm, Math.max(a[1], b[1]) + mm];
    return withVoxels(grid, cut(grid, view, box, (u, v) => edge(away([u, v]), mm, soft)), [from, to], soft);
  }

  function outline(grid, view, points) {
    const on = points.map((p) => onView(view, p));
    const [us, vs] = [on.map((p) => p[0]), on.map((p) => p[1])];
    const box = [Math.min(...us), Math.min(...vs), Math.max(...us), Math.max(...vs)];
    // Edges by the strips that they cross, so that a pixel looks only at those next to it.
    const strips = Math.max(1, Math.min(2048, on.length));
    const high = (box[3] - box[1]) / strips || 1;
    const edges = Array.from({ length: strips }, () => []);
    const stripOf = (v) => Math.max(0, Math.min(strips - 1, Math.floor((v - box[1]) / high)));
    on.forEach((p, i) => {
      const q = on[(i + 1) % on.length];
      for (let k = stripOf(Math.min(p[1], q[1])); k <= stripOf(Math.max(p[1], q[1])); k++) edges[k].push([p, q]);
    });
    return cut(grid, view, box, (u, v) => {
      let isIn = 0;
      for (const [p, q] of edges[stripOf(v)]) if (p[1] > v !== q[1] > v && u < p[0] + ((v - p[1]) * (q[0] - p[0])) / (q[1] - p[1])) isIn ^= 1;
      return isIn;
    });
  }

  function ball(grid, from, to, mm, soft = false) {
    const away = lineDistance(from, to);
    const out = [];
    stackOf(grid).forEach((of, plane) => {
      if (!of) return;
      const { geometry: g, normal } = of;
      const [a, b] = [from, to].map((p) => dot(minus(p, g.position), normal));
      if (Math.min(a, b) > mm || Math.max(a, b) < -mm) return;
      const reach = [from, to].flatMap((p) => [-1, 1].flatMap((i) => [-1, 1].map((j) => [0, 1, 2].map((k) => p[k] + mm * (i * g.row[k] + j * g.column[k])))));
      const rect = rectangle(g, grid.planes[plane], reach);
      if (!rect) return;
      const [mmRow, mmColumn] = g.spacing;
      const data = new Uint8Array(rect.w * rect.h);
      let any = false;
      const p = [0, 0, 0];
      for (let y = 0; y < rect.h; y++) {
        for (let x = 0; x < rect.w; x++) {
          const [i, j] = [(rect.x + x) * mmColumn, (rect.y + y) * mmRow];
          for (let k = 0; k < 3; k++) p[k] = g.position[k] + i * g.row[k] + j * g.column[k];
          const got = edge(away(p), mm, soft);
          if (!got) continue;
          data[y * rect.w + x] = got;
          any = true;
        }
      }
      if (any) out.push({ plane, crop: { ...rect, data } });
    });
    return withVoxels(grid, out, [from, to], soft);
  }

  // On the line between two pixels it is the first of them, as in cut.
  const indexAt = (x) => Math.max(0, Math.ceil(x - 1e-3) - 1);

  function voxelAt(grid, point) {
    let best = null;
    stackOf(grid).forEach((of, plane) => {
      if (!of) return;
      const { x, y, away } = M.imagePoint(of.geometry, point);
      const { rows, columns } = grid.planes[plane];
      if (away > of.above + 1e-6 || away < -of.below - 1e-6 || x < 0 || y < 0 || x > columns || y > rows) return;
      if (!best || Math.abs(away) < Math.abs(best.away) - 1e-6) best = { plane, x: indexAt(x), y: indexAt(y), away };
    });
    return best && { plane: best.plane, x: best.x, y: best.y };
  }

  /**
   * The pixels that hang together with `seed` {plane, x, y}, side by side, among those that are wanted: wanted(plane) -> rows * columns bytes, not 0 where
   * one is, or null, or a promise of it. through: from plane to plane too. turn() is called between two pieces of work, and what it gives is awaited;
   * false ends it, with null.
   */
  async function grow({ grid, seed, wanted, through = false, turn = () => true }) {
    const { rows, columns } = grid.planes[seed.plane];
    const planes = new Map(); // plane -> bytes: 1 wanted, 2 reached
    const get = async (plane) => {
      if (!planes.has(plane)) {
        const of = grid.planes[plane];
        const given = of && of.rows === rows && of.columns === columns ? await wanted(plane) : null;
        planes.set(plane, given ? Uint8Array.from(given, (v) => (v ? 1 : 0)) : null);
      }
      return planes.get(plane);
    };
    const queue = new Map([[seed.plane, [seed.y * columns + seed.x]]]);
    let since = Date.now();
    while (queue.size) {
      const [plane, seeds] = queue.entries().next().value;
      queue.delete(plane);
      if (Date.now() - since > TURN_MS) {
        if ((await turn()) === false) return null;
        since = Date.now();
      }
      const bytes = await get(plane);
      if (!bytes) continue;
      const reached = [];
      const stack = seeds.filter((i) => bytes[i] === 1);
      for (const i of stack) bytes[i] = 2;
      while (stack.length) {
        const i = stack.pop();
        reached.push(i);
        const x = i % columns;
        for (const j of [x > 0 ? i - 1 : -1, x < columns - 1 ? i + 1 : -1, i - columns, i + columns]) {
          if (j < 0 || j >= bytes.length || bytes[j] !== 1) continue;
          bytes[j] = 2;
          stack.push(j);
        }
      }
      if (!through || !reached.length) continue;
      for (const next of [plane - 1, plane + 1]) {
        if (next < 0 || next >= grid.planes.length || (planes.has(next) && !planes.get(next))) continue;
        const there = planes.get(next);
        const more = there ? reached.filter((i) => there[i] === 1) : reached;
        if (more.length) queue.set(next, queue.has(next) ? queue.get(next).concat(more) : more);
      }
    }
    if ((await turn()) === false) return null;
    const out = new Map();
    for (const [plane, bytes] of planes) {
      const crop = bytes && Masks.cropOf(bytes.map((v) => (v === 2 ? 1 : 0)), rows, columns);
      if (crop) out.set(plane, crop);
    }
    return out;
  }

  return { cut, disc, ball, outline, voxelAt, grow, stackOf };
});

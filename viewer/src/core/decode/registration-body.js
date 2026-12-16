// What a RegistrationVolume shows, as registration-match.js and registration-side.js ask it: where its voxels are, what of it is
// body and not air, two legs. Only arrays and arithmetic.

const BLOCK_MM = 5;
const BIN_MM = 10;
const CT_AIR = -300;
const LEGS_STEP_MM = 5;
const TABLE_MM = 10;

// The point a rigid transform brings to `p`.
export function comesFrom(m, p) {
  const d = [0, 1, 2].map((i) => p[i] - m[i * 4 + 3]);
  return [0, 1, 2].map((i) => m[i] * d[0] + m[4 + i] * d[1] + m[8 + i] * d[2]);
}

const sum = (counts) => counts.reduce((a, b) => a + b, 0);
export const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const along = (p, d, t) => [p[0] + t * d[0], p[1] + t * d[1], p[2] + t * d[2]];

// The space that a volume's voxels fill: its stack direction, whether a patient point is in it, and the sample there.
export function boxOf({ rowDir, colDir, positions, width, height, depth, colSpacingMm, rowSpacingMm }) {
  const [r, c] = [Array.from(rowDir), Array.from(colDir)];
  const normal = [0, 1, 2].map((i) => r[(i + 1) % 3] * c[(i + 2) % 3] - r[(i + 2) % 3] * c[(i + 1) % 3]);
  const slices = Array.from({ length: depth }, (_, k) => ({ k, at: Array.from(positions.slice(3 * k, 3 * k + 3)) }));
  slices.sort((a, b) => dot(a.at, normal) - dot(b.at, normal));
  const [first, last] = [slices[0].at, slices[depth - 1].at];
  const length = dot(last, normal) - dot(first, normal);
  const half = length / Math.max(1, depth - 1) / 2;
  // Where the stack's slices begin at height `t` of it: straight above the first one, or aside when it is tilted.
  const originAt = (t) => [0, 1, 2].map((i) => first[i] + (last[i] - first[i]) * (length > 0 ? t / length : 0));
  const voxel = (p) => {
    const t = dot(p, normal) - dot(first, normal);
    if (t < -half || t > length + half) return null;
    const d = originAt(t).map((v, i) => p[i] - v);
    const [x, y] = [dot(d, r) / colSpacingMm, dot(d, c) / rowSpacingMm];
    if (!(x >= -0.5 && x <= width - 0.5 && y >= -0.5 && y <= height - 0.5)) return null;
    const slice = slices[Math.min(depth - 1, Math.max(0, half > 0 ? Math.round(t / half / 2) : 0))];
    const [col, line] = [Math.min(width - 1, Math.round(Math.max(0, x))), Math.min(height - 1, Math.round(Math.max(0, y)))];
    return (slice.k * height + line) * width + col;
  };
  return {
    normal,
    length,
    slices,
    originAt,
    point: (x, y, t) => along(along(originAt(t), r, x * (width - 1) * colSpacingMm), c, y * (height - 1) * rowSpacingMm),
    has: (p) => voxel(p) !== null,
    voxel,
  };
}

/**
 * What of a volume is body and not air, in blocks of about 5 mm: the volume's geometry, coarser, with `body` (1 or 0) and
 * `means` for its samples. The blocks are means, so that noise in the air isn't body.
 */
export function bodyMap(volume) {
  const { samples, width, height, depth, positions, rowDir, colDir, rowSpacingMm, colSpacingMm, modality } = volume;
  const of = (values, k) => (typeof values === "number" ? values : values[k]);
  const gap = Math.hypot(...[0, 1, 2].map((i) => positions[3 * (depth - 1) + i] - positions[i])) / Math.max(1, depth - 1);
  const [columns, rows, slices] = [colSpacingMm, rowSpacingMm, gap].map((mm) => Math.max(1, Math.round(BLOCK_MM / mm)));
  const [w, h, d] = [Math.floor(width / columns), Math.floor(height / rows), Math.floor(depth / slices)].map((n) => Math.max(1, n));
  const means = new Float32Array(w * h * d);
  const at = [];
  for (let k = 0, i = 0; k < d; k += 1) {
    const from = [0, 1, 2].map((a) => (positions[3 * k * slices + a] + positions[3 * Math.min(depth - 1, (k + 1) * slices - 1) + a]) / 2);
    at.push(...from.map((v, a) => v + ((rows - 1) / 2) * rowSpacingMm * colDir[a] + ((columns - 1) / 2) * colSpacingMm * rowDir[a]));
    for (let r = 0; r < h; r += 1) {
      for (let c = 0; c < w; c += 1, i += 1) {
        let total = 0;
        let count = 0;
        for (let z = k * slices; z < Math.min(depth, (k + 1) * slices); z += 1) {
          const [slope, intercept] = [of(volume.rescaleSlope, z), of(volume.rescaleIntercept, z)];
          for (let y = r * rows; y < Math.min(height, (r + 1) * rows); y += 1) {
            for (let x = c * columns; x < Math.min(width, (c + 1) * columns); x += 1) {
              total += samples[(z * height + y) * width + x] * slope + intercept;
              count += 1;
            }
          }
        }
        means[i] = total / count;
      }
    }
  }
  const level = modality === "CT" ? CT_AIR : airLevel(means);
  const body = Uint8Array.from(means, (v) => (v > level ? 1 : 0));
  return { modality, level, body, means, width: w, height: h, depth: d, rowSpacingMm: rowSpacingMm * rows, colSpacingMm: colSpacingMm * columns, rowDir, colDir, positions: at };
}

// Air in MR and PET has noise, which no negative value evens out: twice the darkest tenth, but never much of what the body has.
function airLevel(means) {
  const sorted = Float32Array.from(means).sort();
  const bright = sorted[Math.floor(sorted.length * 0.95)];
  const darkest = sorted.subarray(0, Math.max(1, Math.floor(sorted.length / 10)));
  return Math.min(0.4 * bright, Math.max(0.1 * bright, (2 * sum(darkest)) / darkest.length));
}

/** fn(i, x, y, z) of every block of a bodyMap: its index and the middle of it, patient mm. */
export function eachBlock({ width, height, depth, positions, rowDir, colDir, rowSpacingMm, colSpacingMm }, fn) {
  for (let k = 0, i = 0; k < depth; k += 1) {
    for (let r = 0; r < height; r += 1) {
      const at = [0, 1, 2].map((a) => positions[3 * k + a] + r * rowSpacingMm * colDir[a]);
      for (let c = 0; c < width; c += 1, i += 1) fn(i, ...at.map((v, a) => v + c * colSpacingMm * rowDir[a]));
    }
  }
}

/** (x, y, z in fixed mm) -> a bodyMap's mean there under `matrix` (its mm -> fixed), between its blocks; NaN outside it. */
export function valuesUnder(map, matrix) {
  const { means, width, height, depth, rowSpacingMm, colSpacingMm } = map;
  const { normal, length, slices, originAt } = boxOf(map);
  const [first, step] = [originAt(0), [0, 1, 2].map((i) => originAt(length)[i] - originAt(0)[i])];
  const turned = (d, scale) => [0, 1, 2].map((i) => dot(matrix.slice(4 * i, 4 * i + 3), d) * scale);
  // Along the stack in slices, then along the rows and the columns from where the slice begins, which a tilt moves.
  const up = turned(normal, length > 0 ? (depth - 1) / length : 0);
  const [row, col] = [turned(map.rowDir, 1 / colSpacingMm), turned(map.colDir, 1 / rowSpacingMm)];
  const start = [0, 1, 2].map((i) => dot(matrix.slice(4 * i, 4 * i + 3), first) + matrix[4 * i + 3]);
  const lean = [dot(step, map.rowDir) / colSpacingMm, dot(step, map.colDir) / rowSpacingMm].map((v) => v / Math.max(1, depth - 1));
  const within = (v, count) => (v >= -0.5 && v <= count - 0.5 ? Math.min(count - 1, Math.max(0, v)) : NaN);
  return (px, py, pz) => {
    const [x, y, z] = [px - start[0], py - start[1], pz - start[2]];
    const high = x * up[0] + y * up[1] + z * up[2];
    const k = within(high, depth);
    const c = within(x * row[0] + y * row[1] + z * row[2] - high * lean[0], width);
    const r = within(x * col[0] + y * col[1] + z * col[2] - high * lean[1], height);
    if (Number.isNaN(k + c + r)) return NaN;
    const [k0, r0, c0] = [Math.floor(k), Math.floor(r), Math.floor(c)];
    const [dc, dr] = [c - c0, r - r0];
    const [c1, r1] = [Math.min(width - 1, c0 + 1), Math.min(height - 1, r0 + 1)];
    const inSlice = (n) => {
      const base = slices[n].k * width * height;
      const line = (at) => means[base + at * width + c0] * (1 - dc) + means[base + at * width + c1] * dc;
      return line(r0) * (1 - dr) + line(r1) * dr;
    };
    return inSlice(k0) * (1 - k + k0) + inSlice(Math.min(depth - 1, k0 + 1)) * (k - k0);
  };
}

/**
 * Whether a bodyMap shows two legs with air between them, between these two x (patient mm): in some 10 mm along the patient there
 * is next to nothing from front to back in one place, and a quarter of the body or more on each side of it.
 */
export function legsApart(map, within = null) {
  const { body, width, height, depth, positions, rowDir, colDir, rowSpacingMm, colSpacingMm } = map;
  const at = (axis, k, r, c) => positions[3 * k + axis] + r * rowSpacingMm * colDir[axis] + c * colSpacingMm * rowDir[axis];
  const extent = (axis) => {
    const corners = [0, depth - 1].flatMap((k) => [0, height - 1].flatMap((r) => [0, width - 1].map((c) => at(axis, k, r, c))));
    return [Math.min(...corners), Math.max(...corners)];
  };
  const bottom = extent(2)[0];
  let [left, right] = extent(0);
  if (within) [left, right] = [Math.max(within[0], left), Math.min(within[1], right)];
  const bins = Math.floor((right - left) / BIN_MM + 1e-6) + 1;
  const across = new Map(); // 10 mm along the patient -> how much body there is in each 10 mm from the right to the left
  for (let k = 0, i = 0; k < depth; k += 1) {
    for (let r = 0; r < height; r += 1) {
      for (let c = 0; c < width; c += 1, i += 1) {
        const x = Math.floor((at(0, k, r, c) - left) / BIN_MM + 1e-6);
        if (!body[i] || x < 0 || x >= bins) continue;
        const z = Math.floor((at(2, k, r, c) - bottom) / BIN_MM + 1e-6);
        if (!across.has(z)) across.set(z, new Array(bins).fill(0));
        across.get(z)[x] += 1;
      }
    }
  }
  return [...across.values()].some((counts) => {
    const all = sum(counts);
    const most = Math.max(...counts);
    let before = 0;
    return counts.some((count, i) => {
      const least = Math.min(before, all - before - count);
      before += count;
      return i > 0 && count < 0.1 * most && least > 0.25 * all;
    });
  });
}
// dcmnorm matches the largest part of the body, which is one leg of two: a small rotation about it, or a little along it, is all
// the same to it, and the other leg is then beside its place. How much of the one body lies on the other under `matrix`. A place
// is in the body when it is in front of it and behind it too: a CT's table is thin.
export function bodiesAgree(fixed, moving, matrix) {
  const [f, m] = [boxOf(fixed), boxOf(moving)];
  const bodyOf = ({ body }, box) => (p) => [0, -TABLE_MM, TABLE_MM].every((mm) => {
    const there = box.voxel([p[0], p[1] + mm, p[2]]);
    return there !== null && body[there] === 1;
  });
  const [inFixed, inMoving] = [bodyOf(fixed, f), bodyOf(moving, m)];
  const steps = (mm) => Math.max(1, Math.ceil(mm / LEGS_STEP_MM));
  const [nx, ny, nz] = [steps(fixed.width * fixed.colSpacingMm), steps(fixed.height * fixed.rowSpacingMm), steps(f.length)];
  let bodies = 0;
  let common = 0;
  for (let k = 0; k <= nz; k += 1) {
    for (let y = 0; y <= ny; y += 1) {
      for (let x = 0; x <= nx; x += 1) {
        const p = f.point(x / nx, y / ny, (k / nz) * f.length);
        const there = comesFrom(matrix, p);
        if (!m.has(there)) continue;
        const [a, b] = [inFixed(p), inMoving(there)];
        bodies += a + b;
        common += a && b;
      }
    }
  }
  return bodies ? (2 * common) / bodies : 0;
}


/**
 * Segments over an MPR plane and in 3D: what GpuVolumeRenderer.drawPlane and drawVolume draw last when `params.segments` is there.
 * The masks aren't resampled into the pane's volume, which can be respaced, straightened or reduced: they stay on their own
 * grid, and the shader looks up which pixel of which plane a patient position is in.
 *
 * params.segments {items: [{model, matrix | null, known, without}], style: {mode, width, opacity}, only}
 *   matrix  16 numbers, row-major: the segmentation's frame <- the pane's (registration's `inverse`); null within one frame
 *   known   where the images are that the planes are of, [x, y, z] of each: a file leaves out planes that hold nothing, and only this
 *           tells a gap in the segment from slices that lie far apart
 *   without a Set of planes that aren't shown, or null: those of the images that the pane's volume leaves out, as the later moments of a 4D scan
 *   only    3D: the segments without the tissue
 *   maps    parametric maps, under the segments: see gpu-maps.js
 *
 * On the GPU a layer of a segmentation (segmentation-model.js) is a pool of its tiles, an index that says where each is (one row
 * per plane) and a table of the planes along their normal. A tile that is one value needs no pool. What an edit changes is one
 * tile. The textures are the context's, so two panes with one segmentation hold them once.
 *
 *   plane   the label at each pixel of the pane goes into a picture first, then fill and outline are made of that, so that the outline is as
 *           wide as in 2D whatever the plane. Between pixels and planes the label with the most weight among the eight neighbours
 *           wins: edges are smooth and no other label comes up. In a slab the label nearest to its middle is shown.
 *   3D      a ray stops at the first segment that is shown. Colour and depth go into a picture of their own, over the tissue.
 */
(function (DV) {
  "use strict";
  const M = typeof DVSegmentationModel !== "undefined" ? DVSegmentationModel : require("./segmentation-model.js");
  const { TILE } = M;
  const SAME_MM = 0.02;
  const PARALLEL = 0.99995; // of one group of planes: under 0.6 degrees apart
  const MAX_BINS = 4096;
  const MAX_SAMPLES = 128;
  const MAX_STEPS = 32768; // along a ray of 3D: a longer one has longer steps
  const POOL = 512; // a layer of the pool has four tiles
  const MAX_LINE = 6; // device pixels to each side of an edge

  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const minus = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];

  // ---- where the planes are ----

  /**
   * The planes of a grid in stacks, each of parallel planes of one size at places of their own:
   * [{origin, row, column, normal, spacing: [mm between rows, mm between columns], rows, columns, entries}].
   * entries: [{s, u, v, plane}], from one end to the other: s mm along the normal from the origin; a point's pixel position (from the
   * corner) is its mm along the row / mm between columns + u, and so on; plane -1: nothing is there. The first and the last are such.
   */
  function stacksOf(grid, known = [], without = null) {
    const stacks = [];
    grid.planes.forEach((p, plane) => {
      const g = p.geometry;
      if (!g || (without && without.has(plane)) || !(g.spacing[0] > 0) || !(g.spacing[1] > 0)) return;
      const isLike = (k) => k.rows === p.rows && k.columns === p.columns && Math.abs(k.spacing[0] - g.spacing[0]) < 1e-4 && Math.abs(k.spacing[1] - g.spacing[1]) < 1e-4 && dot(k.row, g.row) > PARALLEL && dot(k.column, g.column) > PARALLEL;
      let stack = stacks.find((k) => isLike(k) && !k.entries.some((e) => Math.abs(e.s - dot(minus(g.position, k.origin), k.normal)) <= SAME_MM));
      if (!stack) {
        stack = { origin: g.position, row: g.row, column: g.column, normal: cross(g.row, g.column), spacing: g.spacing, rows: p.rows, columns: p.columns, entries: [] };
        stacks.push(stack);
      }
      const d = minus(g.position, stack.origin);
      stack.entries.push({ s: dot(d, stack.normal), u: 0.5 - dot(d, stack.row) / g.spacing[1], v: 0.5 - dot(d, stack.column) / g.spacing[0], plane });
    });
    for (const stack of stacks) {
      stack.entries.sort((a, b) => a.s - b.s);
      const step = grid.stepMm > 0 ? grid.stepMm : Math.max(...stack.spacing);
      const places = known.map((p) => dot(minus(p, stack.origin), stack.normal)).sort((a, b) => a - b);
      const nothing = (s, like) => ({ ...like, s, plane: -1 });
      const out = [];
      stack.entries.forEach((e, i) => {
        const before = stack.entries[i - 1];
        const isAfter = (s) => !before || s > before.s + SAME_MM;
        // The next place towards the one before, if nothing is known to be of the segmentation there.
        const below = places.filter((s) => s < e.s - SAME_MM && isAfter(s)).pop();
        if (below !== undefined) out.push(nothing(below, e));
        else if (!before || (!places.length && e.s - before.s > 1.5 * step)) {
          if (isAfter(e.s - step)) out.push(nothing(e.s - step, e));
        }
        out.push(e);
        const next = stack.entries[i + 1];
        const isBefore = (s) => !next || s < next.s - SAME_MM;
        const above = places.find((s) => s > e.s + SAME_MM && isBefore(s));
        if (above !== undefined) out.push(nothing(above, e));
        else if (!next || (!places.length && next.s - e.s > 1.5 * step)) out.push(nothing(next ? Math.min(e.s + step, (e.s + next.s) / 2) : e.s + step, e));
      });
      out.sort((a, b) => a.s - b.s);
      stack.entries = out.filter((e, i) => e.plane >= 0 || !i || e.s - out[i - 1].s > SAME_MM);
    }
    return stacks;
  }

  /** The table of a stack for the shader: {data (RGBA floats, two rows), width, bins, binMm}. */
  function tableOf({ entries }) {
    const first = entries[0].s;
    const length = entries[entries.length - 1].s - first;
    let smallest = length;
    for (let i = 1; i < entries.length; i++) smallest = Math.min(smallest, entries[i].s - entries[i - 1].s);
    const bins = Math.max(1, Math.min(MAX_BINS, Math.ceil(length / Math.max(smallest, 1e-3))));
    const binMm = length / bins;
    const width = Math.max(entries.length, bins);
    const data = new Float32Array(width * 2 * 4);
    entries.forEach((e, i) => data.set([e.s, e.u, e.v, e.plane], i * 4));
    for (let b = 0, k = 0; b < bins; b++) {
      while (k + 1 < entries.length && entries[k + 1].s <= first + b * binMm) k += 1;
      data[(width + b) * 4] = k;
    }
    return { data, width, bins, binMm };
  }

  // ---- shaders ----

  // Where a patient position is on a grid: for gpu-maps.js too.
  const GRID_UNIFORMS = ["uTable", "uEntries", "uBins", "uBinMm", "uGridSize", "uGridOrigin", "uGridRow", "uGridColumn", "uGridNormal", "uGridSpacing", "uSegFromWorld"];
  const GRID_GLSL = `
uniform highp sampler2D uTable;    // tableOf
uniform int uEntries;
uniform int uBins;
uniform float uBinMm;
uniform ivec2 uGridSize;           // columns, rows
uniform vec3 uGridOrigin;
uniform vec3 uGridRow;
uniform vec3 uGridColumn;
uniform vec3 uGridNormal;
uniform vec2 uGridSpacing;         // mm between columns, between rows
uniform mat4 uSegFromWorld;

// The two entries of the table that s is between, and how far it is from the first to the second.
bool planesAt(float s, out vec4 a, out vec4 b, out float t) {
  a = texelFetch(uTable, ivec2(0, 0), 0);
  if (s < a.x) return false;
  int k = int(texelFetch(uTable, ivec2(clamp(int((s - a.x) / uBinMm), 0, uBins - 1), 1), 0).r);
  a = texelFetch(uTable, ivec2(k, 0), 0);
  for (int i = 0; i < 16; i++) {
    if (k + 1 >= uEntries) return false;
    b = texelFetch(uTable, ivec2(k + 1, 0), 0);
    if (s < b.x) break;
    a = b;
    k += 1;
  }
  t = clamp((s - a.x) / max(b.x - a.x, 1e-6), 0.0, 1.0);
  return true;
}

vec3 onGrid(vec3 world) {
  vec3 d = (uSegFromWorld * vec4(world, 1.0)).xyz - uGridOrigin;
  return vec3(dot(d, uGridRow) / uGridSpacing.x, dot(d, uGridColumn) / uGridSpacing.y, dot(d, uGridNormal));
}

`;

  const LOOKUP_UNIFORMS = [...GRID_UNIFORMS, "uTiles", "uIndex", "uPalette", "uAcross", "uFraction"];
  const LOOKUP_GLSL = `${GRID_GLSL}
uniform highp usampler2DArray uTiles;
uniform highp isampler2D uIndex;   // a row per plane: 0 nothing, -v all of it v, n the pool's tile n - 1
uniform highp sampler2D uPalette;  // colour and opacity of each slot; opacity 0: not shown
uniform int uAcross;
uniform uint uFraction;            // of a layer that holds fractions its one slot, else 0

vec4 paletteOf(uint slot) {
  return texelFetch(uPalette, ivec2(int(slot & 255u), int(slot >> 8u)), 0);
}

uint valueAt(ivec2 p, int plane) {
  if (plane < 0 || p.x < 0 || p.y < 0 || p.x >= uGridSize.x || p.y >= uGridSize.y) return 0u;
  int at = texelFetch(uIndex, ivec2((p.y >> 8) * uAcross + (p.x >> 8), plane), 0).r;
  if (at <= 0) return uint(-at);
  int tile = at - 1;
  return texelFetch(uTiles, ivec3(ivec2(tile & 1, (tile >> 1) & 1) * ${TILE} + (p & 255), tile >> 2), 0).r;
}

// The eight values around a position and their weights.
bool around(vec3 g, out uint v[8], out float w[8]) {
  vec4 a; vec4 b; float t;
  if (!planesAt(g.z, a, b, t)) return false;
  if (a.w < 0.0 && b.w < 0.0) return false;
  for (int n = 0; n < 2; n++) {
    vec4 e = n == 0 ? a : b;
    float share = n == 0 ? 1.0 - t : t;
    vec2 c = g.xy + e.yz - 0.5;
    vec2 low = floor(c);
    vec2 f = c - low;
    ivec2 p = ivec2(low);
    int plane = int(e.w);
    v[n * 4] = valueAt(p, plane);
    v[n * 4 + 1] = valueAt(p + ivec2(1, 0), plane);
    v[n * 4 + 2] = valueAt(p + ivec2(0, 1), plane);
    v[n * 4 + 3] = valueAt(p + ivec2(1, 1), plane);
    w[n * 4] = share * (1.0 - f.x) * (1.0 - f.y);
    w[n * 4 + 1] = share * f.x * (1.0 - f.y);
    w[n * 4 + 2] = share * (1.0 - f.x) * f.y;
    w[n * 4 + 3] = share * f.x * f.y;
  }
  return true;
}
`;

  const LABEL_UNIFORMS = [...LOOKUP_UNIFORMS, "uCanvasSize", "uPlaneOrigin", "uPlaneRowDir", "uPlaneColDir", "uPlaneSpacingMm", "uSlabSamples", "uSlabStepMm"];
  const LABEL_FS = `#version 300 es
precision highp float;
precision highp int;
${LOOKUP_GLSL}
uniform vec2 uCanvasSize;
uniform vec3 uPlaneOrigin;
uniform vec3 uPlaneRowDir;
uniform vec3 uPlaneColDir;
uniform vec2 uPlaneSpacingMm;
uniform int uSlabSamples;
uniform float uSlabStepMm;

out uvec4 outLabel; // slot, how much of it (0 to 255)

uvec2 labelAt(vec3 world) {
  uint v[8]; float w[8];
  if (!around(onGrid(world), v, w)) return uvec2(0u);
  // Nothing around it, as almost everywhere: a slab asks for up to ${MAX_SAMPLES} places at each pixel.
  if ((v[0] | v[1] | v[2] | v[3] | v[4] | v[5] | v[6] | v[7]) == 0u) return uvec2(0u);
  if (uFraction != 0u) {
    float sum = 0.0;
    for (int i = 0; i < 8; i++) sum += w[i] * float(v[i]);
    uint part = uint(sum + 0.5);
    return part == 0u ? uvec2(0u) : uvec2(uFraction, part);
  }
  uint best = 0u;
  float most = -1.0;
  for (int i = 0; i < 8; i++) {
    float sum = 0.0;
    for (int j = 0; j < 8; j++) if (v[j] == v[i]) sum += w[j];
    if (sum > most + 1e-3) { most = sum; best = v[i]; }
  }
  return best == 0u ? uvec2(0u) : uvec2(best, 255u);
}

void main() {
  float col = gl_FragCoord.x;
  float row = uCanvasSize.y - gl_FragCoord.y;
  vec3 world = uPlaneOrigin
    + uPlaneRowDir * (col - uCanvasSize.x * 0.5) * uPlaneSpacingMm.x
    + uPlaneColDir * (row - uCanvasSize.y * 0.5) * uPlaneSpacingMm.y;
  vec3 normal = normalize(cross(uPlaneRowDir, uPlaneColDir));
  uvec2 found = uvec2(0u);
  for (int i = 0; i < ${MAX_SAMPLES}; i++) {
    if (i >= uSlabSamples) break;
    // From the middle outwards: 0, 1, -1, 2, -2 ... steps, an even number of samples half a step off.
    float side = (i & 1) == 1 ? 1.0 : -1.0;
    float away = uSlabSamples % 2 == 1 ? side * float((i + 1) / 2) : side * (float(i / 2) + 0.5);
    uvec2 here = labelAt(world + normal * away * uSlabStepMm);
    if (here.x == 0u || paletteOf(here.x).a <= 0.0) continue;
    if (here.y > found.y) found = here;
    if (found.y >= 255u) break;
  }
  outLabel = uvec4(found, 0u, 0u);
}
`;

  const PAINT_UNIFORMS = ["uLabels", "uPalette", "uSize", "uFill", "uLine"];
  const PAINT_FS = `#version 300 es
precision highp float;
precision highp int;
uniform highp usampler2D uLabels;
uniform highp sampler2D uPalette;
uniform ivec2 uSize;
uniform float uFill;  // the fills' opacity
uniform float uLine;  // the outline's width in device pixels, 0: none
out vec4 fragColor;   // premultiplied

vec4 paletteOf(uint slot) {
  return texelFetch(uPalette, ivec2(int(slot & 255u), int(slot >> 8u)), 0);
}
uint there(uvec4 label) {
  return label.y >= 128u ? label.x : 0u;
}

void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  uvec4 label = texelFetch(uLabels, p, 0);
  vec4 own = paletteOf(label.x);
  float a = label.x == 0u ? 0.0 : own.a * uFill * float(label.y) / 255.0;
  vec4 color = vec4(own.rgb * a, a);
  if (uLine > 0.0) {
    uint here = there(label);
    int reach = int(ceil(uLine * 0.5 + 0.5));
    float nearest = 1e9;
    uint other = 0u;
    for (int y = -${MAX_LINE}; y <= ${MAX_LINE}; y++) {
      if (abs(y) > reach) continue;
      for (int x = -${MAX_LINE}; x <= ${MAX_LINE}; x++) {
        if (abs(x) > reach) continue;
        ivec2 q = p + ivec2(x, y);
        if (q.x < 0 || q.y < 0 || q.x >= uSize.x || q.y >= uSize.y) continue; // it goes on beyond the pane
        uint value = there(texelFetch(uLabels, q, 0));
        float d = length(vec2(float(x), float(y)));
        if (value != here && d < nearest) { nearest = d; other = value; }
      }
    }
    float cover = clamp(uLine * 0.5 - (nearest - 0.5) + 0.5, 0.0, 1.0);
    if (cover > 0.0) {
      vec4 line = here != 0u ? paletteOf(here) : paletteOf(other);
      float la = line.a * cover;
      color = vec4(line.rgb * la, la) + color * (1.0 - la);
    }
  }
  fragColor = color;
}
`;

  // The camera of a 3D view, and the crop box and clip plane of the pane's volume: for gpu-maps.js and gpu-surfaces.js too.
  const VIEW_UNIFORMS = [
    "uCanvasSize", "uPlaneOrigin", "uPlaneRowDir", "uPlaneColDir", "uPlaneSpacingMm", "uNearFar",
    "uVolumeOrigin", "uVolumeRow", "uVolumeColumn", "uVolumeNormal", "uVolumeSpacing", "uVolumeDims", "uCropMin", "uCropMax", "uClipEnabled", "uClipPoint", "uClipNormal",
  ];
  const VIEW_GLSL = `
uniform vec2 uCanvasSize;
uniform vec3 uPlaneOrigin;
uniform vec3 uPlaneRowDir;
uniform vec3 uPlaneColDir;
uniform float uPlaneSpacingMm;
uniform vec3 uVolumeOrigin;
uniform vec3 uVolumeRow;
uniform vec3 uVolumeColumn;
uniform vec3 uVolumeNormal;
uniform vec3 uVolumeSpacing;
uniform vec3 uVolumeDims;
uniform vec3 uCropMin;
uniform vec3 uCropMax;
uniform bool uClipEnabled;
uniform vec3 uClipPoint;
uniform vec3 uClipNormal;

void cut(vec3 start, vec3 dir, vec3 low, vec3 high, inout float tNear, inout float tFar) {
  vec3 safe = mix(dir, vec3(1e-8), lessThan(abs(dir), vec3(1e-8)));
  vec3 t0 = (low - start) / safe;
  vec3 t1 = (high - start) / safe;
  vec3 a = min(t0, t1);
  vec3 b = max(t0, t1);
  tNear = max(tNear, max(max(a.x, a.y), a.z));
  tFar = min(tFar, min(min(b.x, b.y), b.z));
}

vec3 inVolume(vec3 d) {
  return vec3(dot(d, uVolumeRow), dot(d, uVolumeColumn), dot(d, uVolumeNormal)) / uVolumeSpacing;
}

// The ray of this pixel through a box of the grid, in the grid's own numbers, and between which mm of it the box and the volume's cuts leave it.
bool rayAt(vec3 boxMin, vec3 boxMax, out vec3 start, out vec3 dir, out float tNear, out float tFar) {
  float col = gl_FragCoord.x;
  float row = uCanvasSize.y - gl_FragCoord.y;
  vec3 view = normalize(cross(uPlaneRowDir, uPlaneColDir));
  vec3 from = uPlaneOrigin
    + uPlaneRowDir * (col - uCanvasSize.x * 0.5) * uPlaneSpacingMm
    + uPlaneColDir * (row - uCanvasSize.y * 0.5) * uPlaneSpacingMm;
  start = onGrid(from);
  dir = onGrid(from + view) - start;
  tNear = -1e9;
  tFar = 1e9;
  cut(start, dir, boxMin, boxMax, tNear, tFar);
  cut(inVolume(from - uVolumeOrigin), inVolume(view), uCropMin * uVolumeDims - 0.5, uCropMax * uVolumeDims - 0.5, tNear, tFar);
  if (uClipEnabled) {
    float s0 = dot(from - uClipPoint, uClipNormal);
    float dn = dot(view, uClipNormal);
    if (abs(dn) < 1e-6) { if (s0 < 0.0) return false; }
    else if (dn > 0.0) tNear = max(tNear, -s0 / dn);
    else tFar = min(tFar, -s0 / dn);
  }
  return tFar > tNear;
}
`;

  const RAY_UNIFORMS = [...LOOKUP_UNIFORMS, ...VIEW_UNIFORMS, "uStepMm", "uBoxMin", "uBoxMax"];
  const RAY_FS = `#version 300 es
precision highp float;
precision highp int;
${LOOKUP_GLSL}
${VIEW_GLSL}
uniform float uStepMm;
uniform vec3 uBoxMin;       // where the layer has anything, as onGrid gives it
uniform vec3 uBoxMax;
uniform vec2 uNearFar;      // mm along the rays, for the depth
out vec4 fragColor;

// The slot nearest to a position, if it is shown.
uint nearestAt(vec3 g) {
  vec4 a; vec4 b; float t;
  if (!planesAt(g.z, a, b, t)) return 0u;
  vec4 e = t < 0.5 ? a : b;
  if (e.w < 0.0) return 0u;
  uint v = valueAt(ivec2(floor(g.xy + e.yz)), int(e.w));
  if (uFraction != 0u) v = v >= 128u ? uFraction : 0u;
  return v != 0u && paletteOf(v).a > 0.0 ? v : 0u;
}

// How much of the slot is around a position: its surface is where that is one half.
float shareAt(vec3 g, uint slot) {
  uint v[8]; float w[8];
  if (!around(g, v, w)) return 0.0;
  float sum = 0.0;
  for (int i = 0; i < 8; i++) sum += uFraction != 0u ? w[i] * float(v[i]) / 255.0 : (v[i] == slot ? w[i] : 0.0);
  return sum;
}

void main() {
  vec3 start; vec3 dir; float tNear; float tFar;
  if (!rayAt(uBoxMin, uBoxMax, start, dir, tNear, tFar)) discard;

  uint slot = 0u;
  float stepMm = max(uStepMm, (tFar - tNear) / ${MAX_STEPS - 1}.0);
  float t = tNear + stepMm * 0.01;
  for (int i = 0; i < ${MAX_STEPS}; i++) {
    if (t > tFar) break;
    slot = nearestAt(start + dir * t);
    if (slot != 0u) break;
    t += stepMm;
  }
  if (slot == 0u) discard;

  // To the surface between the pixels: a little back, and on to where the share passes one half.
  float back = max(tNear, t - 2.0 * stepMm);
  float last = back;
  float hit = t;
  if (shareAt(start + dir * back, slot) >= 0.5) hit = back;
  else {
    for (int i = 1; i <= 12; i++) {
      float at = min(tFar, back + stepMm * 0.5 * float(i));
      if (shareAt(start + dir * at, slot) >= 0.5) {
        float low = last;
        float high = at;
        for (int k = 0; k < 6; k++) {
          float mid = (low + high) * 0.5;
          if (shareAt(start + dir * mid, slot) >= 0.5) high = mid; else low = mid;
        }
        hit = high;
        break;
      }
      last = at;
    }
  }

  vec3 g = start + dir * hit;
  float h = max(uStepMm * 2.0, 1e-3);
  vec3 step3 = vec3(h / uGridSpacing.x, h / uGridSpacing.y, h);
  vec3 slope = vec3(
    shareAt(g + vec3(step3.x, 0.0, 0.0), slot) - shareAt(g - vec3(step3.x, 0.0, 0.0), slot),
    shareAt(g + vec3(0.0, step3.y, 0.0), slot) - shareAt(g - vec3(0.0, step3.y, 0.0), slot),
    shareAt(g + vec3(0.0, 0.0, step3.z), slot) - shareAt(g - vec3(0.0, 0.0, step3.z), slot));
  // The view in the grid's millimetres, to compare with the slope.
  vec3 seen = normalize(vec3(dir.x * uGridSpacing.x, dir.y * uGridSpacing.y, dir.z));
  float lit = length(slope) > 1e-3 ? abs(dot(normalize(slope), seen)) : 1.0;
  if (hit <= tNear + uStepMm * 0.02) lit = 1.0; // cut open: the cut itself faces the reader
  vec4 color = paletteOf(slot);
  vec3 shaded = color.rgb * (0.3 + 0.7 * lit) + vec3(0.2 * pow(lit, 32.0));
  fragColor = vec4(min(shaded, vec3(1.0)) * color.a, color.a);
  gl_FragDepth = clamp((hit - uNearFar.x) / (uNearFar.y - uNearFar.x), 0.0, 1.0);
}
`;

  const COPY_FS = `#version 300 es
precision highp float;
uniform highp sampler2D uPicture;
out vec4 fragColor;
void main() { fragColor = texelFetch(uPicture, ivec2(gl_FragCoord.xy), 0); }
`;

  // ---- on the GPU ----

  const contexts = new WeakMap(); // gl -> SegmentTextures

  class SegmentTextures {
    constructor(gl, epoch) {
      this.gl = gl;
      this.epoch = epoch;
      this.meshes = new Map(); // a surface's mesh -> its buffers, gpu-surfaces.js
      this.lines = null; // the same file's, for the lines on a plane
      this.maps = new Map(); // a parametric map -> its values, gpu-maps.js
      this.layers = new Map(); // layer -> {model, tiles, index, pool..., stacks}
      this.programs = {};
      this.targets = {};
    }

    static of(renderer) {
      const { gl } = renderer;
      const epoch = renderer._contextEpoch();
      let held = contexts.get(gl);
      if (held && held.epoch !== epoch) {
        held.dispose();
        held = null;
      }
      if (!held) contexts.set(gl, (held = new SegmentTextures(gl, epoch)));
      return held;
    }

    dispose() {
      const { gl } = this;
      for (const layer of [...this.layers.keys()]) this.drop(layer);
      for (const held of this.meshes.values()) DV.dropSurfaceBuffers(gl, held);
      this.meshes.clear();
      for (const key of [...this.maps.keys()]) this.dropMap(key);
      if (this.lines) {
        gl.deleteVertexArray(this.lines.vao);
        gl.deleteBuffer(this.lines.buffer);
        this.lines = null;
      }
      for (const target of Object.values(this.targets)) this._dropTarget(target);
      for (const { program } of Object.values(this.programs)) gl.deleteProgram(program);
      this.programs = {};
      this.targets = {};
    }

    /** Frees what is of segmentations that are no more. */
    prune(isHeld) {
      for (const [layer, held] of [...this.layers]) if (!isHeld(held.model, layer)) this.drop(layer);
      for (const [mesh, held] of [...this.meshes]) {
        if (isHeld(held.model, null)) continue;
        DV.dropSurfaceBuffers(this.gl, held);
        this.meshes.delete(mesh);
      }
      for (const [key, held] of [...this.maps]) if (!isHeld(held.model, null)) this.dropMap(key);
    }

    dropMap(key) {
      const held = this.maps.get(key);
      if (!held) return;
      this.maps.delete(key);
      for (const texture of [held.values, held.colors, ...held.stacks.map((s) => s.table)]) if (texture) this.gl.deleteTexture(texture);
    }

    drop(layer) {
      const held = this.layers.get(layer);
      if (!held) return;
      this.layers.delete(layer);
      const { gl } = this;
      for (const texture of [held.pool, held.index, held.palette, ...held.stacks.map((s) => s.table)]) if (texture) gl.deleteTexture(texture);
    }

    get bytes() {
      let sum = 0;
      for (const held of this.layers.values()) sum += held.depth * POOL * POOL * (held.isWide ? 2 : 1);
      for (const held of [...this.meshes.values(), ...this.maps.values()]) sum += held.bytes;
      return sum;
    }

    program(name, source, uniforms, vertex = DV.FULLSCREEN_TRIANGLE_VS) {
      if (!this.programs[name]) {
        const program = DV.gpuCompileProgram(this.gl, vertex, source);
        this.programs[name] = { program, u: DV.gpuCollectUniformLocations(this.gl, program, uniforms) };
      }
      const held = this.programs[name];
      this.gl.useProgram(held.program);
      return held.u;
    }

    _texture(target, texture) {
      const { gl } = this;
      const made = texture || gl.createTexture();
      gl.bindTexture(target, made);
      if (!texture) {
        gl.texParameteri(target, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(target, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texParameteri(target, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(target, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      }
      return made;
    }

    /** What a layer is on the GPU, brought up to what it holds now. */
    take(model, layer, known, without = null) {
      const { gl } = this;
      let held = this.layers.get(layer);
      const isWide = model.wide && !layer.fraction;
      if (held && held.isWide !== isWide) {
        this.drop(layer);
        held = null;
      }
      if (!held) {
        held = {
          model, isWide, pool: null, depth: 0, index: null, palette: null, stacks: [], planes: 0, knownAt: -1,
          rows: new Map(), // plane -> Map(tile index -> {slot in the pool | -1, rev})
          free: [], next: 0, colours: "", grid: null, across: 1, wide: 1, box: null,
        };
        this.layers.set(layer, held);
      }
      gl.activeTexture(gl.TEXTURE0);
      this._takePlanes(held, model, known, without);
      this._takeTiles(held, model, layer);
      this._takePalette(held, model, layer);
      return held;
    }

    _takePlanes(held, model, known, without) {
      const { gl } = this;
      const { grid } = model;
      if (held.grid === grid && held.planes === grid.planes.length && held.knownAt === known.length && held.without === without) return;
      for (const s of held.stacks) gl.deleteTexture(s.table);
      held.stacks = stacksOf(grid, known, without).map((stack) => this.tabled(stack));
      held.box = null; // it is by the stacks that were
      if (held.grid !== grid || held.planes !== grid.planes.length) {
        // Another number of planes: the index is made again.
        held.wide = Math.max(...grid.planes.map((p) => Math.ceil(p.columns / TILE) * Math.ceil(p.rows / TILE)));
        if (held.index) gl.deleteTexture(held.index);
        held.index = this._texture(gl.TEXTURE_2D);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32I, held.wide, grid.planes.length, 0, gl.RED_INTEGER, gl.INT, new Int32Array(held.wide * grid.planes.length));
        held.rows = new Map();
        held.free = [];
        held.next = 0;
      }
      Object.assign(held, { grid, planes: grid.planes.length, knownAt: known.length, without });
    }

    /** A stack with its table as a texture. */
    tabled(stack) {
      const { gl } = this;
      const { data, width, bins, binMm } = tableOf(stack);
      const table = this._texture(gl.TEXTURE_2D);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, width, 2, 0, gl.RGBA, gl.FLOAT, data);
      return { ...stack, table, bins, binMm };
    }

    _takeTiles(held, model, layer) {
      const { gl } = this;
      let need = 0;
      const changed = []; // [plane, index, tile]
      for (const [plane, rows] of held.rows) {
        const tiles = layer.planes.get(plane);
        for (const [index, was] of rows) if (!tiles || !tiles.has(index)) changed.push([plane, index, null, was]);
      }
      for (const [plane, tiles] of layer.planes) {
        const rows = held.rows.get(plane);
        for (const [index, tile] of tiles) {
          const was = rows && rows.get(index);
          if (was && was.rev === tile.rev) continue;
          changed.push([plane, index, tile, was]);
          if (typeof tile.v !== "number" && !(was && was.slot >= 0)) need += 1;
        }
      }
      if (!changed.length) return;
      if (held.next - held.free.length + need > held.depth * 4) {
        this._grow(held, held.next - held.free.length + need);
        // The pool is new: everything goes in again.
        for (const [plane, rows] of held.rows) for (const [index, was] of rows) if (!layer.planes.get(plane) || !layer.planes.get(plane).has(index)) this._point(held, plane, index, 0);
        held.rows = new Map();
        held.free = [];
        held.next = 0;
        changed.length = 0;
        for (const [plane, tiles] of layer.planes) for (const [index, tile] of tiles) changed.push([plane, index, tile, null]);
      }
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      for (const [plane, index, tile, was] of changed) {
        let rows = held.rows.get(plane);
        if (!rows) held.rows.set(plane, (rows = new Map()));
        const had = was ? was.slot : -1;
        if (!tile || typeof tile.v === "number") {
          if (had >= 0) held.free.push(had);
          this._point(held, plane, index, tile ? -tile.v : 0);
          if (tile) rows.set(index, { slot: -1, rev: tile.rev, box: [0, 0, TILE, TILE] });
          else rows.delete(index);
          continue;
        }
        const slot = had >= 0 ? had : held.free.length ? held.free.pop() : held.next++;
        gl.bindTexture(gl.TEXTURE_2D_ARRAY, held.pool);
        gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, (slot & 1) * TILE, ((slot >> 1) & 1) * TILE, slot >> 2, TILE, TILE, 1, gl.RED_INTEGER, held.isWide ? gl.UNSIGNED_SHORT : gl.UNSIGNED_BYTE, tile.v);
        if (had < 0) this._point(held, plane, index, slot + 1);
        rows.set(index, { slot, rev: tile.rev, box: boxOf(tile.v) });
      }
      held.box = null;
    }

    _point(held, plane, index, value) {
      const { gl } = this;
      gl.bindTexture(gl.TEXTURE_2D, held.index);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, index, plane, 1, 1, gl.RED_INTEGER, gl.INT, new Int32Array([value]));
    }

    _grow(held, tiles) {
      const { gl } = this;
      const most = gl.getParameter(gl.MAX_ARRAY_TEXTURE_LAYERS);
      const depth = Math.min(most, Math.max(2, Math.ceil(tiles / 4), Math.ceil(held.depth * 1.5)));
      if (depth * 4 < tiles) throw new Error(`a segmentation of ${tiles} tiles doesn't fit this GPU`);
      if (held.pool) gl.deleteTexture(held.pool);
      held.pool = this._texture(gl.TEXTURE_2D_ARRAY);
      gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, held.isWide ? gl.R16UI : gl.R8UI, POOL, POOL, depth);
      held.depth = depth;
    }

    _takePalette(held, model, layer) {
      const { gl } = this;
      const size = Math.max(256, Math.ceil((model._lastSlot + 1) / 256) * 256);
      const data = new Uint8Array(size * 4);
      for (const s of model.segments) {
        if (s.visible && layer.slots.has(s.slot)) data.set([s.color[0], s.color[1], s.color[2], Math.round(255 * s.opacity)], s.slot * 4);
      }
      const colours = data.join();
      if (held.colours === colours) return;
      held.palette = this._texture(gl.TEXTURE_2D, held.palette);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 256, size / 256, 0, gl.RGBA, gl.UNSIGNED_BYTE, data);
      Object.assign(held, { colours, isShown: data.some((v, i) => i % 4 === 3 && v > 0) });
    }

    /** Where a stack of the layer has anything, as the shader's onGrid gives it: {min, max}, or null. */
    boxOf(held, stack) {
      if (!held.box) held.box = new Map();
      if (held.box.has(stack)) return held.box.get(stack);
      const min = [Infinity, Infinity, Infinity];
      const max = [-Infinity, -Infinity, -Infinity];
      const across = Math.ceil(stack.columns / TILE);
      stack.entries.forEach((e, i) => {
        const rows = held.rows.get(e.plane);
        if (e.plane < 0 || !rows || !rows.size) return;
        for (const [index, { box }] of rows) {
          const x = (index % across) * TILE - e.u;
          const y = Math.floor(index / across) * TILE - e.v;
          min[0] = Math.min(min[0], x + box[0] - 1);
          min[1] = Math.min(min[1], y + box[1] - 1);
          max[0] = Math.max(max[0], x + box[2] + 1);
          max[1] = Math.max(max[1], y + box[3] + 1);
        }
        min[2] = Math.min(min[2], stack.entries[Math.max(0, i - 1)].s);
        max[2] = Math.max(max[2], stack.entries[Math.min(stack.entries.length - 1, i + 1)].s);
      });
      const found = max[2] > min[2] ? { min, max } : null;
      held.box.set(stack, found);
      return found;
    }

    // ---- pictures to draw into ----

    _dropTarget({ framebuffer, texture, depth }) {
      const { gl } = this;
      gl.deleteFramebuffer(framebuffer);
      gl.deleteTexture(texture);
      if (depth) gl.deleteRenderbuffer(depth);
    }

    target(name, width, height, { format, withDepth = false }) {
      const { gl } = this;
      let held = this.targets[name];
      if (held && (held.width < width || held.height < height)) {
        this._dropTarget(held);
        held = null;
      }
      if (!held) {
        const size = { width: Math.ceil(width / 256) * 256, height: Math.ceil(height / 256) * 256 };
        gl.activeTexture(gl.TEXTURE0);
        held = { ...size, texture: this._texture(gl.TEXTURE_2D), framebuffer: gl.createFramebuffer(), depth: null };
        gl.texStorage2D(gl.TEXTURE_2D, 1, format, size.width, size.height);
        gl.bindFramebuffer(gl.FRAMEBUFFER, held.framebuffer);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, held.texture, 0);
        if (withDepth) {
          held.depth = gl.createRenderbuffer();
          gl.bindRenderbuffer(gl.RENDERBUFFER, held.depth);
          gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, size.width, size.height);
          gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, held.depth);
        }
        this.targets[name] = held;
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, held.framebuffer);
      return held;
    }

    /** The lookup's textures and numbers for a program that has LOOKUP_GLSL. */
    bind(u, held, stack, layer, matrix) {
      const { gl } = this;
      const put = (unit, target, texture, location) => {
        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(target, texture);
        gl.uniform1i(location, unit);
      };
      if (!held.pool) this._grow(held, 1); // a sampler needs a texture, even if every tile is one value
      put(0, gl.TEXTURE_2D_ARRAY, held.pool, u.uTiles);
      put(1, gl.TEXTURE_2D, held.index, u.uIndex);
      put(3, gl.TEXTURE_2D, held.palette, u.uPalette);
      gl.activeTexture(gl.TEXTURE0);
      bindGrid(gl, u, stack, matrix, 2);
      gl.uniform1i(u.uAcross, Math.ceil(stack.columns / TILE));
      gl.uniform1ui(u.uFraction, layer.fraction ? [...layer.slots][0] : 0);
    }
  }

  /** A stack's table (texture unit `unit`) and numbers for a program that has GRID_GLSL. */
  function bindGrid(gl, u, stack, matrix, unit) {
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, stack.table);
    gl.uniform1i(u.uTable, unit);
    gl.activeTexture(gl.TEXTURE0);
    gl.uniform1i(u.uEntries, stack.entries.length);
    gl.uniform1i(u.uBins, stack.bins);
    gl.uniform1f(u.uBinMm, stack.binMm);
    gl.uniform2i(u.uGridSize, stack.columns, stack.rows);
    gl.uniform3fv(u.uGridOrigin, stack.origin);
    gl.uniform3fv(u.uGridRow, stack.row);
    gl.uniform3fv(u.uGridColumn, stack.column);
    gl.uniform3fv(u.uGridNormal, stack.normal);
    gl.uniform2f(u.uGridSpacing, stack.spacing[1], stack.spacing[0]);
    gl.uniformMatrix4fv(u.uSegFromWorld, true, new Float32Array(matrix || [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]));
  }

  // Where a tile has anything: [x0, y0, x1, y1].
  function boxOf(v) {
    let [x0, y0, x1, y1] = [TILE, TILE, 0, 0];
    for (let y = 0; y < TILE; y++) {
      const from = y * TILE;
      let a = 0;
      while (a < TILE && !v[from + a]) a += 1;
      if (a === TILE) continue;
      let b = TILE;
      while (!v[from + b - 1]) b -= 1;
      x0 = Math.min(x0, a);
      x1 = Math.max(x1, b);
      y0 = Math.min(y0, y);
      y1 = y + 1;
    }
    return [x0, y0, x1, y1];
  }

  // The layers to draw, each with its textures: fn(held, stack, layer, matrix).
  function eachStack(textures, items, fn) {
    for (const { model, matrix = null, known = [], without = null } of items) {
      if (model.isSurfaces) continue; // gpu-surfaces.js
      for (const layer of model.layers) {
        if (!layer.planes.size) continue;
        const held = textures.take(model, layer, known, without);
        if (!held.isShown) continue;
        for (const stack of held.stacks) fn(held, stack, layer, matrix);
      }
    }
  }

  const over = (gl) => {
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  };

  // A picture of `target` over the pane.
  function laidOver(textures, picture, width, height) {
    const { gl } = textures;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, width, height);
    over(gl);
    const u = textures.program("copy", COPY_FS, ["uPicture"]);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, picture.texture);
    gl.uniform1i(u.uPicture, 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  // A pane without its segments is better than none; said once.
  let isTold = false;
  function guarded(renderer, fn) {
    const { gl } = renderer;
    try {
      fn(SegmentTextures.of(renderer));
    } catch (error) {
      if (!isTold) console.warn("[viewer] the segments could not be drawn in this plane or volume", error);
      isTold = true;
    } finally {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.bindVertexArray(null);
      gl.blendEquation(gl.FUNC_ADD);
      gl.disable(gl.BLEND);
      gl.disable(gl.DEPTH_TEST);
      gl.activeTexture(gl.TEXTURE0);
    }
  }

  /** Over the plane that was just drawn with `params` (GpuVolumeRenderer.drawPlane). */
  DV.GpuVolumeRenderer.prototype._drawSegmentsOnPlane = function (params) {
    const { items, maps = [], style } = params.segments;
    if (!items.length && !maps.length) return;
    guarded(this, (textures) => {
      const { gl, canvas } = this;
      const { width, height } = canvas;
      const spacing = DV.gpuPlaneSpacing(canvas, params);
      const slab = params.slabThicknessMm > 0 ? params.slabThicknessMm : 0;
      const line = Math.min(2 * (MAX_LINE - 1), (style.width * width) / (params.viewWidth || width));
      if (maps.length) DV.drawMapsOnPlane(textures, maps, { ...params, spacing, slab, width, height }); // gpu-maps.js, under the segments
      eachStack(textures, items, (held, stack, layer, matrix) => {
        // Which segment each pixel of the pane is of.
        const labels = textures.target("labels", width, height, { format: gl.RG16UI });
        gl.viewport(0, 0, width, height);
        gl.disable(gl.BLEND);
        gl.disable(gl.DEPTH_TEST);
        let u = textures.program("labels", LABEL_FS, LABEL_UNIFORMS);
        textures.bind(u, held, stack, layer, matrix);
        gl.uniform2f(u.uCanvasSize, width, height);
        gl.uniform3fv(u.uPlaneOrigin, params.origin);
        gl.uniform3fv(u.uPlaneRowDir, DV.normalize3(params.rowDir));
        gl.uniform3fv(u.uPlaneColDir, DV.normalize3(params.colDir));
        gl.uniform2fv(u.uPlaneSpacingMm, spacing);
        const step = Math.max(0.05, Math.min(...stack.spacing) * 0.7);
        const samples = slab ? Math.max(2, Math.min(MAX_SAMPLES, Math.ceil(slab / step) + 1)) : 1;
        gl.uniform1i(u.uSlabSamples, samples);
        gl.uniform1f(u.uSlabStepMm, samples > 1 ? slab / (samples - 1) : 0);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        // The fill and the outline of that.
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.viewport(0, 0, width, height);
        over(gl);
        u = textures.program("paint", PAINT_FS, PAINT_UNIFORMS);
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, held.palette);
        gl.uniform1i(u.uPalette, 1);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, labels.texture);
        gl.uniform1i(u.uLabels, 0);
        gl.uniform2i(u.uSize, width, height);
        gl.uniform1f(u.uFill, style.mode === "outline" ? 0 : style.opacity);
        gl.uniform1f(u.uLine, style.mode === "fill" ? 0 : line);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      });
      DV.drawSurfacesOnPlane(textures, items, {
        plane: { origin: params.origin, rowDir: DV.normalize3(params.rowDir), colDir: DV.normalize3(params.colDir), spacing, width, height }, line, show: (picture) => laidOver(textures, picture, width, height),
      });
    });
  };

  /** Over the volume that was just drawn (GpuVolumeRenderer.drawVolume), or instead of it. */
  DV.GpuVolumeRenderer.prototype._drawSegmentsInVolume = function (params, renderScale) {
    const { items, maps = [], only } = params.segments;
    guarded(this, (textures) => {
      const { gl } = this;
      const { width, height } = DV.gpuScaledSize(this.canvas, renderScale);
      if (only) {
        gl.clearColor(0, 0, 0, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
      }
      if (!items.length && !maps.length) return;
      const meta = this.volumeMeta;
      const spacing = DV.gpuPlaneSpacing(this.canvas, params)[0] / renderScale;
      const rowDir = DV.normalize3(params.rowDir);
      const colDir = DV.normalize3(params.colDir);
      const reach = segmentReach(params.origin, meta);
      // The camera, the depth's range, the crop box and the clip plane, for a program.
      const put = (u) => {
        gl.uniform2f(u.uCanvasSize, width, height);
        gl.uniform3fv(u.uPlaneOrigin, params.origin);
        gl.uniform3fv(u.uPlaneRowDir, rowDir);
        gl.uniform3fv(u.uPlaneColDir, colDir);
        gl.uniform1f(u.uPlaneSpacingMm, spacing);
        gl.uniform2f(u.uNearFar, -reach, reach);
        gl.uniform3fv(u.uVolumeOrigin, meta.origin);
        gl.uniform3fv(u.uVolumeRow, meta.rowDir);
        gl.uniform3fv(u.uVolumeColumn, meta.colDir);
        gl.uniform3fv(u.uVolumeNormal, meta.normalDir);
        gl.uniform3f(u.uVolumeSpacing, meta.colSpacingMm, meta.rowSpacingMm, Math.max(meta.sliceSpacingMm || 0, 1e-6));
        gl.uniform3f(u.uVolumeDims, meta.width, meta.height, meta.depth);
        // An uncropped side has no end: a segment can reach beyond the volume.
        gl.uniform3fv(u.uCropMin, (params.cropMin || [0, 0, 0]).map((v) => (v <= 0 ? -10 : v)));
        gl.uniform3fv(u.uCropMax, (params.cropMax || [1, 1, 1]).map((v) => (v >= 1 ? 11 : v)));
        const clip = params.clipPlane && Array.isArray(params.clipPlane.point) && Array.isArray(params.clipPlane.normal) ? params.clipPlane : null;
        gl.uniform1i(u.uClipEnabled, clip ? 1 : 0);
        gl.uniform3fv(u.uClipPoint, clip ? clip.point : [0, 0, 0]);
        gl.uniform3fv(u.uClipNormal, clip ? DV.normalize3(clip.normal) : [0, 0, 1]);
      };
      if (maps.length) {
        gl.viewport(0, 0, width, height);
        DV.drawMapsInVolume(textures, maps, { put, isQuick: renderScale < 1 });
      }
      if (!items.length) return;
      const picture = textures.target("solids", width, height, { format: gl.RGBA8, withDepth: true });
      gl.viewport(0, 0, width, height);
      gl.disable(gl.BLEND);
      gl.clearColor(0, 0, 0, 0);
      gl.clearDepth(1);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      gl.enable(gl.DEPTH_TEST);
      gl.depthFunc(gl.LESS);
      eachStack(textures, items, (held, stack, layer, matrix) => {
        const box = textures.boxOf(held, stack);
        if (!box) return;
        const u = textures.program("rays", RAY_FS, RAY_UNIFORMS);
        textures.bind(u, held, stack, layer, matrix);
        put(u);
        gl.uniform1f(u.uStepMm, Math.max(0.05, Math.min(...stack.spacing, stackStep(stack)) * (renderScale < 1 ? 0.9 : 0.6)));
        gl.uniform3fv(u.uBoxMin, box.min);
        gl.uniform3fv(u.uBoxMax, box.max);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      });
      DV.drawSurfacesInVolume(textures, items, { put, pixelRatio: (renderScale * this.canvas.width) / (params.viewWidth || this.canvas.width) });
      gl.disable(gl.DEPTH_TEST);
      laidOver(textures, picture, width, height);
    });
  };

  function stackStep({ entries }) {
    let least = Infinity;
    for (let i = 1; i < entries.length; i++) least = Math.min(least, entries[i].s - entries[i - 1].s);
    return least;
  }

  // How far along the rays anything of the volume can be, twice over, from the camera's plane: the depth's range.
  function segmentReach(origin, meta) {
    const size = [meta.width * meta.colSpacingMm, meta.height * meta.rowSpacingMm, meta.depth * (meta.sliceSpacingMm || 1)];
    return 2 * (Math.hypot(...size) + Math.hypot(...minus(origin, meta.origin)));
  }

  DV.segmentStacksOf = stacksOf;
  DV.segmentGpu = { GRID_GLSL, GRID_UNIFORMS, VIEW_GLSL, VIEW_UNIFORMS, MAX_SAMPLES, MAX_STEPS, bindGrid, over, stackStep };

  /** Frees the textures of segmentations that aren't there any more, in the context that `renderer` draws with. */
  DV.pruneSegmentTextures = (renderer, isHeld) => {
    if (!renderer || renderer.disposed || !renderer.gl) return;
    const held = contexts.get(renderer.gl);
    if (held) held.prune(isHeld);
  };

  /** What of a parametric map's planes `renderer`'s context has: a Set of them. */
  DV.mapPlanesOnGpu = (renderer, record) => {
    const held = renderer && !renderer.disposed && renderer.gl && contexts.get(renderer.gl);
    const map = held && held.epoch === renderer._contextEpoch() ? held.maps.get(`${record.id}/${record.at}`) : null;
    return map && map.model === record.model ? map.there : new Set();
  };

  /** What the segments take on the GPU of `renderer`'s context, in bytes. */
  DV.segmentTextureBytes = (renderer) => (renderer && renderer.gl && contexts.has(renderer.gl) ? contexts.get(renderer.gl).bytes : 0);

  if (typeof module !== "undefined" && module.exports) module.exports = { stacksOf, tableOf, boxOf, SegmentTextures };
})((globalThis.DV = globalThis.DV || {}));

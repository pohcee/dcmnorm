/**
 * Parametric maps over an MPR plane and in 3D: gpu-segments.js calls these before it draws the segments. As the masks, the values aren't
 * resampled into the pane's volume: they stay on their own grid, and the shader looks up which pixel of which plane a position is in.
 *
 * params.segments.maps [{record, map, style, matrix | null, known, volume}], the first the lowest
 *   matrix, known   as the segments have them
 *   volume          Map(plane -> {values, width, height}): what is read. It grows while the map is on its way; what the GPU has isn't needed again
 *
 *   plane   a pixel of the map is one block, unless "Smooth" is on: then what is between the values around it. In a slab the value nearest to its middle
 *   3D      the highest value along each ray; of a map around zero the one that is farthest from it. The lower half of the range fades out
 *
 *   DV.mapStacks(item)                          the planes of an item as segmentStacksOf has them, those that the map has
 *   DV.mapValueInPlane(item, {point, normal, slab})   the value that the plane shows at a patient position, as ParametricMapStore.valueAt says it
 */
(function (DV) {
  "use strict";
  const { GRID_GLSL, GRID_UNIFORMS, VIEW_GLSL, VIEW_UNIFORMS, MAX_SAMPLES, MAX_STEPS, bindGrid, over, stackStep } = DV.segmentGpu;
  const NONE = -3.4e38; // in the texture: there is no value. A driver may take NaN for a number
  const COLORS = 256;

  const VALUE_UNIFORMS = [...GRID_UNIFORMS, "uValues", "uColors", "uRange", "uOpacity", "uBelow", "uSmooth"];
  const VALUE_GLSL = `${GRID_GLSL}
uniform highp sampler2DArray uValues; // a layer for each plane
uniform sampler2D uColors;
uniform vec2 uRange;
uniform float uOpacity;
uniform bool uBelow;
uniform bool uSmooth;

float valueAt(ivec2 p, int plane) {
  if (plane < 0 || p.x < 0 || p.y < 0 || p.x >= uGridSize.x || p.y >= uGridSize.y) return ${NONE.toExponential()};
  return texelFetch(uValues, ivec3(p, plane), 0).r;
}

bool isValue(float v) {
  return v > -3.3e38;
}

// The value at a position; false: there is none.
bool mapAt(vec3 g, out float value) {
  vec4 a; vec4 b; float t;
  value = 0.0;
  if (!planesAt(g.z, a, b, t)) return false;
  vec4 e = t < 0.5 ? a : b;
  value = valueAt(ivec2(floor(g.xy + e.yz)), int(e.w));
  if (!isValue(value)) return false;
  if (!uSmooth) return true;
  float sum = 0.0;
  float weight = 0.0;
  for (int n = 0; n < 2; n++) {
    vec4 e = n == 0 ? a : b;
    vec2 c = g.xy + e.yz - 0.5;
    vec2 low = floor(c);
    vec2 f = c - low;
    for (int i = 0; i < 4; i++) {
      ivec2 off = ivec2(i & 1, i >> 1);
      float v = valueAt(ivec2(low) + off, int(e.w));
      if (!isValue(v)) continue;
      float w = (n == 0 ? 1.0 - t : t) * (off.x == 1 ? f.x : 1.0 - f.x) * (off.y == 1 ? f.y : 1.0 - f.y);
      sum += w * v;
      weight += w;
    }
  }
  if (weight > 0.0) value = sum / weight;
  return true;
}

vec3 colorOf(float value) {
  float at = (value - uRange.x) / (uRange.y - uRange.x);
  return texelFetch(uColors, ivec2(clamp(int(floor(at * ${COLORS}.0)), 0, ${COLORS - 1}), 0), 0).rgb;
}
`;

  const PLANE_UNIFORMS = [...VALUE_UNIFORMS, "uCanvasSize", "uPlaneOrigin", "uPlaneRowDir", "uPlaneColDir", "uPlaneSpacingMm", "uSlabSamples", "uSlabStepMm"];
  const PLANE_FS = `#version 300 es
precision highp float;
precision highp int;
${VALUE_GLSL}
uniform vec2 uCanvasSize;
uniform vec3 uPlaneOrigin;
uniform vec3 uPlaneRowDir;
uniform vec3 uPlaneColDir;
uniform vec2 uPlaneSpacingMm;
uniform int uSlabSamples; // an odd number
uniform float uSlabStepMm;
out vec4 fragColor; // premultiplied

void main() {
  float col = gl_FragCoord.x;
  float row = uCanvasSize.y - gl_FragCoord.y;
  vec3 world = uPlaneOrigin
    + uPlaneRowDir * (col - uCanvasSize.x * 0.5) * uPlaneSpacingMm.x
    + uPlaneColDir * (row - uCanvasSize.y * 0.5) * uPlaneSpacingMm.y;
  vec3 normal = normalize(cross(uPlaneRowDir, uPlaneColDir));
  float value = 0.0;
  bool found = false;
  for (int i = 0; i < ${MAX_SAMPLES + 1}; i++) {
    if (i >= uSlabSamples) break;
    // From the middle outwards: 0, 1, -1, 2, -2 ... steps.
    float away = ((i & 1) == 1 ? 1.0 : -1.0) * float((i + 1) / 2);
    found = mapAt(onGrid(world + normal * away * uSlabStepMm), value);
    if (found) break;
  }
  if (!found || (value <= uRange.x && !uBelow)) discard;
  fragColor = vec4(colorOf(value) * uOpacity, uOpacity);
}
`;

  const RAY_UNIFORMS = [...VALUE_UNIFORMS, ...VIEW_UNIFORMS, "uStepMm", "uBoxMin", "uBoxMax", "uIsSigned"];
  const RAY_FS = `#version 300 es
precision highp float;
precision highp int;
${VALUE_GLSL}
${VIEW_GLSL}
uniform float uStepMm;
uniform vec3 uBoxMin;
uniform vec3 uBoxMax;
uniform bool uIsSigned; // a range around zero
out vec4 fragColor;

void main() {
  vec3 start; vec3 dir; float tNear; float tFar;
  if (!rayAt(uBoxMin, uBoxMax, start, dir, tNear, tFar)) discard;
  float best = 0.0;
  float most = -3.3e38;
  float stepMm = max(uStepMm, (tFar - tNear) / ${MAX_STEPS - 1}.0);
  float t = tNear + stepMm * 0.01;
  for (int i = 0; i < ${MAX_STEPS}; i++) {
    if (t > tFar) break;
    float value;
    if (mapAt(start + dir * t, value)) {
      float size = uIsSigned ? abs(value) : value;
      if (size > most) { most = size; best = value; }
    }
    t += stepMm;
  }
  if (!isValue(most)) discard;
  float share = uIsSigned ? abs(best) / max(abs(uRange.x), abs(uRange.y)) : (best - uRange.x) / (uRange.y - uRange.x);
  if (share <= 0.0) discard;
  float a = uOpacity * min(1.0, 2.0 * share);
  fragColor = vec4(colorOf(best) * a, a);
}
`;

  // ---- where it is ----

  /** Those planes of the map's grid that the shown map has, in stacks. */
  function mapStacks({ record, known, without = null }) {
    const held = record.stacks;
    if (held && held.model === record.model && held.at === record.at && held.known === known.length && held.without === without) return held.list;
    const { grid } = record.model;
    const has = record.frames[record.at];
    // A plane that the map lacks is a gap in it, as slices without anything are in a segment.
    const planes = grid.planes.map((p, i) => (has.has(i) && !(without && without.has(i)) ? p : { ...p, geometry: null }));
    const list = DV.segmentStacksOf({ ...grid, planes }, known);
    record.stacks = { model: record.model, at: record.at, known: known.length, without, list };
    return list;
  }

  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const stepOf = (stack) => Math.max(0.05, Math.min(...stack.spacing) * 0.7);
  // How many samples a slab has on each side of its middle one, and how far apart.
  function slabOf(stack, slab) {
    if (!(slab > 0)) return { sides: 0, step: 0 };
    const sides = Math.max(1, Math.min(MAX_SAMPLES / 2, Math.ceil(slab / 2 / stepOf(stack))));
    return { sides, step: slab / 2 / sides };
  }

  // The plane and the pixel position (from the corner) of a point: what the shader's mapAt takes, or null.
  function pixelAt(stack, point) {
    const { entries } = stack;
    const d = point.map((v, i) => v - stack.origin[i]);
    const s = dot(d, stack.normal);
    if (s < entries[0].s || s >= entries[entries.length - 1].s) return null;
    let [low, high] = [0, entries.length - 1];
    while (high - low > 1) {
      const middle = (low + high) >> 1;
      if (entries[middle].s <= s) low = middle;
      else high = middle;
    }
    const e = s - entries[low].s < (entries[high].s - entries[low].s) / 2 ? entries[low] : entries[high];
    return e.plane < 0 ? null : { plane: e.plane, at: [dot(d, stack.row) / stack.spacing[1] + e.u, dot(d, stack.column) / stack.spacing[0] + e.v] };
  }

  function mapValueInPlane(item, { point, normal, slab = 0 }) {
    const { record, matrix } = item;
    const turned = (v, w) => (matrix ? [0, 4, 8].map((r) => matrix[r] * v[0] + matrix[r + 1] * v[1] + matrix[r + 2] * v[2] + matrix[r + 3] * w) : v);
    const [p, n] = [turned(point, 1), turned(normal, 0)];
    let value = null;
    // The last stack is drawn over the others.
    for (const stack of mapStacks(item)) {
      const { sides, step } = slabOf(stack, slab);
      for (let i = 0; i <= 2 * sides; i++) {
        const away = (i & 1 ? 1 : -1) * ((i + 1) >> 1) * step;
        const found = pixelAt(stack, p.map((v, k) => v + n[k] * away));
        const here = found ? DV.parametricMaps.valueAt(record, found.plane, found.at) : null;
        if (here === null) continue;
        value = here;
        break;
      }
    }
    return value;
  }

  // ---- on the GPU ----

  const keyOf = (record) => `${record.id}/${record.at}`;

  function take(textures, item) {
    const { gl } = textures;
    const { record, style, volume } = item;
    const key = keyOf(record);
    let held = textures.maps.get(key);
    if (held && held.model !== record.model) {
      textures.dropMap(key);
      held = null;
    }
    const { rows, columns } = record.size;
    const { planes } = record.model.grid;
    if (!held) {
      // The other maps of the file make room.
      for (const other of [...textures.maps.keys()]) if (other.startsWith(`${record.id}/`)) textures.dropMap(other);
      const most = gl.getParameter(gl.MAX_ARRAY_TEXTURE_LAYERS);
      const side = gl.getParameter(gl.MAX_TEXTURE_SIZE);
      if (planes.length > most || rows > side || columns > side) throw new Error(`a map of ${columns} x ${rows} x ${planes.length} values doesn't fit this GPU`);
      held = { model: record.model, values: textures._texture(gl.TEXTURE_2D_ARRAY), colors: null, colored: "", stacks: [], of: null, there: new Set(), bytes: rows * columns * planes.length * 4 };
      gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.R32F, columns, rows, planes.length);
      textures.maps.set(key, held);
    }
    const stacks = mapStacks(item);
    if (held.of !== stacks) {
      for (const s of held.stacks) gl.deleteTexture(s.table);
      held.stacks = stacks.map((stack) => textures.tabled(stack));
      held.of = stacks;
    }
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    let isBound = false;
    for (const [plane, { values }] of volume) {
      if (held.there.has(plane)) continue;
      if (!isBound) gl.bindTexture(gl.TEXTURE_2D_ARRAY, held.values);
      isBound = true;
      gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, plane, columns, rows, 1, gl.RED, gl.FLOAT, values.map((v) => (v === v ? v : NONE)));
      held.there.add(plane);
    }
    const colors = DV.parametricMaps.colormapOf(record, style);
    if (held.colored !== colors) {
      held.colors = textures._texture(gl.TEXTURE_2D, held.colors);
      const table = DV.cmBuildLookupTable(colors);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, COLORS, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(table.buffer, table.byteOffset, COLORS * 4));
      held.colored = colors;
    }
    return held;
  }

  // Planes that aren't here yet are only not to be drawn: a texture begins as zeros, which are values.
  function stacksThere(held) {
    if (held.isWhole) return held.stacks;
    held.isWhole = held.stacks.every((s) => s.entries.every((e) => e.plane < 0 || held.there.has(e.plane)));
    return held.isWhole ? held.stacks : null;
  }

  function bind(textures, u, held, stack, { style, matrix }) {
    const { gl } = textures;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, held.values);
    gl.uniform1i(u.uValues, 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, held.colors);
    gl.uniform1i(u.uColors, 1);
    bindGrid(gl, u, stack, matrix, 2);
    gl.uniform2f(u.uRange, style.low, style.high);
    gl.uniform1f(u.uOpacity, style.opacity);
    gl.uniform1i(u.uBelow, style.below ? 1 : 0);
    gl.uniform1i(u.uSmooth, style.smooth ? 1 : 0);
  }

  function each(textures, maps, draw) {
    const { gl } = textures;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.disable(gl.DEPTH_TEST);
    over(gl);
    for (const item of maps) {
      if (!item.style || item.style.opacity <= 0) continue;
      gl.activeTexture(gl.TEXTURE0);
      const held = take(textures, item);
      for (const stack of stacksThere(held) || []) draw(held, stack, item);
    }
    gl.disable(gl.BLEND);
  }

  function drawMapsOnPlane(textures, maps, { origin, rowDir, colDir, spacing, slab, width, height }) {
    const { gl } = textures;
    gl.viewport(0, 0, width, height);
    each(textures, maps, (held, stack, item) => {
      const u = textures.program("maps", PLANE_FS, PLANE_UNIFORMS);
      bind(textures, u, held, stack, item);
      gl.uniform2f(u.uCanvasSize, width, height);
      gl.uniform3fv(u.uPlaneOrigin, origin);
      gl.uniform3fv(u.uPlaneRowDir, DV.normalize3(rowDir));
      gl.uniform3fv(u.uPlaneColDir, DV.normalize3(colDir));
      gl.uniform2fv(u.uPlaneSpacingMm, spacing);
      const { sides, step } = slabOf(stack, slab);
      gl.uniform1i(u.uSlabSamples, 2 * sides + 1);
      gl.uniform1f(u.uSlabStepMm, step);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    });
  }

  function drawMapsInVolume(textures, maps, { put, isQuick }) {
    const { gl } = textures;
    each(textures, maps, (held, stack, item) => {
      const u = textures.program("map rays", RAY_FS, RAY_UNIFORMS);
      bind(textures, u, held, stack, item);
      put(u);
      const { entries } = stack;
      const [us, vs] = [entries.map((e) => e.u), entries.map((e) => e.v)];
      gl.uniform1f(u.uStepMm, Math.max(0.05, Math.min(...stack.spacing, stackStep(stack)) * (isQuick ? 0.9 : 0.6)));
      gl.uniform3f(u.uBoxMin, -Math.max(...us), -Math.max(...vs), entries[0].s);
      gl.uniform3f(u.uBoxMax, stack.columns - Math.min(...us), stack.rows - Math.min(...vs), entries[entries.length - 1].s);
      gl.uniform1i(u.uIsSigned, item.style.low < 0 && item.style.high > 0 ? 1 : 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    });
  }

  Object.assign(DV, { drawMapsOnPlane, drawMapsInVolume, mapStacks, mapValueInPlane });
  if (typeof module !== "undefined" && module.exports) module.exports = { pixelAt, slabOf };
})((globalThis.DV = globalThis.DV || {}));

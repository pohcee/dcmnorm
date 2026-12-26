/**
 * Fusion and colour maps on the GPU plane: GpuVolumeRenderer.drawPlane with `params.fusion` draws through this
 * file's program instead of the plain MPR one (VOLUME_PLANE_FS, gpu-volume-renderer.js, unchanged). Same plane, same
 * slab, same base window as drawPlane, plus:
 *  - the base layer through a colour map (colormaps.js lookup table) instead of grayscale, when the pane has one;
 *  - an overlay layer: a second R16F volume (another series: PET / SPECT / MR / CT) sampled at
 *    `matrix * p` for every base patient point p (matrix = the overlay frame <- base frame, the `inverse` of
 *    registration's fusionTransform; identity within one frame of reference), windowed with its own window, through its
 *    own colour map, blended over the base with its opacity; values at or below the window's low edge left out when
 *    `transparentBelow` (PET: no uptake shows the CT).
 *
 * The overlay's volume lives in a second GpuVolumeRenderer of the pane (fusion.js PaneFusion), on the window's shared
 * WebGL2 context and in its texture registry under the series' own key, so a PET also open in another pane is not
 * uploaded twice. Only the shared context can sample two renderers' textures in one draw: with one context per pane
 * (`?gpuShared=0`) PaneFusion offers no overlay (a colour map on the pane's own series still works).
 *
 * params.fusion: {
 *   base: { lut: Uint8Array | null, lutKey },            // null lut = grayscale (the plain look)
 *   overlay: null | { renderer, matrix (16, row-major), lut, lutKey, windowLow, windowWidth, opacity 0..1, transparentBelow }
 * }
 * The overlay is read from `renderer` at draw time (volumeTexture / volumeMeta), so a released or lost overlay just
 * draws the base, and redrawLast (Save Image) repeats the same layers.
 */
(function (DV) {
const FUSION_PLANE_UNIFORM_NAMES = [
  "uVolume", "uVolumeDims", "uValueScale", "uNearest", "uCanvasSize",
  "uOrigin", "uRowVector", "uColVector", "uSliceNormal", "uRowSpacingMm", "uColSpacingMm", "uSliceSpacingMm",
  "uPlaneOrigin", "uPlaneRowDir", "uPlaneColDir", "uPlaneSpacingMm",
  "uWindowCenter", "uWindowWidth", "uInvert", "uSlabSamples", "uSlabStepMm", "uSlabProjection",
  "uBaseLut", "uBaseColormap",
  "uOverlayOn", "uOverlay", "uOverlayDims", "uOverlayValueScale", "uOverlayOrigin", "uOverlayRowVector", "uOverlayColVector",
  "uOverlaySliceNormal", "uOverlaySpacingMm", "uOverlayFromBase", "uOverlayLut", "uOverlayLow", "uOverlayWidth",
  "uOverlayOpacity", "uOverlayClipBelow",
];

const FUSION_MAX_SLAB_SAMPLES = 128; // GpuVolumeRenderer.MAX_SLAB_SAMPLES

const FUSION_PLANE_FS = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler3D;

uniform sampler3D uVolume;
uniform ivec3 uVolumeDims;
uniform float uValueScale;
uniform bool uNearest;
uniform vec2 uCanvasSize;
uniform vec3 uOrigin;
uniform vec3 uRowVector;
uniform vec3 uColVector;
uniform vec3 uSliceNormal;
uniform float uRowSpacingMm;
uniform float uColSpacingMm;
uniform float uSliceSpacingMm;
uniform vec3 uPlaneOrigin;
uniform vec3 uPlaneRowDir;
uniform vec3 uPlaneColDir;
uniform vec2 uPlaneSpacingMm;
uniform float uWindowCenter;
uniform float uWindowWidth;
uniform bool uInvert;
uniform int uSlabSamples;
uniform float uSlabStepMm;
uniform int uSlabProjection; // 0=mip 1=minip 2=average

uniform sampler2D uBaseLut;
uniform bool uBaseColormap;

uniform bool uOverlayOn;
uniform sampler3D uOverlay;
uniform ivec3 uOverlayDims;
uniform float uOverlayValueScale;
uniform vec3 uOverlayOrigin;
uniform vec3 uOverlayRowVector;
uniform vec3 uOverlayColVector;
uniform vec3 uOverlaySliceNormal;
uniform vec3 uOverlaySpacingMm; // column, row, slice spacing
uniform mat4 uOverlayFromBase;  // overlay patient mm <- base patient mm
uniform sampler2D uOverlayLut;
uniform float uOverlayLow;
uniform float uOverlayWidth;
uniform float uOverlayOpacity;
uniform bool uOverlayClipBelow;

out vec4 fragColor;

float applyVoiWindow(float physicalValue, float center, float width, bool invert) {
  float mapped = width < 0.0 // see gpuWindowWidth
    ? (physicalValue - center) / -width + 0.5
    : (physicalValue - (center - 0.5)) / max(width - 1.0, 1.0) + 0.5;
  mapped = clamp(mapped, 0.0, 1.0);
  return invert ? 1.0 - mapped : mapped;
}

float sampleBase(vec3 texelPos) {
  if (uNearest) {
    ivec3 nearest = clamp(ivec3(floor(texelPos + 0.5)), ivec3(0), uVolumeDims - ivec3(1));
    return texelFetch(uVolume, nearest, 0).r;
  }
  return texture(uVolume, (texelPos + 0.5) / vec3(uVolumeDims)).r;
}

vec3 baseTexel(vec3 world) {
  vec3 delta = world - uOrigin;
  return vec3(dot(delta, uRowVector) / uColSpacingMm, dot(delta, uColVector) / uRowSpacingMm, dot(delta, uSliceNormal) / max(uSliceSpacingMm, 1e-6));
}

vec3 overlayTexel(vec3 baseWorld) {
  vec3 delta = (uOverlayFromBase * vec4(baseWorld, 1.0)).xyz - uOverlayOrigin;
  return vec3(dot(delta, uOverlayRowVector) / uOverlaySpacingMm.x, dot(delta, uOverlayColVector) / uOverlaySpacingMm.y,
    dot(delta, uOverlaySliceNormal) / max(uOverlaySpacingMm.z, 1e-6));
}

// Each layer ends where its own outermost voxels do, as the plain plane shader's.
bool inside(vec3 p, ivec3 dims) {
  const float margin = ${DV.GPU_VOLUME_EDGE};
  return p.x >= -margin && p.x <= float(dims.x - 1) + margin
      && p.y >= -margin && p.y <= float(dims.y - 1) + margin
      && p.z >= -margin && p.z <= float(dims.z - 1) + margin;
}

vec3 lookup(sampler2D table, float t) {
  float n = float(textureSize(table, 0).x);
  return texture(table, vec2((clamp(t, 0.0, 1.0) * (n - 1.0) + 0.5) / n, 0.5)).rgb;
}

void main() {
  vec2 fragXY = gl_FragCoord.xy;
  float col = fragXY.x;
  float row = uCanvasSize.y - fragXY.y;
  vec3 rowDir = normalize(uPlaneRowDir);
  vec3 colDir = normalize(uPlaneColDir);
  vec3 planeNormal = normalize(cross(rowDir, colDir));
  vec3 world = uPlaneOrigin
    + rowDir * (col - uCanvasSize.x * 0.5) * uPlaneSpacingMm.x
    + colDir * (row - uCanvasSize.y * 0.5) * uPlaneSpacingMm.y;

  // Both layers project the same slab (thin plane = one sample) along the plane's normal, each skipping its own
  // out-of-volume samples.
  int samples = max(uSlabSamples, 1);
  float halfSpanMm = uSlabStepMm * float(samples - 1) * 0.5;
  float bMin = 1e30; float bMax = -1e30; float bSum = 0.0; int bCount = 0;
  float oMin = 1e30; float oMax = -1e30; float oSum = 0.0; int oCount = 0;
  for (int i = 0; i < ${FUSION_MAX_SLAB_SAMPLES}; i++) {
    if (i >= samples) break;
    vec3 p = world + planeNormal * (-halfSpanMm + uSlabStepMm * float(i));
    vec3 bt = baseTexel(p);
    if (inside(bt, uVolumeDims)) {
      float v = sampleBase(bt);
      bMin = min(bMin, v); bMax = max(bMax, v); bSum += v; bCount += 1;
    }
    if (uOverlayOn) {
      vec3 ot = overlayTexel(p);
      if (inside(ot, uOverlayDims)) {
        float v = texture(uOverlay, (ot + 0.5) / vec3(uOverlayDims)).r;
        oMin = min(oMin, v); oMax = max(oMax, v); oSum += v; oCount += 1;
      }
    }
  }

  vec3 color = vec3(0.0);
  if (bCount > 0) {
    float value = uSlabProjection == 1 ? bMin : (uSlabProjection == 2 ? bSum / float(bCount) : bMax);
    float t = applyVoiWindow(value * uValueScale, uWindowCenter, uWindowWidth, uInvert);
    color = uBaseColormap ? lookup(uBaseLut, t) : vec3(t);
  }
  if (oCount > 0) {
    float value = (uSlabProjection == 1 ? oMin : (uSlabProjection == 2 ? oSum / float(oCount) : oMax)) * uOverlayValueScale;
    if (!(uOverlayClipBelow && value <= uOverlayLow)) {
      float t = (value - uOverlayLow) / max(uOverlayWidth, 1e-6);
      color = mix(color, lookup(uOverlayLut, t), clamp(uOverlayOpacity, 0.0, 1.0));
    }
  }
  fragColor = vec4(color, 1.0);
}
`;

// The fusion program, compiled on first use and kept with the context's programs like the ray caster (one per window
// on the shared context; a restored context has a new programs object and compiles it again).
DV.GpuVolumeRenderer.prototype._ensureFusionProgram = function () {
  const holder = this._shared ? this._shared.programs : this;
  if (!holder.fusionPlaneProgram) {
    const program = DV.gpuCompileProgram(this.gl, DV.FULLSCREEN_TRIANGLE_VS, FUSION_PLANE_FS);
    holder.fusionPlaneProgram = { program, uniforms: DV.gpuCollectUniformLocations(this.gl, program, FUSION_PLANE_UNIFORM_NAMES) };
  }
  return holder.fusionPlaneProgram;
};

// A layer's lookup texture (RGBA8 N x 1, LINEAR), uploaded again when its key changes or the context was lost since.
DV.GpuVolumeRenderer.prototype._ensureFusionLut = function (slot, table, key) {
  const gl = this.gl;
  if (!this._fusionLuts) this._fusionLuts = {};
  const epoch = this._contextEpoch();
  const wanted = table ? key || `lut:${table.length}` : "gray";
  let held = this._fusionLuts[slot];
  if (held && held.epoch !== epoch) held = this._fusionLuts[slot] = null; // a lost context took the texture
  if (held && held.key === wanted) return held.texture;
  const texture = held ? held.texture : gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  const data = table || new Uint8Array([0, 0, 0, 255, 255, 255, 255, 255]);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, data.length / 4, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, data);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  this._fusionLuts[slot] = { texture, key: wanted, epoch };
  return texture;
};

// Frees the lookup textures (PaneFusion.stop, and before dispose): 2 x 1 KB per pane, but a pane may fuse many times.
DV.GpuVolumeRenderer.prototype.releaseFusionResources = function () {
  const luts = this._fusionLuts;
  this._fusionLuts = null;
  if (!luts || !this.gl || (this._shared && this._shared.lost)) return;
  const epoch = this._contextEpoch();
  for (const held of Object.values(luts)) if (held && held.epoch === epoch) this.gl.deleteTexture(held.texture);
};

// The overlay renderer's volume when it can be sampled in this renderer's draw: same live context, a volume resident.
function gpuFusionOverlayVolume(renderer, overlay) {
  const source = overlay && overlay.renderer;
  if (!source || source === renderer || source.disposed || !source.volumeTexture || !source.volumeMeta) return null;
  if (source.gl !== renderer.gl) return null; // one context per pane: another context's texture is not usable here
  return { texture: source.volumeTexture, meta: source.volumeMeta };
}

DV.GpuVolumeRenderer.prototype._drawFusedPlane = function (params) {
  const gl = this.gl;
  if (!this.volumeTexture || !this.volumeMeta) throw new Error("drawPlane called before uploadVolumeTexture");
  if (!this._beginDraw()) return;
  this._lastDraw = { method: "drawPlane", params };
  const fusion = params.fusion || {};
  const meta = this.volumeMeta;
  const { program, uniforms: u } = this._ensureFusionProgram();
  gl.useProgram(program);

  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_3D, this.volumeTexture);
  gl.uniform1i(u.uVolume, 0);
  gl.uniform3i(u.uVolumeDims, meta.width, meta.height, meta.depth);
  gl.uniform1f(u.uValueScale, meta.valueScale || 1);
  gl.uniform1i(u.uNearest, params.interpolation === "nearest" ? 1 : 0);
  gl.uniform2f(u.uCanvasSize, this.canvas.width, this.canvas.height);
  gl.uniform3fv(u.uOrigin, meta.origin);
  gl.uniform3fv(u.uRowVector, meta.rowDir);
  gl.uniform3fv(u.uColVector, meta.colDir);
  gl.uniform3fv(u.uSliceNormal, meta.normalDir);
  gl.uniform1f(u.uRowSpacingMm, meta.rowSpacingMm);
  gl.uniform1f(u.uColSpacingMm, meta.colSpacingMm);
  gl.uniform1f(u.uSliceSpacingMm, meta.sliceSpacingMm);
  gl.uniform3fv(u.uPlaneOrigin, params.origin);
  gl.uniform3fv(u.uPlaneRowDir, DV.normalize3(params.rowDir));
  gl.uniform3fv(u.uPlaneColDir, DV.normalize3(params.colDir));
  gl.uniform2fv(u.uPlaneSpacingMm, DV.gpuPlaneSpacing(this.canvas, params));
  const windowCenter = params.windowCenter != null ? params.windowCenter : meta.defaultWindowCenter;
  const windowWidth = params.windowWidth != null ? params.windowWidth : meta.defaultWindowWidth;
  gl.uniform1f(u.uWindowCenter, windowCenter != null ? windowCenter : 0);
  gl.uniform1f(u.uWindowWidth, DV.gpuWindowWidth(windowWidth, meta.defaultWindowFromRange));
  gl.uniform1i(u.uInvert, meta.invert ? 1 : 0);

  const slabThicknessMm = params.slabThicknessMm > 0 ? params.slabThicknessMm : 0;
  let slabSamples = 1;
  let slabStepMm = 0;
  if (slabThicknessMm > 0) {
    const step = Math.max(0.05, Math.min(meta.rowSpacingMm, meta.colSpacingMm, meta.sliceSpacingMm || Infinity));
    slabSamples = Math.max(2, Math.min(FUSION_MAX_SLAB_SAMPLES, Math.round(slabThicknessMm / step) + 1));
    slabStepMm = slabThicknessMm / (slabSamples - 1);
  }
  gl.uniform1i(u.uSlabSamples, slabSamples);
  gl.uniform1f(u.uSlabStepMm, slabStepMm);
  gl.uniform1i(u.uSlabProjection, DV.SLAB_PROJECTION_CODES[params.slabProjection] ?? DV.SLAB_PROJECTION_CODES.mip);

  const base = fusion.base || {};
  gl.activeTexture(gl.TEXTURE1);
  gl.bindTexture(gl.TEXTURE_2D, this._ensureFusionLut("base", base.lut || null, base.lutKey));
  gl.uniform1i(u.uBaseLut, 1);
  gl.uniform1i(u.uBaseColormap, base.lut ? 1 : 0);

  const overlay = fusion.overlay || null;
  const resident = gpuFusionOverlayVolume(this, overlay);
  gl.activeTexture(gl.TEXTURE2);
  // A sampler3D always needs a texture bound; the base volume stands in when the overlay is off (never read then).
  gl.bindTexture(gl.TEXTURE_3D, resident ? resident.texture : this.volumeTexture);
  gl.uniform1i(u.uOverlay, 2);
  gl.activeTexture(gl.TEXTURE3);
  gl.bindTexture(gl.TEXTURE_2D, this._ensureFusionLut("overlay", resident ? overlay.lut || null : null, resident ? overlay.lutKey : null));
  gl.uniform1i(u.uOverlayLut, 3);
  gl.activeTexture(gl.TEXTURE0);
  gl.uniform1i(u.uOverlayOn, resident ? 1 : 0);
  if (resident) {
    const om = resident.meta;
    gl.uniform3i(u.uOverlayDims, om.width, om.height, om.depth);
    gl.uniform1f(u.uOverlayValueScale, om.valueScale || 1);
    gl.uniform3fv(u.uOverlayOrigin, om.origin);
    gl.uniform3fv(u.uOverlayRowVector, om.rowDir);
    gl.uniform3fv(u.uOverlayColVector, om.colDir);
    gl.uniform3fv(u.uOverlaySliceNormal, om.normalDir);
    gl.uniform3f(u.uOverlaySpacingMm, om.colSpacingMm, om.rowSpacingMm, Math.max(om.sliceSpacingMm || 0, 1e-6));
    // Row-major (frame-registry.js): WebGL2 transposes it into GLSL's column-major mat4.
    gl.uniformMatrix4fv(u.uOverlayFromBase, true, new Float32Array(overlay.matrix || [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]));
    gl.uniform1f(u.uOverlayLow, Number.isFinite(overlay.windowLow) ? overlay.windowLow : 0);
    gl.uniform1f(u.uOverlayWidth, overlay.windowWidth > 0 ? overlay.windowWidth : 1);
    gl.uniform1f(u.uOverlayOpacity, Number.isFinite(overlay.opacity) ? overlay.opacity : 0.5);
    gl.uniform1i(u.uOverlayClipBelow, overlay.transparentBelow ? 1 : 0);
  }

  gl.disable(gl.DEPTH_TEST);
  gl.disable(gl.BLEND);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  if (params.segments) this._drawSegmentsOnPlane(params); // gpu-segments.js
  this._present();
};

if (typeof module !== "undefined" && module.exports) {
  module.exports = { FUSION_PLANE_FS, FUSION_PLANE_UNIFORM_NAMES, gpuFusionOverlayVolume };
}
})((globalThis.DV = globalThis.DV || {}));

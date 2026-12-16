/**
 * DVTileLayer - the tile-drawing layer the slide viewport and tile mode share (docs/viewer.md): textured quads in one
 * camera, drawn on the document's shared WebGL2 context (gpu-volume-renderer.js GpuSharedContext) and presented into
 * the pane's own `<canvas class="viewer-tile-canvas">`, the way GpuVolumeRenderer presents into `.viewer-gpu-canvas`.
 * UMD: in node only the pure parts (TileCache, quadMatrix) can run; requiring it there is fine.
 *
 *   TILE_CACHE_BUDGET_BYTES       256 MiB of decoded tile textures per document
 *   TileCache                     LRU by bytes. set(key, value, bytes) evicts the least recently used entries that are
 *                                 neither pinned nor the entry being inserted until the total is within the budget, or
 *                                 until no such entry is left (the total may then exceed the budget until the next
 *                                 set/pin). pin(keys) replaces the pinned set (the tiles on screen this frame) and trims
 *                                 the same way. onEvict(key, value) runs for every entry that leaves: evicted, deleted or
 *                                 cleared. set of a key already held replaces its value and bytes without onEvict (the
 *                                 caller made the replacement; GpuTileLayer.upload of a held key frees the old texture).
 *   quadMatrix(rect, view)        the 6 values [a, b, c, d, e, f] of the affine map from a quad's texture unit square
 *                                 (u, v) to canvas px: x = a u + c v + e, y = b u + d v + f. `rect` {x, y, w, h} is in
 *                                 image px; `view` {centerX, centerY, scale, rotation, flipH, flipV, canvasWidth,
 *                                 canvasHeight} puts image point (centerX, centerY) at the canvas centre, `scale` canvas
 *                                 px per image px, mirrored (flipH/V) before it is rotated `rotation` degrees clockwise
 *                                 (y down), as display-geometry.js does.
 *   GpuTileLayer(canvas)          uploadAsync(key, source) -> Promise<bytes>; upload(key, source) -> bytes;
 *                                 release(key); draw({quads, ...}); dispose().
 *
 * One TileCache per document holds { gpuKey, bytes }; its onEvict calls layer.release(gpuKey).
 * release(key) does not cancel an uploadAsync of that key still under way (a gzip payload being gunzipped): the upload
 * stores its texture when it finishes. So callers (slide-viewport.js, tile-mode.js) upload each response under a key of
 * its own (`${cacheKey}#${seq}`) and release that key themselves when the result is no longer wanted.
 *
 * Texture sources: the frame texture shape studies.imageTexture / studies.wsiTile return, { texture: meta, dataBytes }
 * (gray "uint16"/"int16" as R16UI, colour "rgb8"/"rgba8" as RGB8/RGBA8), or { bitmap } (an ImageBitmap, RGBA8).
 * Callers use uploadAsync for source responses: a remote source may answer compression "gzip", which uploadAsync
 * gunzips first. The synchronous upload takes only compression "none" (or none given) and refuses anything else with an
 * error whose code is TILE_UPLOAD_COMPRESSED. Gray samples go through the same conversion as
 * GpuVolumeRenderer.uploadFrameTexture (gpuGraySamplesFromBytes), missing rescale values read as slope 1, intercept 0:
 * an int16 payload is rebiased into a new array, never in place, so the caller's bytes (possibly studies.imageTexture's
 * cached copy) are untouched and an upload of the same bytes again (after an eviction) is never rebiased twice.
 *
 * draw({ quads: [{ key?, fill?: [r, g, b], matrix, uv: [u1, v1], clip?: [x, y, w, h] }], windowCenter, windowWidth,
 *        invert, background: [r, g, b], target }):
 *   - each quad is two triangles, its unit square mapped by `matrix` (quadMatrix) to canvas px; texture coordinates run
 *     0..u1 across and 0..v1 down (a partial edge tile uses only part of its texture);
 *   - `fill` (0-255 per channel) draws a solid quad, else the texture uploaded under `key` (a key not held is skipped);
 *   - gray textures: rescale (slope, intercept), then the window (the texture's default window when none is given),
 *     inverted when `invert` differs from the texture's own invert (MONOCHROME1); colour textures (and bitmaps) are
 *     drawn as they are, inverted (1 - rgb) when `invert` is set (tile mode's Invert; a slide never inverts);
 *   - `clip` (canvas px, top-left origin) is the quad's scissor rectangle;
 *   - `target` (a canvas of the same document, shared context only) is drawn into instead of the layer's own canvas;
 *   - `background` (0-255, default black) clears the canvas first. Returns false when nothing could be drawn (context
 *     lost or the layer disposed).
 * Canvas px are the pane canvas' own pixels (canvas.width x canvas.height); the caller sizes the canvas.
 * onContextLost / onContextRestored (set by the caller): the shared context was lost (every texture is gone: clear the
 * TileCache) / restored (upload again what is on screen).
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.DVTileLayer = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";
  const DV = (globalThis.DV = globalThis.DV || {});

  const TILE_CACHE_BUDGET_BYTES = 256 * 1024 * 1024;

  class TileCache {
    constructor({ budgetBytes = TILE_CACHE_BUDGET_BYTES, onEvict = () => {} } = {}) {
      this.budgetBytes = budgetBytes;
      this.onEvict = onEvict;
      this._entries = new Map(); // key -> { value, bytes }, least recently used first
      this._pinned = new Set();
      this._bytes = 0;
      this._version = 0;
    }

    get(key) {
      const entry = this._entries.get(key);
      if (!entry) return undefined;
      this._entries.delete(key);
      this._entries.set(key, entry);
      return entry.value;
    }

    has(key) {
      return this._entries.has(key);
    }

    set(key, value, bytes) {
      const size = Math.max(0, Number(bytes) || 0);
      const old = this._entries.get(key);
      if (old) {
        this._entries.delete(key);
        this._bytes -= old.bytes;
      }
      this._entries.set(key, { value, bytes: size });
      this._bytes += size;
      this._version++;
      this._trim(key);
    }

    pin(keys) {
      this._pinned = new Set(keys);
      this._trim(null);
    }

    delete(key) {
      const entry = this._entries.get(key);
      if (!entry) return false;
      this._remove(key, entry);
      return true;
    }

    clear() {
      for (const [key, entry] of [...this._entries]) this._remove(key, entry);
    }

    get bytes() {
      return this._bytes;
    }

    get size() {
      return this._entries.size;
    }

    // Counts every change of what is held (a set, an eviction, a delete): size alone stays the same while a full cache
    // swaps one tile for another.
    get version() {
      return this._version;
    }

    // Least recently used first; never a pinned entry, never `keep` (the entry being inserted).
    _trim(keep) {
      if (this._bytes <= this.budgetBytes) return;
      for (const [key, entry] of [...this._entries]) {
        if (this._bytes <= this.budgetBytes) return;
        if (key === keep || this._pinned.has(key)) continue;
        this._remove(key, entry);
      }
    }

    _remove(key, entry) {
      this._entries.delete(key);
      this._bytes -= entry.bytes;
      this._version++;
      this.onEvict(key, entry.value);
    }
  }

  function quadMatrix({ x, y, w, h }, view) {
    const rad = ((Number(view.rotation) || 0) * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const s = Number(view.scale) || 1;
    const fx = view.flipH ? -1 : 1;
    const fy = view.flipV ? -1 : 1;
    // L = scale * R(rotation) * diag(fx, fy), applied to an image vector.
    const lx = (vx, vy) => s * (cos * fx * vx - sin * fy * vy);
    const ly = (vx, vy) => s * (sin * fx * vx + cos * fy * vy);
    const dx = x - view.centerX;
    const dy = y - view.centerY;
    return new Float32Array([
      lx(w, 0), ly(w, 0),
      lx(0, h), ly(0, h),
      lx(dx, dy) + view.canvasWidth / 2, ly(dx, dy) + view.canvasHeight / 2,
    ]);
  }

  // ---- GPU (browser only) ----

  const QUAD_VS = `#version 300 es
const vec2 CORNERS[6] = vec2[6](vec2(0.0, 0.0), vec2(1.0, 0.0), vec2(0.0, 1.0), vec2(0.0, 1.0), vec2(1.0, 0.0), vec2(1.0, 1.0));
uniform mat3 uMatrix;
uniform vec2 uCanvasSize;
uniform vec2 uUv;
out vec2 vUv;
void main() {
  vec2 corner = CORNERS[gl_VertexID];
  vec2 px = (uMatrix * vec3(corner, 1.0)).xy;
  vUv = corner * uUv;
  gl_Position = vec4(px.x / uCanvasSize.x * 2.0 - 1.0, 1.0 - px.y / uCanvasSize.y * 2.0, 0.0, 1.0);
}
`;

  // The window is gpu-volume-renderer.js's VOI_WINDOW_GLSL (the same applyVoiWindow every GPU path uses).
  const grayFs = (voiGlsl) => `#version 300 es
precision highp float;
precision highp int;
precision highp usampler2D;
uniform usampler2D uTex;
uniform float uRescaleSlope;
uniform float uRescaleIntercept;
uniform float uWindowCenter;
uniform float uWindowWidth;
uniform bool uInvert;
uniform vec2 uUv;
in vec2 vUv;
out vec4 fragColor;
${voiGlsl}
// valid: the texels the quad shows (uUv of the texture; a partial edge tile uses only part of it). Sampling is clamped
// to them, so the padding beyond never bleeds in at the slide's outer edge.
float fetchTexel(ivec2 p, ivec2 valid) {
  return float(texelFetch(uTex, clamp(p, ivec2(0), valid - ivec2(1)), 0).r);
}
void main() {
  ivec2 dims = textureSize(uTex, 0);
  ivec2 valid = max(ivec2(round(uUv * vec2(dims))), ivec2(1));
  // Manual bilinear (R16UI has no hardware filtering), centred on texels. Each tile is sampled on its own: in the last
  // half texel at a seam the edge texel is repeated instead of blended with the neighbour tile's, a one-texel step that
  // shows only past native zoom (accepted; a one-texel gutter would remove it).
  vec2 pos = vUv * vec2(dims) - 0.5;
  vec2 base = floor(pos);
  vec2 t = pos - base;
  ivec2 i0 = ivec2(base);
  float c0 = mix(fetchTexel(i0, valid), fetchTexel(i0 + ivec2(1, 0), valid), t.x);
  float c1 = mix(fetchTexel(i0 + ivec2(0, 1), valid), fetchTexel(i0 + ivec2(1, 1), valid), t.x);
  float value = mix(c0, c1, t.y);
  float intensity = applyVoiWindow(value * uRescaleSlope + uRescaleIntercept, uWindowCenter, uWindowWidth, uInvert);
  fragColor = vec4(intensity, intensity, intensity, 1.0);
}
`;

  const COLOR_FS = `#version 300 es
precision highp float;
uniform sampler2D uTex;
uniform vec2 uUv;
uniform bool uInvert;
in vec2 vUv;
out vec4 fragColor;
void main() {
  // Hardware bilinear, kept half a texel inside the valid extent (uUv of the texture) so a partial edge tile's padding
  // never bleeds in; at seams the same one-texel step as the gray shader past native zoom (accepted).
  vec2 dims = vec2(textureSize(uTex, 0));
  vec2 valid = max(round(uUv * dims), vec2(1.0));
  vec2 uv = clamp(vUv, 0.5 / dims, (valid - 0.5) / dims);
  vec3 rgb = texture(uTex, uv).rgb;
  fragColor = vec4(uInvert ? vec3(1.0) - rgb : rgb, 1.0);
}
`;

  const FILL_FS = `#version 300 es
precision highp float;
uniform vec3 uFill;
in vec2 vUv;
out vec4 fragColor;
void main() {
  fragColor = vec4(uFill, 1.0);
}
`;

  const COMMON_UNIFORMS = ["uMatrix", "uCanvasSize", "uUv"];
  const GRAY_UNIFORMS = [...COMMON_UNIFORMS, "uTex", "uRescaleSlope", "uRescaleIntercept", "uWindowCenter", "uWindowWidth", "uInvert"];
  const COLOR_UNIFORMS = [...COMMON_UNIFORMS, "uTex", "uInvert"];
  const FILL_UNIFORMS = [...COMMON_UNIFORMS, "uFill"];

  // The three programs, once per context (and again after a shared context is restored): gl -> { epoch, programs }.
  const PROGRAMS = typeof WeakMap !== "undefined" ? new WeakMap() : null;

  function buildPrograms(gl) {
    const build = (fs, names) => {
      const program = DV.gpuCompileProgram(gl, QUAD_VS, fs);
      return { program, uniforms: DV.gpuCollectUniformLocations(gl, program, names) };
    };
    return {
      gray: build(grayFs(DV.VOI_WINDOW_GLSL), GRAY_UNIFORMS),
      color: build(COLOR_FS, COLOR_UNIFORMS),
      fill: build(FILL_FS, FILL_UNIFORMS),
    };
  }

  // A pane callback that throws must not stop the shared context telling the window's other panes.
  function notify(callback) {
    if (typeof callback !== "function") return;
    try {
      callback();
    } catch (error) {
      console.warn("[tile-layer] context callback failed", error);
    }
  }

  const byte = (c) => Math.min(255, Math.max(0, Number(c) || 0)) / 255;

  class GpuTileLayer {
    constructor(canvas) {
      if (!canvas) throw new Error("GpuTileLayer requires a <canvas> element");
      this.canvas = canvas;
      this.disposed = false;
      this.onContextLost = null;
      this.onContextRestored = null;
      this._textures = new Map(); // key -> { texture, kind: "gray" | "color", bytes, rescaleSlope, effectiveIntercept, invert, defaultWindowCenter, defaultWindowWidth }
      this._shared = typeof DV.GpuSharedContext !== "undefined" ? DV.GpuSharedContext.forCanvas(canvas) : null;
      if (this._shared) {
        this.gl = this._shared.gl;
        this._shared.attach(this);
      } else {
        // The shared context is off (?gpuShared=0) or failed: this pane's canvas gets its own context.
        const gl = typeof DV.gpuCreateContext === "function" ? DV.gpuCreateContext(canvas) : null;
        if (!gl) throw new Error("WebGL2 is not available for the tile layer");
        this.gl = gl;
        this._ownsContext = true;
        DV.gpuCountContext("perPane");
        // Like GpuVolumeRenderer's per-pane context: no webglcontextlost listener of its own, so onContextLost never
        // fires in this mode (parity with the volume renderer, not a regression).
      }
    }

    _programs() {
      const epoch = this._shared ? this._shared.epoch : 0;
      let cached = PROGRAMS.get(this.gl);
      if (!cached || cached.epoch !== epoch) {
        cached = { epoch, programs: buildPrograms(this.gl) };
        PROGRAMS.set(this.gl, cached);
      }
      return cached.programs;
    }

    _live() {
      return !this.disposed && this.gl && !(this._shared && this._shared.lost);
    }

    upload(key, source) {
      if (!this._live()) {
        const error = new Error(this.disposed ? "GPU tile layer disposed" : "GPU context lost");
        error.rendererDisposed = true;
        throw error;
      }
      const gl = this.gl;
      let entry;
      // texImage2D reports a refused upload (too large, out of memory) only through getError: errors left by earlier
      // calls are cleared first, so the one read after the upload is this upload's.
      for (let i = 0; i < 16 && gl.getError() !== gl.NO_ERROR; i++);
      const texture = gl.createTexture();
      try {
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
        if (source && source.bitmap) {
          const { width, height } = source.bitmap;
          gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, source.bitmap);
          entry = { kind: "color", bytes: width * height * 4 };
        } else {
          entry = this._uploadPayload(source);
        }
        const glError = gl.getError();
        if (glError !== gl.NO_ERROR) throw new Error(`Tile texture upload failed (GL error ${glError})`);
        const filter = entry.kind === "color" ? gl.LINEAR : gl.NEAREST;
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      } catch (error) {
        gl.deleteTexture(texture);
        throw error;
      } finally {
        gl.bindTexture(gl.TEXTURE_2D, null);
      }
      this.release(key);
      this._textures.set(key, { ...entry, texture });
      return entry.bytes;
    }

    // upload for any source response: a gzip payload is gunzipped first (gpuGunzipBytes, as GpuVolumeRenderer does), then
    // uploaded as compression "none". The layer may be disposed or its context lost meanwhile: upload then throws.
    async uploadAsync(key, source) {
      const meta = source && source.texture;
      if (meta && meta.compression === "gzip" && source.dataBytes) {
        const dataBytes = await DV.gpuGunzipBytes(source.dataBytes);
        return this.upload(key, { ...source, texture: { ...meta, compression: "none" }, dataBytes });
      }
      return this.upload(key, source);
    }

    // { texture: meta, dataBytes } -> the texImage2D of the bound texture; the entry's kind, bytes and gray rescale.
    _uploadPayload(source) {
      const gl = this.gl;
      const meta = source && source.texture;
      const data = source && source.dataBytes;
      if (!meta || !data) throw new Error("GpuTileLayer.upload needs { texture, dataBytes } or { bitmap }");
      if (meta.compression && meta.compression !== "none") {
        const error = new Error(`GpuTileLayer.upload: a ${meta.compression} texture payload must go through uploadAsync`);
        error.code = "TILE_UPLOAD_COMPRESSED";
        throw error;
      }
      const bytes = data instanceof Uint8Array ? data : new Uint8Array(data.buffer || data, data.byteOffset || 0, data.byteLength);
      const { width, height } = meta;
      if (DV.gpuIsColorSampleFormat(meta.sampleFormat)) {
        const color = DV.gpuColorFormat(gl, meta.sampleFormat);
        if (bytes.length !== width * height * color.bytes) throw new Error(`Tile texture byte count (${bytes.length}) does not match ${width}x${height} ${meta.sampleFormat}`);
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
        gl.texImage2D(gl.TEXTURE_2D, 0, color.internalFormat, width, height, 0, color.format, gl.UNSIGNED_BYTE, bytes);
        return { kind: "color", bytes: width * height * color.bytes };
      }
      // Missing rescale values are the identity, normalised first so the int16 rebias is always folded into the intercept.
      const slope = meta.rescaleSlope != null && Number.isFinite(Number(meta.rescaleSlope)) ? Number(meta.rescaleSlope) : 1;
      const intercept = meta.rescaleIntercept != null && Number.isFinite(Number(meta.rescaleIntercept)) ? Number(meta.rescaleIntercept) : 0;
      // Never deferred and never in place: the caller's bytes stay as they are (this module's doc).
      const { samples, effectiveIntercept } = DV.gpuGraySamplesFromBytes({ ...meta, rescaleSlope: slope, rescaleIntercept: intercept }, bytes);
      if (samples.length !== width * height) throw new Error(`Tile texture sample count (${samples.length}) does not match ${width}x${height}`);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 2);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R16UI, width, height, 0, gl.RED_INTEGER, gl.UNSIGNED_SHORT, samples);
      return {
        kind: "gray",
        bytes: width * height * 2,
        rescaleSlope: slope,
        effectiveIntercept,
        invert: !!meta.invert,
        defaultWindowCenter: meta.defaultWindowCenter != null ? meta.defaultWindowCenter : null,
        defaultWindowWidth: meta.defaultWindowWidth != null ? meta.defaultWindowWidth : null,
        defaultWindowFromRange: meta.defaultWindowFromRange === true,
      };
    }

    release(key) {
      const entry = this._textures.get(key);
      if (!entry) return;
      this._textures.delete(key);
      if (this._live()) this.gl.deleteTexture(entry.texture);
    }

    draw({ quads = [], windowCenter = null, windowWidth = null, invert = false, background = [0, 0, 0], target = null } = {}) {
      if (!this._live()) return false;
      const gl = this.gl;
      // `target`: another canvas of the same document to present into (the slide HUD's overview inset). Only on the
      // shared context: a per-pane context draws into its own canvas alone.
      if (target && target !== this.canvas && !this._shared) return false;
      const canvas = target || this.canvas;
      if (this._shared) {
        if (!this._shared.beginDraw(canvas)) return false;
      } else {
        gl.viewport(0, 0, canvas.width, canvas.height);
      }
      const programs = this._programs();
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.BLEND);
      gl.disable(gl.SCISSOR_TEST);
      gl.clearColor(byte(background[0]), byte(background[1]), byte(background[2]), 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.activeTexture(gl.TEXTURE0);
      for (const quad of quads) {
        let program;
        let entry = null;
        if (quad.fill) {
          program = programs.fill;
        } else {
          entry = this._textures.get(quad.key);
          if (!entry) continue;
          program = entry.kind === "gray" ? programs.gray : programs.color;
        }
        const u = program.uniforms;
        gl.useProgram(program.program);
        const m = quad.matrix;
        gl.uniformMatrix3fv(u.uMatrix, false, [m[0], m[1], 0, m[2], m[3], 0, m[4], m[5], 1]);
        gl.uniform2f(u.uCanvasSize, canvas.width, canvas.height);
        const uv = quad.uv || [1, 1];
        gl.uniform2f(u.uUv, uv[0], uv[1]);
        if (quad.fill) {
          gl.uniform3f(u.uFill, byte(quad.fill[0]), byte(quad.fill[1]), byte(quad.fill[2]));
        } else {
          gl.bindTexture(gl.TEXTURE_2D, entry.texture);
          gl.uniform1i(u.uTex, 0);
          if (entry.kind === "gray") {
            const center = windowCenter != null ? windowCenter : entry.defaultWindowCenter;
            const width = windowWidth != null ? windowWidth : entry.defaultWindowWidth;
            gl.uniform1f(u.uRescaleSlope, entry.rescaleSlope);
            gl.uniform1f(u.uRescaleIntercept, entry.effectiveIntercept);
            gl.uniform1f(u.uWindowCenter, center != null ? center : 0);
            gl.uniform1f(u.uWindowWidth, DV.gpuWindowWidth(width, entry.defaultWindowFromRange));
            gl.uniform1i(u.uInvert, !!invert !== entry.invert ? 1 : 0);
          } else {
            gl.uniform1i(u.uInvert, invert ? 1 : 0);
          }
        }
        if (quad.clip) {
          const [cx, cy, cw, ch] = quad.clip.map((n) => Math.round(n));
          gl.enable(gl.SCISSOR_TEST);
          gl.scissor(cx, canvas.height - cy - ch, Math.max(0, cw), Math.max(0, ch));
        } else {
          gl.disable(gl.SCISSOR_TEST);
        }
        gl.drawArrays(gl.TRIANGLES, 0, 6);
      }
      gl.disable(gl.SCISSOR_TEST);
      gl.bindTexture(gl.TEXTURE_2D, null);
      if (this._shared) this._shared.present(canvas);
      return true;
    }

    // GpuSharedContext calls these on every attached renderer: every texture went with the context.
    _onSharedContextLost() {
      this._textures.clear();
      notify(this.onContextLost);
    }

    _onSharedContextRestored() {
      notify(this.onContextRestored);
    }

    dispose() {
      if (this.disposed) return;
      for (const key of [...this._textures.keys()]) this.release(key);
      if (this._shared) {
        this._shared.detach(this);
      } else if (this.gl) {
        const cached = PROGRAMS.get(this.gl);
        if (cached) for (const p of Object.values(cached.programs)) this.gl.deleteProgram(p.program);
        PROGRAMS.delete(this.gl);
        const lose = this.gl.getExtension("WEBGL_lose_context");
        if (lose) lose.loseContext();
        if (this._ownsContext) DV.GPU_CONTEXT_STATS.released++;
      }
      this.gl = null;
      this.disposed = true;
    }
  }

  return Object.freeze({ TILE_CACHE_BUDGET_BYTES, TileCache, quadMatrix, GpuTileLayer });
});

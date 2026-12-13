// Benchmark page: worker pool + WebGL2 upload paths, and the viewer's own WasmStudySource (the real viewer path).
// Driven by run.mjs / followup.mjs (Playwright); served from viewer/ (lib.mjs), so the viewer's modules import here.
import { createWasmSource } from "../src/core/decode/wasm-source.js";
import { FileListProvider } from "../src/core/providers/file-list.js";
import { createFrameIndexCache, memoryBackend } from "../src/core/index/frame-index-cache.js";
import { isColorPassthroughEligible, isColorInstance } from "../src/core/viewer-core/index.js";

const POOL = 8;
let seq = 0;
const pending = new Map();
const workers = Array.from({ length: POOL }, () => {
  const w = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
  w.onmessage = ({ data }) => { const p = pending.get(data.seq); pending.delete(data.seq); data.ok ? p.resolve(data.value) : p.reject(new Error(data.error)); };
  return w;
});
const call = (w, msg) => new Promise((resolve, reject) => { const s = ++seq; pending.set(s, { resolve, reject }); w.postMessage({ ...msg, seq: s }); });
const files = {};
const indexCaches = {}; // dataset -> the frame-index cache its source stages share (cold fills it, warm reads it)

const canvas = document.createElement("canvas");
canvas.width = canvas.height = 64;
document.body.append(canvas);
const gl = canvas.getContext("webgl2", { antialias: false });
gl.getExtension("EXT_color_buffer_float");
const dbg = gl.getExtension("WEBGL_debug_renderer_info");

async function gpuWait() {
  const s = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
  gl.flush();
  for (;;) {
    const r = gl.clientWaitSync(s, 0, 0);
    if (r === gl.ALREADY_SIGNALED || r === gl.CONDITION_SATISFIED) break;
    await new Promise((r) => setTimeout(r, 0));
  }
  gl.deleteSync(s);
}

function prog(vs, fs) {
  const p = gl.createProgram();
  for (const [t, src] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]]) {
    const s = gl.createShader(t); gl.shaderSource(s, src); gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
    gl.attachShader(p, s);
  }
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
  return p;
}
const VS = `#version 300 es
void main(){ vec2 p = vec2((gl_VertexID & 1) * 4 - 1, (gl_VertexID & 2) * 2 - 1); gl_Position = vec4(p, 0, 1); }`;
// Touch one texel of a layer so the upload is really consumed by the GPU.
const touchRgba = prog(VS, `#version 300 es
precision highp float; precision highp sampler2DArray; uniform sampler2DArray t; uniform int layer; out vec4 o;
void main(){ o = texelFetch(t, ivec3(0, 0, layer), 0); }`);
const touchU16 = prog(VS, `#version 300 es
precision highp float; precision highp usampler2DArray; uniform usampler2DArray t; uniform int layer; out vec4 o;
void main(){ o = vec4(float(texelFetch(t, ivec3(0, 0, layer), 0).r) / 65535.0); }`);
const convert = prog(VS, `#version 300 es
precision highp float; precision highp usampler2D; uniform usampler2D s; uniform float slope, intercept; out vec4 o;
void main(){ o = vec4(float(texelFetch(s, ivec2(gl_FragCoord.xy), 0).r) * slope + intercept, 0, 0, 1); }`);

function touch(p, tex, layer, target) {
  gl.useProgram(p);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.viewport(0, 0, 1, 1);
  gl.activeTexture(gl.TEXTURE0); gl.bindTexture(target, tex);
  gl.uniform1i(gl.getUniformLocation(p, "t"), 0);
  gl.uniform1i(gl.getUniformLocation(p, "layer"), layer);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
}

function makeArray(w, h, layers, internal) {
  const t = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D_ARRAY, t);
  gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, internal, w, h, layers);
  for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.NEAREST], [gl.TEXTURE_MAG_FILTER, gl.NEAREST]]) gl.texParameteri(gl.TEXTURE_2D_ARRAY, k, v);
  return t;
}

// Upload one decoded tile/frame result into layer `layer` of texture `tex`.
function upload(tex, layer, r, kind) {
  gl.bindTexture(gl.TEXTURE_2D_ARRAY, tex);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  if (r.image) {
    const w = r.image.width ?? r.image.displayWidth, h = r.image.height ?? r.image.displayHeight;
    gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, layer, w, h, 1, gl.RGBA, gl.UNSIGNED_BYTE, r.image);
    r.image.close();
  } else if (kind === "rgba") {
    gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, layer, r.width, r.height, 1, gl.RGBA, gl.UNSIGNED_BYTE, r.payload);
  } else if (kind === "rgb") {
    gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, layer, r.width, r.height, 1, gl.RGB, gl.UNSIGNED_BYTE, r.payload);
  } else {
    const a = new Uint16Array(r.payload.buffer, r.payload.byteOffset, r.payload.byteLength / 2);
    gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, layer, r.width, r.height, 1, gl.RED_INTEGER, gl.UNSIGNED_SHORT, a);
  }
  touch(kind === "u16" ? touchU16 : touchRgba, tex, layer, gl.TEXTURE_2D_ARRAY);
}

const bench = {
  renderer: () => gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL),
  limits: () => ({ max3d: gl.getParameter(gl.MAX_3D_TEXTURE_SIZE), maxLayers: gl.getParameter(gl.MAX_ARRAY_TEXTURE_LAYERS), max2d: gl.getParameter(gl.MAX_TEXTURE_SIZE) }),
  // names: the dataset name of each picked file, in order (run.mjs; default the file's own name).
  async setFiles(names) {
    const input = document.getElementById("files");
    [...input.files].forEach((f, i) => { files[names && names[i] ? names[i] : f.name] = f; });
    return Object.fromEntries(Object.entries(files).map(([k, f]) => [k, f.size]));
  },
  // indexFrames on worker 0 with `win`-byte windows, then its spans handed to the rest of the pool.
  async indexFrames(name, win) {
    const r = await call(workers[0], { op: "indexFrames", id: name, win });
    const fx = await call(workers[0], { op: "exportFx", id: name });
    await Promise.all(workers.slice(1).map((w) => call(w, { op: "attachFx", id: name, fx })));
    return r;
  },
  volumeWasm: (opts) => call(workers[0], { op: "volumeWasm", ...opts }),
  // Index on worker 0, then hand the index to the rest of the pool.
  async index(name) {
    const r = await call(workers[0], { op: "index", id: name, file: files[name] });
    const ix = await call(workers[0], { op: "exportIndex", id: name });
    await Promise.all(workers.slice(1).map((w) => call(w, { op: "attach", id: name, file: files[name], ...ix })));
    return r;
  },
  readBench: (name, idxs, method, concurrency) => call(workers[0], { op: "readBench", id: name, idxs, method, concurrency }),
  opfsCopy: (name) => call(workers[0], { op: "opfsCopy", id: name, name: "c_" + name }),
  opfsReopen: (name) => Promise.all(workers.map((w) => call(w, { op: "opfsReopen", id: name, name: "c_" + name }))),
  opfsClear: async () => { await Promise.all(workers.map((w) => call(w, { op: "opfsClose" }))); return call(workers[0], { op: "opfsClear" }); },
  scanChunked: (name, win) => call(workers[0], { op: "scanChunked", id: name, win }),
  decodeBench: (name, idxs, method) => call(workers[0], { op: "decodeBench", id: name, idxs, method }),

  // End to end: every idx read + decoded by the pool, uploaded into one texture array as it lands.
  async pipeline(name, idxs, read, method, { w, h, kind }) {
    const internal = kind === "u16" ? gl.R16UI : kind === "rgb" ? gl.RGB8 : gl.RGBA8;
    const tex = makeArray(w, h, idxs.length, internal);
    await gpuWait();
    const t0 = performance.now();
    let first = null, uploadMs = 0;
    const readMs = [], decodeMs = [];
    let k = 0;
    await Promise.all(workers.map(async (wk) => {
      while (k < idxs.length) {
        const layer = k++;
        const r = await call(wk, { op: "job", id: name, idx: idxs[layer], read, method });
        readMs.push(r.readMs); decodeMs.push(r.decodeMs);
        const u = performance.now();
        upload(tex, layer, r, kind);
        uploadMs += performance.now() - u;
        if (first == null) { await gpuWait(); first = performance.now() - t0; }
      }
    }));
    await gpuWait();
    const all = performance.now() - t0;
    gl.deleteTexture(tex);
    const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
    return { read, method, n: idxs.length, firstMs: first, allMs: all, perItemMs: all / idxs.length, uploadCallMsTotal: uploadMs, readMeanMs: mean(readMs), decodeMeanMs: mean(decodeMs) };
  },

  // The real viewer path: a WasmStudySource over the one file (its own decode workers, frame index, routes). `warm`
  // reuses the frame-index cache of this dataset's last cold run (an in-memory one: the profile's IndexedDB is left
  // alone). readyMs: the open (workers up, header pass, frame index). firstMs: studies.imageTexture of frame 0 (a WSI:
  // its centre tile). allMs: studies.imageStackTexture of every frame, in slabs (all requested at once) when the stack
  // is at least stackSlabMinBytes, as the viewer asks (a WSI: `tiles` centre tiles at once). A
  // JPEG-baseline colour WSI is COLOR_PASSTHROUGH_ELIGIBLE for imageTexture, so its tiles go through the source's frame
  // op as a WSI tile request (icc "ignore", output "texture"), `via: "frame"`.
  async source(name, { warm = false, tiles = 60 } = {}) {
    if (!warm || !indexCaches[name]) indexCaches[name] = createFrameIndexCache({ backend: memoryBackend() });
    const t0 = performance.now();
    const source = createWasmSource({ provider: new FileListProvider([files[name]]), frameIndexCache: indexCaches[name] });
    try {
      await source.ready;
      const readyMs = performance.now() - t0;
      const before = JSON.parse(JSON.stringify(source.stats));
      const [summary] = source.studies();
      if (!summary) throw new Error("no study in " + name);
      const study = source._index.studies.get(summary.studyUid);
      const record = study.instances.reduce((a, b) => (b.size > a.size ? b : a));
      const md = record.metadata || {};
      const n = Math.max(1, Math.floor(Number(record.frames || md.NumberOfFrames) || 1));
      const wsi = md.TotalPixelMatrixColumns != null || md.SOPClassUID === "1.2.840.10008.5.1.4.1.1.77.1.6";
      const ask = { studyInstanceUID: summary.studyUid, sopInstanceUID: record.sop };
      // Decided before timing, so firstMs never holds a refused imageTexture attempt.
      const via = wsi && isColorPassthroughEligible(md) ? "frame" : "imageTexture";
      const one = (k) => {
        if (via === "imageTexture") return source.wsRequest("studies.imageTexture", { ...ask, frameIndex: k });
        const { file } = source._instance(ask);
        return source._frame({ id: "bench", priority: "texture", jobs: [], cancelled: false }, file, k, { output: "texture", icc: "ignore" });
      };
      const centre = Math.floor(n / 2);
      let t = performance.now();
      await one(wsi ? centre : 0);
      const firstMs = performance.now() - t;
      let count;
      let slabs = 0; // 0: one whole-stack request
      t = performance.now();
      if (wsi) {
        // The centre tile (firstMs) is also the first of these: decoded again (frame jobs are shared only in flight).
        const ks = Array.from({ length: Math.min(n, tiles) }, (_, i) => centre + i).filter((k) => k < n);
        await Promise.all(ks.map((k) => one(k)));
        count = ks.length;
      } else {
        // As the viewer asks (study-store.js): a stack of at least source.stackSlabMinBytes comes in slabs of
        // floor(stackSlabBytes / frameBytes) frames (frameStart + frameCount), here all at once; a smaller one whole.
        // All slabs are asked at once from slab 0, without the viewer's priority order or its GPU-limit branches: the best
        // case for allMs.
        const frameBytes = (Number(md.Rows) || 0) * (Number(md.Columns) || 0) * (isColorInstance(md) ? source.colorTextureBytesPerPixel : 2);
        if (frameBytes > 0 && frameBytes * n >= source.stackSlabMinBytes) {
          const per = Math.max(1, Math.floor(source.stackSlabBytes / frameBytes));
          const starts = Array.from({ length: Math.ceil(n / per) }, (_, i) => i * per);
          const rs = await Promise.all(starts.map((s) => source.wsRequest("studies.imageStackTexture", { ...ask, frameStart: s, frameCount: Math.min(per, n - s) })));
          count = rs.reduce((a, r) => a + (r.texture?.depth ?? 0), 0);
          slabs = rs.length;
        } else {
          const r = await source.wsRequest("studies.imageStackTexture", ask);
          count = r.frameCount ?? n;
        }
      }
      const allMs = performance.now() - t;
      const after = source.stats;
      const routes = Object.fromEntries(Object.entries(after.routes).map(([k, v]) => [k, v - (before.routes[k] || 0)]));
      return {
        warm, readyMs, firstMs, allMs, frames: n, count, slabs, wsi, via, routes,
        decodes: after.decodes - before.decodes, wholeReads: after.wholeReads, frameIndex: after.frameIndex,
      };
    } finally {
      source.close();
    }
  },

  // CT-like volume for VR: R16UI staging -> R16F TEXTURE_3D on the GPU, vs CPU half-float LUT + HALF_FLOAT upload.
  async volume({ w = 512, h = 512, d = 400, slope = 1, intercept = -1024 } = {}) {
    const vol = new Uint16Array(w * h * d);
    for (let i = 0; i < vol.length; i++) vol[i] = (i * 2654435761) >>> 20 & 4095;
    const out = {};
    // GPU path
    {
      const t3 = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_3D, t3);
      gl.texStorage3D(gl.TEXTURE_3D, 1, gl.R16F, w, h, d);
      const st = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, st);
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.R16UI, w, h);
      const fb = gl.createFramebuffer();
      await gpuWait();
      const t0 = performance.now();
      gl.useProgram(convert);
      gl.uniform1i(gl.getUniformLocation(convert, "s"), 0);
      gl.uniform1f(gl.getUniformLocation(convert, "slope"), slope);
      gl.uniform1f(gl.getUniformLocation(convert, "intercept"), intercept);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
      gl.viewport(0, 0, w, h);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 2);
      for (let z = 0; z < d; z++) {
        gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, st);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, gl.RED_INTEGER, gl.UNSIGNED_SHORT, vol.subarray(z * w * h, (z + 1) * w * h));
        gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, t3, 0, z);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      await gpuWait();
      out.gpuConvertMs = performance.now() - t0;
      out.complete = true;
      gl.deleteTexture(t3); gl.deleteTexture(st); gl.deleteFramebuffer(fb);
    }
    // CPU path: 65536-entry half LUT, then upload as HALF_FLOAT.
    {
      const f32 = new Float32Array(1), u32 = new Uint32Array(f32.buffer);
      const toHalf = (v) => { f32[0] = v; const x = u32[0]; const s = (x >>> 16) & 0x8000; let e = ((x >>> 23) & 0xff) - 112; const m = x & 0x7fffff; if (e <= 0) return s; if (e >= 31) return s | 0x7c00; return s | (e << 10) | (m >>> 13); };
      const t0 = performance.now();
      const lut = new Uint16Array(65536);
      for (let i = 0; i < 65536; i++) lut[i] = toHalf(i * slope + intercept);
      const half = new Uint16Array(vol.length);
      for (let i = 0; i < vol.length; i++) half[i] = lut[vol[i]];
      const t1 = performance.now();
      const t3 = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_3D, t3);
      gl.texStorage3D(gl.TEXTURE_3D, 1, gl.R16F, w, h, d);
      gl.texSubImage3D(gl.TEXTURE_3D, 0, 0, 0, 0, w, h, d, gl.RED, gl.HALF_FLOAT, half);
      await gpuWait();
      out.cpuConvertMs = t1 - t0;
      out.cpuTotalMs = performance.now() - t0;
      gl.deleteTexture(t3);
    }
    // Plain R16UI 3D upload (no filtering possible) for reference.
    {
      const t3 = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_3D, t3);
      gl.texStorage3D(gl.TEXTURE_3D, 1, gl.R16UI, w, h, d);
      const t0 = performance.now();
      gl.texSubImage3D(gl.TEXTURE_3D, 0, 0, 0, 0, w, h, d, gl.RED_INTEGER, gl.UNSIGNED_SHORT, vol);
      await gpuWait();
      out.r16uiUploadMs = performance.now() - t0;
      gl.deleteTexture(t3);
    }
    out.voxels = `${w}x${h}x${d}`;
    return out;
  },
};
window.bench = bench;
window.benchReady = true;

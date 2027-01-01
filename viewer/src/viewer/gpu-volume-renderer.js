/**
 * GpuVolumeRenderer - owns a WebGL2 context bound to a `<canvas class="viewer-gpu-canvas">` and
 * renders a lossless GPU volume/frame texture (see studies.mprVolumeTexture/studies.imageTexture,
 * dcmnorm's dicom_io::texture_export) entirely client-side: oblique-plane reslicing, slab
 * MIP/MinIP/average, and window/level all happen in the fragment shader, so once a texture is
 * uploaded, further interaction (rotate/scroll/W-L/zoom) needs zero network round trips.
 *
 * This module only knows how to upload textures and draw a plane/frame from explicit parameters -
 * it holds no plane-basis/window-level STATE of its own (that lives in mpr-controller.js and
 * viewport-controller.js, per the viewer's existing convention of keeping interaction state
 * separate from the render target).
 *
 * Texture format notes (see dicom_io::texture_export's own doc, and
 * the host's rendering pipeline contract, for the full wire contract):
 *  - Frame and stack samples (2D, DX/CR/MG/DBT) are uploaded as an unsigned R16UI texture, exact,
 *    regardless of whether the source payload was `int16` or `uint16` - an int16 payload is
 *    rebiased by +32768 client-side (with a matching -32768*slope adjustment folded into the
 *    intercept) so a single shader/sampler type (usampler2D/usampler2DArray) covers both cases.
 *    See _decodeSamples. Integer textures cannot use hardware linear filtering (WebGL2/GLES3
 *    spec), so frame bilinear interpolation is done manually in-shader via texelFetch.
 *  - The MPR volume is an R16F TEXTURE_3D holding PHYSICAL values (sample * slope +
 *    intercept, per layer when the meta carries layerRescale), divided by a power-of-two
 *    `valueScale` (1 unless the format's range would overflow half float's 65504). R16F is
 *    filterable in WebGL2 core, so MPR does one hardware-trilinear texture call per sample.
 *    The wire/OPFS format is unchanged (lossless uint16/int16): the conversion happens at upload,
 *    on the GPU (slab-sized R16UI staging texture rendered layer by layer into the R16F volume;
 *    needs EXT_color_buffer_float or EXT_color_buffer_half_float) or, without either, in JS
 *    (gpuConvertSamplesToHalf). Half float is exact for integers up to |2048|; above that a
 *    value is within half-float rounding (step 2 up to 4096, so at most 1 HU off for CT up to
 *    3071 HU).
 *
 * One context per window. By default every pane of a document shares that document's one
 * GpuSharedContext (below): its WebGL2 context lives on a detached canvas, each draw renders into the
 * bottom-left w x h of it and is copied at once (drawImage) into the pane's own canvas, which then has
 * a plain "2d" context. Textures sit in the shared GpuTextureRegistry keyed like their OPFS entries,
 * so the same series in two panes (MPR quad, a mirrored layout) is uploaded once. A browser keeps
 * about 16 live contexts per process: one per pane capped a reading station at 14 panes (9 + 9 lost
 * the 2 oldest). `?gpuShared=0` / localStorage `dv-gpu-shared` = "0" goes back to one context per pane
 * bound to the pane's canvas (the code paths below with no `_shared`), as does a shared context that
 * fails to start.
 */
(function (DV) {
class GpuVolumeRenderer {
  static MAX_SLAB_SAMPLES = 128;
  // Main-thread time a chunked stack upload may take per animation frame; at least one
  // layer goes up per slice regardless. ~9 MB/layer for a 3300x1400 mammo slice.
  static UPLOAD_SLICE_BUDGET_MS = 8;
  static UPLOAD_SLICE_FALLBACK_MS = 100;
  // A volume goes up in slabs (VOLUME_CONVERT_SLAB_BYTES), as many in one task as fit in this much main-thread time (one
  // at least), then the page has its turn: no task of an upload is long, whatever the size of the volume.
  static VOLUME_UPLOAD_BUDGET_MS = 20;
  // The longest a task of a volume upload waits for the GPU to finish one before it (a fence), so that the GPU never has
  // more than two queued and a draw meanwhile doesn't wait for all of them.
  static VOLUME_UPLOAD_FENCE_WAIT_MS = 1000;
  // How often a volume that is shown while it goes up says what is in (onFilling): each time the GPU first finishes all
  // that was sent, so that the draws it brings wait for none of it.
  static VOLUME_FILLING_REPORT_MS = 200;

  constructor(canvas) {
    if (!canvas) throw new Error("GpuVolumeRenderer requires a <canvas> element");
    this.canvas = canvas;
    this.gl = null;
    this.volumeProgram = null;
    this.frameProgram = null;
    this.volumeUniforms = null;
    this.frameUniforms = null;
    this.volumeTexture = null;
    this.frameTexture = null;
    this.stackTexture = null;
    this.volumeMeta = null; // last uploadVolumeTexture() geometry/format info, for drawPlane's callers to read
    this.frameMeta = null;
    this.stackMeta = null;
    // The chunked stack upload: its token, which layers of the current stack are in
    // (GpuStackLayerSchedule), panes waiting for a layer, and the wake-up of the pending slice.
    this._stackUploadToken = 0;
    this._stackSchedule = null;
    // The current stack's layer reader when it comes in slabs (GpuSlabLayerReader), else null.
    this._stackReader = null;
    this._stackPlaying = false; // setStackPlaying
    this._stackLayerWaiters = [];
    this._wakeUploadSlice = null;
    this._lastDraw = null; // { method, params } of the draw this canvas shows now - see redrawLast
    this._probeFbo = null; // lazily created by read*Value() - see that section below
    // The R16F volume: whether this context can render into / read back R16F (set with the programs,
    // gpuBuildPrograms), and the lazily created framebuffer + R32UI target of the float-bits readback.
    this._volumeFloatRenderable = false;
    this._volumeReadFbo = null;
    this._volumeReadTarget = null; // { renderbuffer, width, height } of the R32UI readback target
    // Volume rendering: the ray-casting program (per-pane mode; shared mode keeps it in the shared programs),
    // this renderer's transfer-function lookup texture and the key of the table it holds.
    this.volumeRenderProgram = null;
    this._transferTexture = null;
    this._transferKey = null;
    this.disposed = false;
    // Shared mode: the document's GpuSharedContext, its texture registry, and which registry entry each
    // texture slot holds (null = a texture of this renderer's own, deleted directly). Per-pane mode: all null.
    this._shared = null;
    this._registry = null;
    this._slotEntries = { volume: null, frame: null, stack: null };
    // Set by the pane (mpr-controller.js ensureGpuRenderer): the shared context was lost (every texture is gone) /
    // restored (upload again what is on screen).
    this.onContextLost = null;
    this.onContextRestored = null;

    const shared = typeof GpuSharedContext !== "undefined" ? GpuSharedContext.forCanvas(canvas) : null;
    if (shared) {
      this._shared = shared;
      this._registry = shared.registry;
      this.gl = shared.gl;
      this._adoptPrograms(shared.programs);
      shared.attach(this);
    } else {
      this._initGL();
    }
  }

  _initGL() {
    const gl = gpuCreateContext(this.canvas);
    if (!gl) {
      throw new Error("WebGL2 is not available - callers must check probeGpuTextureCapabilities().eligible first");
    }
    this.gl = gl;
    this._ownsContext = true;
    gpuCountContext("perPane");
    this._adoptPrograms(gpuBuildPrograms(gl));
  }

  // The programs and their uniform locations, this renderer's own or the shared context's (again after a restore),
  // and whether that context has a renderable R16F (gpuBuildPrograms).
  _adoptPrograms(programs) {
    const { volumeFloatRenderable, ...rest } = programs;
    Object.assign(this, rest);
    this._volumeFloatRenderable = !!volumeFloatRenderable;
  }

  _compileShader(type, source) {
    return gpuCompileShader(this.gl, type, source);
  }

  _compileProgram(vsSource, fsSource) {
    return gpuCompileProgram(this.gl, vsSource, fsSource);
  }

  _collectUniformLocations(program, names) {
    return gpuCollectUniformLocations(this.gl, program, names);
  }

  // ---- Texture slots ----
  // A slot (volume / frame / stack) holds this renderer's own texture (per-pane mode, or an upload with no key) or a
  // registry entry it shares with other panes. Releasing an entry deletes its texture only when no pane holds it.
  _releaseTexture(kind) {
    const field = `${kind}Texture`;
    const entry = this._slotEntries ? this._slotEntries[kind] : null;
    if (entry) {
      this._slotEntries[kind] = null;
      this._registry.release(entry, this);
    } else if (this[field] && this.gl) {
      this.gl.deleteTexture(this[field]);
    }
    this[field] = null;
  }

  // The registry gives up `entry` (an upload that failed while panes held its texture): the slot that holds it is empty.
  _dropSlotEntry(entry) {
    for (const kind of ["volume", "frame", "stack"]) {
      if (this._slotEntries[kind] !== entry) continue;
      this._slotEntries[kind] = null;
      this[`${kind}Texture`] = null;
      this[`${kind}Meta`] = null;
      this._forgetLastDraw(GPU_DRAW_METHOD_BY_KIND[kind]);
    }
  }

  // Puts `texture` into slot `kind`; with `key` (and a registry) it is registered for other panes. A key already
  // registered (another pane built the same texture at the same time) leaves this one unshared.
  _holdTexture(kind, texture, meta, { key = null, bytes = 0, building = false } = {}) {
    this._releaseTexture(kind);
    this[`${kind}Texture`] = texture;
    if (!this._registry) return null;
    const entry = this._registry.insert(key, { kind, texture, meta, bytes, building }, this);
    this._slotEntries[kind] = entry;
    return entry;
  }

  // Takes the registry's ready texture for `key` into slot `kind` (waiting for one another pane is uploading) ->
  // its meta, or null when there is none (no registry, no such key, a stack still being built, a failed upload).
  // `isWanted` (optional): asked once the wait is over; false leaves the slot as it is (the caller moved on) -> null.
  // `onFilling(meta)` (a volume): a texture another pane is still filling is taken at once, and onFilling is called now and
  // after each slice of it that is in (meta.filled, below); this resolves when it is whole.
  async adoptSharedTexture(kind, key, { isWanted, onFilling } = {}) {
    if (!this._registry || !key) return null;
    let entry = this._registry.get(key);
    if (entry && entry.state === "pending") await (onFilling ? entry.started : entry.ready);
    if (isWanted && !isWanted()) return null;
    entry = this._registry.get(key);
    if (onFilling && entry && entry.state === "filling" && entry.kind === kind) return this._adoptFillingTexture(kind, entry, onFilling, isWanted);
    if (entry && entry.state === "filling") await entry.ready;
    if (isWanted && !isWanted()) return null;
    return this._adoptReadyTexture(kind, key);
  }

  // A texture being filled by another pane's upload, taken into slot `kind` now -> its meta once it is whole, or null when
  // the upload failed or this slot holds something else by then.
  async _adoptFillingTexture(kind, entry, onFilling, isWanted) {
    if (this.disposed) return null;
    // A slot that holds it already (this pane's other load of it) keeps it: let go, it could be the last holder.
    if (this._slotEntries[kind] !== entry) {
      this._releaseTexture(kind);
      this._registry.retain(entry, this);
      this._slotEntries[kind] = entry;
      this[`${kind}Texture`] = entry.texture;
      this[`${kind}Meta`] = entry.meta;
      this._forgetLastDraw(GPU_DRAW_METHOD_BY_KIND[kind]);
    }
    entry.fillers.set(this, onFilling);
    gpuNotify(() => onFilling(entry.meta));
    const done = await entry.ready;
    entry.fillers.delete(this);
    if (!done || this._slotEntries[kind] !== entry) return null;
    if (isWanted && !isWanted()) return null;
    return entry.meta;
  }

  // adoptSharedTexture's synchronous half: only an entry ready now.
  _adoptReadyTexture(kind, key) {
    if (!this._registry || !key || this.disposed) return null;
    const entry = this._registry.get(key);
    if (!entry || entry.state !== "ready" || entry.kind !== kind) return null;
    if (this._slotEntries[kind] === entry) return entry.meta;
    if (kind === "stack") this._beginStackUpload();
    this._releaseTexture(kind);
    this._registry.retain(entry, this);
    this._slotEntries[kind] = entry;
    this[`${kind}Texture`] = entry.texture;
    this[`${kind}Meta`] = entry.meta;
    this._forgetLastDraw(GPU_DRAW_METHOD_BY_KIND[kind]);
    return entry.meta;
  }

  // Whether the registry holds `key` (ready or being uploaded): a pane asks before reading the texture from OPFS.
  hasSharedTexture(key) {
    return !!(this._registry && key && this._registry.get(key));
  }

  // A keyed volume/frame upload: another pane's texture for the same key is taken as it is (no decode, no
  // upload), else this one is registered as pending first so a pane asking meanwhile waits for it instead of
  // uploading its own copy. -> { meta } when adopted, else { finish(texture, meta, bytes), fail() }.
  // `onFilling` (a volume): another pane's upload that is filling its texture is taken at once (adoptSharedTexture), and
  // this upload, when it is the one, takes the slot as soon as the texture exists (fill) for the panes that wait to.
  async _beginKeyedUpload(kind, key, isWanted, onFilling) {
    if (!this._registry || !key) return null;
    // Synchronous unless another pane's upload of the key is pending: two panes starting together must not both miss.
    for (let entry = this._registry.get(key); entry && (entry.state === "pending" || entry.state === "filling"); entry = this._registry.get(key)) {
      if (onFilling && entry.state === "filling") {
        if (isWanted && !isWanted()) return { unwanted: true };
        if (entry.kind !== kind) break;
        const meta = await this._adoptFillingTexture(kind, entry, onFilling, isWanted);
        this._assertLive();
        if (meta) return { meta };
        if (isWanted && !isWanted()) return { unwanted: true };
        continue; // it failed: this pane uploads its own
      }
      await (onFilling ? entry.started : entry.ready);
      this._assertLive();
    }
    if (isWanted && !isWanted()) return { unwanted: true };
    const adopted = this._adoptReadyTexture(kind, key);
    if (adopted) return { meta: adopted };
    if (this._registry.get(key)) return null; // a stack being built under this key: upload unshared
    const pending = this._registry.beginPending(key, kind, this);
    return {
      // The texture exists and is being filled: the slot takes it now, and panes asking for the key take it too.
      fill: (texture, meta, bytes, onOwn) => {
        this._releaseTexture(kind);
        this[`${kind}Texture`] = texture;
        this[`${kind}Meta`] = meta;
        this._slotEntries[kind] = this._registry.startFilling(pending, { texture, meta, bytes });
        if (onOwn) pending.fillers.set(this, onOwn);
      },
      // Another slice is in: every pane that holds it is told.
      filled: () => this._registry.notifyFilling(pending),
      // Whether a pane still holds the texture being filled (none: nobody will draw it, the upload stops).
      isHeld: () => pending.state === "filling" && pending.owners.size > 0,
      finish: (texture, meta, bytes) => {
        pending.fillers.delete(this);
        if (pending.state === "filling") {
          this._registry.settlePending(pending, { texture, meta, bytes });
          return;
        }
        this._releaseTexture(kind);
        this[`${kind}Texture`] = texture;
        this._slotEntries[kind] = this._registry.settlePending(pending, { texture, meta, bytes });
      },
      fail: () => this._registry.failPending(pending),
    };
  }

  async _gunzipBytes(bytes) {
    return gpuGunzipBytes(bytes);
  }

  /**
   * Decompresses (if needed) and decodes a texture payload into a Uint16Array ready for
   * gl.texImage2D/3D, plus the "effective" rescale intercept accounting for the int16->uint16
   * rebias described in this class's own doc comment above.
   */
  // deferRebias (the chunked stack upload): an int16 payload comes back NOT rebiased yet,
  // with `rebias(start, end)` to convert one sample range right before it is uploaded, so the
  // conversion of a several-hundred-MB stack is spread over the upload's slices instead of one
  // synchronous loop. In place when this call owns the buffer (gunzip output), else into a new one:
  // the caller's raw bytes may be the very response its OPFS write is still persisting.
  async _decodeSamples(meta, rawBytes, { deferRebias = false } = {}) {
    let bytes = rawBytes instanceof Uint8Array ? rawBytes : new Uint8Array(rawBytes);
    let ownsBytes = false;
    // Whether this call did any real decode work (gunzip and/or the int16->uint16 rebias loop -
    // confirmed via real-world console timing to be the dominant cost of a volume switch, well
    // over a second for a large series) - false only for an already-uint16/uncompressed payload,
    // which is exactly the shape a cached DECODED entry (see uploadVolumeTexture's own doc) is
    // stored as, so re-reading one is a plain typed-array view with no work at all. Callers use
    // this to decide whether persisting a decoded copy back to OPFS is worth doing.
    let decodeWasFree = true;
    if (meta.compression === "gzip") {
      bytes = await this._gunzipBytes(bytes);
      decodeWasFree = false;
      ownsBytes = true;
    } else if (meta.compression && meta.compression !== "none") {
      throw new Error(`Unsupported texture compression: ${meta.compression}`);
    }

    return gpuGraySamplesFromBytes(meta, bytes, { deferRebias, ownsBytes, decodeWasFree });
  }

  /**
   * Color counterpart to _decodeSamples - decompresses (if needed) an `rgb8` or `rgba8` texture
   * payload into a Uint8Array ready for gl.texImage2D/3D. No reinterpretation/rebias needed (unlike
   * the grayscale int16->uint16 path): the bytes are used exactly as delivered.
   */
  async _decodeRgbSamples(meta, rawBytes) {
    let bytes = rawBytes instanceof Uint8Array ? rawBytes : new Uint8Array(rawBytes);
    if (meta.compression === "gzip") {
      bytes = await this._gunzipBytes(bytes);
    } else if (meta.compression && meta.compression !== "none") {
      throw new Error(`Unsupported texture compression: ${meta.compression}`);
    }
    if (!gpuIsColorSampleFormat(meta.sampleFormat)) {
      throw new Error(`Unsupported texture sampleFormat for color upload: ${meta.sampleFormat}`);
    }
    return bytes;
  }

  /**
   * Uploads a volume texture (see studies.mprVolumeTexture's response `texture` metadata +
   * `dataBytes`) into a WebGL2 3D texture. Does not draw anything - call drawPlane afterward with
   * the desired plane parameters. Returns the resolved geometry/format info (dims, spacing,
   * origin/basis, default window, losslessness) for the caller to seed its own plane state from.
   */
  // `onDecoded(samples, effectiveIntercept)`, if given, fires right after decode succeeds (real
  // work or not - see _decodeSamples' own decodeWasFree) - lets a caller that owns the OPFS cache
  // key (mpr-controller.js/viewport-controller.js; this class deliberately has no cache-key
  // knowledge of its own) persist the DECODED form back to the cache, so a later re-visit to this
  // same series/frame reads ready-to-upload uint16 bytes and skips decompression+rebias entirely
  // - confirmed via real console timing (a large volume switch) to be the dominant cost, 600ms to
  // over a second, and one that was being paid AGAIN on every single revisit to an already-seen
  // series. Deliberately a synchronous callback, not a returned field on volumeMeta - retaining
  // `samples` (the full decoded volume, 100+ MB for a large CT series) on this.volumeMeta for as
  // long as the texture stays resident would double this renderer's own memory footprint for no
  // reason; the callback lets the caller do its one write and let `samples` fall out of scope.
  // `textureKey` (the OPFS key: getGpuVolumeCacheKey) shares the texture with every pane of this window that
  // uploads or adopts the same key; another pane's copy is taken as it is (no decode, no upload, no onDecoded).
  // The texture is R16F physical values (this class's doc): `samples` stays the decoded
  // uint16 form (what the OPFS cache keeps), converted slab by slab while uploading - never in
  // place, since the caller's cache write may still be reading `samples`.
  // `isWanted` (optional): asked right before the texture would take the volume slot (after the wait, the decode and
  // the upload); false: the slot keeps the volume it had (this pane moved on to another series) and this returns null.
  // The slot holds one volume, so an upload that lands late must never replace the one the pane now shows.
  // `onFilling(meta)`: the volume is shown while it goes up. The slot takes the texture as soon as it exists (when the pane
  // still wants it), and onFilling is called then and after each slice: meta.filled = [first, last] layer that is in (null:
  // none yet), always one run of layers, from `focusLayer` (the layer the pane looks at) outward. drawPlane draws only
  // what is in (the rest is background). Other panes asking for the same key take the texture at once too. meta.filled
  // is deleted when it is whole, and the promise resolves then. Without it, the slot takes the volume once it is whole.
  // Either way the upload is cut in slices of VOLUME_UPLOAD_BUDGET_MS between which the page runs.
  async uploadVolumeTexture(meta, rawBytes, { onDecoded, textureKey, isWanted, onFilling, focusLayer } = {}) {
    this._assertLive();
    const keyed = await this._beginKeyedUpload("volume", textureKey, isWanted, onFilling);
    if (keyed && keyed.unwanted) return null;
    if (keyed && keyed.meta) return keyed.meta;
    try {
      return await this._uploadVolumeTexture(meta, rawBytes, onDecoded, keyed, isWanted, { onFilling, focusLayer, textureKey });
    } catch (error) {
      if (keyed) keyed.fail();
      throw error;
    }
  }

  async _uploadVolumeTexture(meta, rawBytes, onDecoded, keyed, isWanted, { onFilling, focusLayer, textureKey } = {}) {
    this._assertLive();
    const epoch = this._contextEpoch();
    const gl = this.gl;
    // Diagnostic timing (console only, no UI/state): the decode of an already-local payload, and the upload itself.
    const decodeStartedAt = performance.now();
    // int16 is rebiased slab by slab as it goes up (deferRebias), not in one pass over the whole volume first.
    const { samples, rebias, effectiveIntercept, decodeWasFree } = await this._decodeSamples(meta, rawBytes, { deferRebias: true });
    this._assertLive(epoch);
    const decodeMs = performance.now() - decodeStartedAt;
    const expected = meta.width * meta.height * meta.depth;
    if (samples.length !== expected) {
      throw new Error(`Volume texture sample count (${samples.length}) does not match declared dims (${expected} expected)`);
    }
    // Not wanted any more before anything is allocated: nothing changes.
    if (isWanted && !isWanted()) {
      if (keyed) keyed.fail();
      return null;
    }

    const uploadStartedAt = performance.now();
    const plan = gpuVolumeConversionPlan(meta, effectiveIntercept);
    const reserved = this._takeVolumeSpare(textureKey, meta);
    const texture = reserved || gl.createTexture();
    gl.bindTexture(gl.TEXTURE_3D, texture);
    // Immutable storage, 2 bytes/voxel like the R16UI texture it replaced (the memory budget is
    // unchanged); the only other allocation is the conversion's slab, freed before returning.
    if (!reserved) gl.texStorage3D(gl.TEXTURE_3D, 1, gl.R16F, meta.width, meta.height, meta.depth);
    // R16F is texture-filterable in WebGL2 core (unlike R16UI): hardware trilinear. drawPlane's
    // "nearest" interpolation uses texelFetch, which ignores the filter.
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);
    gl.bindTexture(gl.TEXTURE_3D, null);

    const volumeMeta = gpuVolumeMetaOf(meta, plan);
    const bytes = meta.width * meta.height * meta.depth * 2;
    const progressive = typeof onFilling === "function";
    if (progressive) {
      volumeMeta.filled = null;
      this._forgetLastDraw("drawPlane");
      if (keyed) keyed.fill(texture, volumeMeta, bytes, onFilling);
      else this._holdTexture("volume", texture, volumeMeta, { bytes });
      this.volumeMeta = volumeMeta;
      gpuNotify(() => onFilling(volumeMeta));
    }
    // The upload goes on while a pane holds the texture: this one, or one that took it while it filled.
    const isHeld = () => (keyed && keyed.isHeld ? keyed.isHeld() : this.volumeTexture === texture);
    // -> a promise once every pane that holds it has been told (one task each).
    const tell = () => {
      if (!progressive) return undefined;
      if (keyed) return keyed.filled();
      gpuNotify(() => onFilling(volumeMeta));
      return undefined;
    };
    let conversion;
    try {
      conversion = await this._fillVolumeTexture(texture, samples, meta, plan, {
        rebias, epoch, focusLayer,
        isWanted: progressive ? isHeld : () => true,
        onSlice: (filled) => {
          volumeMeta.filled = filled;
          return tell();
        },
      });
    } catch (error) {
      if (progressive && !keyed && this.volumeTexture === texture) {
        // The slot holds it (an entry of its own where there is a registry): emptied as any slot is.
        this._releaseTexture("volume");
        this.volumeMeta = null;
      } else if (!progressive || !keyed) gl.deleteTexture(texture);
      throw error;
    }
    if (conversion === null) {
      // Nobody holds it any more (the pane moved on, and no other took it): it is gone with the last holder.
      if (keyed) keyed.fail();
      return null;
    }
    volumeMeta.conversion = conversion;
    delete volumeMeta.filled;
    // Note: GL upload/draw calls return as soon as they're QUEUED, not once the GPU driver has
    // actually finished the transfer. uploadMs below is a floor, not necessarily the full cost.
    const uploadMs = performance.now() - uploadStartedAt;
    console.log(`[gpu-volume] uploadVolumeTexture: decode(decompress) ${decodeMs.toFixed(0)}ms, R16F upload+convert (${conversion}) ${uploadMs.toFixed(0)}ms in slices, ${meta.width}x${meta.height}x${meta.depth}, payload ${(rawBytes.byteLength / 1024 / 1024).toFixed(1)}MB compressed`);
    // Every slab is rebiased by now: the decoded form is whole.
    if (onDecoded && !decodeWasFree) onDecoded(samples, effectiveIntercept);
    if (progressive) {
      tell();
      if (keyed) keyed.finish(texture, volumeMeta, bytes);
      // The slot holds it whole now, whether the pane still wants it or not: the caller knows it as its series'.
      return this.volumeTexture === texture ? volumeMeta : null;
    }
    if (isWanted && !isWanted()) {
      // Not bound: the slot keeps what it has. Another pane waiting on the key uploads its own.
      if (keyed) keyed.fail();
      gl.deleteTexture(texture);
      return null;
    }
    // Only a volume that is taken retires the last plane draw: a refused one leaves the shown volume redrawable.
    this._forgetLastDraw("drawPlane");
    if (keyed) keyed.finish(texture, volumeMeta, bytes);
    else this._holdTexture("volume", texture, volumeMeta, { bytes });
    this.volumeMeta = volumeMeta;
    return this.volumeMeta;
  }

  // ---- A volume's texture made ahead ----
  // The context sets up a new texture's storage (clears it) the first time it is used, all of it at once: a software GPU
  // takes a fifth of a second for a 512x512x400 volume. reserveVolumeTexture(key, size) makes the texture of an upload
  // that is about to come and uses it once (a layer cleared), so that this happens while the volume is still being read;
  // the upload of `key` of that size takes it. One per window (shared context), dropped after VOLUME_SPARE_MS untaken,
  // when another is reserved, or when the renderer that reserved it lets it go (releaseVolumeSpare) or is disposed.
  // -> whether one is there for the key.
  static VOLUME_SPARE_MS = 15000;

  reserveVolumeTexture(key, { width, height, depth } = {}) {
    const home = this._shared;
    if (!home || home.lost || !key || !(width > 0 && height > 0 && depth > 0)) return false;
    const spare = home.volumeSpare;
    if (spare && spare.key === key && spare.epoch === home.epoch && spare.width === width && spare.height === height && spare.depth === depth) return true;
    if (this._registry && this._registry.get(key)) return false; // there already, or going up
    const gl = this.gl;
    const limit = gl.getParameter(gl.MAX_3D_TEXTURE_SIZE);
    if (width > limit || height > limit || depth > limit) return false;
    GpuVolumeRenderer._dropVolumeSpare(home);
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_3D, texture);
    gl.texStorage3D(gl.TEXTURE_3D, 1, gl.R16F, width, height, depth);
    gl.bindTexture(gl.TEXTURE_3D, null);
    if (this._volumeFloatRenderable) {
      const fbo = gl.createFramebuffer();
      const before = gl.getParameter(gl.FRAMEBUFFER_BINDING);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, texture, 0, 0);
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE) gl.clearBufferfv(gl.COLOR, 0, [0, 0, 0, 0]);
      gl.bindFramebuffer(gl.FRAMEBUFFER, before);
      gl.deleteFramebuffer(fbo);
    }
    gl.flush();
    const made = { key, texture, width, height, depth, epoch: home.epoch, owner: this };
    home.volumeSpare = made;
    setTimeout(() => { if (home.volumeSpare === made) GpuVolumeRenderer._dropVolumeSpare(home); }, GpuVolumeRenderer.VOLUME_SPARE_MS);
    return true;
  }

  // The texture reserved for `key` at this size, now this upload's; null if there is none (one of another size goes).
  _takeVolumeSpare(key, { width, height, depth }) {
    const home = this._shared;
    const spare = home && home.volumeSpare;
    if (!spare || spare.key !== key) return null;
    home.volumeSpare = null;
    if (spare.epoch === home.epoch && !home.lost && spare.width === width && spare.height === height && spare.depth === depth) return spare.texture;
    if (spare.epoch === home.epoch && !home.lost) this.gl.deleteTexture(spare.texture);
    return null;
  }

  // The texture this renderer reserved (for `key`, or any), dropped: its upload won't come (the fetch failed, the pane
  // left the volume or closed). Not one another renderer of the window reserved.
  releaseVolumeSpare(key) {
    const home = this._shared;
    const spare = home && home.volumeSpare;
    if (!spare || spare.owner !== this || (key && spare.key !== key)) return;
    GpuVolumeRenderer._dropVolumeSpare(home);
  }

  static _dropVolumeSpare(home) {
    const spare = home && home.volumeSpare;
    if (!spare) return;
    home.volumeSpare = null;
    if (spare.epoch === home.epoch && !home.lost) home.gl.deleteTexture(spare.texture);
  }

  // ---- R16F volume conversion ----
  // Both paths fill `texture` (immutable R16F storage, already allocated) from the decoded uint16
  // `samples`, a slab of at most VOLUME_CONVERT_SLAB_BYTES of layers at a time, applying each
  // layer's own rescale (plan.layerRescale) and the plan's power-of-two valueScale.
  static VOLUME_CONVERT_SLAB_BYTES = 4 * 1024 * 1024;

  static volumeSlabLayers(width, height, depth) {
    return Math.max(1, Math.min(depth, Math.floor(GpuVolumeRenderer.VOLUME_CONVERT_SLAB_BYTES / (width * height * 2))));
  }

  // The slabs of a volume ([first layer, count]) in the order they go up: the one with `focusLayer` first, then outward,
  // so what is in is always one run of layers around it.
  static volumeSlabOrder(depth, slabLayers, focusLayer) {
    const slabs = [];
    for (let z0 = 0; z0 < depth; z0 += slabLayers) slabs.push([z0, Math.min(slabLayers, depth - z0)]);
    const focus = Math.min(slabs.length - 1, Math.max(0, Math.floor((Number.isFinite(focusLayer) ? focusLayer : 0) / slabLayers)));
    const order = [slabs[focus]];
    for (let d = 1; order.length < slabs.length; d++) {
      if (focus - d >= 0) order.push(slabs[focus - d]);
      if (focus + d < slabs.length) order.push(slabs[focus + d]);
    }
    return order;
  }

  // Fills `texture` slab by slab, in tasks of VOLUME_UPLOAD_BUDGET_MS, the page running between them -> "gpu" or "cpu" (how
  // it was converted), or null when isWanted() turned false (it stops there). onSlice([first, last]) once the GPU has
  // done a task's slabs and nothing else of the upload is queued: the layers that are in. The first task (the slab the
  // pane looks at alone), the last, and one every VOLUME_FILLING_REPORT_MS are waited for so; between them the GPU has one
  // task queued behind the one it is on (a fence each). A draw after onSlice (another pane's, or this one's of what is in)
  // so finds nothing of the upload to wait for. rebias(start, end): an int16 payload's samples, made uint16 before their
  // slab goes up.
  async _fillVolumeTexture(texture, samples, meta, plan, { rebias, epoch, focusLayer, isWanted = () => true, onSlice } = {}) {
    const { width, height, depth } = meta;
    const layerTexels = width * height;
    const slabLayers = GpuVolumeRenderer.volumeSlabLayers(width, height, depth);
    const order = GpuVolumeRenderer.volumeSlabOrder(depth, slabLayers, focusLayer);
    let useGpu = this._volumeFloatRenderable;
    let lo = Infinity;
    let hi = -Infinity;
    const sent = []; // { sync, filled }: tasks the GPU may still be on, oldest first
    const now = () => performance.now();
    let reportedAt = now();
    try {
      for (let i = 0; i < order.length;) {
        const startedAt = now();
        do {
          const [z0, count] = order[i];
          if (rebias) rebias(z0 * layerTexels, (z0 + count) * layerTexels);
          if (!(useGpu && this._convertVolumeOnGpu(texture, samples, meta, plan, z0, count))) {
            // No float colour buffer after all: the CPU converts this slab and every one after it.
            useGpu = false;
            this._convertVolumeOnCpu(texture, samples, meta, plan, z0, count);
          }
          lo = Math.min(lo, z0);
          hi = Math.max(hi, z0 + count - 1);
          i++;
        } while (i > 1 && i < order.length && now() - startedAt < GpuVolumeRenderer.VOLUME_UPLOAD_BUDGET_MS);
        sent.push({ sync: this._volumeFence(), filled: [lo, hi] });
        const drain = i === 1 || i >= order.length || now() - reportedAt >= GpuVolumeRenderer.VOLUME_FILLING_REPORT_MS;
        const filled = await this._volumeUploadTurn(sent, drain ? 0 : 1);
        this._assertLive(epoch);
        if (drain && filled && onSlice) {
          // What it brings (draws) is done before more of the upload goes: they find none of it queued.
          await onSlice(filled);
          this._assertLive(epoch);
          reportedAt = now();
        }
        if (i < order.length && !isWanted()) return null;
      }
    } finally {
      for (const { sync } of sent) if (sync) this.gl.deleteSync(sync);
    }
    return useGpu ? "gpu" : "cpu";
  }

  // A fence after what was sent to the GPU (null without fences), flushed.
  _volumeFence() {
    const gl = this.gl;
    const sync = typeof gl.fenceSync === "function" ? gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0) : null;
    if (typeof gl.flush === "function") gl.flush();
    return sync;
  }

  // After a task of a volume upload: the page's turn (a task, not a frame), then the GPU's to finish all but `keep` of the
  // tasks `sent` (their fences; each at most VOLUME_UPLOAD_FENCE_WAIT_MS). -> the layers in after the last one it
  // finished ([first, last]), or null.
  async _volumeUploadTurn(sent, keep) {
    const gl = this.gl;
    const win = (this.canvas && this.canvas.ownerDocument && this.canvas.ownerDocument.defaultView) || (typeof window !== "undefined" ? window : globalThis);
    const later = (ms) => new Promise((resolve) => win.setTimeout(resolve, ms));
    const lost = () => typeof gl.isContextLost === "function" && gl.isContextLost();
    await later(0);
    let done = null;
    while (sent.length > keep) {
      const { sync, filled } = sent[0];
      if (sync) {
        const waitUntil = performance.now() + GpuVolumeRenderer.VOLUME_UPLOAD_FENCE_WAIT_MS;
        while (!lost() && gl.getSyncParameter(sync, gl.SYNC_STATUS) !== gl.SIGNALED && performance.now() < waitUntil) await later(1);
        gl.deleteSync(sync);
      }
      sent.shift();
      done = filled;
    }
    return done;
  }

  // GPU path: the slab goes into a small R16UI TEXTURE_2D_ARRAY, and every one of its layers is
  // rendered into the matching R16F volume layer (framebufferTextureLayer on a TEXTURE_3D - valid
  // in WebGL2/GLES3) by VOLUME_CONVERT_FS. No JS pass over the voxels, no second full-size copy.
  // Returns false, with nothing drawn, when the R16F layer isn't framebuffer-complete after all;
  // the caller then converts on the CPU into the same storage. One call sets every state it uses and puts back what it
  // binds: other panes draw between two slices.
  _convertVolumeOnGpu(texture, samples, meta, plan, z0 = 0, count = meta.depth) {
    const gl = this.gl;
    const { width, height } = meta;
    const layerTexels = width * height;
    const inverseScale = 1 / plan.valueScale;
    const u = this.volumeConvertUniforms;
    const staging = gl.createTexture();
    const fbo = gl.createFramebuffer();
    let complete = true;
    try {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_3D, null); // nothing sampled may alias the layer being drawn into
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, staging);
      gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.R16UI, width, height, count);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 2);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.useProgram(this.volumeConvertProgram);
      gl.uniform1i(u.uStaging, 0);
      gl.viewport(0, 0, width, height);
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.BLEND);
      gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, 0, width, height, count, gl.RED_INTEGER, gl.UNSIGNED_SHORT,
        samples.subarray(z0 * layerTexels, (z0 + count) * layerTexels));
      for (let i = 0; i < count; i++) {
        gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, texture, 0, z0 + i);
        if (i === 0 && gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
          complete = false;
          break;
        }
        const [slope, intercept] = plan.layerRescale(z0 + i);
        gl.uniform1i(u.uLayer, i);
        gl.uniform1f(u.uSlope, slope * inverseScale);
        gl.uniform1f(u.uIntercept, intercept * inverseScale);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      }
    } finally {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.deleteFramebuffer(fbo);
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);
      gl.deleteTexture(staging);
      // Shared mode: every draw sets the shared context's viewport itself (_beginDraw).
      if (!this._shared) gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    }
    return complete;
  }

  // CPU fallback (no float color buffer extension): half-float bits per slab, uploaded as
  // RED/HALF_FLOAT. gpuConvertSamplesToHalf uses a 65536-entry lookup table per rescale, so a
  // layer is one indexed copy rather than a float->half conversion per voxel.
  _convertVolumeOnCpu(texture, samples, meta, plan, z0 = 0, count = meta.depth) {
    const gl = this.gl;
    const { width, height } = meta;
    const layerTexels = width * height;
    const slabLayers = Math.min(count, GpuVolumeRenderer.volumeSlabLayers(width, height, count));
    const inverseScale = 1 / plan.valueScale;
    const slab = new Uint16Array(slabLayers * layerTexels);
    // One table per rescale, kept between the slices of an upload (it is made again for another rescale).
    const lutCache = this._halfLutCache || (this._halfLutCache = {});
    gl.bindTexture(gl.TEXTURE_3D, texture);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 2);
    try {
      for (let s0 = z0; s0 < z0 + count; s0 += slabLayers) {
        const n = Math.min(slabLayers, z0 + count - s0);
        for (let i = 0; i < n; i++) {
          const [slope, intercept] = plan.layerRescale(s0 + i);
          gpuConvertSamplesToHalf(samples, (s0 + i) * layerTexels, layerTexels, slope * inverseScale, intercept * inverseScale, slab, i * layerTexels, lutCache);
        }
        gl.texSubImage3D(gl.TEXTURE_3D, 0, 0, 0, s0, width, height, n, gl.RED, gl.HALF_FLOAT, slab.subarray(0, n * layerTexels));
      }
    } finally {
      gl.bindTexture(gl.TEXTURE_3D, null);
    }
  }

  /**
   * Uploads a single-frame ("1-slice volume") texture (see studies.imageTexture) into a WebGL2 2D
   * texture. Same upload discipline as uploadVolumeTexture; call drawFrame afterward.
   */
  async uploadFrameTexture(meta, rawBytes, { onDecoded, keyed, isWanted, textureKey } = {}) {
    this._assertLive();
    const epoch = this._contextEpoch();
    const gl = this.gl;
    const { samples, effectiveIntercept, decodeWasFree } = await this._decodeSamples(meta, rawBytes);
    this._assertLive(epoch);
    const expected = meta.width * meta.height;
    if (samples.length !== expected) {
      throw new Error(`Frame texture sample count (${samples.length}) does not match declared dims (${expected} expected)`);
    }
    if (onDecoded && !decodeWasFree) onDecoded(samples, effectiveIntercept);
    if (this._frameUnwanted(isWanted, keyed)) return null;
    const frameMeta = {
      width: meta.width,
      height: meta.height,
      rescaleSlope: meta.rescaleSlope,
      effectiveIntercept,
      lossless: meta.lossless,
      downsampled: meta.downsampled,
      nativeWidth: meta.nativeWidth,
      nativeHeight: meta.nativeHeight,
      defaultWindowCenter: meta.defaultWindowCenter != null ? meta.defaultWindowCenter : null,
      defaultWindowWidth: meta.defaultWindowWidth != null ? meta.defaultWindowWidth : null,
      defaultWindowFromRange: meta.defaultWindowFromRange === true, // absent from a host on an older dcmnorm
      invert: !!meta.invert,
    };
    frameMeta.frameId = keyed ? null : gpuFrameId(textureKey, frameMeta, samples);
    if (!keyed && this._slotHoldsFrame(frameMeta.frameId)) return this.frameMeta;

    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 2);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R16UI, meta.width, meta.height, 0, gl.RED_INTEGER, gl.UNSIGNED_SHORT, samples);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindTexture(gl.TEXTURE_2D, null);

    this._forgetLastDraw("drawFrame");
    this._holdFrame(texture, frameMeta, meta.width * meta.height * 2, keyed);
    return this.frameMeta;
  }

  // Asked once a frame is decoded; from here to _holdFrame nothing waits, so the answer still holds when the texture
  // takes the slot. Another pane waiting on the key uploads its own.
  _frameUnwanted(isWanted, keyed) {
    if (!isWanted || isWanted()) return false;
    if (keyed) keyed.fail();
    return true;
  }

  // Whether the frame slot already has this very picture (gpuFrameId), put there by another load of it: nothing to upload.
  _slotHoldsFrame(frameId) {
    return frameId != null && !!this.frameTexture && !!this.frameMeta && this.frameMeta.frameId === frameId;
  }

  // The frame slot's new texture: registered under the keyed upload's pending entry, or this renderer's own.
  _holdFrame(texture, frameMeta, bytes, keyed) {
    if (keyed) keyed.finish(texture, frameMeta, bytes);
    else this._holdTexture("frame", texture, frameMeta, { bytes });
    this.frameMeta = frameMeta;
  }

  /**
   * Color counterpart to uploadFrameTexture - uploads an already-decoded `rgb8` single-frame
   * texture (see studies.imageTexture's color response, dcmnorm's pack_dicom_rgb_frame_texture)
   * as a WebGL2 RGB8 2D texture. Reuses the SAME `this.frameTexture`/`this.frameMeta` slot as the
   * grayscale path (a pane only ever has one frame texture resident at a time) - `frameMeta.
   * isColor` is what drawFrame branches on to pick the right shader program. No window/level or
   * invert concept for color (see this class's own doc on the passthrough-vs-GPU-texture split).
   */
  async uploadFrameTextureRgb(meta, rawBytes, { keyed, isWanted, textureKey } = {}) {
    this._assertLive();
    const epoch = this._contextEpoch();
    const gl = this.gl;
    const rgb = await this._decodeRgbSamples(meta, rawBytes);
    this._assertLive(epoch);
    const color = gpuColorFormat(gl, meta.sampleFormat);
    const expected = meta.width * meta.height * color.bytes;
    if (rgb.length !== expected) {
      throw new Error(`Frame texture RGB byte count (${rgb.length}) does not match declared dims (${expected} expected)`);
    }
    if (this._frameUnwanted(isWanted, keyed)) return null;
    const frameMeta = {
      width: meta.width,
      height: meta.height,
      isColor: true,
      lossless: meta.lossless,
      downsampled: meta.downsampled,
      nativeWidth: meta.nativeWidth,
      nativeHeight: meta.nativeHeight,
    };
    frameMeta.frameId = keyed ? null : gpuFrameId(textureKey, frameMeta, rgb);
    if (!keyed && this._slotHoldsFrame(frameMeta.frameId)) return this.frameMeta;

    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, color.internalFormat, meta.width, meta.height, 0, color.format, gl.UNSIGNED_BYTE, rgb);
    // RGB8 is a normalized (non-integer) format, unlike the grayscale R16UI path - ordinary
    // hardware LINEAR filtering works directly, no manual texelFetch bilinear needed (see
    // FRAME_COLOR_FS below).
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindTexture(gl.TEXTURE_2D, null);

    this._forgetLastDraw("drawFrame");
    this._holdFrame(texture, frameMeta, meta.width * meta.height * color.bytes, keyed);
    return this.frameMeta;
  }

  /**
   * Dispatches to uploadFrameTexture (grayscale) or uploadFrameTextureRgb (color) based on
   * `meta.sampleFormat` - lets every caller (viewport-controller.js's single-frame GPU tier) use
   * one call site regardless of which kind of texture a given instance actually resolves to,
   * instead of duplicating the sampleFormat check at every call site. `onDecoded` (the OPFS
   * decoded-form cache optimization) is grayscale-only - a color upload's only real decode work is
   * gunzip itself, which OPFS already caches as the compressed payload; there's no separate
   * rebias step worth persisting a second copy for, so `onDecoded` is silently ignored for color.
   */
  // `options.textureKey` (getGpuFrameCacheKey) shares the frame and `options.isWanted` (asked after the wait and again
  // after the decode, right before the texture takes the frame slot) guards it, both like uploadVolumeTexture's: not
  // wanted any more -> null, and the slot keeps the frame it had. With a textureKey but no shared registry, the returned meta
  // carries `frameId` (gpuFrameId, which reads every pixel): several loads of one picture, each with a meta of its own,
  // are told from another picture's by it. With the registry they get one entry and so one meta, and frameId is null.
  async uploadFrameTextureAuto(meta, rawBytes, options = {}) {
    this._assertLive();
    const keyed = await this._beginKeyedUpload("frame", options.textureKey, options.isWanted);
    if (keyed && keyed.unwanted) return null;
    if (keyed && keyed.meta) return keyed.meta;
    try {
      if (gpuIsColorSampleFormat(meta.sampleFormat)) return await this.uploadFrameTextureRgb(meta, rawBytes, { keyed, isWanted: options.isWanted, textureKey: options.textureKey });
      return await this.uploadFrameTexture(meta, rawBytes, { ...options, keyed });
    } catch (error) {
      if (keyed) keyed.fail();
      throw error;
    }
  }

  /**
   * Uploads a frame-stack texture (see studies.imageStackTexture) into a WebGL2 2D texture
   * ARRAY - one layer per independent original frame (a non-MPR-eligible multi-image series, or
   * a cine/multiframe instance's own frames), no cross-layer interpolation - unlike
   * uploadVolumeTexture's TEXTURE_3D, where trilinear blending across slices is the whole point,
   * this format makes no spatial-coherence claim at all (see dcmnorm's own ContentKind::FrameStack
   * doc). Layer order is exactly the caller-supplied source order (a request
   * lists its images in display order) - this class doesn't reorder or infer anything about it. Same
   * upload discipline as uploadVolumeTexture/uploadFrameTexture; call drawStackFrame afterward
   * with the desired `layer`.
   */
  // Chunked, resident layer by layer: the whole stack in one gl.texImage3D (300-800 MB for
  // a large series) blocked the main thread for long enough to stop a scroll dead at the lossy ->
  // lossless swap, and a hot open (lossy frames already purged) showed nothing until all of it was
  // in. Storage is allocated once (texStorage3D) and becomes this.stackTexture/stackMeta at once
  // (`onResident(stackMeta)` fires then); layers follow with texSubImage3D a few per animation
  // frame (UPLOAD_SLICE_BUDGET_MS), the layer on screen first and then outward from whichever layer
  // the pane shows now (prioritizeStackLayer / whenStackLayerUploaded re-centre the rest). A layer
  // counts as resident only once uploaded (isStackLayerUploaded): callers draw or read it then, and
  // whenStackLayerUploaded(layer) moves it to the front and resolves as soon as it lands.
  // Resolves with stackMeta once every layer is in. A newer stack upload, dispose() or
  // `isStillRelevant()` false stop it between layers (error.uploadCancelled, or rendererDisposed)
  // and delete the texture; nothing is ever uploaded into a deleted texture. onDecoded fires only
  // after the last layer, so the caller's decoded OPFS write never competes with the upload.
  // `rawBytes` may also be the cached entry's File (gpuStackTextureRangeReadable): its layers are then read by
  // byte range as they go up, the layer on screen first, so a hot stack shows without reading the whole file.
  // `rawBytes` may also be a slab source (gpuIsSlabSource): `meta` is then its first slab's
  // texture meta with `depth` the whole stack's, and the layers come slab by slab as the reader
  // needs them (GpuSlabLayerReader), the slab of the layer on screen first; with `source.slots`
  // fewer than the stack's layers, only a window of that many layers around the one on screen is
  // on the GPU (GpuStackLayerSchedule `slots`), and such an upload never completes: it follows the
  // reader until it is cancelled.
  async uploadStackTexture(meta, rawBytes, { onDecoded, firstLayer = 0, isStillRelevant, onResident, textureKey } = {}) {
    this._assertLive();
    const adopted = this.adoptSharedStack(textureKey, onResident);
    if (adopted) return adopted;
    const token = this._beginStackUpload();
    const expected = meta.width * meta.height * meta.depth;
    const layerLength = meta.width * meta.height;
    let samples = null;
    let effectiveIntercept;
    let decodeWasFree = true;
    let rebias = null;
    let layerReader = null;
    const slabSource = gpuIsSlabSource(rawBytes) ? rawBytes : null;
    let stackMetaRef = null;
    if (slabSource) {
      if (meta.sampleFormat !== "uint16" && meta.sampleFormat !== "int16") throw new Error(`Frame stack slab sampleFormat ${meta.sampleFormat} is not grayscale`);
      effectiveIntercept = meta.sampleFormat === "int16" ? meta.rescaleIntercept - 32768 * meta.rescaleSlope : meta.rescaleIntercept;
      layerReader = (schedule) => new GpuSlabLayerReader(slabSource, {
        schedule,
        convert: (response, range) => gpuConvertGraySlab(stackMetaRef, response, range, layerLength),
      });
    } else if (gpuIsBlob(rawBytes)) {
      if (!gpuStackTextureRangeReadable(meta, rawBytes.size)) {
        throw new Error(`Frame stack texture file (${rawBytes.size} bytes, ${meta.compression || "none"}/${meta.sampleFormat}) cannot be read by layer`);
      }
      const signed = meta.sampleFormat === "int16";
      effectiveIntercept = signed ? meta.rescaleIntercept - 32768 * meta.rescaleSlope : meta.rescaleIntercept;
      layerReader = (schedule) => new GpuBlobLayerReader(rawBytes, {
        layerBytes: layerLength * 2,
        schedule,
        convert: (bytes) => {
          const layer = new Uint16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 2);
          if (signed) for (let i = 0; i < layer.length; i++) layer[i] ^= 0x8000;
          return layer;
        },
      });
    } else {
      ({ samples, effectiveIntercept, decodeWasFree, rebias } = await this._decodeSamples(meta, rawBytes, { deferRebias: true }));
    }
    this._assertStackUploadCurrent(token, isStillRelevant);
    if (samples && samples.length !== expected) {
      throw new Error(`Frame stack texture sample count (${samples.length}) does not match declared dims (${expected} expected)`);
    }

    const gl = this.gl;
    const depth = meta.depth;
    // A slab stack's per-layer defaults fill in as its slabs arrive; until then a layer uses the stack-wide ones.
    const layerArray = (values) => {
      const list = Array.isArray(values) ? values : [];
      if (!slabSource) return list;
      const out = new Array(depth);
      const start = Number(meta.frameStart) || 0;
      for (let i = 0; i < list.length && start + i < depth; i++) out[start + i] = list[i];
      return out;
    };
    stackMetaRef = {
      width: meta.width,
      height: meta.height,
      depth: meta.depth,
      rescaleSlope: meta.rescaleSlope,
      effectiveIntercept,
      lossless: meta.lossless,
      downsampled: meta.downsampled,
      nativeWidth: meta.nativeWidth,
      nativeHeight: meta.nativeHeight,
      nativeDepth: meta.nativeDepth,
      defaultWindowCenter: meta.defaultWindowCenter != null ? meta.defaultWindowCenter : null,
      defaultWindowWidth: meta.defaultWindowWidth != null ? meta.defaultWindowWidth : null,
      defaultWindowFromRange: meta.defaultWindowFromRange === true, // absent from a host on an older dcmnorm
      invert: !!meta.invert,
      // Per-layer overrides of the three stack-wide fields above (see dcmnorm's
      // TextureMeta::layer_default_windows) - empty for textures cached before they existed.
      layerWindowCenters: layerArray(meta.layerWindowCenters),
      layerWindowWidths: layerArray(meta.layerWindowWidths),
      layerWindowFromRange: layerArray(meta.layerWindowFromRange),
      layerInvert: layerArray(meta.layerInvert),
      ...(slabSource ? { slabFrames: slabSource.slabFrames, residentLayers: Math.min(depth, slabSource.slots || depth) } : {}),
    };
    await this._uploadStackLayersChunked(meta, {
      token, firstLayer, isStillRelevant, onResident, textureKey, internalFormat: gl.R16UI, format: gl.RED_INTEGER, type: gl.UNSIGNED_SHORT,
      alignment: 2, filter: gl.NEAREST, slots: slabSource ? slabSource.slots : null,
      stackMeta: stackMetaRef,
      layerData: (layer) => {
        const start = layer * layerLength;
        if (rebias) rebias(start, start + layerLength);
        return samples.subarray(start, start + layerLength);
      },
      layerReader,
      rewrite: (response, range) => gpuConvertGraySlab(stackMetaRef, response, range, layerLength),
    });
    if (onDecoded && samples && !decodeWasFree) onDecoded(samples, effectiveIntercept);
    return this.stackMeta;
  }

  /**
   * One stack layer's own default window + invert, falling back to the stack-wide values. A
   * multi-image series can mix value ranges (16-bit fluoro frames + an 8-bit dose sheet), and a frame
   * without a window has its own range, so the stack-wide default is wrong for the others.
   */
  stackLayerDefaults(layer) {
    const meta = this.stackMeta;
    if (!meta) return { windowCenter: null, windowWidth: null, windowFromRange: false, invert: false };
    const center = meta.layerWindowCenters ? meta.layerWindowCenters[layer] : undefined;
    const width = meta.layerWindowWidths ? meta.layerWindowWidths[layer] : undefined;
    const invert = meta.layerInvert ? meta.layerInvert[layer] : undefined;
    const hasLayerWindow = Number.isFinite(center) && Number.isFinite(width);
    return {
      windowCenter: hasLayerWindow ? center : meta.defaultWindowCenter,
      windowWidth: hasLayerWindow ? width : meta.defaultWindowWidth,
      windowFromRange: hasLayerWindow ? !!(meta.layerWindowFromRange && meta.layerWindowFromRange[layer]) : !!meta.defaultWindowFromRange,
      invert: typeof invert === "boolean" ? invert : !!meta.invert,
    };
  }

  /**
   * Color counterpart to uploadStackTexture - uploads an already-decoded `rgb8` frame-stack
   * texture as a WebGL2 RGB8 2D texture array. Same slot-reuse/isColor convention as
   * uploadFrameTextureRgb, same chunked, layer-by-layer residency.
   */
  async uploadStackTextureRgb(meta, rawBytes, { firstLayer = 0, isStillRelevant, onResident, textureKey } = {}) {
    this._assertLive();
    const adopted = this.adoptSharedStack(textureKey, onResident);
    if (adopted) return adopted;
    const token = this._beginStackUpload();
    const color = gpuColorFormat(this.gl, meta.sampleFormat);
    const expected = meta.width * meta.height * meta.depth * color.bytes;
    const layerLength = meta.width * meta.height * color.bytes;
    // A slab source, as in uploadStackTexture.
    const slabSource = gpuIsSlabSource(rawBytes) ? rawBytes : null;
    // The cached entry's File: layers read by byte range as they go up, as in uploadStackTexture.
    const fromFile = gpuIsBlob(rawBytes);
    if (fromFile && !gpuStackTextureRangeReadable(meta, rawBytes.size)) {
      throw new Error(`Frame stack texture file (${rawBytes.size} bytes, ${meta.compression || "none"}/${meta.sampleFormat}) cannot be read by layer`);
    }
    const rgb = fromFile || slabSource ? null : await this._decodeRgbSamples(meta, rawBytes);
    this._assertStackUploadCurrent(token, isStillRelevant);
    if (rgb && rgb.length !== expected) {
      throw new Error(`Frame stack texture RGB byte count (${rgb.length}) does not match declared dims (${expected} expected)`);
    }

    // RGB8 is a normalized (non-integer) format: hardware LINEAR filtering works directly.
    const gl = this.gl;
    await this._uploadStackLayersChunked(meta, {
      token, firstLayer, isStillRelevant, onResident, textureKey, internalFormat: color.internalFormat, format: color.format, type: gl.UNSIGNED_BYTE,
      alignment: 1, filter: gl.LINEAR, slots: slabSource ? slabSource.slots : null,
      stackMeta: {
        width: meta.width,
        height: meta.height,
        depth: meta.depth,
        isColor: true,
        lossless: meta.lossless,
        downsampled: meta.downsampled,
        nativeWidth: meta.nativeWidth,
        nativeHeight: meta.nativeHeight,
        nativeDepth: meta.nativeDepth,
        ...(slabSource ? { slabFrames: slabSource.slabFrames, residentLayers: Math.min(meta.depth, slabSource.slots || meta.depth) } : {}),
      },
      layerData: (layer) => rgb.subarray(layer * layerLength, (layer + 1) * layerLength),
      layerReader: slabSource
        ? (schedule) => new GpuSlabLayerReader(slabSource, { schedule, convert: (response, range) => gpuConvertRgbSlab(meta, response, range, layerLength) })
        : fromFile ? (schedule) => new GpuBlobLayerReader(rawBytes, { layerBytes: layerLength, schedule, convert: (bytes) => bytes }) : null,
      rewrite: (response, range) => gpuConvertRgbSlab(meta, response, range, layerLength),
    });
    return this.stackMeta;
  }

  // Whether rewriteStackLayers can write into the current stack: every layer of it is on the GPU (not a window of it).
  canRewriteStackLayers() {
    const r = this._stackRewrite;
    return !!(r && !this.disposed && this.stackTexture === r.texture);
  }

  // Layers range.start..+range.count of the current stack written again from `response` ({texture, dataBytes}: a slab of that
  // range): a frame that couldn't be shown when the stack went up (black in it), asked for again. Panes that share the stack
  // see it too. -> false when the stack is no longer current or is a window (a window's slabs are asked for again anyway).
  rewriteStackLayers(range, response) {
    if (!this.canRewriteStackLayers()) return false;
    const { texture, rewrite, format, type, alignment, meta } = this._stackRewrite;
    if (range.start < 0 || range.start + range.count > meta.depth) return false;
    const data = rewrite(response, range);
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, texture);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, alignment);
    for (let i = 0; i < range.count; i++) gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, range.start + i, meta.width, meta.height, 1, format, type, data.layer(i));
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);
    return true;
  }

  // A stack another pane finished uploading under `key`: current at once, every layer in. A stack still being
  // built by another pane is not shared (its upload follows that pane's scroll and relevance): this pane builds its own.
  // Synchronous, like the cancellation of the previous stack that follows when there is nothing to adopt.
  adoptSharedStack(key, onResident) {
    const meta = this._adoptReadyTexture("stack", key);
    if (!meta) return null;
    if (onResident) onResident(meta);
    return meta;
  }

  // True once `layer` of the current stack is on the GPU - every layer of a stack whose
  // upload finished. Drawing or reading a layer before that would show the empty storage.
  isStackLayerUploaded(layer) {
    if (!this.stackTexture || !this.stackMeta) return false;
    return !this._stackSchedule || this._stackSchedule.isUploaded(Math.round(layer));
  }

  // Whether `layer` is on the GPU or its data is at hand and it goes up within a slice or two: true
  // for every stack but one that comes in slabs, whose layer may still be on the network.
  isStackLayerLocal(layer) {
    if (this.isStackLayerUploaded(layer)) return true;
    if (!this.stackTexture || !this.stackMeta) return false;
    return !this._stackReader || !this._stackReader.isLocal || this._stackReader.isLocal(Math.round(layer));
  }

  // The texture-array layer that holds stack layer `layer`: itself, or its slot when only a window
  // of the stack is on the GPU. -1 when not resident.
  _stackSlot(layer) {
    if (!this._stackSchedule) return layer;
    return this._stackSchedule.slotOf(layer);
  }

  // Re-centres the rest of a stack upload on the layer the pane shows now, so the upload follows
  // the reader's scroll. A no-op once the stack is complete. A slab reader waiting for another
  // slab is woken, so the upload turns to the new layer's slab at once.
  prioritizeStackLayer(layer) {
    if (!this._stackSchedule || this._stackSchedule.complete) return;
    this._stackSchedule.setCenter(layer);
    this._releaseUnwantedLayerWaiters();
    if (this._stackReader && this._stackReader.wake) this._stackReader.wake();
  }

  // Whether the pane plays a video: the current stack, and one to come, then read ahead of the layer on screen.
  setStackPlaying(playing) {
    this._stackPlaying = !!playing;
    if (!this._stackSchedule) return;
    this._stackSchedule.setPlaying(playing);
    this._releaseUnwantedLayerWaiters();
  }

  // Only the window around the layer on screen goes up in a windowed stack: whoever waits for a layer that the reader has
  // scrolled away from would wait for ever.
  _releaseUnwantedLayerWaiters() {
    const schedule = this._stackSchedule;
    if (!schedule.windowed || this._stackLayerWaiters.length === 0) return;
    const wanted = schedule.window();
    const waiters = this._stackLayerWaiters;
    this._stackLayerWaiters = waiters.filter((waiter) => wanted.has(waiter.layer));
    for (const waiter of waiters) if (!wanted.has(waiter.layer)) waiter.resolve(false);
  }

  // Resolves true as soon as `layer` of the current stack is uploaded (at once if it already is),
  // false when that stack is cancelled, replaced or disposed first, or the window of a windowed one moves away from the
  // layer. Moves the layer to the front
  // of the upload and starts the next slice now rather than at the next animation frame.
  whenStackLayerUploaded(layer) {
    if (!this.stackTexture || !this.stackMeta) return Promise.resolve(false);
    const target = Math.max(0, Math.min(this.stackMeta.depth - 1, Math.round(layer) || 0));
    this.prioritizeStackLayer(target);
    if (this.isStackLayerUploaded(target)) return Promise.resolve(true);
    return new Promise((resolve) => {
      this._stackLayerWaiters.push({ layer: target, resolve });
      if (this._wakeUploadSlice) this._wakeUploadSlice();
    });
  }

  _settleStackLayerWaiters(layer) {
    if (this._stackLayerWaiters.length === 0) return;
    const remaining = [];
    for (const waiter of this._stackLayerWaiters) {
      if (layer == null) waiter.resolve(false);
      else if (waiter.layer === layer) waiter.resolve(true);
      else remaining.push(waiter);
    }
    this._stackLayerWaiters = layer == null ? [] : remaining;
  }

  // Starts a stack upload: cancels any still in progress (its loop stops at its next
  // check, its waiters get false) and drops the current stack, whose pane key the caller has
  // already cleared. Returns the token the new upload checks between layers.
  _beginStackUpload() {
    this._stackUploadToken = (this._stackUploadToken || 0) + 1;
    this._dropStack();
    return this._stackUploadToken;
  }

  _dropStack() {
    this._releaseTexture("stack");
    this.stackMeta = null;
    // A windowed upload waiting for the reader to scroll, and a slab reader's waits, end here.
    if (this._stackSchedule && this._stackSchedule.close) this._stackSchedule.close();
    if (this._stackReader && this._stackReader.close) this._stackReader.close();
    this._stackSchedule = null;
    this._stackReader = null;
    this._forgetLastDraw("drawStackFrame");
    this._settleStackLayerWaiters(null);
  }

  _assertStackUploadCurrent(token, isStillRelevant) {
    this._assertLive();
    if (token === this._stackUploadToken && (!isStillRelevant || isStillRelevant())) return;
    throw stackUploadCancelledError();
  }

  // Allocates immutable storage for the whole stack, makes it the current stack (no layer
  // resident yet) and fills it layer by layer across animation frames (gpuRunChunkedLayerUpload).
  // Resolves once complete, or throws (and drops the stack) when cancelled. Bindings and
  // UNPACK_ALIGNMENT are set again for every layer: other uploads/draws on this context run in between.
  // `slots`: only that many layers on the GPU, a window around the layer on screen (see
  // GpuStackLayerSchedule); null for the whole stack.
  // `rewrite(response, range)`: a slab's {layer(i)} as this stack's layers (gpuConvertGraySlab / gpuConvertRgbSlab), kept for
  // rewriteStackLayers once the whole stack is on the GPU.
  async _uploadStackLayersChunked(meta, { token, firstLayer, isStillRelevant, onResident, textureKey, internalFormat, format, type, alignment, filter, stackMeta, layerData, layerReader, slots = null, rewrite = null }) {
    const gl = this.gl;
    const texture = gl.createTexture();
    this._stackRewrite = null;
    const schedule = new GpuStackLayerSchedule(meta.depth, firstLayer, { slots });
    schedule.setPlaying(this._stackPlaying);
    const allocated = { ...meta, depth: schedule.slots };
    // Out of GPU memory is only reported through getError: clear what earlier calls left,
    // so what is read below belongs to this stack.
    for (let i = 0; i < 16 && gl.getError() !== gl.NO_ERROR; i++);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, texture);
    gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, internalFormat, meta.width, meta.height, schedule.slots);
    if (gl.getError() === gl.OUT_OF_MEMORY) {
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);
      gl.deleteTexture(texture);
      throw stackOutOfMemoryError(allocated, gpuTexelBytes(gl, internalFormat));
    }
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);
    // A ranged reader or a slab reader reads layers ahead in this schedule's order and hands each over once.
    const reader = layerReader ? layerReader(schedule) : null;
    const dataFor = reader ? (layer) => reader.take(layer) : layerData;
    // Registered while it is built so the key is taken; other panes adopt it once complete (markReady below).
    const entry = this._holdTexture("stack", texture, stackMeta, {
      key: textureKey, bytes: meta.width * meta.height * schedule.slots * (gpuTexelBytes(gl, internalFormat)), building: true,
    });
    this.stackMeta = stackMeta;
    this._stackSchedule = schedule;
    this._stackReader = reader;
    if (onResident) onResident(stackMeta);

    const startedAt = performance.now();
    let slices = 0;
    let outOfMemory = false;
    const completed = await gpuRunChunkedLayerUpload({
      schedule,
      budgetMs: GpuVolumeRenderer.UPLOAD_SLICE_BUDGET_MS,
      now: () => performance.now(),
      isCancelled: () => outOfMemory || this.disposed || token !== this._stackUploadToken || (isStillRelevant && !isStillRelevant()),
      nextSlice: () => { slices++; return this._nextUploadSlice(); },
      uploadLayer: (layer) => {
        const data = dataFor(layer);
        // Its slot: the layer itself, or (windowed) a free slot or the one of the layer farthest from the one on screen.
        const slot = schedule.claimSlot(layer);
        gl.bindTexture(gl.TEXTURE_2D_ARRAY, texture);
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, alignment);
        gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, slot, meta.width, meta.height, 1, format, type, data);
        gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);
        // Storage can be committed lazily, so the first uploads may be where memory runs out.
        if (gl.getError() === gl.OUT_OF_MEMORY) outOfMemory = true;
      },
      onLayerUploaded: (layer) => this._settleStackLayerWaiters(layer),
      prepareLayer: reader ? (layer) => reader.prepare(layer) : undefined,
      layerReady: reader && reader.isLocal ? (layer) => reader.isLocal(layer) : undefined,
    }).catch((error) => {
      // A cache read failed part way: the stack is incomplete, drop it like a cancel and report why.
      if (this.stackTexture === texture && !this.disposed) this._dropStack();
      throw error;
    });
    if (!completed) {
      // A newer upload or dispose() already dropped it; only a relevance cancel or running out of
      // memory still owns it.
      if (this.stackTexture === texture && !this.disposed) this._dropStack();
      this._assertLive();
      if (outOfMemory && token === this._stackUploadToken) throw stackOutOfMemoryError(allocated, gpuTexelBytes(gl, internalFormat));
      throw stackUploadCancelledError();
    }
    if (entry) this._registry.markReady(entry);
    if (rewrite && !schedule.windowed) this._stackRewrite = { texture, rewrite, format, type, alignment, meta };
    console.log(`[gpu-volume] stack upload: ${meta.width}x${meta.height}x${meta.depth} in ${slices + 1} slices, ${(performance.now() - startedAt).toFixed(0)}ms`);
  }

  // The next upload slice: the next animation frame of the canvas' own window, a timer when it
  // never comes (a hidden window or tab runs no animation frames), or at once when a pane waits
  // for a layer (whenStackLayerUploaded).
  _nextUploadSlice() {
    const win = (this.canvas.ownerDocument && this.canvas.ownerDocument.defaultView) || window;
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        if (this._wakeUploadSlice === finish) this._wakeUploadSlice = null;
        resolve();
      };
      this._wakeUploadSlice = finish;
      // A pane is waiting for a layer: the next task, not the next frame - still a real yield, so
      // input and painting run between slices.
      if (this._stackLayerWaiters.length > 0) {
        win.setTimeout(finish, 0);
        return;
      }
      if (typeof win.requestAnimationFrame === "function") win.requestAnimationFrame(finish);
      win.setTimeout(finish, GpuVolumeRenderer.UPLOAD_SLICE_FALLBACK_MS);
    });
  }

  /**
   * Dispatches to uploadStackTexture (grayscale) or uploadStackTextureRgb (color) - the
   * frame-stack counterpart to uploadFrameTextureAuto, same reasoning.
   */
  async uploadStackTextureAuto(meta, rawBytes, options) {
    if (gpuIsColorSampleFormat(meta.sampleFormat)) {
      return this.uploadStackTextureRgb(meta, rawBytes, options);
    }
    return this.uploadStackTexture(meta, rawBytes, options);
  }

  /**
   * Resizes the backing canvas' drawing-buffer to match its displayed CSS size (accounting for
   * devicePixelRatio) and updates the GL viewport - call before drawPlane/drawFrame whenever the
   * pane's on-screen size may have changed (layout change, window resize).
   *
   * Sizes off the canvas' PARENT element, not the canvas itself: a `display:none` element's own
   * clientWidth/clientHeight are always 0 regardless of its CSS-specified size, which matters
   * because callers now deliberately draw into this canvas WHILE it's still hidden (see
   * ViewportController.showGpuCanvas's own doc - drawing before reveal, not after, is what makes
   * the lossy->lossless swap seamless instead of flashing a 1x1-then-correct frame). The parent
   * (`.viewport-area`, always laid out/visible regardless of which child surface is shown) has
   * the real target size the whole time.
   */
  // Shared mode: only the pane canvas (2d) is sized; each draw sets the shared context's viewport to it.
  resize() {
    const gl = this.gl;
    // The canvas' own window's scale: a pane on a secondary-screen surface sits on a
    // monitor whose devicePixelRatio can differ from this page's.
    const canvasWindow = (this.canvas.ownerDocument && this.canvas.ownerDocument.defaultView) || window;
    const dpr = canvasWindow.devicePixelRatio || 1;
    const sizingSource = this.canvas.parentElement || this.canvas;
    const displayWidth = Math.max(1, Math.round(sizingSource.clientWidth * dpr));
    const displayHeight = Math.max(1, Math.round(sizingSource.clientHeight * dpr));
    if (this.canvas.width !== displayWidth || this.canvas.height !== displayHeight) {
      this.canvas.width = displayWidth;
      this.canvas.height = displayHeight;
    }
    if (!this._shared) gl.viewport(0, 0, this.canvas.width, this.canvas.height);
  }

  // Draws at the size that the canvas has, for one that is on no page (movie-save.js), instead of resize().
  useCanvasSize() {
    if (!this._shared) this.gl.viewport(0, 0, this.canvas.width, this.canvas.height);
  }

  // Shared mode: the shared canvas covers this pane's size and its viewport is set to it; false while the context is
  // lost (nothing is drawn then). Per-pane mode: the pane's own context, viewport set by resize().
  // `scale` < 1 draws a smaller image that _present(scale) stretches over the pane (shared mode only: drawVolume while
  // dragging); per-pane mode always draws at the pane's size.
  _beginDraw(scale = 1) {
    return !this._shared || this._shared.beginDraw(this.canvas, scale);
  }

  // Shared mode: the draw just made is copied into the pane's canvas, in the same task (preserveDrawingBuffer: false).
  _present(scale = 1) {
    if (this._shared) this._shared.present(this.canvas, scale);
  }

  /**
   * Draws one oblique plane (or, with slabThicknessMm > 0, a thick slab) through the uploaded
   * volume texture - the GPU-side equivalent of dicom_io::volume::reformat_plane_values, entirely
   * local (no network). `origin`/`rowDir`/`colDir` are patient/LPS mm, matching PlaneParams'
   * convention exactly (row/colDir need not be pre-normalized - the shader normalizes them).
   *
   * params: { origin: [x,y,z], rowDir: [x,y,z], colDir: [x,y,z], spacingMm,
   *           rowSpacingMm = spacingMm, viewWidth, viewHeight,
   *           windowCenter, windowWidth, slabThicknessMm = 0, slabProjection = "mip",
   *           interpolation = "trilinear" }
   * The plane is a picture of viewWidth x viewHeight pixels, each spacingMm wide and rowSpacingMm high, its middle at
   * `origin`, fitted into the canvas (gpuPlaneSpacing): what the pane's overlays take it for, whatever the canvas's
   * size in device pixels.
   * interpolation "nearest" samples the nearest voxel (texelFetch); anything else is the R16F
   * texture's hardware trilinear filter. mpr-controller.js's GPU mode draws trilinear
   * always: it has no settle pass that would replace a nearest-sampled drag frame.
   */
  drawPlane(params) {
    // A colour map or a fused overlay: gpu-fusion.js's program, same plane and window.
    if (params && params.fusion && typeof this._drawFusedPlane === "function") return this._drawFusedPlane(params);
    const gl = this.gl;
    if (!this.volumeTexture || !this.volumeMeta) {
      throw new Error("drawPlane called before uploadVolumeTexture");
    }
    if (!this._beginDraw()) return;
    this._lastDraw = { method: "drawPlane", params };
    const meta = this.volumeMeta;
    const u = this.volumeUniforms;

    gl.useProgram(this.volumeProgram);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_3D, this.volumeTexture);
    gl.uniform1i(u.uVolume, 0);

    gl.uniform3i(u.uVolumeDims, meta.width, meta.height, meta.depth);
    // Rescale (per layer) was applied at upload; only the power-of-two valueScale is left.
    gl.uniform1f(u.uValueScale, meta.valueScale);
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
    gl.uniform3fv(u.uPlaneRowDir, normalize3(params.rowDir));
    gl.uniform3fv(u.uPlaneColDir, normalize3(params.colDir));
    gl.uniform2fv(u.uPlaneSpacingMm, gpuPlaneSpacing(this.canvas, params));

    const windowCenter = params.windowCenter != null ? params.windowCenter : meta.defaultWindowCenter;
    const windowWidth = params.windowWidth != null ? params.windowWidth : meta.defaultWindowWidth;
    gl.uniform1f(u.uWindowCenter, windowCenter != null ? windowCenter : 0);
    gl.uniform1f(u.uWindowWidth, gpuWindowWidth(windowWidth, meta.defaultWindowFromRange));
    gl.uniform1i(u.uInvert, meta.invert ? 1 : 0);

    const slabThicknessMm = params.slabThicknessMm > 0 ? params.slabThicknessMm : 0;
    let slabSamples = 1;
    let slabStepMm = 0;
    if (slabThicknessMm > 0) {
      const step = Math.max(0.05, Math.min(meta.rowSpacingMm, meta.colSpacingMm, meta.sliceSpacingMm || Infinity));
      slabSamples = Math.max(2, Math.min(GpuVolumeRenderer.MAX_SLAB_SAMPLES, Math.round(slabThicknessMm / step) + 1));
      slabStepMm = slabThicknessMm / (slabSamples - 1);
    }
    gl.uniform1i(u.uSlabSamples, slabSamples);
    gl.uniform1f(u.uSlabStepMm, slabStepMm);
    gl.uniform1i(u.uSlabProjection, SLAB_PROJECTION_CODES[params.slabProjection] ?? SLAB_PROJECTION_CODES.mip);
    const [filledLo, filledHi] = gpuFilledLayers(meta);
    gl.uniform2f(u.uFilledZ, filledLo, filledHi);

    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    if (params.segments) this._drawSegmentsOnPlane(params); // gpu-segments.js
    this._present();
  }

  /**
   * Volume rendering: casts one ray per pixel through the resident R16F volume - the same texture MPR draws
   * from, nothing else is uploaded but a 4 KB transfer-function lookup table. The camera is orthographic and uses
   * drawPlane's plane convention: the pixel grid is the plane through `origin` spanned by `rowDir` (screen right) and
   * `colDir` (screen down) at `spacingMm` per pixel, and every ray runs along rowDir x colDir (into the screen),
   * through the whole volume (both sides of the plane), so MPR's trackball, orientation cube and labels serve as
   * the 3D camera as they are.
   *
   * params: { origin, rowDir, colDir, spacingMm, viewWidth, viewHeight (as drawPlane's),
   *           mode: "composite" | "mip" | "minip" | "average",
   *           lookupTable (composite: RGBA8 Uint8Array, transfer-functions.js vrBuildLookupTable), lookupKey,
   *           tfLow, tfWidth (composite: the physical range the table spans now, i.e. the pane's window),
   *           windowCenter, windowWidth (projections: the VOI window),
   *           shading = true, stepMm, referenceStepMm = 1, renderScale = 1,
   *           cropMin = [0,0,0], cropMax = [1,1,1] (fractions of the volume along its texel axes),
   *           clipPlane = null | { point, normal } (patient mm: only the half-space the normal points into is drawn),
   *           minipFloor (MinIP: only the part of each ray between its first and last sample above it) }
   * Composite: front-to-back, opacity corrected for stepMm against referenceStepMm, early termination at 0.98, a
   * jittered first sample (no wood-grain rings), Blinn-Phong headlight shading from on-the-fly central-difference
   * gradients in patient mm (anisotropic voxels handled; no gradient volume, which would cost 2-4x the volume's
   * memory). renderScale < 1 renders fewer pixels and stretches them (interactive quality, shared context only).
   */
  drawVolume(params) {
    const gl = this.gl;
    if (!this.volumeTexture || !this.volumeMeta) {
      throw new Error("drawVolume called before uploadVolumeTexture");
    }
    const program = this._ensureVolumeRenderProgram();
    const renderScale = this._shared && params.renderScale > 0 && params.renderScale < 1 ? params.renderScale : 1;
    if (!this._beginDraw(renderScale)) return;
    this._lastDraw = { method: "drawVolume", params };
    const meta = this.volumeMeta;
    const u = program.uniforms;
    const size = gpuScaledSize(this.canvas, renderScale);
    const mode = VOLUME_RENDER_MODE_CODES[params.mode] ?? VOLUME_RENDER_MODE_CODES.composite;

    gl.useProgram(program.program);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_3D, this.volumeTexture);
    gl.uniform1i(u.uVolume, 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, mode === VOLUME_RENDER_MODE_CODES.composite ? this._ensureTransferTexture(params.lookupTable, params.lookupKey) : this._ensureTransferTexture(null, null));
    gl.uniform1i(u.uTransfer, 1);
    gl.activeTexture(gl.TEXTURE0);

    gl.uniform3i(u.uVolumeDims, meta.width, meta.height, meta.depth);
    gl.uniform1f(u.uValueScale, meta.valueScale || 1);
    gl.uniform2f(u.uCanvasSize, size.width, size.height);
    gl.uniform3fv(u.uOrigin, meta.origin);
    gl.uniform3fv(u.uRowVector, meta.rowDir);
    gl.uniform3fv(u.uColVector, meta.colDir);
    gl.uniform3fv(u.uSliceNormal, meta.normalDir);
    gl.uniform3f(u.uSpacingMm, meta.colSpacingMm, meta.rowSpacingMm, Math.max(meta.sliceSpacingMm || 0, 1e-6));

    const rowDir = normalize3(params.rowDir);
    const colDir = normalize3(params.colDir);
    gl.uniform3fv(u.uPlaneOrigin, params.origin);
    gl.uniform3fv(u.uPlaneRowDir, rowDir);
    gl.uniform3fv(u.uPlaneColDir, colDir);
    gl.uniform1f(u.uPlaneSpacingMm, gpuPlaneSpacing(this.canvas, params)[0] / renderScale);

    const stepMm = params.stepMm > 0 ? params.stepMm : Math.max(0.05, Math.min(meta.rowSpacingMm, meta.colSpacingMm, meta.sliceSpacingMm || Infinity) * 0.75);
    gl.uniform1f(u.uStepMm, stepMm);
    gl.uniform1f(u.uOpacityExponent, stepMm / (params.referenceStepMm > 0 ? params.referenceStepMm : 1));
    gl.uniform1i(u.uMode, mode);
    gl.uniform1i(u.uShading, params.shading === false ? 0 : 1);
    const tfWidth = params.tfWidth > 0 ? params.tfWidth : 1;
    gl.uniform1f(u.uTfLow, params.tfLow != null ? params.tfLow : 0);
    gl.uniform1f(u.uTfWidth, tfWidth);
    const windowCenter = params.windowCenter != null ? params.windowCenter : (meta.defaultWindowCenter != null ? meta.defaultWindowCenter : 0);
    const windowWidth = params.windowWidth != null ? params.windowWidth : (meta.defaultWindowWidth != null ? meta.defaultWindowWidth : 1);
    gl.uniform1f(u.uWindowCenter, windowCenter);
    gl.uniform1f(u.uWindowWidth, gpuWindowWidth(windowWidth, meta.defaultWindowFromRange));
    gl.uniform1i(u.uInvert, meta.invert ? 1 : 0);
    const cropMin = params.cropMin || [0, 0, 0];
    const cropMax = params.cropMax || [1, 1, 1];
    gl.uniform3fv(u.uCropMin, cropMin);
    gl.uniform3fv(u.uCropMax, cropMax);
    const clip = params.clipPlane && Array.isArray(params.clipPlane.point) && Array.isArray(params.clipPlane.normal) ? params.clipPlane : null;
    gl.uniform1i(u.uClipEnabled, clip ? 1 : 0);
    gl.uniform3fv(u.uClipPoint, clip ? clip.point : [0, 0, 0]);
    gl.uniform3fv(u.uClipNormal, clip ? normalize3(clip.normal) : [0, 0, 1]);
    gl.uniform1f(u.uMinipFloor, Number.isFinite(params.minipFloor) ? params.minipFloor : -1e30);

    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    if (params.segments) this._drawSegmentsInVolume(params, renderScale); // gpu-segments.js
    this._present(renderScale);
  }

  // The ray-casting program, compiled on first use (it is the largest shader, and most panes never draw 3D) and kept
  // with the context's other programs: on the shared context every pane of the window uses the one program, and a
  // restored context (new programs object) compiles it again.
  _ensureVolumeRenderProgram() {
    const holder = this._shared ? this._shared.programs : this;
    if (!holder.volumeRenderProgram) {
      const program = gpuCompileProgram(this.gl, FULLSCREEN_TRIANGLE_VS, VOLUME_RENDER_FS);
      holder.volumeRenderProgram = { program, uniforms: gpuCollectUniformLocations(this.gl, program, VOLUME_RENDER_UNIFORM_NAMES) };
    }
    return holder.volumeRenderProgram;
  }

  // Warms the ray-casting program (compile + link) so the first switch to 3D does not pay for it; idempotent.
  prepareVolumeRender() {
    if (this.disposed || !this.gl || (this._shared && this._shared.lost)) return false;
    this._ensureVolumeRenderProgram();
    return true;
  }

  // This renderer's transfer-function lookup texture (RGBA8, N x 1, LINEAR), uploaded again only when `key` changes.
  // A null table leaves a 1 x 1 transparent texture bound (the projections do not read it, but the sampler needs one).
  _ensureTransferTexture(table, key) {
    const gl = this.gl;
    const wanted = table ? key || `lut:${table.length}` : "empty";
    if (this._transferTexture && this._transferKey === wanted) return this._transferTexture;
    if (!this._transferTexture) this._transferTexture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this._transferTexture);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    const data = table || new Uint8Array(4);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, data.length / 4, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, data);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this._transferKey = wanted;
    return this._transferTexture;
  }

  /**
   * Draws the uploaded frame texture with pan/zoom/window-level - the GPU-side equivalent of the
   * 2D large-image path (studies.imageTexture), entirely local. `panX`/`panY` are in output
   * pixels (screen space, centered), `zoom` is a plain scale factor (1.0 = one texel per output
   * pixel at devicePixelRatio 1).
   *
   * params: { panX = 0, panY = 0, zoom = 1, windowCenter, windowWidth, centred = false }
   * `centred` puts each grey sample at the middle of its pixel's area, where the rest of the viewer (overlays,
   * measurements, probe, the rendered image, a colour frame) has it. Without it a sample is at its pixel's top-left
   * corner, so the picture is half a pixel up and to the left: movie-save.js, which draws one output pixel per texel,
   * allows for that itself.
   */
  drawFrame(params) {
    const gl = this.gl;
    if (!this.frameTexture || !this.frameMeta) {
      throw new Error("drawFrame called before uploadFrameTexture");
    }
    if (!this._beginDraw()) return;
    this._lastDraw = { method: "drawFrame", params };
    const meta = this.frameMeta;
    if (meta.isColor) {
      this._drawFrameColor(params);
      this._present();
      return;
    }
    const u = this.frameUniforms;

    gl.useProgram(this.frameProgram);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.frameTexture);
    gl.uniform1i(u.uFrame, 0);

    gl.uniform2i(u.uFrameDims, meta.width, meta.height);
    gl.uniform1f(u.uRescaleSlope, meta.rescaleSlope);
    gl.uniform1f(u.uRescaleIntercept, meta.effectiveIntercept);
    gl.uniform2f(u.uCanvasSize, this.canvas.width, this.canvas.height);
    gl.uniform2f(u.uPan, params.panX || 0, params.panY || 0);
    gl.uniform1f(u.uZoom, params.zoom || 1);
    gl.uniform1f(u.uSampleAt, params.centred ? 0.5 : 0);

    const windowCenter = params.windowCenter != null ? params.windowCenter : meta.defaultWindowCenter;
    const windowWidth = params.windowWidth != null ? params.windowWidth : meta.defaultWindowWidth;
    gl.uniform1f(u.uWindowCenter, windowCenter != null ? windowCenter : 0);
    gl.uniform1f(u.uWindowWidth, gpuWindowWidth(windowWidth, meta.defaultWindowFromRange));
    gl.uniform1i(u.uInvert, meta.invert ? 1 : 0);

    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    this._present();
  }

  /**
   * Color counterpart to drawFrame's grayscale body - same pan/zoom/fit math, but samples an
   * ordinary (non-integer) sampler2D directly via `texture()` instead of manually bilinear-
   * interpolating over texelFetch, and has no window/level or invert uniforms (color has neither
   * concept). Called from drawFrame when frameMeta.isColor is set; never called directly by
   * viewport-controller.js.
   */
  _drawFrameColor(params) {
    const gl = this.gl;
    const meta = this.frameMeta;
    const u = this.frameColorUniforms;

    gl.useProgram(this.frameColorProgram);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.frameTexture);
    gl.uniform1i(u.uFrame, 0);

    gl.uniform2i(u.uFrameDims, meta.width, meta.height);
    gl.uniform2f(u.uCanvasSize, this.canvas.width, this.canvas.height);
    gl.uniform2f(u.uPan, params.panX || 0, params.panY || 0);
    gl.uniform1f(u.uZoom, params.zoom || 1);

    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  /**
   * Draws one layer of the uploaded frame-stack texture with pan/zoom/window-level - the
   * GPU-side equivalent of drawFrame, for a texture holding many independent frames instead of
   * one. Same params/convention as drawFrame, plus `layer` (0-based, into the exact order
   * uploadStackTexture received it in - e.g. the caller's own selectedFrameIndex/
   * selectedSeriesImageIndex, so this must never be re-derived or assumed here).
   *
   * params: { layer, panX = 0, panY = 0, zoom = 1, windowCenter, windowWidth, centred = false }
   */
  drawStackFrame(params) {
    const gl = this.gl;
    if (!this.stackTexture || !this.stackMeta) {
      throw new Error("drawStackFrame called before uploadStackTexture");
    }
    if (!this._beginDraw()) return;
    this._lastDraw = { method: "drawStackFrame", params };
    const meta = this.stackMeta;
    if (meta.isColor) {
      this._drawStackFrameColor(params);
      this._present();
      return;
    }
    const u = this.stackUniforms;
    const layer = Math.max(0, Math.min(meta.depth - 1, Math.round(params.layer || 0)));

    gl.useProgram(this.stackProgram);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.stackTexture);
    gl.uniform1i(u.uStack, 0);

    gl.uniform2i(u.uStackDims, meta.width, meta.height);
    gl.uniform1i(u.uLayer, Math.max(0, this._stackSlot(layer)));
    gl.uniform1f(u.uRescaleSlope, meta.rescaleSlope);
    gl.uniform1f(u.uRescaleIntercept, meta.effectiveIntercept);
    gl.uniform2f(u.uCanvasSize, this.canvas.width, this.canvas.height);
    gl.uniform2f(u.uPan, params.panX || 0, params.panY || 0);
    gl.uniform1f(u.uZoom, params.zoom || 1);
    gl.uniform1f(u.uSampleAt, params.centred ? 0.5 : 0);

    const layerDefaults = this.stackLayerDefaults(layer);
    const windowCenter = params.windowCenter != null ? params.windowCenter : layerDefaults.windowCenter;
    const windowWidth = params.windowWidth != null ? params.windowWidth : layerDefaults.windowWidth;
    gl.uniform1f(u.uWindowCenter, windowCenter != null ? windowCenter : 0);
    gl.uniform1f(u.uWindowWidth, gpuWindowWidth(windowWidth, layerDefaults.windowFromRange));
    gl.uniform1i(u.uInvert, layerDefaults.invert ? 1 : 0);

    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    this._present();
  }

  /**
   * Color counterpart to drawStackFrame's grayscale body - see _drawFrameColor's own doc for why
   * this samples a plain sampler2DArray via `texture()` instead of manually interpolating.
   */
  _drawStackFrameColor(params) {
    const gl = this.gl;
    const meta = this.stackMeta;
    const u = this.stackColorUniforms;
    const layer = Math.max(0, Math.min(meta.depth - 1, Math.round(params.layer || 0)));

    gl.useProgram(this.stackColorProgram);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.stackTexture);
    gl.uniform1i(u.uStack, 0);

    gl.uniform2i(u.uStackDims, meta.width, meta.height);
    gl.uniform1i(u.uLayer, Math.max(0, this._stackSlot(layer)));
    gl.uniform2f(u.uCanvasSize, this.canvas.width, this.canvas.height);
    gl.uniform2f(u.uPan, params.panX || 0, params.panY || 0);
    gl.uniform1f(u.uZoom, params.zoom || 1);

    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  /**
   * Repeats the last draw, for a caller about to read this canvas: with preserveDrawingBuffer:false
   * the buffer is cleared after each composite, so it must be read in the same task as a draw.
   * Replaying the draw itself means a reader needs no knowledge of which tier the pane is on (the plain-2D volume path was black because a caller's own list of tiers missed it).
   * Returns false when the texture of that draw has since been replaced (a stale upload landing with
   * no draw after it): a repeat would paint a different image than the pane shows, so don't.
   */
  // Shared mode: the pane canvas (2d) keeps its pixels, but a repeat is still the one rule: it also re-checks the texture.
  redrawLast() {
    if (this.disposed || !this._lastDraw || (this._shared && this._shared.lost)) return false;
    this[this._lastDraw.method](this._lastDraw.params);
    return true;
  }

  _forgetLastDraw(method) {
    if (this._lastDraw && this._lastDraw.method === method) this._lastDraw = null;
  }

  /** Releases every GL resource this instance owns, including (per-pane mode) the context itself (via
   * WEBGL_lose_context) - important for multi-pane layouts, since browsers cap the number of
   * live WebGL contexts a page may hold (Chrome: ~16) well below what a busy 2x2+ MPR layout
   * could otherwise accumulate across pane switches if contexts were only garbage-collected.
   * Shared mode: its holds on registry textures are released and the window's context stays. */
  // A pane can be torn down (layout change, a window on another screen closing) while one of the async
  // uploads below is waiting on its decode: they check this before touching GL, so a late upload ends
  // with a recognisable error (rendererDisposed) the pane ignores instead of a TypeError on a null context.
  // The shared context being lost ends an upload the same way: its textures went with the context. `epoch`
  // (_contextEpoch() before an await) also catches a loss and restore during that await.
  _assertLive(epoch) {
    const shared = this._shared;
    const contextLost = !!(shared && (shared.lost || (epoch != null && epoch !== shared.epoch)));
    if (!this.disposed && this.gl && !contextLost) return;
    const error = new Error(contextLost && !this.disposed ? "GPU context lost" : "GPU renderer disposed");
    error.rendererDisposed = true;
    if (contextLost) error.contextLost = true;
    throw error;
  }

  _contextEpoch() {
    return this._shared ? this._shared.epoch : null;
  }

  // The shared context was lost: every texture went with it. Uploads in progress stop at their next check, panes
  // waiting for a stack layer get false, and the pane is told so it stops drawing from what is gone.
  _onSharedContextLost() {
    this._stackUploadToken++;
    this._stackSchedule = null;
    this._settleStackLayerWaiters(null);
    for (const kind of ["volume", "frame", "stack"]) {
      this._slotEntries[kind] = null;
      this[`${kind}Texture`] = null;
      this[`${kind}Meta`] = null;
    }
    this._probeFbo = null;
    this._volumeReadFbo = null;
    this._volumeReadTarget = null;
    this._transferTexture = null;
    this._transferKey = null;
    this._lastDraw = null;
    gpuNotify(this.onContextLost);
  }

  // Restored with new programs: the pane uploads again what it shows (its render path reads them from OPFS).
  _onSharedContextRestored(programs) {
    this._adoptPrograms(programs);
    gpuNotify(this.onContextRestored);
  }

  dispose() {
    if (this.disposed) return;
    if (typeof this.releaseFusionResources === "function") this.releaseFusionResources(); // lookup textures
    const gl = this.gl;
    for (const kind of ["volume", "frame", "stack"]) this._releaseTexture(kind);
    this.releaseVolumeSpare();
    this._stackUploadToken++;
    if (this._stackSchedule && this._stackSchedule.close) this._stackSchedule.close();
    if (this._stackReader && this._stackReader.close) this._stackReader.close();
    this._stackSchedule = null;
    this._stackReader = null;
    this._settleStackLayerWaiters(null);
    if (this._probeFbo && gl) gl.deleteFramebuffer(this._probeFbo);
    if (this._volumeReadFbo && gl) gl.deleteFramebuffer(this._volumeReadFbo);
    if (this._volumeReadTarget && gl) gl.deleteRenderbuffer(this._volumeReadTarget.renderbuffer);
    if (this._transferTexture && gl && !(this._shared && this._shared.lost)) gl.deleteTexture(this._transferTexture);
    this._transferTexture = null;
    this._transferKey = null;
    if (this._shared) {
      // The shared context stays for the window's other (and later) panes.
      this._shared.detach(this);
    } else if (gl) {
      if (this.volumeProgram) gl.deleteProgram(this.volumeProgram);
      if (this.frameProgram) gl.deleteProgram(this.frameProgram);
      if (this.stackProgram) gl.deleteProgram(this.stackProgram);
      if (this.frameColorProgram) gl.deleteProgram(this.frameColorProgram);
      if (this.stackColorProgram) gl.deleteProgram(this.stackColorProgram);
      if (this.volumeConvertProgram) gl.deleteProgram(this.volumeConvertProgram);
      if (this.volumeReadProgram) gl.deleteProgram(this.volumeReadProgram);
      if (this.volumeRenderProgram) gl.deleteProgram(this.volumeRenderProgram.program);
      const loseContext = gl.getExtension("WEBGL_lose_context");
      if (loseContext) loseContext.loseContext();
      if (this._ownsContext) GPU_CONTEXT_STATS.released++;
    }
    this.volumeTexture = null;
    this.frameTexture = null;
    this.stackTexture = null;
    this._probeFbo = null;
    this._volumeReadFbo = null;
    this._volumeReadTarget = null;
    this.volumeProgram = null;
    this.frameProgram = null;
    this.stackProgram = null;
    this.frameColorProgram = null;
    this.stackColorProgram = null;
    this.volumeConvertProgram = null;
    this.volumeReadProgram = null;
    this.volumeRenderProgram = null;
    this.gl = null;
    this.disposed = true;
  }

  // ---- Raw sample readback (hover HU/SUV probe) ----
  // A single-texel gl.readPixels against whichever texture is already resident, NOT a retained
  // CPU-side samples array - uploadVolumeTexture's own doc explains why keeping the decoded
  // Uint16Array alive is rejected for a 100+MB volume, and that reasoning applies here too. A 1x1
  // readback per hover (throttled to one per animation frame by the caller) is cheap and needs no
  // extra memory. Returns the RAW sample (before rescale slope/intercept - callers combine with
  // this renderer's own volumeMeta/frameMeta/stackMeta.rescaleSlope/effectiveIntercept, exactly
  // like the shaders do), or null if nothing is resident yet or the coordinate is out of bounds.
  // Integer coordinates, texel space (0,0 is the first row/col as uploaded - same convention
  // texImage2D/texImage3D were given, no display-side flip involved).

  // Both guard against meta.isColor: an RGB8 texture isn't RED_INTEGER-readback-compatible the
  // way the grayscale R16UI textures are, and a single scalar "value" has no meaning for a color
  // triple anyway - the hover HU/SUV probe simply doesn't apply to color (see the color-image
  // plan's own scope notes; this is not a gap to fill, color was never in the probe's design).
  readFrameValue(x, y) {
    const meta = this.frameMeta;
    if (!this.frameTexture || !meta || meta.isColor || x < 0 || y < 0 || x >= meta.width || y >= meta.height) return null;
    const gl = this.gl;
    return this._readTexel(() => {
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.frameTexture, 0);
    }, x, y);
  }

  readStackValue(layer, x, y) {
    const meta = this.stackMeta;
    // A layer not uploaded yet holds no samples.
    if (!this.stackTexture || !meta || meta.isColor || layer < 0 || layer >= meta.depth || x < 0 || y < 0 || x >= meta.width || y >= meta.height || !this.isStackLayerUploaded(Math.floor(layer))) {
      return null;
    }
    const gl = this.gl;
    return this._readTexel(() => {
      gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, this.stackTexture, 0, this._stackSlot(Math.floor(layer)));
    }, x, y);
  }

  // The volume is R16F: the value is the STORED float (physical / valueScale, see
  // volumeMeta), not an integer sample - volumeMeta.rescaleSlope/effectiveIntercept are
  // valueScale/0 so the callers' shared formula stays right. Exact for |value| <= 2048, within
  // half-float rounding above that.
  readVolumeValue(x, y, z) {
    const meta = this.volumeMeta;
    if (!this.volumeTexture || !meta || z < 0 || z >= meta.depth || x < 0 || y < 0 || x >= meta.width || y >= meta.height) {
      return null;
    }
    const values = this.readVolumeFloats(z, x, y, 1, 1);
    return values ? values[0] : null;
  }

  // A width x height rectangle at (x, y) of volume layer `layer` as stored floats (Float32Array,
  // row-major, row y first), or null when nothing is resident, the rectangle isn't wholly inside
  // the layer, or the read failed. With a renderable R16F (EXT_color_buffer_float/_half_float)
  // the layer is attached and read as RGBA/FLOAT, WebGL2's guaranteed read for a float color
  // buffer; otherwise (or if that read fails) VOLUME_READ_FS copies the rectangle's float bits
  // into an R32UI target that every WebGL2 context can render to and read. Both are exact.
  readVolumeFloats(layer, x, y, width, height) {
    const meta = this.volumeMeta;
    if (!this.volumeTexture || !meta) return null;
    const z = Math.floor(layer);
    const x0 = Math.floor(x);
    const y0 = Math.floor(y);
    const w = Math.floor(width);
    const h = Math.floor(height);
    if (!(z >= 0) || z >= meta.depth || w <= 0 || h <= 0 || x0 < 0 || y0 < 0 || x0 + w > meta.width || y0 + h > meta.height) return null;
    if (this._volumeFloatRenderable) {
      const direct = this._readVolumeFloatsDirect(z, x0, y0, w, h);
      if (direct) return direct;
    }
    return this._readVolumeFloatsViaShader(z, x0, y0, w, h);
  }

  _readVolumeFloatsDirect(z, x0, y0, w, h) {
    const gl = this.gl;
    if (!this._probeFbo) this._probeFbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, this._probeFbo);
    try {
      gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, this.volumeTexture, 0, z);
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) return null;
      gl.readBuffer(gl.COLOR_ATTACHMENT0);
      const rgba = new Float32Array(w * h * 4);
      gl.readPixels(x0, y0, w, h, gl.RGBA, gl.FLOAT, rgba);
      if (gl.getError() !== gl.NO_ERROR) return null;
      const out = new Float32Array(w * h);
      for (let i = 0; i < out.length; i++) out[i] = rgba[i * 4];
      return out;
    } finally {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    }
  }

  _readVolumeFloatsViaShader(z, x0, y0, w, h) {
    const gl = this.gl;
    if (!this._volumeReadFbo) this._volumeReadFbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, this._volumeReadFbo);
    try {
      let target = this._volumeReadTarget;
      if (!target || target.width < w || target.height < h) {
        // Grown, never shrunk: the largest read so far (a whole layer, for auto window) is reused.
        const targetWidth = Math.max(w, target ? target.width : 0);
        const targetHeight = Math.max(h, target ? target.height : 0);
        if (target) gl.deleteRenderbuffer(target.renderbuffer);
        const renderbuffer = gl.createRenderbuffer();
        gl.bindRenderbuffer(gl.RENDERBUFFER, renderbuffer);
        gl.renderbufferStorage(gl.RENDERBUFFER, gl.R32UI, targetWidth, targetHeight);
        gl.bindRenderbuffer(gl.RENDERBUFFER, null);
        gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, renderbuffer);
        target = this._volumeReadTarget = { renderbuffer, width: targetWidth, height: targetHeight };
      }
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) return null;
      const u = this.volumeReadUniforms;
      gl.useProgram(this.volumeReadProgram);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_3D, this.volumeTexture);
      gl.uniform1i(u.uVolume, 0);
      gl.uniform3i(u.uRegionOrigin, x0, y0, z);
      gl.viewport(0, 0, w, h);
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.BLEND);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.readBuffer(gl.COLOR_ATTACHMENT0);
      const bits = new Uint32Array(w * h * 4);
      gl.readPixels(0, 0, w, h, gl.RGBA_INTEGER, gl.UNSIGNED_INT, bits);
      if (gl.getError() !== gl.NO_ERROR) return null;
      const out = new Float32Array(w * h);
      const outBits = new Uint32Array(out.buffer);
      for (let i = 0; i < out.length; i++) outBits[i] = bits[i * 4];
      return out;
    } finally {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      if (!this._shared) gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    }
  }

  // ---- Region readback (ROI statistics, src/viewer/measurements.js) ----
  // Raw samples of a width x height texel rectangle at (x, y) of the frame texture, a stack layer or a volume
  // layer, row-major with row y first (texture rows as uploaded, like the single-texel reads above). One readPixels
  // per call (the same FBO as the probe). null for colour, nothing resident, or a rectangle not inside the texture.
  // A volume layer comes back as stored floats (Float32Array, readVolumeFloats), frame/stack as Uint16Array.
  readRegion(kind, x, y, width, height, layer = 0) {
    const gl = this.gl;
    let meta;
    let attach;
    if (kind === "volume") return this.readVolumeFloats(layer, x, y, width, height);
    if (kind === "frame") {
      meta = this.frameMeta;
      if (!this.frameTexture || !meta) return null;
      attach = () => gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.frameTexture, 0);
    } else if (kind === "stack") {
      meta = this.stackMeta;
      const texture = this.stackTexture;
      if (!texture || !meta || !(layer >= 0) || layer >= meta.depth) return null;
      if (!this.isStackLayerUploaded(Math.floor(layer))) return null; // not uploaded yet
      const textureLayer = this._stackSlot(Math.floor(layer));
      attach = () => gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, texture, 0, textureLayer);
    } else {
      return null;
    }
    if (meta.isColor) return null;
    const x0 = Math.floor(x);
    const y0 = Math.floor(y);
    const w = Math.floor(width);
    const h = Math.floor(height);
    // The caller indexes the result as w x h, so a rectangle not wholly inside the texture is refused, not clipped.
    if (w <= 0 || h <= 0 || x0 < 0 || y0 < 0 || x0 + w > meta.width || y0 + h > meta.height) return null;
    if (!this._probeFbo) this._probeFbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, this._probeFbo);
    let out = null;
    try {
      attach();
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) return null;
      gl.readBuffer(gl.COLOR_ATTACHMENT0);
      out = this._readRawSamples(x0, y0, w, h);
    } finally {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    }
    return out;
  }

  static SINGLE_CHANNEL_READ_MIN = 65536; // samples: 1 MB by the guaranteed read

  // The raw samples of a rectangle of the unsigned-integer texture that is attached to the bound framebuffer, or null when they
  // can't be read. RGBA_INTEGER/UNSIGNED_INT is the one combination WebGL2 guarantees for such an attachment. The single-channel
  // one is cheaper, which counts for a whole image only, and a driver can offer it and still refuse it (the guaranteed one is
  // then used from there on) or lose the context over it. A failed read leaves zeros, which must never pass for samples.
  _readRawSamples(x, y, width, height) {
    const gl = this.gl;
    const single = width * height > GpuVolumeRenderer.SINGLE_CHANNEL_READ_MIN && !this._singleReadRefused
      && gl.getParameter(gl.IMPLEMENTATION_COLOR_READ_FORMAT) === gl.RED_INTEGER
      && gl.getParameter(gl.IMPLEMENTATION_COLOR_READ_TYPE) === gl.UNSIGNED_SHORT;
    const out = new Uint16Array(width * height);
    if (single) {
      // Tightly packed rows: with the default PACK_ALIGNMENT of 4 an odd width of 2-byte samples pads every row,
      // the buffer is then too small and readPixels fails (INVALID_OPERATION), leaving zeros.
      const alignment = gl.getParameter(gl.PACK_ALIGNMENT);
      gl.pixelStorei(gl.PACK_ALIGNMENT, 1);
      try {
        gl.readPixels(x, y, width, height, gl.RED_INTEGER, gl.UNSIGNED_SHORT, out);
      } finally {
        gl.pixelStorei(gl.PACK_ALIGNMENT, alignment);
      }
      if (gl.getError() === gl.NO_ERROR && !gl.isContextLost()) return out;
    }
    const rgba = new Uint32Array(width * height * 4);
    gl.readPixels(x, y, width, height, gl.RGBA_INTEGER, gl.UNSIGNED_INT, rgba);
    // A lost context says so once, then reports no error.
    if (gl.getError() !== gl.NO_ERROR || gl.isContextLost()) return null;
    if (single) this._singleReadRefused = true;
    for (let i = 0; i < out.length; i++) out[i] = rgba[i * 4] & 0xffff;
    return out;
  }

  // ---- Auto window/level (whole-layer histogram) ----
  // Same FBO readback as the probe above, but of a whole layer: the 1st-99th percentile of the
  // raw samples, converted to physical values, so a few saturated/burned-in pixels don't stretch
  // the window. `source` is ViewportController._resolveGpuProbeSource()'s shape. A volume samples
  // up to AUTO_WINDOW_MAX_VOLUME_LAYERS evenly spaced slices. Returns null for color or when
  // nothing readable is resident.
  static AUTO_WINDOW_MAX_VOLUME_LAYERS = 16;
  static AUTO_WINDOW_LOW_PERCENTILE = 0.01;
  static AUTO_WINDOW_HIGH_PERCENTILE = 0.99;

  computeAutoWindow(source) {
    if (!source) return null;
    const gl = this.gl;
    let meta;
    const attachments = [];
    if (source.kind === "frame") {
      meta = this.frameMeta;
      if (!this.frameTexture || !meta) return null;
      attachments.push(() => gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.frameTexture, 0));
    } else if (source.kind === "stack") {
      meta = this.stackMeta;
      if (!this.stackTexture || !meta) return null;
      const layer = Math.max(0, Math.min(meta.depth - 1, Math.floor(source.layer || 0)));
      if (!this.isStackLayerUploaded(layer)) return null; // not uploaded yet
      const slot = this._stackSlot(layer);
      attachments.push(() => gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, this.stackTexture, 0, slot));
    } else if (source.kind === "volume") {
      return this._computeVolumeAutoWindow();
    } else {
      return null;
    }
    if (meta.isColor) return null;

    const histogram = new Uint32Array(65536);
    let total = 0;
    if (!this._probeFbo) this._probeFbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, this._probeFbo);
    try {
      for (const attach of attachments) {
        attach();
        if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) continue;
        gl.readBuffer(gl.COLOR_ATTACHMENT0);
        const samples = this._readRawSamples(0, 0, meta.width, meta.height);
        if (!samples) continue;
        for (let i = 0; i < samples.length; i++) histogram[samples[i]]++;
        total += samples.length;
      }
    } finally {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    }
    return gpuAutoWindowFromHistogram(histogram, total, (raw) => raw * meta.rescaleSlope + meta.effectiveIntercept, meta.rescaleSlope);
  }

  // The R16F volume: the same 65536-bin histogram, binned by gpuHalfSortKey (every half
  // float value has its own bin, in value order), so the percentiles are exact as before.
  _computeVolumeAutoWindow() {
    const meta = this.volumeMeta;
    if (!this.volumeTexture || !meta) return null;
    const histogram = new Uint32Array(65536);
    let total = 0;
    const count = Math.min(meta.depth, GpuVolumeRenderer.AUTO_WINDOW_MAX_VOLUME_LAYERS);
    for (let i = 0; i < count; i++) {
      const z = Math.floor(((i + 0.5) * meta.depth) / count);
      const values = this.readVolumeFloats(z, 0, 0, meta.width, meta.height);
      if (!values) continue;
      for (let j = 0; j < values.length; j++) histogram[gpuHalfSortKey(gpuFloatToHalfBits(values[j]))]++;
      total += values.length;
    }
    return gpuAutoWindowFromHistogram(histogram, total, (key) => gpuHalfBitsToFloat(gpuHalfSortKeyToBits(key)) * meta.valueScale, 1);
  }

  // `attach` binds exactly one texture/layer to COLOR_ATTACHMENT0 of the (lazily created, reused)
  // probe FBO - R16UI is one of GLES3/WebGL2's required color-renderable integer formats, so this
  // is always framebuffer-complete for a frame/stack texture this class itself uploaded as R16UI
  // (the R16F volume reads through readVolumeFloats instead).
  _readTexel(attach, x, y) {
    const gl = this.gl;
    if (!this._probeFbo) this._probeFbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, this._probeFbo);
    attach();
    let value = null;
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE) {
      gl.readBuffer(gl.COLOR_ATTACHMENT0);
      const samples = this._readRawSamples(Math.floor(x), Math.floor(y), 1, 1);
      if (samples) value = samples[0];
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return value;
  }
}

// The 1st-99th percentile window of a 65536-bin histogram; `toPhysical(bin)` maps a bin to its
// physical value, `minWidth` is the narrowest window returned (one sample step).
function gpuAutoWindowFromHistogram(histogram, total, toPhysical, minWidth) {
  if (total === 0) return null;

  const percentileBin = (fraction) => {
    const target = fraction * total;
    let cumulative = 0;
    for (let bin = 0; bin < histogram.length; bin++) {
      cumulative += histogram[bin];
      if (cumulative >= target) return bin;
    }
    return histogram.length - 1;
  };
  let lowBin = percentileBin(GpuVolumeRenderer.AUTO_WINDOW_LOW_PERCENTILE);
  let highBin = percentileBin(GpuVolumeRenderer.AUTO_WINDOW_HIGH_PERCENTILE);
  if (highBin <= lowBin) {
    // Mostly-uniform image (the percentiles collapsed) - fall back to the full occupied range.
    lowBin = histogram.findIndex((count) => count > 0);
    for (highBin = histogram.length - 1; highBin > lowBin && histogram[highBin] === 0; highBin--);
  }
  const low = Math.min(toPhysical(lowBin), toPhysical(highBin));
  const high = Math.max(toPhysical(lowBin), toPhysical(highBin));
  return { windowCenter: (low + high) / 2, windowWidth: Math.max(high - low, Math.abs(minWidth) || 1) };
}

// ---- Half float (the R16F volume) ----
// IEEE 754 binary16: 1 sign, 5 exponent, 10 mantissa bits; integers are exact up to |2048|,
// then the step doubles per power of two (2 up to 4096, 4 up to 8192, ...); max finite 65504.
const GPU_HALF_MAX = 65504;
const gpuHalfScratch = new Float32Array(1);
const gpuHalfScratchBits = new Uint32Array(gpuHalfScratch.buffer);

// float -> half bits, round to nearest even (the value is first rounded to float32, which is
// what the GPU conversion path's shader computes too). Overflow -> +/-Infinity, NaN stays NaN.
function gpuFloatToHalfBits(value) {
  gpuHalfScratch[0] = value;
  const bits = gpuHalfScratchBits[0];
  const sign = (bits >>> 16) & 0x8000;
  const exponent = (bits >>> 23) & 0xff;
  const mantissa = bits & 0x7fffff;
  if (exponent === 0xff) return sign | 0x7c00 | (mantissa ? 0x200 : 0);
  const halfExponent = exponent - 112; // rebias 127 -> 15
  if (halfExponent >= 0x1f) return sign | 0x7c00;
  if (halfExponent <= 0) {
    // Subnormal half (or zero): the implicit 1 joins the mantissa, shifted into 2^-24 units.
    const shift = 14 - halfExponent;
    if (shift > 24) return sign;
    const full = mantissa | 0x800000;
    let half = full >>> shift;
    const remainder = full & ((1 << shift) - 1);
    const halfway = 1 << (shift - 1);
    if (remainder > halfway || (remainder === halfway && (half & 1))) half += 1;
    return sign | half;
  }
  let half = sign | (halfExponent << 10) | (mantissa >>> 13);
  const remainder = mantissa & 0x1fff;
  // A carry out of the mantissa rolls into the exponent, which is exactly the next half value
  // (up to Infinity at the top).
  if (remainder > 0x1000 || (remainder === 0x1000 && (half & 1))) half += 1;
  return half;
}

function gpuHalfBitsToFloat(half) {
  const sign = half & 0x8000 ? -1 : 1;
  const exponent = (half >>> 10) & 0x1f;
  const mantissa = half & 0x3ff;
  if (exponent === 0) return sign * mantissa * 2 ** -24;
  if (exponent === 0x1f) return mantissa ? NaN : sign * Infinity;
  return sign * (1 + mantissa / 1024) * 2 ** (exponent - 15);
}

// Half bits -> a 16-bit key in value order (negatives reversed below positives), so a 65536-bin
// histogram over keys is a value-ordered histogram of every half float. -0 sorts just below +0.
function gpuHalfSortKey(half) {
  return half & 0x8000 ? (~half) & 0xffff : half | 0x8000;
}

function gpuHalfSortKeyToBits(key) {
  return key & 0x8000 ? key & 0x7fff : (~key) & 0xffff;
}

// Converts `count` decoded uint16 samples from `source[sourceStart]` into half-float bits of
// `sample * slope + intercept` at `target[targetStart]`. A range of 65536+ samples goes through a
// 65536-entry lookup table per (slope, intercept), kept in `lutCache` across calls, so a whole
// volume with one rescale builds it once; a smaller range converts directly.
function gpuConvertSamplesToHalf(source, sourceStart, count, slope, intercept, target, targetStart, lutCache = {}) {
  if (count < 65536) {
    for (let i = 0; i < count; i++) target[targetStart + i] = gpuFloatToHalfBits(source[sourceStart + i] * slope + intercept);
    return;
  }
  const key = `${slope}:${intercept}`;
  if (lutCache.key !== key) {
    const lut = lutCache.lut || new Uint16Array(65536);
    for (let raw = 0; raw < 65536; raw++) lut[raw] = gpuFloatToHalfBits(raw * slope + intercept);
    lutCache.key = key;
    lutCache.lut = lut;
  }
  const lut = lutCache.lut;
  for (let i = 0; i < count; i++) target[targetStart + i] = lut[source[sourceStart + i]];
}

// Per-layer rescale (Enhanced multi-frame: a slope/intercept per frame), as
// `[{ rescaleSlope, rescaleIntercept }]` against the meta's own sampleFormat, rebased onto the
// decoded uint16 sample (int16 is rebiased +32768, so intercept - 32768 * slope), or null when the
// meta has no usable per-layer rescale (the single rescaleSlope/rescaleIntercept applies). The
// wire's TextureMeta has one global pair today (dcmnorm bakes per-frame rescale into the
// quantized samples), so this is null for every volume that a source sends now.
function gpuRebiasedLayerRescale(meta) {
  const layers = meta && meta.layerRescale;
  if (!Array.isArray(layers) || layers.length !== meta.depth) return null;
  const rebias = meta.sampleFormat === "int16" ? 32768 : 0;
  const out = [];
  for (const layer of layers) {
    const slope = Number(layer && layer.rescaleSlope);
    const intercept = Number(layer && layer.rescaleIntercept);
    if (!Number.isFinite(slope) || !Number.isFinite(intercept)) return null;
    out.push({ rescaleSlope: slope, rescaleIntercept: intercept - rebias * slope });
  }
  return out;
}

// How uploadVolumeTexture converts the decoded uint16 samples of `meta` into the R16F volume:
// `layerRescale(z)` -> [slope, intercept] of layer z against the decoded sample, and the
// power-of-two `valueScale` the stored values are divided by so the format's whole range (any
// sample 0..65535 of any layer) stays within half float's 65504. A power of two only shifts the
// exponent: precision relative to the value is the same, and dividing by it is exact.
// The texel z range drawPlane draws of a volume: a whole one to its edge (inTexelBounds), one that is still going up
// (meta.filled) only the layers that are in, none while none is.
function gpuFilledLayers(meta) {
  if (!("filled" in meta)) return [-GPU_VOLUME_EDGE, meta.depth - 1 + GPU_VOLUME_EDGE];
  if (!meta.filled) return [1, 0];
  const [first, last] = meta.filled;
  // A plane that reaches past a filled run into a layer not yet in shows background there, not a blend with zeros; at the
  // volume's own edge it reaches as far as a whole volume does.
  return [first === 0 ? -GPU_VOLUME_EDGE : first, last === meta.depth - 1 ? last + GPU_VOLUME_EDGE : last];
}

// What uploadVolumeTexture says of the volume it holds (its volumeMeta), from the payload's `meta` and its conversion plan.
function gpuVolumeMetaOf(meta, plan) {
  return {
    width: meta.width,
    height: meta.height,
    depth: meta.depth,
    // The texture already holds physical / valueScale, so the shared
    // `sample * rescaleSlope + effectiveIntercept` every reader applies (pixel-probe.js,
    // measurements.js, computeAutoWindow) is `stored * valueScale + 0` here.
    sampleType: "float16",
    conversion: null, // "gpu" or "cpu" once it is whole
    valueScale: plan.valueScale,
    rescaleSlope: plan.valueScale,
    effectiveIntercept: 0,
    sourceRescaleSlope: meta.rescaleSlope,
    sourceRescaleIntercept: meta.rescaleIntercept,
    rowSpacingMm: meta.rowSpacingMm,
    colSpacingMm: meta.colSpacingMm,
    sliceSpacingMm: meta.sliceSpacingMm,
    origin: meta.origin,
    rowDir: meta.rowDir,
    colDir: meta.colDir,
    normalDir: meta.normalDir,
    lossless: meta.lossless,
    downsampled: meta.downsampled,
    nativeWidth: meta.nativeWidth,
    nativeHeight: meta.nativeHeight,
    nativeDepth: meta.nativeDepth,
    defaultWindowCenter: meta.defaultWindowCenter != null ? meta.defaultWindowCenter : null,
    defaultWindowWidth: meta.defaultWindowWidth != null ? meta.defaultWindowWidth : null,
    defaultWindowFromRange: meta.defaultWindowFromRange === true, // absent from a host on an older dcmnorm
    invert: !!meta.invert,
  };
}

function gpuVolumeConversionPlan(meta, effectiveIntercept) {
  const perLayer = gpuRebiasedLayerRescale(meta);
  const global = [Number(meta.rescaleSlope), Number(effectiveIntercept)];
  const pairs = perLayer ? perLayer.map((layer) => [layer.rescaleSlope, layer.rescaleIntercept]) : [global];
  let bound = 0;
  for (const [slope, intercept] of pairs) bound = Math.max(bound, Math.abs(intercept), Math.abs(65535 * slope + intercept));
  let valueScale = 1;
  while (bound / valueScale > GPU_HALF_MAX) valueScale *= 2;
  return { valueScale, layerRescale: perLayer ? (z) => pairs[z] : () => global };
}

// A gzip texture payload -> its bytes (GpuVolumeRenderer._decodeSamples/_decodeRgbSamples, and tile-layer.js's
// uploadAsync). Rejects on bytes that are not gzip, or where the browser has no DecompressionStream.
async function gpuGunzipBytes(bytes) {
  if (!window.DecompressionStream) {
    throw new Error("DecompressionStream is not available in this browser");
  }
  // Piped, not written through a writer whose write()/close() promises nobody awaits: on bytes that are not gzip
  // those two rejected unhandled ("uncaught: The compressed data was not valid") next to this call's own rejection
  //. Now a bad payload rejects this call once and the caller decides.
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
  const arrayBuffer = await new Response(stream).arrayBuffer();
  return new Uint8Array(arrayBuffer);
}

// What a frame texture shows, as one string: its cache key (study, series, instance, frame - which says nothing about the
// version), everything its picture depends on besides the pixels (size and native size, so a reduced one differs; rescale;
// default window; invert; colour) and a checksum of the decoded pixels, so an image edited in place differs too. The raw
// and the decoded cached form of one texture give the same string. null without a key.
function gpuFrameId(textureKey, frameMeta, pixels) {
  return textureKey ? `${textureKey}|${gpuPixelChecksum(pixels)}|${JSON.stringify(frameMeta)}` : null;
}

// 32-bit checksum of a typed array's bytes (MurmurHash3's body, word by word): any single changed word changes it.
function gpuPixelChecksum(pixels) {
  let bytes = new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength);
  if (bytes.byteOffset % 4 !== 0) bytes = bytes.slice();
  const words = new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >> 2);
  let h = bytes.byteLength | 0;
  const mix = (word) => {
    let k = Math.imul(word, 0xcc9e2d51);
    k = Math.imul((k << 15) | (k >>> 17), 0x1b873593);
    h ^= k;
    h = (Math.imul((h << 13) | (h >>> 19), 5) + 0xe6546b64) | 0;
  };
  for (let i = 0; i < words.length; i++) mix(words[i]);
  for (let i = words.length * 4; i < bytes.length; i++) mix(bytes[i]);
  return h >>> 0;
}

// The grayscale sample conversion of a texture payload already out of gzip (GpuVolumeRenderer._decodeSamples, and
// tile-layer.js's tile upload): `bytes` -> a Uint16Array ready for an R16UI texture, uint16 as a view, int16 rebiased by
// +32768 into a new array (the caller's bytes untouched), or with `deferRebias` handed back with `rebias(start, end)`,
// in place only when `ownsBytes`. `effectiveIntercept` folds the rebias into the rescale intercept.
function gpuGraySamplesFromBytes(meta, bytes, { deferRebias = false, ownsBytes = false, decodeWasFree = true } = {}) {
  // bytes.byteOffset must be even for a Uint16Array/Int16Array view - true here since gunzip
  // output and a fresh Uint8Array both start at offset 0, but guard explicitly rather than
  // silently misaligning if that ever changes upstream.
  if (bytes.byteOffset % 2 !== 0) {
    bytes = bytes.slice();
    ownsBytes = true;
  }

  if (meta.sampleFormat === "uint16") {
    return {
      samples: new Uint16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 2),
      effectiveIntercept: meta.rescaleIntercept,
      decodeWasFree,
    };
  }
  if (meta.sampleFormat === "int16" && deferRebias) {
    const source = new Uint16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 2);
    const samples = ownsBytes ? source : new Uint16Array(source.length);
    return {
      samples,
      // XOR 0x8000 on the raw bits is the same +32768 rebias as the loop below.
      rebias: (start, end) => {
        for (let i = start; i < end; i++) samples[i] = source[i] ^ 0x8000;
      },
      effectiveIntercept: meta.rescaleIntercept - 32768 * meta.rescaleSlope,
      decodeWasFree: false,
    };
  }
  if (meta.sampleFormat === "int16") {
    const signed = new Int16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 2);
    const rebiased = new Uint16Array(signed.length);
    for (let i = 0; i < signed.length; i++) {
      rebiased[i] = signed[i] + 32768;
    }
    return {
      samples: rebiased,
      effectiveIntercept: meta.rescaleIntercept - 32768 * meta.rescaleSlope,
      decodeWasFree: false,
    };
  }
  throw new Error(`Unsupported texture sampleFormat: ${meta.sampleFormat}`);
}

// ---- One WebGL2 context per window ----

// What each kind of texture slot is drawn with (a replaced texture forgets that draw, see redrawLast).
const GPU_DRAW_METHOD_BY_KIND = Object.freeze({ volume: "drawPlane", frame: "drawFrame", stack: "drawStackFrame" });

// Debug counters, `DV.dvGpuContextStats`: contexts this module created (shared = one per window, perPane = the
// kill switch's), per-pane contexts released, shared-context losses/restores, copies into pane canvases.
const GPU_CONTEXT_STATS = { created: 0, shared: 0, perPane: 0, released: 0, lost: 0, restored: 0, presents: 0 };
if (typeof window !== "undefined") DV.dvGpuContextStats = GPU_CONTEXT_STATS;

function gpuCountContext(kind) {
  GPU_CONTEXT_STATS.created++;
  GPU_CONTEXT_STATS[kind]++;
}

function gpuNotify(callback) {
  if (typeof callback !== "function") return;
  try {
    callback();
  } catch (error) {
    console.warn("[gpu-volume] context callback failed", error);
  }
}

function gpuCreateContext(canvas) {
  return canvas.getContext("webgl2", {
    antialias: false,
    alpha: false,
    depth: false,
    stencil: false,
    preserveDrawingBuffer: false,
    powerPreference: "high-performance",
  });
}

function gpuCompileShader(gl, type, source) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader);
    gl.deleteShader(shader);
    throw new Error(`GPU shader compile failed: ${log}`);
  }
  return shader;
}

function gpuCompileProgram(gl, vsSource, fsSource) {
  const vs = gpuCompileShader(gl, gl.VERTEX_SHADER, vsSource);
  const fs = gpuCompileShader(gl, gl.FRAGMENT_SHADER, fsSource);
  const program = gl.createProgram();
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  // Shaders are flagged for deletion, not deleted outright - GL keeps them alive until the
  // program itself is deleted (dispose()), so this just avoids a separate cleanup list.
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(program);
    gl.deleteProgram(program);
    throw new Error(`GPU program link failed: ${log}`);
  }
  return program;
}

function gpuCollectUniformLocations(gl, program, names) {
  const locations = {};
  for (const name of names) {
    locations[name] = gl.getUniformLocation(program, name);
  }
  return locations;
}

// The programs (volume plane, frame, stack, the two colour ones, and the R16F volume's conversion and readback)
// and their uniform locations, and whether the context can render into R16F.
function gpuBuildPrograms(gl) {
  const build = (fs, names) => {
    const program = gpuCompileProgram(gl, FULLSCREEN_TRIANGLE_VS, fs);
    return [program, gpuCollectUniformLocations(gl, program, names)];
  };
  const [volumeProgram, volumeUniforms] = build(VOLUME_PLANE_FS, VOLUME_UNIFORM_NAMES);
  const [frameProgram, frameUniforms] = build(FRAME_FS, FRAME_UNIFORM_NAMES);
  const [stackProgram, stackUniforms] = build(STACK_FRAME_FS, STACK_UNIFORM_NAMES);
  const [frameColorProgram, frameColorUniforms] = build(FRAME_COLOR_FS, FRAME_COLOR_UNIFORM_NAMES);
  const [stackColorProgram, stackColorUniforms] = build(STACK_COLOR_FS, STACK_COLOR_UNIFORM_NAMES);
  // The R16F volume: its upload conversion (R16UI staging -> R16F layer) and float-bits readback.
  const [volumeConvertProgram, volumeConvertUniforms] = build(VOLUME_CONVERT_FS, VOLUME_CONVERT_UNIFORM_NAMES);
  const [volumeReadProgram, volumeReadUniforms] = build(VOLUME_READ_FS, VOLUME_READ_UNIFORM_NAMES);
  // Enabling either extension makes R16F color-renderable on THIS context (getExtension both
  // queries and enables): the volume upload's GPU conversion and its direct FLOAT readback need
  // it. Without it the volume is converted in JS and read back through readVolumeFloats' shader pass.
  const volumeFloatRenderable = !!(gl.getExtension("EXT_color_buffer_float") || gl.getExtension("EXT_color_buffer_half_float"));
  return {
    volumeProgram, volumeUniforms, frameProgram, frameUniforms, stackProgram, stackUniforms,
    frameColorProgram, frameColorUniforms, stackColorProgram, stackColorUniforms,
    volumeConvertProgram, volumeConvertUniforms, volumeReadProgram, volumeReadUniforms, volumeFloatRenderable,
    // Compiled on first use (GpuVolumeRenderer._ensureVolumeRenderProgram): { program, uniforms }.
    volumeRenderProgram: null,
  };
}

// The kill switch: `?gpuShared=0` (this page), else localStorage `dv-gpu-shared` = "0" (this browser), gives every
// pane its own context again, as before . "1" / anything else / unset = shared. Read once per page.
const GPU_SHARED_STORAGE_KEY = "dv-gpu-shared";
let gpuSharedSwitchMemo = null;

function gpuParseSharedSwitch(value) {
  if (value == null) return true;
  return !["0", "false", "off", "no"].includes(String(value).trim().toLowerCase());
}

function gpuSharedContextEnabled() {
  if (gpuSharedSwitchMemo != null) return gpuSharedSwitchMemo;
  let value = null;
  try {
    if (typeof window !== "undefined" && window.location) value = new URLSearchParams(window.location.search).get("gpuShared");
  } catch (_) {
    value = null;
  }
  if (value == null) {
    try {
      if (typeof localStorage !== "undefined") value = localStorage.getItem(GPU_SHARED_STORAGE_KEY);
    } catch (_) {
      value = null;
    }
  }
  gpuSharedSwitchMemo = gpuParseSharedSwitch(value);
  return gpuSharedSwitchMemo;
}

// Whether panes share a context: the switch is on and no window's shared context has failed to start. The reading
// station's pane limit follows it (hanging-protocol.js hpStationPaneLimit).
function gpuPaneContextsShared() {
  return gpuSharedContextEnabled() && !GpuSharedContext.failures;
}

/**
 * The textures of one shared context, keyed like their OPFS entries (getGpuVolumeCacheKey,
 * getGpuFrameCacheKey, getGpuStackCacheKey) and held by panes (`owners`, the renderers). A texture is deleted when
 * the last pane holding it releases it. An entry is
 *   - "pending": a volume/frame upload in progress; a pane asking for the key waits for `ready` (the entry, or null
 *     when that upload failed) instead of uploading its own copy;
 *   - "building": a stack still going up layer by layer, held by the pane uploading it only;
 *   - "ready": shared.
 * An entry inserted without a key, or under a key already taken, is held the same way but never shared.
 * No total budget: there is none on the client today; a texture lives exactly as long as a pane shows it.
 */
class GpuTextureRegistry {
  constructor({ destroy } = {}) {
    this._destroy = destroy || (() => {});
    this._keyed = new Map();
    this._unkeyed = new Set();
  }

  get(key) {
    return key != null ? this._keyed.get(key) || null : null;
  }

  // Whether `entry` is still the one registered under `key`.
  has(key, entry) {
    return key != null && this._keyed.get(key) === entry;
  }

  insert(key, { kind, texture, meta, bytes = 0, building = false }, owner) {
    const shareable = key != null && !this._keyed.has(key);
    const entry = { key: shareable ? key : null, kind, texture, meta, bytes, state: building ? "building" : "ready", owners: new Set([owner]), ready: null, fillers: new Map() };
    entry.ready = Promise.resolve(entry);
    entry.started = entry.ready;
    if (shareable) this._keyed.set(key, entry);
    else this._unkeyed.add(entry);
    return entry;
  }

  // An upload under `key` has begun: pending, then (a volume shown while it goes up) filling, then ready or failed.
  // `ready` resolves with the entry once it is whole (null: it failed), `started` once it is filling or that.
  beginPending(key, kind, owner) {
    let resolve;
    let start;
    const ready = new Promise((r) => { resolve = r; });
    const started = new Promise((r) => { start = r; });
    const entry = { key, kind, texture: null, meta: null, bytes: 0, state: "pending", owners: new Set([owner]), ready, started, fillers: new Map(), _resolve: resolve, _start: start };
    this._keyed.set(key, entry);
    return entry;
  }

  // The texture exists and is being filled: panes may take it now (fillers: owner -> onFilling(meta)).
  startFilling(entry, { texture, meta, bytes = 0 }) {
    Object.assign(entry, { texture, meta, bytes, state: "filling" });
    entry._start(entry);
    return entry;
  }

  // Another part of a filling texture is in: every pane that holds it is told.
  // -> a promise, settled once each has been told: each in a task of its own (each may draw), so no one task holds the
  // page for all of the panes.
  async notifyFilling(entry) {
    let first = true;
    for (const [owner, onFilling] of [...entry.fillers]) {
      if (!entry.owners.has(owner) || entry.fillers.get(owner) !== onFilling) {
        if (!entry.owners.has(owner)) entry.fillers.delete(owner);
        continue;
      }
      if (!first) await new Promise((resolve) => setTimeout(resolve, 0));
      first = false;
      if (entry.state === "filling") gpuNotify(() => onFilling(entry.meta));
    }
  }

  settlePending(entry, { texture, meta, bytes = 0 }) {
    Object.assign(entry, { texture, meta, bytes, state: "ready" });
    entry.fillers.clear();
    entry._start(entry);
    entry._resolve(entry);
    return entry;
  }

  // A filling one that fails takes its texture with it: every pane that held it lets go of it first.
  failPending(entry) {
    if (entry.state !== "pending" && entry.state !== "filling") return;
    const texture = entry.state === "filling" ? entry.texture : null;
    for (const owner of entry.owners) if (owner && typeof owner._dropSlotEntry === "function") owner._dropSlotEntry(entry);
    entry.state = "failed";
    entry.owners.clear();
    entry.fillers.clear();
    entry.texture = null;
    if (this._keyed.get(entry.key) === entry) this._keyed.delete(entry.key);
    if (texture) this._destroy(texture, entry);
    entry._start(null);
    entry._resolve(null);
  }

  markReady(entry) {
    if (entry.state === "building") entry.state = "ready";
  }

  retain(entry, owner) {
    entry.owners.add(owner);
  }

  // -> true when that was the last holder and the texture was deleted.
  release(entry, owner) {
    if (entry.fillers) entry.fillers.delete(owner);
    if (!entry.owners.delete(owner) || entry.owners.size > 0) return false;
    if (entry.key != null && this._keyed.get(entry.key) === entry) this._keyed.delete(entry.key);
    this._unkeyed.delete(entry);
    const filling = entry.state === "filling";
    entry.state = "released";
    const texture = entry.texture;
    entry.texture = null;
    if (texture) this._destroy(texture, entry);
    // Nobody holds a texture still being filled: its upload stops, and a pane waiting for it whole gets null.
    if (filling) {
      entry.fillers.clear();
      entry._start(null);
      entry._resolve(null);
    }
    return true;
  }

  // The context was lost: every texture is already gone with it. Waiting panes get null.
  clear() {
    for (const entry of [...this._keyed.values(), ...this._unkeyed]) {
      if (entry.state === "pending" || entry.state === "filling") {
        entry._start(null);
        entry._resolve(null);
      }
      if (entry.fillers) entry.fillers.clear();
      entry.state = "lost";
      entry.texture = null;
      entry.owners.clear();
    }
    this._keyed.clear();
    this._unkeyed.clear();
  }

  // What the textures of a kind take, each counted once, also one that is still going up.
  bytesOf(kind) {
    return [...this._keyed.values(), ...this._unkeyed].reduce((sum, entry) => sum + (entry.kind === kind ? entry.bytes || 0 : 0), 0);
  }

  stats() {
    const entries = [...this._keyed.values(), ...this._unkeyed].filter((entry) => entry.state !== "pending");
    return {
      textures: entries.length,
      shared: entries.filter((entry) => entry.owners.size > 1).length,
      bytes: entries.reduce((sum, entry) => sum + (entry.bytes || 0), 0),
      keys: [...this._keyed.keys()],
    };
  }
}

// One per document that holds panes: the main viewer window, and each secondary screen (viewer-surface.html)
// gets its own, a separate document. Created with the first GPU renderer of that document and kept for its life.
const GPU_SHARED_CONTEXTS = typeof WeakMap !== "undefined" ? new WeakMap() : null;

/**
 * The window's WebGL2 context on a detached canvas, its programs and texture registry. A pane draws into the
 * bottom-left `width x height` of it (gl.viewport, so the shaders' gl_FragCoord maths is unchanged) and the result is
 * copied into the pane's own canvas (a "2d" context) in the same task: with preserveDrawingBuffer false the drawing
 * buffer is only valid until the next composite. The canvas only grows (to the largest pane, in 256 px steps).
 * Chosen over one canvas laid over the grid: each pane keeps its own canvas, so its CSS transform/filter (rotate,
 * flip, invert), stacking under the overlays, maximize, hidden panes and Save Image all work unchanged; and over
 * OffscreenCanvas.transferToImageBitmap, which hands over the whole canvas, so panes of different sizes would resize
 * (reallocate) it on every draw.
 */
class GpuSharedContext {
  static failures = 0;

  // The document's shared context, created on first use; null when the switch is off or it failed to start (then the
  // pane makes its own context, and so does every later pane of that document).
  static forCanvas(canvas) {
    if (!GPU_SHARED_CONTEXTS || !gpuSharedContextEnabled()) return null;
    const doc = canvas && canvas.ownerDocument;
    if (!doc || typeof doc.createElement !== "function") return null;
    if (GPU_SHARED_CONTEXTS.has(doc)) return GPU_SHARED_CONTEXTS.get(doc);
    let shared = null;
    try {
      shared = new GpuSharedContext(doc);
    } catch (error) {
      GpuSharedContext.failures++;
      console.warn("[gpu-volume] the shared WebGL2 context did not start; one context per pane in this window", error);
    }
    GPU_SHARED_CONTEXTS.set(doc, shared);
    return shared;
  }

  // The shared context of `element`'s document if one exists already (never creates one).
  static existingFor(element) {
    const doc = element && element.ownerDocument;
    return (GPU_SHARED_CONTEXTS && doc && GPU_SHARED_CONTEXTS.get(doc)) || null;
  }

  // The viewer closes: the document's context goes now rather than when it is collected (browsers cap how many live).
  static release(doc) {
    const shared = GPU_SHARED_CONTEXTS && GPU_SHARED_CONTEXTS.get(doc);
    if (!shared) return;
    GPU_SHARED_CONTEXTS.delete(doc);
    shared.lost = true; // expected: nothing to announce or restore
    const lose = shared.gl.getExtension("WEBGL_lose_context");
    if (lose) lose.loseContext();
    GPU_CONTEXT_STATS.released++;
  }

  // The viewer goes on with another study: the document's context and its programs stay, nothing of the study before
  // does (renew). One that can't be renewed goes, as with release.
  static renew(doc) {
    const shared = GPU_SHARED_CONTEXTS && GPU_SHARED_CONTEXTS.get(doc);
    if (shared && !shared.renew()) GpuSharedContext.release(doc);
  }

  // Every texture is deleted, an upload on its way stops (epoch), and the drawing buffer is a new, empty one. -> false
  // when the context is lost, or a pane still draws into it: then it can't be.
  renew() {
    if (this.lost || this.renderers.size) return false;
    GpuVolumeRenderer._dropVolumeSpare(this);
    this.epoch++;
    for (const entry of [...this.registry._keyed.values(), ...this.registry._unkeyed]) {
      if (entry.texture) this.gl.deleteTexture(entry.texture);
    }
    this.registry.clear();
    this.canvas.width = 1;
    this.canvas.height = 1;
    return true;
  }

  constructor(doc) {
    this.document = doc;
    this.canvas = doc.createElement("canvas");
    this.canvas.width = 1;
    this.canvas.height = 1;
    const gl = gpuCreateContext(this.canvas);
    if (!gl) throw new Error("WebGL2 is not available");
    this.gl = gl;
    this.programs = gpuBuildPrograms(gl);
    this.registry = new GpuTextureRegistry({ destroy: (texture) => { if (!this.lost) gl.deleteTexture(texture); } });
    this.renderers = new Set();
    this.lost = false;
    this.volumeSpare = null; // GpuVolumeRenderer.reserveVolumeTexture
    this.epoch = 0; // +1 on every loss and restore: an upload that awaited across one stops (_assertLive)
    this._targets = new WeakMap(); // pane canvas -> its 2d context
    if (typeof this.canvas.addEventListener === "function") {
      this.canvas.addEventListener("webglcontextlost", (event) => this._handleLost(event), false);
      this.canvas.addEventListener("webglcontextrestored", () => this._handleRestored(), false);
    }
    gpuCountContext("shared");
  }

  attach(renderer) {
    this.renderers.add(renderer);
  }

  detach(renderer) {
    this.renderers.delete(renderer);
  }

  // `scale` < 1 (a 3D pane while it is dragged, drawVolume): the draw covers only scale x the pane's size, and present
  // stretches it over the whole pane.
  beginDraw(target, scale = 1) {
    if (this.lost) return false;
    const { width, height } = gpuScaledSize(target, scale);
    this._ensureSize(width, height);
    this.gl.viewport(0, 0, width, height);
    return true;
  }

  _ensureSize(width, height) {
    const canvas = this.canvas;
    if (canvas.width >= width && canvas.height >= height) return;
    const step = (n) => Math.ceil(n / 256) * 256;
    canvas.width = Math.max(canvas.width, step(width));
    canvas.height = Math.max(canvas.height, step(height));
  }

  // Copies the bottom-left target.width x target.height of the drawing buffer (the draw just made) into `target`.
  present(target, scale = 1) {
    if (this.lost) return false;
    const ctx = this._context2d(target);
    if (!ctx) return false;
    const { width, height } = target;
    const source = gpuScaledSize(target, scale);
    if (source.width !== width || source.height !== height) ctx.imageSmoothingEnabled = true;
    ctx.drawImage(this.canvas, 0, this.canvas.height - source.height, source.width, source.height, 0, 0, width, height);
    GPU_CONTEXT_STATS.presents++;
    return true;
  }

  _context2d(target) {
    let ctx = this._targets.get(target);
    if (!ctx) {
      ctx = target.getContext("2d", { alpha: false });
      if (ctx) this._targets.set(target, ctx);
    }
    return ctx;
  }

  // Handled once for every pane of the window: preventDefault lets the browser restore the context.
  _handleLost(event) {
    if (this.lost) return;
    if (event && typeof event.preventDefault === "function") event.preventDefault();
    this.lost = true;
    this.epoch++;
    GPU_CONTEXT_STATS.lost++;
    console.warn(`[gpu-volume] shared WebGL2 context lost (${this.renderers.size} panes); waiting for it to be restored`);
    this.registry.clear();
    for (const renderer of [...this.renderers]) renderer._onSharedContextLost();
  }

  _handleRestored() {
    if (!this.lost) return;
    try {
      this.programs = gpuBuildPrograms(this.gl);
    } catch (error) {
      console.warn("[gpu-volume] shared WebGL2 context restored but its programs did not build", error);
      return;
    }
    this.lost = false;
    this.epoch++;
    GPU_CONTEXT_STATS.restored++;
    // The drawing buffer is new: the next draw sizes it again.
    this.canvas.width = 1;
    this.canvas.height = 1;
    for (const renderer of [...this.renderers]) renderer._onSharedContextRestored(this.programs);
  }
}

// The size a draw at `scale` of `target`'s size covers (at least 1 x 1; scale 1 = the target's own size).
function gpuScaledSize(target, scale = 1) {
  const s = scale > 0 && scale < 1 ? scale : 1;
  return { width: Math.max(1, Math.round(target.width * s)), height: Math.max(1, Math.round(target.height * s)) };
}

// Colour textures: "rgb8" (3 bytes a texel, the texture export's) or "rgba8" (4, FrameDecoder's and the browser's JPEG
// decode, alpha 255).
function gpuIsColorSampleFormat(sampleFormat) {
  return sampleFormat === "rgb8" || sampleFormat === "rgba8";
}

function gpuColorFormat(gl, sampleFormat) {
  return sampleFormat === "rgba8" ? { internalFormat: gl.RGBA8, format: gl.RGBA, bytes: 4 } : { internalFormat: gl.RGB8, format: gl.RGB, bytes: 3 };
}

// Bytes a texel of a stack texture's storage takes (byte accounting, out-of-memory reports).
function gpuTexelBytes(gl, internalFormat) {
  if (internalFormat === gl.RGBA8) return 4;
  return internalFormat === gl.RGB8 ? 3 : 2;
}

function gpuIsBlob(value) {
  return typeof Blob !== "undefined" && value instanceof Blob;
}

// Whether a cached frame stack entry can be uploaded straight from its file by byte range: uncompressed, a
// sample format whose layers are raw bytes, and exactly the size its dims declare. gzip entries (older ones, or a
// write that predates storing stacks decoded) are read whole and decoded as before.
function gpuStackTextureRangeReadable(meta, byteLength) {
  if (!meta || (meta.compression && meta.compression !== "none")) return false;
  const bytesPerSample = { uint16: 2, int16: 2, rgb8: 3, rgba8: 4 }[meta.sampleFormat];
  if (!bytesPerSample) return false;
  const dims = [meta.width, meta.height, meta.depth];
  if (!dims.every((d) => Number.isInteger(d) && d > 0)) return false;
  return byteLength === meta.width * meta.height * meta.depth * bytesPerSample;
}

// Which layers of a chunked stack upload are in, and which goes next: the not yet uploaded
// layer nearest the centre (the layer on screen), the one after it before the one before it at
// each distance. setCenter re-centres the rest as the reader scrolls. Pure; O(depth) per pick.
// `slots` fewer than `depth`: only that many layers fit on the GPU. The schedule is then
// windowed - it hands out only the `slots` layers nearest the centre (in the same order), each
// gets a slot (claimSlot: a free one, else the one of the resident layer farthest from the centre,
// which is then no longer uploaded), it never completes, and next() is -1 while the window is in:
// waitForWork() resolves when the centre moves (or close()).
class GpuStackLayerSchedule {
  constructor(depth, center, { slots = null } = {}) {
    this.depth = Math.max(0, Math.floor(depth) || 0);
    this.uploaded = new Uint8Array(this.depth);
    this.remaining = this.depth;
    const wanted = Math.floor(Number(slots));
    this.slots = Number.isFinite(wanted) && wanted > 0 && wanted < this.depth ? wanted : this.depth;
    this.windowed = this.slots < this.depth;
    this.slotOfLayer = this.windowed ? new Int32Array(this.depth).fill(-1) : null;
    this.layerInSlot = this.windowed ? new Int32Array(this.slots).fill(-1) : null;
    this.closed = false;
    this.playing = false; // setPlaying
    this._workWaiters = [];
    this.center = 0;
    this.setCenter(center);
  }

  // Every layer in (never, for a windowed schedule).
  get complete() {
    return !this.windowed && this.remaining === 0;
  }

  setCenter(layer) {
    if (this.depth === 0) return;
    const center = Math.max(0, Math.min(this.depth - 1, Math.round(layer) || 0));
    if (center === this.center) return;
    this.center = center;
    this._wake();
  }

  // While the pane plays a video, the layers to come are wanted first, around the end to the first ones (it loops), and a
  // quarter of the window stays behind the centre. Otherwise it is outward from the centre, the same on both sides.
  setPlaying(playing) {
    if (this.playing === !!playing) return;
    this.playing = !!playing;
    this._wake();
  }

  // The place of a layer in the order in which the layers are wanted, 0 for the centre.
  rank(layer) {
    const c = this.center;
    if (!this.playing) return 2 * Math.abs(layer - c) + (layer < c ? 1 : 0);
    const ahead = (layer - c + this.depth) % this.depth;
    const kept = Math.ceil(this.slots * 0.75);
    return ahead < kept ? ahead : kept + (this.depth - 1 - ahead);
  }

  isUploaded(layer) {
    return layer >= 0 && layer < this.depth && this.uploaded[layer] === 1;
  }

  markUploaded(layer) {
    if (layer < 0 || layer >= this.depth || this.uploaded[layer]) return;
    this.uploaded[layer] = 1;
    this.remaining--;
  }

  // Layers outward from the centre, at most `limit` of them.
  * _outward(limit) {
    const c = this.center;
    let count = 0;
    if (this.depth === 0 || limit <= 0) return;
    if (this.playing) {
      const kept = Math.ceil(this.slots * 0.75);
      for (let n = 0; n < this.depth && n < limit; n++) yield n < kept ? (c + n) % this.depth : (c - 1 - (n - kept) + this.depth) % this.depth;
      return;
    }
    yield c;
    count++;
    for (let step = 1; step < this.depth && count < limit; step++) {
      if (c + step < this.depth) {
        yield c + step;
        if (++count >= limit) return;
      }
      if (c - step >= 0) {
        yield c - step;
        if (++count >= limit) return;
      }
    }
  }

  // The layers that belong on the GPU with this centre.
  window() {
    return new Set(this._outward(this.slots));
  }

  // -1 when every layer is in (windowed: every layer of the window).
  next() {
    if (this.remaining === 0) return -1;
    for (const layer of this._outward(this.slots)) if (!this.uploaded[layer]) return layer;
    return -1;
  }

  // The next `count` layers next would hand out if nothing changed (what a ranged reader reads ahead).
  peek(count) {
    const out = [];
    if (this.remaining === 0 || count <= 0) return out;
    for (const layer of this._outward(this.slots)) {
      if (!this.uploaded[layer]) out.push(layer);
      if (out.length >= count) break;
    }
    return out;
  }

  // The texture-array layer `layer` goes into: itself, or (windowed) a slot - a free one, else the
  // one of the resident layer farthest from the centre, which is no longer uploaded.
  claimSlot(layer) {
    if (!this.windowed) return layer;
    if (this.slotOfLayer[layer] >= 0) return this.slotOfLayer[layer];
    let slot = -1;
    for (let i = 0; i < this.slots; i++) {
      if (this.layerInSlot[i] < 0) {
        slot = i;
        break;
      }
    }
    if (slot < 0) {
      // Farthest first; at equal distance the one before the centre (it comes after the one past it in upload order).
      for (let i = 0; i < this.slots; i++) if (slot < 0 || this.rank(this.layerInSlot[i]) > this.rank(this.layerInSlot[slot])) slot = i;
      const evicted = this.layerInSlot[slot];
      this.slotOfLayer[evicted] = -1;
      if (this.uploaded[evicted]) {
        this.uploaded[evicted] = 0;
        this.remaining++;
      }
    }
    this.layerInSlot[slot] = layer;
    this.slotOfLayer[layer] = slot;
    return slot;
  }

  // The slot holding `layer`, -1 when it isn't resident.
  slotOf(layer) {
    if (!this.windowed) return layer;
    return layer >= 0 && layer < this.depth && this.uploaded[layer] ? this.slotOfLayer[layer] : -1;
  }

  // Resolves once the centre moves, or at once / on close() when the upload is over, or after
  // `timeoutMs` (so the caller can check whether it is still wanted).
  waitForWork(timeoutMs = null) {
    if (this.closed) return Promise.resolve();
    return new Promise((resolve) => {
      let timer = null;
      const done = () => {
        if (timer != null) clearTimeout(timer);
        resolve();
      };
      this._workWaiters.push(done);
      if (timeoutMs > 0) timer = setTimeout(done, timeoutMs);
    });
  }

  close() {
    this.closed = true;
    this._wake();
  }

  _wake() {
    if (!this._workWaiters || this._workWaiters.length === 0) return;
    const waiters = this._workWaiters;
    this._workWaiters = [];
    for (const resolve of waiters) resolve();
  }
}

// A stack that comes in slabs: uploadStackTexture's `rawBytes` is then this shape - {isSlabStackSource: true,
// depth, slabFrames, slots?, fetchSlab(index, {start, count}) -> Promise<{texture, dataBytes}>}: slab `index` holds
// layers index*slabFrames .. +slabFrames-1 (fewer for the last), as an uncompressed texture of `count` layers.
function gpuIsSlabSource(value) {
  return !!(value && value.isSlabStackSource === true && typeof value.fetchSlab === "function");
}

// A Uint8Array from any window (a pane on another screen's surface, has its own realm).
function gpuIsByteArray(value) {
  return ArrayBuffer.isView(value) && value.BYTES_PER_ELEMENT === 1 && !(typeof DataView !== "undefined" && value instanceof DataView);
}

// A slab whose layers can't go into the stack as they are (other dimensions, an encoding the stack's
// rescale can't take): the stack can never be put together from slabs.
function stackSlabIncompatibleError(message) {
  const error = new Error(message);
  error.code = "STACK_SLAB_INCOMPATIBLE";
  return error;
}

// Hands out one slab's layers: checks it against the stack, brings its samples to the stack's
// encoding (stackMeta.rescaleSlope / effectiveIntercept, the first slab's) - unchanged when they already
// share it, which a DBT object's slabs do (non-negative integers: uint16, slope 1, intercept 0); an
// integer shift into range otherwise, never in place (the response may also be what the cache write
// holds) - and fills in the slab's per-layer windows. Throws STACK_SLAB_INCOMPATIBLE when it can't.
function gpuConvertGraySlab(stackMeta, response, range, layerLength) {
  const texture = (response && response.texture) || {};
  let bytes = response && response.dataBytes;
  if (texture.width !== stackMeta.width || texture.height !== stackMeta.height || texture.depth !== range.count) {
    throw stackSlabIncompatibleError(`frame stack slab ${range.start}+${range.count} is ${texture.width}x${texture.height}x${texture.depth}, not ${stackMeta.width}x${stackMeta.height}x${range.count}`);
  }
  if ((texture.compression && texture.compression !== "none") || !gpuIsByteArray(bytes) || bytes.length !== layerLength * range.count * 2) {
    throw stackSlabIncompatibleError(`frame stack slab ${range.start}+${range.count} is not an uncompressed grayscale texture of its size`);
  }
  if (texture.sampleFormat !== "uint16" && texture.sampleFormat !== "int16") throw stackSlabIncompatibleError(`frame stack slab sampleFormat ${texture.sampleFormat}`);
  const signed = texture.sampleFormat === "int16";
  const slope = texture.rescaleSlope;
  const intercept = signed ? texture.rescaleIntercept - 32768 * slope : texture.rescaleIntercept;
  const shift = slope === stackMeta.rescaleSlope ? (intercept - stackMeta.effectiveIntercept) / slope : NaN;
  if (!Number.isFinite(shift) || Math.abs(shift - Math.round(shift)) > 1e-6) {
    throw stackSlabIncompatibleError(`frame stack slab ${range.start}+${range.count} has rescale ${slope}/${intercept}, the stack ${stackMeta.rescaleSlope}/${stackMeta.effectiveIntercept}`);
  }
  const delta = Math.round(shift);
  if (bytes.byteOffset % 2 !== 0 || signed || delta !== 0) bytes = bytes.slice();
  const samples = new Uint16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 2);
  if (signed) for (let i = 0; i < samples.length; i++) samples[i] ^= 0x8000;
  if (delta !== 0) {
    for (let i = 0; i < samples.length; i++) {
      const value = samples[i] + delta;
      if (value < 0 || value > 65535) throw stackSlabIncompatibleError(`frame stack slab ${range.start}+${range.count} does not fit the stack's encoding`);
      samples[i] = value;
    }
  }
  const fill = (list, values) => {
    if (!Array.isArray(list) || !Array.isArray(values)) return;
    for (let i = 0; i < range.count && i < values.length; i++) list[range.start + i] = values[i];
  };
  fill(stackMeta.layerWindowCenters, texture.layerWindowCenters);
  fill(stackMeta.layerWindowWidths, texture.layerWindowWidths);
  fill(stackMeta.layerWindowFromRange, texture.layerWindowFromRange);
  fill(stackMeta.layerInvert, texture.layerInvert);
  if (texture.lossless === false) stackMeta.lossless = false;
  return { layer: (i) => samples.subarray(i * layerLength, (i + 1) * layerLength) };
}

// RGB8 / RGBA8 counterpart: no rescale, only the shape is checked (the slab's sampleFormat must be the stack's).
function gpuConvertRgbSlab(meta, response, range, layerLength) {
  const texture = (response && response.texture) || {};
  const bytes = response && response.dataBytes;
  const sampleFormat = gpuIsColorSampleFormat(meta.sampleFormat) ? meta.sampleFormat : "rgb8";
  if (texture.width !== meta.width || texture.height !== meta.height || texture.depth !== range.count || texture.sampleFormat !== sampleFormat
    || (texture.compression && texture.compression !== "none") || !gpuIsByteArray(bytes) || bytes.length !== layerLength * range.count) {
    throw stackSlabIncompatibleError(`frame stack slab ${range.start}+${range.count} is not an uncompressed ${sampleFormat} texture of the stack's size`);
  }
  return { layer: (i) => bytes.subarray(i * layerLength, (i + 1) * layerLength) };
}

// Brings a stack's layers in slab by slab for the chunked upload, like GpuBlobLayerReader does by
// byte range: prepare(layer) fetches its slab (source.fetchSlab: the browser cache, else the source)
// and reads ahead the slabs of the next layers in the schedule's order (at most maxInFlight fetches, and
// maxHeld slabs held, at once), take(layer) hands one layer over. While a slab is on its way the wait
// also ends on wake() (the reader scrolled), so the upload can turn to the new layer's slab. A slab is
// let go once all its layers went up, or when more than maxHeld are held (the one farthest from the
// layer on screen). A failed slab rejects the next prepare (error.slabFetchFailed).
class GpuSlabLayerReader {
  // maxInFlight / maxHeld: fixed when given, else the source's own at each step (a pane that starts playing reads more ahead).
  constructor(source, { schedule, convert, maxInFlight, maxHeld }) {
    this._limits = { maxInFlight, maxHeld };
    this.source = source;
    this.schedule = schedule;
    this.convert = convert;
    this.slabFrames = Math.max(1, Math.floor(source.slabFrames) || 1);
    this.depth = schedule.depth;
    this.slabs = new Map(); // index -> { promise, data, taken }
    this.failure = null;
    this.closed = false;
    this._wakers = [];
  }

  get maxInFlight() {
    return Math.max(1, this._limits.maxInFlight || this.source.maxInFlight || 2);
  }

  get maxHeld() {
    return Math.max(1, this._limits.maxHeld || this.source.maxHeld || 3);
  }

  slabOf(layer) {
    return Math.floor(layer / this.slabFrames);
  }

  range(index) {
    const start = index * this.slabFrames;
    return { start, count: Math.max(0, Math.min(this.slabFrames, this.depth - start)) };
  }

  _fetch(index) {
    const existing = this.slabs.get(index);
    if (existing) return existing;
    const slab = { promise: null, data: null, taken: 0 };
    const range = this.range(index);
    slab.promise = Promise.resolve()
      .then(() => this.source.fetchSlab(index, range))
      .then((response) => {
        if (this.closed || this.slabs.get(index) !== slab) return;
        slab.data = this.convert(response, range);
        this._trim();
      })
      .catch((error) => {
        if (this.slabs.get(index) === slab) this.slabs.delete(index);
        if (this.closed) return;
        const failure = error instanceof Error ? error : new Error(String(error));
        failure.slabFetchFailed = true;
        if (!this.failure) this.failure = failure;
        throw failure;
      });
    slab.promise.catch(() => {});
    this.slabs.set(index, slab);
    return slab;
  }

  _inFlight() {
    let count = 0;
    for (const slab of this.slabs.values()) if (!slab.data) count++;
    return count;
  }

  // More than maxHeld slabs at hand: let go of the farthest from the layer on screen (never its own).
  _trim() {
    const centerSlab = this.slabOf(this.schedule.center);
    for (;;) {
      const ready = [...this.slabs.entries()].filter(([, slab]) => slab.data);
      if (ready.length <= this.maxHeld) return;
      let far = null;
      for (const [index] of ready) {
        if (index === centerSlab) continue;
        if (far == null || this._distance(index, centerSlab) > this._distance(far, centerSlab)) far = index;
      }
      if (far == null) return;
      this.slabs.delete(far);
    }
  }

  _distance(index, centerSlab) {
    if (!this.schedule.playing) return Math.abs(index - centerSlab);
    const { start, count } = this.range(index);
    return Math.min(this.schedule.rank(start), this.schedule.rank(start + count - 1));
  }

  isLocal(layer) {
    const slab = this.slabs.get(this.slabOf(layer));
    return !!(slab && slab.data);
  }

  // Before uploading `layer`: undefined when its data is at hand, else a promise that settles once its
  // slab is (or failed), or on wake().
  prepare(layer) {
    if (this.failure) return Promise.reject(this.failure);
    const index = this.slabOf(layer);
    const slab = this._fetch(index);
    const ahead = new Set();
    for (const next of this.schedule.peek(this.slabFrames * (this.maxHeld + 1))) {
      const nextIndex = this.slabOf(next);
      if (nextIndex !== index) ahead.add(nextIndex);
    }
    for (const nextIndex of ahead) {
      if (this.slabs.has(nextIndex)) continue;
      if (this._inFlight() >= this.maxInFlight || this.slabs.size >= this.maxHeld) break;
      this._fetch(nextIndex);
    }
    if (slab.data) return undefined;
    return new Promise((resolve) => {
      const done = () => resolve();
      this._wakers.push(done);
      slab.promise.then(done, done);
    });
  }

  // The layer's data, handed over once (uploaded right after).
  take(layer) {
    const index = this.slabOf(layer);
    const slab = this.slabs.get(index);
    if (!slab || !slab.data) return undefined;
    const range = this.range(index);
    const data = slab.data.layer(layer - range.start);
    slab.taken++;
    if (slab.taken >= range.count) this.slabs.delete(index);
    return data;
  }

  wake() {
    const wakers = this._wakers;
    this._wakers = [];
    for (const resolve of wakers) resolve();
  }

  close() {
    this.closed = true;
    this.slabs.clear();
    this.wake();
  }
}

// Reads a cached, uncompressed frame stack layer by layer from its OPFS File instead of the whole file up
// front: a hot 300-800 MB DBT stack used to show nothing until all of it was in memory. Reads ahead in the upload
// schedule's order (a few layers, about readAheadBytes), so the upload loop rarely waits. `convert(bytes)` turns one
// layer's bytes into what texSubImage3D takes (the int16 rebias happens there, in place: each read is a fresh buffer).
// A read that fails (the entry was evicted or rewritten under it) rejects with error.cacheReadFailed.
class GpuBlobLayerReader {
  constructor(blob, { layerBytes, schedule, convert, readAheadBytes = 64 * 1024 * 1024 }) {
    this.blob = blob;
    this.layerBytes = layerBytes;
    this.schedule = schedule;
    this.convert = convert;
    this.readAhead = Math.max(2, Math.min(8, Math.floor(readAheadBytes / Math.max(1, layerBytes))));
    this.pending = new Map(); // layer -> Promise
    this.ready = new Map(); // layer -> converted data
    this.failure = null;
  }

  _read(layer) {
    if (this.pending.has(layer) || this.ready.has(layer)) return;
    const start = layer * this.layerBytes;
    const promise = this.blob.slice(start, start + this.layerBytes).arrayBuffer().then(
      (buffer) => {
        this.pending.delete(layer);
        if (buffer.byteLength !== this.layerBytes) throw new Error(`short read of stack layer ${layer} (${buffer.byteLength} of ${this.layerBytes} bytes)`);
        this.ready.set(layer, this.convert(new Uint8Array(buffer)));
      },
      (error) => {
        this.pending.delete(layer);
        throw error;
      },
    ).catch((error) => {
      const failure = new Error(`frame stack cache read failed: ${error && error.message ? error.message : error}`);
      failure.cacheReadFailed = true;
      failure.cause = error;
      if (!this.failure) this.failure = failure;
      throw failure;
    });
    // Read-ahead promises nobody awaits yet must not surface as unhandled rejections; prepare() rethrows the failure.
    promise.catch(() => {});
    this.pending.set(layer, promise);
  }

  // Before uploading `layer`: undefined when its data is ready, else a promise that settles once it is.
  prepare(layer) {
    if (this.failure) return Promise.reject(this.failure);
    this._read(layer);
    for (const ahead of this.schedule.peek(this.readAhead + 1)) {
      if (this.pending.size + this.ready.size > this.readAhead) break;
      this._read(ahead);
    }
    if (this.ready.has(layer)) return undefined;
    return this.pending.get(layer);
  }

  // The layer's data, handed over once (uploaded right after).
  take(layer) {
    const data = this.ready.get(layer);
    this.ready.delete(layer);
    return data;
  }
}

// Uploads schedule.next() layer after layer in slices of at most budgetMs (always at least one
// layer per slice), awaiting nextSlice() between slices, so no one slice blocks the main thread for
// longer than about one layer past the budget. The schedule is asked again before every layer, so
// a re-centre between (or during) slices takes effect at once. isCancelled() true stops before the
// next layer. Resolves true when every layer went up, false when cancelled.
// `prepareLayer(layer)` (optional: a ranged read from the cache) returns undefined when the layer's data is at
// hand, or a promise to await first; the wait is idle time, so the slice's budget starts again after it, and the
// schedule is asked again (a slab wait also ends when the reader scrolls on). A windowed schedule never
// completes: with its window in, this waits for its centre to move (schedule.waitForWork) until cancelled or closed.
// `layerReady(layer)` (optional): whether a layer whose wait ended has its data - a slab wait can end without it
// (wake(), a failure), and the layer is then prepared again.
async function gpuRunChunkedLayerUpload({ schedule, uploadLayer, onLayerUploaded, isCancelled, nextSlice, now, budgetMs, prepareLayer, layerReady }) {
  const done = () => (typeof schedule.complete === "boolean" ? schedule.complete : schedule.remaining === 0);
  while (!done()) {
    let sliceStartedAt = now();
    do {
      if (isCancelled() || schedule.closed) return false;
      const layer = schedule.next();
      if (layer < 0) {
        if (typeof schedule.waitForWork !== "function") return true;
        // Woken by a scroll, or every second to see whether the pane still wants it (isStillRelevant).
        await schedule.waitForWork(1000);
        if (isCancelled() || schedule.closed) return false;
        sliceStartedAt = now();
        continue;
      }
      const pending = prepareLayer ? prepareLayer(layer) : undefined;
      if (pending) {
        await pending;
        if (isCancelled() || schedule.closed) return false;
        sliceStartedAt = now();
        if (schedule.next() !== layer || (layerReady && !layerReady(layer))) continue;
      }
      uploadLayer(layer);
      schedule.markUploaded(layer);
      if (onLayerUploaded) onLayerUploaded(layer);
    } while (!done() && now() - sliceStartedAt < budgetMs);
    if (!done()) await nextSlice();
  }
  return true;
}

// The GPU could not hold the stack: the same code a source answers with for an oversized
// stack, so the callers' existing fallback (per-image / per-frame textures) takes over; stackBytes
// lets them lower this page's limit (study-store.js's lowerGpuMaxStackBytes).
function stackOutOfMemoryError(meta, bytesPerSample) {
  const stackBytes = meta.width * meta.height * meta.depth * bytesPerSample;
  const error = new Error(`GPU out of memory for a ${meta.width}x${meta.height}x${meta.depth} frame stack (${stackBytes} bytes)`);
  error.code = "GPU_VOLUME_TOO_LARGE";
  error.gpuOutOfMemory = true;
  error.stackBytes = stackBytes;
  return error;
}

function stackUploadCancelledError() {
  const error = new Error("GPU stack upload cancelled");
  error.uploadCancelled = true;
  return error;
}

function normalize3(v) {
  const length = Math.hypot(v[0], v[1], v[2]);
  if (length < 1e-9) return v;
  return [v[0] / length, v[1] / length, v[2] / length];
}

const SLAB_PROJECTION_CODES = Object.freeze({ mip: 0, minip: 1, average: 2 });

// Attributeless "big triangle" covering the whole viewport (NDC), driven purely by gl_VertexID -
// no vertex buffer needed. Standard technique for a single full-screen pass.
const FULLSCREEN_TRIANGLE_VS = `#version 300 es
const vec2 POSITIONS[3] = vec2[3](vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
void main() {
  gl_Position = vec4(POSITIONS[gl_VertexID], 0.0, 1.0);
}
`;

// Shared GLSL: the linear DICOM VOI LUT formula (PS3.3 C.11.2.1.2 - see dicom_io::render's
// apply_voi_window for the matching CPU-side implementation), applied to an already-rescaled
// physical value. Deliberately omits apply_voi_window's degenerate-window auto-normalize
// fallback (that needs a whole-image min/max reduction pass, meaningful for a one-shot server
// render of unknown DICOM-supplied defaults, not for an interactively-dragged W/L here).
// `invert` mirrors dcmnorm's own render_grayscale_frame/resolve_grayscale_invert decision (see
// texture_export::TextureMeta.invert's doc): an explicit PresentationLUTShape, or - absent one -
// PhotometricInterpretation MONOCHROME1, means the windowed intensity must be flipped here so
// this GPU pipeline agrees with the classic JPEG/PNG pipeline instead of always rendering as if
// the source were MONOCHROME2/IDENTITY.
// A negative `width` is a window of that width by the LINEAR_EXACT formula (C.11.2.1.3.2), see gpuWindowWidth.
const VOI_WINDOW_GLSL = `
float applyVoiWindow(float physicalValue, float center, float width, bool invert) {
  float mapped = width < 0.0
    ? (physicalValue - center) / -width + 0.5
    : (physicalValue - (center - 0.5)) / max(width - 1.0, 1.0) + 0.5;
  mapped = clamp(mapped, 0.0, 1.0);
  return invert ? 1.0 - mapped : mapped;
}
`;

// The shaders' uWindowWidth. The linear formula has no window for a range below 1 (it draws every width below 2 as 1), so
// on an image without a window of its own (`fromRange`, TextureMeta defaultWindowFromRange) a narrower one is exact: a
// negative width. A window from the file stays linear.
function gpuWindowWidth(width, fromRange) {
  if (width == null) return 1;
  return fromRange && width > 0 && width < 1 ? -width : Math.max(width, 0);
}

// The mm a canvas pixel covers, [along rowDir, along colDir], for a picture of viewWidth x viewHeight pixels of
// spacingMm x rowSpacingMm fitted into the canvas as `object-fit: contain` fits an image (drawPlane, drawVolume).
function gpuPlaneSpacing(canvas, { spacingMm, rowSpacingMm, viewWidth, viewHeight }) {
  if (!(viewWidth > 0 && viewHeight > 0)) throw new Error("a plane or a volume is drawn for a view: viewWidth and viewHeight are missing");
  const fit = Math.min(canvas.width / viewWidth, canvas.height / viewHeight);
  return [spacingMm / fit, (rowSpacingMm > 0 ? rowSpacingMm : spacingMm) / fit];
}

// How far a volume reaches from its outermost voxels' centres, in voxels: half of one, as an image's pixels do, and a
// little more for rounding, so that a plane on that very edge is drawn whole.
const GPU_VOLUME_EDGE = 0.501;

const VOLUME_UNIFORM_NAMES = [
  "uVolume", "uVolumeDims", "uValueScale", "uNearest", "uCanvasSize",
  "uOrigin", "uRowVector", "uColVector", "uSliceNormal",
  "uRowSpacingMm", "uColSpacingMm", "uSliceSpacingMm",
  "uPlaneOrigin", "uPlaneRowDir", "uPlaneColDir", "uPlaneSpacingMm",
  "uWindowCenter", "uWindowWidth", "uInvert", "uSlabSamples", "uSlabStepMm", "uSlabProjection", "uFilledZ",
];

const VOLUME_PLANE_FS = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler3D;

// R16F physical values / uValueScale - rescale (per layer) was applied at upload.
uniform sampler3D uVolume;
uniform ivec3 uVolumeDims;
uniform float uValueScale;
uniform bool uNearest;
uniform vec2 uCanvasSize;

// Volume geometry (patient/LPS mm) - matches dicom_io::volume::Volume's own fields exactly.
uniform vec3 uOrigin;
uniform vec3 uRowVector;
uniform vec3 uColVector;
uniform vec3 uSliceNormal;
uniform float uRowSpacingMm;
uniform float uColSpacingMm;
uniform float uSliceSpacingMm;

// Requested reformat plane (patient/LPS mm) - matches PlaneParams' convention exactly.
uniform vec3 uPlaneOrigin;
uniform vec3 uPlaneRowDir;
uniform vec3 uPlaneColDir;
uniform vec2 uPlaneSpacingMm; // per canvas pixel: along the row, along the column

uniform float uWindowCenter;
uniform float uWindowWidth;
uniform bool uInvert;
uniform int uSlabSamples;   // 1 = thin plane (no slab)
uniform float uSlabStepMm;
uniform int uSlabProjection; // 0=mip 1=minip 2=average
// The layers that are in, as texel z (a volume shown while it goes up): outside them is background. A whole volume's
// is its edge (GPU_VOLUME_EDGE past the first and the last layer).
uniform vec2 uFilledZ;

out vec4 fragColor;

${VOI_WINDOW_GLSL}

// One sample at a texel-index-space position (voxel i's centre is i.0). Trilinear is the R16F
// texture's own LINEAR filter: texel i's centre is normalized (i + 0.5) / dims, and CLAMP_TO_EDGE
// repeats the boundary voxel exactly like the manual clamp this replaced. Nearest rounds to the
// closest voxel centre.
float sampleVolume(vec3 texelPos) {
  if (uNearest) {
    ivec3 nearest = clamp(ivec3(floor(texelPos + 0.5)), ivec3(0), uVolumeDims - ivec3(1));
    return texelFetch(uVolume, nearest, 0).r;
  }
  return texture(uVolume, (texelPos + 0.5) / vec3(uVolumeDims)).r;
}

// world (patient/LPS mm) -> volume texel-index space, matching
// dicom_io::volume::sample_volume_at_world_point's transform exactly.
vec3 worldToTexel(vec3 world) {
  vec3 delta = world - uOrigin;
  float colF = dot(delta, uRowVector) / uColSpacingMm;
  float rowF = dot(delta, uColVector) / uRowSpacingMm;
  float sliceF = dot(delta, uSliceNormal) / max(uSliceSpacingMm, 1e-6);
  return vec3(colF, rowF, sliceF);
}

// The volume ends where its outermost voxels do (GPU_VOLUME_EDGE; the probe's pxpVoxelAt). Without this,
// a reformatted plane that extends beyond the volume's physical extent (routine for an
// oblique/coronal/sagittal cut through anatomy that doesn't fill the whole scan FOV) fell through
// to the texture's clamp-to-edge, which repeats the boundary slice's own values outward instead of
// showing background - visibly banded/torn, especially since real edge slices often carry
// reconstruction noise. The CPU path instead background-fills with the plane's own darkest
// in-bounds value (a whole-plane statistic); matching that exactly would need a multi-pass
// reduction, impractical per-fragment - plain black is a reasonable approximation for a
// real-time shader (CT/MR background is already near-black under almost any real window).
bool inTexelBounds(vec3 texelPos) {
  const float margin = ${GPU_VOLUME_EDGE};
  return texelPos.x >= -margin && texelPos.x <= float(uVolumeDims.x - 1) + margin
      && texelPos.y >= -margin && texelPos.y <= float(uVolumeDims.y - 1) + margin
      && texelPos.z >= uFilledZ.x && texelPos.z <= uFilledZ.y;
}

void main() {
  // Reproduces dicom_io::volume::reformat_plane_values' own per-pixel world-point math:
  // world = origin + rowDir*(col-halfWidth)*spacing.x + colDir*(row-halfHeight)*spacing.y.
  // gl_FragCoord's origin is bottom-left; row 0 (top of the reformatted image, matching the
  // CPU path's row-major raster order) is the LARGEST fragment y.
  vec2 fragXY = gl_FragCoord.xy;
  float col = fragXY.x;
  float row = uCanvasSize.y - fragXY.y;
  float halfWidth = uCanvasSize.x * 0.5;
  float halfHeight = uCanvasSize.y * 0.5;

  vec3 rowDir = normalize(uPlaneRowDir);
  vec3 colDir = normalize(uPlaneColDir);
  vec3 planeNormal = normalize(cross(rowDir, colDir));
  vec3 world = uPlaneOrigin
    + rowDir * (col - halfWidth) * uPlaneSpacingMm.x
    + colDir * (row - halfHeight) * uPlaneSpacingMm.y;

  float value;
  if (uSlabSamples <= 1) {
    vec3 texelPos = worldToTexel(world);
    if (!inTexelBounds(texelPos)) {
      fragColor = vec4(0.0, 0.0, 0.0, 1.0);
      return;
    }
    value = sampleVolume(texelPos);
  } else {
    // Mirrors sample_slab: out-of-bounds samples within the slab are skipped, not zeroed, so a
    // slab that partly clips the volume's edge still projects from whatever DID land inside it -
    // only a slab that misses the volume ENTIRELY (validCount == 0) falls back to background.
    float halfSpanMm = uSlabStepMm * float(uSlabSamples - 1) * 0.5;
    float minValue = 1e30;
    float maxValue = -1e30;
    float sum = 0.0;
    int validCount = 0;
    for (int i = 0; i < ${GpuVolumeRenderer.MAX_SLAB_SAMPLES}; i++) {
      if (i >= uSlabSamples) break;
      float offsetMm = -halfSpanMm + uSlabStepMm * float(i);
      vec3 texelPos = worldToTexel(world + planeNormal * offsetMm);
      if (!inTexelBounds(texelPos)) continue;
      float sampled = sampleVolume(texelPos);
      minValue = min(minValue, sampled);
      maxValue = max(maxValue, sampled);
      sum += sampled;
      validCount += 1;
    }
    if (validCount == 0) {
      fragColor = vec4(0.0, 0.0, 0.0, 1.0);
      return;
    }
    if (uSlabProjection == 1) {
      value = minValue;
    } else if (uSlabProjection == 2) {
      value = sum / float(validCount);
    } else {
      value = maxValue;
    }
  }

  float physicalValue = value * uValueScale;
  float intensity = applyVoiWindow(physicalValue, uWindowCenter, uWindowWidth, uInvert);
  fragColor = vec4(intensity, intensity, intensity, 1.0);
}
`;

// Volume rendering (drawVolume): modes and the ray caster.
const VOLUME_RENDER_MODE_CODES = Object.freeze({ composite: 0, mip: 1, minip: 2, average: 3 });
const VOLUME_RENDER_MAX_STEPS = 2048;

const VOLUME_RENDER_UNIFORM_NAMES = [
  "uVolume", "uTransfer", "uVolumeDims", "uValueScale", "uCanvasSize",
  "uOrigin", "uRowVector", "uColVector", "uSliceNormal", "uSpacingMm",
  "uPlaneOrigin", "uPlaneRowDir", "uPlaneColDir", "uPlaneSpacingMm",
  "uStepMm", "uOpacityExponent", "uMode", "uShading", "uTfLow", "uTfWidth",
  "uWindowCenter", "uWindowWidth", "uInvert", "uCropMin", "uCropMax", "uMinipFloor",
  "uClipEnabled", "uClipPoint", "uClipNormal",
];

const VOLUME_RENDER_FS = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler3D;
precision highp sampler2D;

uniform sampler3D uVolume;      // R16F physical / uValueScale
uniform sampler2D uTransfer;    // RGBA8 transfer function, N x 1, over [uTfLow, uTfLow + uTfWidth]
uniform ivec3 uVolumeDims;
uniform float uValueScale;
uniform vec2 uCanvasSize;

// Volume geometry (patient/LPS mm), as VOLUME_PLANE_FS: texel x along uRowVector at uSpacingMm.x (column
// spacing), y along uColVector at uSpacingMm.y (row spacing), z along uSliceNormal at uSpacingMm.z.
uniform vec3 uOrigin;
uniform vec3 uRowVector;
uniform vec3 uColVector;
uniform vec3 uSliceNormal;
uniform vec3 uSpacingMm;

// The camera: drawPlane's plane; rays run along cross(row, col).
uniform vec3 uPlaneOrigin;
uniform vec3 uPlaneRowDir;
uniform vec3 uPlaneColDir;
uniform float uPlaneSpacingMm;

uniform float uStepMm;
uniform float uOpacityExponent; // stepMm / reference step: opacity correction
uniform int uMode;              // 0 composite, 1 MIP, 2 MinIP, 3 average
uniform bool uShading;
uniform float uTfLow;
uniform float uTfWidth;
uniform float uWindowCenter;
uniform float uWindowWidth;
uniform bool uInvert;
uniform vec3 uCropMin;          // fractions of the volume along its texel axes
uniform vec3 uCropMax;
// The MPR clip plane (patient mm): only samples on the side uClipNormal points into are drawn.
uniform bool uClipEnabled;
uniform vec3 uClipPoint;
uniform vec3 uClipNormal;
// MinIP only counts the stretch of the ray between its first and last sample above this value (CT: -500 HU, inside
// the body), else every ray would show the air around the patient. -1e30 = the whole ray.
uniform float uMinipFloor;

out vec4 fragColor;

${VOI_WINDOW_GLSL}

vec3 worldToTexel(vec3 world) {
  vec3 delta = world - uOrigin;
  return vec3(dot(delta, uRowVector), dot(delta, uColVector), dot(delta, uSliceNormal)) / uSpacingMm;
}

// A direction (mm) -> texels per mm along it.
vec3 directionToTexel(vec3 direction) {
  return vec3(dot(direction, uRowVector), dot(direction, uColVector), dot(direction, uSliceNormal)) / uSpacingMm;
}

float physicalAt(vec3 texelPos) {
  return texture(uVolume, (texelPos + 0.5) / vec3(uVolumeDims)).r * uValueScale;
}

// The gradient in physical units per mm, patient space (central differences one texel apart on each axis, so
// anisotropic voxels get their own spacing).
vec3 gradientAt(vec3 p) {
  float gx = physicalAt(p + vec3(1.0, 0.0, 0.0)) - physicalAt(p - vec3(1.0, 0.0, 0.0));
  float gy = physicalAt(p + vec3(0.0, 1.0, 0.0)) - physicalAt(p - vec3(0.0, 1.0, 0.0));
  float gz = physicalAt(p + vec3(0.0, 0.0, 1.0)) - physicalAt(p - vec3(0.0, 0.0, 1.0));
  vec3 g = vec3(gx, gy, gz) / (2.0 * uSpacingMm);
  return uRowVector * g.x + uColVector * g.y + uSliceNormal * g.z;
}

// Blinn-Phong with a headlight (light at the viewer): ambient + two-sided diffuse + specular. Homogeneous regions
// (small gradient: noise, not a surface) keep their flat colour.
vec3 shade(vec3 color, vec3 p, vec3 toViewer) {
  vec3 g = gradientAt(p);
  float magnitude = length(g);
  if (magnitude < 1e-3) return color * 0.8;
  vec3 n = -g / magnitude;
  if (dot(n, toViewer) < 0.0) n = -n;
  float diffuse = max(dot(n, toViewer), 0.0);
  float specular = pow(diffuse, 32.0);
  float surface = smoothstep(8.0, 60.0, magnitude);
  vec3 lit = color * (0.28 + 0.72 * diffuse) + vec3(0.3 * specular);
  return mix(color * 0.8, lit, surface);
}

// Per-pixel hash in [0,1): offsets each ray's first sample (removes the step-ring pattern).
float jitter(vec2 xy) {
  return fract(52.9829189 * fract(dot(xy, vec2(0.06711056, 0.00583715))));
}

void main() {
  vec2 fragXY = gl_FragCoord.xy;
  float col = fragXY.x;
  float row = uCanvasSize.y - fragXY.y;
  vec3 rowDir = normalize(uPlaneRowDir);
  vec3 colDir = normalize(uPlaneColDir);
  vec3 viewDir = normalize(cross(rowDir, colDir));
  vec3 pixelWorld = uPlaneOrigin
    + rowDir * (col - uCanvasSize.x * 0.5) * uPlaneSpacingMm
    + colDir * (row - uCanvasSize.y * 0.5) * uPlaneSpacingMm;

  // The ray p(t) = start + dir * t (texel space, t in mm) against the (cropped) volume box.
  vec3 start = worldToTexel(pixelWorld);
  vec3 dir = directionToTexel(viewDir);
  vec3 dims = vec3(uVolumeDims);
  vec3 boxMin = clamp(uCropMin, 0.0, 1.0) * dims - 0.5;
  vec3 boxMax = clamp(uCropMax, 0.0, 1.0) * dims - 0.5;
  vec3 safeDir = mix(dir, vec3(1e-8), lessThan(abs(dir), vec3(1e-8)));
  vec3 t0 = (boxMin - start) / safeDir;
  vec3 t1 = (boxMax - start) / safeDir;
  vec3 tLow = min(t0, t1);
  vec3 tHigh = max(t0, t1);
  float tNear = max(max(tLow.x, tLow.y), tLow.z);
  float tFar = min(min(tHigh.x, tHigh.y), tHigh.z);
  // The clip plane cuts the ray (t is mm along viewDir from pixelWorld): signed distance s(t) = s0 + t * dn, s >= 0 kept.
  if (uClipEnabled) {
    float s0 = dot(pixelWorld - uClipPoint, uClipNormal);
    float dn = dot(viewDir, uClipNormal);
    if (abs(dn) < 1e-6) {
      if (s0 < 0.0) tFar = tNear;
    } else if (dn > 0.0) {
      tNear = max(tNear, -s0 / dn);
    } else {
      tFar = min(tFar, -s0 / dn);
    }
  }
  if (tFar <= tNear) {
    fragColor = vec4(0.0, 0.0, 0.0, 1.0);
    return;
  }

  vec3 toViewer = -viewDir;
  float t = tNear + uStepMm * jitter(fragXY);
  vec4 acc = vec4(0.0);
  float maxValue = -1e30;
  float minValue = 1e30;
  float runningMin = 1e30;
  bool entered = false;
  float sum = 0.0;
  int count = 0;
  for (int i = 0; i < ${VOLUME_RENDER_MAX_STEPS}; i++) {
    if (t > tFar) break;
    vec3 p = start + dir * t;
    float value = physicalAt(p);
    if (uMode == 0) {
      vec4 tf = texture(uTransfer, vec2(clamp((value - uTfLow) / uTfWidth, 0.0, 1.0), 0.5));
      if (tf.a > 0.002) {
        float alpha = 1.0 - pow(1.0 - min(tf.a, 0.999), uOpacityExponent);
        vec3 color = uShading ? shade(tf.rgb, p, toViewer) : tf.rgb;
        acc.rgb += (1.0 - acc.a) * alpha * color;
        acc.a += (1.0 - acc.a) * alpha;
        if (acc.a > 0.98) break;
      }
    } else {
      maxValue = max(maxValue, value);
      sum += value;
      count += 1;
      if (entered || value > uMinipFloor) runningMin = min(runningMin, value);
      if (value > uMinipFloor) {
        entered = true;
        minValue = runningMin; // everything up to the last sample inside counts
      }
    }
    t += uStepMm;
  }

  if (uMode == 0) {
    fragColor = vec4(acc.rgb, 1.0); // over black
    return;
  }
  if (count == 0 || (uMode == 2 && !entered)) {
    fragColor = vec4(0.0, 0.0, 0.0, 1.0);
    return;
  }
  float projected = uMode == 1 ? maxValue : (uMode == 2 ? minValue : sum / float(count));
  float intensity = applyVoiWindow(projected, uWindowCenter, uWindowWidth, uInvert);
  fragColor = vec4(intensity, intensity, intensity, 1.0);
}
`;

// R16UI staging layer -> R16F volume layer (_convertVolumeOnGpu): one fragment per voxel
// of the layer (viewport = width x height). uSlope/uIntercept are that layer's rescale against the
// rebiased uint16 sample, already divided by the volume's valueScale. The f32 result rounds to
// half float as it is written.
const VOLUME_CONVERT_UNIFORM_NAMES = ["uStaging", "uLayer", "uSlope", "uIntercept"];

const VOLUME_CONVERT_FS = `#version 300 es
precision highp float;
precision highp int;
precision highp usampler2DArray;

uniform usampler2DArray uStaging;
uniform int uLayer;
uniform float uSlope;
uniform float uIntercept;

out vec4 outValue;

void main() {
  uint raw = texelFetch(uStaging, ivec3(ivec2(gl_FragCoord.xy), uLayer), 0).r;
  outValue = vec4(float(raw) * uSlope + uIntercept, 0.0, 0.0, 1.0);
}
`;

// Volume readback without a renderable R16F (readVolumeFloats): copies a w x h rectangle
// of one volume layer, as exact float32 bit patterns, into an R32UI target (always
// color-renderable in WebGL2, read back as RGBA_INTEGER/UNSIGNED_INT, the guaranteed combination).
const VOLUME_READ_UNIFORM_NAMES = ["uVolume", "uRegionOrigin"];

const VOLUME_READ_FS = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler3D;

uniform sampler3D uVolume;
uniform ivec3 uRegionOrigin; // x, y of the rectangle's first texel, z = the layer

out uvec4 outBits;

void main() {
  ivec2 offset = ivec2(gl_FragCoord.xy);
  float value = texelFetch(uVolume, ivec3(uRegionOrigin.xy + offset, uRegionOrigin.z), 0).r;
  outBits = uvec4(floatBitsToUint(value), 0u, 0u, 1u);
}
`;

const FRAME_UNIFORM_NAMES = [
  "uFrame", "uFrameDims", "uRescaleSlope", "uRescaleIntercept", "uCanvasSize",
  "uPan", "uZoom", "uSampleAt", "uWindowCenter", "uWindowWidth", "uInvert",
];

const FRAME_FS = `#version 300 es
precision highp float;
precision highp int;
precision highp usampler2D;

uniform usampler2D uFrame;
uniform ivec2 uFrameDims;
uniform float uRescaleSlope;
uniform float uRescaleIntercept;
uniform vec2 uCanvasSize;
uniform vec2 uPan;
uniform float uZoom;
uniform float uSampleAt; // where in its pixel a sample is: 0.5 = the middle
uniform float uWindowCenter;
uniform float uWindowWidth;
uniform bool uInvert;

out vec4 fragColor;

${VOI_WINDOW_GLSL}

uint fetchTexel(ivec2 p) {
  ivec2 clamped = clamp(p, ivec2(0), uFrameDims - ivec2(1));
  return texelFetch(uFrame, clamped, 0).r;
}

// Manual bilinear interpolation - same reasoning as the volume shader's sampleTrilinear.
float sampleBilinear(vec2 texelPos) {
  vec2 base = floor(texelPos);
  vec2 t = texelPos - base;
  ivec2 i0 = ivec2(base);

  float c00 = float(fetchTexel(i0 + ivec2(0, 0)));
  float c10 = float(fetchTexel(i0 + ivec2(1, 0)));
  float c01 = float(fetchTexel(i0 + ivec2(0, 1)));
  float c11 = float(fetchTexel(i0 + ivec2(1, 1)));

  float c0 = mix(c00, c10, t.x);
  float c1 = mix(c01, c11, t.x);
  return mix(c0, c1, t.y);
}

void main() {
  // gl_FragCoord's origin is bottom-left; row 0 (top of the source image, matching how the
  // texture's row-major payload was decoded) is the LARGEST fragment y - same flip the volume
  // shader applies, see its own main() for the longer explanation.
  vec2 fragXY = vec2(gl_FragCoord.x, uCanvasSize.y - gl_FragCoord.y);
  vec2 screenCenter = uCanvasSize * 0.5;
  // Screen pixel -> frame texel space: center the frame, apply pan (screen px) and zoom.
  vec2 texelXY = (fragXY - screenCenter - uPan) / max(uZoom, 1e-6) + vec2(uFrameDims) * 0.5;

  if (texelXY.x < 0.0 || texelXY.y < 0.0 || texelXY.x > float(uFrameDims.x) || texelXY.y > float(uFrameDims.y)) {
    fragColor = vec4(0.0, 0.0, 0.0, 1.0);
    return;
  }

  float value = sampleBilinear(texelXY - uSampleAt);
  float physicalValue = value * uRescaleSlope + uRescaleIntercept;
  float intensity = applyVoiWindow(physicalValue, uWindowCenter, uWindowWidth, uInvert);
  fragColor = vec4(intensity, intensity, intensity, 1.0);
}
`;

const STACK_UNIFORM_NAMES = [
  "uStack", "uStackDims", "uLayer", "uRescaleSlope", "uRescaleIntercept", "uCanvasSize",
  "uPan", "uZoom", "uSampleAt", "uWindowCenter", "uWindowWidth", "uInvert",
];

// Same pan/zoom/window-level shader as FRAME_FS, generalized to pick one layer out of a
// usampler2DArray instead of sampling a lone usampler2D - bilinear interpolation stays WITHIN
// the selected layer only (texelFetch's 3rd ivec3 component is a fixed layer index, never
// blended across), since each layer is an independent original frame with no guaranteed spatial
// relationship to its neighbors (see gpu-volume-renderer.js's own class doc and dcmnorm's
// ContentKind::FrameStack).
const STACK_FRAME_FS = `#version 300 es
precision highp float;
precision highp int;
precision highp usampler2DArray;

uniform usampler2DArray uStack;
uniform ivec2 uStackDims;
uniform int uLayer;
uniform float uRescaleSlope;
uniform float uRescaleIntercept;
uniform vec2 uCanvasSize;
uniform vec2 uPan;
uniform float uZoom;
uniform float uSampleAt; // where in its pixel a sample is: 0.5 = the middle
uniform float uWindowCenter;
uniform float uWindowWidth;
uniform bool uInvert;

out vec4 fragColor;

${VOI_WINDOW_GLSL}

uint fetchTexel(ivec2 p) {
  ivec2 clamped = clamp(p, ivec2(0), uStackDims - ivec2(1));
  return texelFetch(uStack, ivec3(clamped, uLayer), 0).r;
}

// Manual bilinear interpolation - same reasoning as the frame shader's sampleBilinear.
float sampleBilinear(vec2 texelPos) {
  vec2 base = floor(texelPos);
  vec2 t = texelPos - base;
  ivec2 i0 = ivec2(base);

  float c00 = float(fetchTexel(i0 + ivec2(0, 0)));
  float c10 = float(fetchTexel(i0 + ivec2(1, 0)));
  float c01 = float(fetchTexel(i0 + ivec2(0, 1)));
  float c11 = float(fetchTexel(i0 + ivec2(1, 1)));

  float c0 = mix(c00, c10, t.x);
  float c1 = mix(c01, c11, t.x);
  return mix(c0, c1, t.y);
}

void main() {
  vec2 fragXY = vec2(gl_FragCoord.x, uCanvasSize.y - gl_FragCoord.y);
  vec2 screenCenter = uCanvasSize * 0.5;
  vec2 texelXY = (fragXY - screenCenter - uPan) / max(uZoom, 1e-6) + vec2(uStackDims) * 0.5;

  if (texelXY.x < 0.0 || texelXY.y < 0.0 || texelXY.x > float(uStackDims.x) || texelXY.y > float(uStackDims.y)) {
    fragColor = vec4(0.0, 0.0, 0.0, 1.0);
    return;
  }

  float value = sampleBilinear(texelXY - uSampleAt);
  float physicalValue = value * uRescaleSlope + uRescaleIntercept;
  float intensity = applyVoiWindow(physicalValue, uWindowCenter, uWindowWidth, uInvert);
  fragColor = vec4(intensity, intensity, intensity, 1.0);
}
`;

// Color counterpart to FRAME_FS - same pan/zoom/fit math (screen pixel -> texel space -> normalized
// UV), but samples an ordinary sampler2D via texture() (hardware bilinear, since RGB8 is a
// normalized format - see uploadFrameTextureRgb's own doc) instead of manually interpolating over
// texelFetch, and has no window/level or invert uniforms - both are grayscale-only concepts.
const FRAME_COLOR_UNIFORM_NAMES = [
  "uFrame", "uFrameDims", "uCanvasSize", "uPan", "uZoom",
];

const FRAME_COLOR_FS = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;

uniform sampler2D uFrame;
uniform ivec2 uFrameDims;
uniform vec2 uCanvasSize;
uniform vec2 uPan;
uniform float uZoom;

out vec4 fragColor;

void main() {
  // Same screen-to-texel convention as FRAME_FS's own main() - see its comment for the full
  // reasoning (gl_FragCoord's bottom-left origin vs. the texture's top-row-first payload).
  vec2 fragXY = vec2(gl_FragCoord.x, uCanvasSize.y - gl_FragCoord.y);
  vec2 screenCenter = uCanvasSize * 0.5;
  vec2 texelXY = (fragXY - screenCenter - uPan) / max(uZoom, 1e-6) + vec2(uFrameDims) * 0.5;

  if (texelXY.x < 0.0 || texelXY.y < 0.0 || texelXY.x > float(uFrameDims.x) || texelXY.y > float(uFrameDims.y)) {
    fragColor = vec4(0.0, 0.0, 0.0, 1.0);
    return;
  }

  vec2 uv = texelXY / vec2(uFrameDims);
  fragColor = vec4(texture(uFrame, uv).rgb, 1.0);
}
`;

// Color counterpart to STACK_FRAME_FS - see FRAME_COLOR_FS's own doc for why this is a plain
// sampler2DArray + texture() lookup rather than the grayscale path's manual texelFetch bilinear.
const STACK_COLOR_UNIFORM_NAMES = [
  "uStack", "uStackDims", "uLayer", "uCanvasSize", "uPan", "uZoom",
];

const STACK_COLOR_FS = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2DArray;

uniform sampler2DArray uStack;
uniform ivec2 uStackDims;
uniform int uLayer;
uniform vec2 uCanvasSize;
uniform vec2 uPan;
uniform float uZoom;

out vec4 fragColor;

void main() {
  vec2 fragXY = vec2(gl_FragCoord.x, uCanvasSize.y - gl_FragCoord.y);
  vec2 screenCenter = uCanvasSize * 0.5;
  vec2 texelXY = (fragXY - screenCenter - uPan) / max(uZoom, 1e-6) + vec2(uStackDims) * 0.5;

  if (texelXY.x < 0.0 || texelXY.y < 0.0 || texelXY.x > float(uStackDims.x) || texelXY.y > float(uStackDims.y)) {
    fragColor = vec4(0.0, 0.0, 0.0, 1.0);
    return;
  }

  vec2 uv = texelXY / vec2(uStackDims);
  fragColor = vec4(texture(uStack, vec3(uv, float(uLayer))).rgb, 1.0);
}
`;

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    GpuVolumeRenderer, GpuStackLayerSchedule, gpuRunChunkedLayerUpload, GpuBlobLayerReader, gpuStackTextureRangeReadable,
    gpuFloatToHalfBits, gpuHalfBitsToFloat, gpuHalfSortKey, gpuHalfSortKeyToBits, gpuConvertSamplesToHalf,
    gpuRebiasedLayerRescale, gpuVolumeConversionPlan, gpuAutoWindowFromHistogram, gpuGraySamplesFromBytes, gpuGunzipBytes, gpuFrameId, gpuPixelChecksum,
    GpuSlabLayerReader, gpuIsSlabSource, gpuConvertGraySlab, gpuConvertRgbSlab, gpuColorFormat, gpuIsColorSampleFormat,
    GpuTextureRegistry, GpuSharedContext, gpuParseSharedSwitch, gpuScaledSize, gpuWindowWidth, gpuPlaneSpacing, GPU_VOLUME_EDGE, gpuFilledLayers, VOLUME_RENDER_FS, VOLUME_RENDER_MODE_CODES, gpuSharedContextEnabled, gpuPaneContextsShared, GPU_CONTEXT_STATS,
    _resetGpuSharedSwitchForTests: () => { gpuSharedSwitchMemo = null; },
  };
}

// What other files use.
Object.assign(DV, { GpuVolumeRenderer, gpuRebiasedLayerRescale, gpuGunzipBytes, gpuGraySamplesFromBytes,
  GPU_CONTEXT_STATS, gpuCountContext, gpuCreateContext, gpuCompileProgram, gpuCollectUniformLocations,
  gpuSharedContextEnabled, gpuPaneContextsShared, GpuSharedContext, gpuIsColorSampleFormat, gpuColorFormat,
  gpuStackTextureRangeReadable, normalize3, SLAB_PROJECTION_CODES, FULLSCREEN_TRIANGLE_VS, VOI_WINDOW_GLSL,
  gpuWindowWidth, gpuPlaneSpacing, gpuScaledSize, GPU_VOLUME_EDGE, gpuFilledLayers });
})((globalThis.DV = globalThis.DV || {}));

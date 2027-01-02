/**
 * time-volumes.js - the volumes of a scan over time that stay on the GPU while a pane plays it in MPR or 3D (docs/viewer.md
 * "Scans over time"), so that a step only changes which one is drawn. One TimeVolumes for each PaneTime (time-browse.js).
 *
 * All time points are held where they fit into limitBytes(). Where they don't, it is those that come next in the loop: one that
 * was passed goes, and the next is uploaded in its place, in small pieces between which the page runs. Always at the full
 * resolution: a computer that can't keep up plays slower.
 *
 *   isReady(t)   whether the volume of that time point can be drawn at once
 *   fill()       loads what is missing, the next one first, until all are there or there is no room. One run at a time
 *   failed       the time points that have no volume (a Set; of this run of the cine). One whose load failed is passed over, and
 *                asked for again every RETRY_MS while the others play: its images may still be on their way
 *   release()    lets go of all (the pane leaves MPR and 3D, or closes). The one that the pane draws is the pane's own
 *
 * Each is held by a GpuVolumeRenderer without a pane, through the texture registry of the window's shared context: panes that
 * play the same scan share the textures. Without that context (?gpuShared=0) nothing is held, and `canHold` is false.
 */
(function (DV) {
"use strict";
const GIB = 1024 ** 3;

class TimeVolumes {
  // What the volumes on the GPU may take together, those of every window of the viewer, before those of the cine make room for
  // each other; null: by the device.
  static limit = null;
  static RETRY_MS = 5000;
  static _coming = new Map(); // one that loads -> the bytes that its volume will take: another pane may look for room meanwhile

  static limitBytes() {
    if (TimeVolumes.limit !== null) return TimeVolumes.limit;
    const caps = DV.probeGpuTextureCapabilities();
    return TimeVolumes.limitFor({
      navigator: typeof navigator !== "undefined" ? navigator : {},
      isTouch: DV.isPhone() || DV.isTouchLayout(),
      gpu: DV.classifyGpuRenderer(caps && caps.renderer),
    });
  }

  // Pure, for node tests. 0: only the one that is shown and the next. A phone or a tablet is known by its name too, as a mouse or
  // a keyboard at an iPad makes its layout the desktop's; Safari says nothing of its memory, and an iPad says that it is a Mac (which has no touch points).
  static limitFor({ navigator: { userAgent = "", platform = "", maxTouchPoints = 0, deviceMemory = 0 }, isTouch, gpu }) {
    if (isTouch || /iPhone|iPad|iPod|Android/.test(userAgent) || (/^Mac/.test(platform) && maxTouchPoints > 1)) return 0;
    if (deviceMemory && deviceMemory <= 4) return GIB;
    return gpu === "discrete" ? 4 * GIB : 2 * GIB;
  }

  // What the volumes take now in this window (`registry`) and in the viewer's others, whatever shows them.
  static usedBytes(registry) {
    const registries = new Set([registry, ...[...DV.MprController._live].map(({ gpuRenderer }) => gpuRenderer && gpuRenderer._registry)]);
    const coming = [...TimeVolumes._coming.values()].reduce((sum, bytes) => sum + bytes, 0);
    return [...registries].reduce((sum, one) => sum + (one ? one.bytesOf("volume") : 0), coming);
  }

  constructor(time) {
    this.time = time;
    this.failed = new Set();
    this._retries = new Map(); // one of them whose load failed -> when it is asked for again
    this._askedAgain = new Set(); // those whose request was cancelled once
    this._held = new Map(); // key of the volume -> its GpuVolumeRenderer
    this._bytes = 0; // _size
    this._filling = false;
    this._run = 0; // +1 when all are let go: a load on its way isn't kept
  }

  get _mpr() {
    return this.time.controller.mprController;
  }

  get _registry() {
    const { gpuRenderer } = this._mpr;
    return (gpuRenderer && !gpuRenderer.disposed && gpuRenderer._registry) || null;
  }

  // The window's GPU context is lost, for now.
  get isLost() {
    const { gpuRenderer } = this._mpr;
    return !!(gpuRenderer && gpuRenderer._shared && gpuRenderer._shared.lost);
  }

  get canHold() {
    return !!this._registry;
  }

  _key(t) {
    const { series, slices } = this.time.volumeAt(t);
    return this._mpr.volumeKeyOf(series, slices);
  }

  isReady(t) {
    const entry = this._registry && this._registry.get(this._key(t));
    return !!entry && entry.state === "ready";
  }

  // It has no volume now: until it is asked for again the others play without it.
  passOver(t) {
    this.failed.add(t);
    this._retries.set(t, performance.now() + TimeVolumes.RETRY_MS);
  }

  _again(t) {
    if (this._retries.delete(t)) this.failed.delete(t);
  }

  async fill() {
    if (this._filling || !this.canHold) return;
    this._filling = true;
    const run = this._run;
    try {
      for (let t = this._next(); t !== null; t = this._next()) {
        try {
          await this._load(t, run);
        } catch (error) {
          if (run !== this._run) return;
          // The request was shared with the prefetch, which was called off: it is the cine's own now.
          if (error.code === "CANCELLED" && !this._askedAgain.has(t)) {
            this._askedAgain.add(t);
            continue;
          }
          console.warn(`[viewer] the volume of time point ${t + 1} did not load`, error);
          // Out of memory: fewer are held from now on, and this one is asked for again once there is room for it.
          if (!error.hadOthers) this.passOver(t);
        }
        if (run !== this._run || !this.time.playsPlanes) return;
      }
    } finally {
      this._filling = false;
    }
  }

  // The time point to load now, with room made for it, or null.
  _next() {
    const { scan } = this.time;
    const at = this.time.place(scan);
    const registry = this._registry;
    if (!at || !registry) return null;
    const count = scan.points.length;
    const keys = scan.points.map((_, t) => this._key(t));
    const ahead = new Map(keys.map((key, t) => [key, (t - at.t + count) % count]));
    for (const key of [...this._held.keys()]) if (!ahead.has(key)) this._drop(key);
    const size = this._size();
    for (let d = 0; d < count; d += 1) {
      const t = (at.t + d) % count;
      const isDue = this._retries.get(t) <= performance.now();
      if (isDue && this._held.has(keys[t])) this._again(t); // it is here, and only the pane could not take it
      if (this._held.has(keys[t]) || (this.failed.has(t) && !isDue)) continue;
      if (registry.get(keys[t])) return t; // there already: it takes no more room
      while (TimeVolumes.usedBytes(registry) + size > TimeVolumes.limitBytes()) {
        const [last] = [...this._held.keys()].sort((a, b) => ahead.get(b) - ahead.get(a));
        if (last === undefined || ahead.get(last) <= d) return d <= 1 ? t : null;
        this._drop(last);
      }
      return t;
    }
    return null;
  }

  // The bytes of one volume: of a time point with every slice, as another may have some that the shown one lacks. The last that was
  // known, where the pane has none: with the context it goes before the cine's.
  _size() {
    const { volumeMeta: meta } = this._mpr.gpuRenderer;
    const { scan } = this.time;
    if (meta && scan) this._bytes = meta.width * meta.height * Math.max(meta.depth, scan.slices) * 2;
    return this._bytes;
  }

  async _load(t, run) {
    const { series, slices } = this.time.volumeAt(t);
    const key = this._key(t);
    const isWanted = () => run === this._run;
    const canvas = this._mpr.gpuRenderer.canvas.ownerDocument.createElement("canvas");
    const holder = new DV.GpuVolumeRenderer(canvas);
    let kept = false;
    try {
      let meta = await holder.adoptSharedTexture("volume", key, { isWanted });
      if (!meta && isWanted()) {
        TimeVolumes._coming.set(this, this._size());
        // All of them stay on the GPU: a copy of each in the page's memory would only push out what other reading needs.
        const isCached = this.time.scan.points.length * this._size() > TimeVolumes.limitBytes();
        const { texture, dataBytes } = await this._mpr.fetchVolume(series, slices, { isCached });
        if (!isWanted()) return;
        const { gl } = holder;
        while (gl.getError() !== gl.NO_ERROR && !gl.isContextLost()); // what was wrong before isn't this one's
        meta = await holder.uploadVolumeTexture(texture, dataBytes, {
          textureKey: key,
          isWanted,
          onDecoded: isCached && ((samples, intercept) => this._mpr._cacheDecodedGpuVolumeTexture(key, texture, samples, intercept)),
        });
        TimeVolumes._coming.delete(this);
        if (meta && gl.getError() === gl.OUT_OF_MEMORY) this._outOfMemory();
      }
      if (!meta || !isWanted()) return;
      holder.onContextLost = () => this._contextLost();
      this._held.set(key, holder);
      this._again(t);
      kept = true;
    } finally {
      TimeVolumes._coming.delete(this);
      if (!kept) holder.dispose();
    }
  }

  // No more than what was there without the last one. One that doesn't fit alone beside the shown one has no volume.
  _outOfMemory() {
    const size = this._size();
    const hadOthers = this._held.size > 1;
    TimeVolumes.limit = Math.max(0, Math.min(TimeVolumes.limitBytes(), TimeVolumes.usedBytes(this._registry) - 2 * size));
    throw Object.assign(new Error("the GPU is out of memory"), { hadOthers });
  }

  // Perhaps because they were too many.
  _contextLost() {
    if (!this._held.size) return;
    TimeVolumes.limit = Math.min(TimeVolumes.limitBytes(), Math.floor((this._held.size * this._size()) / 2));
    this.release();
  }

  _drop(key) {
    this._held.get(key).dispose();
    this._held.delete(key);
  }

  release() {
    this._run += 1;
    this.failed.clear();
    this._retries.clear();
    this._askedAgain.clear();
    const held = [...this._held.values()];
    this._held.clear();
    TimeVolumes._coming.delete(this);
    for (const holder of held) holder.dispose();
  }
}

Object.assign(DV, { TimeVolumes });
})((globalThis.DV = globalThis.DV || {}));

/**
 * The overlay planes of an image (PS3.3 C.9.2, groups 6000 to 601E): text and graphics that a scanner or a workstation put over it, a bit
 * for each pixel. They are read apart from the picture and drawn over it (segmentation-layer.js, movie-save.js), each on or off.
 *
 *   DV.overlayPlanesOf(header)          [{ group, name, isActiveArea }] by the header alone
 *   new DV.OverlayPlanes({ source, storage })   DV.overlayPlanes, the session's
 *     canRead                           whether the source gives planes apart from the picture (capability `overlays`)
 *     isOn(where), setOn(where, on)     where: { study, series, group }. A choice counts for the series, in every pane, until the viewer closes
 *     isShownAtFirst, showAtFirst(on)   without one: the reader's setting, else the host's config.overlayPlanes, else on. One that says which
 *                                       area of the detector was active covers most of the image, and is off until it is turned on
 *     shownFor(study, header, frame)    [{ plane }] to draw on a frame, of those that are on; what isn't read yet is asked for and told of (on)
 *     reasonOf(study, header, frame, group)   why a plane can't be drawn there, "" otherwise
 *     readyFor(study, header, frame)    -> Promise: those that are on are read. It rejects if one can't be
 *     ahead(study, headers)             reads those of images that come next
 *     replaced(sops), settingsChanged(), on(fn) -> off, close()
 *   DV.drawOverlayPlanes(ctx, planes, { toScreen, image, clip, isInverted })   -> whether anything was drawn
 *
 * They are white, whatever the image's colours, and black where the pane is inverted. A pixel is one block when the image is enlarged. In
 * a reduced image one of its pixels is drawn if any of those that it stands for is set, so that thin text stays readable.
 */
(function (DV) {
  "use strict";
  const { t } = typeof DVI18n !== "undefined" ? DVI18n : require("./i18n.js");

  const KEY = "dv-viewer-overlay-planes"; // SETTINGS.overlayPlanes (src/config/settings.js)
  const FRAMES_AT_ONCE = 16; // of a plane that has several
  const EMBEDDED_AT_ONCE = 4; // whose pixels have to be read as well
  const MAX_BIT_BYTES = 64 * 1024 * 1024;
  const MAX_PICTURE_PIXELS = 32 * 1024 * 1024;
  const TRY_AGAIN_MS = 10000;

  // ---- what the header says ----

  const first = (value) => (Array.isArray(value) ? value[0] : value);
  const textOf = (value) => String(first(value) ?? "").trim();
  // Group 6000 has names in the metadata, the others only numbers.
  const NAMES = { "0010": "OverlayRows", "0011": "OverlayColumns", "0015": "NumberOfFramesInOverlay", "0022": "OverlayDescription", "0045": "OverlaySubtype", "0100": "OverlayBitsAllocated", 1500: "OverlayLabel" };
  const valueOf = (header, group, element) => (group === 0x6000 && header[NAMES[element]] !== undefined ? header[NAMES[element]] : header[`${group.toString(16).toUpperCase()}${element}`]);

  const known = new WeakMap(); // header -> its planes
  function planesOf(header) {
    if (!header) return [];
    const had = known.get(header);
    if (had) return had;
    const planes = [];
    for (let group = 0x6000; group <= 0x601e; group += 2) {
      if (!(Number(first(valueOf(header, group, "0010"))) > 0)) continue;
      const of = (element) => valueOf(header, group, element);
      planes.push({
        group,
        name: textOf(of("1500")) || textOf(of("0022")),
        isActiveArea: textOf(of("0045")).toUpperCase().startsWith("ACTIVE"),
        isEmbedded: Number(first(of("0100"))) > 1,
        hasFrames: Number(first(of("0015"))) > 1,
      });
    }
    planes.forEach((plane, i) => { plane.name = plane.name || t("Overlay {number}", { number: i + 1 }); });
    for (const plane of planes) if (planes.some((other) => other !== plane && other.name === plane.name)) plane.isOneOfSeveral = true;
    planes.forEach((plane, i) => { if (plane.isOneOfSeveral) plane.name = `${plane.name} · ${i + 1}/${planes.length}`; });
    known.set(header, planes);
    return planes;
  }

  const framesOf = (header) => Math.max(1, Math.floor(Number(first(header.NumberOfFrames)) || 1));

  // ---- drawing ----

  const isSet = (bits, i) => (bits[i >> 3] >> (i & 7)) & 1;

  /** The smallest rectangle with every pixel that is set: { x, y, w, h }, or null. */
  function boxOf({ bits, rows, columns }) {
    let [x0, y0, x1, y1] = [columns, -1, -1, -1];
    for (let y = 0; y < rows; y++) {
      for (let x = 0, i = y * columns; x < columns; x++, i++) {
        if ((i & 7) === 0 && bits[i >> 3] === 0) {
          x += 7;
          i += 7;
          continue;
        }
        if (!isSet(bits, i)) continue;
        if (y0 < 0) y0 = y;
        y1 = y;
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
      }
    }
    return y0 < 0 ? null : { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
  }

  /** One value for each block of `by` x `by` pixels of the box: 1 if any of them is set. -> { w, h, data } */
  function reduced({ bits, columns }, box, by) {
    const [w, h] = [Math.ceil(box.w / by), Math.ceil(box.h / by)];
    const data = new Uint8Array(w * h);
    for (let y = 0; y < box.h; y++) {
      const row = Math.floor(y / by) * w;
      for (let x = 0, i = (box.y + y) * columns + box.x; x < box.w; x++, i++) if (isSet(bits, i)) data[row + Math.floor(x / by)] = 1;
    }
    return { w, h, data };
  }

  const pictures = new Map(); // plane -> Map("<by>/<black>" -> canvas), the one drawn last at the end
  function pictureOf(plane, box, by, isBlack) {
    const kept = pictures.get(plane) || new Map();
    pictures.delete(plane);
    pictures.set(plane, kept);
    const key = `${by}/${isBlack}`;
    let canvas = kept.get(key);
    if (!canvas) {
      const { w, h, data } = reduced(plane, box, by);
      canvas = document.createElement("canvas");
      Object.assign(canvas, { width: w, height: h });
      const picture = new ImageData(w, h);
      const pixels = new Uint32Array(picture.data.buffer);
      const colour = new Uint32Array(new Uint8Array(isBlack ? [0, 0, 0, 255] : [255, 255, 255, 255]).buffer)[0];
      for (let i = 0; i < data.length; i++) if (data[i]) pixels[i] = colour;
      canvas.getContext("2d").putImageData(picture, 0, 0);
      kept.set(key, canvas);
      const sizeOf = (of) => [...of.values()].reduce((sum, one) => sum + one.width * one.height, 0);
      let sum = [...pictures.values()].reduce((all, of) => all + sizeOf(of), 0);
      for (const [other, of] of pictures) {
        if (sum <= MAX_PICTURE_PIXELS || other === plane) break;
        pictures.delete(other);
        sum -= sizeOf(of);
      }
    }
    return canvas;
  }

  function drawPlanes(ctx, planes, { toScreen, image, clip = null, isInverted = false }) {
    let any = false;
    for (const plane of planes) {
      if (plane.box === undefined) plane.box = boxOf(plane);
      const { box } = plane;
      if (!box) continue;
      const unit = ctx.getTransform();
      ctx.save();
      DV.clipToImage(ctx, { clip, image, toScreen });
      ctx.transform(...toScreen);
      const total = ctx.getTransform();
      const scale = Math.min(Math.hypot(total.a, total.b), Math.hypot(total.c, total.d));
      const by = scale > 0 ? Math.max(1, Math.min(64, Math.floor(1 / scale + 1e-6))) : 1;
      const canvas = pictureOf(plane, box, by, isInverted);
      ctx.imageSmoothingEnabled = scale < 1;
      // The first pixel of the image is 1, 1 (Overlay Origin).
      ctx.drawImage(canvas, plane.origin[1] - 1 + box.x, plane.origin[0] - 1 + box.y, canvas.width * by, canvas.height * by);
      ctx.restore();
      ctx.setTransform(unit);
      any = true;
    }
    return any;
  }

  // ---- the session's ----

  class OverlayPlanes {
    constructor({ source, storage }) {
      Object.assign(this, { source, storage });
      this._choices = new Map(); // "study/series/group" -> on
      this._read = new Map(); // "study/sop/frame" (or "study/sop/*") -> { state, planes, at, promise }, the one used last at the end
      this._bytes = 0;
      this._listeners = new Set();
      this._telling = null;
      this._was = this.isShownAtFirst;
    }

    get canRead() {
      return !!this.source && typeof this.source.can === "function" && this.source.can("overlays");
    }

    on(fn) {
      this._listeners.add(fn);
      return () => this._listeners.delete(fn);
    }

    // Soon and once: several frames are often read together.
    _tell() {
      if (this._telling || this.closed) return;
      this._telling = setTimeout(() => {
        this._telling = null;
        for (const fn of [...this._listeners]) fn();
      }, 0);
    }

    // ---- on and off ----

    get _own() {
      try {
        const kept = JSON.parse(this.storage().getItem(KEY) || "null");
        return kept && typeof kept.shown === "boolean" ? kept.shown : null;
      } catch {
        return null;
      }
    }

    get isShownAtFirst() {
      const ofHost = DV.viewerConfig && DV.viewerConfig.overlayPlanes ? DV.viewerConfig.overlayPlanes() : true;
      return this._own ?? ofHost;
    }

    showAtFirst(on) {
      try {
        this.storage().setItem(KEY, JSON.stringify({ shown: !!on }));
      } catch {
        return; // no storage: it stays as it is
      }
      this.settingsChanged();
    }

    /** The host's config or its preferences, or the reader's settings from a file. */
    settingsChanged() {
      const now = this.isShownAtFirst;
      if (now === this._was) return;
      this._was = now;
      this._tell();
    }

    isOn({ study, series, group, isActiveArea = false }) {
      return this._choices.get(`${study}/${series}/${group}`) ?? (this.isShownAtFirst && !isActiveArea);
    }

    setOn({ study, series, group }, on) {
      this._choices.set(`${study}/${series}/${group}`, !!on);
      this._tell();
    }

    // ---- reading ----

    _wanted(study, header) {
      const series = textOf(header && header.SeriesInstanceUID);
      return planesOf(header).filter((plane) => this.isOn({ study, series, ...plane }));
    }

    // Where the pixels of a frame are kept, and the frames that are asked for with it.
    _place(study, header, frame) {
      const planes = planesOf(header);
      const count = framesOf(header);
      const isEmbedded = planes.some((plane) => plane.isEmbedded);
      const sop = textOf(header.SOPInstanceUID);
      const isEach = count > 1 && (isEmbedded || planes.some((plane) => plane.hasFrames));
      if (!isEach) return { study, sop, isEach, keys: [`${study}/${sop}/*`], frames: [0], count: 1 };
      const size = isEmbedded ? EMBEDDED_AT_ONCE : FRAMES_AT_ONCE;
      const from = Math.floor(frame / size) * size;
      const frames = Array.from({ length: Math.min(size, count - from) }, (_, i) => from + i);
      return { study, sop, isEach, frames, count, keys: frames.map((k) => `${study}/${sop}/${k}`), at: frame - from };
    }

    _entry(study, header, frame) {
      const { keys, at = 0 } = this._place(study, header, frame);
      return this._read.get(keys[at]) || null;
    }

    // -> the entry of the frame, asked for if it isn't there.
    _ask(study, header, frame) {
      const { sop, frames, keys, at = 0 } = this._place(study, header, frame);
      const had = this._read.get(keys[at]);
      if (had && (had.state !== "failed" || Date.now() - had.at < TRY_AGAIN_MS)) {
        this._read.delete(keys[at]);
        this._read.set(keys[at], had);
        return had;
      }
      const entries = keys.map((key) => ({ key, sop, state: "reading", planes: [], bytes: 0, promise: null }));
      const isStill = (entry) => !this.closed && this._read.get(entry.key) === entry;
      const promise = this.source.wsRequest("studies.overlays", { studyInstanceUID: study, seriesInstanceUID: textOf(header.SeriesInstanceUID), sopInstanceUID: sop, frames }).then(
        ({ planes }) => entries.forEach((entry, i) => {
          if (!isStill(entry)) return;
          entry.state = "ready";
          entry.planes = planes.map(({ frames: bits, ...plane }) => ({ ...plane, bits: bits[i] || null }));
          entry.bytes = entry.planes.reduce((sum, { bits }) => sum + (bits ? bits.length : 0), 0);
          this._bytes += entry.bytes;
        }),
        (error) => {
          console.warn("[viewer] the overlay planes of an image could not be read:", (error && error.message) || error);
          for (const entry of entries) if (isStill(entry)) Object.assign(entry, { state: "failed", at: Date.now() });
        },
      ).then(() => {
        this._trim();
        this._tell();
      });
      for (const entry of entries) {
        entry.promise = promise;
        this._forget(entry.key);
        this._read.set(entry.key, entry);
      }
      return entries[at];
    }

    _forget(key) {
      const entry = this._read.get(key);
      if (!entry) return;
      this._bytes -= entry.bytes;
      this._read.delete(key);
      for (const plane of entry.planes) pictures.delete(plane);
    }

    _trim() {
      for (const [key, entry] of this._read) {
        if (this._bytes <= MAX_BIT_BYTES || this._read.size < 3) break;
        if (entry.state !== "reading") this._forget(key);
      }
    }

    shownFor(study, header, frame) {
      const wanted = header && this.canRead ? this._wanted(study, header) : [];
      if (!wanted.length) return [];
      const entry = this._ask(study, header, frame);
      // The next frames of a cine are there before it comes to them.
      const { isEach, frames, count } = this._place(study, header, frame);
      const next = frames[frames.length - 1] + 1;
      if (isEach && next < count) this._ask(study, header, next);
      return entry.planes.filter(({ group, bits }) => bits && wanted.some((plane) => plane.group === group));
    }

    reasonOf(study, header, frame, group) {
      const entry = this._entry(study, header, frame);
      if (!entry || entry.state === "reading") return "";
      if (entry.state === "failed") return t("It could not be read");
      const { isEach } = this._place(study, header, frame);
      const plane = entry.planes.find((one) => one.group === group);
      // One of several frames may have nothing for this one.
      return (plane && plane.bits) || (isEach && plane && !plane.isEmbedded) ? "" : t("The file has no pixels of it that can be read");
    }

    async readyFor(study, header, frame) {
      const wanted = header && this.canRead ? this._wanted(study, header) : [];
      if (!wanted.length) return;
      const entry = this._ask(study, header, frame);
      await entry.promise;
      if (entry.state === "failed") throw new Error(t("{name} could not be read, so no movie was saved.", { name: wanted[0].name }));
    }

    ahead(study, headers) {
      if (!this.canRead) return;
      for (const header of headers) if (header && this._wanted(study, header).length) this._ask(study, header, 0);
    }

    /** These objects have other content, or are gone. */
    replaced(sops) {
      for (const [key, entry] of [...this._read]) if (sops.has(entry.sop)) this._forget(key);
      this._tell();
    }

    close() {
      this.closed = true;
      clearTimeout(this._telling);
      this._listeners.clear();
      for (const key of [...this._read.keys()]) this._forget(key);
    }
  }

  Object.assign(DV, { OverlayPlanes, overlayPlanesOf: planesOf, drawOverlayPlanes: drawPlanes });
  if (DV.studyViews) {
    DV.studyViews.register({
      name: "the overlay planes",
      shows: [".viewer-seg-canvas"],
      replaced: ({ sops }) => DV.overlayPlanes && sops && DV.overlayPlanes.replaced(sops),
    });
  }
  if (typeof module !== "undefined" && module.exports) module.exports = { OverlayPlanes, planesOf, boxOf, reduced };
})((globalThis.DV = globalThis.DV || {}));

/**
 * The parametric maps of the session's studies: a number for each pixel (an ADC, a T1, the attention of a model), which lies over the images it
 * was made of. One per session (viewer-main.js), at DV.parametricMaps. Which images one is of, on a slide too, is decided as for a segmentation, whose
 * store this is one of (segmentation-store.js); parametric-map-layer.js draws them.
 *
 *   shownFor(studyUid, image), onSlide(studyUid, slide, {view, scale})   -> [{record, map, style, matrix, box, tiles}] to draw, the first the lowest. What isn't
 *                                   read yet is asked for; on() tells when it has come
 *       tiles: [{values, width, height, step, x, y}]: step x step pixels of the map are one value; x, y: where in the map's own pixels it begins
 *   valueAt(record, plane, [x, y])  the map's own value in its unit; null: none there; undefined: it is being read
 *   valuesOf(record, plane, box, isIn)   those of a region
 *   setVisible(id, visible), setMap(id, index), setStyle(id, change), goTo({parametricMap: id}), list(studyUid)
 *
 * record {id, studyUid, seriesUid, sop, title, state, problem, visible, maps, at, stored, model: {grid, on}}
 *   maps: as readParametricMap says them: one object can hold several of a place (times, quantities, two units). at: the one that is shown
 *   styles[at] {colormap, low, high, opacity, below, smooth}; null until the range is known. colormap: an id of colormaps.js, or "file": the file's own
 *   colours. What is at `low` or less isn't drawn unless `below`
 *
 * Values are held as 32 bit floats up to a limit, the ones used last. A map that fits is read whole, from the plane that is shown outwards.
 */
(function (DV) {
  "use strict";
  const { t } = typeof DVI18n !== "undefined" ? DVI18n : require("./i18n.js");
  const M = typeof DVSegmentationModel !== "undefined" ? DVSegmentationModel : require("./segmentation-model.js");
  const slides = () => (typeof DVSegmentationSlide !== "undefined" ? DVSegmentationSlide : require("./segmentation-slide.js")); // eslint-disable-line no-undef

  const MAX_BYTES = 512 * 1024 * 1024; // of values and pictures, all maps together
  const BATCH_BYTES = 16 * 1024 * 1024; // asked for at once
  const BATCH_FRAMES = 24;
  const BATCHES = 2; // requests of one file on their way
  const SAME_MM = 0.05; // from an image to a plane that is at its place
  const NEAR = 8; // planes to each side that are read of a map that doesn't fit
  const SAMPLED = 16; // frames that the range is taken from
  const SAMPLES = 400000; // values of them
  const OPACITY = 0.6;

  const text = (value) => {
    const v = Array.isArray(value) ? value[0] : value;
    return v == null ? "" : String(v.Alphabetic || v).trim();
  };

  // ---- what is said of a value ----

  const UPPER = { 0: "⁰", 1: "¹", 2: "²", 3: "³", 4: "⁴", 5: "⁵", 6: "⁶", 7: "⁷", 8: "⁸", 9: "⁹", "-": "⁻" };
  const upper = (digits) => [...digits].map((d) => UPPER[d]).join("");
  const NAMED = { "[hnsf'U]": "HU", Cel: "°C", "%": "%", "[ppm]": "ppm", "[pH]": "pH" };

  /** A map's unit as it is read: "mm²/s" for UCUM's mm2/s; "no unit" when the file gives none, or says that there is none. */
  function unitText({ unit }) {
    const code = unit ? String(unit.codeValue || "").trim() : "";
    const meaning = unit ? String(unit.codeMeaning || "").trim() : "";
    const isNone = /^(no units?|unity|1)$/i;
    if (code === "1" || (!code && !meaning) || (!code && isNone.test(meaning))) return t("no unit");
    if (unit.codingSchemeDesignator && unit.codingSchemeDesignator !== "UCUM") return meaning || code;
    if (NAMED[code]) return NAMED[code];
    const note = /^\{(.*)\}$/.exec(code);
    if (note) return isNone.test(meaning) ? note[1] || t("no unit") : meaning || note[1] || t("no unit");
    const pretty = code
      .replace(/10\*\+?(-?\d+)/g, (_, n) => `10${upper(n)}`)
      .replace(/\{[^}]*\}/g, "")
      .replace(/([a-zA-Z\])])(-?\d+)/g, (_, a, n) => a + upper(n))
      .replace(/(^|[^a-zA-Z])u(?=[a-zA-Z])/g, "$1µ")
      .replace(/\./g, " ");
    return (pretty.startsWith("/") ? `1${pretty}` : pretty) || meaning || code;
  }

  /** A value as finely as a range of `span` can tell it: a thousandth of it. */
  function valueText(value, span, parts = 1000) {
    if (!Number.isFinite(value)) return "";
    const step = span > 0 && Number.isFinite(span) ? span / parts : Math.abs(value) / parts;
    const digits = step > 0 ? Math.max(0, Math.ceil(-Math.log10(step) - 1e-9)) : 0;
    if (digits > 6 || Math.abs(value) >= 1e7) return value.toExponential(3);
    const said = value.toFixed(digits);
    return Number(said) === 0 ? said.replace("-", "") : said;
  }

  /** What a map is called: its quantity, and what tells it from the others of its file. */
  function mapName(record, map) {
    const words = map.distinction.map(({ name, value }) => [name, value].filter(Boolean).join(" "));
    // Two of one quantity, in two units or by two curves; or a table, which isn't the quantity itself: the mapping says which.
    const isAlone = record.maps.every((m) => m === map || m.name !== map.name || m.distinction.some((d, i) => !map.distinction[i] || d.value !== map.distinction[i].value));
    if (map.label && map.label !== map.name && (map.isTable || !isAlone)) words.push(map.label);
    const name = map.name || record.title || t("Map");
    return words.length ? `${name} (${words.join(", ")})` : name;
  }

  // ---- colours ----

  /** The range that most of the values are in: without the lowest and the highest 2 %. */
  function usualRange(lists) {
    const count = lists.reduce((n, v) => n + v.length, 0);
    const step = Math.max(1, Math.floor(count / SAMPLES));
    const some = [];
    for (const values of lists) for (let i = 0; i < values.length; i += step) if (Number.isFinite(values[i])) some.push(values[i]);
    if (!some.length) return null;
    const sorted = Float32Array.from(some).sort();
    // Most of many maps is a background of one value: that says nothing of the others.
    const at = (part) => sorted[Math.min(sorted.length - 1, Math.round(part * (sorted.length - 1)))];
    let [low, high] = [at(0.02), at(0.98)];
    if (!(high > low)) [low, high] = [sorted[0], sorted[sorted.length - 1]];
    if (!(high > low)) return low === 0 ? [0, 1] : [Math.min(0, low), Math.max(0, low)];
    return [low, high];
  }

  const goesBothWays = ([low, high]) => low < 0 && high > 0 && Math.abs(low + high) <= 0.1 * (high - low);

  /** value -> 0xAABBGGRR of the range's 256 steps, opaque. */
  function tableOf(colormap) {
    const rgba = DV.cmBuildLookupTable(colormap);
    return new Uint32Array(rgba.buffer, rgba.byteOffset, rgba.byteLength / 4);
  }

  /** The pixels of values in a style. */
  function paint(values, { low, high, below }, table, out) {
    const scale = table.length / (high - low);
    const last = table.length - 1;
    for (let i = 0; i < values.length; i++) {
      const v = values[i];
      if (v !== v || (v <= low && !below)) out[i] = 0;
      else out[i] = table[Math.max(0, Math.min(last, Math.floor((v - low) * scale)))];
    }
  }

  // ---- the model that the segmentations' placing takes ----

  function modelOf(d) {
    const grid = M.gridOf(d);
    const series = (d.references || []).find((r) => r.seriesInstanceUid);
    return {
      grid, isMap: true, bytes: 0, on: series ? { study: d.studyInstanceUid, series: series.seriesInstanceUid } : null,
      origin: { date: d.contentDate || "", time: d.contentTime || "", creator: d.contentCreator || "" },
      middleOf(plane) {
        const p = grid.planes[plane];
        return p && p.geometry ? M.patientPoint(p.geometry, p.columns / 2, p.rows / 2) : null;
      },
    };
  }

  class ParametricMapStore extends DV.SegmentationStore {
    constructor(given) {
      super(given);
      this.held = new Map(); // "id/map/frame/shrink" -> {values, width, height, bytes, picture}, the one used last at the end
      this.bytesHeld = 0;
      this.heldFor = "";
      this.asked = new Map(); // key -> the model that it is on its way for
    }

    get kind() {
      return "map";
    }

    get canRead() {
      return !!this.source && (typeof this.source.can !== "function" || this.source.can("parametricMaps"));
    }

    _newRecord(studyUid, series, inst) {
      const isFirst = !(this._studies.get(studyUid) || []).some((r) => r.visible);
      return {
        id: inst.sopInstanceUID, studyUid, seriesUid: series.seriesInstanceUID, sop: inst.sopInstanceUID, sopClass: inst.sopClassUID,
        seriesNumber: series.seriesNumber, title: series.seriesDescription || "", seriesTitle: series.seriesDescription || "",
        state: this.canRead ? "listed" : "unshown", problem: this.canRead ? "" : t("This source can't show parametric maps"),
        visible: isFirst, isOwn: false, model: null, maps: [], at: 0, styles: [], warnings: [],
      };
    }

    // One at a time to begin with: of two on top of each other nothing can be read.
    refresh(studyUid) {
      const before = new Set((this._studies.get(studyUid) || []).map((r) => r.id));
      const list = super.refresh(studyUid);
      let any = list.some((r) => before.has(r.id) && r.visible);
      for (const record of list) {
        if (before.has(record.id)) continue;
        record.visible = !any;
        any = true;
      }
      return list;
    }

    close() {
      super.close();
      this.held.clear();
      this.bytesHeld = 0;
    }

    replaced(sops) {
      for (const record of this.all()) if (sops.has(record.sop)) this._forget(record);
      super.replaced(sops);
    }

    _forget(record) {
      for (const key of [...this.held.keys()]) if (key.startsWith(`${record.id}/`)) this._drop(key);
      Object.assign(record, { styles: [], usual: null, finding: null, wanted: null, running: 0, frames: null, describing: null });
    }

    _drop(key) {
      this.bytesHeld -= this.held.get(key).bytes;
      this.held.delete(key);
    }

    _bytes() {
      return this.bytesHeld;
    }

    // One that code made is there until it is removed.
    hasPixels() {
      return true;
    }

    // ---- reading ----

    describe(record) {
      if (record.state !== "listed") return record.describing || Promise.resolve(record);
      record.state = "reading";
      const mine = (record.describing = this.source.wsRequest("studies.parametricMap", this._idsOf(record)).then((d) => {
        if (this.closed || record.describing !== mine) return record;
        if (!d.layout) throw new Error(d.problem || "it doesn't say where its frames are");
        this._take(record, d);
        this._tell([{ parametricMap: record.id, what: "added", by: "code" }]);
        return record;
      }).catch((error) => {
        if (this.closed || record.describing !== mine) return record;
        this._fail(record, error);
        return record;
      }));
      return mine;
    }

    _fail(record, error) {
      const wasListed = record.state === "ready";
      console.warn(`[viewer] the parametric map ${record.sop} could not be read`, error && error.message ? error.message : error);
      Object.assign(record, { state: "failed", model: null, problem: t("It can't be shown: {reason}", { reason: (error && error.message) || String(error) }) });
      this._tell(wasListed ? [{ parametricMap: record.id, what: "properties", by: "code" }] : []);
    }

    _take(record, d) {
      const model = modelOf(d);
      const points = d.palette && d.palette.length > 1
        ? d.palette.map((hex, i, all) => [i / (all.length - 1), ...M.hexToRgb(hex).map((v) => v / 255)]) : DV.cmDicomPalette(d.paletteName);
      const place = { plane: d.frames.plane, column: d.frames.column, row: d.frames.row };
      const references = d.references || [];
      const sourceOf = (index) => {
        const source = d.frames.source ? references[d.frames.source[index]] : null;
        return source ? { sop: source.sopInstanceUid, frame: Math.max(0, d.frames.sourceFrame[index]) } : null;
      };
      Object.assign(record, {
        model, maps: d.maps, at: Math.min(record.at, Math.max(0, d.maps.length - 1)), stored: d.stored, state: "ready", problem: "", warnings: d.warnings || [], patientId: d.patientId || "",
        title: record.seriesTitle || d.seriesDescription || d.contentDescription || d.contentLabel || t("Parametric map"),
        named: new Set(references.map((r) => r.sopInstanceUid)),
        // The planes' frames of each map: {index, x, y, of: the image that it names, or null}.
        frames: d.maps.map(({ frames }) => {
          const byPlane = new Map();
          for (const index of frames) {
            const plane = place.plane[index];
            if (plane < 0) continue;
            if (!byPlane.has(plane)) byPlane.set(plane, []);
            byPlane.get(plane).push({ index, x: place.column ? place.column[index] : 0, y: place.row ? place.row[index] : 0, of: sourceOf(index) });
          }
          return byPlane;
        }),
        size: { rows: d.rows, columns: d.columns }, palette: points && { id: "file", label: t("The file's own"), points }, styles: d.maps.map(() => null),
        readings: (record.readings || 0) + 1, // of the object, which may be replaced
        wanted: null, running: 0, slide: model.grid.kind === "slide" ? { levels: [], references: [...new Set((d.references || []).map((r) => r.sopInstanceUid).filter(Boolean))] } : null,
      });
    }

    /** The map of a record that is shown: {name, unit, range, frames...}. */
    mapOf(record) {
      return record.maps[record.at] || null;
    }

    /** The style of the map that is shown, or null: its range is on its way. */
    styleOf(record, at = record.at) {
      const style = record.styles[at];
      if (!style && record.state === "ready") this._findRange(record, at);
      return record.styles[at] || null;
    }

    colormapOf(record, style) {
      return style.colormap === "file" && record.palette ? record.palette : DV.cmFindColormap(style.colormap) || DV.cmFindColormap("hot-iron");
    }

    // The colours that a map begins with.
    _setRange(record, at, range, isOfFile) {
      let [low, high] = range;
      if (!isOfFile && !record.palette && low < 0 && high > 0) [low, high] = [-Math.max(-low, high), Math.max(-low, high)];
      const isDiverging = !record.palette && goesBothWays([low, high]);
      const colormap = record.palette ? "file" : isDiverging ? "blue-white-red" : "hot-iron";
      record.styles[at] = { colormap, low, high, opacity: OPACITY, below: isDiverging, smooth: false };
      record.usual = { ...record.usual, [at]: [low, high] };
    }

    _findRange(record, at) {
      const map = record.maps[at];
      if (!map || (record.finding && record.finding.has(at))) return;
      if (map.range) return void this._setRange(record, at, map.range, true);
      record.finding = new Set([...(record.finding || []), at]);
      const { frames } = map;
      const some = frames.length <= SAMPLED ? frames : Array.from({ length: SAMPLED }, (_, i) => frames[Math.round((i * (frames.length - 1)) / (SAMPLED - 1))]);
      const { model } = record;
      this._ask(record, at, [...new Set(some)], 0).then((lists) => {
        if (this.closed || record.model !== model) return;
        this._setRange(record, at, usualRange(lists.map((l) => l.values)) || [0, 1], false);
        record.finding.delete(at);
        this._tell([{ parametricMap: record.id, what: "properties", by: "code" }]);
      }, () => {
        if (record.model === model && record.finding) record.finding.delete(at); // _ask said it
      });
    }

    // ---- values ----

    _key(record, at, index, shrink) {
      return `${record.id}/${at}/${index}/${shrink}`;
    }

    _held(record, at, index, shrink) {
      const key = this._key(record, at, index, shrink);
      const one = this.held.get(key);
      if (!one) return null;
      this.held.delete(key);
      this.held.set(key, one);
      return one;
    }

    _hold(key, one) {
      const before = this.held.get(key);
      if (before) return before;
      one.bytes = one.values.byteLength;
      this.held.set(key, one);
      this.bytesHeld += one.bytes;
      this._trim(one);
      return one;
    }

    _trim(but) {
      for (const [key, one] of this.held) {
        if (this.bytesHeld <= MAX_BYTES) break;
        if (one !== but) this._drop(key);
      }
    }

    // Reads frames and holds them. -> [{values, width, height}]
    async _ask(record, at, frames, shrink, priority = "texture") {
      const { model } = record;
      const { made } = model; // by code: all of it is here
      if (made) {
        const { rows: height, columns: width } = record.size;
        return frames.map((index) => this._hold(this._key(record, at, index, shrink), shrink ? DVValueBlocks.shrunk(made.values[index], width, height, 2 ** shrink) : { values: made.values[index], width, height })); // eslint-disable-line no-undef
      }
      const keys = frames.map((index) => this._key(record, at, index, shrink));
      const missing = frames.filter((_, i) => !this.held.has(keys[i]));
      for (const key of keys) this.asked.set(key, model);
      try {
        const here = new Map(frames.map((index, i) => [index, this.held.get(keys[i])]));
        for (let from = 0; from < missing.length;) {
          const size = this._batch(record, shrink);
          const answer = await this.source.wsRequest("studies.parametricMapFrames", { ...this._idsOf(record), map: at, frames: missing.slice(from, from + size), shrink, priority });
          if (this.closed || record.model !== model) return [];
          for (const { index, values, width, height } of answer.frames) here.set(index, this._hold(this._key(record, at, index, shrink), { values, width, height }));
          from += size;
        }
        return frames.map((index) => here.get(index)).filter(Boolean);
      } catch (error) {
        if (!this.closed && record.model === model) this._fail(record, error);
        throw error;
      } finally {
        for (const key of keys) if (this.asked.get(key) === model) this.asked.delete(key);
      }
    }

    // What is on its way of an object that was replaced since isn't for this one.
    _isAsked(record, key) {
      return this.asked.has(key) && this.asked.get(key) === record.model;
    }

    _batch(record, shrink) {
      const bytes = (record.size.rows * record.size.columns * 4) / 4 ** shrink;
      return Math.max(1, Math.min(BATCH_FRAMES, Math.floor(BATCH_BYTES / bytes)));
    }

    /** Whether all of the map that is shown fits. */
    fits(record) {
      const map = this.mapOf(record);
      return !!map && map.frames.length * record.size.rows * record.size.columns * 4 <= MAX_BYTES * 0.75;
    }

    // What isn't read of a plane, or of a view of a slide: before anything else. Then the planes around it.
    _want(record, frames, shrink = 0, around = null, there = null) {
      const isMissing = ({ index }) => {
        const key = this._key(record, record.at, index, shrink);
        return !this.held.has(key) && !this._isAsked(record, key);
      };
      record.wanted = { at: record.at, shrink, frames: frames.filter(isMissing), around, there };
      this._pump(record);
    }

    _next(record) {
      const { wanted } = record;
      const size = this._batch(record, wanted.shrink);
      if (wanted.frames.length) return { frames: wanted.frames.splice(0, size), priority: "texture" };
      if (wanted.around === null) return null;
      const reach = this.fits(record) ? Infinity : NEAR;
      const more = [];
      const planes = [...record.frames[wanted.at].keys()].filter((p) => Math.abs(p - wanted.around) <= reach).sort((a, b) => Math.abs(a - wanted.around) - Math.abs(b - wanted.around));
      const bytes = record.size.rows * record.size.columns * 4;
      for (const plane of planes) {
        if (wanted.there && wanted.there.has(plane)) continue;
        for (const frame of record.frames[wanted.at].get(plane)) {
          const key = this._key(record, wanted.at, frame.index, 0);
          if (this.held.has(key) || this._isAsked(record, key)) continue;
          // For a volume the ones that the GPU has make room.
          if (!wanted.there && this.bytesHeld + (more.length + 1) * bytes > MAX_BYTES) return more.length ? { frames: more, priority: "background" } : null;
          more.push(frame);
          if (more.length >= size) return { frames: more, priority: "background" };
        }
      }
      return more.length ? { frames: more, priority: "background" } : null;
    }

    _pump(record) {
      while (!this.closed && record.state === "ready" && record.wanted && record.running < BATCHES) {
        const { at, shrink } = record.wanted;
        const next = this._next(record);
        if (!next) return;
        const { model } = record;
        record.running += 1;
        this._ask(record, at, next.frames.map((f) => f.index), shrink, next.priority).then(() => {}, () => {}).then(() => {
          if (this.closed || record.model !== model) return;
          record.running -= 1;
          this._pump(record);
          this._tell();
        });
      }
    }

    /** How many frames of what is shown are still to come, and whether the view has more than fits. */
    progressOf(record) {
      const left = record.wanted ? record.wanted.frames.length + (record.running ? 1 : 0) : 0;
      return { left, isShort: !!(record.slide && record.slide.isShort) };
    }

    /** Whether none of the images that are here is one that the shown map lies on. */
    isNowhere(record) {
      const images = this._imagesSeen;
      const kept = record.nowhere;
      if (kept && kept.images === images && kept.model === record.model && kept.at === record.at) return kept.is;
      const is = record.slide ? !this._slideSeriesOf(record) : !this._entriesFor(record).some((entry) => entry.seriesList.some((series) => !series.slide
        && [...this._framesOf(entry, series).frames.values()].some((image) => this.isOnImage(record, entry.studyInstanceUID, image)
          && record.frames[record.at].has((this._placeOfMap(record, image) || { plane: -1 }).plane))));
      record.nowhere = { images, model: record.model, at: record.at, is };
      return is;
    }

    /** What an MPR or a 3D that is open can't have, or waits for. isOutside: all of the shown map is on images that aren't in it, as those of a later moment. */
    inVolumes(record) {
      const open = this.grid ? this.grid.controllers.filter((c) => c.mprController && c.mprController.active) : [];
      const isOpen = open.length > 0;
      const isOut = (controller) => {
        const { studyEntry, selectedSeries } = controller;
        const out = studyEntry && selectedSeries && this.outsideVolume(record, studyEntry, selectedSeries, DV.mprSlices(controller, selectedSeries));
        return !!out && out.size === record.frames[record.at].size;
      };
      return {
        isOutside: open.some(isOut),
        isTooLarge: isOpen && !this.fits(record), isReading: isOpen && !!record.wanted && !!record.wanted.there && record.running > 0,
      };
    }

    /**
     * The map that is shown for MPR and 3D, which need all of it: Map(plane -> {values, width, height}) of the planes that are read and not in `there` (a Set of those that
     * the GPU has). The others are asked for, from the plane `around` on. null: it doesn't fit, or it lies in no volume.
     */
    volumeOf(record, around, there) {
      if (record.state !== "ready" || record.model.grid.kind !== "planes") return null;
      if (!this.fits(record)) return null;
      const byPlane = record.frames[record.at];
      const out = new Map();
      let isWhole = true;
      for (const [plane, [frame]] of byPlane) {
        if (there.has(plane)) continue;
        const one = this.held.get(this._key(record, record.at, frame.index, 0));
        if (one) out.set(plane, one);
        else isWhole = false;
      }
      if (!isWhole) this._want(record, [], 0, around, there);
      return out;
    }

    // ---- what to draw ----

    /** The picture of one tile in a style: a canvas, kept with it. */
    pictureOf(record, one, style) {
      const map = this.colormapOf(record, style);
      const key = [map.id, style.low, style.high, style.below].join();
      if (one.picture && one.picture.key === key) return one.picture.canvas;
      const canvas = (one.picture && one.picture.canvas) || document.createElement("canvas");
      if (!one.picture) {
        Object.assign(canvas, { width: one.width, height: one.height });
        one.bytes += one.values.byteLength;
        this.bytesHeld += one.values.byteLength;
      }
      const ctx = canvas.getContext("2d");
      const pixels = ctx.createImageData(one.width, one.height);
      paint(one.values, style, tableOf(map), new Uint32Array(pixels.data.buffer));
      ctx.putImageData(pixels, 0, 0);
      one.picture = { key, canvas };
      this._trim(one);
      return canvas;
    }

    // Records to draw, each known well enough.
    *_ready(studyUid) {
      this.records(studyUid);
      for (const record of this.all()) {
        if (!record.visible || record.state === "unshown" || record.state === "failed") continue;
        if (record.state === "listed" && record.studyUid === studyUid) this.describe(record);
        if (record.state === "ready" && this.mapOf(record)) yield record;
      }
    }

    // A plane at the image's own place is let through here, also when it names another image there: _isMadeOf decides about those.
    _seriesOf(image) {
      const of = super._seriesOf(image);
      return { ...of, isOfAnother: (plane, away) => away > SAME_MM && of.isOfAnother(plane, away) };
    }

    /**
     * Whether the shown map is of an image at the place of one of its planes. Where a series has several there, as the moments of a 4D scan, it is of the one that its
     * frame names, and of the others that the file was made from, unless they are another map's of the file. series: _framesOf, of the image.
     */
    _isMadeOf(record, plane, { sop, frame }, series) {
      const own = (at) => (record.frames[at].get(plane) || []).map((f) => f.of).filter(Boolean);
      const mine = own(record.at);
      const isIt = (s) => s.sop === sop && s.frame === frame;
      if (!mine.length || mine.some(isIt)) return true;
      if (!series || !mine.some((s) => series.frames.has(`${s.sop}/${s.frame}`))) return true; // of another series, which lies there too
      const image = series.frames.get(`${sop}/${frame}`);
      const isAtItsPlace = mine.some((s) => {
        const { geometry } = series.frames.get(`${s.sop}/${s.frame}`) || {};
        const place = geometry && image && image.geometry && M.toGrid(image.geometry, geometry);
        return !!place && place.away <= SAME_MM;
      });
      if (!isAtItsPlace) return true; // it is where the frame lies, and the one that is named isn't
      return record.named.has(sop) && !mine.some((s) => s.sop === sop) && !record.frames.some((_, at) => at !== record.at && own(at).some(isIt));
    }

    /** The planes that the shown map doesn't have in the volume of a series, which has one image at each place (_leftOf). A Set, or null: none. */
    outsideVolume(record, entry, series, shown = null) {
      const { grid } = record.model;
      const of = this._framesOf(entry, series);
      const left = this._leftOf(of, shown);
      if (!left.size) return null;
      const kept = record.outside;
      if (kept && kept.grid === grid && kept.left === left && kept.at === record.at) return kept.set;
      const there = [...of.frames].filter(([name, image]) => image.geometry && !left.has(name)).map(([, image]) => image);
      const set = new Set();
      for (const plane of record.frames[record.at].keys()) {
        const { geometry } = grid.planes[plane];
        const image = geometry && there.find((i) => (M.toGrid(i.geometry, geometry) || { away: Infinity }).away <= SAME_MM);
        if (image && !this._isMadeOf(record, plane, image, of)) set.add(plane);
      }
      record.outside = { grid, left, at: record.at, set: set.size ? set : null };
      return record.outside.set;
    }

    // Where the shown map is on an image: {plane, matrix} or null.
    _placeOfMap(record, image) {
      const place = this.placeOn(record, image);
      return place && (record.model.grid.kind !== "planes" || !image.geometry || this._isMadeOf(record, place.plane, image, this._framesWith(image.sop))) ? place : null;
    }

    shownFor(studyUid, image) {
      const out = [];
      for (const record of this._ready(studyUid)) {
        if (record.slide || !this._isFor(record, studyUid, image.sop)) continue;
        const place = this._placeOfMap(record, image);
        const frames = place && record.frames[record.at].get(place.plane);
        if (!frames) continue;
        const style = this.styleOf(record);
        const tiles = frames.slice(0, 1).map(({ index }) => this._held(record, record.at, index, 0)).filter(Boolean);
        this._want(record, frames.slice(0, 1), 0, place.plane);
        const { rows, columns } = record.model.grid.planes[place.plane];
        out.push({
          record, map: this.mapOf(record), style, plane: place.plane, matrix: place.matrix, box: { x0: 0, y0: 0, x1: columns, y1: rows },
          tiles: style ? tiles.map((one) => ({ one, step: 1, x: 0, y: 0 })) : [],
        });
      }
      return out;
    }

    /** Resolves once what shownFor gives for the image is read, or can't be. */
    async readyFor(studyUid, image) {
      await Promise.all(this.records(studyUid).filter((r) => r.visible).map((r) => this.describe(r)));
      while (!this.closed && this.shownFor(studyUid, image).some(({ tiles }) => !tiles.length)) await this._change();
    }

    onSlide(studyUid, slide, { view, scale }) {
      const out = [];
      for (const record of this._ready(studyUid)) {
        if (record.studyUid !== studyUid || !record.slide) continue;
        const place = this.placeOnSlide(record, slide);
        if (!place) continue;
        const style = this.styleOf(record);
        const { matrix, plane } = place;
        const size = record.model.grid.planes[plane];
        const box = slides().boxOn(matrix, view, size);
        if (!box) continue;
        const own = scale / Math.hypot(matrix[0], matrix[1]); // pixels of the screen for one of the map's
        const { rows, columns } = record.size;
        const shrink = own >= 1 ? 0 : Math.min(Math.floor(Math.log2(1 / own) + 1e-6), Math.floor(Math.log2(Math.max(rows, columns))));
        const [cx, cy] = [(box.x0 + box.x1 - columns) / 2, (box.y0 + box.y1 - rows) / 2];
        const away = (f) => (f.x - cx) ** 2 + (f.y - cy) ** 2;
        const inView = (record.frames[record.at].get(plane) || []).filter((f) => f.x < box.x1 && f.y < box.y1 && f.x + columns > box.x0 && f.y + rows > box.y0).sort((a, b) => away(a) - away(b));
        const most = Math.floor((MAX_BYTES * 0.4 * 4 ** shrink) / (rows * columns * 4));
        record.slide.isShort = inView.length > most;
        const frames = inView.slice(0, most);
        const tiles = [];
        for (const frame of style ? frames : []) {
          // Until it has come another size of it stands in, if there is one.
          for (const k of [shrink, shrink + 1, shrink - 1, shrink + 2, shrink - 2, shrink + 3, 0]) {
            const one = k >= 0 && this._held(record, record.at, frame.index, k);
            if (!one) continue;
            tiles.push({ one, step: 2 ** k, x: frame.x, y: frame.y });
            break;
          }
        }
        this._want(record, frames, shrink);
        out.push({ record, map: this.mapOf(record), style, plane, matrix, box, step: 2 ** shrink, tiles });
      }
      return out;
    }

    _extentOnSlide(record) {
      const [size] = record.model.grid.planes;
      return { x0: 0, y0: 0, x1: size.columns, y1: size.rows };
    }

    /** The value at a point of a plane, counted in the map's own pixels: null: there is none; undefined: it is being read. */
    valueAt(record, plane, [x, y]) {
      const frames = record.state === "ready" && record.frames[record.at] ? record.frames[record.at].get(plane) : null;
      const { rows, columns } = record.size || {};
      const frame = (frames || []).find((f) => x >= f.x && y >= f.y && x < f.x + columns && y < f.y + rows);
      if (!frame) return null;
      const one = this._held(record, record.at, frame.index, 0);
      if (!one) {
        const { at } = record;
        if (!this._isAsked(record, this._key(record, at, frame.index, 0))) this._ask(record, at, [frame.index], 0).then(() => this._tell(), () => {});
        return undefined;
      }
      const v = one.values[Math.floor(y - frame.y) * columns + Math.floor(x - frame.x)];
      return v === v ? v : null;
    }

    /**
     * The values of the pixels of a plane in a box {x0, y0, x1, y1} whose centre `isIn(x, y)`, without those that have none. undefined: they are being read;
     * null: they don't fit.
     */
    valuesOf(record, plane, { x0, y0, x1, y1 }, isIn) {
      const { rows, columns } = record.size;
      const frames = (record.frames[record.at].get(plane) || []).filter((f) => f.x < x1 && f.y < y1 && f.x + columns > x0 && f.y + rows > y0);
      if (frames.length * rows * columns * 4 > MAX_BYTES / 4) return null;
      const here = frames.map((f) => ({ f, one: this._held(record, record.at, f.index, 0) }));
      const missing = here.filter(({ one }) => !one).map(({ f }) => f.index);
      if (missing.length) {
        const { at } = record;
        const asked = missing.filter((index) => !this._isAsked(record, this._key(record, at, index, 0)));
        if (asked.length) this._ask(record, at, asked, 0).then(() => this._tell(), () => {});
        return undefined;
      }
      const out = [];
      for (const { f, one } of here) {
        for (let y = Math.max(y0, f.y); y < Math.min(y1, f.y + rows); y++) {
          for (let x = Math.max(x0, f.x); x < Math.min(x1, f.x + columns); x++) {
            const v = one.values[(y - f.y) * columns + x - f.x];
            if (v === v && isIn(x + 0.5, y + 0.5)) out.push(v);
          }
        }
      }
      return out;
    }

    // ---- the reader's and the host's ----

    setVisible(ref, visible, by = "code") {
      const record = this.record(typeof ref === "string" ? ref : ref && (ref.parametricMap || ref.segmentation));
      if (!record) return false;
      if (record.visible === !!visible) return true;
      record.visible = !!visible;
      this._tell([{ parametricMap: record.id, what: "visible", by }]);
      return true;
    }

    setMap(id, at, by = "code") {
      const record = this.record(id);
      if (!record || !Number.isInteger(at) || !record.maps[at]) return false;
      if (record.at === at) return true;
      record.at = at;
      record.wanted = null;
      this._tell([{ parametricMap: record.id, what: "properties", by }]);
      return true;
    }

    /** change: {colormap, low, high, opacity, below, smooth}. What can't be is left as it was. `at`: of which map of the file; none: the one that is shown. */
    setStyle(id, change, by = "code", at = undefined) {
      const record = this.record(id);
      const style = record && this.styleOf(record, at);
      if (!style) return false;
      const next = { ...style };
      const { colormap, low = style.low, high = style.high, opacity } = change;
      if (colormap !== undefined && (DV.cmFindColormap(colormap) || (colormap === "file" && record.palette))) next.colormap = colormap;
      if (Number.isFinite(low) && Number.isFinite(high) && low < high) Object.assign(next, { low, high });
      if (Number.isFinite(opacity)) next.opacity = Math.max(0, Math.min(1, opacity));
      for (const key of ["below", "smooth"]) if (typeof change[key] === "boolean") next[key] = change[key];
      record.styles[at === undefined ? record.at : at] = next;
      this._tell([{ parametricMap: record.id, what: "properties", by }]);
      return true;
    }

    /** Back to the range that the map began with. */
    resetRange(id, by = "code") {
      const record = this.record(id);
      const usual = record && record.usual && record.usual[record.at];
      return !!usual && this.setStyle(id, { low: usual[0], high: usual[1] }, by);
    }

    /** Of all maps of its study it alone is shown. */
    showOnly(record, by = "code") {
      for (const other of this.records(record.studyUid)) if (other !== record) this.setVisible(other.id, false, by);
      this.setVisible(record.id, true, by);
    }

    /** One that code made goes; what it was saved as is replaced with the next save. */
    remove(record, by = "code") {
      if (this.isHeld(record)) return false;
      this.removeOwn(record, { isDeleted: true });
      for (const key of [...this.held.keys()]) if (key.startsWith(`${record.id}/`)) this._drop(key);
      this._tell([{ parametricMap: record.id, what: "removed", by }]);
      return true;
    }

    /** The maps on the page are the unsaved work of `name`, who isn't the user any more (study-save.js): none is made or removed. "" ends that. */
    setHeld(name) {
      if (name === this.heldFor) return;
      this.heldFor = name;
      this._tell();
    }

    /** Whether the record is such work. What its maker keeps is nobody's. */
    isHeld(record) {
      return !!this.heldFor && record.isOwn && !record.model.isKeptElsewhere;
    }

    /** Resolves once the range of a map of the file is known; none named: of the one that is shown. */
    async styled(record, at = undefined) {
      // styleOf may ask, and that may fail at once.
      while (!this.closed && record.state === "ready" && !this.styleOf(record, at) && record.state === "ready") await this._change();
    }

    /** The next time that anything is told. */
    told() {
      return this._change();
    }

    /** Where a point of an image is on a map: {plane, at: [x, y] in its own pixels}, or null. */
    placeOf(record, { sop, frame }, point) {
      for (const { studyInstanceUID: uid, metadata, seriesList } of this._entriesFor(record)) {
        for (const series of seriesList) {
          const slide = record.slide && series.slide ? DV.segmentationSlideOfSeries({ studyInstanceUID: uid, metadata }, series) : null;
          if (slide && slide.sops.has(sop)) {
            const { base } = slide;
            const level = slide.levels.find((l) => l.sop === sop) || base;
            const place = this.placeOnSlide(record, slide);
            return place && { plane: place.plane, at: M.apply(place.matrix, [(point[0] * base.columns) / level.columns, (point[1] * base.rows) / level.rows]) };
          }
          if (record.slide || series.slide || !(series.instances || []).some((i) => i.sopInstanceUID === sop)) continue;
          const image = DV.segmentationImageOf(sop, frame, DV.findInstanceMetadataInStudy(metadata, null, sop));
          const place = this.isOnImage(record, uid, image) ? this._placeOfMap(record, image) : null;
          return place && { plane: place.plane, at: M.apply(place.matrix, point) };
        }
      }
      return null;
    }

    _entriesFor(record) {
      const uids = new Set([record.studyUid, ...this._studies.keys()]);
      return [...uids].map((uid) => this.studyStore.getEntry(uid)).filter((e) => e && e.seriesList);
    }

    list(studyUid) {
      const records = studyUid ? this.records(studyUid) : this.all();
      return records.filter((r) => r.state === "ready").map((record) => {
        const style = this.styleOf(record);
        const { on, extension = null, made } = record.model;
        const { study, series } = on || {};
        return {
          id: record.id, title: record.title, on: { study: study || record.studyUid, series: series || "" }, visible: record.visible, shown: record.at,
          extension, saved: !this.needsSave(record), source: made ? made.source : null,
          maps: record.maps.map((map) => ({ name: mapName(record, map), quantity: map.quantity, unit: map.unit, frames: map.frames.length })),
          style: style && { colormap: style.colormap, range: [style.low, style.high], opacity: style.opacity, below: style.below, smooth: style.smooth },
        };
      });
    }

    async goTo(ref, { controller = null, by = "code" } = {}) {
      const record = this.record(ref && (ref.parametricMap || ref.segmentation));
      if (!record || !this.grid) return false;
      await this.describe(record);
      const pane = controller && !controller.destroyed ? controller : this.grid.activeController;
      if (this.closed || record.state !== "ready" || !pane) return false;
      if (record.slide) {
        const isShown = await this._goToOnSlide(record, null, pane);
        if (!isShown || isShown === DV.SEGMENTATION_MOVED_ON) return isShown;
      } else {
        const planes = [...record.frames[record.at].keys()].sort((a, b) => a - b);
        const plane = planes[planes.length >> 1];
        if (plane === undefined) return false;
        if (!(DV.showSegmentInVolume && DV.showSegmentInVolume(pane, record, plane))) {
          const image = this.imageOfPlane(record, plane);
          const isShown = !!image && (await this._showImage(pane, image));
          if (!isShown || isShown === DV.SEGMENTATION_MOVED_ON) return isShown;
        }
      }
      // The one that was asked for, and not another on top of it.
      this.showOnly(record, by);
      return true;
    }
  }

  Object.assign(DV, { ParametricMapStore, mapUnitText: unitText, mapValueText: valueText, mapName });
  if (DV.studyViews) {
    DV.studyViews.register({
      name: "the parametric maps",
      shows: ["#maps-list", ".viewer-map-bar"],
      replaced: ({ sops }) => DV.parametricMaps && sops && DV.parametricMaps.replaced(sops),
      reread: ({ studyUid }) => DV.parametricMaps && DV.parametricMaps.refresh(studyUid),
    });
  }
  if (typeof module !== "undefined" && module.exports) module.exports = { ParametricMapStore, unitText, valueText, mapName, usualRange, goesBothWays, paint };
})((globalThis.DV = globalThis.DV || {}));

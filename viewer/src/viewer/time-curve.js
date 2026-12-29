/**
 * time-curve.js - the time-intensity curve of the regions on one slice of a scan over time (docs/viewer.md "Scans over time"): the mean of each
 * region at each time point, in the unit that the readout has. `controller.time.curve` is one TimeCurve for each pane. Its chart opens above the
 * time bar's row (time-browse.js), below the image and never over it.
 *
 * A region is a measurement of the reader's, on the one image that it was drawn on. The curve reads the same pixels of the slice's images at the
 * other time points, from the stored values and not from the picture; the regions are outlined there too, with their number in the chart. No
 * measurement is made or changed by it.
 *
 *   canOpen              whether the pane shows a scan over time in 2D
 *   isOpen, toggle()
 *   painted(ctx, drag)   from MeasurementOverlay.render: the context of what the pane shows (null: nothing), and the region being dragged
 *   update()             paints the button and the chart
 *
 * And, for tests:
 *   timeCurveTicks(low, high, count) -> round numbers from low to high, count of them or a few less or more
 *   timeCurveAxis(points) -> {at: [x of each time point], unit}: seconds, percent, or their number where the files say neither
 */
(function (DV) {
"use strict";
const { t, tn } = typeof DVI18n !== "undefined" ? DVI18n : require("./i18n.js");
// In the order in which the regions were drawn; checked for color blindness on the panel's ground (#14181e).
const COLORS = Object.freeze(["#338ced", "#e76624", "#00a888", "#d28e05"]);
const MAX_BYTES = 96 * 1024 * 1024; // of images kept, so that a region that is moved has its curve at once
const MAX_LIVE = 4e6; // pixels in a region x time points: a larger one has its curve once it is dropped
const AT_ONCE = 4;
const PLOT = Object.freeze({ left: 46, right: 20, top: 8, bottom: 20 });
const SVG = "http://www.w3.org/2000/svg";

function timeCurveTicks(low, high, count) {
  const span = high - low;
  if (!(span > 0)) return [low];
  const power = 10 ** Math.floor(Math.log10(span / Math.max(1, count)));
  const within = (step) => Math.floor(high / step + 1e-6) - Math.ceil(low / step - 1e-6) + 1;
  const off = (step) => Math.abs(within(step) - count);
  const step = [10, 5, 2, 1].map((n) => n * power).reduce((best, one) => (off(one) < off(best) ? one : best));
  const out = [];
  for (let i = Math.ceil(low / step - 1e-6); i * step <= high + step * 1e-6; i += 1) out.push(Number((i * step).toPrecision(12)));
  return out;
}

function timeCurveAxis(points) {
  for (const [key, unit] of [["seconds", "s"], ["percent", "%"]]) {
    if (points.every((p) => p[key] !== null)) return { at: points.map((p) => p[key]), unit };
  }
  return { at: points.map((_, i) => i + 1), unit: "" };
}

class TimeCurve {
  constructor(time, el) {
    this.time = time;
    this.controller = time.controller;
    this.isOpen = false;
    this.slice = null; // {scan, k, regions: Map(id -> {slot, shape, means: [mean or undefined by time point]}), failed: Set(t)}
    this.running = 0;
    this.hover = null;
    const find = (name) => el.querySelector(name);
    this.button = find(".time-curve-toggle");
    this.panel = find(".time-curve");
    this.title = find(".time-curve-title");
    this.items = find(".time-curve-items");
    this.note = find(".time-curve-note");
    this.hint = find(".time-curve-hint");
    this.plot = find(".time-curve-plot");
    this.svg = find(".time-curve-plot svg");
    this.tip = find(".time-curve-tip");
    this.table = find(".time-curve-table");
    this.button.addEventListener("click", () => this.toggle());
    find(".time-curve-draw").addEventListener("click", () => {
      this.controller.toggleMeasureTool("ellipse");
      this.update();
    });
    this.plot.addEventListener("pointermove", (event) => {
      this.hover = this._nearest(event);
      if (event.buttons & 1) this._goTo(this.hover);
      this._paint();
    });
    this.plot.addEventListener("pointerleave", () => {
      this.hover = null;
      this._paint();
    });
    this.plot.addEventListener("pointerdown", (event) => {
      if (event.button === 0) this._goTo(this._nearest(event));
    });
    if (typeof ResizeObserver !== "undefined") {
      this.sized = new ResizeObserver(() => this._paint());
      this.sized.observe(this.plot);
    }
  }

  destroy() {
    if (this.sized) this.sized.disconnect();
    this.slice = null;
    if (this.marks) this.marks.remove();
  }

  // Images have other content, or came after all: nothing that was read before stays.
  forget() {
    if (!this.slice) return;
    this.slice = null;
    this.table.replaceChildren();
    this.update();
  }

  get canOpen() {
    return this.time.steps && !!this.controller.measureOverlay && !!DV.SegmentValues;
  }

  // Whether the reader can draw a region: the host may have hidden the tools.
  get _canDraw() {
    const c = this.controller;
    return ["measure", "measure-ellipse"].every((id) => !DV.viewerConfig || !DV.viewerConfig.toolOff(id)) && c.isMeasureToolAvailable();
  }

  toggle() {
    this.isOpen = !this.isOpen;
    this.hover = null;
    this.time.update();
    this.controller._renderMeasurements();
  }

  _store() {
    const overlay = this.controller.measureOverlay;
    return overlay ? overlay.store() : null;
  }

  // The regions on any time point's image of the slice, as they were drawn.
  _records(scan, k) {
    const store = this._store();
    const study = this.controller.studyEntry.studyInstanceUID;
    const out = new Map();
    for (let point = 0; store && point < scan.points.length; point += 1) {
      const image = scan.image(point, k);
      if (!image) continue;
      for (const record of store.forImage(study, image.sop, image.frame)) if (record.space !== "slide" && DVMeasurements.isRoi(record.type)) out.set(record.id, record); // eslint-disable-line no-undef
    }
    return [...out.values()];
  }

  painted(ctx, drag = null) {
    this.ctx = ctx;
    this.drag = drag;
    this.update();
  }

  update() {
    const can = this.canOpen;
    this.button.hidden = !can;
    this.button.setAttribute("aria-pressed", String(can && this.isOpen));
    const isShown = can && this.isOpen;
    if (this.panel.hidden === isShown) this.panel.hidden = !isShown;
    const { scan } = this.time;
    const at = isShown ? this.time.place(scan) : null;
    if (!at) {
      this.slice = null;
      this._paintMarks(null);
      return;
    }
    if (!this.slice || this.slice.scan !== scan || this.slice.k !== at.k) this.slice = { scan, k: at.k, regions: new Map(), failed: new Set() };
    this.point = at.t;
    this._takeRegions();
    this._read();
    this._paint();
    this._paintMarks(this.ctx);
  }

  _takeRegions() {
    const { slice, drag } = this;
    const records = this._records(slice.scan, slice.k);
    this.left = Math.max(0, records.length - COLORS.length);
    const shown = records.slice(0, COLORS.length);
    for (const id of slice.regions.keys()) if (!shown.some((r) => r.id === id)) slice.regions.delete(id);
    for (const stored of shown) {
      const known = slice.regions.get(stored.id);
      let record = drag && drag.id === stored.id ? drag : stored;
      if (record === drag && known && this._sizeOf(record) * slice.scan.points.length > MAX_LIVE) record = known.record;
      const shape = JSON.stringify([record.type, record.points]);
      if (known && known.shape === shape) {
        known.record = record;
        continue;
      }
      const used = new Set([...slice.regions.values()].map((r) => r.slot));
      const slot = known ? known.slot : COLORS.findIndex((_, i) => !used.has(i));
      slice.regions.set(stored.id, { slot, record, shape, means: [] });
    }
  }

  _sizeOf({ points }) {
    const [xs, ys] = [0, 1].map((i) => points.map((p) => p[i]));
    return (Math.max(...xs) - Math.min(...xs)) * (Math.max(...ys) - Math.min(...ys));
  }

  _metadata(image) {
    return DV.findInstanceMetadataInStudy(this.controller.studyEntry.metadata, null, image.sop) || {};
  }

  _keyOf(image) {
    const mark = typeof DV.contentMark === "function" ? DV.contentMark(this.controller.studyEntry.studyInstanceUID, image.series.seriesInstanceUID, image.sop) : "";
    return `${mark}${image.sop}/${image.frame}`;
  }

  // ---- The values ----

  // The next time point that a region has no value of, from the shown one on.
  _next(slice, busy) {
    const count = slice.scan.points.length;
    for (let away = 0; away < count; away += 1) {
      const point = (this.point + away) % count;
      if (busy.has(point) || slice.failed.has(point) || !slice.scan.image(point, slice.k)) continue;
      if ([...slice.regions.values()].some((region) => region.means[point] === undefined)) return point;
    }
    return -1;
  }

  _read() {
    const { slice } = this;
    const { source } = this.controller;
    if (!slice.regions.size || !source) return;
    if (!this.values || this.source !== source) {
      this.source = source;
      this.values = new DV.SegmentValues({ ask: (action, payload) => source.wsRequest(action, payload), limit: MAX_BYTES });
    }
    // What is here already: a region that is being dragged has its curve in the same picture.
    slice.scan.points.forEach((_, point) => {
      const image = slice.scan.image(point, slice.k);
      const held = image && this.values.held.get(this._keyOf(image));
      if (held) this._sample(slice, point, image, held);
    });
    if (!slice.busy) slice.busy = new Set();
    const work = async () => {
      for (let point = this._next(slice, slice.busy); point >= 0 && this.slice === slice; point = this._next(slice, slice.busy)) {
        const image = slice.scan.image(point, slice.k);
        slice.busy.add(point);
        try {
          this._sample(slice, point, image, await this.values.imageOf(this.controller.studyEntry, image, this._keyOf(image)));
        } catch (error) {
          console.warn("[time curve] an image could not be read", error);
          slice.failed.add(point);
        }
        slice.busy.delete(point);
        this._later();
      }
    };
    while (slice.busy.size < AT_ONCE && this._next(slice, slice.busy) >= 0) work();
  }

  _sample(slice, point, image, { samples, slope, intercept, width, height }) {
    const metadata = this._metadata(image);
    const { factor } = DV.pixelUnit(metadata, metadata.Modality);
    for (const region of slice.regions.values()) {
      if (region.means[point] !== undefined) continue;
      const { type, points } = region.record;
      const raw = DVMeasurements.sampleImageRoi(type, points, { // eslint-disable-line no-undef
        imageWidth: Number(metadata.Columns), imageHeight: Number(metadata.Rows), texWidth: width, texHeight: height,
        read: (x, y, w, h) => {
          const out = new Float32Array(w * h);
          for (let row = 0; row < h; row += 1) out.set(samples.subarray((y + row) * width + x, (y + row) * width + x + w), row * w);
          return out;
        },
      });
      const stats = DVMeasurements.computeStats(raw); // eslint-disable-line no-undef
      region.means[point] = stats ? (stats.mean * slope + intercept) * factor : null; // null: it is off the image
    }
  }

  _later() {
    if (this.waiting) return;
    this.waiting = true;
    this.controller.win.requestAnimationFrame(() => {
      this.waiting = false;
      if (this.slice) this._paint();
    });
  }

  // ---- The chart ----

  _regions() {
    return this.slice ? [...this.slice.regions.values()].sort((a, b) => a.slot - b.slot) : [];
  }

  _unit() {
    const { scan, k } = this.slice;
    const image = scan.image(this.point, k);
    const metadata = image ? this._metadata(image) : {};
    const { unit, digits = 0 } = DV.pixelUnit(metadata, metadata.Modality);
    return { unit, digits };
  }

  _text(value, digits) {
    return value.toFixed(digits || (Math.abs(value) < 10 ? 2 : Math.abs(value) < 100 ? 1 : 0));
  }

  _paint() {
    const { slice } = this;
    if (!slice || this.panel.hidden) return;
    const regions = this._regions();
    const isEmpty = !regions.length;
    this.hint.hidden = !isEmpty;
    this.plot.hidden = isEmpty;
    this.items.hidden = isEmpty;
    this.panel.querySelector(".time-curve-draw").hidden = !this._canDraw || this.controller.viewerToolMode === "measure-ellipse";
    const { unit, digits } = this._unit();
    this.title.textContent = unit ? t("Mean of each region over time, {unit}", { unit }) : t("Mean of each region over time");
    const count = slice.scan.points.length;
    const read = slice.scan.points.filter((_, i) => slice.failed.has(i) || !slice.scan.image(i, slice.k) || regions.every((r) => r.means[i] !== undefined)).length;
    this.note.textContent = isEmpty ? ""
      : read < count ? t("Reading {index}/{count}\u2026", { index: read, count })
        : slice.failed.size ? tn("{n} image could not be read", "{n} images could not be read", slice.failed.size)
          : this.left ? t("The first {count} regions", { count: COLORS.length }) : "";
    this.note.hidden = !this.note.textContent;
    this._paintItems(regions, digits);
    if (isEmpty) return;
    this._paintPlot(regions, digits);
    if (read === count) this._paintTable(regions, digits, unit);
  }

  // The legend: number, name, and the value at the time point that is shown.
  _paintItems(regions, digits) {
    const doc = this.items.ownerDocument;
    const { TOOLS } = DVMeasurements; // eslint-disable-line no-undef
    this.items.replaceChildren(...regions.map(({ slot, record, means }) => {
      const item = doc.createElement("span");
      item.className = "time-curve-item";
      const badge = doc.createElement("span");
      badge.className = "time-curve-badge";
      badge.style.borderColor = COLORS[slot];
      badge.textContent = String(slot + 1);
      const value = doc.createElement("b");
      const mean = means[this.point];
      value.textContent = Number.isFinite(mean) ? this._text(mean, digits) : "\u2013";
      item.append(badge, ` ${TOOLS[record.type].label} `, value);
      return item;
    }));
  }

  _scales(regions) {
    const width = this.plot.clientWidth;
    const height = this.plot.clientHeight;
    const axis = timeCurveAxis(this.slice.scan.points);
    const [first, last] = [axis.at[0], axis.at[axis.at.length - 1]];
    const all = regions.flatMap((r) => r.means.filter(Number.isFinite));
    let [low, high] = all.length ? [Math.min(...all), Math.max(...all)] : [0, 1];
    if (high - low < 1e-6) [low, high] = [low - 1, high + 1];
    const pad = (high - low) * 0.06;
    [low, high] = [low - pad, high + pad];
    return {
      width, height, axis, low, high,
      x: (v) => PLOT.left + ((v - first) / (last - first || 1)) * Math.max(1, width - PLOT.left - PLOT.right),
      y: (v) => PLOT.top + ((high - v) / (high - low)) * Math.max(1, height - PLOT.top - PLOT.bottom),
    };
  }

  _nearest(event) {
    const regions = this._regions();
    if (!regions.length) return null;
    const { axis, x } = this._scales(regions);
    const at = event.clientX - this.plot.getBoundingClientRect().left;
    let best = null;
    axis.at.forEach((v, i) => {
      if (this.slice.scan.image(i, this.slice.k) && (best === null || Math.abs(x(v) - at) < Math.abs(x(axis.at[best]) - at))) best = i;
    });
    return best;
  }

  _goTo(point) {
    if (point === null || !this.slice || point === this.point) return;
    if (this.controller.playbackTimer) this.controller.stopMultiframePlayback();
    this.time.goTo(point, this.slice.k);
  }

  _paintPlot(regions, digits) {
    const s = this._scales(regions);
    if (!(s.width > 0) || !(s.height > 0)) return;
    const doc = this.svg.ownerDocument;
    const make = (name, attributes, text) => {
      const el = doc.createElementNS(SVG, name);
      for (const [key, value] of Object.entries(attributes)) el.setAttribute(key, String(value));
      if (text !== undefined) el.textContent = text;
      return el;
    };
    const { axis } = s;
    const [bottom, right] = [s.height - PLOT.bottom, s.width - PLOT.right];
    const out = [];
    const ticks = timeCurveTicks(s.low, s.high, 3);
    const step = ticks.length > 1 ? ticks[1] - ticks[0] : 1;
    const decimals = Math.min(4, Math.max(0, -Math.floor(Math.log10(step) + 1e-9)));
    for (const v of ticks) {
      out.push(make("line", { class: "time-curve-grid", x1: PLOT.left, x2: right, y1: s.y(v), y2: s.y(v) }));
      out.push(make("text", { class: "time-curve-label", x: PLOT.left - 6, y: s.y(v) + 4, "text-anchor": "end" }, v.toFixed(decimals)));
    }
    const last = axis.at[axis.at.length - 1];
    const times = timeCurveTicks(axis.at[0], last, Math.max(2, Math.floor((right - PLOT.left) / 80))).filter((v) => axis.unit || Number.isInteger(v));
    for (const v of times) out.push(make("text", { class: "time-curve-label", x: s.x(v), y: s.height - 5, "text-anchor": "middle" }, `${v}${axis.unit === "%" ? "%" : axis.unit ? ` ${axis.unit}` : ""}`));
    const line = (point, name) => make("line", { class: name, x1: s.x(axis.at[point]), x2: s.x(axis.at[point]), y1: PLOT.top, y2: bottom });
    if (this.hover !== null && this.hover < axis.at.length) out.push(line(this.hover, "time-curve-hover"));
    out.push(line(this.point, "time-curve-now"));
    const ends = [];
    for (const { slot, means } of regions) {
      let path = "";
      let isOn = false;
      axis.at.forEach((v, i) => {
        const mean = means[i];
        if (!Number.isFinite(mean)) {
          // One still to be read or that isn't there: the line has a gap.
          isOn = false;
          return;
        }
        path += `${isOn ? "L" : "M"}${s.x(v).toFixed(1)} ${s.y(mean).toFixed(1)}`;
        isOn = true;
      });
      if (path) out.push(make("path", { class: "time-curve-line", d: path, stroke: COLORS[slot] }));
      const dots = axis.at.length <= 12 ? axis.at.map((_, i) => i) : [this.point, this.hover];
      for (const i of new Set(dots)) if (i !== null && Number.isFinite(means[i])) out.push(make("circle", { class: "time-curve-dot", cx: s.x(axis.at[i]), cy: s.y(means[i]), r: i === this.point || i === this.hover ? 5 : 4, fill: COLORS[slot] }));
      const end = means.findLastIndex(Number.isFinite);
      if (end >= 0) ends.push({ slot, x: s.x(axis.at[end]) + 9, y: s.y(means[end]) + 4 });
    }
    ends.sort((a, b) => a.y - b.y).forEach((end, i) => {
      if (i && end.y < ends[i - 1].y + 12) end.y = ends[i - 1].y + 12;
      out.push(make("text", { class: "time-curve-end", x: end.x, y: end.y }, String(end.slot + 1)));
    });
    this.svg.setAttribute("viewBox", `0 0 ${s.width} ${s.height}`);
    this.svg.setAttribute("aria-label", this.title.textContent);
    this.svg.replaceChildren(...out);
    this._paintTip(regions, digits, s);
  }

  _paintTip(regions, digits, s) {
    const point = this.hover;
    this.tip.hidden = point === null || point >= s.axis.at.length;
    if (this.tip.hidden) return;
    const { points } = this.slice.scan;
    const rows = regions.map(({ slot, means }) => `${slot + 1}: ${Number.isFinite(means[point]) ? this._text(means[point], digits) : "\u2013"}`);
    this.tip.textContent = [this.time.text(this.slice.scan, point) || `${point + 1}/${points.length}`, ...rows].join("\n");
    const x = s.x(s.axis.at[point]);
    const isLeft = x > s.width / 2;
    this.tip.style.left = isLeft ? "" : `${x + 10}px`;
    this.tip.style.right = isLeft ? `${s.width - x + 10}px` : "";
  }

  // The same numbers for a screen reader.
  _paintTable(regions, digits, unit) {
    const sig = JSON.stringify([unit, regions.map((r) => [r.slot, r.means])]);
    if (this.tableSig === sig) return;
    this.tableSig = sig;
    const doc = this.table.ownerDocument;
    const row = (name, cells) => {
      const tr = doc.createElement("tr");
      tr.append(...cells.map((text) => Object.assign(doc.createElement(name), { textContent: text })));
      return tr;
    };
    this.table.replaceChildren(
      row("th", [this.time.word(this.slice.scan), ...regions.map((r) => String(r.slot + 1))]),
      ...this.slice.scan.points.map((_, i) => row("td", [this.time.text(this.slice.scan, i), ...regions.map((r) => (Number.isFinite(r.means[i]) ? this._text(r.means[i], digits) : "\u2013"))])),
    );
  }

  // ---- On the image ----

  // Each region's number, and its outline where the shown image isn't the one that it was drawn on.
  _paintMarks(ctx) {
    const regions = ctx && ctx.mode === "2d" ? this._regions() : [];
    if (!regions.length) {
      if (this.marks) this.marks.replaceChildren();
      return;
    }
    const overlay = this.controller.measureOverlay;
    const doc = overlay.doc;
    if (!this.marks) {
      this.marks = doc.createElementNS(SVG, "svg");
      this.marks.setAttribute("class", "time-regions");
      this.marks.setAttribute("aria-hidden", "true");
      overlay.svg.before(this.marks);
    }
    const own = new Set(overlay.visibleRecords(ctx).map((r) => r.id));
    const { shapePolylines } = DVMeasurements; // eslint-disable-line no-undef
    const out = [];
    for (const { slot, record } of regions) {
      const outline = shapePolylines(record.type, record.points).flatMap(({ pts }) => pts.map(ctx.projection.toScreen));
      if (!outline.length) continue;
      if (!own.has(record.id)) {
        const shape = doc.createElementNS(SVG, "polygon");
        shape.setAttribute("points", outline.map((p) => p.map((v) => v.toFixed(1)).join(",")).join(" "));
        shape.setAttribute("stroke", COLORS[slot]);
        out.push(shape);
      }
      const [x, y] = outline.reduce((best, p) => (p[0] < best[0] ? p : best));
      const text = doc.createElementNS(SVG, "text");
      text.setAttribute("x", (x - 6).toFixed(1));
      text.setAttribute("y", (y + 4).toFixed(1));
      text.textContent = String(slot + 1);
      out.push(text);
    }
    this.marks.replaceChildren(...out);
  }
}

if (DV.studyViews) {
  const forget = ({ grid, studyUid }) => DV.eachPane(grid.controllers, "the curves over time", (c) => {
    if (c.time && c.time.curve && c.studyEntry && c.studyEntry.studyInstanceUID === studyUid) c.time.curve.forget();
  });
  DV.studyViews.register({ name: "the curves over time", shows: [".time-bar"], replaced: forget, reread: forget });
}

Object.assign(DV, { TimeCurve, timeCurveTicks, timeCurveAxis });
if (typeof module !== "undefined" && module.exports) module.exports = { TimeCurve, timeCurveTicks, timeCurveAxis };
})((globalThis.DV = globalThis.DV || {}));

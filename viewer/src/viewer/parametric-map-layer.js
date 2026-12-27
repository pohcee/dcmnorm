/**
 * Parametric maps on a pane: drawn in the canvas of the segments and under them (segmentation-layer.js calls this), their colour bars, and their values under the
 * pointer.
 *
 *   DV.drawMaps(ctx, items, {toScreen, image, clip})   items: ParametricMapStore.shownFor's or onSlide's -> whether anything was drawn
 *   DV.drawMapScales(ctx, items, {width, height})      the scales of what is drawn, into a picture that is saved: at the right, as on the pane -> whether any
 *   new DV.PaneMaps(controller)
 *     update(parts)            what is shown now: [{maps, toScreen, image, clip}] (in an MPR [{maps, valuesAt}], valuesAt([x, y]) of the pane -> the maps, each
 *                              with its `value` there; in 3D [{maps}]); the bars follow it
 *     textAt(clientX, clientY)   " ADC 1.24 µm²/ms" of each map there, "" outside of them all
 *     key(event)               H, [ and ]: hides and shows, or steps the opacity -> whether it was one of these
 *
 * A pixel of a map is one block of one colour, at every zoom, unless "Smooth" is on: what is between two values isn't measured. The bar is the scale:
 * the colours, the two ends in the map's own unit, and the unit, always. Dragging it is what dragging the window is for an image: across for the
 * width, up and down for the level; a wheel on it is the opacity, a click opens the map in the sidebar.
 */
(function (DV) {
  "use strict";
  const { t } = typeof DVI18n !== "undefined" ? DVI18n : require("./i18n.js");
  const M = typeof DVSegmentationModel !== "undefined" ? DVSegmentationModel : require("./segmentation-model.js");
  const CLICK = 4; // px: less than this is no drag

  const multiply = (m, n) => [
    m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1],
    m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
    m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5],
  ];

  // The tiles in view as one picture, so that no seam shows between them: {canvas, x, y, step}.
  function together(store, { record, style, box, step, tiles }) {
    const [x, y] = [Math.floor(box.x0 / step) * step, Math.floor(box.y0 / step) * step];
    const canvas = document.createElement("canvas");
    canvas.width = Math.ceil((box.x1 - x) / step) + 1;
    canvas.height = Math.ceil((box.y1 - y) / step) + 1;
    const ctx = canvas.getContext("2d");
    ctx.imageSmoothingEnabled = false;
    for (const { one, step: own, x: tx, y: ty } of tiles) ctx.drawImage(store.pictureOf(record, one, style), (tx - x) / step, (ty - y) / step, (one.width * own) / step, (one.height * own) / step);
    return { canvas, x, y, step };
  }

  function drawMaps(ctx, items, { toScreen, image, clip = null }) {
    const store = DV.parametricMaps;
    const base = ctx.getTransform();
    const unit = [base.a, base.b, base.c, base.d, base.e, base.f];
    let any = false;
    for (const item of items) {
      const { record, style, matrix, box, tiles } = item;
      if (!style || !tiles.length || style.opacity <= 0) continue;
      const total = multiply(unit, multiply(toScreen, M.invert(matrix)));
      const { canvas, x, y, step } = item.step ? together(store, item) : { canvas: store.pictureOf(record, tiles[0].one, style), ...tiles[0] };
      const scale = Math.min(Math.hypot(total[0], total[1]), Math.hypot(total[2], total[3])) * step;
      ctx.save();
      DV.clipToImage(ctx, { clip, image, toScreen });
      ctx.setTransform(...total);
      ctx.beginPath();
      ctx.rect(0, 0, item.step ? record.model.grid.planes[item.plane].columns : box.x1, item.step ? record.model.grid.planes[item.plane].rows : box.y1);
      ctx.clip();
      ctx.globalAlpha *= style.opacity;
      ctx.imageSmoothingEnabled = style.smooth || scale < 1;
      ctx.drawImage(canvas, x, y, canvas.width * step, canvas.height * step);
      ctx.restore();
      any = true;
    }
    return any;
  }

  /** What a scale says: {top, bottom, unit}. */
  const scaleOf = ({ map, style: { low, high } }) => ({ top: DV.mapValueText(high, high - low, 100), bottom: DV.mapValueText(low, high - low, 100), unit: DV.mapUnitText(map) });

  function drawMapScales(ctx, items, { width, height }) {
    const size = Math.max(9, Math.round(height / 64));
    const tall = Math.min(0.9 * height, Math.max(60, Math.min(110 * (size / 9), 0.24 * height)));
    let right = width - size;
    ctx.save();
    Object.assign(ctx, { font: `${size}px sans-serif`, textAlign: "center", textBaseline: "top", lineJoin: "round", lineWidth: Math.max(2, size / 4), strokeStyle: "#000", globalAlpha: 1 });
    for (const item of items) {
      if (!item.style || item.style.opacity <= 0) continue;
      const { top, bottom, unit } = scaleOf(item);
      const wide = Math.max(size, ...[top, bottom, unit].map((s) => ctx.measureText(s).width));
      const x = right - wide / 2;
      const y = (height - tall) / 2;
      const say = (words, at, color) => {
        ctx.strokeText(words, x, at);
        ctx.fillStyle = color;
        ctx.fillText(words, x, at);
      };
      const line = size * 1.1;
      say(top, y, "#fff");
      const [from, to] = [y + line + 1, y + tall - 2 * line - 1];
      const table = DV.cmBuildLookupTable(DV.parametricMaps.colormapOf(item.record, item.style));
      const colors = ctx.createLinearGradient(0, to, 0, from);
      for (let i = 0; i < 256; i += 5) colors.addColorStop(i / 255, `rgb(${table[4 * i]}, ${table[4 * i + 1]}, ${table[4 * i + 2]})`);
      const bar = size * 0.7;
      ctx.fillStyle = "#fff";
      ctx.fillRect(x - bar / 2 - 1, from - 1, bar + 2, to - from + 2);
      ctx.fillStyle = colors;
      ctx.fillRect(x - bar / 2, from, bar, to - from);
      say(bottom, to + 2, "#fff");
      say(unit, to + 2 + line, "#c9d1d9");
      right -= wide + size;
    }
    ctx.restore();
    return right < width - size;
  }

  class PaneMaps {
    constructor(controller) {
      this.c = controller;
      this.parts = [];
      this.bars = new Map(); // record id -> the bar
      this.pointer = null;
      this.hidden = []; // by H, to be shown again
    }

    get store() {
      return DV.parametricMaps || null;
    }

    _area() {
      return this.c.$root.find(".viewport-area")[0];
    }

    destroy() {
      for (const bar of this.bars.values()) bar.remove();
      this.bars.clear();
      this.parts = [];
    }

    /** record id -> an item of it. Tiles of a pane can have one map many times. */
    shown() {
      return new Map(this.parts.flatMap(({ maps }) => maps.filter((item) => item.style).map((item) => [item.record.id, item])));
    }

    update(parts) {
      this.parts = parts.filter((p) => p.maps.length);
      const shown = this.shown();
      for (const [id, bar] of this.bars) {
        if (shown.has(id)) continue;
        bar.remove();
        this.bars.delete(id);
      }
      let n = 0;
      for (const [id, item] of shown) this._bar(id, item, n++);
      if (this.isWaiting && this.pointer) {
        this.isWaiting = false;
        this.c._updatePixelProbe(...this.pointer);
      }
    }

    // ---- the bars ----

    _bar(id, { record, map, style }, n) {
      let bar = this.bars.get(id);
      if (!bar) {
        const doc = this._area().ownerDocument;
        bar = doc.createElement("button");
        bar.type = "button";
        bar.className = "fusion-colorbar viewer-map-bar";
        for (const part of ["high", "ramp", "low", "unit"]) bar.appendChild(Object.assign(doc.createElement("span"), { className: `fusion-colorbar-${part}` }));
        this._wire(bar, id);
        this._area().appendChild(bar);
        this.bars.set(id, bar);
      }
      const { low, high } = style;
      const colors = this.store.colormapOf(record, style);
      const unit = DV.mapUnitText(map);
      const key = [record.at, colors.id, low, high, unit, n].join("|");
      if (bar._key === key) return;
      bar._key = key;
      bar.style.setProperty("--map-bar", n);
      const { top: to, bottom: from } = scaleOf({ map, style });
      const [top, ramp, bottom, under] = bar.children;
      top.textContent = to;
      ramp.style.background = DV.cmCssGradient(colors, colors.id === "file" ? 64 : 16);
      bottom.textContent = from;
      under.textContent = unit;
      const scale = t("{name}: {low} to {high} {unit}", { name: DV.mapName(record, map), low: from, high: to, unit });
      bar.title = `${scale}\n${t("Drag: range. Wheel: opacity. Click: settings")}`;
      bar.setAttribute("aria-label", t("{scale}. Open the settings of the map", { scale }));
    }

    _wire(bar, id) {
      const stop = (event) => event.stopPropagation(); // not the tool of the pane under it
      let from = null;
      bar.addEventListener("mousedown", stop);
      bar.addEventListener("pointerdown", (event) => {
        stop(event);
        if (event.button !== 0) return;
        const style = this.store && this.store.record(id) && this.store.styleOf(this.store.record(id));
        if (!style) return;
        from = { x: event.clientX, y: event.clientY, low: style.low, width: style.high - style.low, isDrag: false };
        bar.setPointerCapture(event.pointerId);
      });
      bar.addEventListener("pointermove", (event) => {
        if (!from) return;
        const [dx, dy] = [event.clientX - from.x, event.clientY - from.y];
        if (!from.isDrag && Math.hypot(dx, dy) < CLICK) return;
        from.isDrag = true;
        const { low, width } = DV.fsnDragWindow(from, dx, dy);
        this.store.setStyle(id, { low, high: low + width }, "reader");
      });
      const end = () => {
        bar._dragged = !!from && from.isDrag;
        from = null;
      };
      bar.addEventListener("pointerup", end);
      bar.addEventListener("pointercancel", end);
      bar.addEventListener("click", (event) => {
        stop(event);
        const wasDrag = bar._dragged && event.detail > 0;
        bar._dragged = false;
        if (!wasDrag && DV.parametricMapPanel) DV.parametricMapPanel.show(id);
      });
      bar.addEventListener("wheel", (event) => {
        event.preventDefault();
        stop(event);
        if (event.deltaY) this._step([id], event.deltaY < 0 ? 0.05 : -0.05);
      }, { passive: false });
    }

    _step(ids, by) {
      for (const id of ids) {
        const style = this.store.styleOf(this.store.record(id));
        if (style) this.store.setStyle(id, { opacity: Math.round((style.opacity + by) * 100) / 100 }, "reader");
      }
    }

    key(event) {
      if (!this.store || event.ctrlKey || event.metaKey || event.altKey) return false;
      const ids = [...new Set(this.parts.flatMap((p) => p.maps.map((m) => m.record.id)))];
      if ((event.key === "h" || event.key === "H") && !event.shiftKey) {
        const again = ids.length ? [] : this.hidden.filter((id) => this.store.record(id));
        if (!ids.length && !again.length) return false;
        this.hidden = ids;
        for (const id of ids) this.store.setVisible(id, false, "reader");
        for (const id of again) this.store.setVisible(id, true, "reader");
        return true;
      }
      if ((event.key === "]" || event.key === "[") && ids.length) {
        this._step(ids, event.key === "]" ? 0.1 : -0.1);
        return true;
      }
      return false;
    }

    // ---- under the pointer ----

    textAt(clientX, clientY) {
      this.pointer = [clientX, clientY];
      if (!this.store || !this.parts.length) return "";
      const { x, y } = DV.ownPoint({ clientX, clientY }, this.c.doc);
      const rect = DV.ownRect(this._area());
      const at = [x - rect.left, y - rect.top];
      const said = [];
      for (const part of this.parts) {
        const { maps, toScreen, image, clip, valuesAt } = part;
        if (valuesAt) for (const { record, map, style, value } of valuesAt(at)) if (value !== null) said.push(this.say(record, map, style, value));
        if (!toScreen) continue;
        if (clip && !(at[0] >= clip.x && at[1] >= clip.y && at[0] < clip.x + clip.w && at[1] < clip.y + clip.h)) continue;
        const p = M.apply(M.invert(toScreen), at);
        if (p[0] < 0 || p[1] < 0 || p[0] >= image.columns || p[1] >= image.rows) continue;
        for (const { record, map, style, plane, matrix } of maps) {
          const q = M.apply(matrix, p);
          const { rows, columns } = record.model.grid.planes[plane];
          if (style && q[0] >= 0 && q[1] >= 0 && q[0] < columns && q[1] < rows) said.push(this.say(record, map, style, this.store.valueAt(record, plane, q)));
        }
      }
      return said.join(" · ");
    }

    say(record, map, style, value) {
      const name = DV.mapName(record, map);
      if (value === undefined) {
        this.isWaiting = true;
        return `${name} …`;
      }
      if (value === null) return t("{name}: no value", { name });
      return `${name} ${DV.mapValueText(value, style.high - style.low)} ${DV.mapUnitText(map)}`;
    }

    leave() {
      this.pointer = null;
      this.isWaiting = false;
    }
  }

  Object.assign(DV, { drawMaps, drawMapScales, PaneMaps });
  if (typeof module !== "undefined" && module.exports) module.exports = { drawMaps, PaneMaps };
})((globalThis.DV = globalThis.DV || {}));

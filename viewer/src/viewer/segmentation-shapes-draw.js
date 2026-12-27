/**
 * The shapes of slide annotations (segmentation-shapes.js) on the canvas of the segments, and what the file says of the one under the pointer.
 *
 *   DV.drawShapes(ctx, item, {toScreen, area, style}) -> whether anything was drawn     item: {shapes, matrix} of SegmentationStore.onSlide
 *   new DV.ShapeTip(controller)     .update(items, toScreen), .destroy()
 *   DV.shapeValue({value, unit})    "12.5 µm²"
 *
 * Shapes are drawn from their own points. One that is smaller than 3 px on the screen is a dot; where there are more points than can be drawn in
 * time, larger ones are too, the smallest first. The dots are pixels that are set, so that half a million of them don't hold up a move of the slide.
 */
(function (DV) {
  "use strict";
  const M = typeof DVSegmentationModel !== "undefined" ? DVSegmentationModel : require("./segmentation-model.js");
  const S = typeof DVSegmentationShapes !== "undefined" ? DVSegmentationShapes : require("./segmentation-shapes.js");

  const LEAST_PX = 3;
  const MAX_POINTS = 200000; // of lines, in one picture
  const MAX_ROUND = 4000; // points of a group in view that are drawn round
  const NEAR_PX = 4;

  const multiply = (m, n) => [
    m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1],
    m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
    m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5],
  ];

  function boxOnScreen(place, { width, height }, room) {
    const back = M.invert(place);
    const points = [[-room, -room], [width + room, -room], [-room, height + room], [width + room, height + room]].map((p) => M.apply(back, p));
    const of = (k, pick) => pick(...points.map((p) => p[k]));
    return [of(0, Math.min), of(1, Math.min), of(0, Math.max), of(1, Math.max)];
  }

  /** From which size on, in px, shapes are drawn as lines: LEAST_PX, or more where there are too many. */
  function leastSize(model, segments, box, scale) {
    const points = new Float64Array(32); // by the size's power of two
    for (const s of segments) {
      if (s.shape === "POINT") continue;
      model.eachIn(s.slot, box, (id, b, at) => {
        const size = Math.max(b[at + 2] - b[at], b[at + 3] - b[at + 1]) * scale;
        if (size >= LEAST_PX) points[Math.min(31, Math.floor(Math.log2(size)))] += model.points(s.slot, id).length / 2;
      });
    }
    let sum = 0;
    for (let i = 31; i >= 0; i--) {
      sum += points[i];
      if (sum > MAX_POINTS) return 2 ** (i + 1);
    }
    return LEAST_PX;
  }

  let dots = null; // {canvas, ctx, image, pixels}
  function dotsOf(width, height) {
    if (!dots || dots.canvas.width !== width || dots.canvas.height !== height) {
      const canvas = document.createElement("canvas");
      Object.assign(canvas, { width, height });
      const ctx = canvas.getContext("2d");
      const image = ctx.createImageData(width, height);
      dots = { canvas, ctx, image, pixels: new Uint32Array(image.data.buffer) };
    } else dots.pixels.fill(0);
    return dots;
  }

  function lineOf(path, place, type, given) {
    const { points, isClosed } = S.outlineOf(type, given);
    const n = points.length;
    let turn = 0;
    if (isClosed) for (let i = 0, j = n - 2; i < n; j = i, i += 2) turn += points[j] * points[i + 1] - points[i] * points[j + 1];
    // All the same way round, so that where two lie over each other there is no hole.
    for (let i = 0; i < n; i += 2) {
      const k = turn < 0 ? n - 2 - i : i;
      const [x, y] = [points[k], points[k + 1]];
      path[i ? "lineTo" : "moveTo"](place[0] * x + place[2] * y + place[4], place[1] * x + place[3] * y + place[5]);
    }
    if (isClosed) path.closePath();
  }

  function drawShapes(ctx, { shapes: model, matrix }, { toScreen, area, style }) {
    const place = multiply(toScreen, M.invert(matrix));
    const scale = Math.hypot(place[0], place[1]);
    const box = boxOnScreen(place, area, style.width + 8);
    const segments = model.segments.filter((s) => s.visible && s.opacity > 0 && s.shape);
    if (!segments.length) return false;
    const base = ctx.getTransform();
    const dpr = base.a;
    const least = leastSize(model, segments, box, scale);
    let any = false;
    for (const s of segments) {
      const { slot, shape: type } = s;
      const small = [];
      const rgb = `rgb(${s.color.join()})`;
      const [path, round] = [new Path2D(), new Path2D()];
      let [lines, points] = [0, 0];
      if (type === "POINT") {
        const all = [];
        model.eachIn(slot, box, (id, b, at) => all.push(b[at], b[at + 1]));
        points = all.length / 2;
        for (let i = 0; i < all.length; i += 2) {
          const [x, y] = M.apply(place, [all[i], all[i + 1]]);
          if (points > MAX_ROUND) small.push(x - 1.5, y - 1.5, 3, 3);
          else {
            round.moveTo(x + style.width + 2, y);
            round.arc(x, y, style.width + 2, 0, 2 * Math.PI);
          }
        }
      } else {
        model.eachIn(slot, box, (id, b, at) => {
          const [w, h] = [(b[at + 2] - b[at]) * scale, (b[at + 3] - b[at + 1]) * scale];
          if (Math.max(w, h) >= least) {
            lineOf(path, place, type, model.points(slot, id));
            lines += 1;
            return;
          }
          const [x, y] = M.apply(place, [(b[at] + b[at + 2]) / 2, (b[at + 1] + b[at + 3]) / 2]);
          small.push(x - w / 2, y - h / 2, w, h);
        });
      }
      ctx.save();
      ctx.strokeStyle = ctx.fillStyle = rgb;
      ctx.globalAlpha *= s.opacity;
      const { globalAlpha } = ctx;
      if (small.length) {
        const { width, height } = ctx.canvas;
        const into = dotsOf(width, height);
        const value = ((255 << 24) | (s.color[2] << 16) | (s.color[1] << 8) | s.color[0]) >>> 0;
        for (let i = 0; i < small.length; i += 4) {
          const [x0, y0] = [Math.max(0, Math.round(small[i] * dpr)), Math.max(0, Math.round(small[i + 1] * dpr))];
          const x1 = Math.min(width, x0 + Math.max(1, Math.round(small[i + 2] * dpr)));
          const y1 = Math.min(height, y0 + Math.max(1, Math.round(small[i + 3] * dpr)));
          for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) into.pixels[y * width + x] = value;
        }
        into.ctx.putImageData(into.image, 0, 0);
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.drawImage(into.canvas, 0, 0);
        into.ctx.clearRect(0, 0, width, height); // it is kept for the next picture, not what is in it
        ctx.setTransform(base);
      }
      if (lines) {
        if (style.mode !== "outline" && type !== "POLYLINE") {
          ctx.globalAlpha = globalAlpha * style.opacity;
          ctx.fill(path);
          ctx.globalAlpha = globalAlpha;
        }
        if (style.mode !== "fill" || type === "POLYLINE") {
          ctx.lineWidth = style.width;
          ctx.lineJoin = ctx.lineCap = "round";
          ctx.stroke(path);
        }
      }
      if (points && points <= MAX_ROUND) {
        ctx.fill(round);
        ctx.lineWidth = 1;
        ctx.strokeStyle = "rgba(0, 0, 0, 0.7)";
        ctx.stroke(round);
      }
      ctx.restore();
      any = any || !!(small.length || lines || points);
    }
    return any;
  }

  // ---- what is said of one ----

  const UNITS = { um: "µm", um2: "µm²", mm2: "mm²", cm2: "cm²", 1: "", "[pi]": "px" };
  const unitText = (unit) => (!unit ? "" : UNITS[unit.value] !== undefined ? UNITS[unit.value] : unit.value);
  const numberText = (v) => String(Number(v.toPrecision(4)));
  const shapeValue = ({ value, unit }) => `${numberText(value)} ${unitText(unit)}`.trim();

  class ShapeTip {
    constructor(controller) {
      this.c = controller;
      this.area = controller.$root.find(".viewport-area")[0];
      this.items = [];
      this.toScreen = null;
      this.el = null;
      this.ends = new AbortController();
      const options = { signal: this.ends.signal, passive: true };
      this.area.addEventListener("mousemove", (event) => this._move(event), options);
      this.area.addEventListener("mouseleave", () => this.hide(), options);
      this.area.addEventListener("mousedown", () => this.hide(), options);
    }

    update(items, toScreen) {
      Object.assign(this, { items, toScreen });
      this.hide();
    }

    destroy() {
      this.ends.abort();
      if (this.el) this.el.remove();
    }

    hide() {
      if (this.queued) this.c.win.cancelAnimationFrame(this.queued);
      this.queued = 0;
      if (!this.el) return;
      this.el.hidden = true;
      this.el.replaceChildren(); // its study can be another before the next one is shown
    }

    _move(event) {
      if (!this.items.length || event.buttons || (this.c.segmentTool && this.c.segmentTool.isBusy)) return void this.hide();
      const { left, top } = this.area.getBoundingClientRect();
      const at = [event.clientX - left, event.clientY - top];
      if (this.queued) this.c.win.cancelAnimationFrame(this.queued);
      this.queued = this.c.win.requestAnimationFrame(() => {
        this.queued = 0;
        this._show(at);
      });
    }

    /** What is at a place of the pane: {record, segment, id} or null, the topmost. */
    at(s) {
      for (const { record, shapes, matrix } of [...this.items].reverse()) {
        const place = multiply(this.toScreen, M.invert(matrix));
        const found = shapes.hit(M.apply(M.invert(place), s), NEAR_PX / Math.hypot(place[0], place[1]));
        if (found) return { record, segment: shapes.bySlot(found.slot), id: found.id };
      }
      return null;
    }

    _show(s) {
      const found = this.at(s);
      if (!found) return void this.hide();
      const { record, segment, id } = found;
      if (!this.el) {
        this.el = this.c.doc.createElement("div");
        this.el.className = "viewer-shape-tip";
        this.el.setAttribute("aria-hidden", "true"); // the Segments tab has the same, for all of a group
        this.area.appendChild(this.el);
      }
      const line = (text, className = "") => {
        const el = this.c.doc.createElement("div");
        el.className = className;
        el.dir = "auto";
        el.textContent = text;
        return el;
      };
      const values = record.model.valuesOf(segment.slot, id).map((v) => line(`${(v.type && v.type.meaning) || ""} ${shapeValue(v)}`.trim()));
      this.el.replaceChildren(line(segment.name || (segment.type && segment.type.meaning) || "", "shape-tip-name"), ...values);
      this.el.hidden = false;
      const { offsetWidth: w, offsetHeight: h } = this.el;
      const { clientWidth, clientHeight } = this.area;
      this.el.style.left = `${Math.max(0, s[0] + 14 + w > clientWidth ? s[0] - 10 - w : s[0] + 14)}px`;
      this.el.style.top = `${Math.max(0, Math.min(clientHeight - h, s[1] + 14))}px`;
    }
  }

  Object.assign(DV, { drawShapes, ShapeTip, shapeValue });
  if (typeof module !== "undefined" && module.exports) module.exports = { leastSize, boxOnScreen, shapeValue, MAX_POINTS };
})((globalThis.DV = globalThis.DV || {}));

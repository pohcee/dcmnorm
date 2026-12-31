/**
 * The segments over a pane's image, its parametric maps and its overlay planes: one canvas (.viewer-seg-canvas) above the picture and under the measurements, one per pane, made
 * when there is something to draw.
 *
 *   layer.render()               the image or the view changed. In 2D it is drawn in the same task as the picture, and only for the frame
 *                                that is on the screen (ViewportController._drawnKey): the segments of another frame are never over it
 *   layer.drawToCanvas(ctx)      the same into a picture that is made of the pane, whose unit is the pane's CSS pixel
 *   DV.drawSegments(ctx, items, options)   for a picture of the image alone (Save Movie)
 *
 * The fill is a picture of the plane itself, a pixel for a pixel of its grid; the outline runs along the pixels' edges. Both go
 * through the pane's own mapping (measurements.js context().projection), so what is right for a measurement is right here. A tile
 * keeps its `rev` while nothing in it changes: what was made of it is used again.
 */
(function (DV) {
  "use strict";
  const M = typeof DVSegmentationModel !== "undefined" ? DVSegmentationModel : require("./segmentation-model.js");
  const { TILE, HALF } = M;
  const MAX_PICTURE_PIXELS = 48 * 1024 * 1024; // of fills kept, all panes together

  // ---- the outline: along the edges between two values ----

  const valueIn = (tile, x, y) => (!tile ? 0 : typeof tile.v === "number" ? tile.v : tile.v[y * TILE + x]);

  /**
   * The edges of each value in a tile, as straight runs along the pixels' borders: Map(value -> [x0, y0, x1, y1, ...]) in pixels of the
   * plane. An edge belongs to the values on both its sides. A tile gives those at the left of and above its pixels, and at its right and
   * lower border where no tile follows. `at(tile, x, y)` is the value there.
   */
  function edgesOf({ tile, left, above, right, below, x0, y0, w, h, at = valueIn }) {
    const runs = new Map();
    const add = (value, a, b, c, d) => {
      if (!value) return;
      let list = runs.get(value);
      if (!list) runs.set(value, (list = []));
      list.push(x0 + a, y0 + b, x0 + c, y0 + d);
    };
    // along: how long the line is; pair(i) -> [value on one side, on the other]; put(value, from, to)
    const line = (along, one, other, put) => {
      let a = 0;
      let b = 0;
      let from = 0;
      for (let i = 0; i <= along; i++) {
        const na = i < along ? one(i) : 0;
        const nb = i < along ? other(i) : 0;
        if (na === a && nb === b) continue;
        if (a !== b) {
          put(a, from, i);
          put(b, from, i);
        }
        [a, b, from] = [na, nb, i];
      }
    };
    const lastRow = below ? h : h + 1;
    const lastColumn = right ? w : w + 1;
    for (let y = 0; y < lastRow; y++) {
      line(w, (x) => (y ? at(tile, x, y - 1) : at(above, x, TILE - 1)), (x) => (y < h ? at(tile, x, y) : 0), (value, a, b) => add(value, a, y, b, y));
    }
    for (let x = 0; x < lastColumn; x++) {
      line(h, (y) => (x ? at(tile, x - 1, y) : at(left, TILE - 1, y)), (y) => (x < w ? at(tile, x, y) : 0), (value, a, b) => add(value, x, a, x, b));
    }
    return runs;
  }

  // What was made of a tile: tile -> {key, paths: Map(value -> Path2D)}
  const outlines = new WeakMap();

  function pathsOf(model, layer, plane, index, tile) {
    const tiles = layer.planes.get(plane);
    const { rows, columns } = model.grid.planes[plane];
    const across = model.tilesAcross(plane);
    const tx = index % across;
    const ty = Math.floor(index / across);
    const left = tx ? tiles.get(index - 1) : null;
    const right = tx + 1 < across ? tiles.get(index + 1) : null;
    const above = tiles.get(index - across);
    const below = tiles.get(index + across);
    const key = [tile, left, above, right, below].map((x) => (x ? x.rev : 0)).join();
    const kept = outlines.get(tile);
    if (kept && kept.key === key) return kept.paths;
    // A neighbour that is there draws the border between the two, both sides of it: the missing ones are this tile's.
    const at = layer.fraction ? (of, x, y) => (valueIn(of, x, y) >= HALF ? 1 : 0) : valueIn;
    const runs = edgesOf({ tile, left, above, right, below, x0: tx * TILE, y0: ty * TILE, w: Math.min(TILE, columns - tx * TILE), h: Math.min(TILE, rows - ty * TILE), at });
    const own = layer.fraction ? [...layer.slots][0] : 0;
    const paths = new Map();
    for (const [value, list] of runs) {
      const path = new Path2D();
      for (let i = 0; i < list.length; i += 4) {
        path.moveTo(list[i], list[i + 1]);
        path.lineTo(list[i + 2], list[i + 3]);
      }
      paths.set(own || value, path);
      paths.edges = (paths.edges || 0) + list.length / 4;
    }
    outlines.set(tile, { key, paths });
    return paths;
  }

  // ---- the fill: a picture of the plane ----

  const pictures = new Map(); // id -> {canvas, x, y, w, h, revs, colours}, the one used last at the end
  const layerIds = new WeakMap();
  let lastLayerId = 0;
  const idOf = (layer) => {
    if (!layerIds.has(layer)) layerIds.set(layer, (lastLayerId += 1));
    return layerIds.get(layer);
  };

  // value -> 0xAABBGGRR. Of a fraction the opacity goes with the value.
  function paletteOf(model, layer) {
    if (layer.fraction) {
      const s = model.bySlot([...layer.slots][0]);
      const out = new Uint32Array(256);
      if (s && s.visible) for (let v = 1; v < 256; v++) out[v] = ((Math.round(v * s.opacity) << 24) | (s.color[2] << 16) | (s.color[1] << 8) | s.color[0]) >>> 0;
      return out;
    }
    const out = new Uint32Array(Math.max(256, model._lastSlot + 1));
    for (const s of model.segments) {
      if (s.visible && layer.slots.has(s.slot)) out[s.slot] = ((Math.round(255 * s.opacity) << 24) | (s.color[2] << 16) | (s.color[1] << 8) | s.color[0]) >>> 0;
    }
    return out;
  }

  let scratch = null; // one tile's pixels
  function pictureOf(model, layer, plane) {
    const tiles = layer.planes.get(plane);
    if (!tiles || !tiles.size) return null;
    const { rows, columns } = model.grid.planes[plane];
    const across = model.tilesAcross(plane);
    let [x0, y0, x1, y1] = [Infinity, Infinity, 0, 0];
    for (const index of tiles.keys()) {
      const tx = index % across;
      const ty = Math.floor(index / across);
      x0 = Math.min(x0, tx);
      y0 = Math.min(y0, ty);
      x1 = Math.max(x1, tx + 1);
      y1 = Math.max(y1, ty + 1);
    }
    const box = { x: x0 * TILE, y: y0 * TILE, w: Math.min(columns, x1 * TILE) - x0 * TILE, h: Math.min(rows, y1 * TILE) - y0 * TILE };
    const id = `${idOf(layer)}/${plane}`;
    const palette = paletteOf(model, layer);
    const colours = palette.join();
    let kept = pictures.get(id);
    pictures.delete(id);
    if (!kept || kept.x !== box.x || kept.y !== box.y || kept.w !== box.w || kept.h !== box.h) {
      const canvas = document.createElement("canvas");
      canvas.width = box.w;
      canvas.height = box.h;
      kept = { canvas, ...box, revs: new Map(), colours: "" };
    }
    const ctx = kept.canvas.getContext("2d");
    const isRecoloured = kept.colours !== colours;
    for (const [index] of kept.revs) {
      if (tiles.has(index)) continue;
      ctx.clearRect((index % across) * TILE - box.x, Math.floor(index / across) * TILE - box.y, TILE, TILE);
      kept.revs.delete(index);
    }
    for (const [index, tile] of tiles) {
      if (!isRecoloured && kept.revs.get(index) === tile.rev) continue;
      if (!scratch) scratch = new ImageData(TILE, TILE);
      const pixels = new Uint32Array(scratch.data.buffer);
      if (typeof tile.v === "number") pixels.fill(palette[tile.v]);
      else for (let i = 0; i < pixels.length; i++) pixels[i] = palette[tile.v[i]];
      ctx.putImageData(scratch, (index % across) * TILE - box.x, Math.floor(index / across) * TILE - box.y);
      kept.revs.set(index, tile.rev);
    }
    kept.colours = colours;
    pictures.set(id, kept);
    let sum = 0;
    for (const p of pictures.values()) sum += p.w * p.h;
    for (const [other, p] of pictures) {
      if (sum <= MAX_PICTURE_PIXELS || other === id) break;
      pictures.delete(other);
      sum -= p.w * p.h;
    }
    return kept;
  }

  // ---- drawing ----

  // What nobody has confirmed yet: `segment.dashed` has the planes.
  function dash(ctx, { width }) {
    ctx.lineCap = "butt";
    ctx.setLineDash([4 + 2 * width, 3 + width]);
  }

  function clipTo(ctx, { clip, image, toScreen }) {
    if (clip) {
      ctx.beginPath();
      ctx.rect(clip.x, clip.y, clip.w, clip.h);
      ctx.clip();
    }
    // Not beyond the image, where a grid of its own can reach.
    const edge = new Path2D();
    edge.rect(0, 0, image.columns, image.rows);
    const inside = new Path2D();
    inside.addPath(edge, { a: toScreen[0], b: toScreen[1], c: toScreen[2], d: toScreen[3], e: toScreen[4], f: toScreen[5] });
    ctx.clip(inside);
  }

  const multiply = (m, n) => [
    m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1],
    m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
    m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5],
  ];

  /** The affine of a projection: image points to pane pixels. */
  function affineOf(project) {
    const o = project([0, 0]);
    const u = project([1, 0]);
    const v = project([0, 1]);
    return [u[0] - o[0], u[1] - o[1], v[0] - o[0], v[1] - o[1], o[0], o[1]];
  }

  const allSeams = new WeakMap(); // line -> its seams
  function seamsOf(line) {
    if (!allSeams.has(line)) allSeams.set(line, DVSegmentationContours.seamsOf(line)); // eslint-disable-line no-undef
    return allSeams.get(line);
  }
  function closedPath(points, place) {
    const path = new Path2D();
    for (let i = 0; i < points.length; i += 2) path[i ? "lineTo" : "moveTo"](...M.apply(place, [points[i], points[i + 1]]));
    path.closePath();
    return path;
  }

  // The contours of a structure set on a plane, from their own points. Lines of one region inside each other leave a hole.
  function drawContours(ctx, { contours, model }, plane, place, style) {
    let any = false;
    for (const segment of model.segments) {
      const lines = segment.visible && segment.opacity > 0 ? (contours.get(plane) || []).filter((l) => l.slot === segment.slot) : [];
      if (!lines.length) continue;
      const [closed, edges, open, dots] = [new Path2D(), new Path2D(), new Path2D(), new Path2D()];
      for (const line of lines) {
        const { points } = line;
        const isClosed = DVSegmentationContours.isClosed(line); // eslint-disable-line no-undef
        for (let i = 0; i < points.length; i += 2) {
          const [x, y] = M.apply(place, [points[i], points[i + 1]]);
          if (line.type === "POINT" || points.length === 2) {
            dots.moveTo(x + style.width + 1, y);
            dots.arc(x, y, style.width + 1, 0, 2 * Math.PI);
          } else (isClosed ? closed : open)[i ? "lineTo" : "moveTo"](x, y);
        }
        if (!isClosed) continue;
        closed.closePath();
        const seams = seamsOf(line);
        if (!seams.size) edges.addPath(closedPath(points, place));
        else for (let i = 0; i < points.length / 2; i += 1) {
          if (seams.has(i)) continue;
          const j = 2 * ((i + 1) % (points.length / 2));
          edges.moveTo(...M.apply(place, [points[2 * i], points[2 * i + 1]]));
          edges.lineTo(...M.apply(place, [points[j], points[j + 1]]));
        }
      }
      ctx.save();
      ctx.strokeStyle = ctx.fillStyle = `rgb(${segment.color.join()})`;
      ctx.lineWidth = style.width;
      ctx.lineJoin = ctx.lineCap = "round";
      ctx.globalAlpha *= segment.opacity;
      const { globalAlpha } = ctx;
      if (style.mode !== "outline") {
        ctx.globalAlpha = globalAlpha * style.opacity;
        ctx.fill(closed, "evenodd");
        ctx.globalAlpha = globalAlpha;
      }
      if (style.mode !== "fill") ctx.stroke(edges);
      ctx.stroke(open); // these have no inside
      ctx.fill(dots);
      ctx.restore();
      any = true;
    }
    return any;
  }

  // Where the image's plane cuts surfaces. They have no fill: what is inside isn't known of an open one.
  function drawCuts(ctx, cuts, place, style) {
    for (const { segment, lines } of cuts) {
      const path = new Path2D();
      for (const line of lines) {
        for (let i = 0; i < line.length; i += 4) {
          path.moveTo(...M.apply(place, [line[i], line[i + 1]]));
          path.lineTo(...M.apply(place, [line[i + 2], line[i + 3]]));
        }
      }
      ctx.save();
      ctx.strokeStyle = `rgb(${segment.color.join()})`;
      ctx.lineWidth = style.width;
      ctx.lineCap = "round";
      ctx.globalAlpha *= segment.opacity;
      ctx.stroke(path);
      ctx.restore();
    }
  }

  /**
   * Draws segmentations over one image. items: SegmentationStore.shownFor's. toScreen: the affine from the image's points to the
   * context's units; image: {columns, rows}; clip: {x, y, w, h} in those units. style: {mode, width, opacity}. -> whether anything was drawn
   */
  function drawSegments(ctx, items, { toScreen, image, clip = null, style }) {
    let any = false;
    const base = ctx.getTransform();
    const unit = [base.a, base.b, base.c, base.d, base.e, base.f];
    for (const { record, plane, matrix, cuts } of items) {
      if (cuts) {
        ctx.save();
        clipTo(ctx, { clip, image, toScreen });
        drawCuts(ctx, cuts, toScreen, style);
        ctx.restore();
        any = true;
        continue;
      }
      const { model } = record;
      const place = multiply(toScreen, M.invert(matrix)); // from the segmentation's grid
      const total = multiply(unit, place);
      const isLarger = Math.min(Math.hypot(total[0], total[1]), Math.hypot(total[2], total[3])) >= 1;
      if (record.contours) {
        ctx.save();
        clipTo(ctx, { clip, image, toScreen });
        any = drawContours(ctx, record, plane, place, style) || any;
        ctx.restore();
        continue;
      }
      for (const layer of model.layers) {
        const tiles = layer.planes.get(plane);
        if (!tiles) continue;
        ctx.save();
        clipTo(ctx, { clip, image, toScreen });
        if (style.mode !== "outline" && style.opacity > 0) {
          const picture = pictureOf(model, layer, plane);
          ctx.save();
          ctx.setTransform(...total);
          ctx.globalAlpha *= style.opacity;
          ctx.imageSmoothingEnabled = !isLarger;
          ctx.drawImage(picture.canvas, picture.x, picture.y);
          ctx.restore();
          any = true;
        }
        if (style.mode !== "fill") {
          ctx.lineWidth = style.width;
          ctx.lineCap = "square";
          for (const segment of model.segments) {
            if (!segment.visible || !layer.slots.has(segment.slot) || segment.opacity <= 0) continue;
            const whole = new Path2D();
            let isThere = false;
            for (const [index, tile] of tiles) {
              const path = pathsOf(model, layer, plane, index, tile).get(segment.slot);
              if (!path) continue;
              whole.addPath(path, { a: place[0], b: place[1], c: place[2], d: place[3], e: place[4], f: place[5] });
              isThere = true;
            }
            if (!isThere) continue;
            ctx.strokeStyle = `rgb(${segment.color.join()})`;
            ctx.save();
            ctx.globalAlpha *= segment.opacity;
            if (segment.dashed && segment.dashed.has(plane)) dash(ctx, style);
            ctx.stroke(whole);
            ctx.restore();
            any = true;
          }
        }
        ctx.restore();
      }
    }
    return any;
  }

  // ---- on a slide ----

  const MAX_TILE_PICTURES = 1024;
  const MAX_EDGES = 60000; // more on the screen than this: outlines would only cover the fill
  const tilePictures = new Map(); // tile -> {key, canvas}, the one used last at the end

  function tilePicture(tile, palette, colours) {
    const key = `${tile.rev}/${colours}`;
    let kept = tilePictures.get(tile);
    tilePictures.delete(tile);
    if (!kept || kept.key !== key) {
      const canvas = (kept && kept.canvas) || document.createElement("canvas");
      canvas.width = canvas.height = TILE;
      if (!scratch) scratch = new ImageData(TILE, TILE);
      const pixels = new Uint32Array(scratch.data.buffer);
      if (typeof tile.v === "number") pixels.fill(palette[tile.v]);
      else for (let i = 0; i < pixels.length; i++) pixels[i] = palette[tile.v[i]];
      canvas.getContext("2d").putImageData(scratch, 0, 0);
      kept = { key, canvas };
    }
    tilePictures.set(tile, kept);
    for (const old of tilePictures.keys()) {
      if (tilePictures.size <= MAX_TILE_PICTURES) break;
      tilePictures.delete(old);
    }
    return kept.canvas;
  }

  /**
   * Draws segmentations over a slide. items: SegmentationStore.onSlide's; toScreen: the affine from points of the base level to the context's units;
   * size: {columns, rows} of the base level; area: {width, height} of what is drawn to, in those units. The tiles in view are put together first, so that no seam shows between them.
   */
  function drawOnSlide(ctx, items, { toScreen, size, area, style }) {
    let any = false;
    const base = ctx.getTransform();
    const unit = [base.a, base.b, base.c, base.d, base.e, base.f];
    for (const item of items) {
      const { model, layers, plane, box, matrix } = item;
      if (item.shapes) {
        any = DV.drawShapes(ctx, item, { toScreen, area, style }) || any;
        continue;
      }
      const place = multiply(toScreen, M.invert(matrix));
      const across = model.tilesAcross(plane);
      const own = model.grid.planes[plane];
      ctx.save();
      clipTo(ctx, { image: size, toScreen });
      for (const layer of layers) {
        const tiles = layer.planes.get(plane);
        if (!tiles.size) continue;
        const shown = [...tiles].filter(([index]) => {
          const [tx, ty] = [index % across, Math.floor(index / across)];
          return tx >= box.x0 && tx < box.x1 && ty >= box.y0 && ty < box.y1;
        });
        const outlines = shown.map(([index, tile]) => pathsOf(model, layer, plane, index, tile));
        const isDense = outlines.reduce((n, paths) => n + (paths.edges || 0), 0) > MAX_EDGES;
        if ((style.mode !== "outline" && style.opacity > 0) || isDense) {
          const palette = paletteOf(model, layer);
          const colours = palette.join();
          const canvas = document.createElement("canvas");
          canvas.width = (box.x1 - box.x0) * TILE;
          canvas.height = (box.y1 - box.y0) * TILE;
          const into = canvas.getContext("2d");
          for (const [index, tile] of shown) into.drawImage(tilePicture(tile, palette, colours), (index % across - box.x0) * TILE, (Math.floor(index / across) - box.y0) * TILE);
          ctx.save();
          const total = multiply(unit, place);
          ctx.setTransform(...total);
          ctx.beginPath();
          ctx.rect(0, 0, own.columns, own.rows);
          ctx.clip();
          ctx.globalAlpha *= isDense && style.mode === "outline" ? 1 : style.opacity;
          ctx.imageSmoothingEnabled = Math.hypot(total[0], total[1]) < 1;
          ctx.drawImage(canvas, box.x0 * TILE, box.y0 * TILE);
          ctx.restore();
          any = true;
        }
        if (style.mode === "fill" || isDense) continue;
        ctx.lineWidth = style.width;
        ctx.lineCap = "square";
        for (const segment of model.segments) {
          if (!segment.visible || !layer.slots.has(segment.slot) || segment.opacity <= 0) continue;
          const whole = new Path2D();
          let isThere = false;
          for (const paths of outlines) {
            const path = paths.get(segment.slot);
            if (!path) continue;
            whole.addPath(path, { a: place[0], b: place[1], c: place[2], d: place[3], e: place[4], f: place[5] });
            isThere = true;
          }
          if (!isThere) continue;
          ctx.save();
          ctx.strokeStyle = `rgb(${segment.color.join()})`;
          ctx.globalAlpha *= segment.opacity;
          if (segment.dashed && segment.dashed.has(plane)) dash(ctx, style);
          ctx.stroke(whole);
          ctx.restore();
          any = true;
        }
      }
      ctx.restore();
    }
    return any;
  }

  /** The slide of a pane as segmentation-slide.js takes it, or null: none is open. */
  function slideOf(controller) {
    const viewport = controller.slideViewport;
    if (!viewport || !viewport.active || !viewport.slide.base || !controller.studyEntry) return null;
    const { slide } = viewport;
    const key = `${controller.studyEntry.studyInstanceUID}/${slide.base.sop}`;
    if (!viewport.segmentsSlide || viewport.segmentsSlide.slide !== slide) {
      const group = controller.selectedSeries && controller.selectedSeries.slide;
      const members = group ? [...group.levels, ...(group.members || [])] : [];
      const from = DVSegmentationSlide.slideFrom({ // eslint-disable-line no-undef
        key, levels: slide.levels, sops: members.map((i) => i.sopInstanceUID), spacing: slide.pixelSpacingMm,
        headerOf: (sop) => DV.findInstanceMetadataInStudy(controller.studyEntry.metadata, null, sop),
      });
      viewport.segmentsSlide = Object.assign(from, { slide });
    }
    viewport.segmentsSlide.focalPlane = viewport.focalPlane;
    return viewport.segmentsSlide;
  }

  /** The same of a slide that no pane shows, by its headers. */
  function slideOfSeries(entry, series) {
    const { levels, members = [] } = series.slide;
    const sizes = levels.map((i) => ({ sop: i.sopInstanceUID, columns: Number(i.totalPixelMatrixColumns), rows: Number(i.totalPixelMatrixRows) })).filter((l) => l.columns > 0 && l.rows > 0);
    if (!sizes.length) return null;
    return DVSegmentationSlide.slideFrom({ // eslint-disable-line no-undef
      key: `${entry.studyInstanceUID}/${sizes[0].sop}`, levels: sizes.sort((a, b) => b.columns - a.columns), sops: members.map((i) => i.sopInstanceUID),
      headerOf: (sop) => DV.findInstanceMetadataInStudy(entry.metadata, null, sop),
    });
  }

  class SegmentationLayer {
    constructor(controller) {
      this.c = controller;
      this.canvas = null;
      this.isEmpty = true;
      this._shown = null; // {inst, frame}: the image whose segments are drawn
      this._off = null;
      this._queued = false;
      this.maps = new DV.PaneMaps(controller); // parametric maps, under the segments
    }

    get store() {
      return DV.segmentations || null;
    }

    destroy() {
      if (this._off) this._off();
      this._off = null;
      if (this.tip) this.tip.destroy();
      this.maps.destroy();
      if (this.canvas) this.canvas.remove();
      this.canvas = null;
    }

    // Heard from the first picture on: the store is the session's and a pane can be made before it.
    _listen() {
      const { store } = this;
      if (this._off || !store) return;
      const changed = () => {
        this.render();
        DV.redrawSegmentsInVolume(this.c);
      };
      const offs = [store, DV.parametricMaps].filter(Boolean).map((of) => of.on(changed));
      if (DV.overlayPlanes) offs.push(DV.overlayPlanes.on(() => this.render()));
      this._off = () => offs.forEach((off) => off());
    }

    _area() {
      return this.c.$root.find(".viewport-area")[0];
    }

    // What to draw over, of what the pane shows now: measurement contexts with {items, image, toScreen}.
    _parts() {
      const { c, store } = this;
      const overlay = c.measureOverlay;
      if (!store || !overlay || !c.studyEntry || !c.selectedSeries || c.destroyed) return [];
      const mpr = c.mprController && c.mprController.active;
      // In MPR and 3D they are in the picture itself (segmentation-volume.js), except while the image stands in for the plane.
      if (mpr && (c.mprController.showsVolume() || !c.mprController._stackShowsPlane())) return [];
      if (c.slideViewport && c.slideViewport.active) return [];
      if (!c.isImageSelectionActive()) return [];
      const tiles = c.tileMode && c.tileMode.active ? c.tileMode : null;
      const contexts = tiles ? overlay._cellContexts(tiles).filter((ctx) => tiles.showsImage(ctx.sopUid, ctx.frameIndex)) : [this._context2d(overlay)];
      return contexts.filter(Boolean).map((ctx) => {
        const image = DV.segmentationImageOf(ctx.sopUid, ctx.frameIndex, ctx.metadata);
        return {
          planes: DV.overlayPlanes ? DV.overlayPlanes.shownFor(ctx.studyUid, ctx.metadata, ctx.frameIndex) : [], isInverted: !!c.viewerImageState.invert,
          items: store.shownFor(ctx.studyUid, image), maps: DV.parametricMaps ? DV.parametricMaps.shownFor(ctx.studyUid, image) : [], image, clip: ctx.cell || null, toScreen: affineOf(ctx.projection.toScreen),
        };
      });
    }

    // The overlay planes of the images around the one that is shown, before the reader comes to them.
    _readAhead() {
      const { c } = this;
      if (!DV.overlayPlanes || !c.studyEntry || !c.selectedSeries || !c.isImageSelectionActive() || (c.mprController && c.mprController.active)) return;
      const images = DV.getSeriesImageInstances(c.selectedSeries);
      const at = c.selectedSeriesImageIndex;
      const near = [1, 2, 3, 4, -1, -2].map((by) => images[at + by]).filter(Boolean);
      DV.overlayPlanes.ahead(c.studyEntry.studyInstanceUID, near.map((inst) => c.findInstanceMetadataBySop(inst.seriesInstanceUID, inst.sopInstanceUID)));
    }

    // Over a slide: the view as it was drawn, or null without one.
    _onSlide() {
      const { c, store } = this;
      const slide = store && slideOf(c);
      if (!slide || !c.slideViewport.hasDrawn) return null;
      const viewport = c.slideViewport;
      const size = { width: Math.max(1, viewport.area.clientWidth), height: Math.max(1, viewport.area.clientHeight) };
      const { camera } = viewport;
      const view = DVSlideModel.viewRect(camera, size.width, size.height); // eslint-disable-line no-undef
      const dpr = (c.win && c.win.devicePixelRatio) || 1;
      const [study, shown] = [c.studyEntry.studyInstanceUID, { view, scale: camera.scale * dpr }];
      return {
        planes: [], items: store.onSlide(study, slide, shown), maps: DV.parametricMaps ? DV.parametricMaps.onSlide(study, slide, shown) : [], size: slide.base, image: slide.base, area: size,
        toScreen: affineOf((p) => DVSlideModel.baseToScreen(camera, p, size.width, size.height)), // eslint-disable-line no-undef
      };
    }

    // The image that is on the screen, not the one that is selected: that may be on its way.
    _context2d(overlay) {
      const { c } = this;
      const picture = c.$root.find(".viewer-image")[0];
      if (picture && picture.style.display !== "none" && picture.getAttribute("src") && !picture.complete) {
        picture.addEventListener("load", () => this.render(), { once: true });
        return this._shown && this._again(overlay);
      }
      const inst = c.getSelectedImageInstance();
      const frame = c.selectedFrameIndex || 0;
      if (!inst) return null;
      if (c._drawnKey !== c._frameKey(inst, frame)) return this._shown && c._drawnKey === this._shown.key ? this._again(overlay) : null;
      this._shown = { inst, frame, key: c._drawnKey };
      return this._again(overlay);
    }

    _again(overlay) {
      const st = this.c.viewerImageState;
      const rect = DV.ownRect(this._area());
      if (!(rect.width > 0) || !(rect.height > 0)) return null;
      const view = { areaWidth: rect.width, areaHeight: rect.height, zoom: st.zoom, panX: st.panX, panY: st.panY, rotation: st.rotation, flipH: st.flipH, flipV: st.flipV };
      return overlay._imageContext(this._shown.inst, this._shown.frame, view, rect);
    }

    /** Draws what there is. In tile mode only the tiles' own drawing calls it (fromTiles) or the store: the cells are drawn later than the view is set. */
    render({ fromView = false } = {}) {
      const { c } = this;
      this._listen();
      if (c.destroyed || (typeof c._paneWindowGone === "function" && c._paneWindowGone())) return;
      if (fromView && c.tileMode && c.tileMode.active) return;
      const onSlide = this._onSlide();
      const parts = (onSlide ? [onSlide] : this._parts()).filter((p) => p.items.length || p.maps.length || p.planes.length);
      if (parts.some((p) => p.planes.length)) this._readAhead();
      const { mprController: mpr } = c;
      if (!(mpr && mpr.showsVolume())) this.maps.update(parts); // else tellMapsInVolume does
      const shapes = onSlide ? onSlide.items.filter((i) => i.shapes) : [];
      if (shapes.length && !this.tip) this.tip = new DV.ShapeTip(c);
      if (this.tip) this.tip.update(shapes, onSlide && onSlide.toScreen);
      if (!parts.length && this.isEmpty) return;
      const area = this._area();
      if (!this.canvas) {
        this.canvas = c.doc.createElement("canvas");
        this.canvas.className = "viewer-seg-canvas";
        this.canvas.setAttribute("aria-hidden", "true");
        area.insertBefore(this.canvas, area.querySelector(".viewer-pr-annotations") || area.querySelector(".viewer-measurements"));
      }
      const { canvas } = this;
      const dpr = Math.max(1, Math.min(4, (c.win && c.win.devicePixelRatio) || 1));
      const width = Math.max(1, Math.round(area.clientWidth * dpr));
      const height = Math.max(1, Math.round(area.clientHeight * dpr));
      if (canvas.width !== width || canvas.height !== height) Object.assign(canvas, { width, height });
      const ctx = canvas.getContext("2d");
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, width, height);
      ctx.setTransform(width / area.clientWidth, 0, 0, height / area.clientHeight, 0, 0);
      let any = false;
      for (const part of parts) {
        any = DV.drawMaps(ctx, part.maps, part) || any;
        any = (part === onSlide ? drawOnSlide : drawSegments)(ctx, part.items, { ...part, style: this.store.style }) || any;
        any = DV.drawOverlayPlanes(ctx, part.planes, part) || any;
      }
      this.isEmpty = !any;
      canvas.style.display = any ? "" : "none";
    }

    /** Into a picture of the pane, as it is on the screen. */
    drawToCanvas(ctx) {
      if (!this.store) return;
      for (const part of this._parts()) {
        DV.drawMaps(ctx, part.maps, part);
        if (part.items.length) drawSegments(ctx, part.items, { ...part, style: this.store.style });
        DV.drawOverlayPlanes(ctx, part.planes, part);
      }
      const { clientWidth: width, clientHeight: height } = this._area();
      DV.drawMapScales(ctx, [...this.maps.shown().values()], { width, height });
    }
  }

  Object.assign(DV, { SegmentationLayer, drawSegments, clipToImage: clipTo, segmentationSlideOf: slideOf, segmentationSlideOfSeries: slideOfSeries });
  if (typeof module !== "undefined" && module.exports) module.exports = { SegmentationLayer, drawSegments, edgesOf, affineOf };
})((globalThis.DV = globalThis.DV || {}));

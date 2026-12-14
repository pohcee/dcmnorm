/**
 * DVSlideModel - the pure maths of the whole slide viewport (UMD, no DOM). Input is the WsiSlideLayoutJs JSON that
 * describeWsiLayout returns (levels with compact "full" or per-frame "sparse" tile layouts, extras, optical paths).
 *
 *   buildSlide(layout, { warn })       levels base-first, each with its per-axis scale (base / level) and, for TILED_SPARSE,
 *                                      its frames indexed by plane and path. A level whose aspect ratio differs from the
 *                                      base's by more than LEVEL_ASPECT_TOLERANCE is left out with a warning. The order and
 *                                      the same-size dedup are the core's (pyramid_from) and the study store's
 *                                      (groupSlideSeries): largest first, one level per size.
 *   levelToBase / baseToLevel          per-axis mapping; each axis uses its own ratio (a level need not be an exact
 *                                      power-of-two downsample, and rows and columns can round differently).
 *   frameFor                           the frame of a grid cell, or null
 *   chooseLevel                        auto level choice, or a pinned level
 *   visibleTiles / missingCells        the tiles to draw and, for a sparse level, the holes (grid cells nothing covers)
 *   placeholderLevels                  coarser levels to draw first while a level's tiles load
 *   fitCamera, zoomAbout, panBy, screenToBase, baseToScreen, viewRect
 *                                      camera = { centerX, centerY, scale (CSS px per base px), rotation, flipH, flipV }
 *   magnification, formatMagnification, scaleBar
 *
 * Base pixels are the one measuring space: a level's pixels never leave this module without levelToBase.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.DVSlideModel = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const LEVEL_ASPECT_TOLERANCE = 0.01;
  const PLACEHOLDER_PRELOAD_MAX_TILES = 64;
  const planePathKey = (plane, path) => `${plane}|${path}`;

  function indexSparse(frames) {
    const byPlanePath = {};
    const onGrid = {};
    const sorted = (frames || []).slice().sort((a, b) => a.frame - b.frame);
    return { sorted, byPlanePath, onGrid, fill(level) {
      for (const f of sorted) {
        const key = planePathKey(f.focalPlane || 0, f.opticalPath || 0);
        (byPlanePath[key] || (byPlanePath[key] = [])).push({ frame: f.frame, x: f.columnPx, y: f.rowPx });
        if (f.columnPx % level.tileWidth === 0 && f.rowPx % level.tileHeight === 0) {
          // A later frame is drawn over an earlier one, so it is the one a cell shows.
          onGrid[`${f.columnPx / level.tileWidth},${f.rowPx / level.tileHeight}|${key}`] = f.frame;
        }
      }
    } };
  }

  function buildSlide(layout, { warn = console.warn } = {}) {
    const entries = ((layout && layout.levels) || []).slice();
    const size = (e) => [e.level.totalColumns, e.level.totalRows];
    entries.sort((a, b) => (size(b)[0] - size(a)[0]) || (size(b)[1] - size(a)[1]));
    const unique = entries.filter((e, i) => i === 0 || size(e)[0] !== size(entries[i - 1])[0] || size(e)[1] !== size(entries[i - 1])[1]);
    const baseEntry = unique[0] || null;
    const levels = [];
    for (const entry of unique) {
      const info = entry.level;
      const scaleX = baseEntry.level.totalColumns / info.totalColumns;
      const scaleY = baseEntry.level.totalRows / info.totalRows;
      if (entry !== baseEntry && Math.abs(scaleX / scaleY - 1) > LEVEL_ASPECT_TOLERANCE) {
        warn(`[viewer] slide level ${info.sopInstanceUid} left out: aspect ${(info.totalColumns / info.totalRows).toFixed(4)} differs from the base's ${(baseEntry.level.totalColumns / baseEntry.level.totalRows).toFixed(4)} by more than ${LEVEL_ASPECT_TOLERANCE * 100}%`);
        continue;
      }
      const level = {
        index: levels.length,
        sop: info.sopInstanceUid,
        columns: info.totalColumns,
        rows: info.totalRows,
        tileWidth: info.tileColumns,
        tileHeight: info.tileRows,
        scaleX,
        scaleY,
        focalPlanes: info.focalPlanes || 1,
        opticalPaths: info.opticalPaths || 1,
        tiles: entry.tiles,
        monochrome: info.samplesPerPixel === 1,
        imageType: info.imageType || [],
        sparse: null,
      };
      if (entry.tiles && entry.tiles.kind === "sparse") {
        const idx = indexSparse(entry.tiles.frames);
        idx.fill(level);
        level.sparse = { byPlanePath: idx.byPlanePath, onGrid: idx.onGrid };
      }
      levels.push(level);
    }
    const base = levels[0] || null;
    const spacing = baseEntry && Array.isArray(baseEntry.level.pixelSpacingMm) && baseEntry.level.pixelSpacingMm.length >= 2 ? baseEntry.level.pixelSpacingMm : null;
    const opticalPaths = (layout && layout.opticalPaths) || [];
    const withPower = opticalPaths.find((p) => p && p.objectiveLensPower != null);
    return {
      levels,
      base,
      pixelSpacingMm: spacing,
      objectiveLensPower: withPower ? withPower.objectiveLensPower : null,
      opticalPaths,
      focalPlanes: base ? base.focalPlanes : 1,
      extras: (layout && layout.extras) || [],
    };
  }

  const levelToBase = (level, [x, y]) => [x * level.scaleX, y * level.scaleY];
  const baseToLevel = (level, [x, y]) => [x / level.scaleX, y / level.scaleY];

  function tilesAcross(level) {
    return level.tiles && level.tiles.tilesAcross ? level.tiles.tilesAcross : Math.ceil(level.columns / level.tileWidth);
  }
  function tilesDown(level) {
    return level.tiles && level.tiles.tilesDown ? level.tiles.tilesDown : Math.ceil(level.rows / level.tileHeight);
  }

  function frameFor(level, column, row, focalPlane, opticalPath) {
    const plane = focalPlane || 0;
    const path = opticalPath || 0;
    if (plane < 0 || plane >= level.focalPlanes || path < 0 || path >= level.opticalPaths) return null;
    if (level.sparse) {
      const frame = level.sparse.onGrid[`${column},${row}|${planePathKey(plane, path)}`];
      return frame === undefined ? null : frame;
    }
    const across = tilesAcross(level);
    const down = tilesDown(level);
    if (column < 0 || row < 0 || column >= across || row >= down) return null;
    return ((path * level.focalPlanes + plane) * down + row) * across + column;
  }

  function chooseLevel(slide, screenPxPerBasePx, pinned) {
    if (pinned != null && slide.levels[pinned]) return pinned;
    let best = 0;
    let bestScale = -Infinity;
    for (const level of slide.levels) {
      if (level.scaleX * screenPxPerBasePx <= 1 + 1e-6 && level.scaleX > bestScale) { best = level.index; bestScale = level.scaleX; }
    }
    return best;
  }

  /** The view in level pixels, clamped to the matrix; null when it misses the matrix. */
  function levelRect(level, view) {
    const x0 = Math.max(0, view.x / level.scaleX);
    const y0 = Math.max(0, view.y / level.scaleY);
    const x1 = Math.min(level.columns, (view.x + view.w) / level.scaleX);
    const y1 = Math.min(level.rows, (view.y + view.h) / level.scaleY);
    return x1 > x0 && y1 > y0 ? { x0, y0, x1, y1 } : null;
  }

  /** A tile whose top-left is (x, y) in level pixels, cropped to the matrix, as a draw entry (null when nothing is left). */
  function tileEntry(level, column, row, x, y, frame) {
    const w = Math.min(level.tileWidth, level.columns - x);
    const h = Math.min(level.tileHeight, level.rows - y);
    if (w <= 0 || h <= 0) return null;
    return {
      column, row, frame,
      baseRect: { x: x * level.scaleX, y: y * level.scaleY, w: w * level.scaleX, h: h * level.scaleY },
      uv: [w / level.tileWidth, h / level.tileHeight],
    };
  }

  function visibleTiles(slide, levelIndex, viewRectBase, focalPlane, opticalPath) {
    const level = slide.levels[levelIndex];
    const r = level && levelRect(level, viewRectBase);
    if (!r) return [];
    const plane = focalPlane || 0;
    const path = opticalPath || 0;
    const out = [];
    if (level.sparse) {
      const tiles = level.sparse.byPlanePath[planePathKey(plane, path)] || [];
      for (const t of tiles) {
        const x1 = Math.min(level.columns, t.x + level.tileWidth);
        const y1 = Math.min(level.rows, t.y + level.tileHeight);
        if (t.x >= r.x1 || t.y >= r.y1 || x1 <= r.x0 || y1 <= r.y0) continue;
        const entry = tileEntry(level, Math.floor(t.x / level.tileWidth), Math.floor(t.y / level.tileHeight), t.x, t.y, t.frame);
        if (entry) out.push(entry);
      }
      return out;
    }
    const c0 = Math.max(0, Math.floor(r.x0 / level.tileWidth));
    const c1 = Math.min(tilesAcross(level) - 1, Math.ceil(r.x1 / level.tileWidth) - 1);
    const r0 = Math.max(0, Math.floor(r.y0 / level.tileHeight));
    const r1 = Math.min(tilesDown(level) - 1, Math.ceil(r.y1 / level.tileHeight) - 1);
    for (let row = r0; row <= r1; row++) {
      for (let column = c0; column <= c1; column++) {
        const frame = frameFor(level, column, row, plane, path);
        if (frame === null) continue;
        const entry = tileEntry(level, column, row, column * level.tileWidth, row * level.tileHeight, frame);
        if (entry) out.push(entry);
      }
    }
    return out;
  }

  function missingCells(slide, levelIndex, viewRectBase, focalPlane, opticalPath) {
    const level = slide.levels[levelIndex];
    const r = level && level.sparse && levelRect(level, viewRectBase);
    if (!r) return [];
    const tiles = level.sparse.byPlanePath[planePathKey(focalPlane || 0, opticalPath || 0)] || [];
    // A cell is covered when any tile rectangle intersects it; mark the cells each tile touches.
    const covered = new Set();
    for (const t of tiles) {
      const cEnd = Math.ceil((t.x + level.tileWidth) / level.tileWidth) - 1;
      const rEnd = Math.ceil((t.y + level.tileHeight) / level.tileHeight) - 1;
      for (let row = Math.floor(t.y / level.tileHeight); row <= rEnd; row++) {
        for (let column = Math.floor(t.x / level.tileWidth); column <= cEnd; column++) covered.add(`${column},${row}`);
      }
    }
    const out = [];
    const c1 = Math.ceil(r.x1 / level.tileWidth) - 1;
    const r1 = Math.ceil(r.y1 / level.tileHeight) - 1;
    for (let row = Math.floor(r.y0 / level.tileHeight); row <= r1; row++) {
      for (let column = Math.floor(r.x0 / level.tileWidth); column <= c1; column++) {
        if (covered.has(`${column},${row}`)) continue;
        const entry = tileEntry(level, column, row, column * level.tileWidth, row * level.tileHeight, null);
        if (entry) out.push({ column, row, baseRect: entry.baseRect });
      }
    }
    return out;
  }

  function placeholderLevels(slide, levelIndex) {
    const out = [];
    for (let i = slide.levels.length - 1; i > levelIndex; i--) out.push(i);
    return out;
  }

  // ---- camera ----------------------------------------------------------------------------------------------------

  function fitCamera(slide, canvasW, canvasH) {
    const base = slide.base;
    return { centerX: base.columns / 2, centerY: base.rows / 2, scale: Math.min(canvasW / base.columns, canvasH / base.rows), rotation: 0, flipH: false, flipV: false };
  }

  function baseToScreen(camera, [x, y], w, h) {
    let dx = x - camera.centerX;
    let dy = y - camera.centerY;
    if (camera.flipH) dx = -dx;
    if (camera.flipV) dy = -dy;
    const cos = Math.cos(camera.rotation || 0);
    const sin = Math.sin(camera.rotation || 0);
    return [(dx * cos - dy * sin) * camera.scale + w / 2, (dx * sin + dy * cos) * camera.scale + h / 2];
  }

  function screenToBase(camera, [sx, sy], w, h) {
    const px = (sx - w / 2) / camera.scale;
    const py = (sy - h / 2) / camera.scale;
    const cos = Math.cos(camera.rotation || 0);
    const sin = Math.sin(camera.rotation || 0);
    let dx = px * cos + py * sin;
    let dy = -px * sin + py * cos;
    if (camera.flipH) dx = -dx;
    if (camera.flipV) dy = -dy;
    return [dx + camera.centerX, dy + camera.centerY];
  }

  function zoomAbout(camera, factor, [sx, sy], w, h) {
    const anchor = screenToBase(camera, [sx, sy], w, h);
    const next = { ...camera, scale: camera.scale * factor };
    const moved = screenToBase(next, [sx, sy], w, h);
    next.centerX += anchor[0] - moved[0];
    next.centerY += anchor[1] - moved[1];
    return next;
  }

  /** Dragging by (dx, dy) screen px moves the image with the pointer, so the centre moves the other way. */
  function panBy(camera, dx, dy) {
    const a = screenToBase(camera, [0, 0], 0, 0);
    const b = screenToBase(camera, [dx, dy], 0, 0);
    return { ...camera, centerX: camera.centerX + a[0] - b[0], centerY: camera.centerY + a[1] - b[1] };
  }

  /** The base-pixel bounding box of the canvas. */
  function viewRect(camera, w, h) {
    const pts = [[0, 0], [w, 0], [0, h], [w, h]].map((p) => screenToBase(camera, p, w, h));
    const xs = pts.map((p) => p[0]);
    const ys = pts.map((p) => p[1]);
    const x = Math.min(...xs);
    const y = Math.min(...ys);
    return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
  }

  // ---- magnification and scale bar -------------------------------------------------------------------------------

  /** µm per CSS px, or null without a usable spacing. camera.scale is CSS px per base px. */
  function umPerCssPx(slide, camera) {
    const spacing = slide.pixelSpacingMm && slide.pixelSpacingMm[1];
    return spacing > 0 && camera.scale > 0 ? (spacing * 1000) / camera.scale : null;
  }

  /**
   * 10 / (µm per CSS px): 40x is 0.25 µm, 10x is 1 µm. devicePixelRatio is accepted for API compatibility and unused: the
   * number is per CSS pixel (what the user sees), so it does not change with the display's pixel density.
   */
  function magnification(slide, camera, devicePixelRatio = 1) { // eslint-disable-line no-unused-vars
    const um = umPerCssPx(slide, camera);
    return um === null ? null : 10 / um;
  }

  function formatMagnification(m) {
    if (m == null || !Number.isFinite(m)) return "";
    if (m < 10 && Number(m.toFixed(1)) < 10) return `≈ ${m.toFixed(1)}×`;
    return `≈ ${Math.round(m)}×`;
  }

  const clean = (v) => Number(v.toPrecision(12));

  /** The longest 1/2/5 x 10^n µm bar that fits in maxCssPx. */
  function scaleBar(slide, camera, maxCssPx = 120) {
    const um = umPerCssPx(slide, camera);
    if (um === null) return null;
    const maxUm = maxCssPx * um;
    const decade = Math.floor(Math.log10(maxUm));
    let lengthUm = null;
    for (let n = decade + 1; n >= decade - 1 && lengthUm === null; n--) {
      for (const m of [5, 2, 1]) {
        const v = m * Math.pow(10, n);
        if (v <= maxUm * (1 + 1e-9)) { lengthUm = clean(v); break; }
      }
    }
    if (lengthUm === null) return null;
    const label = lengthUm >= 1000 ? `${clean(lengthUm / 1000)} mm` : `${lengthUm} µm`;
    return { lengthUm, px: lengthUm / um, label };
  }

  return Object.freeze({
    LEVEL_ASPECT_TOLERANCE, PLACEHOLDER_PRELOAD_MAX_TILES,
    buildSlide, levelToBase, baseToLevel, frameFor, chooseLevel, visibleTiles, missingCells, placeholderLevels,
    fitCamera, zoomAbout, panBy, screenToBase, baseToScreen, viewRect,
    magnification, formatMagnification, scaleBar,
  });
});

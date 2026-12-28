/**
 * DVSlideModel - the pure maths of the whole slide viewport (UMD, no DOM). Input is the WsiSlideLayoutJs JSON that
 * describeWsiLayout returns (levels with compact "full" or per-frame "sparse" tile layouts, extras, optical paths).
 *
 *   buildSlide(layout, { warn })       levels base-first, each with its per-axis scale (base / level) and, for TILED_SPARSE,
 *                                      its frames indexed by plane and path. A level whose aspect ratio differs from the
 *                                      base's by more than LEVEL_ASPECT_TOLERANCE is left out with a warning. The order and
 *                                      the same-size dedup are the core's (pyramid_from) and the study store's
 *                                      (groupSlideSeries): largest first, one level per size.
 *                                      A layout's `channels` (optical paths in instances of their own: a file per channel) are
 *                                      put with the levels of their size, and their paths counted after the base's.
 *   levelOfPath(level, path)           { level, path }: where a level's tiles of an optical path are, its own or those of the
 *                                      channel's instance of that size, and the path's index there; null when it has none
 *   levelToBase / baseToLevel          per-axis mapping; each axis uses its own ratio (a level need not be an exact
 *                                      power-of-two downsample, and rows and columns can round differently).
 *   tilesAcross / tilesDown            a level's grid size in tiles (a TILED_FULL level's own, else from its matrix)
 *   frameFor                           the frame of a grid cell, or null
 *   chooseLevel                        auto level choice, or a pinned level
 *   visibleTiles / missingCells        the tiles to draw and, for a sparse level, the holes (grid cells nothing covers)
 *   placeholderLevels                  coarser levels to draw first while a level's tiles load
 *   fitCamera, zoomAbout, panBy, screenToBase, baseToScreen, viewRect
 *                                      camera = { centerX, centerY, scale (CSS px per base px), rotation, flipH, flipV }
 *   magnification, formatMagnification, scaleBar, levelRatioLabel, opticalPathsOf, focalPlanesOf, coarsestOf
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

  /**
   * A sparse level's frames by plane and path (frame order), the on-grid frame of each cell, and a bucket index per plane and
   * path: cellIndex[key] maps a grid cell (column + row * cellsAcross) to the positions, in byPlanePath[key], of the tiles
   * whose rectangle (cropped to the matrix) touches that cell. visibleTiles and missingCells read only the cells in view.
   */
  function indexSparse(frames, level) {
    const byPlanePath = {};
    const onGrid = {};
    const cellIndex = {};
    const cellsAcross = Math.ceil(level.columns / level.tileWidth);
    const sorted = (frames || []).slice().sort((a, b) => a.frame - b.frame);
    for (const f of sorted) {
      const key = planePathKey(f.focalPlane || 0, f.opticalPath || 0);
      const list = byPlanePath[key] || (byPlanePath[key] = []);
      const buckets = cellIndex[key] || (cellIndex[key] = new Map());
      const position = list.length;
      list.push({ frame: f.frame, x: f.columnPx, y: f.rowPx });
      if (f.columnPx % level.tileWidth === 0 && f.rowPx % level.tileHeight === 0) {
        // A later frame is drawn over an earlier one, so it is the one a cell shows.
        onGrid[`${f.columnPx / level.tileWidth},${f.rowPx / level.tileHeight}|${key}`] = f.frame;
      }
      const x1 = Math.min(level.columns, f.columnPx + level.tileWidth);
      const y1 = Math.min(level.rows, f.rowPx + level.tileHeight);
      if (f.columnPx < 0 || f.rowPx < 0 || f.columnPx >= x1 || f.rowPx >= y1) continue;
      const c1 = Math.ceil(x1 / level.tileWidth) - 1;
      const r1 = Math.ceil(y1 / level.tileHeight) - 1;
      for (let row = Math.floor(f.rowPx / level.tileHeight); row <= r1; row++) {
        for (let column = Math.floor(f.columnPx / level.tileWidth); column <= c1; column++) {
          const cell = column + row * cellsAcross;
          const bucket = buckets.get(cell);
          if (bucket) bucket.push(position); else buckets.set(cell, [position]);
        }
      }
    }
    return { byPlanePath, onGrid, cellIndex, cellsAcross };
  }

  // The channels' levels at the slide's levels of the same size: level.channels = [{ from, count, level }], `from` the index
  // of the channel's first optical path in the slide. A level that a channel lacks isn't drawn for it (chooseLevel), and a
  // size that only channels have is a level without a path of its own (opticalPaths 0).
  function addChannels(slide, channels, warn) {
    const byChannel = [];
    for (const layout of channels) {
      const channel = buildSlide(layout, { warn });
      const { base } = channel;
      if (!slide.base || !base || base.columns !== slide.base.columns || base.rows !== slide.base.rows) continue;
      const from = slide.opticalPaths.length;
      const count = base.opticalPaths;
      slide.pathCount += count;
      for (let i = 0; i < count; i++) slide.opticalPaths.push(channel.opticalPaths[i] || { identifier: String(from + i + 1) });
      byChannel.push({ from, count, levels: channel.levels });
    }
    if (!byChannel.length) return;
    const isSize = (a) => (b) => a.columns === b.columns && a.rows === b.rows;
    for (const level of byChannel.flatMap(({ levels }) => levels)) {
      if (!slide.levels.some(isSize(level))) slide.levels.push({ ...level, opticalPaths: 0 });
    }
    slide.levels.sort((a, b) => b.columns - a.columns || b.rows - a.rows);
    slide.levels.forEach((level, i) => (level.index = i));
    for (const level of slide.levels) {
      level.channels = byChannel.flatMap(({ from, count, levels }) => {
        const own = levels.find(isSize(level));
        return own ? [{ from, count, level: own }] : [];
      });
    }
  }

  function levelOfPath(level, opticalPath) {
    const path = opticalPath || 0;
    if (path < (level.opticalPaths ?? 1)) return { level, path };
    const channel = (level.channels || []).find(({ from, count }) => path >= from && path < from + count);
    return channel && path - channel.from < channel.level.opticalPaths ? { level: channel.level, path: path - channel.from } : null;
  }

  // Whether a level has tiles of that focal plane and optical path at all.
  function hasPath(level, focalPlane, opticalPath) {
    const own = levelOfPath(level, opticalPath);
    return !!own && (focalPlane || 0) < (own.level.focalPlanes || 1);
  }

  // How many focal planes an optical path has.
  function focalPlanesOf(slide, opticalPath) {
    const own = slide.base && levelOfPath(slide.base, opticalPath);
    return (own && own.level.focalPlanes) || 1;
  }

  // The index of the coarsest level that has that focal plane and optical path.
  function coarsestOf(slide, focalPlane, opticalPath) {
    for (let i = slide.levels.length - 1; i > 0; i--) if (hasPath(slide.levels[i], focalPlane, opticalPath)) return i;
    return 0;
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
      const aspect = info.totalColumns / info.totalRows;
      const baseAspect = baseEntry.level.totalColumns / baseEntry.level.totalRows;
      if (entry !== baseEntry && Math.abs(aspect / baseAspect - 1) > LEVEL_ASPECT_TOLERANCE) {
        warn(`[viewer] slide level ${info.sopInstanceUid} left out: aspect ${aspect.toFixed(4)} differs from the base's ${baseAspect.toFixed(4)} by more than ${LEVEL_ASPECT_TOLERANCE * 100}%`);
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
        level.sparse = indexSparse(entry.tiles.frames, level);
      }
      levels.push(level);
    }
    const base = levels[0] || null;
    const spacing = baseEntry && Array.isArray(baseEntry.level.pixelSpacingMm) && baseEntry.level.pixelSpacingMm.length >= 2 ? baseEntry.level.pixelSpacingMm : null;
    const described = (layout && layout.opticalPaths) || [];
    const channels = (layout && layout.channels) || [];
    // Where channels follow, each path of the base has its place, described or not.
    const opticalPaths = channels.length && base ? Array.from({ length: base.opticalPaths }, (_, i) => described[i] || { identifier: String(i + 1) }) : described;
    const withPower = opticalPaths.find((p) => p && p.objectiveLensPower != null);
    const slide = {
      levels,
      base,
      pixelSpacingMm: spacing,
      objectiveLensPower: withPower ? withPower.objectiveLensPower : null,
      opticalPaths,
      pathCount: base ? base.opticalPaths : 1, // that can be shown, the channels' included
      focalPlanes: base ? base.focalPlanes : 1,
      extras: (layout && layout.extras) || [],
    };
    addChannels(slide, channels, warn);
    return slide;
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
    if (path >= level.opticalPaths) {
      const own = levelOfPath(level, path);
      return own && frameFor(own.level, column, row, plane, own.path);
    }
    if (plane < 0 || plane >= level.focalPlanes || path < 0) return null;
    if (level.sparse) {
      const frame = level.sparse.onGrid[`${column},${row}|${planePathKey(plane, path)}`];
      return frame === undefined ? null : frame;
    }
    const across = tilesAcross(level);
    const down = tilesDown(level);
    if (column < 0 || row < 0 || column >= across || row >= down) return null;
    return ((path * level.focalPlanes + plane) * down + row) * across + column;
  }

  // Only a level that has focal plane `focalPlane` and optical path `opticalPath` can be drawn: a pin on one that lacks
  // them falls back to the automatic choice among those that have them (the base always does).
  function chooseLevel(slide, screenPxPerBasePx, pinned, focalPlane = 0, opticalPath = 0) {
    const has = (level) => hasPath(level, focalPlane, opticalPath);
    if (pinned != null && slide.levels[pinned] && has(slide.levels[pinned])) return pinned;
    let best = 0;
    let bestScale = -Infinity;
    for (const level of slide.levels) {
      if (has(level) && level.scaleX * screenPxPerBasePx <= 1 + 1e-6 && level.scaleX > bestScale) { best = level.index; bestScale = level.scaleX; }
    }
    return best;
  }

  /** How many tile cells of `level` the base-pixel rect `view` touches (0 when it misses the matrix). */
  function viewCellCount(level, view) {
    const r = levelRect(level, view);
    if (!r) return 0;
    const across = Math.ceil(r.x1 / level.tileWidth) - Math.floor(r.x0 / level.tileWidth);
    const down = Math.ceil(r.y1 / level.tileHeight) - Math.floor(r.y0 / level.tileHeight);
    return across * down;
  }

  /**
   * `view` (base px) when it touches at most `maxCells` tile cells of `level`, else the part of it about its centre that
   * does: a far zoomed-out view of a fine level never lists, requests or draws more than that many tiles.
   */
  function boundedView(level, view, maxCells) {
    let count = viewCellCount(level, view);
    if (count <= maxCells) return view;
    // Shrunk about the centre of the part of the slide in view (the camera's centre may be off the slide).
    const x0 = Math.max(0, view.x);
    const y0 = Math.max(0, view.y);
    const x1 = Math.min(level.columns * level.scaleX, view.x + view.w);
    const y1 = Math.min(level.rows * level.scaleY, view.y + view.h);
    const cx = (x0 + x1) / 2;
    const cy = (y0 + y1) / 2;
    let w = x1 - x0;
    let h = y1 - y0;
    let out = { x: x0, y: y0, w, h };
    for (let i = 0; i < 8 && count > maxCells; i++) {
      const f = Math.sqrt(maxCells / count) * 0.95;
      w *= f;
      h *= f;
      out = { x: cx - w / 2, y: cy - h / 2, w, h };
      count = viewCellCount(level, out);
    }
    return out;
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
      column, row, frame, sop: level.sop,
      baseRect: { x: x * level.scaleX, y: y * level.scaleY, w: w * level.scaleX, h: h * level.scaleY },
      uv: [w / level.tileWidth, h / level.tileHeight],
    };
  }

  /** Positions (ascending, so frame order) of the sparse tiles that may intersect the level rect r: those in its cells. */
  function candidatePositions(level, key, r) {
    const tiles = level.sparse.byPlanePath[key] || [];
    const buckets = level.sparse.cellIndex[key];
    if (!buckets) return [];
    const c0 = Math.floor(r.x0 / level.tileWidth);
    const c1 = Math.ceil(r.x1 / level.tileWidth) - 1;
    const r0 = Math.floor(r.y0 / level.tileHeight);
    const r1 = Math.ceil(r.y1 / level.tileHeight) - 1;
    if ((c1 - c0 + 1) * (r1 - r0 + 1) > tiles.length) return tiles.map((_, i) => i); // a view of most of the level
    const found = new Set();
    for (let row = r0; row <= r1; row++) {
      for (let column = c0; column <= c1; column++) {
        const bucket = buckets.get(column + row * level.sparse.cellsAcross);
        if (bucket) for (const position of bucket) found.add(position);
      }
    }
    return [...found].sort((a, b) => a - b);
  }

  // maxTiles: on a sparse level, frames stacked on the same cells are bounded too. A frame a later frame at the same position
  // covers is never listed (the later one is drawn over it), and of the rest only the last maxTiles (in frame order, so the
  // frames drawn on top) are.
  // Each has the `sop` that its frame is of: a channel's own instance, where it has one.
  function visibleTiles(slide, levelIndex, viewRectBase, focalPlane, opticalPath, maxTiles = Infinity) {
    const { level, path } = (slide.levels[levelIndex] && levelOfPath(slide.levels[levelIndex], opticalPath)) || {};
    const r = level && levelRect(level, viewRectBase);
    if (!r) return [];
    const plane = focalPlane || 0;
    const out = [];
    if (level.sparse) {
      const key = planePathKey(plane, path);
      const tiles = level.sparse.byPlanePath[key] || [];
      for (const position of candidatePositions(level, key, r)) {
        const t = tiles[position];
        const x1 = Math.min(level.columns, t.x + level.tileWidth);
        const y1 = Math.min(level.rows, t.y + level.tileHeight);
        if (t.x >= r.x1 || t.y >= r.y1 || x1 <= r.x0 || y1 <= r.y0) continue;
        const entry = tileEntry(level, Math.floor(t.x / level.tileWidth), Math.floor(t.y / level.tileHeight), t.x, t.y, t.frame);
        if (entry) out.push(entry);
      }
      // Every frame of a level is one tile size, so a frame is covered only by a later one at its own position.
      const last = new Map();
      out.forEach((entry, i) => last.set(`${entry.baseRect.x},${entry.baseRect.y}`, i));
      const shown = out.filter((entry, i) => last.get(`${entry.baseRect.x},${entry.baseRect.y}`) === i);
      return shown.length > maxTiles ? shown.slice(shown.length - maxTiles) : shown;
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
    const { level, path } = (slide.levels[levelIndex] && levelOfPath(slide.levels[levelIndex], opticalPath)) || {};
    const r = level && level.sparse && levelRect(level, viewRectBase);
    if (!r) return [];
    // A cell no tile touches is a hole; one that tiles touch (the bucket index) has a hole wherever their rectangles
    // leave it uncovered (an off-grid tile covers only part of a cell).
    const key = planePathKey(focalPlane || 0, path);
    const buckets = level.sparse.cellIndex[key];
    const tiles = level.sparse.byPlanePath[key] || [];
    const out = [];
    const c1 = Math.ceil(r.x1 / level.tileWidth) - 1;
    const r1 = Math.ceil(r.y1 / level.tileHeight) - 1;
    for (let row = Math.floor(r.y0 / level.tileHeight); row <= r1; row++) {
      for (let column = Math.floor(r.x0 / level.tileWidth); column <= c1; column++) {
        const entry = tileEntry(level, column, row, column * level.tileWidth, row * level.tileHeight, null);
        if (!entry) continue;
        const bucket = buckets && buckets.get(column + row * level.sparse.cellsAcross);
        if (!bucket) {
          out.push({ column, row, baseRect: entry.baseRect });
          continue;
        }
        const cell = { x0: column * level.tileWidth, y0: row * level.tileHeight };
        cell.x1 = Math.min(level.columns, cell.x0 + level.tileWidth);
        cell.y1 = Math.min(level.rows, cell.y0 + level.tileHeight);
        const rects = bucket.map((position) => {
          const t = tiles[position];
          return { x0: Math.max(cell.x0, t.x), y0: Math.max(cell.y0, t.y), x1: Math.min(cell.x1, t.x + level.tileWidth), y1: Math.min(cell.y1, t.y + level.tileHeight) };
        }).filter((q) => q.x1 > q.x0 && q.y1 > q.y0);
        for (const g of uncovered(cell, rects)) {
          out.push({ column, row, baseRect: { x: g.x0 * level.scaleX, y: g.y0 * level.scaleY, w: (g.x1 - g.x0) * level.scaleX, h: (g.y1 - g.y0) * level.scaleY } });
        }
      }
    }
    return out;
  }

  /** The parts of `cell` (x0, y0, x1, y1) that none of `rects` (inside it) covers, as rectangles: one per vertical strip
   * between the rectangles' x edges, one per gap in that strip. */
  function uncovered(cell, rects) {
    if (rects.some((q) => q.x0 <= cell.x0 && q.y0 <= cell.y0 && q.x1 >= cell.x1 && q.y1 >= cell.y1)) return [];
    const xs = [...new Set([cell.x0, cell.x1, ...rects.flatMap((q) => [q.x0, q.x1])])].sort((a, b) => a - b);
    const out = [];
    for (let i = 0; i + 1 < xs.length; i++) {
      const x0 = xs[i];
      const x1 = xs[i + 1];
      const spans = rects.filter((q) => q.x0 <= x0 && q.x1 >= x1).map((q) => [q.y0, q.y1]).sort((a, b) => a[0] - b[0]);
      let y = cell.y0;
      for (const [a, b] of spans) {
        if (a > y) out.push({ x0, y0: y, x1, y1: a });
        y = Math.max(y, b);
      }
      if (y < cell.y1) out.push({ x0, y0: y, x1, y1: cell.y1 });
    }
    return out;
  }

  function placeholderLevels(slide, levelIndex) {
    const out = [];
    for (let i = slide.levels.length - 1; i > levelIndex; i--) out.push(i);
    return out;
  }

  // ---- camera ----------------------------------------------------------------------------------------------------

  /** The camera that fits the whole base level, turned by `rotation` (radians), into the canvas; a neutral camera (scale 1,
   * centre 0,0) for a slide with no levels. */
  function fitCamera(slide, canvasW, canvasH, rotation = 0) {
    const base = slide.base;
    if (!base) return { centerX: 0, centerY: 0, scale: 1, rotation: 0, flipH: false, flipV: false };
    const turned = (a, b) => (rotation ? a * Math.abs(Math.cos(rotation)) + b * Math.abs(Math.sin(rotation)) : a);
    const scale = Math.min(canvasW / turned(base.columns, base.rows), canvasH / turned(base.rows, base.columns));
    return { centerX: base.columns / 2, centerY: base.rows / 2, scale, rotation, flipH: false, flipV: false };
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
  function magnification(slide, camera, _devicePixelRatio = 1) {
    const um = umPerCssPx(slide, camera);
    return um === null ? null : 10 / um;
  }

  function formatMagnification(m) {
    if (m == null || !Number.isFinite(m)) return "";
    if (m < 10 && Number(m.toFixed(1)) < 10) return `≈ ${m.toFixed(1)}×`;
    return `≈ ${Math.round(m)}×`;
  }

  /** "1/4", "1/16", "1/3.99": a level's scale as the HUD line and the level menu show it (its own ratio, not a power of two). */
  function levelRatioLabel(level) {
    const n = Number(level && level.scaleX);
    return `1/${Number.isFinite(n) && n > 0 ? Number(n.toPrecision(3)) : 1}`;
  }

  /** The slide's optical paths, as many as it has: [{ identifier, description? }] (a path the layout did not describe is only numbered). */
  function opticalPathsOf(slide) {
    const listed = slide && Array.isArray(slide.opticalPaths) ? slide.opticalPaths : [];
    const count = Math.max(listed.length, (slide && slide.base && slide.base.opticalPaths) || 1);
    return Array.from({ length: count }, (_, i) => listed[i] || { identifier: String(i + 1) });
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
    buildSlide, levelToBase, baseToLevel, tilesAcross, tilesDown, levelOfPath, hasPath, frameFor, chooseLevel, visibleTiles, missingCells, placeholderLevels, viewCellCount, boundedView,
    fitCamera, zoomAbout, panBy, screenToBase, baseToScreen, viewRect,
    magnification, formatMagnification, scaleBar, levelRatioLabel, opticalPathsOf, focalPlanesOf, coarsestOf,
  });
});

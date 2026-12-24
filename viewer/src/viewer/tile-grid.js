/**
 * DVTileGrid - the pure model of tile mode (docs/viewer.md "Tile mode"): a viewport shows rows x cols consecutive
 * images of its series (or frames of its multi-frame image) in a grid. No DOM; tile-mode.js draws it.
 *
 *   GRIDS                                 { "1x1": [1, 1] (off), "1x2", "2x2", "3x3", "4x4" }, each [rows, cols]
 *   positionsFor(seriesInfo, selected)    [{ imageIndex, frameIndex }] in scroll order: every frame of `selected` when it
 *                                         is a multi-frame image, else the series' images (kind "image"), frame 0.
 *                                         imageIndex counts the series' images, as getSeriesImageInstances does
 *   positionList(seriesInfo, selected)    the same positions as { length, at(i), indexOf(imageIndex, frameIndex) }, none
 *                                         of them built until asked for
 *   isFrames(seriesInfo, selected)        whether positionsFor lists frames
 *   clampFirst(first, count, grid)        0..max(0, count - rows*cols): the last page is always full
 *   stepRows(first, count, grid, rows)    `first` moved by `rows` rows (rows * cols positions), clamped: ±1 for the wheel
 *                                         and a drag step, ±rows for Page Up / Page Down
 *   rangeLabel(first, count, grid, noun)  "Images 9–17 / 117"; one position shown: "Image 5 / 5"
 *   cellRects(width, height, grid, gap)   the cells' rects [{ x, y, w, h }] in the area's px, row-major, `gap` px apart
 *   cellAt(rects, x, y)                   the cell under (x, y), or -1 (a gap or outside)
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.DVTileGrid = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";
  const { t } = typeof DVI18n !== "undefined" ? DVI18n : require("./i18n.js");

  const GRIDS = Object.freeze({
    "1x1": Object.freeze([1, 1]),
    "1x2": Object.freeze([1, 2]),
    "2x2": Object.freeze([2, 2]),
    "3x3": Object.freeze([3, 3]),
    "4x4": Object.freeze([4, 4]),
  });

  // NumberOfFrames as study-store.js getFrameCountForInstance reads it (a number or a DICOM string, 1 when absent).
  function frameCount(instance) {
    const raw = instance && instance.numberOfFrames;
    const n = Math.floor(Number(String(raw == null ? "" : raw).split("\\")[0]));
    return Number.isFinite(n) && n > 1 ? n : 1;
  }

  const imagesOf = (seriesInfo) => ((seriesInfo && seriesInfo.instances) || []).filter((inst) => inst && inst.kind === "image");

  function isFrames(seriesInfo, selected) {
    return !!selected && imagesOf(seriesInfo).includes(selected) && frameCount(selected) > 1;
  }

  function positionsFor(seriesInfo, selected) {
    const images = imagesOf(seriesInfo);
    if (isFrames(seriesInfo, selected)) {
      const imageIndex = images.indexOf(selected);
      return Array.from({ length: frameCount(selected) }, (_, frameIndex) => ({ imageIndex, frameIndex }));
    }
    return images.map((_, imageIndex) => ({ imageIndex, frameIndex: 0 }));
  }

  // The positions positionsFor lists, without listing them (a multi-frame instance can have a million frames):
  // { length, at(i) -> { imageIndex, frameIndex } | null, indexOf(imageIndex, frameIndex) -> index | -1 }. In a grid of
  // images, indexOf finds the frame's image.
  function positionList(seriesInfo, selected) {
    const images = imagesOf(seriesInfo);
    if (isFrames(seriesInfo, selected)) {
      const imageIndex = images.indexOf(selected);
      const length = frameCount(selected);
      return {
        length,
        at: (i) => (Number.isInteger(i) && i >= 0 && i < length ? { imageIndex, frameIndex: i } : null),
        indexOf: (image, frame) => (image === imageIndex && Number.isInteger(frame) && frame >= 0 && frame < length ? frame : -1),
      };
    }
    const length = images.length;
    return {
      length,
      at: (i) => (Number.isInteger(i) && i >= 0 && i < length ? { imageIndex: i, frameIndex: 0 } : null),
      indexOf: (image) => (Number.isInteger(image) && image >= 0 && image < length ? image : -1),
    };
  }

  const perPage = (grid) => grid[0] * grid[1];

  function clampFirst(first, count, grid) {
    const max = Math.max(0, count - perPage(grid));
    const n = Math.floor(Number(first) || 0);
    return Math.max(0, Math.min(max, n));
  }

  function stepRows(first, count, grid, rows) {
    return clampFirst(first + (Number(rows) || 0) * grid[1], count, grid);
  }

  function rangeLabel(first, count, grid, noun = "Images") {
    const start = clampFirst(first, count, grid);
    const shown = Math.min(perPage(grid), count - start);
    // `noun` is "Images" or "Frames" (an id: the words are the language's).
    const frames = noun === "Frames";
    if (shown <= 1) {
      const params = { index: Math.min(count, start + 1), count };
      return frames ? t("Frame {index} / {count}", params) : t("Image {index} / {count}", params);
    }
    const params = { first: start + 1, last: start + shown, count };
    return frames ? t("Frames {first}–{last} / {count}", params) : t("Images {first}–{last} / {count}", params);
  }

  function cellRects(areaWidth, areaHeight, grid, gap = 2) {
    const [rows, cols] = grid;
    const w = Math.max(1, Math.floor((areaWidth - gap * (cols - 1)) / cols));
    const h = Math.max(1, Math.floor((areaHeight - gap * (rows - 1)) / rows));
    const rects = [];
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) rects.push({ x: c * (w + gap), y: r * (h + gap), w, h });
    }
    return rects;
  }

  function cellAt(rects, x, y) {
    return rects.findIndex((r) => x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h);
  }

  return Object.freeze({ GRIDS, positionsFor, positionList, isFrames, clampFirst, stepRows, rangeLabel, cellRects, cellAt });
});

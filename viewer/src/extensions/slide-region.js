// A part of a whole slide as one small picture (docs/viewer.md "Extensions", images.render with a `region`), put together from the
// tiles of the coarsest level that has the detail asked for. It draws on a canvas of its own, not in a pane and not on its GPU.
//
//   drawSlideRegion({ DV, series, sop }, { region, focalPlane, opticalPath }, { maxSize, format, window }, signal)
//     -> Promise<{ blob, width, height, columns, rows, region, micronsPerPixel? } | null>
//        region: [x, y, width, height] in pixels of the largest level, as given and as drawn: cut to the slide, in whole pixels.
//        columns and rows are the slide's. null: nothing of it is on the slide, or `signal` was aborted. A tile that can't be read
//        is an error: a picture with a hole in it would be taken for the slide.
//   cutToSlide(region, { columns, rows }) -> the region in whole pixels on the slide, or null
const MOST_TILES = 1024;
const AT_ONCE = 6;

export function cutToSlide([x, y, width, height], { columns, rows }) {
  const left = Math.max(0, Math.floor(x));
  const top = Math.max(0, Math.floor(y));
  const right = Math.min(columns, Math.ceil(x + width));
  const bottom = Math.min(rows, Math.ceil(y + height));
  return right > left && bottom > top ? [left, top, right - left, bottom - top] : null;
}

// The coarsest level that is as fine as the picture; a coarser one when that takes too many tiles.
function levelFor(M, slide, view, scale, focalPlane, opticalPath) {
  const has = (level) => focalPlane < level.focalPlanes && opticalPath < level.opticalPaths;
  const from = M.chooseLevel(slide, scale, null, focalPlane, opticalPath);
  const usable = slide.levels.filter((level) => level.index >= from && has(level));
  return usable.find((level) => M.viewCellCount(level, view) <= MOST_TILES) || null;
}

/** The tile's pixels as RGBA. `window` is of a slide in grey, and one for all of its tiles. */
function pixelsOf(DV, meta, bytes, window) {
  const { width, height, sampleFormat } = meta;
  const out = new Uint8ClampedArray(width * height * 4).fill(255);
  if (sampleFormat === "rgb8" || sampleFormat === "rgba8") {
    const step = sampleFormat === "rgb8" ? 3 : 4;
    if (bytes.length !== width * height * step) throw new Error("a tile of the slide has another size than it says");
    for (let i = 0, o = 0; o < out.length; i += step, o += 4) {
      out[o] = bytes[i];
      out[o + 1] = bytes[i + 1];
      out[o + 2] = bytes[i + 2];
    }
    return out;
  }
  const slope = Number(meta.rescaleSlope ?? 1);
  const { samples, effectiveIntercept } = DV.gpuGraySamplesFromBytes({ ...meta, rescaleSlope: slope, rescaleIntercept: Number(meta.rescaleIntercept ?? 0) }, bytes);
  if (samples.length !== width * height) throw new Error("a tile of the slide has another size than it says");
  // As the panes' shaders do it (applyVoiWindow).
  const span = DV.gpuWindowWidth(window.width, window.isRange);
  const partOf = (value) => (span < 0 ? (value - window.center) / -span : (value - (window.center - 0.5)) / Math.max(span - 1, 1)) + 0.5;
  for (let i = 0; i < samples.length; i += 1) {
    const part = Math.min(Math.max(partOf(samples[i] * slope + effectiveIntercept), 0), 1);
    out[i * 4] = out[i * 4 + 1] = out[i * 4 + 2] = (meta.invert ? 1 - part : part) * 255;
  }
  return out;
}

function windowOf({ defaultWindowCenter: center, defaultWindowWidth: width, defaultWindowFromRange }) {
  return width > 0 && Number.isFinite(center) ? { center, width, isRange: defaultWindowFromRange === true } : { center: 128, width: 256 };
}

export async function drawSlideRegion({ DV, series, sop }, { region, focalPlane = 0, opticalPath = 0 }, { maxSize, format, window: given }, signal) {
  const M = globalThis.DVSlideModel;
  const source = DV.studySource;
  const pending = new Set();
  const cancel = () => source.cancel([...pending]);
  async function ask(action, payload) {
    const request = source.wsRequest(action, { studyInstanceUID: series.studyInstanceUID, ...payload, priority: "background" });
    if (request.requestId) pending.add(request.requestId);
    try {
      return await request;
    } finally {
      pending.delete(request.requestId);
    }
  }
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const { layout } = await ask("studies.wsiLayout", { seriesInstanceUID: series.seriesInstanceUID });
    if (signal.aborted) return null;
    const slide = M.buildSlide(layout, { warn() {} });
    const cut = slide.base && slide.base.sop === sop ? cutToSlide(region, slide.base) : null;
    if (!cut) return null;
    const [x, y, w, h] = cut;
    const view = { x, y, w, h };
    const level = levelFor(M, slide, view, Math.min(1, maxSize / Math.max(w, h)), focalPlane, opticalPath);
    if (!level) throw new Error("this part of the slide can't be drawn: it has no level that is small enough, or not this focal plane or optical path");
    const scale = Math.min(1 / level.scaleX, maxSize / Math.max(w, h));
    const canvas = new OffscreenCanvas(Math.max(1, Math.round(w * scale)), Math.max(1, Math.round(h * scale)));
    const context = canvas.getContext("2d");
    context.fillStyle = "#fff"; // where a slide has no tile there is no tissue
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.imageSmoothingQuality = "high";
    const [across, down] = [canvas.width / w, canvas.height / h];

    const tileOf = (of, frame) => ask("studies.wsiTile", { sopInstanceUID: of.sop, frameIndex: frame });
    // Of a slide in grey that of the middle of its smallest level: any part of it gets the same one.
    async function ownWindow() {
      const smallest = slide.levels.filter((one) => focalPlane < one.focalPlanes && opticalPath < one.opticalPaths).at(-1);
      const { columns, rows } = slide.base;
      const [middle] = M.visibleTiles(slide, smallest.index, { x: columns / 2, y: rows / 2, w: 1, h: 1 }, focalPlane, opticalPath);
      return middle ? windowOf((await tileOf(smallest, middle.frame)).texture) : windowOf({});
    }
    const window = given || (slide.base.monochrome ? await ownWindow() : null);

    async function draw({ frame, baseRect, uv }) {
      const { texture: meta, dataBytes } = await tileOf(level, frame);
      const raw = dataBytes instanceof Uint8Array ? dataBytes : new Uint8Array(dataBytes);
      const bytes = meta.compression === "gzip" ? await DV.gpuGunzipBytes(raw) : raw;
      if (signal.aborted) return null;
      const pixels = new ImageData(pixelsOf(DV, meta, bytes, window), meta.width, meta.height);
      const bitmap = await createImageBitmap(pixels, 0, 0, Math.round(uv[0] * meta.width), Math.round(uv[1] * meta.height));
      // To whole pixels: two tiles that meet within one would leave a line between them.
      const [left, right] = [baseRect.x, baseRect.x + baseRect.w].map((at) => Math.round((at - x) * across));
      const [top, bottom] = [baseRect.y, baseRect.y + baseRect.h].map((at) => Math.round((at - y) * down));
      return () => {
        if (right > left && bottom > top) context.drawImage(bitmap, left, top, right - left, bottom - top);
        bitmap.close();
      };
    }

    // In their order: of a level with frames over each other the later one is on top.
    const tiles = M.visibleTiles(slide, level.index, view, focalPlane, opticalPath);
    for (let i = 0; i < tiles.length && !signal.aborted; i += AT_ONCE) {
      for (const put of await Promise.all(tiles.slice(i, i + AT_ONCE).map(draw))) if (put) put();
    }
    if (signal.aborted) return null;
    const blob = await canvas.convertToBlob({ type: `image/${format}`, quality: 0.9 });
    const spacing = slide.pixelSpacingMm && Number(slide.pixelSpacingMm[1]);
    return {
      blob, width: canvas.width, height: canvas.height, columns: slide.base.columns, rows: slide.base.rows, region: cut,
      ...(spacing > 0 ? { micronsPerPixel: Number(((spacing * 1000) / across).toPrecision(6)) } : {}),
    };
  } catch (error) {
    if (signal.aborted) return null;
    cancel(); // the others of the tiles
    throw error;
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

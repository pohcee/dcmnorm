// The mask of a label as the result has it, plain JSON (docs/viewer.md "Masks in a task"). No page, no viewer.
//
//   an image or a frame   { size: [rows, columns], encoding: "rle", order: "rows", counts: [...] }
//   a slide               { size: [rows, columns] of the level it is of, tiles: [{ row, column, rows, columns, encoding, order, counts }] }
//
//   isMask(value)                        whether it is one that has something inside
//   readMask(given, sent) -> mask | null what a model or a host says, on the image; null: nothing on it. Throws when it can't be read.
//                                        sent: { width, height } of the picture it is of, { columns, rows } of the image; of a slide
//                                        also `region`, the part it is of in pixels of the image, and `level`, [rows, columns] of the mask
//   middleOf(mask, { columns, rows })    of what is inside, as a box: [x, y] in pixels of the image
//   decodePngs(answer) -> Promise        "png" masks of an answer as runs, in place: readMask reads the others at once
//   joined(a, b)                         both together, of one image
//   sharePart(a, b) -> 0 to 1            what two masks share, of what they cover together; masks of two levels share nothing
//   planesOf(mask, on)                   { size, planes }, as segmentations.add takes it
//   maskFrom({ size, planes }, level)    of what segmentations.mask gives of one image; null: nothing. level: of a slide, [rows, columns]
import "../viewer/segmentation-mask.js";

const { checkSize, decodeNow, fromPng, fromRuns, segError, toRuns } = globalThis.DVSegmentationMask;
const OUTSIDE = 2; // px of the picture that a point may be over its edge

const TILE = 256; // of a mask on a slide, as the viewer gives them
const MOST_PIXELS = 2 ** 26; // of a part of a level
const isCount = (v) => Number.isInteger(v) && v > 0;
const isSize = (size) => Array.isArray(size) && size.length === 2 && size.every(isCount);
const areRuns = ({ encoding, order, counts }, rows, columns) =>
  encoding === "rle" && order === "rows" && Array.isArray(counts) && counts.length > 1 &&
  counts.every((n, i) => (i ? isCount(n) : Number.isInteger(n) && n >= 0)) && counts.reduce((sum, n) => sum + n, 0) === rows * columns;
const isTile = (tile, [rows, columns]) =>
  !!tile && isCount(tile.rows) && isCount(tile.columns) && [[tile.row, rows], [tile.column, columns]].every(([at, end]) => Number.isInteger(at) && at >= 0 && at < end) && areRuns(tile, tile.rows, tile.columns);

export function isMask(value) {
  if (!value || typeof value !== "object" || !isSize(value.size)) return false;
  if (value.tiles === undefined) return areRuns(value, ...value.size);
  return Array.isArray(value.tiles) && value.tiles.length > 0 && value.tiles.every((tile) => isTile(tile, value.size));
}

const nameOf = ({ row, column, rows, columns }) => `${row}/${column}/${rows}/${columns}`;
const runs = (bytes, rows, columns) => ({ encoding: "rle", order: "rows", counts: toRuns(bytes, rows, columns) });

function whole(crop, rows, columns) {
  const out = new Uint8Array(rows * columns);
  for (let y = 0; y < crop.h; y += 1) out.set(crop.data.subarray(y * crop.w, (y + 1) * crop.w), (crop.y + y) * columns + crop.x);
  return out;
}

export function readMask({ mask, polygons, points }, { width, height, columns, rows, region = null, level = null, image = {} }) {
  if (image.slide && mask && mask.tiles && isMask(mask)) return structuredClone(mask); // as a result has it
  if (image.slide && !(region && level)) throw segError("DV_SEG_GRID", "of a slide a mask is of a part of it, or in tiles");
  const outlines = polygons || (points && [points]);
  const given = mask || { encoding: "polygons", polygons: outlines };
  const size = given.size || [height, width];
  if (given.encoding === "polygons" && Array.isArray(given.polygons)) {
    const isInside = ([x, y]) => x >= -OUTSIDE && y >= -OUTSIDE && x <= size[1] + OUTSIDE && y <= size[0] + OUTSIDE;
    if (!given.polygons.flat().every((p) => Array.isArray(p) && isInside(p))) throw segError("DV_SEG_GRID", "an outline is beside the picture");
  }
  if (image.slide) return onSlide(given, size, { width, height, columns, rows, region, level });
  checkSize(size, [rows, columns], { rows, columns });
  const crop = decodeNow(given, size, { rows, columns });
  return crop && { size: [rows, columns], ...runs(whole(crop, rows, columns), rows, columns) };
}

// What was found on a picture of a part of a slide, on the pixels of a level: in the tiles that have some.
function onSlide(given, size, { width, height, columns, rows, region, level }) {
  if (!isSize(size)) throw segError("DV_SEG_GRID", "size must be [rows, columns]");
  checkSize(size, [height, width], { rows: height, columns: width });
  const [down, across] = [level[0] / rows, level[1] / columns];
  const [left, top, wide, high] = [region[0] * across, region[1] * down, region[2] * across, region[3] * down];
  // The level's pixels whose centre is in the part.
  const [x0, y0] = [Math.max(0, Math.ceil(left - 0.5)), Math.max(0, Math.ceil(top - 0.5))];
  const [w, h] = [Math.min(level[1], Math.ceil(left + wide - 0.5)) - x0, Math.min(level[0], Math.ceil(top + high - 0.5)) - y0];
  if (!(w > 0 && h > 0) || w * h > MOST_PIXELS) throw segError("DV_SEG_LIMIT", "the part is too large or too small");
  let crop;
  if (given.encoding === "polygons") {
    const outlines = given.polygons.map((points) => points.map(([x, y]) => [left + (x / size[1]) * wide - x0, top + (y / size[0]) * high - y0]));
    crop = decodeNow({ encoding: "polygons", polygons: outlines }, [h, w], { rows: h, columns: w });
  } else {
    const found = decodeNow(given, size, { rows: size[0], columns: size[1] });
    if (!found) return null;
    const from = whole(found, size[0], size[1]);
    const xs = Array.from({ length: w }, (_, x) => Math.min(size[1] - 1, Math.floor(((x0 + x + 0.5 - left) / wide) * size[1])));
    const data = new Uint8Array(w * h);
    for (let y = 0; y < h; y += 1) {
      const row = Math.min(size[0] - 1, Math.floor(((y0 + y + 0.5 - top) / high) * size[0])) * size[1];
      for (let x = 0; x < w; x += 1) data[y * w + x] = from[row + xs[x]];
    }
    crop = { x: 0, y: 0, w, h, data };
  }
  return crop && inTiles({ ...crop, x: crop.x + x0, y: crop.y + y0 }, level);
}

function inTiles({ x, y, w, h, data }, level) {
  const tiles = [];
  for (let row = Math.floor(y / TILE) * TILE; row < y + h; row += TILE) {
    for (let column = Math.floor(x / TILE) * TILE; column < x + w; column += TILE) {
      const bytes = new Uint8Array(TILE * TILE);
      let any = false;
      for (let at = Math.max(y, row); at < Math.min(y + h, row + TILE); at += 1) {
        for (let to = Math.max(x, column); to < Math.min(x + w, column + TILE); to += 1) {
          if (!data[(at - y) * w + to - x]) continue;
          bytes[(at - row) * TILE + to - column] = 1;
          any = true;
        }
      }
      if (any) tiles.push({ row, column, rows: TILE, columns: TILE, ...runs(bytes, TILE, TILE) });
    }
  }
  return tiles.length ? { size: level, tiles } : null;
}

export function middleOf(mask, { columns, rows }) {
  const box = [Infinity, Infinity, 0, 0];
  for (const part of mask.tiles || [{ ...mask, row: 0, column: 0, rows: mask.size[0], columns: mask.size[1] }]) {
    let at = 0;
    part.counts.forEach((n, i) => {
      if (i % 2) {
        const [first, last] = [Math.floor(at / part.columns), Math.floor((at + n - 1) / part.columns)];
        const isOne = first === last;
        box[0] = Math.min(box[0], part.column + (isOne ? at % part.columns : 0));
        box[2] = Math.max(box[2], part.column + (isOne ? ((at + n - 1) % part.columns) + 1 : part.columns));
        box[1] = Math.min(box[1], part.row + first);
        box[3] = Math.max(box[3], part.row + last + 1);
      }
      at += n;
    });
  }
  return [((box[0] + box[2]) / 2) * (columns / mask.size[1]), ((box[1] + box[3]) / 2) * (rows / mask.size[0])];
}

export async function decodePngs(answer) {
  const lists = ((answer && answer.images) || []).flatMap((image) => (image && Array.isArray(image.labels) ? image.labels : []));
  for (const label of lists) {
    const mask = label && label.mask;
    if (!mask || mask.encoding !== "png") continue;
    try {
      const data = typeof mask.data === "string" ? Uint8Array.from(atob(mask.data.replace(/^data:[^,]*,/, "")), (c) => c.charCodeAt(0)) : mask.data;
      const [rows, columns] = mask.size;
      label.mask = { size: mask.size, ...runs(await fromPng(data, rows, columns), rows, columns) };
    } catch {
      label.mask = { encoding: "unreadable" }; // counted as one that doesn't fit
    }
  }
  return answer;
}

export function joined(a, b) {
  if (a.tiles) {
    const all = new Map(a.tiles.map((tile) => [nameOf(tile), tile]));
    for (const tile of b.tiles) {
      const other = all.get(nameOf(tile));
      const { rows, columns } = tile;
      all.set(nameOf(tile), other ? { ...tile, ...joined({ ...other, size: [rows, columns], tiles: undefined }, { ...tile, tiles: undefined }), size: undefined } : tile);
    }
    return { size: a.size, tiles: [...all.values()].map(({ row, column, rows, columns, encoding, order, counts }) => ({ row, column, rows, columns, encoding, order, counts })) };
  }
  const [rows, columns] = a.size;
  const [one, other] = [fromRuns(a, rows, columns), fromRuns(b, rows, columns)];
  for (let i = 0; i < one.length; i += 1) one[i] |= other[i];
  return { size: a.size, ...runs(one, rows, columns) };
}

// Pixels inside, of both and of either.
function shared(a, b) {
  const [left, right] = [{ counts: a, at: 0, left: a[0] }, { counts: b, at: 0, left: b[0] }];
  let [both, either] = [0, 0];
  while (left.at < left.counts.length && right.at < right.counts.length) {
    const n = Math.min(left.left, right.left);
    const inside = (left.at % 2) + (right.at % 2);
    if (inside === 2) both += n;
    if (inside) either += n;
    for (const one of [left, right]) {
      one.left -= n;
      if (!one.left) one.left = one.counts[(one.at += 1)] || 0;
    }
  }
  return [both, either];
}
const pixelsIn = (counts) => counts.reduce((sum, n, i) => sum + (i % 2 ? n : 0), 0);

export function sharePart(a, b) {
  if (a.size[0] !== b.size[0] || a.size[1] !== b.size[1] || !a.tiles !== !b.tiles) return 0;
  if (!a.tiles) {
    const [both, either] = shared(a.counts, b.counts);
    return both / either;
  }
  const others = new Map(b.tiles.map((tile) => [nameOf(tile), tile]));
  let [both, either] = [0, 0];
  for (const tile of a.tiles) {
    const other = others.get(nameOf(tile));
    others.delete(nameOf(tile));
    const [p, q] = other ? shared(tile.counts, other.counts) : [0, pixelsIn(tile.counts)];
    both += p;
    either += q;
  }
  for (const { counts } of others.values()) either += pixelsIn(counts);
  return both / either;
}

export function planesOf(mask, on) {
  if (!mask.tiles) return { size: mask.size, planes: [{ on, encoding: "rle", order: "rows", counts: mask.counts }] };
  const [{ rows, columns }] = mask.tiles;
  return { size: [rows, columns], planes: mask.tiles.map(({ row, column, counts }) => ({ on, tile: { row, column }, encoding: "rle", order: "rows", counts })) };
}

export function maskFrom({ size, planes }, level = null) {
  if (!level) return planes.length && planes[0].counts.length > 1 ? { size, encoding: "rle", order: "rows", counts: [...planes[0].counts] } : null;
  const [rows, columns] = size;
  const tiles = planes.filter(({ counts }) => counts.length > 1).map(({ tile, counts }) => ({ ...tile, rows, columns, encoding: "rle", order: "rows", counts: [...counts] }));
  return tiles.length ? { size: level, tiles } : null;
}

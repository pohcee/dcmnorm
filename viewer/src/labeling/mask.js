// The mask of a label as the result has it, plain JSON (docs/viewer.md "Masks in a task"). No page, no viewer.
//
//   an image or a frame   { size: [rows, columns], encoding: "rle", order: "rows", counts: [...] }
//   a slide               { size: [rows, columns] of the level it is of, tiles: [{ row, column, rows, columns, encoding, order, counts }] }
//
//   isMask(value)                        whether it is one that has something inside
//   readMask(given, sent) -> mask | null what a model or a host says, on the image; null: nothing on it. Throws when it can't be read.
//                                        sent: { width, height } of the picture it is of, { columns, rows } of the image
//   decodePngs(answer) -> Promise        "png" masks of an answer as runs, in place: readMask reads the others at once
//   joined(a, b)                         both together, of one image
//   sharePart(a, b) -> 0 to 1            what two masks share, of what they cover together; masks of two levels share nothing
//   planesOf(mask, on)                   { size, planes }, as segmentations.add takes it
//   maskFrom({ size, planes }, level)    of what segmentations.mask gives of one image; null: nothing. level: of a slide, [rows, columns]
import "../viewer/segmentation-mask.js";

const { checkSize, decodeNow, fromPng, fromRuns, segError, toRuns } = globalThis.DVSegmentationMask;
const OUTSIDE = 2; // px of the picture that a point may be over its edge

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

const runs = (bytes, rows, columns) => ({ encoding: "rle", order: "rows", counts: toRuns(bytes, rows, columns) });

function whole(crop, rows, columns) {
  const out = new Uint8Array(rows * columns);
  for (let y = 0; y < crop.h; y += 1) out.set(crop.data.subarray(y * crop.w, (y + 1) * crop.w), (crop.y + y) * columns + crop.x);
  return out;
}

export function readMask({ mask, polygons, points }, { width, height, columns, rows }) {
  const outlines = polygons || (points && [points]);
  const given = mask || { encoding: "polygons", polygons: outlines };
  const size = given.size || [height, width];
  if (given.encoding === "polygons" && Array.isArray(given.polygons)) {
    const isInside = ([x, y]) => x >= -OUTSIDE && y >= -OUTSIDE && x <= size[1] + OUTSIDE && y <= size[0] + OUTSIDE;
    if (!given.polygons.flat().every((p) => Array.isArray(p) && isInside(p))) throw segError("DV_SEG_GRID", "an outline is beside the picture");
  }
  checkSize(size, [rows, columns], { rows, columns });
  const crop = decodeNow(given, size, { rows, columns });
  return crop && { size: [rows, columns], ...runs(whole(crop, rows, columns), rows, columns) };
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
  const nameOf = ({ row, column, rows, columns }) => `${row}/${column}/${rows}/${columns}`;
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

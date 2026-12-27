// The masks that code hands over (src/viewer/segmentation-mask.js), against pixels worked out by hand, and those of a segment's edits.
const test = require("node:test");
const assert = require("node:assert/strict");
const zlib = require("node:zlib");
const K = require("../src/viewer/segmentation-mask.js");
const M = require("../src/viewer/segmentation-model.js");

const at = (rows, columns, isIn) => Uint8Array.from({ length: rows * columns }, (_, i) => (isIn(i % columns, Math.floor(i / columns)) ? 1 : 0));
// The whole plane of a crop.
const whole = (crop, rows, columns) => at(rows, columns, (x, y) => crop && x >= crop.x && y >= crop.y && x < crop.x + crop.w && y < crop.y + crop.h && crop.data[(y - crop.y) * crop.w + x - crop.x]);
const decode = async (plane, size, [rows, columns] = size) => whole(await K.decodePlane(plane, size, { rows, columns }), rows, columns);
const codeOf = async (fn) => {
  try {
    await fn();
  } catch (error) {
    return error.code;
  }
  return "taken";
};

const crc = (() => {
  const table = Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1; return n >>> 0; });
  return (bytes) => { let c = ~0; for (const b of bytes) c = table[(c ^ b) & 255] ^ (c >>> 8); return ~c >>> 0; };
})();
const ADAM7 = [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]];
// A PNG with every filter in turn. depth and colour can be wrong ones.
function png(data, rows, columns, { interlaced = false, depth = 8, colour = 0 } = {}) {
  const passes = interlaced ? ADAM7 : [[0, 0, 1, 1]];
  const raw = [];
  for (const [x0, y0, dx, dy] of passes) {
    const w = Math.ceil((columns - x0) / dx);
    const h = Math.ceil((rows - y0) / dy);
    if (w <= 0 || h <= 0) continue;
    let above = new Uint8Array(w);
    for (let y = 0; y < h; y++) {
      const line = Uint8Array.from({ length: w }, (_, x) => data[(y0 + y * dy) * columns + x0 + x * dx]);
      const filter = y % 5;
      raw.push(filter);
      for (let x = 0; x < w; x++) {
        const [a, b, c] = [x ? line[x - 1] : 0, above[x], x ? above[x - 1] : 0];
        const p = a + b - c;
        const paeth = Math.abs(p - a) <= Math.abs(p - b) && Math.abs(p - a) <= Math.abs(p - c) ? a : Math.abs(p - b) <= Math.abs(p - c) ? b : c;
        raw.push((line[x] - [0, a, b, (a + b) >> 1, paeth][filter]) & 255);
      }
      above = line;
    }
  }
  const chunk = (type, body) => {
    const bytes = Buffer.concat([Buffer.from(type), body]);
    const [length, sum] = [Buffer.alloc(4), Buffer.alloc(4)];
    length.writeUInt32BE(body.length);
    sum.writeUInt32BE(crc(bytes));
    return Buffer.concat([length, bytes, sum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(columns, 0);
  header.writeUInt32BE(rows, 4);
  header.set([depth, colour, 0, 0, interlaced ? 1 : 0], 8);
  const packed = zlib.deflateSync(Buffer.from(raw));
  return new Uint8Array(Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header), chunk("IDAT", packed.subarray(0, 9)), chunk("IDAT", packed.subarray(9)), chunk("IEND", Buffer.alloc(0))]));
}

test("every encoding of a mask of 33 x 35 is the same pixels", async () => {
  const [rows, columns] = [33, 35];
  const mask = at(rows, columns, (x, y) => (x >= 3 && x < 20 && y >= 5 && y < 30 && !(x >= 8 && x < 12 && y >= 9 && y < 14)) || (x === 34 && y > 20) || (y === 32 && x < 2));
  const rect = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
  const grey = Uint8Array.from(mask, (v, i) => (v ? 1 + (i * 7) % 255 : 0));
  const planes = {
    bytes: { encoding: "bytes", data: Uint8Array.from(mask, (v) => v * 200) },
    buffer: { encoding: "bytes", data: mask.slice().buffer },
    bits: K.encodePlane(mask, rows, columns, "bits"),
    rows: K.encodePlane(mask, rows, columns, "rle", "rows"),
    columns: K.encodePlane(mask, rows, columns, "rle", "columns"),
    typed: { encoding: "rle", order: "rows", counts: Uint32Array.from(K.toRuns(mask, rows, columns)) },
    polygons: { encoding: "polygons", polygons: [rect(3, 5, 20, 30), rect(8, 9, 12, 14), rect(34, 21, 35, 33), rect(0, 32, 2, 33)] },
    png: { encoding: "png", data: png(grey, rows, columns) },
    interlaced: { encoding: "png", data: png(grey, rows, columns, { interlaced: true }) },
    blob: { encoding: "png", data: new Blob([png(grey, rows, columns)]) },
    fraction: { encoding: "fraction", data: mask },
  };
  for (const [name, plane] of Object.entries(planes)) assert.deepEqual(await decode(plane, [rows, columns]), mask, name);
  assert.equal(planes.bits.data.length, Math.ceil((rows * columns) / 8)); // no padding at a row's end
});

test("run lengths: the order they count in, and a first run of none", async () => {
  // 2 rows of 3, only the top right pixel inside.
  const topRight = Uint8Array.of(0, 0, 1, 0, 0, 0);
  assert.deepEqual(await decode({ encoding: "rle", order: "rows", counts: [2, 1, 3] }, [2, 3]), topRight);
  assert.deepEqual(await decode({ encoding: "rle", order: "columns", counts: [4, 1, 1] }, [2, 3]), topRight);
  assert.deepEqual(await decode({ encoding: "rle", order: "rows", counts: [0, 6] }, [2, 3]), new Uint8Array(6).fill(1));
  assert.deepEqual(K.toRuns(Uint8Array.of(1, 1, 0, 0, 0, 0), 2, 3, "columns"), [0, 1, 1, 1, 3]);
  for (const bad of [{ counts: [2, 1, 3] }, { order: "rows", counts: [2, 1, 2] }, { order: "rows", counts: [2, 1, 4] }, { order: "rows", counts: [2, 0, 4] }, { order: "rows", counts: [1.5, 4.5] }, { order: "rows", counts: "213" }]) {
    assert.equal(await codeOf(() => decode({ encoding: "rle", ...bad }, [2, 3])), "DV_SEG_ENCODING", JSON.stringify(bad));
  }
});

test("another size: the pixel whose center is nearest, both ways", async () => {
  // From 17 x 18 to 33 x 35. floor((2x + 1) * 18 / 70): 0 -> 0, 1 -> 0, 2 -> 1, 17 -> 9, 34 -> 17. floor((2y + 1) * 17 / 66): 0 -> 0, 1 -> 0, 2 -> 1, 16 -> 8, 32 -> 16.
  const small = at(17, 18, (x, y) => x === 9 && y === 8);
  const big = await decode({ encoding: "bytes", data: small }, [17, 18], [33, 35]);
  const inside = [...big].flatMap((v, i) => (v ? [[i % 35, Math.floor(i / 35)]] : []));
  assert.deepEqual(inside, [[17, 16], [18, 16]]); // columns 17 and 18 come from 9 (630/70 = 9, 666/70 = 9.5), row 16 from 8 (561/66 = 8.5), 17 from 9 (595/66 = 9.02)
  // Back: x of 18 comes from floor((2x + 1) * 35 / 36): 9 -> 18. y of 17 from floor((2y + 1) * 33 / 34): 8 -> 16.
  const again = await decode({ encoding: "bytes", data: big }, [33, 35], [17, 18]);
  assert.deepEqual([...again].flatMap((v, i) => (v ? [[i % 18, Math.floor(i / 18)]] : [])), [[9, 8]]);
  // Corners go to corners.
  const corners = await decode({ encoding: "bytes", data: at(17, 18, (x, y) => (x === 0 || x === 17) && (y === 0 || y === 16)) }, [17, 18], [33, 35]);
  assert.deepEqual([corners[0], corners[34], corners[32 * 35], corners[33 * 35 - 1]], [1, 1, 1, 1]);
  // Outlines are scaled as points, so that their edges are at the image's own fineness: 0 to 3 of 18 is 0 to 5.83 of 35.
  const outline = await decode({ encoding: "polygons", polygons: [[[0, 0], [3, 0], [3, 17], [0, 17]]] }, [17, 18], [33, 35]);
  assert.equal(outline.reduce((a, b) => a + b, 0), 33 * 6);
});

test("which sizes are taken", async () => {
  const image = { rows: 33, columns: 35 };
  const ask = (...given) => codeOf(() => K.checkSize(given[0], given[1], image, given[2]));
  assert.equal(await ask([33, 35]), "taken");
  assert.equal(await ask([17, 18], [33, 35]), "taken");
  assert.equal(await ask([16, 17], [33, 35]), "taken"); // rounded down
  for (const given of [[[35, 33]], [[17, 18]], [[33, 35], [35, 33]], [[33, 33], [33, 35]], [[17, 17.5], [33, 35]], ["33x35"], [undefined]]) assert.equal(await ask(...given), "DV_SEG_GRID", JSON.stringify(given));
  assert.equal(await ask([33, 33], [33, 35], true), "taken");
});

test("what isn't what its encoding says", async () => {
  const good = png(new Uint8Array(12), 3, 4);
  const cases = {
    short: { encoding: "bytes", data: new Uint8Array(11) },
    list: { encoding: "bytes", data: [1, 2] },
    bits: { encoding: "bits", data: new Uint8Array(3) },
    none: { encoding: "gif", data: good },
    text: { encoding: "png", data: new TextEncoder().encode("not a picture") },
    cut: { encoding: "png", data: good.subarray(0, good.length - 14) },
    size: { encoding: "png", data: png(new Uint8Array(12), 4, 3) },
    color: { encoding: "png", data: png(new Uint8Array(12), 3, 4, { colour: 3 }) },
    deep: { encoding: "png", data: png(new Uint8Array(12), 3, 4, { depth: 16 }) },
    damaged: { encoding: "png", data: good.map((v, i) => (i > 45 && i < 52 ? v ^ 255 : v)) },
    points: { encoding: "polygons", polygons: [[[0, 0], [1, 1]]] },
    number: { encoding: "polygons", polygons: [[[0, 0], [1, 1], [NaN, 2]]] },
  };
  for (const [name, plane] of Object.entries(cases)) assert.equal(await codeOf(() => decode(plane, [3, 4])), "DV_SEG_ENCODING", name);
});

test("a center on an edge counts for the shape to its right or below: two shapes side by side share no pixel and leave none out", () => {
  const left = K.fillPolygons([[[0, 0], [2.5, 0], [2.5, 4], [0, 4]]], 4, 6);
  const right = K.fillPolygons([[[2.5, 0], [6, 0], [6, 4], [2.5, 4]]], 4, 6);
  assert.deepEqual(whole(left, 4, 6).map((v, i) => v + whole(right, 4, 6)[i]), new Uint8Array(24).fill(1));
  const slanted = [[0.5, 0.5], [5.5, 3.5]];
  const above = K.fillPolygons([[[0, 0], [6, 0], [6, 3.8], ...slanted.slice().reverse(), [0, 0.2]]], 4, 6);
  const below = K.fillPolygons([[[0, 0.2], ...slanted, [6, 3.8], [6, 4], [0, 4]]], 4, 6);
  assert.deepEqual(whole(above, 4, 6).map((v, i) => v + whole(below, 4, 6)[i]), new Uint8Array(24).fill(1));
});

test("a brush smaller than a pixel still takes the pixel it is on, and one outside the image none", () => {
  const plane = { rows: 10, columns: 10, matrix: [1, 0, 0, 1, 0, 0], inverse: [1, 0, 0, 1, 0, 0] };
  assert.deepEqual(whole(K.strokeCrop([3.1, 4.1], [3.1, 4.1], { radius: 0.1 }, plane), 10, 10), at(10, 10, (x, y) => x === 3 && y === 4));
  assert.equal(K.strokeCrop([-5, -5], [-4, -9], { radius: 1 }, plane), null);
  // Over a plane of twice the pixels: what is inside there, by the centers there.
  const fine = K.strokeCrop([5, 5], [5, 5], { radius: 1 }, { rows: 20, columns: 20, matrix: [2, 0, 0, 2, 0, 0], inverse: [0.5, 0, 0, 0.5, 0, 0] });
  assert.equal(fine.data.reduce((a, b) => a + b, 0), 12);
});

test("which segments an edit changed, before it is committed", () => {
  const plane = { rows: 40, columns: 40, geometry: null, sources: [{ sop: "1", frame: 0 }] };
  const m = new M.Segmentation({ id: "s", grid: { kind: "image", planes: [plane, { ...plane, sources: [{ sop: "1", frame: 1 }] }] } });
  m.addSegment({ uid: "a" });
  m.addSegment({ uid: "b" });
  const box = (x, y, w, h) => ({ x, y, w, h, data: new Uint8Array(w * h).fill(1) });
  const first = m.beginEdit();
  first.paint(1, 0, box(0, 0, 10, 10));
  first.commit();
  const second = m.beginEdit();
  second.paint(2, 0, box(5, 5, 10, 10));
  second.paint(2, 1, box(5, 5, 1, 1));
  second.paint(1, 1, box(20, 20, 1, 1));
  second.paint(1, 1, box(20, 20, 1, 1), { erase: true });
  assert.deepEqual([...second.changedSlots()].map(([slot, planes]) => [slot, [...planes]]).sort(), [[1, [0]], [2, [0, 1]]]);
  // A copy shares the tiles until one of the two changes.
  second.commit();
  const copy = new M.Segmentation({ id: "c", grid: m.grid });
  copy.copyFrom(m, [1, 0]);
  const third = copy.beginEdit();
  third.paint(1, 1, box(0, 0, 40, 40), { erase: true });
  third.commit();
  assert.equal(copy.maskOf(1, 1), null);
  assert.equal(m.maskOf(1, 0).reduce((a, b) => a + b, 0), 75);
  assert.equal(copy.maskOf(2, 0).reduce((a, b) => a + b, 0), 1);
});

test("a copy on images that are larger than the file's frames has each pixel where it was", () => {
  const places = [{ rows: 300, columns: 310, sources: [] }];
  const m = new M.Segmentation({ id: "s", grid: { kind: "planes", planes: places } });
  m.addSegment({ uid: "a" });
  m.addSegment({ uid: "b" });
  m.addFrame(1, 0, { x: 0, y: 0, w: 260, h: 257, data: new Uint8Array(260 * 257).fill(1) }); // a whole tile, and some of the others
  m.addFrame(2, 0, { x: 300, y: 290, w: 10, h: 10, data: new Uint8Array(100).fill(1) });
  const copy = new M.Segmentation({ id: "c", grid: { kind: "planes", planes: [{ rows: 512, columns: 600, sources: [] }, { rows: 512, columns: 600, sources: [] }] } });
  copy.copyFrom(m, [-1, 0], [37, 101]);
  for (const slot of [1, 2]) {
    const [there, here] = [m.maskOf(slot, 0), copy.maskOf(slot, 1)];
    for (let y = 0; y < 512; y++) for (let x = 0; x < 600; x++) {
      const [u, v] = [x - 37, y - 101];
      const wanted = u >= 0 && v >= 0 && u < 310 && v < 300 ? there[v * 310 + u] : 0;
      if (here[y * 600 + x] !== wanted) assert.fail(`${slot} at ${x}, ${y}`);
    }
  }
  assert.equal(copy.maskOf(1, 0), null);
});

test("a file's planes that name no image are of the nearest one, or of none", () => {
  const at = (z, sources = []) => ({ rows: 4, columns: 4, sources, geometry: { position: [0, 0, z], row: [1, 0, 0], column: [0, 1, 0], spacing: [1, 1] } });
  const file = { kind: "planes", stepMm: 2, planes: [at(0.9), at(4, [{ sop: "own", frame: 0 }]), at(50)] };
  const images = { kind: "planes", stepMm: 2, planes: [0, 2, 4, 6].map((z) => at(z, [{ sop: `z${z}`, frame: 0 }])) };
  const { grid, planeOf } = M.extendGrid(file, images);
  const of = (from) => grid.planes[planeOf.indexOf(from)].sources.map((s) => s.sop);
  assert.deepEqual([of(0), of(1), of(2)], [["z0"], ["own"], []]);
});

test("the names that the tab offers: each once, with codes that are whole", () => {
  const { LIST, find } = require("../src/viewer/segmentation-codes.js");
  assert.equal(new Set(LIST.map((e) => e.name().toLowerCase())).size, LIST.length);
  assert.equal(new Set(LIST.map((e) => e.type.value)).size, LIST.length);
  for (const { type, category } of LIST) for (const code of [type, category]) assert.ok(/^\d+$/.test(code.value) && code.scheme === "SCT" && code.meaning && code.meaning.length <= 64);
  assert.equal(find(" liver ").type.value, "10200004");
  assert.equal(find("Something else"), null);
});

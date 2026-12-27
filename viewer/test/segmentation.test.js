const test = require("node:test");
const assert = require("node:assert/strict");
const M = require("../src/viewer/segmentation-model.js");

const { TILE } = M;
const g = (z, { position = [-10, -20, z], row = [1, 0, 0], column = [0, 1, 0], spacing = [0.8, 0.7] } = {}) => ({ position, row, column, spacing });
const grid = (rows, columns, slices = 3, step = 2.5) => ({
  kind: "planes", frameOfReference: "1.9", stepMm: step,
  planes: Array.from({ length: slices }, (_, k) => ({ rows, columns, geometry: g(k * step), sources: [{ sop: `1.${k}`, frame: 0 }] })),
});
const model = (rows = 300, columns = 520, slices = 3) => {
  const m = new M.Segmentation({ id: "s", grid: grid(rows, columns, slices) });
  m.addSegment({ uid: "a", name: "A" });
  m.addSegment({ uid: "b", name: "B" });
  return m;
};
const box = (x, y, w, h, value = 1) => ({ x, y, w, h, data: new Uint8Array(w * h).fill(value) });
const countOf = (m, slot, plane) => (m.maskOf(slot, plane) || []).reduce((n, v) => n + v, 0);

test("a mask over the border of tiles: its pixels, their count, the volume and the middle", () => {
  const m = model();
  m.addFrame(1, 0, box(250, 250, 12, 12));
  m.addFrame(1, 1, box(0, 0, 520, 300));
  assert.equal(countOf(m, 1, 0), 144);
  assert.equal(countOf(m, 1, 1), 520 * 300);
  const got = m.measure(1);
  assert.equal(got.pixels, 144 + 520 * 300);
  assert.equal(got.planes, 2);
  assert.equal(got.middle, 1);
  assert.ok(Math.abs(got.volumeMl - (got.pixels * 0.8 * 0.7 * 2.5) / 1000) < 1e-9);
  assert.equal(got.areaMm2, null);
  // A tile that is one value all over is one number.
  assert.equal(m.layers[0].planes.get(1).get(0).v, 1);
  assert.equal(m.bytes % (TILE * TILE), 0);
});

test("two segments of a file on the same pixels go to two layers, and neither loses any", () => {
  const m = model();
  m.addFrame(1, 0, box(10, 10, 20, 20));
  m.addFrame(2, 1, box(10, 10, 5, 5));
  m.addFrame(2, 0, box(20, 20, 20, 20));
  assert.equal(m.layers.length, 2);
  assert.deepEqual([countOf(m, 1, 0), countOf(m, 2, 0), countOf(m, 2, 1)], [400, 400, 25]);
  assert.deepEqual(m.segmentsAt(0, 25, 25).map((s) => s.uid).sort(), ["a", "b"]);
});

test("over 255 segments the values get wider, and nothing is lost", () => {
  const m = model();
  m.addFrame(1, 0, box(1, 1, 3, 3));
  for (let i = 3; i <= 300; i++) m.addSegment({ uid: `s${i}` });
  m.addFrame(300, 0, box(10, 10, 4, 4));
  assert.deepEqual([countOf(m, 1, 0), countOf(m, 300, 0), countOf(m, 44, 0)], [9, 16, 0]);
});

test("an edit: replaces, allows overlap, spares what is locked; back and again tile for tile", () => {
  const m = model();
  m.addFrame(1, 0, box(0, 0, 100, 100));
  m.addFrame(2, 0, box(200, 0, 100, 100));
  const before = m.layers.map((l) => l.planes.get(0) && [...l.planes.get(0)].map(([i, t]) => [i, typeof t.v === "number" ? t.v : Array.from(t.v)]));
  const bytes = m.bytes;
  const edit = m.beginEdit();
  assert.equal(edit.paint(1, 0, box(150, 50, 100, 10)), true);
  const step = edit.commit();
  assert.deepEqual([countOf(m, 1, 0), countOf(m, 2, 0)], [10000 + 1000, 10000 - 500]);
  step.swap();
  assert.deepEqual([countOf(m, 1, 0), countOf(m, 2, 0)], [10000, 10000]);
  assert.deepEqual(m.layers.map((l) => l.planes.get(0) && [...l.planes.get(0)].map(([i, t]) => [i, typeof t.v === "number" ? t.v : Array.from(t.v)])), before);
  assert.equal(m.bytes, bytes);
  step.swap();
  assert.deepEqual([countOf(m, 1, 0), countOf(m, 2, 0)], [11000, 9500]);
  step.swap();
  // Overlap: both keep the pixels.
  const over = m.beginEdit();
  over.paint(1, 0, box(150, 50, 100, 10), { overlap: "allow" });
  const kept = over.commit();
  assert.deepEqual([countOf(m, 1, 0), countOf(m, 2, 0)], [11000, 10000]);
  kept.swap();
  assert.deepEqual([countOf(m, 1, 0), countOf(m, 2, 0)], [10000, 10000]);
  kept.swap();
  m.bySlot(2).locked = true;
  const spared = m.beginEdit();
  spared.paint(1, 0, box(200, 0, 100, 40));
  spared.paint(null, 0, box(200, 0, 100, 40), { erase: true });
  assert.equal(countOf(m, 2, 0), 10000);
  assert.equal(m.beginEdit().commit(), null);
});

test("fractions: the higher counts, erasing takes away, and half is in", () => {
  const m = new M.Segmentation({ id: "f", grid: grid(20, 20) });
  m.addSegment({ uid: "p" }, { fraction: true });
  m.addFrame(1, 0, { x: 2, y: 2, w: 3, h: 1, data: Uint8Array.of(50, 100, 200) }, { scale: 255 / 200 });
  assert.deepEqual(Array.from(m.maskOf(1, 0, { fraction: true }).slice(42, 45)), [64, 128, 255]);
  assert.equal(countOf(m, 1, 0), 2);
  const edit = m.beginEdit();
  edit.paint(1, 0, { x: 2, y: 2, w: 3, h: 1, data: Uint8Array.of(100, 100, 100) });
  edit.paint(1, 0, { x: 4, y: 2, w: 1, h: 1, data: Uint8Array.of(200) }, { erase: true });
  assert.deepEqual(Array.from(m.maskOf(1, 0, { fraction: true }).slice(42, 45)), [100, 128, 55]);
});

test("the plane of an image: by the named source, else by its place in the patient, else none", () => {
  const { planes, ...rest } = grid(10, 20);
  const of = { planes, ...rest };
  const image = (z, given = {}) => ({ sop: "9.9", frame: 0, rows: 20, columns: 40, frameOfReference: "1.9", geometry: g(z, { spacing: [0.4, 0.35], position: [-10.175, -20.2, z] }), ...given });
  // Half the pixel size over the same area: outer corners coincide, so (x, y) is at (x/2, y/2).
  const at = M.planeFor(of, image(2.6));
  assert.equal(at.plane, 1);
  assert.ok(M.apply(at.matrix, [40, 20]).every((v, i) => Math.abs(v - [20, 10][i]) < 1e-6));
  assert.ok(M.apply(M.invert(at.matrix), [20, 10]).every((v, i) => Math.abs(v - [40, 20][i]) < 1e-6));
  assert.equal(M.planeFor(of, image(6.5)), null); // beyond half a step
  assert.equal(M.planeFor(of, image(2.6, { frameOfReference: "1.8" })), null);
  assert.equal(M.planeFor(of, image(2.6, { geometry: g(2.6, { row: [0, 1, 0], column: [0, 0, 1] }) })), null);
  assert.equal(M.planeFor(of, { sop: "1.2", frame: 0, rows: 10, columns: 20, geometry: null, frameOfReference: null }).plane, 2);
  assert.equal(M.planeFor(of, { sop: "1.2", frame: 0, rows: 11, columns: 20, geometry: null, frameOfReference: null }), null); // another size without a place
  assert.equal(M.planeFor(of, { sop: "1.2", frame: 1, rows: 10, columns: 20, geometry: null, frameOfReference: null }), null);
});

test("the outline runs along the pixels' edges, once at the border of two tiles", () => {
  const { edgesOf } = require("../src/viewer/segmentation-layer.js");
  const m = model(300, 520);
  m.addFrame(1, 0, box(250, 10, 12, 3)); // 6 columns in one tile, 6 in the next
  const tiles = m.layers[0].planes.get(0);
  const lengths = [0, 1].map((i) => {
    const [tile, left, right] = [tiles.get(i), tiles.get(i - 1), tiles.get(i + 1)];
    const runs = edgesOf({ tile, left, right, above: null, below: null, x0: i * TILE, y0: 0, w: TILE, h: TILE });
    const list = runs.get(1);
    let n = 0;
    for (let k = 0; k < list.length; k += 4) n += Math.abs(list[k + 2] - list[k]) + Math.abs(list[k + 3] - list[k + 1]);
    return n;
  });
  assert.equal(lengths[0] + lengths[1], 2 * (12 + 3)); // no line where the tiles meet
});

test("what a file's frames are of: sources, places, a label map's values and its background", async () => {
  const { loadWasm, repoFile } = await import("./fixtures.mjs");
  const wasm = await loadWasm();
  const read = (name) => {
    const bytes = repoFile(`seg/${name}.dcm`);
    const source = { size: bytes.length, read: (o, n) => bytes.subarray(o, o + n) };
    return { handle: wasm.readSegmentation(source), source };
  };
  const { createSegmentationOps } = await import("../src/core/decode/segmentation-ops.js");
  const S = await import("./segmentation-fixtures.mjs");
  for (const name of ["binary", "binary_deflated", "labelmap", "labelmap_rle", "labelmap16", "xray", "cine"]) {
    const { source } = read(name);
    const { ops, dispose } = createSegmentationOps({ wasm, syncSource: () => source });
    const file = { id: name, readable: null };
    const description = ops.segmentation({ file }).result;
    const { model: m, frames, values } = M.fromDescription(description, { id: name, title: name });
    const { frames: crops } = ops.segmentationFrames({ file, frames: frames.map((f) => f.index) }).result;
    for (const f of frames) {
      const { crop } = crops.find((c) => c.index === f.index);
      if (f.slot === null) m.addLabels(f.plane, crop, values);
      else m.addFrame(f.slot, f.plane, crop);
    }
    dispose();
    assert.equal(m.segments.length, 2, name);
    const slices = name === "xray" ? [1] : [0, 1, 2, 3, 4];
    for (const k of slices) {
      const image = name === "xray" ? { sop: "1.2.826.0.1.3680043.10.1561.33", frame: 0 } : name === "cine" ? { sop: "1.2.826.0.1.3680043.10.1561.40", frame: k } : { sop: `1.2.826.0.1.3680043.10.1561.${4 + k}`, frame: 0 };
      const place = M.planeFor(m.grid, { ...image, rows: 33, columns: 35, geometry: null, frameOfReference: null });
      const wrong = [];
      for (let y = 0; y < 33; y++) for (let x = 0; x < 35; x++) {
        const at = place ? m.segmentsAt(place.plane, x, y).map((s) => m.segments.indexOf(s) + 1)[0] || 0 : 0;
        if (at !== S.labelAt(k, x, y)) wrong.push([x, y]);
      }
      assert.deepEqual(wrong, [], `${name} ${k}`);
    }
  }
});

test("the kinds that are shown over images, and a segmentation seen as plain frames", () => {
  const { buildSeriesList, plainSegmentations } = require("../src/viewer/study-store.js");
  const metadata = { StudyInstanceUID: "1", series: [{ SeriesInstanceUID: "1.1", Modality: "SEG", instances: [{ SOPInstanceUID: "1.1.1", SOPClassUID: "1.2.840.10008.5.1.4.1.1.66.4", Rows: 4, Columns: 4, NumberOfFrames: 2 }] }] };
  const kind = () => buildSeriesList(metadata)[0].instances[0].kind;
  assert.equal(kind(), "segmentation");
  plainSegmentations.add("1.1.1");
  assert.equal(kind(), "image");
  plainSegmentations.clear();
});

test("a segment's size in words", () => {
  const { segmentSize } = require("../src/viewer/segmentation-panel.js");
  assert.equal(segmentSize({ volumeMl: 12.345, areaMm2: null }), "12.3 mL");
  assert.equal(segmentSize({ volumeMl: null, areaMm2: 250 }), "2.50 cm²");
  assert.equal(segmentSize({ volumeMl: null, areaMm2: 25 }), "25.0 mm²");
  assert.equal(segmentSize({ volumeMl: null, areaMm2: null }), "");
});

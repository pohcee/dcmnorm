// A drawn segmentation as bytes and back (src/viewer/segmentation-pack.js): what a draft keeps.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const M = require("../src/viewer/segmentation-model.js");
const P = require("../src/viewer/segmentation-pack.js");

const grid = () => ({
  kind: "planes", isOfImages: true, frameOfReference: "2.25.3", matrix: null, stepMm: 1,
  planes: [0, 1, 2].map((k) => ({ rows: 400, columns: 600, sources: [{ sop: `2.25.1${k}`, frame: 0 }], geometry: { position: [0, 0, k], row: [1, 0, 0], column: [0, 1, 0], spacing: [1, 1] }, spacing: [1, 1] })),
});
const disc = (x, y, r) => {
  const w = 2 * r + 1;
  return { x: x - r, y: y - r, w, h: w, data: Uint8Array.from({ length: w * w }, (_, i) => (Math.hypot((i % w) - r, Math.floor(i / w) - r) <= r ? 1 : 0)) };
};
function drawn({ wide = false } = {}) {
  const model = new M.Segmentation({ id: "2.25.9", title: "Łiver", grid: grid(), on: { study: "2.25.1", series: "2.25.2" }, wide });
  const [a, b] = [model.addSegment({ uid: "2.25.91", name: "A" }), model.addSegment({ uid: "2.25.92", name: "B", label: { id: "b", name: "B" } })];
  const edit = model.beginEdit();
  edit.paint(a.slot, 0, disc(250, 250, 200));
  edit.paint(b.slot, 0, disc(300, 200, 40), { overlap: "allow" });
  edit.paint(b.slot, 2, disc(599, 399, 9));
  edit.commit();
  return { id: "2.25.9", studyUid: "2.25.1", title: "Łiver", copyOf: { sop: "2.25.6" }, model };
}
const masksOf = (model) => model.segments.flatMap((s) => [0, 1, 2].map((plane) => model.maskOf(s.slot, plane)));

for (const wide of [false, true]) {
  test(`comes back the same${wide ? ", with values of 16 bits" : ""}, compressed too`, async () => {
    const record = drawn({ wide });
    const bytes = P.pack(record);
    const kept = await P.deflate(bytes);
    assert.ok(kept.length < 8000, `${kept.length} bytes`);
    const back = P.unpack(await P.inflate(kept));
    assert.deepEqual([back.id, back.studyUid, back.title, back.copyOf], [record.id, record.studyUid, record.title, record.copyOf]);
    assert.deepEqual(back.model.segments, JSON.parse(JSON.stringify(record.model.segments)));
    assert.deepEqual(masksOf(back.model), masksOf(record.model));
    assert.equal(back.model.bytes, record.model.bytes);
    assert.equal(P.sumOf(P.pack({ ...record, model: back.model })), P.sumOf(bytes));
    // It goes on: a new segment has a number of its own.
    assert.equal(back.model.addSegment({ uid: "2.25.93" }).slot, 3);
  });
}

test("another pixel is another sum; undone, it is the first one again", () => {
  const record = drawn();
  const before = P.sumOf(P.pack(record));
  const edit = record.model.beginEdit();
  edit.paint(1, 1, { x: 5, y: 5, w: 1, h: 1, data: new Uint8Array([1]) });
  edit.commit();
  assert.notEqual(P.sumOf(P.pack(record)), before);
  edit.swap();
  assert.equal(P.sumOf(P.pack(record)), before);
});

test("damaged bytes are refused, not drawn", () => {
  const bytes = P.pack(drawn());
  assert.throws(() => P.unpack(bytes.subarray(0, bytes.length - 3)), /too early|more than/);
  assert.throws(() => P.unpack(new Uint8Array(20)), /no segments/);
  const longer = new Uint8Array(bytes.length + 1);
  longer.set(bytes);
  assert.throws(() => P.unpack(longer), /more than the segments/);
});

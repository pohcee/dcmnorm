const test = require("node:test");
const assert = require("node:assert/strict");
const T = require("../src/viewer/tile-layer.js");

test("TileCache evicts least recently used past the budget and never the pinned set", () => {
  const evicted = [];
  const c = new T.TileCache({ budgetBytes: 300, onEvict: (k) => evicted.push(k) });
  c.set("a", 1, 100); c.set("b", 2, 100); c.set("c", 3, 100);
  c.get("a");                  // a is now most recent
  c.pin(["b"]);
  c.set("d", 4, 100);          // over budget: c is the LRU unpinned entry
  assert.deepEqual(evicted, ["c"]);
  c.set("e", 5, 200);          // needs 200: a and d go, b stays pinned even though it is older
  assert.deepEqual(evicted, ["c", "a", "d"]);
  assert.ok(c.has("b") && c.has("e"));
  assert.equal(c.bytes, 300);
});

test("a pinned set larger than the budget is kept, and is evicted once unpinned", () => {
  const c = new T.TileCache({ budgetBytes: 100 });
  c.set("a", 1, 80); c.pin(["a"]); c.set("b", 2, 80); c.pin(["a", "b"]);
  assert.ok(c.has("a") && c.has("b"));
  c.pin([]); c.set("c", 3, 10);
  assert.ok(!c.has("a") && c.bytes <= 100);
});

test("quadMatrix maps the unit square to the rotated, flipped, scaled rectangle", () => {
  const view = { centerX: 50, centerY: 50, scale: 2, rotation: 90, flipH: false, flipV: false, canvasWidth: 200, canvasHeight: 200 };
  const m = T.quadMatrix({ x: 50, y: 50, w: 10, h: 20 }, view);
  const apply = ([u, v]) => [m[0] * u + m[2] * v + m[4], m[1] * u + m[3] * v + m[5]];
  assert.deepEqual(apply([0, 0]).map(Math.round), [100, 100]);     // rect origin = view centre = canvas centre
  assert.deepEqual(apply([1, 0]).map(Math.round), [100, 120]);     // +x in image is +y on screen after 90° cw
  assert.deepEqual(apply([0, 1]).map(Math.round), [60, 100]);
});

// Beyond the brief's three: the edges of the cache's contract and the flips.
test("TileCache never evicts the entry being inserted, even when it alone is over the budget", () => {
  const evicted = [];
  const c = new T.TileCache({ budgetBytes: 100, onEvict: (k, v) => evicted.push([k, v]) });
  c.set("a", "A", 50);
  c.set("big", "B", 150);
  assert.deepEqual(evicted, [["a", "A"]]);
  assert.ok(c.has("big"));
  assert.equal(c.bytes, 150);
  assert.equal(c.size, 1);
  c.set("x", "X", 10); // the next set evicts the oversized entry
  assert.deepEqual(evicted.map(([k]) => k), ["a", "big"]);
  assert.equal(c.bytes, 10);
});

test("TileCache set of a held key replaces its value and bytes without onEvict", () => {
  const evicted = [];
  const c = new T.TileCache({ budgetBytes: 1000, onEvict: (k, v) => evicted.push([k, v]) });
  c.set("a", 1, 100);
  c.set("a", 2, 40);
  assert.deepEqual(evicted, []);
  assert.equal(c.get("a"), 2);
  assert.equal(c.bytes, 40);
  assert.equal(c.size, 1);
});

test("TileCache delete and clear call onEvict; get of a missing key is undefined", () => {
  const evicted = [];
  const c = new T.TileCache({ budgetBytes: 1000, onEvict: (k) => evicted.push(k) });
  c.set("a", 1, 10); c.set("b", 2, 20); c.set("c", 3, 30);
  c.delete("b");
  assert.deepEqual(evicted, ["b"]);
  assert.equal(c.bytes, 40);
  c.delete("nope");
  assert.equal(c.get("nope"), undefined);
  c.clear();
  assert.deepEqual(evicted.sort(), ["a", "b", "c"]);
  assert.equal(c.bytes, 0);
  assert.equal(c.size, 0);
});

test("TileCache has does not mark an entry used", () => {
  const evicted = [];
  const c = new T.TileCache({ budgetBytes: 200, onEvict: (k) => evicted.push(k) });
  c.set("a", 1, 100); c.set("b", 2, 100);
  assert.ok(c.has("a"));
  c.set("c", 3, 100);
  assert.deepEqual(evicted, ["a"]);
});

test("the default budget is 256 MiB", () => {
  assert.equal(T.TILE_CACHE_BUDGET_BYTES, 256 * 1024 * 1024);
});

test("quadMatrix mirrors before rotating, and at rotation 0 maps image px to canvas px", () => {
  const apply = (m, [u, v]) => [m[0] * u + m[2] * v + m[4], m[1] * u + m[3] * v + m[5]].map(Math.round);
  const base = { centerX: 0, centerY: 0, scale: 1, rotation: 0, flipH: false, flipV: false, canvasWidth: 100, canvasHeight: 80 };
  const plain = T.quadMatrix({ x: 0, y: 0, w: 10, h: 5 }, base);
  assert.deepEqual(apply(plain, [1, 1]), [60, 45]);
  const flipH = T.quadMatrix({ x: 0, y: 0, w: 10, h: 5 }, { ...base, flipH: true });
  assert.deepEqual(apply(flipH, [1, 0]), [40, 40]);
  const flipV = T.quadMatrix({ x: 0, y: 0, w: 10, h: 5 }, { ...base, flipV: true });
  assert.deepEqual(apply(flipV, [0, 1]), [50, 35]);
  // flipH then 90° cw: image +x -> screen -x -> rotated to screen -y.
  const both = T.quadMatrix({ x: 0, y: 0, w: 10, h: 5 }, { ...base, flipH: true, rotation: 90 });
  assert.deepEqual(apply(both, [1, 0]), [50, 30]);
  assert.ok(plain instanceof Float32Array && plain.length === 6);
});

test("requiring the module without WebGL is fine, and GpuTileLayer refuses a missing canvas", () => {
  assert.equal(typeof T.GpuTileLayer, "function");
  assert.throws(() => new T.GpuTileLayer(null), /canvas/);
});

test("TileCache version changes on every set, eviction and delete, also when size stays the same", () => {
  const c = new T.TileCache({ budgetBytes: 200 });
  const seen = [c.version];
  c.set("a", 1, 100); seen.push(c.version);
  c.set("b", 2, 100); seen.push(c.version);
  const size = c.size;
  c.set("c", 3, 100); // evicts a: the size is the same, the contents are not
  seen.push(c.version);
  assert.equal(c.size, size);
  c.delete("c"); seen.push(c.version);
  assert.equal(new Set(seen).size, seen.length);
});

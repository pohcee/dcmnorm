// A multi-GB encapsulated file through the indexing path the page uses: bounded reads, exact offsets past 4 GiB, never
// read whole. Synthetic, generated on demand (test/fixtures.mjs virtualEncapsulated).
// Run: cd viewer && node --test test/large-file-header.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const MIB = 1024 * 1024;

test("a 6 GiB encapsulated file is indexed with bounded reads and never read whole", async () => {
  const F = await import("./fixtures.mjs");
  const X = await import(path.join(__dirname, "../src/core/index/file-index.js"));
  const wasm = await F.loadWasm();
  const frames = 6 * 1024;
  const virtual = F.virtualEncapsulated({ fragments: frames, fragmentBytes: MIB, frames });
  assert.ok(virtual.size > 6 * 1024 ** 3);
  const reads = [];
  const source = {
    size: virtual.size,
    read(offset, length) {
      const out = virtual.read(offset, length);
      reads.push({ offset, length: out.length });
      return out;
    },
  };
  const env = F.memEnv(wasm);
  let wholeReads = 0;
  const readWhole = env.readWhole;
  env.readWhole = (readable) => {
    wholeReads += 1;
    return readWhole(readable);
  };
  const item = { id: "big", path: "BIG/I1", readable: { kind: "test-virtual", source } };
  const header = X.readFileHeader(item, env);
  assert.notEqual(header.kind, "unreadable", header.reason);
  assert.equal(wholeReads, 0, "readWhole never called");

  const provider = {
    kind: "test",
    async *list() {
      yield { id: "big", path: "BIG/I1", size: virtual.size, lastModified: 1765500000000 };
    },
    readable: () => ({ kind: "test-virtual", source }),
  };
  reads.length = 0;
  const index = await X.indexFiles(provider, { readHeaders: async (items) => items.map((it) => X.readFileHeader(it, env)) });
  assert.deepEqual(index.unreadable, []);
  const [instance] = [...index.studies.values()][0].instances;
  assert.equal(instance.frames, frames);
  assert.equal(instance.frameIndex.spans.length, 2 * frames);
  const lastOffset = instance.frameIndex.spans[2 * frames - 2];
  assert.ok(lastOffset > 2 ** 32, `offset past 4 GiB: ${lastOffset}`);
  assert.equal(lastOffset, virtual.prefix.length + (8 + MIB) * (frames - 1));
  assert.equal(wholeReads, 0, "readWhole never called");
  assert.ok(Math.max(...reads.map((r) => r.length)) <= 4 * MIB, "a read larger than the window");
  const valueLength = virtual.size - virtual.prefix.length;
  const scanReads = reads.filter((r) => r.offset >= virtual.prefix.length).length;
  assert.ok(scanReads <= Math.ceil(valueLength / (4 * MIB)) + 4, `${scanReads} scan reads`);
});

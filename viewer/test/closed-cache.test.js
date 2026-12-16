// What a closed session still works on goes into none of the page's caches (src/viewer/lib/cache-manager.js): the next
// session, of the same study with other images perhaps, would draw from it.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { gzipSync } = require("node:zlib");
(globalThis.DV = globalThis.DV || {}).$ = () => ({ length: 0 }); // the cache ring is not on this page
const { opfsCache, opfsVolumeCache, opfsThumbnailCache } = require("../src/viewer/lib/cache-manager.js");
const { StudyStore, decodeGpuStackTextureResponse } = require("../src/viewer/study-store.js");

const CACHES = [opfsCache, opfsVolumeCache, opfsThumbnailCache];
const kept = async () => (await Promise.all(CACHES.map((cache) => cache.allRows()))).flat().map((row) => row.id);
const later = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test.beforeEach(async () => {
  for (const cache of CACHES) {
    await cache.init();
    await cache.clear();
  }
});

const DIMS = { width: 1024, height: 1024, depth: 4, sampleFormat: "int16", rescaleSlope: 1, rescaleIntercept: 0 };
const samples = () => new Uint8Array(DIMS.width * DIMS.height * DIMS.depth * 2).fill(7);
const STACKS = {
  gzip: () => ({ texture: { ...DIMS, compression: "gzip" }, dataBytes: new Uint8Array(gzipSync(samples())) }),
  int16: () => ({ texture: { ...DIMS, compression: "none" }, dataBytes: samples() }),
};

for (const [name, response] of Object.entries(STACKS)) {
  for (const closes of [false, true]) {
    test(`a ${name} stack that is decoded ${closes ? "after close() is not kept" : "is kept"}`, async () => {
      const answer = response();
      const store = new StudyStore({ wsRequest: async () => answer });
      let decoded = false;
      const fetched = store.dedupedGpuFetch(
        "1.2/stack",
        () =>
          store.source.wsRequest("studies.imageStackTexture", {}).then((given) => {
            // The answer is there; the decoding takes a while.
            const work = decodeGpuStackTextureResponse(given).then((out) => {
              decoded = true;
              return out;
            });
            if (closes) {
              store.close();
              CACHES.forEach((cache) => cache.clear());
            }
            assert.equal(decoded, false);
            return work;
          }),
        (r) => store._writeGpuTextureToOpfs("1.2/stack", r),
      );
      assert.equal((await fetched).texture.sampleFormat, "uint16");
      await later(20);
      assert.deepEqual(await kept(), closes ? [] : ["1.2/stack"]);
      assert.equal(store.gpuFetchesInFlight.size, 0);
    });
  }
}

// The other things a store keeps in the page: a picture, a thumbnail, a PDF. close() comes with the answer, ahead of
// the task that waits for it.
const IDS = { studyInstanceUID: "1.2", seriesInstanceUID: "1.2.3", sopInstanceUID: "1.2.3.4" };
const TASKS = {
  picture: (store) =>
    store._runImageTask({
      ...IDS,
      frameIndex: 0,
      cacheKey: "k",
      seriesIndex: 0,
      studyEntry: { seriesList: [{ id: "s" }] },
    }),
  thumbnail: (store) =>
    store._runThumbnailTask({
      ref: IDS,
      seriesInfo: { id: "s" },
      cacheKey: "k",
      deferred: { resolve() {}, reject: (error) => { throw error; } },
    }),
  PDF: (store) => store._runPdfTask(IDS),
};
for (const [name, run] of Object.entries(TASKS)) {
  for (const closes of [false, true]) {
    test(`a ${name} that comes ${closes ? "with close() is not kept" : "is kept"}`, async () => {
      const source = {
        wsRequest() {
          const answer = Promise.resolve({ dataBytes: new Uint8Array(8), mimeType: "image/jpeg" });
          if (closes) answer.then(() => store.close());
          return answer;
        },
      };
      const store = new StudyStore(source);
      store.viewportSizeFn = () => ({ width: 512, height: 512 });
      await run(store);
      assert.equal((await kept()).length, closes ? 0 : 1);
    });
  }
}

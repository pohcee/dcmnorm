const { test, expect } = require("./fixtures");
const { storagePage } = require("./storage-page");

// A slide of a host that brings byte ranges on demand (docs/viewer-host-contract.md 3.5, contract 1.2): the viewer reads the
// headers, finds the frames from the offset table and fetches the tiles it draws. The host is src/testing/fake-storage.js with
// onDemand, over the page's private file system; it counts the bytes it brings.

test("a large slide draws its first view from a small part of its bytes", async ({ page }) => {
  test.setTimeout(120000);
  const K = await import("../storage-kit.mjs");
  // 16384 x 12288 px in 256 px JPEG tiles (3072 at the base), with a Basic Offset Table; four levels.
  const files = K.F.syntheticSlide(K.wasm, { columns: 16384, rows: 12288, tile: 256, levels: [1, 4, 16, 64] });
  const objects = files.map(({ bytes }) => K.objectOf(K.F.withOffsetTables(K.wasm, K.wasm.transcode(bytes, "1.2.840.10008.1.2.4.50"), { table: "bot" })));
  const { study: studyUid } = objects[0];
  await storagePage(page);
  const got = await page.evaluate(async ({ studyUid, objects, root }) => {
    const s = window.__s;
    const { createFakeStorage } = await import(`${root}/src/testing/fake-storage.js`);
    s.storage = createFakeStorage({ disk: s.disk, onDemand: { bytes: true } });
    s.study = s.storage.study(studyUid);
    s.objects = objects.map((o) => ({ ...o, bytes: Uint8Array.from(atob(o.bytes), (c) => c.charCodeAt(0)) }));
    s.study.list(s.objects, { listing: "complete", summary: s.synthetic.summaryOf(studyUid, s.objects) });
    const { mount } = await import(`${root}/src/index.js`);
    s.session = await mount(document.getElementById("viewer"), { storage: s.storage, studyUid });
    await s.session.opened;
    return { contract: s.session.contract };
  }, { studyUid, objects: objects.map((o) => ({ ...o, bytes: Buffer.from(o.bytes).toString("base64") })), root: process.env.DV_UITEST_BASE });
  expect(got.contract).toBe("1.2");
  await expect.poll(() => page.evaluate(() => window.DV.viewportGrid.controllers[0].slideViewport?.isDrawn === true), { timeout: 60000 }).toBe(true);
  const fetched = await page.evaluate(() => {
    const s = window.__s;
    return {
      fetched: [...s.study.fetched.values()].reduce((a, b) => a + b, 0),
      size: s.objects.reduce((n, o) => n + o.size, 0),
      base: s.study.snapshot().instances.find((i) => i.sop === s.objects[0].sop).bytes,
      // Nothing was asked for whole.
      whole: s.study.demands.flat().filter((item) => !item.ranges).length,
    };
  });
  console.log(`ranged slide: ${fetched.fetched} of ${fetched.size} bytes fetched (${((100 * fetched.fetched) / fetched.size).toFixed(1)}%)`);
  expect(fetched.whole).toBe(0);
  expect(fetched.base).not.toBe("complete");
  expect(fetched.fetched).toBeLessThan(fetched.size / 10);
  await page.evaluate(() => window.__s.session.close());
});

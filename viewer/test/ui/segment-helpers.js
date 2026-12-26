// What the specs of segmentations share: the synthetic images of test/segmentation-fixtures.mjs opened in the local viewer, with files of
// test/files/seg.
const fs = require("node:fs");
const path = require("node:path");
const { expect } = require("./fixtures");
const { openFiles } = require("./write-helpers");

const pane = (page) => page.locator("#viewport-grid .viewport-pane").first();
const load = () => import(path.join(__dirname, "../segmentation-fixtures.mjs"));

async function open(page, testInfo, kind, segs) {
  const S = await load();
  const wasm = await (await import(path.join(__dirname, "../fixtures.mjs"))).loadWasm();
  const files = [...S.sourceImages(wasm, kind), ...segs.map((name) => ({ name: `${name}.dcm`, bytes: S.segFile(name) }))].map(({ name, bytes }) => {
    const file = testInfo.outputPath(name);
    fs.writeFileSync(file, bytes);
    return file;
  });
  await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
  await openFiles(page, files);
  await expect(pane(page)).toHaveAttribute("data-picture", /./, { timeout: 30000 });
  await read(page);
  return S;
}
// Every segmentation of the open study is read whole.
const read = (page) => page.evaluate(async () => {
  const store = DV.segmentations;
  for (const record of store.records(DV.getStudyUid())) await store.whole(record);
});
const settle = (page) => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));

module.exports = { pane, load, open, read, settle };

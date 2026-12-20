const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test, expect } = require("./fixtures");
const { openFolder, openFiles } = require("./write-helpers");

// "Lossy" in the pane of an image that was compressed with loss (docs/viewer.md "Image quality"): by the header's Lossy Image
// Compression, or as the file is stored so. Nothing on any other image.

const TEST_DIR = path.resolve(__dirname, "..");
let tmp;
let F;
let wasm;

const write = (folder, name, bytes) => {
  const out = path.join(tmp, folder, name);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, bytes);
};
const marked = (bytes) => wasm.editTags(bytes, { set: { LossyImageCompression: "01" } });

test.beforeAll(async () => {
  F = await import(path.join(TEST_DIR, "fixtures.mjs"));
  wasm = await F.loadWasm();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dv-lossy-"));
  // The phantom's 12 slices: the 3rd one says it.
  for (const f of F.makeViewerFixtures(wasm, { patient: "A" })) {
    const [, series] = /\/A1S([16])\//.exec(f.path) || [];
    if (!series) continue;
    const third = series === "6" && Number(JSON.parse(wasm.readJson(f.bytes)).InstanceNumber) === 3;
    write("stack", f.path, third ? marked(f.bytes) : f.bytes);
  }
  const slide = { columns: 1024, rows: 768, tile: 256, levels: [1, 4] };
  for (const f of F.syntheticSlide(wasm, slide)) {
    write("slide", f.name, f.bytes);
    write("lossy-slide", f.name, marked(f.bytes));
  }
});

test.afterAll(() => {
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

test.beforeEach(async ({ page }) => {
  await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
});

// One study is open: the phantom's.
const seriesThumb = (page, n) => page.locator(".thumb-item", { has: page.locator(".thumb-title", { hasText: new RegExp(`^Series ${n}$`) }) });
const pane = (page) => page.locator("#viewport-grid .viewport-pane").first();
const word = (page) => pane(page).locator(".hud-lossy");
const controller = (page, fn, arg) => page.evaluate(`(${fn})(DV.viewportGrid.activeController, ${JSON.stringify(arg)})`);

test("on the image that says so and on no other; with tiles, in a plane and in 3D on what has it", async ({ page }) => {
  await openFolder(page, path.join(tmp, "stack"));
  await seriesThumb(page, 6).click();
  await expect(pane(page).locator(".hud-subtitle")).toContainText("Image 1");
  await expect(pane(page)).toHaveAttribute("data-picture", "full", { timeout: 30000 });
  await expect(word(page)).toBeHidden();
  await page.locator("#viewport-grid .viewport-area").first().hover();
  const step = async (key, n) => {
    await page.keyboard.press(key);
    await expect.poll(() => controller(page, (c) => c.selectedSeriesImageIndex)).toBe(n);
  };
  await step("ArrowDown", 1);
  await expect(word(page)).toBeHidden();
  await step("ArrowDown", 2);
  await expect(word(page)).toBeVisible();
  await expect(word(page)).toHaveText("Lossy");
  await expect(word(page)).toHaveAttribute("title", /compressed with loss/);
  await step("ArrowDown", 3);
  await expect(word(page)).toBeHidden();

  // 2x2 tiles: images 1 to 4 have it, 5 to 8 don't.
  await step("Home", 0);
  expect(await controller(page, (c) => c.setTileGrid("2x2"))).toBe(true);
  await expect(word(page)).toBeVisible();
  await page.keyboard.press("PageDown");
  await expect(word(page)).toBeHidden();
  await controller(page, (c) => c.setTileGrid("1x1"));

  // A plane and 3D are made of every image, also while one without it is selected.
  await step("End", 11);
  await expect(word(page)).toBeHidden();
  await controller(page, (c) => void c.setMprView("coronal"));
  await expect(word(page)).toBeVisible({ timeout: 60000 });
  await controller(page, (c) => void c.toggleVolumeRendering());
  await expect(pane(page).locator(".hud-subtitle")).toHaveText(/^3D · /, { timeout: 90000 });
  await expect(word(page)).toBeVisible();

  await seriesThumb(page, 1).click();
  await expect(pane(page).locator(".hud-title")).toHaveText("Series 1");
  await expect(pane(page)).toHaveAttribute("data-picture", /./, { timeout: 30000 });
  await expect(word(page)).toBeHidden();
});

// One file per transfer syntax (PS3.5 Table A-1): lossy by its process, lossless, or either, which only (0028,2110) tells.
// `as`: a syntax dcmnorm-wasm doesn't write, given to a file of one that codes the same (the name in its File Meta).
const T = "1.2.840.10008.1.2";
const renamed = (bytes, from, to) => {
  const at = Buffer.from(bytes.subarray(0, 1024)).toString("latin1").indexOf(from);
  bytes.set(Buffer.from(to, "latin1"), at);
  return bytes;
};
for (const [ts, flag, shown, as] of [
  [`${T}.1`, undefined, false],
  [`${T}.4.50`, "00", true],
  [`${T}.4.80`, undefined, false],
  [`${T}.4.81`, undefined, true],
  [`${T}.4.90`, undefined, false],
  [`${T}.4.91`, undefined, false],
  [`${T}.4.91`, "01", true],
  [`${T}.4.110`, undefined, false],
  [`${T}.4.112`, undefined, false, `${T}.4.110`],
  [`${T}.4.112`, "01", true, `${T}.4.110`],
  [`${T}.4.201`, undefined, false],
  [`${T}.4.202`, undefined, false, `${T}.4.201`],
  [`${T}.4.203`, undefined, false],
  [`${T}.4.203`, "01", true],
]) {
  const said = flag === undefined ? "" : ` and (0028,2110) ${flag}`;
  test(`a file stored as ${ts}${said} ${shown ? "has" : "hasn't"} it`, async ({ page }) => {
    let bytes = F.transcodedMultiframe(wasm, as || ts);
    if (as) bytes = renamed(bytes, as, ts);
    if (flag !== undefined) bytes = wasm.editTags(bytes, { set: { LossyImageCompression: flag } });
    const name = `${ts}${flag ? `-${flag}` : ""}.dcm`;
    write("files", name, bytes);
    await openFiles(page, [path.join(tmp, "files", name)]);
    await expect(pane(page)).toHaveAttribute("data-picture", /./, { timeout: 30000 });
    await (shown ? expect(word(page)).toBeVisible() : expect(word(page)).toBeHidden());
  });
}

for (const [name, shown] of [["lossy-slide", true], ["slide", false]]) {
  test(`a slide ${shown ? "that says so has it beside the magnification" : "without it has no word"}`, async ({ page }) => {
    await openFolder(page, path.join(tmp, name));
    await expect(pane(page).locator(".slide-mag")).toHaveText(/×/, { timeout: 30000 });
    await (shown ? expect(pane(page).locator(".slide-lossy")).toBeVisible() : expect(pane(page).locator(".slide-lossy")).toBeHidden());
    await expect(word(page)).toBeHidden();
  });
}

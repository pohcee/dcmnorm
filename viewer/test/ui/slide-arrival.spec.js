const { test, expect } = require("./fixtures");
const { storagePage } = require("./storage-page");

// A slide of a study that is still coming in, over a host's storage: what its pane shows and says meanwhile, whatever comes
// first. Sizes are small: the slide is 512 x 512 px in 128 px tiles, with one lower level and a label.

// The study's slide and, beside it, a PDF report. Nothing is listed yet.
async function slideStudy(page) {
  const K = await import("../storage-kit.mjs");
  const [base, low] = K.F.syntheticSlide(K.wasm, { columns: 512, rows: 512, tile: 128, levels: [1, 4] }).map(({ bytes }) => K.objectOf(bytes));
  await storagePage(page);
  await page.evaluate(async ({ objects, root }) => {
    const s = window.__s;
    const [base, low] = objects.map((o) => ({ ...o, bytes: Uint8Array.from(atob(o.bytes), (c) => c.charCodeAt(0)) }));
    const { study: studyUid, series } = base;
    const one = (vr, value) => ({ vr, Value: [value] });
    const rebuilt = (object, elements) => {
      const { "7FE00010": pixels, ...header } = object.header;
      const all = { ...header, ...elements };
      const bytes = s.synthetic.part10({ ...all, "7FE00010": { vr: "OB", bytes: new Uint8Array(64 * 64 * 3) } });
      return { ...object, header: all, bytes, size: bytes.length, sop: all["00080018"].Value[0], frames: 1 };
    };
    const label = rebuilt(low, {
      "00080008": { vr: "CS", Value: ["ORIGINAL", "PRIMARY", "LABEL", "NONE"] }, "00080018": one("UI", `${low.sop}.9`), "00200013": one("IS", 9),
      "00280008": one("IS", 1), "00280010": one("US", 64), "00280011": one("US", 64), "00480006": one("UL", 64), "00480007": one("UL", 64),
    });
    // The report is of the slide's study and patient, in its file too.
    const { writePdf } = await import(`${root}/src/core/objects/pdf-writer.js`);
    const pdf = s.pdf(1, "Synthetic report");
    const ofStudy = Object.fromEntries(Object.entries(base.header).filter(([tag]) => tag.startsWith("0010") || ["0020000D", "00080020", "00080030"].includes(tag)));
    const header = { ...Object.fromEntries(Object.entries(pdf.header).filter(([tag]) => !tag.startsWith("0010"))), ...ofStudy };
    const pages = writePdf({ pages: "a4", title: "Report", header: [], blocks: [{ p: "Synthetic report" }], footer: () => "", creationDate: new Date(0) });
    const bytes = s.synthetic.part10({ ...header, "00420011": { vr: "OB", bytes: pages } });
    Object.assign(s, { study: s.storage.study(studyUid), slide: { base, low, label, series }, report: { ...pdf, study: studyUid, header, bytes, size: bytes.length } });
    s.open = ((open) => (options) => open({ studyUid, ...options }))(s.open);
    s.pane0 = () => {
      const c = window.DV.viewportGrid.controllers[0];
      const note = c.$root.find(".viewer-not-here")[0];
      return {
        series: c.selectedSeries ? c.selectedSeries.seriesInstanceUID : null,
        isDrawn: !!(c.slideViewport && c.slideViewport.isDrawn),
        note: note.hidden ? "" : note.textContent,
        placeholder: getComputedStyle(c.$root.find(".viewer-placeholder")[0]).display === "none" ? "" : c.$root.find(".viewer-placeholder").text(),
      };
    };
  }, { objects: [base, low].map((o) => ({ ...o, bytes: Buffer.from(o.bytes).toString("base64") })), root: process.env.DV_UITEST_BASE });
}
const pane = (page) => page.evaluate(() => window.__s.pane0());

test("the pane of a slide that is still coming in says so, and shows the slide once it is here", async ({ page }) => {
  test.setTimeout(60000);
  await slideStudy(page);
  await page.evaluate(async () => {
    const s = window.__s;
    const { base, low } = s.slide;
    s.study.list([base, low], { listing: "partial", summary: s.synthetic.summaryOf(base.study, [base, low]) });
    await s.study.arriveTogether([base.sop, low.sop]);
    await s.open();
  });
  await expect.poll(() => pane(page)).toMatchObject({ isDrawn: false, note: "Images of this slide are still arriving", placeholder: "" });
  // On the screen, once a pane that waits says anything (quiet-open: 10 s).
  await expect(page.locator("#viewer .viewer-not-here")).toBeVisible({ timeout: 15000 });
  await page.evaluate(() => window.__s.study.listed());
  await expect.poll(() => pane(page), { timeout: 15000 }).toMatchObject({ isDrawn: true, note: "", placeholder: "" });
});

for (const order of ["report first", "slide first"]) {
  test(`a slide and a report, the header of the ${order}: the slide is what opens`, async ({ page }) => {
    await slideStudy(page);
    const { series } = await page.evaluate(async (order) => {
      const s = window.__s;
      const { base, low, label } = s.slide;
      const slide = [base, low, label];
      const all = order === "report first" ? [s.report, ...slide] : [...slide, s.report];
      s.study.list(all, { header: false, listing: "complete", summary: s.synthetic.summaryOf(base.study, all) });
      s.study.header(all[0].sop);
      await s.open();
      await new Promise((resolve) => setTimeout(resolve, 1000));
      for (const { sop } of all.slice(1)) s.study.header(sop);
      await s.study.arriveTogether(slide.map((o) => o.sop));
      return s.slide;
    }, order);
    await expect.poll(() => pane(page), { timeout: 15000 }).toMatchObject({ series, isDrawn: true });
  });
}

// The report alone is known when the viewer has waited long enough for an image: it is shown, and the slide comes after.
async function reportShown(page) {
  await slideStudy(page);
  await page.evaluate(async () => {
    const s = window.__s;
    const { base, low } = s.slide;
    s.study.describe(s.synthetic.summaryOf(base.study, [s.report, base, low]));
    await s.open(); // nothing is listed yet, and the viewer's scripts are here
    window.DV.HangingController.WAIT_MS = 500;
    window.DV.HangingController.FALLBACK_MS = 300;
    s.study.list([s.report], { listing: "partial" });
    await s.study.arrive(s.report.sop);
  });
  const report = await page.evaluate(() => window.__s.report.series);
  await expect.poll(() => page.evaluate(() => window.DV.viewportGrid.controllers[0].pictureShown)).toBe(true);
  expect(await pane(page)).toMatchObject({ series: report });
  await page.waitForTimeout(1000); // longer than another fallback gives way
  return report;
}
const slideComes = (page) => page.evaluate(async () => {
  const s = window.__s;
  const { base, low } = s.slide;
  s.study.list([base, low], { listing: "complete" });
  await s.study.arriveTogether([base.sop, low.sop]);
});

test("a report that was shown because no slide had come gives way to the slide", async ({ page }) => {
  await reportShown(page);
  await slideComes(page);
  await expect.poll(() => pane(page), { timeout: 15000 }).toMatchObject({ isDrawn: true });
});

test("a report that the reader has scrolled stays when the slide comes", async ({ page }) => {
  const report = await reportShown(page);
  await page.locator("#viewer .viewport-pane").first().hover();
  await page.mouse.wheel(0, 50);
  await slideComes(page);
  await expect(page.locator("#viewer .thumb-item")).toHaveCount(1); // the report is in the list
  await page.waitForTimeout(1000);
  expect(await pane(page)).toMatchObject({ series: report });
});

test("a slide whose label comes before its levels is shown when they come", async ({ page }) => {
  await slideStudy(page);
  await page.evaluate(async () => {
    const s = window.__s;
    const { base, label } = s.slide;
    s.study.list([label], { listing: "partial", summary: s.synthetic.summaryOf(base.study, [label]) });
    await s.study.arrive(label.sop);
    await s.open();
    await expectList();
    // The reader opens it from the series list.
    await window.DV.viewportGrid.activateSeriesInPane(0, base.study, 0);
    async function expectList() {
      while (!document.querySelector("#viewer .thumb-item")) await new Promise((resolve) => setTimeout(resolve, 20));
    }
  });
  await expect.poll(() => pane(page)).toMatchObject({ isDrawn: false, note: "Images of this slide are still arriving", placeholder: "" });
  await page.evaluate(async () => {
    const s = window.__s;
    const { base, low } = s.slide;
    s.study.list([base, low], { listing: "complete" });
    await s.study.arriveTogether([base.sop, low.sop]);
  });
  await expect.poll(() => pane(page), { timeout: 15000 }).toMatchObject({ isDrawn: true, note: "", placeholder: "" });
});

test("a series with nothing but a label says that it has no slide image once the study is complete", async ({ page }) => {
  await slideStudy(page);
  await page.evaluate(async () => {
    const s = window.__s;
    const { base, label } = s.slide;
    s.study.list([label], { listing: "complete", summary: s.synthetic.summaryOf(base.study, [label]) });
    await s.study.arrive(label.sop);
    await s.open();
  });
  await expect.poll(() => pane(page)).toMatchObject({ isDrawn: false, note: "", placeholder: "No slide image in this series" });
});

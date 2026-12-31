const { test, expect } = require("./fixtures");
const { storagePage } = require("./storage-page");

// What the reader of a study from a host's storage sees when the study changes, fails or isn't all there, beside the plain
// pane (test/ui/storage.spec.js): overlays, dialogs, the documents window, tiles, priors. Every image is one flat level.

const pane = (page, n = 0) => page.locator("#viewer .viewport-pane").nth(n);
// The pane's line while its series comes: no text, what it waits for is its title (quiet-open, host contract 8.1).
const label = (page, n = 0) => pane(page, n).locator(".pane-arrival");
const note = (page, n = 0) => pane(page, n).locator(".viewer-not-here");
const level = (page, n = 0) => page.evaluate((k) => window.__s.level(k), n);
const near = (page, want, n = 0) => expect.poll(async () => Math.abs(((await level(page, n)) ?? -99) - want) <= 2, { timeout: 15000 }).toBe(true);
const frames = (page, n = 3) => page.evaluate(async (k) => { for (let i = 0; i < k; i += 1) await new Promise((r) => requestAnimationFrame(r)); }, n);

// The study whole, with `more(s)` -> further objects, and open.
async function openWhole(page, more = "() => []") {
  await storagePage(page);
  await page.evaluate(`(async () => {
    const s = window.__s;
    const extra = (${String(more)})(s);
    if (extra.length) s.study.list(extra, {});
    s.all = [...s.made.objects, ...extra];
    s.extra = extra;
    await s.arrive(s.all.map((o) => o.sop));
    await s.open();
  })()`);
  await near(page, 40);
}

// ---- fusion ------------------------------------------------------------------------------------------------------------------

// Series 4: a PET of the stack's own frame of reference, levels 200 and up.
const PET = `(s) => Array.from({ length: 5 }, (_, i) => s.variant(
  s.synthetic.syntheticImage({ study: s.made.studyUid, series: s.synthetic.uid(1, 4), sop: s.synthetic.uid(1, 4, i + 1), number: i + 1, seriesNumber: 4, levels: [200], seriesDescription: "PET" }),
  { "00080060": { vr: "CS", Value: ["PT"] }, "00200052": s.made.stack[0].header["00200052"] }))`;
const coloured = (rgb) => !!rgb && Math.max(...rgb) - Math.min(...rgb) > 15;
const rgb = (page) => page.evaluate(() => window.__s.rgb(0));
const fuse = (page) =>
  page.evaluate(() => {
    const c = window.DV.viewportGrid.controllers[0];
    return window.DV.PaneFusion.for(c).startOverlay(c.studyEntry, c.studyEntry.seriesList.find((series) => series.modality === "PT"));
  });
const mpr = (page) => page.evaluate(() => window.DV.viewportGrid.controllers[0].mprController.activate("axial"));

for (const view of ["2D", "MPR"]) {
  test(`a fused series that is replaced is off the screen at once, its labels too (${view})`, async ({ page }) => {
    await openWhole(page, PET);
    if (view === "MPR") await mpr(page);
    expect(await fuse(page)).toBe(true);
    await expect.poll(async () => coloured(await rgb(page))).toBe(true);
    await expect(pane(page).locator(".hud-fusion")).toContainText("PT");
    await expect(pane(page).locator(".fusion-colorbar")).toBeVisible();
    // Within the event: the labels; by the next frame the colours.
    const shown = await page.evaluate(async () => {
      const s = window.__s;
      const seen = new Promise((resolve) => {
        const off = setInterval(() => {
          if (window.DV.viewportGrid.controllers[0]._fusion.overlay) return;
          clearInterval(off);
          const hud = s.pane(0).querySelector(".hud-fusion");
          resolve(hud.hidden || hud.classList.contains("hidden") || !hud.getClientRects().length ? "" : hud.textContent);
        }, 1);
      });
      s.study.withdraw(s.extra[2].sop);
      return seen;
    });
    expect(shown).not.toContain("PT");
    await frames(page);
    expect(coloured(await rgb(page))).toBe(false);
    await expect(pane(page).locator(".fusion-colorbar")).toBeHidden();
    await expect(pane(page).locator(".hud-fusion")).toBeHidden();
  });
}

test("over an incomplete series nothing is fused, and the pane says what fusion waits for", async ({ page }) => {
  await openWhole(page, PET);
  expect(await fuse(page)).toBe(true);
  await expect.poll(async () => coloured(await rgb(page))).toBe(true);
  await page.evaluate(() => window.__s.study.withdraw(window.__s.made.stack[4].sop));
  const hud = pane(page).locator(".hud-fusion");
  await expect(hud).toHaveText("Fusion waits for the series: 4 of 5 images");
  await expect(pane(page).locator(".fusion-colorbar")).toBeHidden();
  await near(page, 40);
  expect(coloured(await rgb(page))).toBe(false);
  await page.evaluate(() => window.__s.arrive(window.__s.made.stack[4].sop));
  await expect(hud).toContainText("Fused");
  await expect(pane(page).locator(".fusion-colorbar")).toBeVisible();
  await expect.poll(async () => coloured(await rgb(page))).toBe(true);
});

// ---- dialogs -----------------------------------------------------------------------------------------------------------------

test("an open metadata dialog takes a corrected name over, and says when its instance was removed", async ({ page }) => {
  await openWhole(page);
  await page.evaluate(() => document.querySelector("#viewer #btn-show-metadata").click());
  const dialog = page.locator("#viewer #instance-metadata-modal");
  await expect(dialog).toContainText("SYNTHETIC^ALPHA");
  await page.evaluate(() => {
    const s = window.__s;
    const name = { "00100010": "SYNTHETIC^CORRECTED" };
    s.study.describe({ patientName: "SYNTHETIC^CORRECTED" });
    for (const o of s.made.objects) s.study.header(o.sop, s.synthetic.corrected(o.header, name));
  });
  await expect(dialog).toContainText("SYNTHETIC^CORRECTED");
  await expect(dialog).not.toContainText("ALPHA");
  await page.evaluate(() => window.__s.study.remove(window.__s.made.stack[0].sop));
  await expect(dialog).toContainText("The instance was removed from the study.");
  await expect(dialog).not.toContainText("SYNTHETIC");
});

test("an open histogram goes with the image it is of, and is made again from the new one", async ({ page }) => {
  await openWhole(page);
  await page.evaluate(() => document.querySelector("#viewer #btn-tool-histogram").click());
  const dialog = page.locator("#viewer #histogram-modal");
  const stats = dialog.locator("#histogram-stats");
  await expect(stats).toContainText(/40/);
  const was = await stats.textContent();
  await page.evaluate(() => {
    const s = window.__s;
    const old = s.made.stack[0];
    s.other = s.synthetic.syntheticImage({ study: old.study, series: old.series, sop: old.sop, number: 1, levels: [200] });
    s.study.replace(s.other);
  });
  await expect(dialog).toContainText("The image was replaced or withdrawn");
  await expect(stats).not.toHaveText(was);
  await page.evaluate(() => window.__s.arrive(window.__s.other.sop));
  await expect(stats).toContainText(/200/);
});

test("the first frame in Save Movie goes with the image it is of", async ({ page }) => {
  await openWhole(page);
  await page.evaluate(() => window.__s.series()[1].querySelector(".series-thumb-media").click());
  await near(page, 120);
  await page.evaluate(() => DVMovieSave.open(window.DV.viewportGrid.controllers[0]));
  const dialog = page.locator("#movie-save-modal");
  await expect(dialog.locator(".movie-save-preview")).toBeVisible();
  await page.evaluate(() => window.__s.study.withdraw(window.__s.made.multiframe.sop));
  await expect(dialog).toHaveCount(0);
  await expect(page.locator("#viewer")).toContainText("Save Movie was closed");
});

test("a measurement's values go with the image they were sampled from", async ({ page }) => {
  await openWhole(page);
  const findings = page.locator("#viewer #findings-measurements");
  await page.evaluate(() => {
    const s = window.__s;
    const c = window.DV.viewportGrid.controllers[0];
    const image = c.getSelectedImageInstance();
    window.DV.studyStore.getMeasurementStore().add({
      type: "rect", space: "image", studyUid: s.made.studyUid, seriesUid: image.seriesInstanceUID, sopUid: image.sopInstanceUID, frame: 0, points: [[20, 20], [43, 43]], cal: null,
    });
    document.querySelector("#viewer .ol-head").click();
  });
  const values = () => page.evaluate(() => window.DV.studyStore.getMeasurementStore().list({})[0].stats);
  await expect.poll(async () => ((await values()) || {}).mean).toBe(40);
  await expect(findings).toContainText("40");
  await page.evaluate(() => {
    const s = window.__s;
    const old = s.made.stack[0];
    s.study.replace((s.other = s.synthetic.syntheticImage({ study: old.study, series: old.series, sop: old.sop, number: 1, levels: [200] })));
  });
  await expect.poll(values).toBe(null);
  await expect(findings).not.toContainText("40");
  await page.evaluate(() => window.__s.arrive(window.__s.other.sop));
  await expect.poll(async () => ((await values()) || {}).mean).toBe(200);
});

// ---- the documents window ------------------------------------------------------------------------------------------------------

// Series 5: two scanned pages.
const SCANS = `(s) => [1, 2].map((i) => s.variant(
  s.synthetic.syntheticImage({ study: s.made.studyUid, series: s.synthetic.uid(1, 5), sop: s.synthetic.uid(1, 5, i), number: i, seriesNumber: 5, levels: [100 * i], seriesDescription: "SCAN " + i }),
  { "00080060": { vr: "CS", Value: ["OT"] }, "00080016": { vr: "UI", Value: ["1.2.840.10008.5.1.4.1.1.7"] }, "00080064": { vr: "CS", Value: ["SD"] }, "00200032": null, "00200037": null }))`;

test("the documents window says what isn't there, and a removed document leaves it", async ({ page }) => {
  await openWhole(page, SCANS);
  const button = page.locator("#viewer #btn-documents");
  await expect(button).toHaveText("Documents (3)");
  const [popup] = await Promise.all([page.waitForEvent("popup"), button.click()]);
  // The first is the kit's multi-frame object, whose frames are read as they come near.
  const scans = popup.locator("section:not(#doc-0)");
  await expect(scans.locator("img")).toHaveCount(2);
  await expect(popup.locator("header")).toContainText("SYNTHETIC ALPHA, SYN-90, born");
  await expect(popup.locator(".doc-incomplete")).toHaveCount(0);
  await page.evaluate(() => window.__s.study.withdraw(window.__s.extra[1].sop));
  await expect(scans.nth(1)).toContainText("This image has not arrived yet");
  await expect(scans.locator("img")).toHaveCount(1);
  await expect(popup.locator(".doc-incomplete")).toContainText("Study incomplete: 8 of 9 images");
  await page.evaluate(() => window.__s.study.fail(window.__s.extra[1].sop, { message: "the archive refused it" }));
  await expect(scans.nth(1)).toContainText("This image could not be loaded: the archive refused it");
  await page.evaluate(() => window.__s.arrive(window.__s.extra[1].sop));
  await expect(scans.locator("img")).toHaveCount(2);
  await expect(popup.locator(".doc-incomplete")).toHaveCount(0);
  await page.evaluate(() => window.__s.study.remove(window.__s.extra[1].sop));
  await expect(scans).toHaveCount(1);
  await expect(button).toHaveText("Documents (2)");
  await popup.close();
});

// ---- images that don't decode, and images that were removed ----------------------------------------------------------------------

const step = (page, by) => page.evaluate((d) => window.DV.viewportGrid.controllers[0].stepImageSelection(d), by);
const measure = (page, index) =>
  page.evaluate((i) => {
    const s = window.__s;
    const { sop, series } = s.made.stack[i];
    window.DV.studyStore.getMeasurementStore().add({ type: "length", space: "image", studyUid: s.made.studyUid, seriesUid: series, sopUid: sop, frame: 0, points: [[10, 10], [50, 50]], cal: null });
  }, index);

test("an image that doesn't decode: the pane is blank, says which and why, and the study isn't whole", async ({ page }) => {
  await storagePage(page);
  await page.evaluate(async () => {
    const s = window.__s;
    s.study.replace(s.undecodable(s.made.stack[1]));
    await s.arrive(s.made.objects.map((o) => o.sop));
    await s.open();
  });
  await near(page, 40);
  await measure(page, 1);
  await step(page, 1);
  await expect(note(page)).toHaveText("Image 2 of 5 could not be shown: its pixel data can't be decoded");
  await expect(note(page)).toHaveAttribute("title", /\w/);
  expect(await level(page)).toBe(null);
  await expect(pane(page).locator(".hud-series-subtitle, .viewport-hud-top-left")).toContainText(["Image 2/5"]);
  await expect(pane(page).locator(".viewer-measurements")).toBeHidden();
  await expect(label(page)).toBeHidden();
  await expect(page.locator("#viewer #arrival-status")).toHaveText("1 of 7 images failed");
  // The decoder's own words aren't for the reader.
  const detail = await note(page).getAttribute("title");
  await expect(page.locator("#viewer")).not.toContainText(detail);
  await step(page, 1);
  await near(page, 56);
  await step(page, -1);
  await expect(note(page)).toContainText("Image 2 of 5 could not be shown");
  expect(await level(page)).toBe(null);
  // Other content: it is an image like any other.
  await page.evaluate(() => {
    const s = window.__s;
    s.study.replace(s.made.stack[1]);
    return s.arrive(s.made.stack[1].sop);
  });
  await near(page, 48);
  await expect(note(page)).toBeHidden();
  await expect(pane(page).locator(".viewer-measurements")).toBeVisible();
  await expect(label(page)).toBeHidden();
});

test("a series whose first image doesn't decode opens with the sentence, not a black pane", async ({ page }) => {
  await storagePage(page);
  await page.evaluate(async () => {
    const s = window.__s;
    s.study.replace(s.undecodable(s.made.stack[0]));
    await s.arrive(s.made.objects.map((o) => o.sop));
    await s.open();
  });
  await expect(note(page)).toHaveText("Image 1 of 5 could not be shown: its pixel data can't be decoded");
});

test("between two images the pane never shows the one under the other's name", async ({ page }) => {
  // One image is missing, so that each is decoded by itself.
  await storagePage(page);
  const wrong = await page.evaluate(async () => {
    const s = window.__s;
    await s.arrive(s.made.objects.filter((o) => o !== s.made.stack[4]).map((o) => o.sop));
    await s.open();
    const c = window.DV.viewportGrid.controllers[0];
    while (s.level(0) === null) await new Promise((r) => setTimeout(r, 20));
    const found = [];
    const real = c.source.wsRequest.bind(c.source);
    c.source.wsRequest = async (...args) => {
      await new Promise((r) => setTimeout(r, 120));
      return real(...args);
    };
    for (const d of [1, 1, 1, -1, -1, 1]) {
      c.stepImageSelection(d);
      for (let i = 0; i < 4; i += 1) {
        await new Promise((r) => requestAnimationFrame(r));
        const got = s.level(0);
        const want = 40 + 8 * c.selectedSeriesImageIndex;
        if (got !== null && Math.abs(got - want) > 2) found.push([got, want]);
      }
    }
    return found;
  });
  expect(wrong).toEqual([]);
});

test("a removed image is out of its series: the pane says so, counts follow", async ({ page }) => {
  await openWhole(page);
  await step(page, 1);
  await step(page, 1);
  await near(page, 56);
  await page.evaluate(() => window.__s.study.remove(window.__s.made.stack[2].sop));
  await expect(note(page)).toHaveText("The image that was shown here was removed from the study");
  expect(await level(page)).toBe(null);
  await expect(page.locator("#viewer .thumb-item").first().locator(".thumb-instance-count")).toHaveText("4");
  await expect(label(page)).toBeHidden();
  await step(page, 1);
  await near(page, 64);
  await step(page, -1);
  await near(page, 48);
});

test("the last image of a series, removed while it is shown: one step back, and MPR is made of the others", async ({ page }) => {
  await openWhole(page);
  for (let i = 0; i < 4; i += 1) await step(page, 1);
  await near(page, 72);
  await page.evaluate(() => window.__s.study.remove(window.__s.made.stack[4].sop));
  await expect(note(page)).toHaveText("The image that was shown here was removed from the study");
  expect(await step(page, 1)).toBe(false);
  await step(page, -1);
  await near(page, 64);
  await mpr(page);
  await expect.poll(() => page.evaluate(() => window.DV.viewportGrid.controllers[0].mprController._holdsSelectedVolume())).toBe(true);
  expect(await level(page)).not.toBe(null);
});

test("MPR comes back after an image of its series was removed", async ({ page }) => {
  await openWhole(page);
  await mpr(page);
  await expect.poll(() => page.evaluate(() => window.DV.viewportGrid.controllers[0].mprController._holdsSelectedVolume())).toBe(true);
  await page.evaluate(() => window.__s.study.withdraw(window.__s.made.stack[4].sop));
  await expect(note(page)).toHaveText("An image of this series was withdrawn. The view comes back when the series is complete.");
  await page.evaluate(() => window.__s.study.fail(window.__s.made.stack[4].sop, { message: "the archive refused it" }));
  await expect(note(page)).toHaveText("Image 5 could not be loaded: the archive refused it. The view comes back when the series is complete.");
  expect(await level(page)).toBe(null);
  await page.evaluate(() => window.__s.study.remove(window.__s.made.stack[4].sop));
  await expect(note(page)).toBeHidden();
  await expect.poll(() => level(page)).not.toBe(null);
});

// ---- priors --------------------------------------------------------------------------------------------------------------------

const OTHER = { name: "OTHER^PERSON", id: "ZZ-1", birthDate: "19600101", sex: "O" };
// A prior of `patient` with a scanned page, whole and related; `more` goes into each header.
const withPrior = (page, patient, { relate = true, more = {}, empty = false } = {}) =>
  page.evaluate(async ({ patient, relate, more, empty }) => {
    const s = window.__s;
    const made = s.synthetic.syntheticStudy(2, { date: "20240305", patient });
    const scan = s.variant(s.synthetic.syntheticImage({ study: made.studyUid, series: s.synthetic.uid(2, 5), sop: s.synthetic.uid(2, 5, 1), seriesNumber: 5, levels: [100], date: "20240305", patient }), { "00080060": { vr: "CS", Value: ["OT"] }, "00080016": { vr: "UI", Value: ["1.2.840.10008.5.1.4.1.1.7"] }, "00080064": { vr: "CS", Value: ["SD"] }, "00200032": null, "00200037": null });
    const objects = empty ? [] : [...made.objects, scan].map((o) => s.variant(o, more));
    const study = s.storage.study(made.studyUid);
    const summary = s.synthetic.summaryOf(made.studyUid, [...made.objects]);
    study.list(objects, { listing: "complete", summary });
    for (const o of objects) await study.arrive(o.sop);
    s.prior = { made, study, summary, objects };
    if (relate) s.storage.relate(s.made.studyUid, [summary]);
  }, { patient, relate, more, empty });
const whole = (page) => page.evaluate(() => window.__s.arrive(window.__s.made.objects.map((o) => o.sop)));
const open = (page) => page.evaluate(() => window.__s.open());
const whose = (page, n) => pane(page, n).locator(".hud-patient");
const panel = (page, date) => page.locator("#viewer .study-panel", { hasText: date });

test("a prior whose name or ID is another says whose it is: in its pane in every layout, in the list, in the documents", async ({ page }) => {
  await storagePage(page);
  await whole(page);
  await withPrior(page, OTHER);
  await open(page);
  await near(page, 40, 1);
  await expect(pane(page, 1).locator(".hud-prior")).toContainText("PRIOR");
  await expect(whose(page, 1)).toHaveText(/^OTHER\^PERSON\s+ID: ZZ-1\s+DOB: \S+\s+Not as in the open study: Patient ID, name$/);
  await expect(whose(page, 0)).toBeHidden();
  await expect(panel(page, "2024").locator(".study-panel-warning")).toHaveText("Patient details differ");
  await expect(panel(page, "2024").locator(".study-panel-patient")).toBeHidden();
  await expect(page.locator("#viewer .study-panel").first().locator(".study-panel-patient, .study-panel-warning")).toHaveCount(2);
  for (const said of [".study-panel-patient", ".study-panel-warning"]) await expect(page.locator("#viewer .study-panel").first().locator(said)).toBeHidden();
  // Active, the patient line still is the open study's; the pane says its own.
  await page.evaluate(() => window.DV.viewportGrid.setActiveIndex(1));
  await expect(whose(page, 1)).toBeVisible();
  const button = page.locator("#viewer #btn-documents");
  await expect(button).toHaveText("Documents (2)");
  const [popup] = await Promise.all([page.waitForEvent("popup"), button.click()]);
  await expect(popup.locator("header")).toContainText("OTHER PERSON, ZZ-1");
  const unlike = popup.locator("header .doc-patient-differs");
  const unsaid = popup.locator("header .doc-patient-unsaid");
  await expect(unlike).toHaveText("Not as in the open study: Patient ID, name");
  await expect(unsaid).toHaveCount(0);
  // Corrected: it has no birth date, and the open study's ID.
  const correct = (has) =>
    page.evaluate((isLike) => {
      const { prior, made, summary } = window.__s;
      const id = made.objects[0].header["00100020"];
      const { deliver } = prior.study;
      prior.study.deliver = () => {};
      for (const o of prior.objects) prior.study.header(o.sop, isLike ? { ...o.header, "00100020": id, "00100030": { vr: "DA" } } : o.header);
      prior.study.deliver = deliver;
      prior.study.describe(isLike ? { patientId: summary.patientId, patientBirthDate: "" } : prior.summary);
    }, has);
  await correct(true);
  await expect(unlike).toHaveText("Not as in the open study: name");
  await expect(unsaid).toHaveText("Not said in this study: birth date");
  const colour = (line) => line.evaluate((el) => getComputedStyle(el).color);
  expect(await colour(unsaid)).not.toBe(await colour(unlike));
  await correct(false);
  await expect(unlike).toHaveText("Not as in the open study: Patient ID, name");
  await popup.close();
  for (const layout of ["1x1", "1x3", "3x3"]) {
    await page.evaluate(async (to) => {
      const grid = window.DV.viewportGrid;
      grid.setLayout(to);
      const entry = await grid.studyStore.getOrLoadStudy(window.__s.prior.made.studyUid);
      await grid.controllers[0].loadStudySeries(entry, 0);
    }, layout);
    await expect(whose(page, 0)).toBeInViewport();
    await expect(whose(page, 0)).toContainText("ZZ-1");
  }
});

test("a prior whose name is only written otherwise says nothing, one whose ID is of another issuer says that", async ({ page }) => {
  await storagePage(page);
  await page.evaluate(() => {
    const s = window.__s;
    for (const o of s.made.objects) s.study.header(o.sop, { ...o.header, "00100021": { vr: "LO", Value: ["SITE A"] } });
  });
  await whole(page);
  await withPrior(page, { name: "Synthetic ^alpha^", id: "SYN-90", birthDate: "19600101", sex: "O" });
  await open(page);
  await near(page, 40, 1);
  await expect(whose(page, 1)).toBeHidden();
  await page.evaluate(() => {
    const { prior } = window.__s;
    for (const o of prior.objects) prior.study.header(o.sop, { ...o.header, "00100021": { vr: "LO", Value: ["SITE B"] } });
  });
  await expect(whose(page, 1)).toContainText("Issuer: SITE B");
  await expect(whose(page, 1)).toContainText("Not as in the open study: issuer of the Patient ID");
});

test("a lookup of priors that fails says so, also to Compare to prior, and the prior is hung when it is found", async ({ page }) => {
  test.setTimeout(60000);
  await storagePage(page);
  await whole(page);
  await withPrior(page, undefined, { relate: false });
  await page.evaluate(() => {
    const s = window.__s;
    const { related } = s.storage;
    s.failing = true;
    s.storage.related = async (...args) => {
      if (s.failing) throw new Error("the archive doesn't answer");
      return related.call(s.storage, ...args);
    };
    s.storage.relate(s.made.studyUid, [s.prior.summary]);
  });
  await open(page);
  await near(page, 40);
  const text = "The prior studies could not be looked up. Trying again.";
  await expect(pane(page, 1)).toContainText(text);
  await expect(page.locator("#viewer #status-text, #viewer .status-text").first()).toContainText(text);
  await page.evaluate(() => document.querySelector('#viewer #protocol-select-menu a[data-action="compare"]').click());
  await expect(pane(page, 1)).toContainText(text);
  await expect(page.locator("#viewer")).not.toContainText("No prior study to compare");
  await page.evaluate(() => (window.__s.failing = false));
  await near(page, 40, 1);
  await expect(pane(page, 1).locator(".hud-prior")).toContainText("PRIOR");
  await expect(page.locator("#viewer")).not.toContainText(text);
});

test("a prior that can't be opened keeps its pane, with the reason, until it can", async ({ page }) => {
  test.setTimeout(60000);
  await storagePage(page);
  await whole(page);
  await withPrior(page, undefined);
  await page.evaluate(() => {
    const { prior } = window.__s;
    prior.study.before = async (call) => {
      if (call === "open") throw Object.assign(new Error("the archive refused it"), { code: "DV_STORAGE_FAILED" });
    };
  });
  await open(page);
  await near(page, 40);
  await expect(pane(page, 1)).toContainText("The prior study could not be opened: the archive refused it. Trying again.");
  await page.evaluate(() => (window.__s.prior.study.before = async () => {}));
  await near(page, 40, 1);
});

for (const refusal of ["DV_ACCESS_DENIED", "DV_STUDY_NOT_FOUND"]) {
  test(`a prior that the host refuses with ${refusal}: its pane says so, and it isn't asked for again`, async ({ page }) => {
    await storagePage(page);
    await whole(page);
    await withPrior(page, undefined);
    await page.evaluate(async (code) => {
      const { prior } = window.__s;
      prior.opens = 0;
      prior.study.before = async (call) => {
        if (call !== "open") return;
        prior.opens += 1;
        throw Object.assign(new Error("the host's words"), { code });
      };
      const { load } = await import(window.__host.module);
      await load(document.getElementById("viewer"));
      window.DV.HangingController.PRIOR_RETRY_MS = 50;
    }, refusal);
    await open(page);
    await near(page, 40);
    await expect(pane(page, 1)).toContainText(/The prior study of \S+ can't be shown: the host's words/);
    await page.waitForTimeout(500);
    expect(await page.evaluate(() => window.__s.prior.opens)).toBe(1);
    await expect(page.locator("#viewer")).not.toContainText("Trying again");
    await expect(page.locator("#viewer")).not.toContainText("No prior study to compare");
  });
}

// A third study, older than withPrior()'s, named beside it.
const withOlder = (page, { date = "20230105", list = true } = {}) =>
  page.evaluate(async ([studyDate, isListed]) => {
    const s = window.__s;
    const made = s.synthetic.syntheticStudy(3, { date: studyDate });
    const study = s.storage.study(made.studyUid);
    const summary = s.synthetic.summaryOf(made.studyUid, made.objects);
    study.describe(summary);
    s.older = { made, study, summary };
    s.older.arrive = () => {
      study.list(made.objects, { listing: "complete", summary });
      return study.arriveTogether(made.objects.map((o) => o.sop));
    };
    if (isListed) await s.older.arrive();
    s.storage.relate(s.made.studyUid, [s.prior.summary, summary]);
  }, [date, list]);
const refuse = (page, which, words) =>
  page.evaluate(([name, said]) => {
    const of = window.__s[name];
    of.opens = 0;
    of.study.before = async (call) => {
      if (call !== "open") return;
      of.opens += 1;
      throw Object.assign(new Error(said), { code: "DV_ACCESS_DENIED" });
    };
  }, [which, words]);

test("a prior that the host refuses: the next older one is hung, and its pane says that there is a newer one", async ({ page }) => {
  await storagePage(page);
  await whole(page);
  await withPrior(page, undefined);
  await withOlder(page, { list: false });
  await refuse(page, "prior", "not for you");
  await open(page);
  await near(page, 40);
  // While the older one has yet to come too.
  await expect(pane(page, 1)).toContainText("The prior study has not arrived yet");
  await expect(pane(page, 1)).toContainText(/The prior study of \S+ can't be shown: not for you/);
  await page.evaluate(() => window.__s.older.arrive());
  await near(page, 40, 1);
  const label = pane(page, 1).locator(".hud-prior");
  await expect(label).toHaveText(/^PRIOR \S*2023\S* \(a newer one can't be shown\)$/);
  await expect(label).toHaveAttribute("title", /^The body part of this study .*\nThe prior study of \S*2024\S* can't be shown: not for you$/);
  expect(await page.evaluate(() => window.__s.prior.opens)).toBe(1);
  // Hung anew it is the same.
  await page.evaluate(() => window.__s.session.layout.applyProtocol("builtin:compare"));
  await near(page, 40, 1);
  await expect(label).toContainText("(a newer one can't be shown)");
  expect(await page.evaluate(() => window.__s.prior.opens)).toBe(1);
});

test("priors that the host refuses one after the other: the pane says each, and none is asked for again", async ({ page }) => {
  await storagePage(page);
  await whole(page);
  await withPrior(page, undefined);
  await withOlder(page);
  await refuse(page, "prior", "not for you");
  await refuse(page, "older", "nor this one");
  await open(page);
  await near(page, 40);
  await expect(pane(page, 1)).toContainText(/2024\S* can't be shown: not for you\s+The prior study of \S*2023\S* can't be shown: nor this one/);
  await page.evaluate(() => window.__s.session.layout.applyProtocol("builtin:compare"));
  await expect(pane(page, 1)).toContainText("nor this one");
  await expect(page.locator("#viewer")).not.toContainText("No prior study to compare");
  expect(await page.evaluate(() => [window.__s.prior.opens, window.__s.older.opens])).toEqual([1, 1]);
});

test("a prior without images says so, and takes its pane when one comes", async ({ page }) => {
  await storagePage(page);
  await whole(page);
  await withPrior(page, undefined, { empty: true });
  await open(page);
  await near(page, 40);
  await expect(pane(page, 1)).toContainText("The prior study has no images");
  await page.evaluate(async () => {
    const { prior } = window.__s;
    prior.study.list(prior.made.objects);
    for (const o of prior.made.objects) await prior.study.arrive(o.sop);
  });
  await near(page, 40, 1);
});

// ---- tiles ------------------------------------------------------------------------------------------------------------------------

const tile = (page, n) => pane(page).locator(".tile-label").nth(n);
const tileLevel = (page, n) =>
  page.evaluate(async (i) => {
    const tiles = window.DV.viewportGrid.controllers[0].tileMode;
    await tiles._idleForTest();
    const r = tiles._cellRectsForTest()[i];
    return tiles._readPixelForTest([r.x + r.w / 2, r.y + r.h / 2])[0];
  }, n);
const tiled = async (page) => {
  await page.evaluate(() => window.DV.viewportGrid.controllers[0].setTileGrid("2x2"));
  await expect(tile(page, 0)).toHaveText("1");
};
const place = (page) => page.evaluate(() => {
  const c = window.DV.viewportGrid.controllers[0];
  return { grid: c.tileMode && c.tileMode.grid, first: c.selectedSeriesImageIndex, zoom: c.viewerImageState.zoom };
});

test("tiles stay as they are when an image of their series is replaced: only its own tile waits for it", async ({ page }) => {
  await openWhole(page);
  await tiled(page);
  await page.evaluate(() => {
    const c = window.DV.viewportGrid.controllers[0];
    c.tileMode.setFirst(1);
    c.viewerImageState.zoom = 1.5;
    c.applyViewerImageState();
  });
  const was = { grid: "2x2", first: 1, zoom: 1.5 };
  expect(await place(page)).toEqual(was);
  expect(await tileLevel(page, 2)).toBe(64);
  // Off the screen.
  await page.evaluate(() => window.__s.study.withdraw(window.__s.made.stack[0].sop));
  await expect(label(page)).toHaveAttribute("title", "Series incomplete: 4 of 5 images");
  expect(await place(page)).toEqual(was);
  // On it: gone in the event, the others stay.
  await page.evaluate(() => {
    const s = window.__s;
    const old = s.made.stack[3];
    s.study.replace((s.other = s.synthetic.syntheticImage({ study: old.study, series: old.series, sop: old.sop, number: 4, levels: [200] })));
  });
  await expect(tile(page, 2)).toHaveText("Image 4 has not arrived yet");
  expect(await tileLevel(page, 2)).toBeLessThan(40);
  expect(await tileLevel(page, 1)).toBe(56);
  await page.evaluate(() => window.__s.study.fail(window.__s.other.sop, { message: "the archive refused it" }));
  await expect(tile(page, 2)).toHaveText("Image 4 could not be loaded: the archive refused it");
  await page.evaluate(() => window.__s.arrive(window.__s.other.sop));
  await expect(tile(page, 2)).toHaveText("4");
  await expect.poll(() => tileLevel(page, 2)).toBe(200);
  expect(await place(page)).toEqual(was);
});

test("tiles of a series that images are removed from: the position says what is there, and the selection is one of them", async ({ page }) => {
  await openWhole(page);
  await tiled(page);
  const hud = pane(page).locator(".viewport-hud-top-left");
  const selected = () => page.evaluate(() => {
    const c = window.DV.viewportGrid.controllers[0];
    const image = c.getSelectedImageInstance();
    return [c.selectedSeriesImageIndex, image && image.sopInstanceUID.split(".").pop()];
  });
  const remove = (...numbers) => page.evaluate((list) => list.forEach((n) => window.__s.study.remove(window.__s.made.stack[n - 1].sop)), numbers);
  await page.evaluate(() => window.DV.viewportGrid.controllers[0].tileMode.setFirst(1));
  await expect(hud).toContainText("Images 2–5 / 5");
  await remove(1);
  await expect(hud).toContainText("Images 1–4 / 4");
  expect(await selected()).toEqual([0, "2"]);
  await remove(2, 3, 4);
  await expect(hud).toContainText(/Images? 1 \/ 1|Images 1–1 \/ 1/);
  expect(await selected()).toEqual([0, "5"]);
  await remove(5);
  await expect(note(page)).toHaveText("This series was removed from the study");
  await expect(hud).not.toContainText("Images");
});

test("a tile of an image that doesn't decode says so, and shows the one that replaces it", async ({ page }) => {
  await storagePage(page);
  await page.evaluate(async () => {
    const s = window.__s;
    s.study.replace(s.undecodable(s.made.stack[2]));
    await s.arrive(s.made.objects.map((o) => o.sop));
    await s.open();
  });
  await near(page, 40);
  await tiled(page);
  await expect(tile(page, 2)).toHaveText("Image 3 could not be shown: its pixel data can't be decoded");
  await page.evaluate(() => {
    const s = window.__s;
    s.study.replace(s.made.stack[2]);
    return s.arrive(s.made.stack[2].sop);
  });
  await expect(tile(page, 2)).toHaveText("3");
  await expect.poll(() => tileLevel(page, 2)).toBe(56);
});

test("MPR of a series with an image that doesn't decode: the status bar says which image, not what the decoder said", async ({ page }) => {
  await storagePage(page);
  await page.evaluate(async () => {
    const s = window.__s;
    s.study.replace(s.undecodable(s.made.stack[3]));
    await s.arrive(s.made.objects.map((o) => o.sop));
    await s.open();
  });
  await near(page, 40);
  await page.evaluate(() => window.DV.viewportGrid.controllers[0].setMprView("coronal"));
  const status = page.locator("#viewer #status-text");
  await expect(status).toHaveText(/^MPR could not load this series' volume(: image 4 could not be shown: its pixel data can't be decoded)?$/);
  // Once the image was asked for by itself, the series says it too.
  await page.evaluate(() => window.DV.viewportGrid.controllers[0].navigateSeriesImages(3));
  await expect(note(page)).toContainText("Image 4 of 5 could not be shown");
  await page.evaluate(() => window.DV.viewportGrid.controllers[0].setMprView("coronal"));
  await expect(status).toHaveText("MPR could not load this series' volume: image 4 could not be shown: its pixel data can't be decoded");
});

// ---- what is said of it --------------------------------------------------------------------------------------------------------------

test("which images failed, and why, is read by keyboard too, and the counts are announced once", async ({ page }) => {
  await storagePage(page);
  await page.evaluate(async () => {
    const s = window.__s;
    await s.arrive(s.made.objects.filter((o) => o !== s.made.stack[1]).map((o) => o.sop));
    s.study.fail(s.made.stack[1].sop, { message: "the archive refused it", retrying: true });
    await s.open();
  });
  await near(page, 40);
  const button = page.locator("#viewer #arrival-status");
  const details = page.locator("#viewer #arrival-details");
  await expect(button).toHaveText("1 of 7 images failed");
  await expect(details).toBeHidden();
  await button.focus();
  await page.keyboard.press("Enter");
  await expect(details).toBeVisible();
  await expect(details).toContainText("Image 2: the archive refused it (trying again)");
  await expect(details).toContainText("Not all images are here.");
  await page.keyboard.press("Escape");
  await expect(details).toBeHidden();
  await button.click();
  await expect(details).toBeVisible();
  await page.evaluate(() => window.__s.arrive(window.__s.made.stack[1].sop));
  await expect(button).toBeHidden();
  await expect(details).toBeHidden();
  await expect(page.locator("#viewer .viewport-pane [role=status]:not([hidden])")).toHaveCount(0);
});

for (const [what, width] of [["smallest", 700], ["narrowest", 560]]) test(`in the ${what} panes the other patient's name is seen, and that it isn't the open study's`, async ({ page }) => {
  await page.setViewportSize({ width, height: 560 });
  await storagePage(page);
  await whole(page);
  await withPrior(page, { name: "OTHERPERSON^WITH A^VERY LONG^NAME^OF^MANY PARTS", id: "ZZ-123456789-LONG", birthDate: "19550505", sex: "O" });
  await open(page);
  await page.evaluate(async () => {
    const grid = window.DV.viewportGrid;
    grid.setLayout("3x3");
    const entry = await grid.studyStore.getOrLoadStudy(window.__s.prior.made.studyUid);
    await grid.controllers[4].loadStudySeries(entry, 0);
  });
  await expect(whose(page, 4)).toContainText("Not as in the open study");
  // What of each line is inside the pane, with nothing over it.
  const seen = await page.evaluate(() => {
    const el = window.__s.pane(4).querySelector(".hud-patient");
    const pane = window.__s.pane(4).getBoundingClientRect();
    return [["name", "OTHERPERSON"], ["differs", "Not as in the open study"], ["what differs", "Patient ID, birth date, name"]].filter(([, words]) => {
      const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      for (let node = walk.nextNode(); node; node = walk.nextNode()) {
        const at = node.data.indexOf(words);
        if (at < 0) continue;
        const range = document.createRange();
        range.setStart(node, at);
        range.setEnd(node, at + words.length);
        return [...range.getClientRects()].every((r) => {
          // The row's own box: what is past it is cut off, the last of it by the dots.
          const box = node.parentElement.getBoundingClientRect();
          const cut = node.parentElement.scrollWidth > node.parentElement.clientWidth ? 12 : 0;
          return r.top >= pane.top && r.bottom <= pane.bottom - 14 && r.left >= pane.left && r.right <= box.right - cut && box.right <= pane.right && r.bottom <= box.bottom + 1;
        });
      }
      return false;
    }).map(([what]) => what);
  });
  expect(seen).toEqual(["name", "differs", "what differs"]);
  await expect(whose(page, 4)).toHaveAttribute("title", /VERY LONG.*ZZ-123456789-LONG[^]*Patient ID, birth date, name/);
});

test("in a low pane what failed is one button on top, which covers no line of the pane; what is still to come is the line at its foot", async ({ page }) => {
  await storagePage(page);
  await page.evaluate(async () => {
    const s = window.__s;
    await s.arrive(s.made.stack[0].sop);
    s.study.fail(s.made.stack[1].sop, { message: "the archive refused it", retrying: false });
    await s.open();
  });
  await near(page, 40);
  await page.evaluate(() => {
    const el = window.__s.pane(0);
    Object.assign(el.style, { height: "62px", flex: "none", alignSelf: "start" });
  });
  await frames(page);
  const pane = page.locator(".viewport-pane").first();
  await expect(pane.locator(".hud-failure")).toBeHidden();
  await expect(pane.locator(".pane-arrival")).toBeVisible();
  const foot = await pane.evaluate((el) => el.querySelector(".viewport-area").getBoundingClientRect().bottom - el.querySelector(".pane-arrival").getBoundingClientRect().bottom);
  expect(Math.abs(foot)).toBeLessThan(1);
  const alert = pane.locator(".hud-alert");
  await expect(alert).toBeVisible();
  await expect(alert).toHaveAttribute("aria-label", /^Image 2: the archive refused it\. Try again$/);
  const seen = await page.evaluate(() => {
    const root = window.__s.pane(0);
    const button = root.querySelector(".hud-alert");
    const r = button.getBoundingClientRect();
    const covers = [...root.querySelectorAll(".viewport-hud span, .viewport-hud button, .viewport-hud div")]
      .filter((el) => el !== button && !button.contains(el) && !el.contains(button) && el.offsetParent && el.textContent.trim())
      .filter((el) => {
        const o = el.getBoundingClientRect();
        return o.width && o.height && o.left < r.right && r.left < o.right && o.top < r.bottom && r.top < o.bottom;
      })
      .map((el) => el.className);
    return { onTop: button.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)), covers };
  });
  expect(seen).toEqual({ onTop: true, covers: [] });
});

test("MPR over an image that is replaced says so, and comes back with the new one", async ({ page }) => {
  await openWhole(page);
  await mpr(page);
  await expect.poll(() => page.evaluate(() => window.DV.viewportGrid.controllers[0].mprController._holdsSelectedVolume())).toBe(true);
  await page.evaluate(() => {
    const s = window.__s;
    const one = s.made.stack[4];
    s.study.replace(s.synthetic.syntheticImage({ study: one.study, series: one.series, sop: one.sop, number: 5, levels: [200] }));
  });
  await expect(note(page)).toHaveText("An image of this series was replaced. The view comes back when the series is complete.");
  await page.evaluate(() => window.__s.arrive(window.__s.made.stack[4].sop));
  await expect(note(page)).toBeHidden();
  await expect.poll(() => level(page)).not.toBe(null);
});

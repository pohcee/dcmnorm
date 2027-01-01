const { test, expect } = require("./fixtures");
const { storagePage } = require("./storage-page");

// A study opened from a host's storage (docs/viewer-host-contract.md section 3). The host is src/testing/fake-storage.js
// over the page's private file system; every image of its study is one flat grey level, so the pixels say which one is shown.

const level = (page, pane = 0) => page.evaluate((n) => window.__s.level(n), pane);
const near = (page, want, pane = 0) =>
  expect
    .poll(async () => {
      const got = await level(page, pane);
      return got === null ? null : Math.abs(got - want) <= 2 ? want : got;
    }, { timeout: 15000 })
    .toBe(want);

test("a storage's study opens, shows its images, and close() lets go of every file", async ({ page }) => {
  await storagePage(page);
  const got = await page.evaluate(async () => {
    const s = window.__s;
    await s.study.arriveTogether(s.made.objects.map((o) => o.sop));
    return { opened: await s.open(), uid: s.made.studyUid, contract: s.session.contract };
  });
  expect(got.opened).toEqual({ studyUid: got.uid });
  await near(page, 40);
  await expect(page.locator("#viewer #ws-status")).not.toHaveText("Local files");
  await expect(page.locator("#viewer #patient-info-meta")).toContainText("SYNTHETIC");
  // Nothing of the study is kept.
  const kept = await page.evaluate(async () => ({ databases: (await indexedDB.databases()).map((d) => d.name), caches: await caches.keys(), local: JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }) }));
  expect(kept.databases).toEqual([]);
  expect(kept.caches).toEqual([]);
  expect(kept.local).not.toContain(got.uid);
  const after = await page.evaluate(async () => {
    const s = window.__s;
    await s.session.close();
    await new Promise((resolve) => setTimeout(resolve, 2000));
    await s.disk.clear(); // rejects while a worker has a file open
    return { open: s.storage.opened.size, html: document.getElementById("viewer").innerHTML, closed: s.closed };
  });
  expect(after).toEqual({ open: 0, html: "", closed: { reason: "closed" } });
  await page.evaluate(async () => {
    const s = window.__s;
    for (const o of s.made.objects) s.study.withdraw(o.sop);
    await s.arrive(s.made.objects.map((o) => o.sop));
    await s.open();
  });
  await near(page, 40);
  await page.evaluate(() => window.__s.session.close());
});

test("the host's own error from open reaches session.opened as it is, and the page says it", async ({ page }) => {
  await storagePage(page);
  const got = await page.evaluate(async () => {
    const { mount } = await import(window.__host.module);
    const session = await mount(document.getElementById("viewer"), { storage: window.__s.storage, studyUid: "1.2.3" });
    const error = await session.opened.catch((e) => e);
    return { code: error.code, message: error.message };
  });
  expect(got).toEqual({ code: "DV_STUDY_NOT_FOUND", message: "there is no such study here" });
  await expect(page.locator("#viewer #local-start-message, #viewer #local-start")).toContainText(["there is no such study here"]);
  await page.evaluate(() => window.DV.DcmnormViewer.session.close());
});

// ---- while the study is still arriving ------------------------------------------------------------------------------------

const say = (fn, arg) => (page) => page.evaluate(fn, arg);
const pane = (page, n = 0) => page.locator("#viewer .viewport-pane").nth(n);
// The pane's line while its series comes: no text, what it waits for is its title (quiet-open, host contract 8.1).
const label = (page, n = 0) => pane(page, n).locator(".pane-arrival");
const failure = (page, n = 0) => pane(page, n).locator(".hud-failure-text");
const status = (page) => page.locator("#viewer #arrival-status");
const note = (page, n = 0) => pane(page, n).locator(".viewer-not-here");
const thumb = (page, n) => page.locator("#viewer .thumb-item").nth(n);
const click = (page, n) => thumb(page, n).locator(".series-thumb-media").click();
const everything = say(() => window.__s.arrive(window.__s.made.objects.map((o) => o.sop)));
const controller = (page, fn, arg) => page.evaluate(({ body, arg }) => new Function("c", "arg", `return (${body})(c, arg)`)(window.DV.viewportGrid.controllers[0], arg), { body: String(fn), arg });

test("a study is laid out from its headers alone, says what is missing, and shows images in the order they come", async ({ page }) => {
  await storagePage(page);
  await page.evaluate(() => window.__s.open());
  await expect(page.locator("#viewer .thumb-item")).toHaveCount(3);
  await expect(note(page)).toHaveText("Image 1 of 5 has not arrived yet");
  await expect(label(page)).toHaveAttribute("title", "Series incomplete: 0 of 5 images");
  await expect(status(page)).toHaveText("Loading the study");
  await expect(status(page)).toHaveAttribute("title", /^Loading 0 of 7\n/);
  await expect(page.locator("#viewer .study-panel-arrival").first()).toHaveText("Loading 0 of 7");
  await expect(thumb(page, 0).locator(".thumb-progress")).toHaveAttribute("aria-valuetext", "0 of 5");
  expect(await level(page)).toBe(null);
  // Another image of the series: the pane doesn't show it in the place of the one that is selected.
  await page.evaluate(() => window.__s.arrive(window.__s.made.stack[3].sop));
  await expect(label(page)).toHaveAttribute("title", "Series incomplete: 1 of 5 images");
  expect(await level(page)).toBe(null);
  await page.evaluate(() => window.__s.arrive(window.__s.made.stack[0].sop));
  await near(page, 40);
  await expect(note(page)).toBeHidden();
  await expect(label(page)).toBeVisible();
  await expect(label(page)).toHaveAttribute("title", "Series incomplete: 2 of 5 images");
  await expect(pane(page)).not.toContainText("incomplete");
  await expect(thumb(page, 0).locator("img")).toHaveCount(1);
  await page.evaluate(() => window.__s.arrive(window.__s.made.stack.map((o) => o.sop)));
  // Its series is whole, the study isn't: the status row says that, the pane nothing.
  await expect(label(page)).toBeHidden();
  await expect(status(page)).toHaveText("Loading the study");
  await expect(status(page)).toHaveAttribute("title", /^Loading 5 of 7\n/);
  await everything(page);
  await expect(label(page)).toBeHidden();
  await expect(page.locator("#viewer #arrival-status")).toBeHidden();
  await expect(page.locator("#viewer .study-panel-arrival").first()).toBeHidden();
  await near(page, 40);
});

test("a study whose list isn't complete says so in every layout, whatever has come", async ({ page }) => {
  await storagePage(page, { list: false });
  await page.evaluate(async () => {
    const s = window.__s;
    s.study.list(s.made.objects, { listing: "partial", summary: s.summary });
    await s.arrive(s.made.objects.map((o) => o.sop));
    await s.open();
  });
  for (const layout of ["1x1", "1x2", "2x2"]) {
    await page.evaluate((to) => window.DV.viewportGrid.setLayout(to), layout);
    const panes = page.locator("#viewer .viewport-pane");
    const count = await panes.count();
    // Every series is here: no pane says anything, the status row does.
    for (let i = 0; i < count; i += 1) await expect(label(page, i)).toBeHidden();
    await expect(panes).not.toContainText(["incomplete"]);
  }
  await expect(page.locator("#viewer #arrival-status")).toHaveText("Loading the study");
  await expect(page.locator("#viewer #arrival-status")).toHaveAttribute("title", /^Loading\. 7 images so far\n/);
  await page.evaluate(() => window.__s.study.listed());
  await expect(page.locator("#viewer #arrival-status")).toBeHidden();
  for (let i = 0; i < 4; i += 1) await expect(label(page, i)).toBeHidden();
});

test("a failed image is named on its series, on the pane and in the status bar until it comes", async ({ page }) => {
  await storagePage(page);
  await page.evaluate(async () => {
    const s = window.__s;
    await s.arrive(s.made.objects.filter((o) => o !== s.made.stack[1]).map((o) => o.sop));
    s.study.fail(s.made.stack[1].sop, { code: "DV_STORAGE_FAILED", message: "the archive refused it", retrying: true });
    await s.open();
  });
  await near(page, 40);
  // Nothing more to come of the series: no line, the failure is said.
  await expect(label(page)).toBeHidden();
  await expect(failure(page)).toHaveText("Image 2: the archive refused it. Trying again.");
  await expect(failure(page)).toHaveAttribute("title", /Image 2: the archive refused it \(trying again\)/);
  await expect(thumb(page, 0).locator(".thumb-arrival")).toHaveText("4 of 5, 1 failed");
  await expect(page.locator("#viewer #arrival-status")).toHaveText("1 of 7 images failed");
  await controller(page, (c) => c.stepImageSelection(1));
  await expect(note(page)).toHaveText("Image 2 of 5 could not be loaded: the archive refused it. Trying again.");
  expect(await level(page)).toBe(null);
  // A series that is all there says nothing; the status row says that the study isn't.
  await click(page, 2);
  await near(page, 230);
  await expect(label(page)).toBeHidden();
  await expect(failure(page)).toBeHidden();
  await expect(page.locator("#viewer #arrival-status")).toHaveText("1 of 7 images failed");
  await click(page, 0);
  await near(page, 40);
  await controller(page, (c) => c.stepImageSelection(1));
  await page.evaluate(() => window.__s.arrive(window.__s.made.stack[1].sop));
  await near(page, 48);
  await expect(label(page)).toBeHidden();
});

test("an object that failed before its header came has a place in its series that says so", async ({ page }) => {
  await storagePage(page, { list: false });
  await page.evaluate(async () => {
    const s = window.__s;
    const lost = s.made.stack[2];
    s.study.list(s.made.objects, { header: false, listing: "complete", summary: s.summary });
    await s.arrive(s.made.objects.filter((o) => o !== lost).map((o) => o.sop));
    await s.open();
    s.study.fail(lost.sop, { code: "DV_STORAGE_FAILED", message: "it was never sent", retrying: false });
  });
  await expect(failure(page)).toHaveText("it was never sent");
  await expect(label(page)).toBeHidden();
  await expect(thumb(page, 0).locator(".thumb-instance-count")).toHaveText("5");
  await near(page, 40);
});

// It is the image that the pane shows already, so nothing is drawn anew for it.
for (const isAsked of [false, true]) {
  test(`while the study is listed, a pane ${isAsked ? "stays at an image that was asked for" : "goes to the first image"}`, async ({ page }) => {
    await storagePage(page, { list: false });
    const third = await page.evaluate(async (ask) => {
      const s = window.__s;
      const { stack } = s.made;
      s.study.list(stack.slice(2), { listing: "partial", summary: s.summary });
      await s.arrive(stack.slice(2).map((o) => o.sop));
      await s.open();
      const [c] = window.DV.viewportGrid.controllers;
      for (let i = 0; i < 100 && !c.shownSopInstanceUID; i += 1) await new Promise((r) => setTimeout(r, 50));
      if (ask) await c.applyViewState({ study: s.made.studyUid, series: stack[2].series, sop: stack[2].sop });
      const was = c.shownSopInstanceUID === stack[2].sop;
      s.study.list(s.made.objects, { listing: "complete", summary: s.summary });
      await s.arrive(s.made.objects.map((o) => o.sop));
      return was;
    }, isAsked);
    expect(third).toBe(true);
    await expect.poll(() => page.evaluate(() => window.DV.viewportGrid.controllers[0].selectedSeries.instances.length)).toBe(5);
    await near(page, isAsked ? 56 : 40);
    await page.waitForTimeout(500);
    await near(page, isAsked ? 56 : 40);
  });
}

test("frames of a multi-frame object are shown while it is partial", async ({ page }) => {
  await storagePage(page);
  await page.evaluate(async () => {
    const s = window.__s;
    const { multiframe } = s.made;
    const frame = 64 * 64 * 2;
    await s.study.arrive(multiframe.sop, multiframe.size - 5 * frame - 100);
    await s.open();
  });
  await click(page, 1);
  await near(page, 120);
  await expect(label(page)).toBeVisible();
  await expect(label(page)).toHaveAttribute("title", "Series incomplete: 2 of 8 frames");
  await controller(page, (c) => c.stepImageSelection(1));
  await near(page, 128);
  await controller(page, (c) => c.goToImageEdge("last"));
  await expect(note(page)).toHaveText("Frame 8 of 8 has not arrived yet");
  expect(await level(page)).toBe(null);
  await page.evaluate(() => window.__s.arrive(window.__s.made.multiframe.sop));
  await near(page, 176);
});

test("an image whose bytes are withdrawn goes at once, and comes back as what it is then", async ({ page }) => {
  await storagePage(page);
  await everything(page);
  await page.evaluate(() => window.__s.open());
  await near(page, 40);
  await controller(page, (c) => c.stepImageSelection(1));
  await near(page, 48);
  await page.evaluate(() => window.__s.study.withdraw(window.__s.made.stack[1].sop));
  await expect(note(page)).toHaveText("Image 2 of 5 has not arrived yet");
  expect(await level(page)).toBe(null);
  await expect(label(page)).toHaveAttribute("title", "Series incomplete: 4 of 5 images");
  await page.evaluate(async () => {
    const s = window.__s;
    const { stack, studyUid } = s.made;
    const other = s.synthetic.syntheticImage({ study: studyUid, series: stack[1].series, sop: stack[1].sop, number: 2, seriesNumber: 1, levels: [200] });
    s.study.replace(other);
    await s.study.arrive(other.sop);
  });
  await near(page, 200);
  await expect(label(page)).toBeHidden();
  // The others, also from what was made of the whole series before.
  await controller(page, (c) => c.stepImageSelection(1));
  await near(page, 56);
  await controller(page, (c) => c.stepImageSelection(-1));
  await near(page, 200);
});

test("a corrected header: the patient's details change everywhere, the image stays", async ({ page }) => {
  await storagePage(page);
  await everything(page);
  await page.evaluate(() => window.__s.open());
  await near(page, 40);
  await expect(page.locator("#viewer #patient-info-meta")).toContainText("SYNTHETIC^ALPHA");
  await page.evaluate(() => {
    const s = window.__s;
    for (const o of s.made.objects) s.study.header(o.sop, s.synthetic.corrected(o.header, { "00100010": "SYNTHETIC^BRAVO", "00100020": "SYN-91", "00081030": "CORRECTED STUDY", "0008103E": "CORRECTED SERIES" }));
    // The summary's patient follows; until then the two contradict each other.
    s.study.describe({ patientName: "SYNTHETIC^BRAVO", patientId: "SYN-91", studyDescription: "CORRECTED STUDY" });
  });
  await expect(page.locator("#viewer #patient-info-meta")).toContainText("SYNTHETIC^BRAVO");
  await expect(page.locator("#viewer #patient-info-meta")).toContainText("SYN-91");
  await expect(page.locator("#viewer .study-panel-desc").first()).toHaveText("CORRECTED STUDY");
  await expect(thumb(page, 0).locator(".thumb-title")).toContainText("CORRECTED SERIES");
  await expect(pane(page).locator(".hud-title")).toContainText("CORRECTED SERIES");
  await expect(page.locator("#viewer")).not.toContainText("ALPHA");
  await expect(page.locator("#viewer")).not.toContainText("SYNTHETIC STUDY");
  await near(page, 40);
});

test("objects added while the study is open: the shown image, window, zoom and measurements stay", async ({ page }) => {
  await storagePage(page, { list: false });
  await page.evaluate(async () => {
    const s = window.__s;
    const late = [s.made.stack[0], s.made.stack[2]];
    const first = s.made.objects.filter((o) => !late.includes(o));
    s.late = late;
    s.study.list(first, { listing: "partial", summary: s.summary });
    await s.arrive(first.map((o) => o.sop));
    await s.open();
  });
  await near(page, 48);
  await controller(page, (c) => c.stepImageSelection(1));
  await near(page, 64);
  await controller(page, (c) => {
    const { studyInstanceUID, seriesInstanceUID, sopInstanceUID, sopClassUID } = c.getSelectedImageInstance();
    c.studyStore.getMeasurementStore().add({
      type: "length", studyUid: studyInstanceUID, seriesUid: seriesInstanceUID, sopUid: sopInstanceUID, sopClass: sopClassUID,
      space: "image", points: [[10, 10], [40, 40]], frameIndex: 0, frameCount: 1, modality: "CT", text: "",
      cal: { calibrated: true, colMm: 1, rowMm: 1, source: "PixelSpacing" }, gsps: null,
    });
    Object.assign(c.viewerImageState, { zoom: 1.5, panX: 12, panY: -7, window: 0.8 });
    return c.renderCurrentSeriesImage();
  });
  await expect(pane(page).locator(".measure-length")).toHaveCount(1);
  const shown = () =>
    controller(page, (c) => ({
      sop: c.getSelectedImageInstance().sopInstanceUID,
      index: c.selectedSeriesImageIndex,
      view: { ...c.viewerImageState },
      mark: c.$root.find(".measure-length").attr("data-id"),
      level: window.__s.level(),
    }));
  const before = await shown();
  await page.evaluate(async () => {
    const s = window.__s;
    s.study.list(s.late, { listing: "complete", summary: s.summary });
    await s.arrive(s.late.map((o) => o.sop));
  });
  await expect(thumb(page, 0).locator(".thumb-instance-count")).toHaveText("5");
  await expect(label(page)).toBeHidden();
  await expect.poll(shown).toEqual({ ...before, index: 3 });
  await controller(page, (c) => c.stepImageSelection(-1));
  await near(page, 56);
});

test("a study of which nothing is known yet is hung when its first series comes", async ({ page }) => {
  await storagePage(page, { list: false });
  await page.evaluate(async () => {
    const s = window.__s;
    s.study.describe(s.summary);
    await s.open();
  });
  await expect(page.locator("#viewer #arrival-status")).toHaveText("Loading the study");
  await expect(page.locator("#viewer #arrival-status")).toHaveAttribute("title", /^Loading the list of images/);
  await expect(page.locator("#viewer #patient-info-meta")).toContainText("SYNTHETIC");
  await page.evaluate(async () => {
    const s = window.__s;
    s.study.list(s.made.objects, { listing: "complete", summary: s.summary });
    await s.arrive(s.made.objects.map((o) => o.sop));
  });
  await expect(page.locator("#viewer .thumb-item")).toHaveCount(3);
  await near(page, 40);
  await expect(label(page)).toBeHidden();
});

test("the storage is told what the panes wait for, and never asked for the whole study", async ({ page }) => {
  await storagePage(page);
  await page.evaluate(() => window.__s.open());
  const last = () => page.evaluate(() => window.__s.study.demands.at(-1) || []);
  const { stack, multiframe, single, frames } = await page.evaluate(() => {
    const of = ({ sop, series }) => ({ sop, series });
    const { made } = window.__s;
    return { stack: made.stack.map(of), multiframe: of(made.multiframe), single: of(made.single), frames: made.multiframe.frames };
  });
  const rest = [{ series: stack[0].series, priority: "visible" }, { series: multiframe.series, priority: "visible" }];
  await expect.poll(last).toEqual([
    { sop: stack[0].sop, priority: "interactive" },
    { sop: multiframe.sop, frames: [0, 1], priority: "interactive" },
    { sop: single.sop, priority: "thumbnail" },
    { sop: stack[1].sop, priority: "visible" },
    { sop: multiframe.sop, frames: [1, frames - 1], priority: "visible" },
    ...stack.slice(2).map(({ sop }) => ({ sop, priority: "visible" })),
    ...rest,
    { series: single.series, priority: "next" },
  ]);
  // On, and back: what comes next is what lies that way.
  await controller(page, (c) => c.stepImageSelection(1));
  await controller(page, (c) => c.stepImageSelection(1));
  const panesFirst = async () => (await last()).filter((i) => i.priority !== "thumbnail").slice(0, 3).map((i) => i.sop);
  await expect.poll(panesFirst).toEqual([stack[2].sop, multiframe.sop, stack[3].sop]);
  await controller(page, (c) => c.stepImageSelection(-1));
  // The image before it is the series' picture too.
  await expect.poll(async () => (await last()).filter((i) => i.sop !== single.sop).slice(0, 3).map((i) => i.sop)).toEqual([stack[1].sop, multiframe.sop, stack[0].sop]);
  await click(page, 2);
  await expect.poll(async () => (await last())[0]).toEqual({ sop: single.sop, priority: "interactive" });
  await click(page, 1);
  await controller(page, (c) => c.stepImageSelection(1));
  await expect.poll(async () => (await last())[0]).toEqual({ sop: multiframe.sop, frames: [1, 1], priority: "interactive" });
  // In every one of them, what is on the screens comes before anything else.
  const ranks = await page.evaluate(() => window.__s.study.demands.map((list) => list.map((i) => ["interactive", "thumbnail", "visible", "next"].indexOf(i.priority))));
  for (const list of ranks) expect(list).toEqual([...list].sort((x, y) => x - y));
  await everything(page);
  await expect.poll(last).toEqual([]);
});

// What the host was last asked for: "priority uid[ frames]".
const asked = (page) => page.evaluate(() => (window.__s.study.demands.at(-1) || []).map((i) => [i.priority, i.sop || i.series].join(" ")));
const needed = async (page) => (await asked(page)).filter((item) => item.startsWith("interactive"));

// All of the study but the stack's fourth image.
async function openButOne(page) {
  await storagePage(page);
  await page.evaluate(async () => {
    const { made } = window.__s;
    await window.__s.arrive(made.objects.filter((o) => o !== made.stack[3]).map((o) => o.sop));
    await window.__s.open();
  });
  await near(page, 40);
  const series = await page.evaluate(() => window.__s.made.stack[0].series);
  await expect.poll(() => asked(page)).toEqual([expect.stringMatching(/^visible /), `visible ${series}`]);
  return series;
}

for (const view of ["axial", "3d"]) {
  test(`a pane that goes to ${view === "3d" ? "3D" : "MPR"} needs its whole series, until it goes back`, async ({ page }) => {
    const series = await openButOne(page);
    await page.evaluate((v) => {
      window.__going = window.DV.viewportGrid.controllers[0].mprController.activate(v);
    }, view);
    await expect.poll(() => asked(page)).toEqual([`visible ${series}`]);
    await controller(page, (c) => c.mprController.deactivate());
    await expect.poll(() => asked(page)).toHaveLength(2);
  });
}

test("a pane that fuses two series needs both, until the overlay is taken off", async ({ page }) => {
  await storagePage(page);
  const { pet, stack } = await page.evaluate(async () => {
    const s = window.__s;
    const { synthetic, made } = s;
    const of = made.stack[0].header["00200052"];
    const extra = Array.from({ length: 5 }, (_, i) => s.variant(
      synthetic.syntheticImage({ study: made.studyUid, series: synthetic.uid(1, 4), sop: synthetic.uid(1, 4, i + 1), number: i + 1, seriesNumber: 4, levels: [200], seriesDescription: "PET" }),
      { "00080060": { vr: "CS", Value: ["PT"] }, "00200052": of }));
    s.study.list(extra, {});
    await s.arrive(made.objects.map((o) => o.sop));
    await s.open();
    return { pet: extra[0].series, stack: made.stack.map((o) => o.sop) };
  });
  // Which pane has the stack depends on whether the PET was listed before the study was hung.
  const own = await page.evaluate(() => window.__s.made.stack[0].series);
  const paneOfStack = () => page.evaluate((uid) => window.DV.viewportGrid.controllers.findIndex((c) => c.selectedSeries?.seriesInstanceUID === uid && c.$root.attr("data-picture") === "full"), own);
  await expect.poll(paneOfStack, { timeout: 15000 }).toBeGreaterThanOrEqual(0);
  await page.evaluate((n) => window.DV.viewportGrid.toggleMaximize(window.DV.viewportGrid.controllers[n]), await paneOfStack());
  await expect.poll(() => needed(page)).toEqual([]);
  await page.evaluate(() => {
    const c = window.__pane = window.DV.viewportGrid.controllers.find((pane) => pane.isOnScreen);
    window.__fusing = window.DV.PaneFusion.for(c).startOverlay(c.studyEntry, c.studyEntry.seriesList.find((series) => series.modality === "PT"));
  });
  const whole = async () => (await asked(page)).filter((item) => [pet, own].some((uid) => item === `visible ${uid}`));
  await expect.poll(whole).toEqual([`visible ${pet}`]);
  await page.evaluate((sop) => window.__s.study.withdraw(sop), stack[4]);
  await expect.poll(whole).toEqual([`visible ${own}`, `visible ${pet}`]);
  await page.evaluate((sop) => window.__s.arrive(sop), stack[4]);
  await page.evaluate(() => window.__pane._fusion.removeOverlay());
  await expect.poll(whole).toEqual([]);
});

test("only what can be seen is needed at once: not the panes behind a maximized one", async ({ page }) => {
  await storagePage(page);
  await page.evaluate(() => window.__s.open());
  await expect.poll(() => needed(page)).toHaveLength(2);
  const first = (await needed(page))[0];
  await page.evaluate(() => window.DV.viewportGrid.toggleMaximize(window.DV.viewportGrid.controllers[0]));
  await expect.poll(() => needed(page)).toEqual([first]);
  await page.evaluate(() => window.DV.viewportGrid.toggleMaximize(window.DV.viewportGrid.controllers[0]));
  await expect.poll(() => needed(page)).toHaveLength(2);
});

test("a slide needs all of its series: its base level alone shows nothing", async ({ page }) => {
  const K = await import("../storage-kit.mjs");
  const objects = K.F.syntheticSlide(K.wasm, { columns: 512, rows: 512, tile: 128, levels: [1, 4] }).map(({ bytes }) => K.objectOf(bytes));
  const { study: studyUid, series } = objects[0];
  const both = [`interactive ${objects[1].sop}`, `visible ${series}`]; // the smallest level, then all
  await storagePage(page);
  await page.evaluate(async ({ studyUid, objects }) => {
    const s = window.__s;
    s.study = s.storage.study(studyUid);
    s.objects = objects.map((o) => ({ ...o, bytes: Uint8Array.from(atob(o.bytes), (c) => c.charCodeAt(0)) }));
    s.study.list(s.objects, { listing: "complete", summary: s.synthetic.summaryOf(studyUid, s.objects) });
    await s.open({ studyUid });
  }, { studyUid, objects: objects.map((o) => ({ ...o, bytes: Buffer.from(o.bytes).toString("base64") })) });
  await expect.poll(() => asked(page)).toEqual(both);
  await page.evaluate(() => window.__s.study.arrive(window.__s.objects[0].sop));
  await expect(page.locator("#viewer .thumb-item")).toHaveCount(1);
  await page.waitForTimeout(700); // the arrival has been told, and what is needed since
  expect(await asked(page)).toEqual(both);
  await page.evaluate(() => window.__s.study.arriveTogether(window.__s.objects.map((o) => o.sop)));
  await expect.poll(() => page.evaluate(() => window.DV.viewportGrid.controllers[0].slideViewport?.isDrawn === true), { timeout: 15000 }).toBe(true);
  await expect.poll(() => asked(page)).toEqual([]);
});

test("a viewer that is closed wants nothing more", async ({ page }) => {
  await storagePage(page);
  await page.evaluate(() => window.__s.open());
  await expect.poll(() => page.evaluate(() => (window.__s.study.demands.at(-1) || []).length)).toBeGreaterThan(0);
  await page.evaluate(() => window.__s.session.close());
  expect(await page.evaluate(() => window.__s.study.demands.at(-1))).toEqual([]);
});

test("what was replaced is gone from pane and panel in the event itself", async ({ page }) => {
  await storagePage(page);
  await everything(page);
  await page.evaluate(() => window.__s.open());
  await near(page, 40);
  await expect(thumb(page, 0).locator("img")).toHaveCount(1);
  // The first listener after the viewer's own: it looks at the page as the event leaves it.
  const got = await page.evaluate(
    () =>
      new Promise((resolve) => {
        const s = window.__s;
        window.DV.studySource.on("studychanged", ({ replaced }) => {
          if (replaced.size) resolve({ level: s.level(), thumbs: document.querySelectorAll("#viewer .thumb-item:first-child img").length });
        });
        s.study.withdraw(s.made.stack[0].sop);
      }),
  );
  expect(got).toEqual({ level: null, thumbs: 0 });
  await expect(thumb(page, 0).locator(".thumb-progress")).toHaveAttribute("aria-valuetext", "4 of 5");
});

test("MPR waits for the whole series, and a slice that is withdrawn or replaced is out of the volume", async ({ page }) => {
  await storagePage(page);
  await page.evaluate(async () => {
    const s = window.__s;
    await s.arrive(s.made.objects.filter((o) => o !== s.made.stack[2]).map((o) => o.sop));
    await s.open();
  });
  await near(page, 40);
  await controller(page, (c) => void c.activateMpr("axial"));
  await expect(pane(page).locator(".viewer-mpr-building")).toContainText("Waiting for the series: 4 of 5 images are here");
  await page.evaluate(() => window.__s.arrive(window.__s.made.stack[2].sop));
  await expect(pane(page).locator(".viewer-mpr-building")).toBeHidden();
  await expect.poll(() => level(page)).toBeGreaterThan(30);
  await controller(page, (c) => c.mprController.setView("coronal"));
  const before = await level(page);
  expect(before).toBeGreaterThan(40);
  await page.evaluate(() => window.__s.study.withdraw(window.__s.made.stack[2].sop));
  await expect(note(page)).toContainText("was withdrawn");
  expect(await level(page)).toBe(null);
  await page.evaluate(async () => {
    const s = window.__s;
    const { sop, series } = s.made.stack[2];
    const other = s.synthetic.syntheticImage({ study: s.made.studyUid, series, sop, number: 3, seriesNumber: 1, levels: [250] });
    s.study.replace(other);
    await s.study.arrive(other.sop);
  });
  await expect.poll(() => level(page)).toBeGreaterThan(before + 20);
});

// ---- priors and revocation --------------------------------------------------------------------------------------------------

// The kit's study 2, a prior of study 1, as window.__s.prior {made, study, summary}. `relate`: the host names it already.
const withPrior = (page, { list = true, relate = true } = {}) =>
  page.evaluate(
    ({ list, relate }) => {
      const s = window.__s;
      const made = s.synthetic.syntheticStudy(2, { date: "20240305" });
      const study = s.storage.study(made.studyUid);
      const summary = s.synthetic.summaryOf(made.studyUid, made.objects);
      study.describe(summary);
      s.prior = { made, study, summary };
      s.prior.list = () => study.list(made.objects, { listing: "complete", summary });
      if (list) s.prior.list();
      if (relate) s.storage.relate(s.made.studyUid, [summary]);
    },
    { list, relate },
  );

test("a prior that the host finds later joins the list, is hung, and says while it is incomplete", async ({ page }) => {
  await storagePage(page);
  await everything(page);
  await withPrior(page, { relate: false });
  await page.evaluate(() => {
    const s = window.__s;
    s.storage.relate(s.made.studyUid, new Promise((resolve) => (s.found = () => resolve([s.prior.summary]))));
    return s.open();
  });
  await near(page, 40);
  await expect(pane(page, 1)).toContainText("Looking for prior");
  await page.evaluate(() => window.__s.found());
  await expect(page.locator("#viewer .study-panel")).toHaveCount(2);
  await expect(label(page, 1)).toHaveAttribute("title", /^Series incomplete: 0 of/);
  await expect(label(page, 0)).toBeHidden();
  await expect(pane(page, 1).locator(".hud-prior")).toContainText("PRIOR");
  await page.evaluate(() => window.__s.prior.study.arriveTogether(window.__s.prior.made.objects.map((o) => o.sop)));
  await near(page, 40, 1);
  await expect(label(page, 1)).toBeHidden();
  await near(page, 40, 0);
});

test("a prior of which nothing is stored yet keeps its pane, and takes it when its first series comes", async ({ page }) => {
  await storagePage(page);
  await everything(page);
  await withPrior(page, { list: false });
  await page.evaluate(() => window.__s.open());
  await near(page, 40);
  await expect(pane(page, 1)).toContainText("The prior study has not arrived yet");
  await page.evaluate(async () => {
    const { prior } = window.__s;
    prior.list();
    await prior.study.arriveTogether(prior.made.objects.map((o) => o.sop));
  });
  await near(page, 40, 1);
  await expect(pane(page, 1).locator(".hud-prior")).toContainText("PRIOR");
  await expect(label(page, 1)).toBeHidden();
});

test("a prior found before the open study's first series comes takes its pane, which never shows the open study meanwhile", async ({ page }) => {
  await storagePage(page, { list: false });
  await withPrior(page);
  // Every study that the prior's pane shows, from the moment the viewer is mounted.
  await page.evaluate(async () => {
    const s = window.__s;
    s.priorPane = new Set();
    s.watch = setInterval(() => {
      const panes = window.DV && window.DV.viewportGrid ? window.DV.viewportGrid.controllers : [];
      const entry = panes[1] && panes[1].studyEntry;
      if (entry) s.priorPane.add(entry.studyInstanceUID);
    }, 5);
    await s.open();
  });
  // The related studies are known while the open study has nothing to hang yet.
  await expect(page.locator("#viewer .study-panel")).toHaveCount(2);
  await page.evaluate(async () => {
    const s = window.__s;
    const [first] = s.made.objects;
    s.study.list(s.made.objects, { listing: "partial", summary: s.summary });
    await s.arrive(s.made.objects.filter((o) => o.series === first.series).map((o) => o.sop));
  });
  await near(page, 40);
  await expect(pane(page, 1).locator(".hud-prior")).toContainText("PRIOR");
  // The open study's date came with its header: it is the newer one, and is listed first.
  await expect(page.locator("#viewer .study-panel").first()).toHaveClass(/is-open-study/);
  const date = page.locator("#viewer .study-panel").first().locator(".study-panel-date");
  const came = await page.evaluate(() => DVDateFormat.format(DV.viewportGrid.controllers[0].studyEntry.metadata.StudyDate));
  expect(came).toMatch(/\d{4}/);
  await expect(date).toHaveText(came);
  // Another date format says the date that came, not the one that was missing.
  await page.evaluate(() => DV.viewportGrid.seriesPanel.refreshDates());
  await expect(date).toHaveText(came);
  await page.evaluate(async () => {
    const s = window.__s;
    s.study.list(s.made.objects, { listing: "complete", summary: s.summary });
    await s.arrive(s.made.objects.map((o) => o.sop));
    await s.prior.study.arriveTogether(s.prior.made.objects.map((o) => o.sop));
  });
  await near(page, 40, 1);
  await expect(pane(page, 1).locator(".hud-prior")).toContainText("PRIOR");
  const shown = await page.evaluate(() => {
    const s = window.__s;
    clearInterval(s.watch);
    return [...s.priorPane];
  });
  expect(shown).toEqual([await page.evaluate(() => window.__s.prior.made.studyUid)]);
});

for (const [when, described] of [["comes after the others", false], ["is known before its first series", true]]) test(`the list of studies has the newest first, also when the open study's date ${when}`, async ({ page }) => {
  await storagePage(page, { list: false });
  await page.evaluate((described) => {
    const s = window.__s;
    if (described) s.study.describe(s.summary);
    const other = (n, date) => {
      const made = s.synthetic.syntheticStudy(n, { date });
      return s.synthetic.summaryOf(made.studyUid, made.objects);
    };
    s.storage.relate(s.made.studyUid, [other(2, "19990305"), other(3, "20990101"), other(4, "19980101")]);
    return s.open();
  }, described);
  const panels = page.locator("#viewer .study-panel");
  const place = () => panels.evaluateAll((all) => all.map((el) => (el.classList.contains("is-open-study") ? "open" : (/19\d\d|20\d\d/.exec(el.querySelector(".study-panel-date").textContent) || [""])[0])));
  // Without a date it is the first one.
  await expect.poll(place).toEqual(described ? ["2099", "open", "1999", "1998"] : ["open", "2099", "1999", "1998"]);
  await page.evaluate(async () => {
    const s = window.__s;
    s.study.list(s.made.objects, { listing: "complete", summary: s.summary });
    await s.arrive(s.made.objects.map((o) => o.sop));
  });
  await expect.poll(place).toEqual(["2099", "open", "1999", "1998"]);
});

// What the page says of the study once it was taken back and opened again, the host's answer being `refusal` (null: it opens).
async function takenBack(page, reason, refusal) {
  await storagePage(page);
  return page.evaluate(async ({ reason, refusal }) => {
    const s = window.__s;
    await s.arrive(s.made.objects.map((o) => o.sop));
    await s.open();
    const viewer = document.getElementById("viewer");
    s.study.revoke(reason);
    const left = viewer.innerHTML;
    for (const end = Date.now() + 2000; !s.closed && Date.now() < end; ) await new Promise((r) => setTimeout(r, 20));
    const said = document.body.innerText;
    // Refused in the host's words, or cleared and fetched again.
    let study = s.study;
    if (!refusal) {
      for (const end = Date.now() + 2000; ; await new Promise((r) => setTimeout(r, 50))) {
        const failed = await s.storage.clear(s.made.studyUid).then(() => null, (e) => e);
        if (!failed) break;
        if (Date.now() > end) throw failed;
      }
      study = s.storage.study(s.made.studyUid);
      study.list(s.made.objects, { listing: "complete", summary: s.summary });
      await study.arriveTogether(s.made.objects.map((o) => o.sop));
    }
    let opens = 0;
    study.before = async (call) => {
      if (call !== "open") return;
      opens += 1;
      if (refusal) throw Object.assign(new Error("the host's words"), { code: refusal });
    };
    const closed = s.closed;
    const error = await s.open().then(() => null, (e) => e.code);
    await new Promise((r) => setTimeout(r, 1000));
    return { left, said, closed, error, opens, text: viewer.innerText, images: window.DV.viewportGrid ? window.DV.viewportGrid.controllers.filter((c) => c.selectedSeries).length : 0 };
  }, { reason, refusal });
}

for (const [reason, refusal] of [["access", "DV_ACCESS_DENIED"], ["signed-out", "DV_STUDY_NOT_FOUND"]]) {
  test(`revoked (${reason}) and refused with ${refusal} when it is opened again: the host's words, nothing of the study`, async ({ page }) => {
    const got = await takenBack(page, reason, refusal);
    expect(got).toMatchObject({ left: "", closed: { reason }, error: refusal, opens: 1, images: 0 });
    expect(got.text).toContain("the host's words");
    expect(got.text).not.toContain("SYN");
  });
}

test("revoked because the storage was cleared: nothing says that access was denied, and the study opens again", async ({ page }) => {
  const got = await takenBack(page, "storage-cleared", null);
  expect(got).toMatchObject({ left: "", closed: { reason: "storage-cleared" }, error: null, opens: 1 });
  expect(got.images).toBeGreaterThan(0);
  for (const text of [got.said, got.text]) expect(text).not.toMatch(/denied|access(?!ion)|allowed|refused|not be opened/i);
  await near(page, 40);
});

for (const which of ["study", "prior"]) {
  test(`revoked (the ${which}), while images are decoded: the page is empty at once and the files can be deleted`, async ({ page }) => {
    await storagePage(page);
    await withPrior(page);
    const got = await page.evaluate(async (which) => {
      const s = window.__s;
      for (const { made, study } of [s, s.prior]) await study.arriveTogether(made.objects.map((o) => o.sop));
      await s.open();
      await window.DV.studyStore.getOrLoadStudy(s.prior.made.studyUid);
      // Requests of both studies on their way to the workers, and one that a worker has.
      const ask = (sop, uid, series) => window.DV.studySource.wsRequest("studies.imageTexture", { studyInstanceUID: uid, seriesInstanceUID: series, sopInstanceUID: sop, frameIndex: 0 }).then(() => "answered", (e) => e.code);
      const asked = [...s.made.objects, ...s.prior.made.objects].map((o) => ask(o.sop, o.study, o.series));
      await Promise.race(asked);
      const viewer = document.getElementById("viewer");
      (which === "prior" ? s.prior.study : s.study).revoke("signed-out");
      const at = performance.now();
      const left = viewer.innerHTML;
      while (!s.closed && performance.now() - at < 2000) await new Promise((r) => setTimeout(r, 20));
      const closed = s.closed;
      let error = null;
      do {
        error = await s.disk.clear().then(() => null, (e) => e);
        if (error) await new Promise((r) => setTimeout(r, 50));
      } while (error && performance.now() - at < 2000);
      return { left, closed, error: error && String(error), open: s.storage.opened.size, text: document.body.innerText.includes("SYNTHETIC"), store: window.DV.studyStore };
    }, which);
    expect(got).toEqual({ left: "", closed: { reason: "signed-out" }, error: null, open: 0, text: false, store: null });
    // And the page can open a viewer again.
    await page.evaluate(async () => {
      const s = window.__s;
      const study = s.synthetic.syntheticStudy(3);
      s.storage.study(study.studyUid).list(study.objects, { listing: "complete", summary: s.synthetic.summaryOf(study.studyUid, study.objects) });
      await s.open({ studyUid: study.studyUid });
    });
    await expect(label(page)).toHaveAttribute("title", "Series incomplete: 0 of 5 images");
  });
}

test("a study that may not be opened any more: nothing is shown of it, and a revocation before `opened` ends the session", async ({ page }) => {
  await storagePage(page);
  const got = await page.evaluate(async () => {
    const s = window.__s;
    let go;
    s.study.before = (call) => (call === "headers" ? new Promise((resolve) => (go = resolve)) : undefined);
    const { mount } = await import(window.__host.module);
    const session = await mount(document.getElementById("viewer"), { storage: s.storage, studyUid: s.made.studyUid });
    const closed = new Promise((resolve) => session.on("closed", resolve));
    const opened = session.opened.then(() => "opened", (e) => e.name);
    while (!go) await new Promise((r) => setTimeout(r, 10));
    s.study.revoke("access");
    const left = document.getElementById("viewer").innerHTML;
    go();
    const late = await closed.then(() => new Promise((resolve) => session.on("closed", resolve)));
    return { left, reason: (await closed).reason, late: late.reason, opened: await opened };
  });
  expect(got).toEqual({ left: "", reason: "access", late: "access", opened: "AbortError" });
});

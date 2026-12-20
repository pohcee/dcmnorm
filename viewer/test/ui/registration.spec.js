// A prior registered to the current study in the real page, by dcmnorm-wasm in the registration's own worker: the linked
// panes show the same anatomy, scrolling and decoding go on while it runs, a prior of other anatomy stays "Not aligned",
// and the worker is gone when it has nothing to do or the study is closed. Synthetic bodies (registration-fixtures.mjs).
const fs = require("node:fs");
const path = require("node:path");
const { test, expect } = require("./fixtures");
const { openFolder } = require("./write-helpers");
const { hostPage } = require("./host-page");

const ORG = "1.2.826.0.1.3680043.10.1512.78";
const GRID = { cols: 128, rows: 104, slices: 110, spacing: 3, step: 2.5, centre: [0, 10, 60] };
// The registration's workers that haven't been ended, by the name they are started with.
// A run has an hour instead of the product's 20 s: how fast the machine is says nothing about the answer.
const registrationWorkers = (page) => page.evaluate(() => window.registrationWorkers);
const countWorkers = () => {
  window.registrationWorkers = 0;
  window.Worker = class extends window.Worker {
    constructor(url, options = {}) {
      super(url, options);
      this.isCounted = options.name === "registration-worker";
      window.registrationWorkers += this.isCounted ? 1 : 0;
    }

    postMessage(message, ...rest) {
      const isRun = this.isCounted && message && message.op === "register";
      super.postMessage(isRun ? { timeLimitMs: 3600000, ...message } : message, ...rest);
    }

    terminate() {
      window.registrationWorkers -= this.isCounted ? 1 : 0;
      this.isCounted = false;
      super.terminate();
    }
  };
};

// The current study (2) and one prior (1) of one patient, in two panes side by side; -> the transform that aligns them.
async function openPair(page, testInfo, { prior = {}, table = [0, 0, 0], degrees = [0, 0, 4], moved = [9, -7, 22], idleMs = null, modality = "CT", sides = {}, more = {} } = {}) {
  const F = await import("../fixtures.mjs");
  const R = await import("../registration-fixtures.mjs");
  const wasm = await F.loadWasm();
  const truth = R.transform(degrees, moved);
  const dir = testInfo.outputPath("studies");
  const write = (n, volume) => {
    for (const f of R.bodyFiles(wasm, { volume, study: `${ORG}.${n}`, series: `${ORG}.${n}.1`, date: `2026110${n}`, seriesNumber: n, more: more[n] || (sides[n] ? [{ tag: 0x00200060, vr: "CS", value: sides[n] }] : []) })) {
      const out = path.join(dir, String(n), f.path.replaceAll("/", "_"));
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, f.bytes);
    }
  };
  write(2, R.bodyVolume(modality, GRID));
  write(1, R.placed(R.bodyVolume(modality, { ...GRID, ...prior }, truth), table));
  await page.addInitScript(countWorkers);
  await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
  if (idleMs !== null) {
    await page.evaluate((registrationIdleMs) => {
      window.DVStudySource.register("wasm", (opts) => window.DVWasmStudySource.createWasmSource({ ...opts, registrationIdleMs }));
    }, idleMs);
  }
  await openFolder(page, dir);
  await expect(page.locator("#local-start")).toBeHidden({ timeout: 30000 });
  const thumb = (n) => page.locator(`.thumb-item[data-study-uid="${ORG}.${n}"]`).first();
  await page.evaluate(() => { DV.viewportGrid.setLinkEnabled(false); DV.viewportGrid.setLayout("1x2"); DV.viewportGrid.setActiveIndex(0); });
  for (const [i, n] of [[0, 2], [1, 1]]) {
    await page.evaluate((index) => DV.viewportGrid.setActiveIndex(index), i);
    await expect(thumb(n)).toBeVisible({ timeout: 30000 });
    await thumb(n).click();
    const pane = page.locator(".viewport-pane").nth(i);
    const shown = () => page.evaluate((index) => DV.viewportGrid.controllers[index].studyEntry?.studyInstanceUID, i);
    await expect.poll(shown, { timeout: 30000 }).toBe(`${ORG}.${n}`);
    await expect(pane).toHaveAttribute("data-picture", /^(full|reduced)$/, { timeout: 30000 });
  }
  await page.evaluate(() => DV.viewportGrid.setActiveIndex(0));
  return { truth, R };
}

const line = (page) => page.locator(".viewport-pane").nth(1).locator(".hud-registration");
const link = (page, on = true) => page.evaluate((value) => DV.viewportGrid.setLinkEnabled(value), on);
const edge = (page) => page.evaluate(() => [...DV.viewportGrid.paneLink.registry.edges.values()].map(({ matrix, source, type, quality }) => ({ matrix, source, type, quality }))[0] || null);

test("a prior is aligned while the reader scrolls on; the rigid run is the reader's to accept", async ({ page }, testInfo) => {
  test.setTimeout(120000);
  const { truth, R } = await openPair(page, testInfo);
  expect(await registrationWorkers(page)).toBe(0);

  // The current pane is scrolled, and an image of each study decoded, as long as the line says that it runs.
  const during = await page.evaluate(async () => {
    const c = DV.viewportGrid.controllers[0];
    const registration = DV.viewportGrid.paneLink.registration;
    const look = new OffscreenCanvas(64, 64).getContext("2d", { willReadFrequently: true });
    const pictures = new Set();
    const out = { steps: 0, decoded: 0, pictures: 0, longestMs: 0 };
    const pending = () => [...registration.status.values()].some((s) => s.state === "pending");
    const sops = DV.viewportGrid.controllers.map((x) => x.getSelectedImageInstance().sopInstanceUID.replace(/\.\d+$/, ""));
    DV.viewportGrid.setLinkEnabled(true);
    out.line = document.querySelectorAll(".hud-registration")[1].textContent;
    while (pending()) {
      const at = performance.now();
      c.navigateSeriesImages(1);
      await c.renderCurrentSeriesImage();
      await new Promise((resolve) => requestAnimationFrame(resolve));
      const canvas = c.getGpuCanvasElement();
      look.drawImage(canvas, 0, 0, canvas.width, canvas.height, 0, 0, 64, 64);
      const decoded = await Promise.all(sops.map((sop) => DV.studySource._decodeForTest(`${sop}.${1 + (out.steps % 100)}`)));
      if (!pending()) break;
      pictures.add(look.getImageData(0, 0, 64, 64).data.join(""));
      out.steps += 1;
      out.decoded += decoded.length;
      out.longestMs = Math.max(out.longestMs, performance.now() - at);
    }
    return { ...out, pictures: pictures.size };
  });
  testInfo.annotations.push({ type: "while it ran", description: JSON.stringify(during) });
  expect(during.line).toBe("Registering…");
  expect(during.steps).toBeGreaterThan(5);
  expect(during.pictures).toBeGreaterThan(5);

  await expect(line(page)).toHaveText(/^Registered: auto/, { timeout: 60000 });
  await expect(line(page)).toHaveAttribute("title", /Checked on Body CT and Body CT: both cover the same \d+ mm/);
  const auto = await edge(page);
  expect(auto.type).toBe("rigid");
  expect(R.errorMm(auto.matrix, truth)).toBeLessThan(3);
  expect(await registrationWorkers(page)).toBe(1);

  await page.evaluate(() => DV.viewportGrid.paneLink.registration.perform("rigid", DV.viewportGrid.controllers[1]));
  await expect(line(page)).toHaveText(/^Rigid preview · good · Enter accept/, { timeout: 60000 });
  await page.keyboard.press("Enter");
  await expect(line(page)).toHaveText(/^Registered: rigid/);
  expect(R.errorMm((await edge(page)).matrix, truth)).toBeLessThan(3);
});

test("a prior of other anatomy, in the same place of the scanner, isn't aligned; the worker ends when idle", async ({ page }, testInfo) => {
  test.setTimeout(120000);
  await openPair(page, testInfo, { prior: { centre: [0, 10, -520], slices: 80 }, table: [4, 0, 586], idleMs: 300 });
  await link(page);
  await expect(line(page)).toHaveText(/^Not aligned/, { timeout: 60000 });
  const captured = await edge(page);
  expect(captured.source).toBe("captured");
  expect(captured.quality.unconfirmed).toBe(true);
  await expect.poll(() => registrationWorkers(page)).toBe(0);
  await page.evaluate(() => DV.viewportGrid.paneLink.registration.perform("rigid", DV.viewportGrid.controllers[1]));
  // The answer is a preview that Enter doesn't take, or that the two have nothing in common.
  await expect.poll(() => page.evaluate(() => !DV.viewportGrid.paneLink.registration._rigidRun), { timeout: 60000 }).toBe(true);
  await page.keyboard.press("Enter");
  expect(await page.evaluate(() => [...DV.viewportGrid.paneLink.registry.edges.values()].some((e) => e.source !== "captured" && !e.provisional))).toBe(false);
});

test("series that state different sides of the body aren't registered, by themselves or by the menu", async ({ page }, testInfo) => {
  test.setTimeout(120000);
  await openPair(page, testInfo, { sides: { 1: "L", 2: "R" } });
  await link(page);
  await expect(line(page)).toHaveText("Not aligned · other side · click to align");
  await page.evaluate(() => DV.viewportGrid.paneLink.registration.perform("rigid", DV.viewportGrid.controllers[1]));
  await expect(line(page)).toHaveText("Not aligned · other side · click to align");
  expect(await registrationWorkers(page)).toBe(0);
});

test("studies whose patient isn't confirmed: nothing runs until the reader starts it, and the line keeps saying so", async ({ page }, testInfo) => {
  test.setTimeout(120000);
  // Equal in both, so the two are shown, and no proof.
  const unknown = [{ tag: 0x00100030, vr: "DA", value: "19000101" }];
  const { truth, R } = await openPair(page, testInfo, { more: { 1: unknown, 2: unknown } });
  await link(page);
  await expect(line(page)).toHaveText("Not aligned · patient not confirmed · click to align");
  expect(await registrationWorkers(page)).toBe(0);
  await page.evaluate(() => DV.viewportGrid.paneLink.registration.perform("rigid", DV.viewportGrid.controllers[1]));
  await expect(line(page)).toHaveText(/^Rigid preview · good · Enter accept.* · patient not confirmed$/, { timeout: 60000 });
  await page.keyboard.press("Enter");
  await expect(line(page)).toHaveText(/^Registered: rigid.* · patient not confirmed$/);
  expect(R.errorMm((await edge(page)).matrix, truth)).toBeLessThan(3);
});

test("an MR whose files don't say which side: nothing is read, the line says it, and the reader's own run is called poor", async ({ page }, testInfo) => {
  test.setTimeout(120000);
  await openPair(page, testInfo, { modality: "MR" });
  await link(page);
  await expect(line(page)).toHaveText("Not aligned · the files don't say which side · click to align");
  await expect(line(page)).not.toHaveAttribute("title", /\.\./);
  expect(await registrationWorkers(page)).toBe(0);
  await page.evaluate(() => DV.viewportGrid.paneLink.registration.perform("rigid", DV.viewportGrid.controllers[1]));
  await expect(line(page)).toHaveText(/^Rigid preview · poor, not recommended · the files don't say which side · Esc reject/, { timeout: 60000 });
  await expect(line(page)).toHaveAttribute("title", /the files don't say which side/);
});

test("linking off, or the study closed, ends a run at once with its worker", async ({ page }, testInfo) => {
  test.setTimeout(120000);
  await openPair(page, testInfo);
  await link(page);
  await expect.poll(() => registrationWorkers(page)).toBe(1);
  await link(page, false);
  await expect.poll(() => registrationWorkers(page)).toBe(0);
  expect(await edge(page)).toBe(null);
  await link(page);
  await expect.poll(() => registrationWorkers(page)).toBe(1);
  await page.evaluate(() => DV.studySource.close());
  await expect.poll(() => registrationWorkers(page)).toBe(0);
});

// The current study (2) and a prior (1, moved by `truth`) in a host's storage (src/testing's fake storage, in the page's
// private file system), mounted, in two panes side by side, linking off. window.__s: {storage, current, prior, one, other (their
// FakeStudy, whose `demands` are every demand() the viewer made of it), session}. `here`: whether the prior's bytes are there from the start.
// -> {truth, R, K, objectsOf(n, seen)}: objectsOf makes study n's objects (another body: `seen` a transform) for the page.
async function openStoragePair(page, { here = false } = {}) {
  test.skip(!!process.env.DV_UITEST_SITE, "src/testing is not a part of a built site");
  const K = await import("../storage-kit.mjs");
  const R = await import("../registration-fixtures.mjs");
  const truth = R.transform([0, 0, 4], [9, -7, 22]);
  const grid = { ...GRID, cols: 96, rows: 78, slices: 80 };
  const objectsOf = (n, seen) => R.bodyFiles(K.wasm, { volume: R.bodyVolume("CT", grid, seen), study: `${ORG}.${n}`, series: `${ORG}.${n}.1`, date: `2026110${n}`, seriesNumber: n })
    .map((f) => K.objectOf(f.bytes))
    .map(({ bytes, ...object }) => ({ ...object, base64: Buffer.from(bytes).toString("base64") }));
  const studies = [objectsOf(2), objectsOf(1, truth)];
  await hostPage(page);
  await page.evaluate(async ({ root, studies, here }) => {
    const { createFakeStorage } = await import(`${root}/src/testing/fake-storage.js`);
    const { opfsDisk } = await import(`${root}/src/testing/disks.js`);
    const { summaryOf } = await import(`${root}/src/testing/synthetic.js`);
    const storage = createFakeStorage({ disk: opfsDisk() });
    const unpack = (list) => list.map(({ base64, ...object }) => ({ ...object, bytes: Uint8Array.from(atob(base64), (c) => c.charCodeAt(0)) }));
    const [current, prior] = studies.map(unpack);
    const [one, other] = [current, prior].map((list) => storage.study(list[0].study));
    one.list(current, { listing: "complete", summary: summaryOf(current[0].study, current) });
    other.list(prior, { listing: "complete", summary: summaryOf(prior[0].study, prior) });
    for (const { sop } of current) await one.arrive(sop);
    if (here) for (const { sop } of prior) await other.arrive(sop);
    storage.relate(current[0].study, [summaryOf(prior[0].study, prior)]);
    window.__s = { storage, current, prior, one, other, unpack };
    const { mount } = await import(`${root}/src/index.js`);
    window.__s.session = await mount(document.getElementById("viewer"), { storage, studyUid: current[0].study });
    await window.__s.session.opened;
  }, { root: process.env.DV_UITEST_BASE, studies, here });
  await page.evaluate(() => { DV.viewportGrid.setLinkEnabled(false); DV.viewportGrid.setLayout("1x2"); });
  for (const [i, n] of [[0, 2], [1, 1]]) {
    await page.evaluate((index) => DV.viewportGrid.setActiveIndex(index), i);
    const thumb = page.locator(`.thumb-item[data-study-uid="${ORG}.${n}"]`).first();
    await expect(thumb).toBeVisible({ timeout: 30000 });
    await thumb.click();
    await expect.poll(() => page.evaluate((index) => DV.viewportGrid.controllers[index].studyEntry?.studyInstanceUID, i), { timeout: 30000 }).toBe(`${ORG}.${n}`);
  }
  await page.evaluate(() => DV.viewportGrid.setActiveIndex(0));
  return { truth, R, K, objectsOf };
}

test("over a host's storage: the prior's images are asked for and read, and it is aligned", async ({ page }) => {
  test.setTimeout(120000);
  const { truth, R } = await openStoragePair(page);
  // The prior's bytes are not there yet: linking asks for them, and the registration waits.
  await link(page);
  await expect(line(page)).toHaveText("Registering…", { timeout: 30000 });
  await page.evaluate(async () => {
    for (const { sop } of window.__s.prior) await window.__s.other.arrive(sop);
  });
  await expect(line(page)).toHaveText(/^Registered: auto/, { timeout: 60000 });
  const auto = await edge(page);
  expect(auto.type).toBe("rigid");
  expect(R.errorMm(auto.matrix, truth)).toBeLessThan(3);
  await page.evaluate(() => window.__s.session.close());
});

test("over a host's storage: a registration that has finished goes when its prior's images are replaced, and is found again", async ({ page }) => {
  test.setTimeout(150000);
  const { truth, R, objectsOf } = await openStoragePair(page, { here: true });
  await link(page);
  await expect(line(page)).toHaveText(/^Registered: auto/, { timeout: 60000 });
  expect(R.errorMm((await edge(page)).matrix, truth)).toBeLessThan(3);
  // The same series, the same frame of reference, another body: 38 mm further.
  const moved = R.transform([0, 0, 4], [9, -7, 60]);
  const others = objectsOf(1, moved);
  await page.evaluate(async (list) => {
    const s = window.__s;
    for (const object of s.unpack(list)) {
      s.other.replace(object);
      await s.other.arrive(object.sop);
    }
  }, others);
  await expect.poll(async () => {
    const found = await edge(page);
    return found && found.source === "auto" ? Math.round(R.errorMm(found.matrix, moved)) : null;
  }, { timeout: 90000 }).toBeLessThan(3);
  await expect(line(page)).toHaveText(/^Registered: auto/);
  await page.evaluate(() => window.__s.session.close());
});

// Of the series of `which` study (1: the prior, 2: the current) the objects of another body, `moved`, put in their place.
async function replaced(page, objectsOf, which, moved) {
  await page.evaluate(async ({ list, which }) => {
    const s = window.__s;
    const study = which === 1 ? s.other : s.one;
    for (const object of s.unpack(list)) {
      study.replace(object);
      await study.arrive(object.sop);
    }
  }, { list: objectsOf(which, moved), which });
}

test("over a host's storage: a rigid preview made before the prior's images were replaced goes, and isn't accepted", async ({ page }) => {
  test.setTimeout(150000);
  const { R, objectsOf } = await openStoragePair(page, { here: true });
  await link(page);
  await expect(line(page)).toHaveText(/^Registered: auto/, { timeout: 60000 });
  await page.evaluate(() => DV.viewportGrid.paneLink.registration.perform("rigid", DV.viewportGrid.controllers[1]));
  await expect(line(page)).toHaveText(/^Rigid preview · good · Enter accept/, { timeout: 60000 });
  await replaced(page, objectsOf, 1, R.transform([0, 0, 4], [9, -7, 60]));
  await page.evaluate(() => DV.viewportGrid.paneLink.registration.perform("accept", DV.viewportGrid.controllers[1]));
  await expect(line(page)).not.toHaveText(/Rigid preview|Registered: rigid/, { timeout: 30000 });
  expect(await edge(page)).not.toEqual(expect.objectContaining({ source: "rigid" }));
  await page.evaluate(() => window.__s.session.close());
});

test("over a host's storage: an accepted registration whose prior's images were replaced stays, and its line says they changed", async ({ page }) => {
  test.setTimeout(150000);
  const { R, objectsOf } = await openStoragePair(page, { here: true });
  await link(page);
  await expect(line(page)).toHaveText(/^Registered: auto/, { timeout: 60000 });
  await page.evaluate(() => DV.viewportGrid.paneLink.registration.perform("rigid", DV.viewportGrid.controllers[1]));
  await expect(line(page)).toHaveText(/^Rigid preview · good · Enter accept/, { timeout: 60000 });
  await page.evaluate(() => DV.viewportGrid.paneLink.registration.perform("accept", DV.viewportGrid.controllers[1]));
  await expect(line(page)).toHaveText(/^Registered: rigid · .* · good$/);
  await replaced(page, objectsOf, 1, R.transform([0, 0, 4], [9, -7, 60]));
  await expect(line(page)).toHaveText(/^Registered: rigid · .* · images changed since$/, { timeout: 30000 });
  expect(await edge(page)).toEqual(expect.objectContaining({ source: "rigid" }));
  await page.evaluate(() => window.__s.session.close());
});

test("over a host's storage: a Patient ID corrected after the registration takes the automatic one back", async ({ page }) => {
  test.setTimeout(120000);
  await openStoragePair(page, { here: true });
  await link(page);
  await expect(line(page)).toHaveText(/^Registered: auto/, { timeout: 60000 });
  await page.evaluate(async (root) => {
    const { summaryOf } = await import(`${root}/src/testing/synthetic.js`);
    const s = window.__s;
    const corrected = s.prior.map((object) => ({ ...object, header: { ...object.header, "00100020": { vr: "LO", Value: ["SYN-OTHER"] } } }));
    s.other.describe(summaryOf(corrected[0].study, corrected));
    for (const { sop, header } of corrected) s.other.header(sop, header);
  }, process.env.DV_UITEST_BASE);
  await expect(line(page)).toHaveText(/patient not confirmed/, { timeout: 30000 });
  expect(await edge(page)).toEqual(expect.objectContaining({ source: "captured" }));
  await page.evaluate(() => window.__s.session.close());
});

test("over a host's storage: the registration line of a pane that was in 3D while its images were withdrawn and back is shown again in its plane", async ({ page }) => {
  test.setTimeout(120000);
  await openStoragePair(page, { here: true });
  await link(page);
  await expect(line(page)).toHaveText(/^Registered: auto/, { timeout: 60000 });
  await page.evaluate(() => DV.viewportGrid.controllers[1].setMprView("3d"));
  await expect.poll(() => page.evaluate(() => DV.viewportGrid.controllers[1].mprController?.currentView), { timeout: 30000 }).toBe("3d");
  // A pane in 3D has no registration line.
  await expect(line(page)).toBeHidden({ timeout: 30000 });
  await page.evaluate(async () => {
    const s = window.__s;
    const { sop } = s.prior[10];
    s.other.withdraw(sop);
    await new Promise((resolve) => setTimeout(resolve, 500));
    await s.other.arrive(sop);
  });
  await page.waitForTimeout(1000);
  await page.evaluate(() => DV.viewportGrid.controllers[1].setMprView("axial"));
  await expect(line(page)).toHaveText(/^Registered: auto/, { timeout: 30000 });
  await page.evaluate(() => window.__s.session.close());
});

test.describe("without a service worker", () => {
  // The built site's answers from its cache, so that the refusal below would never be met.
  test.use({ serviceWorkers: "block" });

  test("a worker whose script doesn't come: not aligned, and the next run has one that does", async ({ page, context, consoleErrors }, testInfo) => {
    test.setTimeout(120000);
    consoleErrors.allow(/registration-worker\.js|Failed to load resource|ERR_FAILED/);
    let refused = 0;
    await context.route("**/registration-worker.js", (route) => ((refused += 1) <= 2 ? route.abort() : route.continue()));
    await openPair(page, testInfo);
    await link(page);
    await expect(line(page)).toHaveText("Not aligned · click to align", { timeout: 60000 });
    await expect(line(page)).toHaveAttribute("title", /automatic registration unavailable/);
    expect(await registrationWorkers(page)).toBe(0);
    await page.evaluate(() => DV.viewportGrid.paneLink.registration.perform("auto", DV.viewportGrid.controllers[1]));
    await expect(line(page)).toHaveText(/^Registered: auto/, { timeout: 60000 });
    expect(refused).toBe(3);
  });
});

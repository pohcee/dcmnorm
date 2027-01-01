const { test, expect } = require("./fixtures");
const { storagePage } = require("./storage-page");

// A study whose images are here comes on the screen as one picture (DV.RevealGate, load-events.js): bars, layout, sidebar,
// thumbnails, the panes' first images and a prior's, and nothing changes after it. The viewer doesn't wait for images that
// are still to come.

const PARTS = { layout: 2, images: 2, thumbs: 6, pictures: 6, studies: 2, said: "" };

// Notes what can be seen, each time that it is something else. Under the cover that is nothing.
async function watch(page, { isHere }) {
  await page.evaluate(async (here) => {
    const s = window.__s;
    const old = s.synthetic.syntheticStudy(2, { date: "20200101" });
    s.prior = s.storage.study(old.studyUid);
    const summary = s.synthetic.summaryOf(old.studyUid, old.objects);
    s.prior.list(old.objects, { listing: "complete", summary });
    s.storage.relate(s.made.studyUid, [summary]);
    if (here) {
      await s.arrive(s.made.objects.map((o) => o.sop));
      for (const { sop } of old.objects) await s.prior.arrive(sop);
    }
    const root = document.getElementById("viewer");
    const seen = (el) => !!el && el.checkVisibility({ visibilityProperty: true, opacityProperty: true });
    const all = (selector) => [...root.querySelectorAll(selector)].filter(seen);
    s.frames = [];
    let last = "";
    const look = () => {
      const viewer = root.querySelector(".dv-viewer");
      const isShown = !!viewer && !viewer.hasAttribute("data-dv-loading") && !viewer.classList.contains("dv-covered");
      const now = !isShown ? null : {
        layout: all(".viewport-pane").length,
        images: all(".viewport-pane").filter((pane) => [...pane.querySelectorAll(".viewer-gpu-canvas, .viewer-image")].some((el) => seen(el) && (el.tagName !== "IMG" || (el.complete && el.naturalWidth > 0)))).length,
        thumbs: all(".thumb-item").length,
        pictures: all(".thumb-item img").filter((img) => img.complete && img.naturalWidth).length,
        studies: viewer.querySelectorAll("#studies-accordion > .panel").length,
        said: all("#arrival-status, .thumb-arrival, .study-panel-arrival").map((el) => el.textContent.trim()).join(""),
      };
      const key = JSON.stringify(now);
      if (key !== last) s.frames.push(now);
      last = key;
      requestAnimationFrame(look);
    };
    requestAnimationFrame(look);
  }, isHere);
}

// The limits of the cover are times: a slow machine that draws in software doesn't keep them. They are far off here.
const openWithoutHaste = (page) => page.evaluate(async () => {
  const s = window.__s;
  await s.open(); // for the viewer's scripts
  await s.session.close();
  Object.assign(DV.RevealGate, { HOLD_MS: 20000, COVER_MS: 20000, MAX_MS: 20000, LATE_MS: 20000 });
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  s.frames.length = 0;
  await s.open();
});

test("a study that is here comes as one picture, with its thumbnails and a prior, and nothing changes after it", async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 1200 });
  await storagePage(page);
  await watch(page, { isHere: true });
  await openWithoutHaste(page);
  await expect.poll(() => page.evaluate(() => window.__s.frames.filter(Boolean).length)).toBeGreaterThan(0);
  await page.waitForTimeout(1500); // longer than the chrome says nothing of a study that is still coming
  expect(await page.evaluate(() => window.__s.frames.filter(Boolean))).toEqual([PARTS]);
});

test("the next study of the same session comes as one picture too", async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 1200 });
  await storagePage(page);
  await watch(page, { isHere: true });
  await openWithoutHaste(page);
  await expect.poll(() => page.evaluate(() => window.__s.frames.filter(Boolean).length)).toBe(1);
  const shown = await page.evaluate(async () => {
    const s = window.__s;
    s.frames.length = 0;
    await s.session.openStudy(s.synthetic.uid(2));
    await new Promise((resolve) => setTimeout(resolve, 1500));
    return s.frames.filter(Boolean);
  });
  expect(shown).toHaveLength(1);
  expect(shown[0]).toMatchObject({ thumbs: 3, pictures: 3, said: "" });
  expect(shown[0].images).toBeGreaterThan(0);
});

test("the viewer is there without its images while none of them is here", async ({ page }) => {
  await storagePage(page);
  await watch(page, { isHere: false });
  await openWithoutHaste(page);
  await expect.poll(() => page.evaluate(() => window.__s.frames.some(Boolean))).toBe(true); // long before the cover has to go
  expect(await page.evaluate(() => window.__s.frames.find(Boolean))).toMatchObject({ layout: 2, images: 0, pictures: 0, said: "" });
});

test("the viewer is there after a second when the storage doesn't answer", async ({ page }) => {
  await storagePage(page);
  const ms = await page.evaluate(async () => {
    const s = window.__s;
    s.storage.open = () => new Promise(() => {});
    const covered = () => !!document.querySelector("#viewer .dv-covered");
    const began = performance.now();
    void s.open();
    while (!covered()) await new Promise(requestAnimationFrame);
    while (covered()) await new Promise(requestAnimationFrame);
    return performance.now() - began;
  });
  expect(ms).toBeGreaterThan(900);
  expect(ms).toBeLessThan(3000);
  await expect(page.locator("#viewer .viewer-shell")).toBeVisible();
});

test("an opening that is refused says so at once", async ({ page }) => {
  await storagePage(page);
  const isCovered = await page.evaluate(async () => {
    const s = window.__s;
    s.storage.open = () => Promise.reject(Object.assign(new Error("no access"), { code: "DV_ACCESS_DENIED" }));
    await s.open().catch(() => {});
    return !!document.querySelector("#viewer .dv-covered");
  });
  expect(isCovered).toBe(false);
});

test("a study whose first images come late says all the same that it is loading", async ({ page }) => {
  await storagePage(page);
  await page.evaluate(async () => {
    const s = window.__s;
    await s.open();
    await s.session.close();
    DV.RevealGate.LATE_MS = 300;
    await s.open();
  });
  await page.waitForTimeout(600);
  await page.evaluate(() => window.__s.arrive(window.__s.made.stack[0].sop));
  await expect.poll(() => page.evaluate(() => window.__s.level(0))).not.toBe(null);
  await expect(page.locator("#arrival-status")).toBeVisible();
});

test("the time of an opening that was left doesn't end the cover of the next one", async ({ page }) => {
  await storagePage(page);
  const ms = await page.evaluate(async () => {
    const s = window.__s;
    const covered = () => !!document.querySelector("#viewer .dv-covered");
    const wait = (time) => new Promise((resolve) => setTimeout(resolve, time));
    await s.open();
    await s.session.close();
    s.storage.open = () => new Promise(() => {});
    void s.open().catch(() => {});
    while (!s.session) await wait(5);
    await wait(500);
    const began = performance.now();
    void s.session.openStudy(s.synthetic.uid(2)).catch(() => {});
    await wait(50);
    while (covered()) await wait(5);
    return performance.now() - began;
  });
  expect(ms).toBeGreaterThan(900);
});

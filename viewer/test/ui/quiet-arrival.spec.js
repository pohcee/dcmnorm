const { test, expect } = require("./fixtures");
const { storagePage } = require("./storage-page");

// A series that is on the screen while the rest of it is still coming: its picture isn't drawn again for what came, and the pane
// goes to the first image once, from picture to picture.

const picture = (page) => page.evaluate(() => window.__s.level(0));
const label = (page) => page.evaluate(() => window.__s.pane(0).querySelector(".viewport-hud").textContent.replace(/\s+/g, " "));

// Opens the study with the fifth image of its stack here and nothing else known, and counts what the pane does from then on.
async function open(page) {
  await storagePage(page, { list: false });
  await page.evaluate(async () => {
    const s = window.__s;
    s.last = s.made.stack[4];
    s.study.list([s.last], { listing: "partial", summary: s.summary });
    await s.study.arrive(s.last.sop);
    await s.open();
  });
  await expect.poll(() => picture(page)).toBe(72);
  await page.evaluate(() => {
    const s = window.__s;
    const pane = DV.viewportGrid.controllers[0];
    s.drawn = [];
    s.blank = 0;
    const shown = pane._nothingShown;
    pane._nothingShown = function (nothing) {
      if (nothing) s.blank += 1;
      else s.drawn.push(this.getSelectedImageInstance().sopInstanceUID);
      return shown.call(this, nothing);
    };
  });
  // What opening it still draws isn't counted.
  await expect.poll(() => page.evaluate(async () => {
    const s = window.__s;
    Object.assign(s, { drawn: [], blank: 0 });
    await new Promise((resolve) => setTimeout(resolve, 600));
    return s.drawn.length + s.blank;
  })).toBe(0);
}

const counted = (page) => page.evaluate(() => ({ drawn: window.__s.drawn.length, blank: window.__s.blank }));

test("images that come beside the one that is shown don't draw it again, and the pane counts them", async ({ page }) => {
  await open(page);
  for (const n of [3, 2, 1]) {
    await page.evaluate(async (at) => {
      const s = window.__s;
      s.study.list([s.made.stack[at]], { listing: "partial" });
      await s.study.arrive(s.made.stack[at].sop);
    }, n);
    await expect.poll(() => label(page)).toContain(`${5 - n}/${5 - n}`);
  }
  expect(await counted(page)).toEqual({ drawn: 0, blank: 0 });
  expect(await picture(page)).toBe(72);
});

test("a corrected header of the image that is shown draws it again", async ({ page }) => {
  await open(page);
  await page.evaluate(() => {
    const s = window.__s;
    s.study.header(s.last.sop, { ...s.last.header, "00281050": { vr: "DS", Value: ["72"] } });
  });
  await expect.poll(async () => (await counted(page)).drawn).toBeGreaterThan(0);
});

test("the first image takes the place of the one that is shown once it is here, with nothing between", async ({ page }) => {
  await open(page);
  await page.evaluate(() => {
    const s = window.__s;
    s.study.list(s.made.objects.filter((o) => o !== s.last), { listing: "complete" });
  });
  await expect.poll(() => label(page)).toContain("5/5");
  expect(await picture(page)).toBe(72);
  await expect(page.locator(".viewer-not-here").first()).toBeHidden();
  expect(await counted(page)).toEqual({ drawn: 0, blank: 0 });
  // The host is asked for it first.
  const first = await page.evaluate(() => window.__s.made.stack[0].sop);
  await expect.poll(() => page.evaluate(() => DV.studyArrival.shown().panes[0].shown[0].image)).toBe(0);
  await page.evaluate((sop) => window.__s.study.arrive(sop), first);
  await expect.poll(() => picture(page)).toBe(40);
  await expect.poll(() => label(page)).toContain("1/5");
  expect(await page.evaluate(() => [...new Set(window.__s.drawn)])).toEqual([first]);
  expect((await counted(page)).blank).toBe(0);
  await expect(page.locator(".picture-held")).toHaveCount(0);
});

const { test, expect } = require("./fixtures");
const { storagePage } = require("./storage-page");
const { openList, openRow, rows } = require("./list-helpers");

// "Findings, documents (n)" above the thumbnails (src/viewer/object-list.js), and the width of the sidebar it is in (sidebar-width.js).

const LONG = "Follow-up of a small nodule in the right upper lobe, compared with the examination before";
const list = (page) => page.locator("#viewer .object-list").first();
const card = (page) => page.locator("#viewer .viewer-card-series");
const edge = (page) => page.locator("#viewer .sidebar-edge");
const wide = (page) => card(page).evaluate((el) => Math.round(el.getBoundingClientRect().width));

async function open(page, options) {
  await storagePage(page);
  await page.evaluate(async ({ name, options: given }) => {
    const s = window.__s;
    s.extra = [s.report(1, "FIRST WORDS"), s.pdf(1, "PDF WORDS"), s.keyObject(1, "KEY WORDS", [s.made.stack[2]]), s.presentation(1, 60, [s.made.stack[1]])];
    s.extra[0].header["0008103E"] = { vr: "LO", Value: [name] };
    s.study.list(s.extra, {});
    await s.arrive([...s.made.objects, ...s.extra].map((o) => o.sop));
    await s.open(given);
  }, { name: LONG, options });
  await expect(list(page).locator(".ol-count")).toHaveText("4");
}

test("one closed list holds what is no image, by type; the image series are not interrupted", async ({ page }) => {
  await open(page);
  await expect(list(page).locator(".ol-body")).toBeHidden();
  await expect(page.locator("#viewer .thumb-item")).toHaveCount(3);
  await expect(page.locator("#viewer .thumb-item .thumb-modality").filter({ hasText: /SR|KO|PR|DOC/ })).toHaveCount(0);
  const above = await list(page).boundingBox();
  expect(above.y).toBeLessThan((await page.locator("#viewer .thumb-item").first().boundingBox()).y);

  await openList(list(page));
  await expect(list(page).locator(".ol-heading-name")).toHaveText(["Documents", "Key image notes · KO", "Presentation states · PR"]);
  // One line each, whatever the name.
  const heights = await list(page).locator(".ol-open").evaluateAll((all) => all.map((el) => el.getBoundingClientRect().height));
  expect(Math.max(...heights) - Math.min(...heights)).toBeLessThan(1);
});

test("a long name is whole in a tip, by pointer and by keyboard", async ({ page }) => {
  await open(page);
  await openList(list(page));
  const name = rows(page, "Follow-up").locator(".ol-open");
  const tip = page.locator("#viewer .ol-tip");
  await name.hover();
  await expect(tip.locator(".ol-tip-name")).toHaveText(LONG);
  await page.mouse.move(700, 400);
  await expect(tip).toHaveCount(0);
  await list(page).locator(".ol-head").focus();
  await page.keyboard.press("Tab");
  while (!(await name.evaluate((el) => el === document.activeElement))) await page.keyboard.press("Tab");
  await expect(tip.locator(".ol-tip-name")).toHaveText(LONG);
  await page.keyboard.press("Escape");
  await expect(tip).toHaveCount(0);
});

test("a name shows it, an icon turns it on and off", async ({ page }) => {
  await open(page);
  await openRow(page, "Follow-up");
  await expect(page.locator("#viewer .viewer-sr").first()).toContainText("FIRST WORDS");
  await page.locator("#viewer .thumb-item").first().click();
  await expect(page.locator("#viewer .viewer-sr:visible")).toHaveCount(0);
  await rows(page, "Follow-up").locator(".ol-open").press("Enter");
  await expect(page.locator("#viewer .viewer-sr:visible").first()).toContainText("FIRST WORDS");
  await expect(rows(page, "Follow-up")).toHaveClass(/selected/);
  await page.locator("#viewer .thumb-item").first().click();
  const icon = rows(page, { kind: "presentation-state" }).locator(".ol-icon");
  await expect(icon).toHaveAttribute("aria-pressed", "false");
  await icon.click();
  await expect(icon).toHaveAttribute("aria-pressed", "true");
  await icon.click();
  await expect(icon).toHaveAttribute("aria-pressed", "false");
});

test("a host's badge of a series is on its row", async ({ page }) => {
  await storagePage(page);
  await page.evaluate(async () => {
    const s = window.__s;
    s.extra = [s.report(1, "FIRST WORDS")];
    s.study.list(s.extra, {});
    await s.arrive([...s.made.objects, ...s.extra].map((o) => o.sop));
    const activate = ({ session }) => session.badges.add({ target: "series", text: () => "Seen" });
    await s.open({ extensions: [{ id: "notes", activate }] });
  });
  await openList(list(page));
  await expect(rows(page, { kind: "document" }).locator(".ol-badges")).toHaveText("Seen");
});

test("the sidebar is as wide as it was dragged, also after a reload, and its own again by a double click", async ({ page }) => {
  await open(page);
  const own = await wide(page);
  const at = await edge(page).boundingBox();
  const [x, y] = [at.x + at.width / 2, at.y + at.height / 2];
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 60, y, { steps: 3 });
  await page.mouse.move(x + 120, y, { steps: 3 });
  await page.mouse.up();
  await expect.poll(() => wide(page)).toBeGreaterThan(own + 110);
  const dragged = await wide(page);
  expect(dragged).toBeLessThan(own + 130);
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("dv-viewer-screen")).sidebarWidth)).toBeGreaterThan(own + 100);

  await open(page);
  expect(await wide(page)).toBe(dragged);
  await edge(page).focus();
  await page.keyboard.press("ArrowRight");
  await expect.poll(() => wide(page)).toBe(dragged + 10);
  await page.keyboard.press("End"); // never more than half
  const shell = await page.locator("#viewer .viewer-shell").evaluate((el) => el.clientWidth);
  expect(await wide(page)).toBeLessThanOrEqual(shell / 2);
  await edge(page).dblclick();
  await expect.poll(() => wide(page)).toBe(own);
  expect(await page.evaluate(() => localStorage.getItem("dv-viewer-screen"))).toBe(null);
  await page.keyboard.press("ArrowRight");
  await expect(edge(page)).toHaveAttribute("aria-valuenow", String(own + 10));
  await page.keyboard.press("Enter");
  await expect.poll(() => wide(page)).toBe(own);
  await expect(edge(page)).toHaveAttribute("aria-valuenow", String(own));

  // A host may show it scaled: the edge is where the pointer is. And a narrower page makes it narrower.
  await page.evaluate(() => Object.assign(DV.root.parentElement.style, { transform: "scale(0.8)", transformOrigin: "0 0" })); // eslint-disable-line no-undef
  const scaled = await edge(page).boundingBox();
  await page.mouse.move(scaled.x + 2, scaled.y + 100);
  await page.mouse.down();
  await page.mouse.move(scaled.x + 82, scaled.y + 100, { steps: 4 });
  await page.mouse.up();
  await expect.poll(async () => (await edge(page).boundingBox()).x).toBeCloseTo(scaled.x + 80, 0);
  await page.keyboard.press("End");
  await page.setViewportSize({ width: 1000, height: 700 });
  await expect.poll(async () => Number(await edge(page).getAttribute("aria-valuenow"))).toBeLessThanOrEqual(501);
});

test("dragged to a pane, it is the row's own report that is shown", async ({ page }) => {
  await storagePage(page);
  await page.evaluate(async () => {
    const s = window.__s;
    s.extra = [s.report(1, "FIRST WORDS"), s.report(2, "SECOND WORDS")];
    s.study.list(s.extra, {});
    await s.arrive([...s.made.objects, ...s.extra].map((o) => o.sop));
    await s.open();
  });
  await openList(list(page));
  await expect(rows(page, { kind: "document" })).toHaveCount(2);
  const sops = await page.evaluate(() => window.__s.extra.map((o) => o.sop));
  for (const [i, words] of [[1, "SECOND WORDS"], [0, "FIRST WORDS"]]) {
    await page.locator(".ol-row", { has: page.locator(`.ol-open[data-ol-sop="${sops[i]}"]`) }).dragTo(page.locator("#viewer .viewport-area").first());
    await expect(page.locator("#viewer .viewer-sr:visible").first()).toContainText(words);
  }
  // A thumbnail too, by its title.
  await page.locator("#viewer .thumb-item .thumb-title").first().dragTo(page.locator("#viewer .viewport-area").first());
  await expect(page.locator("#viewer .viewer-sr:visible")).toHaveCount(0);
  await expect(page.locator("#viewer .hud-title").first()).toHaveText("SERIES 1");
});

test("a report that fails to arrive says why in its tip", async ({ page }) => {
  await storagePage(page);
  await page.evaluate(async () => {
    const s = window.__s;
    s.extra = [s.report(1, "FIRST WORDS")];
    s.study.list(s.extra, {});
    await s.arrive(s.made.objects.map((o) => o.sop));
    await s.open();
    await s.study.fail(s.extra[0].sop, { message: "The archive lost it" });
  });
  await openList(list(page));
  const name = rows(page, { kind: "document" }).locator(".ol-open");
  await expect(name).toHaveAccessibleName(/archive lost it/);
  await name.hover();
  await expect(page.locator("#viewer .ol-tip")).toContainText("The archive lost it");
});

test("without the series, the open study's list is there, also below a newer study", async ({ page }) => {
  await open(page, { config: { panels: { hide: ["series"] } } });
  await page.evaluate(() => {
    const { seriesPanel } = DV.viewportGrid; // eslint-disable-line no-undef
    const [own] = seriesPanel.studies;
    seriesPanel.addStudies([{ ...own, studyInstanceUID: "1.2.3.4" }, own]);
  });
  await expect(page.locator("#viewer .study-panel")).toHaveCount(2);
  await expect(page.locator("#viewer .study-panel:visible")).toHaveCount(1);
  await expect(page.locator("#viewer .study-panel.is-open-study .ol-count")).toBeVisible();
});

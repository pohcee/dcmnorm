const { test, expect } = require("./fixtures");
const { storagePage } = require("./storage-page");
const { openList, openRow, rows } = require("./list-helpers");

// The list of findings and documents below the thumbnails (src/viewer/object-list.js), and the width of the sidebar it is in (sidebar-width.js).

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
    // One that takes key images has the star.
    const sink = { kind: "host", capabilities: new Set(["kos"]), store: async (objects) => ({ stored: objects.map((o) => o.sopInstanceUid), failed: [] }) };
    await s.open(given && given.sink ? { ...given, sink } : given);
  }, { name: LONG, options });
  await expect(list(page).locator(".ol-count")).toHaveText("4");
}

test("one closed list holds what is no image, by type; the image series are not interrupted", async ({ page }) => {
  await open(page);
  await expect(list(page).locator(".ol-body")).toBeHidden();
  await expect(page.locator("#viewer .thumb-item")).toHaveCount(3);
  await expect(page.locator("#viewer .thumb-item .thumb-modality").filter({ hasText: /SR|KO|PR|DOC/ })).toHaveCount(0);
  const below = await list(page).boundingBox();
  expect(below.y).toBeGreaterThan((await page.locator("#viewer .thumb-item").last().boundingBox()).y);
  await expect(list(page).locator(".ol-title")).toHaveText("Documents, Key images, Presentation states");
  await expect(page.locator("#viewer .study-panel-modality")).toHaveText("CT"); // that of the images, not SR, KO or PR

  await openList(list(page));
  await expect(list(page).locator(".ol-heading-name")).toHaveText(["Documents", "Key images · KO", "Presentation states · PR"]);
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

test("key images are in one place, and the star says the same as the icon", async ({ page }) => {
  await open(page, { sink: true });
  const pane = page.locator("#viewer .viewport-pane").first();
  const [star, icon] = [pane.locator(".hud-key"), pane.locator('.hud-objects [data-object-kind="key-images"]')];
  const show = (i) => page.evaluate(async (i) => {
    const [c] = DV.viewportGrid.controllers; // eslint-disable-line no-undef
    c.selectedSeriesImageIndex = i;
    c.onSelectionChanged();
    await c.renderCurrentSeriesImage();
  }, i);
  await openList(list(page));
  const strip = page.locator("#key-images-strip");
  await expect(strip).toBeHidden(); // none of the reader's own: nothing is said of them beside the note
  // The third image is in the note, the first in none.
  await show(2);
  await expect(icon).toHaveCount(1);
  await expect(star).toHaveClass(/is-noted/);
  await expect(star).toHaveAttribute("aria-pressed", "false");
  await expect(star).toHaveAttribute("title", /KEY WORDS/);
  await show(0);
  await expect(icon).toHaveCount(0);
  await expect(star).not.toHaveClass(/is-noted/);
  await star.click();
  await expect(star).toHaveClass(/is-key/);
  await expect(icon).toHaveCount(1);
  await expect(strip.locator(".kis-title")).toHaveText(/Yours \(1\)/);
  await expect(list(page).locator(".ol-heading-name", { hasText: "Key images" })).toHaveCount(1);
  await expect(list(page).locator(".ol-count")).toHaveText("5");
  await star.click();
  await expect(icon).toHaveCount(0);
  await expect(star).not.toHaveClass(/is-key/);
  await expect(strip).toBeHidden();
  await expect(list(page).locator(".ol-count")).toHaveText("4");
  // Stored: the reader's own note is no row beside its images, and what is marked since counts, not what it says.
  await show(2);
  await page.evaluate(() => {
    const { sop } = window.__s.extra[2];
    const [c] = DV.viewportGrid.controllers; // eslint-disable-line no-undef
    const image = c.getSelectedImageInstance();
    DV.KeyImages.setItems([{ kind: "instance", study: window.__s.made.studyUid, series: image.seriesInstanceUID, sop: image.sopInstanceUID }]); // eslint-disable-line no-undef
    DV.KeyImages.setStored({ [`${image.sopInstanceUID}:0`]: sop }); // eslint-disable-line no-undef
  });
  await expect(star).toHaveClass(/is-key/);
  await expect(icon).toHaveCount(1);
  await expect(list(page).locator(".ol-count")).toHaveText("4");
  await expect(rows(page, { kind: "key-images" })).toHaveCount(0);
  await expect(strip.locator(".kis-tile.is-stored")).toHaveCount(1);
  await show(0);
  await star.click();
  await show(2);
  await star.click();
  await expect(star).not.toHaveClass(/is-key|is-noted/);
  await expect(icon).toHaveCount(0);
  await expect(strip.locator(".kis-tile")).toHaveCount(1);
  // None left: the reader's own note doesn't come back for it. For another reader it is a note as any other.
  await show(0);
  await star.click();
  await expect(strip).toBeHidden();
  await expect(rows(page, { kind: "key-images" })).toHaveCount(0);
  await expect(list(page).locator(".ol-count")).toHaveText("3");
  const reader = (to, previous) => page.evaluate(([to, previous]) => DV.KeyImages.setStored({}, { reader: to, previous }), [to, previous]); // eslint-disable-line no-undef
  await reader("b", "a");
  await expect(rows(page, { kind: "key-images" })).toHaveCount(1);
  await expect(list(page).locator(".ol-count")).toHaveText("4");
  await reader("a", "b"); // back again: their own
  await expect(rows(page, { kind: "key-images" })).toHaveCount(0);
});

test("the thumbnails are as large as a wide sidebar has room for, and are made anew for it", async ({ page }) => {
  await open(page);
  const media = page.locator("#viewer .series-thumb-media").first();
  const size = () => media.evaluate((el) => [el.offsetWidth, el.offsetHeight]);
  const [width, height] = await size();
  expect(Math.abs(height - 92)).toBeLessThanOrEqual(1);
  const natural = () => media.locator("img").evaluate((el) => el.naturalWidth);
  const was = await natural();
  await edge(page).focus();
  await page.keyboard.press("End");
  await expect.poll(async () => (await size())[0]).toBeGreaterThan(2 * width);
  const [wideWidth, wideHeight] = await size();
  expect(wideWidth / wideHeight).toBeCloseTo(width / height, 1);
  await expect.poll(natural).toBeGreaterThan(was);
});

test("a thumbnail is within its card at every width of the sidebar, and low where the list is above the images", async ({ page }) => {
  await open(page);
  const media = page.locator("#viewer .series-thumb-media").first();
  const measured = () => media.evaluate((el) => {
    const [own, card] = [el, el.closest(".thumb-item")].map((one) => one.getBoundingClientRect());
    return { left: Math.round(own.left - card.left), right: Math.round(card.right - own.right), height: Math.round(own.height), sidebar: Math.round(el.closest(".viewer-card-series").getBoundingClientRect().width) };
  });
  const own = await measured();
  expect(Math.abs(own.height - 92)).toBeLessThanOrEqual(1);
  expect(own.right).toBe(own.left);
  await edge(page).focus();
  for (const [key, width] of [["Home", 140], ["End", 600]]) {
    await page.keyboard.press(key);
    await expect.poll(async () => (await measured()).sidebar).toBe(width);
    const { left, right } = await measured();
    expect(right, key).toBe(left);
  }
  await page.setViewportSize({ width: 800, height: 900 });
  await expect.poll(async () => (await measured()).height).toBe(92);
});

test("a thumbnail stays when a larger one can't be had", async ({ page }) => {
  await open(page);
  const images = page.locator("#viewer .series-thumb-media img");
  await expect(images.first()).toBeVisible();
  await expect(page.locator(".dv-viewer.dv-covered")).toHaveCount(0); // each has its picture then
  const count = await images.count();
  await page.evaluate(() => {
    window.__asked = 0;
    DV.studyStore.loadThumbnail = async () => { window.__asked += 1; throw new Error("no"); }; // eslint-disable-line no-undef
  });
  await edge(page).focus();
  await page.keyboard.press("End");
  await expect.poll(() => page.evaluate(() => window.__asked)).toBeGreaterThan(0);
  await page.evaluate(() => new Promise((done) => setTimeout(done, 100)));
  await expect(images).toHaveCount(count);
});

test("on a tablet a sidebar that was hidden is there, without the button", async ({ page }) => {
  await open(page);
  const fold = page.locator("#viewer .sidebar-fold");
  await fold.click();
  await expect(card(page)).toBeHidden();
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true });
  await cdp.send("Emulation.setEmitTouchEventsForMouse", { enabled: true, configuration: "mobile" });
  await expect.poll(() => page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(true);
  await expect(card(page)).toBeVisible();
  await expect(fold).toBeHidden();
});

test("the sidebar can be hidden, also after a reload, and what asks for it shows it", async ({ page }) => {
  await open(page);
  const fold = page.locator("#viewer .sidebar-fold");
  const stage = () => page.locator("#viewer .viewer-card-viewport").evaluate((el) => el.offsetWidth);
  const was = await stage();
  await fold.click();
  await expect(card(page)).toBeHidden();
  await expect(fold).toHaveAttribute("aria-expanded", "false");
  expect(await stage()).toBeGreaterThan(was + 100);
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem("dv-viewer-screen")))).toEqual({ sidebarHidden: true });
  await open(page);
  await expect(card(page)).toBeHidden();
  await page.evaluate(() => DVFindingsPanel.showTab("findings")); // eslint-disable-line no-undef
  await expect(card(page)).toBeVisible();
  await expect(list(page).locator(".ol-body")).toBeInViewport();
  expect(await page.evaluate(() => localStorage.getItem("dv-viewer-screen"))).toBe(null);
  await fold.focus();
  await page.keyboard.press("Enter");
  await expect(card(page)).toBeHidden();
  await fold.click();
  await expect(card(page)).toBeVisible();
  await expect.poll(stage).toBe(was);
});

test("settings from a file hide the sidebar and show it, and one without it leaves it", async ({ page }) => {
  await open(page);
  const take = (settings) => page.evaluate((given) => window.__s.session.settings.import({ type: "dcmnorm-viewer-settings", version: 1, settings: given, protocols: [] }), settings);
  const hidden = () => page.evaluate(async () => (await window.__s.session.settings.export()).settings.screen);
  expect(await hidden()).toEqual({ sidebarHidden: false });
  expect((await take({ sidebarTab: "series", screen: { sidebarHidden: true } })).skipped).toEqual([]);
  await expect(card(page)).toBeHidden();
  expect(await hidden()).toEqual({ sidebarHidden: true });
  await take({ sidebarTab: "findings" });
  await expect(card(page)).toBeHidden();
  await open(page);
  await expect(card(page)).toBeHidden();
  await take({ screen: { sidebarHidden: false } });
  await expect(card(page)).toBeVisible();
  await expect(page.locator("#viewer .sidebar-fold")).toHaveAttribute("aria-expanded", "true");
  expect(await page.evaluate(() => localStorage.getItem("dv-viewer-screen"))).toBe(null);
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

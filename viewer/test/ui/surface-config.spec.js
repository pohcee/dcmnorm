const { test, expect } = require("./fixtures");
const { stationPage, openOn, surfacePage, shownIn, showsImage } = require("./station");

// The host's config (docs/viewer.md "Configuration") in the windows on other screens: what it hides or changes in the
// viewer's page holds there too, as given to mount(), by session.configure() while they are open, and in a window that
// opens later.

const CONFIG = {
  tools: { hide: ["zoom", "layout", "histogram", "metadata"], mouse: { right: "pan" } },
  shortcuts: { "tool-pan": "Y" },
  panels: { hide: ["documents"] },
  overlay: [{ corner: "bl", fields: ["patientId", "window"] }],
  dateFormat: "MM/DD/YYYY",
  theme: { card: "rgb(1, 35, 69)", font: "monospace" },
  allow: { measure: false },
};
// The viewer's own again.
const NONE = Object.fromEntries(Object.keys(CONFIG).map((key) => [key, null]));

const configure = (page, config) => page.evaluate((c) => window.__host.session.configure(c), config);
const mode = (page) => page.evaluate(() => globalThis.DV.viewportGrid.activeController.viewerToolMode);
const colour = (surface) =>
  surface.locator("#patient-info-bar").evaluate((el) => [getComputedStyle(el).backgroundColor, getComputedStyle(el).fontFamily]);
const layouts = (page) =>
  page.evaluate(() => window.__host.session.layout.get().screens.map((s) => [s.screenId, s.rows, s.cols]));

async function two(page, context, options) {
  await stationPage(page, { screens: ["2"] });
  await openOn(page, "A", options);
  const surface = await surfacePage(context, "2");
  await surface.setViewportSize({ width: 1900, height: 900 });
  await showsImage(surface);
  return surface;
}

async function paneMenu(surface) {
  await surface.keyboard.press("Escape");
  await surface.locator(".viewport-area").first().click({ button: "right", position: { x: 150, y: 200 } });
  const menu = surface.locator(".vp-ctx-menu").first();
  await expect(menu).toBeVisible();
  return menu;
}

// What CONFIG says, as a person finds it in a window.
async function followsConfig(page, surface) {
  for (const id of ["zoom-group", "measure-group"]) await expect(surface.locator(`#btn-tool-${id}`)).toBeHidden();
  for (const id of ["layout-select", "info-select", "documents"]) await expect(surface.locator(`#btn-${id}`)).toBeHidden();
  await expect(surface.locator("#btn-tool-pan")).toBeVisible();
  await expect(surface.locator("#btn-tool-pan")).toHaveAttribute("title", /\(Y\)/);
  await expect.poll(() => colour(surface)).toEqual(["rgb(1, 35, 69)", "monospace"]);

  const pane = surface.locator(".viewport-pane").first();
  await expect(pane.locator(".viewport-hud-bottom-left .hud-field")).toHaveText("SYN-A");
  await expect(pane.locator(".hud-title")).toBeHidden();
  await expect(surface.locator("#patient-info-meta")).toContainText("01/01/1970");

  const menu = await paneMenu(surface);
  await expect(menu).toContainText("Pan");
  for (const gone of ["Zoom", "Histogram", "Length"]) await expect(menu).not.toContainText(gone);
  await surface.keyboard.press("Escape");
  await surface.keyboard.press("w");
  for (const key of ["z", "p", "m"]) {
    await surface.keyboard.press(key);
    expect(await mode(page)).toBe("window");
  }
  await surface.keyboard.press("y");
  expect(await mode(page)).toBe("pan");
  await surface.keyboard.press("s");

  const panX = () => page.evaluate(() => globalThis.DV.viewportGrid.activeController.viewerImageState.panX);
  const before = await panX();
  const box = await pane.boundingBox();
  await surface.mouse.move(box.x + 200, box.y + 200);
  await surface.mouse.down({ button: "right" });
  await surface.mouse.move(box.x + 260, box.y + 200, { steps: 4 });
  await surface.mouse.up({ button: "right" });
  expect(await panX()).toBeGreaterThan(before);
  await expect(surface.locator(".vp-ctx-menu")).toHaveCount(0);
}

test("what mount() was given holds in the windows", async ({ page, context }) => {
  await followsConfig(page, await two(page, context, { config: CONFIG }));
});

test("session.configure: in the windows there are, and in one that opens later", async ({ page, context }) => {
  const surface = await two(page, context);
  await expect(surface.locator("#btn-documents")).toBeVisible();
  const own = await colour(surface);
  await paneMenu(surface);
  await configure(page, CONFIG);
  await expect(surface.locator(".vp-ctx-menu")).toHaveCount(0);
  await followsConfig(page, surface);

  await page.evaluate(() => window.__station.set(["2", "3"]));
  const three = await surfacePage(context, "3");
  await three.setViewportSize({ width: 1900, height: 900 });
  await showsImage(three);
  await followsConfig(page, three);
  await followsConfig(page, surface);

  await configure(page, NONE);
  for (const w of [surface, three]) {
    await expect(w.locator("#btn-tool-zoom-group")).toBeVisible();
    await expect(w.locator("#btn-layout-select")).toBeVisible();
    await expect(w.locator(".hud-field")).toHaveCount(0);
    await expect.poll(() => colour(w)).toEqual(own);
  }
});

test("a hidden tool makes room in a window's toolbar, and gives it back", async ({ page, context }) => {
  const surface = await two(page, context);
  await surface.setViewportSize({ width: 1000, height: 800 });
  const folded = () => surface.locator("#patient-info-bar [data-tb-over]").count();
  // The toolbar folds a step a frame after its window's size changed: what it ends with is counted.
  let before = -1;
  await expect
    .poll(async () => {
      const was = before;
      before = await folded();
      return before > 0 && before === was;
    }, { intervals: [250] })
    .toBe(true);
  const hide = ["window", "zoom", "pan", "scroll", "measure", "mpr", "link", "transform", "overlay", "navigate", "crosshair"];
  await configure(page, { tools: { hide }, allow: { exportImage: false, exportMovie: false } });
  await expect.poll(folded).toBe(0);
  await configure(page, { tools: null, allow: null });
  await expect.poll(folded).toBe(before);
});

// Contract section 7, rule 4: "whatever the host's settings".
test("patientBar takes fields from the toolbar, and every window still says who it is", async ({ page, context }) => {
  const surface = await two(page, context, {
    config: { patientBar: ["name"], theme: { text: "#eee", backgroundDeep: "#eee" } },
  });
  const line = surface.locator(".surface-patient");
  await expect(surface.locator("#patient-info-meta")).not.toContainText("SYN-A");
  await expect(line).toBeVisible();
  for (const detail of ["ALPHA", "SYN-A", "1970-01-01"]) await expect(line).toContainText(detail);
  // ... in a colour that can be told from what it is on.
  const [text, on] = await line.evaluate((el) => [getComputedStyle(el).color, getComputedStyle(el).backgroundColor]);
  expect(on).not.toBe("rgba(0, 0, 0, 0)");
  expect(on).not.toBe(text);
  await configure(page, { dateFormat: "MM/DD/YYYY" });
  await expect(line).toContainText("01/01/1970");
  await configure(page, { patientBar: null });
  await expect(line).toBeHidden();
  expect((await shownIn(surface)).text).toContain("SYN-A");
});

test("a layout that was set stays, and its new panes follow the config", async ({ page, context }) => {
  const surface = await two(page, context, { config: CONFIG });
  await page.evaluate(async () => {
    const { session } = window.__host;
    const [desk] = session.layout.get().screens;
    const pane = desk.panes.find((p) => p.series);
    await session.layout.set({ screens: [{ screenId: "2", rows: 2, cols: 2, panes: [pane, pane, pane, pane] }] });
  });
  const there = await layouts(page);
  expect(there[1]).toEqual(["2", 2, 2]);
  await expect(surface.locator(".viewport-hud-bottom-left .hud-field")).toHaveText(Array(4).fill("SYN-A"));
  await configure(page, { overlay: null, tools: { hide: ["layout", "protocol"] } });
  await expect(surface.locator(".hud-field")).toHaveCount(0);
  await expect(surface.locator(".hud-title").nth(3)).toBeVisible();
  await expect(surface.locator("#btn-protocol-select")).toBeHidden();
  expect(await layouts(page)).toEqual(there);
});

test("saveCurrentAs keeps the other screens, and the protocol hangs on them again", async ({ page, context }) => {
  await two(page, context, { config: { tools: { hide: ["protocol", "layout"] } } });
  const { saved, applied, before } = await page.evaluate(async () => {
    const { session } = window.__host;
    const [desk] = session.layout.get().screens;
    const pane = desk.panes.find((p) => p.series);
    await session.layout.set({ screens: [{ screenId: "2", rows: 1, cols: 2, panes: [pane, pane] }] });
    const size = () => session.layout.get().screens.map((s) => [s.screenId, s.rows, s.cols]);
    const was = size();
    const protocol = await session.hanging.saveCurrentAs({ name: "Both screens" });
    await session.layout.set({ screens: [{ screenId: "2", rows: 1, cols: 1, panes: [pane] }] });
    await session.layout.applyProtocol(protocol.id);
    return { saved: protocol, applied: size(), before: was };
  });
  expect(saved.panes.filter((p) => p.screen === 1)).toHaveLength(2);
  expect(applied).toEqual(before);
});

test("the documents window, opened from another screen, closes when documents are switched off", async ({ page, context }) => {
  const surface = await two(page, context);
  const [popup] = await Promise.all([context.waitForEvent("page"), surface.locator("#btn-documents").click()]);
  await expect(popup.locator("section").first()).toBeVisible();
  // Opened by the window that was clicked: a browser blocks it from any other.
  expect(await popup.evaluate(() => window.opener.name)).toBe("screen-2");
  await configure(page, { panels: { hide: ["documents"] } });
  await expect.poll(() => popup.isClosed()).toBe(true);
  await expect(surface.locator("#btn-documents")).toBeHidden();
  // Another pane's study doesn't bring the button back.
  await surface.locator(".viewport-pane").last().click({ position: { x: 60, y: 120 } });
  await expect(surface.locator("#btn-documents")).toBeHidden();
  await expect(page.locator("#viewer #btn-documents")).toBeHidden();
});

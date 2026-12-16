// A window on a screen of another scale than the page's own: its panes are drawn for that window, a pixel is where the
// readouts say it is, and a pane that is emptied with a reason says no zoom.
const { test, expect } = require("./fixtures");
const { stationPage, surfacePage } = require("./station");

const COLUMNS = 16;
const ROWS = 12;
// Bright from column 5 and row 4 on, in the images of 3 mm pixels, 10 of them 3 mm apart.
const bright = (c, r) => (c >= 5 && r >= 4 ? 1000 : 0);

async function openGrid(page) {
  const F = await import("../fixtures.mjs");
  const files = F.gridStack(await F.loadWasm(), { value: bright });
  await stationPage(page, { screens: ["2"] });
  await page.evaluate(
    async (given) => {
      const { FileListProvider } = await import(window.__host.module.replace("index.js", "core/providers/index.js"));
      const bytes = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const provider = new FileListProvider(given.map((f) => new File([bytes(f.base64)], f.name)));
      await window.__host.open({ provider, station: window.__station.host });
    },
    files.map((f) => ({ name: f.name, base64: Buffer.from(f.bytes).toString("base64") })),
  );
  return { study: F.STUDY_GRID, series: `${F.STUDY_GRID}.1` };
}

const setScale = async (surface, deviceScaleFactor) => {
  const size = await surface.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
  const client = await surface.context().newCDPSession(surface);
  await client.send("Emulation.setDeviceMetricsOverride", { ...size, deviceScaleFactor, mobile: false });
  await expect.poll(() => surface.evaluate(() => window.devicePixelRatio)).toBe(deviceScaleFactor);
};

// In the page: what the pane of the other screen shows, in px of its area from the area's corner.
const seen = (page) =>
  page.evaluate(async () => {
    const { viewportGrid: grid, pxpProbeAtScreenPoint } = globalThis.DV;
    const c = grid.controllers.find((one) => one.surfaceId !== "main");
    c.updateWindowLevel(500, 20);
    await c.renderCurrentSeriesImage();
    await new Promise((resolve) => setTimeout(resolve, 300));
    const area = c.$root.find(".viewport-area")[0].getBoundingClientRect();
    const canvas = c.getGpuCanvasElement();
    const copy = new OffscreenCanvas(canvas.width, canvas.height).getContext("2d");
    if (c.mprController.active) c.mprController._drawGpuPlane();
    copy.drawImage(canvas, 0, 0);
    const { data } = copy.getImageData(0, 0, canvas.width, canvas.height);
    const scale = canvas.width / area.width;
    const lit = (x, y) => data[4 * (Math.floor(y * scale) * canvas.width + Math.floor(x * scale))] >= 128;
    const middle = [area.width / 2, area.height / 2];
    let left = 0;
    while (left < area.width && !lit(left, middle[1] + 20)) left += 0.5;
    const value = (x) => parseInt(pxpProbeAtScreenPoint(c, area.left + x, area.top + middle[1] + 20, "CT"), 10);
    return {
      scale,
      width: area.width,
      height: area.height,
      left,
      values: [value(left - 2), value(left + 2)],
      zoom: parseInt(c.$root.find(".hud-zoom").text(), 10) / 100,
    };
  });

for (const scale of [1.5, 2]) {
  test(`a window with ${scale} device pixels per px beside a page with one`, async ({ page, context }) => {
    const { study, series } = await openGrid(page);
    const surface = await surfacePage(context, "2");
    await setScale(surface, scale);
    expect(await page.evaluate(() => window.devicePixelRatio)).toBe(1);
    await expect.poll(() => page.evaluate(() => window.__host.session.windows.list()[0].state)).toBe("open");
    const showView = (view) =>
      page.evaluate(
        async (pane) => {
          const screens = [{ screenId: "2", rows: 1, cols: 1, panes: [pane] }];
          const { session } = window.__host;
          await session.layout.set({ screens });
          const state = () => session.layout.get().screens[1].panes[0];
          while (state().state !== "ready" || state().view !== pane.view) await new Promise((r) => setTimeout(r, 50));
          const c = globalThis.DV.viewportGrid.controllers.find((one) => one.surfaceId !== "main");
          while (!c.mprController.gpuRenderer || !c.mprController.isResidentVolumeFor(c.selectedSeries)) {
            await new Promise((r) => setTimeout(r, 50));
          }
        },
        { study, series, view },
      );

    for (const view of ["stack", "axial"]) {
      await showView(view);
      const got = await seen(page);
      const fit = Math.min(got.width / COLUMNS, got.height / ROWS);
      expect(Math.abs(got.scale - scale), `${view}: drawn for its own window`).toBeLessThan(0.01);
      expect(Math.abs(got.left - (got.width / 2 - (COLUMNS / 2 - 5) * fit)), `${view}: column 5`).toBeLessThan(1.1);
      expect(got.values, `${view}: the value under the pointer`).toEqual([0, 1000]);
      expect(Math.abs(got.zoom - fit), `${view}: the zoom shown, ${got.zoom} for ${fit}`).toBeLessThan(0.01);
    }

    // A pane that is emptied with a reason: the reason, and nothing of the image it had.
    const pane = surface.locator(".viewport-pane");
    await page.evaluate(() =>
      globalThis.DV.viewportGrid.controllers.find((c) => c.surfaceId !== "main").showInstead("Not shown: a reason"),
    );
    await expect(pane.locator(".viewer-placeholder")).toBeVisible();
    await expect(pane.locator(".viewer-placeholder")).toHaveText("Not shown: a reason");
    await expect(pane.locator(".hud-zoom")).toHaveText("");
    await expect(pane.locator(".hud-title")).toHaveText("");
    await showView("stack");
    await expect(pane.locator(".viewer-placeholder")).toBeHidden();
    await expect(pane.locator(".hud-zoom")).toHaveText(/^\d+%$/);
  });
}

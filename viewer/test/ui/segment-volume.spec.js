// Segmentations in MPR, fused panes and 3D (src/viewer/gpu-segments.js, segmentation-volume.js): a ball in a stack that is tilted and
// whose slices are unevenly far apart (test/segmentation-fixtures.mjs). It is 1000 in the images and -200 around it, so where the segment has
// to be is read from the picture alone, in every plane.
const { test, expect } = require("./fixtures");
const { PET, addBall, agrees, c, coverage, openBall, pane, pixels, settle, view } = require("./segment-helpers");

test.beforeEach(() => test.slow());

const RED = [255, 0, 0];
const window2 = (page) => c(page, (c) => c.mprController.setWindowLevel(400, 1200));
const style = (page, change) => page.evaluate((s) => DV.segmentations.setStyle(s), change);
const visible = (page, on) => page.evaluate((v) => DV.segmentations.all().forEach((r) => DV.segmentations.setVisible({ segmentation: r.id }, v)), on);

// The icon of the segmentations over the pane, and the switch in its list.
const icon = (page) => pane(page).locator('.hud-objects [data-object-kind="segmentation"]');
async function turnFromPane(page, on) {
  await pane(page).locator(".hud-objects").click();
  await page.locator('.vp-ctx-item[role="menuitemcheckbox"]').first().click();
  await page.keyboard.press("Escape");
  await expect(icon(page)).toHaveClass(on ? /is-on/ : /^(?!.*is-on)/);
}

const compare = (page) => coverage(page, RED, async (on) => {
  await visible(page, on);
  if (on) await style(page, { mode: "fill", opacity: 1 });
});

test("MPR: the segment is where the images have the ball, in every plane", async ({ page }, testInfo) => {
  const S = await openBall(page, testInfo);
  await addBall(page, S);
  for (const name of ["axial", "coronal", "sagittal"]) {
    await view(page, name);
    await window2(page);
    await c(page, (c, p) => c.mprController.setDepthFromPatientPoint(p), S.BALL.centre);
    agrees(await compare(page));
  }
  // Turned, off the middle, and zoomed.
  await c(page, (c, p) => {
    c.mprController.rotate(33, 21);
    c.mprController.setDepthFromPatientPoint([p[0] + 5, p[1] + 7, p[2] - 4]);
  }, S.BALL.centre);
  agrees(await compare(page));
  // A slab has the segment wherever any of it is: as the brightest of the images.
  await c(page, (c) => c.setMprSlabThickness(20));
  agrees(await compare(page));
});

test("MPR: outline, hidden segments, an edit and undo are drawn at once", async ({ page }, testInfo) => {
  const S = await openBall(page, testInfo);
  await addBall(page, S, { parts: true });
  await view(page, "coronal");
  await window2(page);
  await c(page, (c, p) => c.mprController.setDepthFromPatientPoint(p), S.BALL.centre);
  const count = async () => {
    await pixels(page, "now");
    return page.evaluate(() => {
      const { data } = window.__p.now;
      const n = { red: 0, blue: 0 };
      for (let i = 0; i < data.length; i += 4) {
        if (data[i] > 250 && data[i + 1] < 5 && data[i + 2] < 5) n.red += 1;
        if (data[i + 2] > 250 && data[i + 1] < 5 && data[i] < 5) n.blue += 1;
      }
      return n;
    });
  };
  await style(page, { mode: "fill", opacity: 1 });
  const filled = await count();
  expect(Math.abs(filled.red / filled.blue - 1)).toBeLessThan(0.15);
  await style(page, { mode: "outline", width: 2 });
  const lined = await count();
  expect(lined.red).toBeGreaterThan(100);
  expect(lined.red).toBeLessThan(filled.red / 5);
  await style(page, { mode: "fill", opacity: 1 });
  await page.evaluate(() => {
    const [record] = DV.segmentations.all();
    DV.segmentations.setVisible({ segmentation: record.id, segment: record.model.segments.find((s) => s.name === "Half").uid }, false);
  });
  expect((await count()).blue).toBe(0);
  // Another mask of the segment, then back.
  await page.evaluate(async () => {
    const api = DV.viewerExtensions.segmentations;
    const one = api.list()[0];
    const ref = { segmentation: one.id, segment: one.segments.find((s) => s.name === "Ball").uid };
    const { size, planes } = await api.mask(ref);
    await api.update(ref, { mask: { size, planes: planes.map((p) => ({ ...p, data: new Uint8Array(p.data.length) })) }, mode: "replace" });
  });
  expect((await count()).red).toBe(0);
  await page.evaluate(() => DV.segmentationEditor.undo());
  expect((await count()).red).toBe(filled.red);
});

test("fused: a segment on the PET is over the CT of the same examination too", async ({ page }, testInfo) => {
  const S = await openBall(page, testInfo, { pet: {} });
  await addBall(page, S, { series: PET, every: 2, isEven: true });
  await view(page, "coronal");
  expect(await c(page, (c) => c.selectedSeries.modality)).toBe("CT");
  await window2(page);
  await c(page, (c, p) => c.mprController.setDepthFromPatientPoint(p), S.BALL.centre);
  agrees(await compare(page), 0.06); // every other slice: 4 mm and more apart
  // And over both, drawn by the other program: the CT is grey, so what is coloured is the segment's or the PET's.
  await c(page, (c) => DV.PaneFusion.for(c).fuseForReader(c.studyEntry, c.studyEntry.seriesList.find((s) => s.modality === "PT")));
  await page.waitForFunction(() => {
    const { overlay } = DV.viewportGrid.activeController._fusion;
    return overlay && overlay.state === "ready";
  }, null, { timeout: 60000 });
  await pixels(page, "fused");
  const same = await page.evaluate(() => {
    const { over, fused } = window.__p;
    const isRed = (d, i) => d[i] > 250 && d[i + 1] < 5 && d[i + 2] < 5;
    let [n, missing] = [0, 0];
    for (let i = 0; i < over.data.length; i += 4) {
      if (!isRed(over.data, i)) continue;
      n += 1;
      if (!isRed(fused.data, i)) missing += 1;
    }
    return { n, missing, last: DV.viewportGrid.activeController.mprController.gpuRenderer._lastDraw.params.fusion !== null };
  });
  expect(same.n).toBeGreaterThan(3000);
  expect(same).toMatchObject({ missing: 0, last: true });
});

test("registered: the segment of the other examination follows its registration, once that is confirmed", async ({ page }, testInfo) => {
  const shift = [9, -6, 12];
  const S = await openBall(page, testInfo, { pet: { frame: "1.2.826.0.1.3680043.10.1561.90.8", shift } });
  await addBall(page, S, { series: PET, every: 2, isEven: true });
  await view(page, "coronal");
  await window2(page);
  await c(page, (c, p) => c.mprController.setDepthFromPatientPoint(p), S.BALL.centre);
  expect(await c(page, (c) => DV.segmentsForVolume(c, null))).toBeNull(); // nobody knows where it is on the CT
  const register = (quality) => c(page, (c, [shift, quality]) => {
    const { registry } = c.paneLink.registration;
    registry.setEdge({ moving: "1.2.826.0.1.3680043.10.1561.90.8", fixed: "1.2.826.0.1.3680043.10.1561.90.3", matrix: DV.frTranslation(shift.map((v) => -v)), source: "captured", quality }, { force: true });
  }, [shift, quality]);
  await register({ unconfirmed: true });
  await c(page, (c) => DV.PaneFusion.for(c).fuseForReader(c.studyEntry, c.studyEntry.seriesList.find((s) => s.modality === "PT")));
  await page.waitForFunction(() => {
    const { overlay } = DV.viewportGrid.activeController._fusion;
    return overlay && overlay.state === "ready";
  }, null, { timeout: 60000 });
  const params = () => c(page, (c) => (c.mprController.gpuRenderer._lastDraw.params.segments || { items: [] }).items.length);
  await settle(page);
  expect(await params()).toBe(0);
  await expect(pane(page).locator(".hud-objects")).toBeHidden();
  await register(null);
  await settle(page);
  expect(await params()).toBe(1);
  await turnFromPane(page, false);
  expect(await params()).toBe(0);
  await turnFromPane(page, true);
  // Without the overlay its segment is not drawn, and has no icon. The same in 3D.
  await c(page, (c) => { c._fusion.overlay.hidden = true; c._fusion.redraw(); });
  await expect(pane(page).locator(".hud-objects")).toBeHidden();
  await c(page, (c) => { c._fusion.overlay.hidden = false; c._fusion.redraw(); });
  await expect(icon(page)).toBeVisible();
  await c(page, (c) => { c._fusion.overlay.opacity = 0; c._fusion.redraw(); });
  agrees(await compare(page), 0.06);
});

test("3D: the segment is as large as the ball, over the tissue, without it, and cut by the crop box", async ({ page }, testInfo) => {
  const S = await openBall(page, testInfo);
  await addBall(page, S);
  await view(page, "3d");
  // Reddish pixels, in mm².
  const area = async () => {
    await pixels(page, "solid");
    return page.evaluate(() => {
      const { data } = window.__p.solid;
      const m = DV.viewportGrid.activeController.mprController;
      const mm = m.spacingMm / m.gpuRenderer.canvas.width * m.controller.getViewportSize().width;
      let [n, other] = [0, 0];
      for (let i = 0; i < data.length; i += 4) {
        if (data[i] > 60 && data[i] > 1.8 * data[i + 1]) n += 1;
        else if (data[i] > 20) other += 1;
      }
      return { mm2: n * mm * mm, other };
    });
  };
  const disc = Math.PI * S.BALL.radius ** 2;
  for (const side of ["anterior", "left", "superior"]) {
    await c(page, (c, s) => c.setVolumeCameraSide(s), side);
    await c(page, (c) => c.mprController.settleVolume());
    const { mm2 } = await area();
    expect(Math.abs(mm2 / disc - 1), `${side}: ${mm2} of ${disc}`).toBeLessThan(0.05);
  }
  await page.evaluate(() => DV.viewportGrid.activeController.openMprPanel());
  await page.locator("#vr-segments-select").selectOption("only");
  await c(page, (c) => c.mprController.settleVolume());
  const only = await area();
  expect(only.other).toBeLessThan(40);
  expect(Math.abs(only.mm2 / disc - 1)).toBeLessThan(0.05);
  // Cropped, from the side the cut can be seen on: as large as what is left of the ball in the images.
  await c(page, (c) => { c.setVolumeCrop("is", "high", 0.5); c.setVolumeCameraSide("superior"); c.mprController.rotate(0, 40); c.mprController.settleVolume(); });
  const cut = await area();
  await page.locator("#vr-segments-select").selectOption("off");
  await c(page, (c) => { c.setVolumePreset("mip"); c.mprController.setWindowLevel(400, 1200); c.mprController.settleVolume(); });
  await pixels(page, "mip");
  const inImages = await page.evaluate(() => {
    const m = DV.viewportGrid.activeController.mprController;
    const mm = m.spacingMm / m.gpuRenderer.canvas.width * m.controller.getViewportSize().width;
    const { data } = window.__p.mip;
    let n = 0;
    for (let i = 0; i < data.length; i += 4) if (data[i] >= 128) n += 1;
    return n * mm * mm;
  });
  expect(inImages / disc).toBeLessThan(0.98);
  expect(Math.abs(cut.mm2 / inImages - 1), `${cut.mm2} of ${inImages}`).toBeLessThan(0.05);
  expect((await area()).mm2).toBe(0);
});

test("the icon of the segmentation stays over the pane in MPR and 3D, and turns it off and on there", async ({ page }, testInfo) => {
  const S = await openBall(page, testInfo);
  await addBall(page, S);
  await expect(icon(page)).toHaveClass(/is-on/);
  for (const name of ["3d", "coronal"]) {
    await view(page, name);
    const drawn = () => c(page, (c) => (c.mprController.gpuRenderer._lastDraw.params.segments || { items: [] }).items.length);
    await expect(icon(page)).toHaveClass(/is-on/);
    await turnFromPane(page, false);
    await expect.poll(drawn).toBe(0);
    await turnFromPane(page, true);
    await expect.poll(drawn).toBe(1);
  }
  // Off before 3D: it can be turned on there.
  await visible(page, false);
  await view(page, "axial");
  await view(page, "3d");
  await turnFromPane(page, true);
});

test("go to: the MPR plane moves to the segment", async ({ page }, testInfo) => {
  const S = await openBall(page, testInfo);
  const { id } = await addBall(page, S);
  await view(page, "coronal");
  const depth = () => c(page, (c) => c.mprController.origin[1]);
  await c(page, (c, p) => c.mprController.setDepthFromPatientPoint(p), [0, 20, 30]);
  expect(await depth()).toBeCloseTo(20, 0);
  await page.evaluate((segmentation) => DV.segmentations.goTo({ segmentation }), id);
  expect(Math.abs((await depth()) - S.BALL.centre[1])).toBeLessThan(2);
  expect(await c(page, (c) => c.mprController.active)).toBe(true);
});

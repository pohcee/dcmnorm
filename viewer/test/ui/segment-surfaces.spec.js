// Surface segmentations in the viewer (src/viewer/segmentation-surfaces.js, gpu-surfaces.js): over an image, in MPR and in 3D they are where the ball is that they are of; one is
// made of a mask, saved, and read again.
const fs = require("node:fs");
const { test, expect } = require("./fixtures");
const { openFiles } = require("./write-helpers");
const { addBall, c, openBall, pane, read, saveAs, settle, view } = require("./segment-helpers");

test.beforeEach(({ page }) => {
  test.slow();
  return page.addInitScript(() => localStorage.setItem("dv-identity-name", "Ana"));
});

const window2 = (page) => c(page, (c) => c.mprController.setWindowLevel(400, 1200));
const style = (page, change) => page.evaluate((s) => DV.segmentations.setStyle(s), change);
const show = (page, names) => page.evaluate((names) => {
  for (const r of DV.segmentations.all()) for (const s of (r.model || { segments: [] }).segments) DV.segmentations.setVisible({ segmentation: r.id, segment: s.uid }, names.includes(s.name));
}, names);
async function openSurfaces(page, testInfo, more = {}) {
  const S = await openBall(page, testInfo, { surfaces: true, ...more });
  await expect.poll(() => page.evaluate(() => DV.segmentations.all().map((r) => r.state).join())).toBe("ready");
  return S;
}
// The canvas's coloured pixels, and how far the red ones are from the ball's middle at most and at least, in mm.
async function inVolume(page, centre) {
  await settle(page);
  return page.evaluate((centre) => {
    const m = DV.viewportGrid.activeController.mprController;
    const from = m.gpuRenderer.canvas;
    const canvas = Object.assign(document.createElement("canvas"), { width: from.width, height: from.height });
    const ctx = canvas.getContext("2d");
    ctx.drawImage(from, 0, 0);
    const { data } = ctx.getImageData(0, 0, from.width, from.height);
    const { params } = m.gpuRenderer._lastDraw;
    const [mm, mmY] = DV.gpuPlaneSpacing(from, params);
    const [r, d] = [DV.normalize3(params.rowDir), DV.normalize3(params.colDir)];
    const along = (v) => v[0] * (centre[0] - params.origin[0]) + v[1] * (centre[1] - params.origin[1]) + v[2] * (centre[2] - params.origin[2]);
    const [cx, cy] = [from.width / 2 + along(r) / mm, from.height / 2 + along(d) / mmY];
    const out = { red: 0, blue: 0, green: 0, mm2: 0, near: Infinity, far: 0, grey: 0 };
    for (let i = 0; i < data.length; i += 4) {
      const [a, b, e] = [data[i], data[i + 1], data[i + 2]];
      if (a > 60 && a > 1.8 * b && a > 1.8 * e) {
        out.red += 1;
        const x = ((i / 4) % from.width) + 0.5 - cx;
        const y = Math.floor(i / 4 / from.width) + 0.5 - cy;
        const away = Math.hypot(x * mm, y * mmY);
        if (a > 200) { out.near = Math.min(out.near, away); out.far = Math.max(out.far, away); }
      } else if (e > 60 && e > 1.8 * a) out.blue += 1;
      else if (b > 60 && b > 1.8 * a) out.green += 1;
      else if (a > 20) out.grey += 1;
    }
    out.mm2 = out.red * mm * mmY;
    out.pixel = Math.max(mm, mmY);
    return out;
  }, centre);
}

test("over an image: the line in which its plane cuts each surface", async ({ page }, testInfo) => {
  const S = await openSurfaces(page, testInfo);
  await show(page, ["Ball"]);
  await style(page, { width: 1 });
  await page.evaluate(() => { const [r] = DV.segmentations.all(); return DV.segmentations.goTo({ segmentation: r.id, segment: r.model.segments[0].uid }); });
  await expect(pane(page)).toHaveAttribute("data-picture", /./);
  await settle(page);
  const at = await c(page, (c) => {
    const sop = c.getSelectedImageInstance().sopInstanceUID;
    const canvas = c.$root.find(".viewer-seg-canvas")[0];
    const { data, width } = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height);
    const [part] = c.segmentationLayer ? c.segmentationLayer._parts() : [{}];
    const f = canvas.width / c.$root.find(".viewport-area")[0].clientWidth;
    const back = DVSegmentationModel.invert(part.toScreen);
    const points = [];
    for (let i = 0; i < data.length; i += 4) if (data[i + 3] > 200) points.push(DVSegmentationModel.apply(back, [(((i / 4) % width) + 0.5) / f, (Math.floor(i / 4 / width) + 0.5) / f]));
    return { k: Number(sop.split(".").pop()) - 1, points };
  });
  expect(at.points.length).toBeGreaterThan(300);
  // The slice that the middle of the ball is nearest to.
  expect(at.k).toBe(13);
  for (const [x, y] of at.points) expect(Math.abs(Math.hypot(...S.ballPoint(at.k, x - 0.5, y - 0.5).map((v, i) => v - S.BALL.centre[i])) - 22)).toBeLessThan(0.6);
  await page.getByRole("tab", { name: "Segments" }).click();
  const row = page.locator("#segments-list .seg-row", { hasText: "Ball" });
  await expect(row).toContainText(/44\.\d mL/);
  await expect(page.locator("#segments-list .seg-row", { hasText: "Marks" })).toContainText("open");
  await page.getByRole("button", { name: "Hide Ball" }).click();
  await settle(page);
  expect(await c(page, (c) => c.$root.find(".viewer-seg-canvas")[0].style.display)).toBe("none");
});

test("MPR: outlines where the ball ends, in every plane, turned, and off its middle", async ({ page }, testInfo) => {
  const S = await openSurfaces(page, testInfo);
  await show(page, ["Ball"]);
  await style(page, { width: 2 });
  for (const [name, away] of [["axial", 0], ["coronal", 0], ["sagittal", 12]]) {
    await view(page, name);
    await window2(page);
    const point = S.BALL.centre.map((v, i) => v + (name === "sagittal" && i === 0 ? away : 0));
    await c(page, (c, p) => c.mprController.setDepthFromPatientPoint(p), point);
    const r = Math.sqrt(22 ** 2 - away ** 2);
    const { near, far, pixel } = await inVolume(page, S.BALL.centre);
    expect(far, `${name}: ${near} to ${far}`).toBeLessThan(r + 2.5 * pixel);
    expect(near).toBeGreaterThan(r - 2.5 * pixel - 0.15);
  }
  await c(page, (c, p) => { c.mprController.rotate(33, 21); c.mprController.setDepthFromPatientPoint(p); }, S.BALL.centre);
  const turned = await inVolume(page, S.BALL.centre);
  expect(turned.far).toBeLessThan(22 + 2.5 * turned.pixel);
  expect(turned.near).toBeGreaterThan(22 - 2.5 * turned.pixel - 0.15);
  await show(page, []);
  expect((await inVolume(page, S.BALL.centre)).red).toBe(0);
});

test("over a fused series of another examination, through its registration", async ({ page }, testInfo) => {
  const shift = [9, -6, 12];
  const S = await openSurfaces(page, testInfo, { pet: { frame: "1.2.826.0.1.3680043.10.1561.90.8", shift } });
  await show(page, ["Ball"]);
  const moved = S.BALL.centre.map((v, i) => v + shift[i]);
  // The PET is what the pane shows; the surface is the CT's, which lies over it.
  const index = await c(page, (c) => c.studyEntry.seriesList.findIndex((s) => s.modality === "PT"));
  await page.evaluate(async (i) => DV.viewportGrid.activateSeriesInPane(0, DV.viewportGrid.activeController.studyEntry.studyInstanceUID, i), index);
  await view(page, "coronal");
  await c(page, (c, p) => c.mprController.setDepthFromPatientPoint(p), moved);
  expect((await inVolume(page, moved)).red).toBe(0);
  await c(page, (c, shift) => {
    c.paneLink.registration.registry.setEdge({ moving: "1.2.826.0.1.3680043.10.1561.90.3", fixed: "1.2.826.0.1.3680043.10.1561.90.8", matrix: DV.frTranslation(shift), source: "captured", quality: null }, { force: true });
    return DV.PaneFusion.for(c).fuseForReader(c.studyEntry, c.studyEntry.seriesList.find((s) => s.modality === "CT"));
  }, shift);
  await page.waitForFunction(() => {
    const { overlay } = DV.viewportGrid.activeController._fusion || {};
    return overlay && overlay.state === "ready";
  }, null, { timeout: 60000 });
  await c(page, (c) => { c._fusion.overlay.opacity = 0; c._fusion.redraw(); });
  const { near, far, pixel } = await inVolume(page, moved);
  expect(far).toBeLessThan(22 + 2.5 * pixel);
  expect(near).toBeGreaterThan(22 - 2.5 * pixel - 0.15);
});

test("3D: as large as the ball from every side, cut by the crop box, and what is nearer hides what is behind", async ({ page }, testInfo) => {
  const S = await openSurfaces(page, testInfo);
  await show(page, ["Ball"]);
  await view(page, "3d");
  const { centre } = S.BALL;
  const side = (name) => c(page, (c, s) => { c.setVolumeCameraSide(s); c.mprController.settleVolume(); }, name);
  const disc = Math.PI * 22 ** 2;
  for (const name of ["anterior", "left", "superior"]) {
    await side(name);
    const { mm2 } = await inVolume(page, centre);
    expect(Math.abs(mm2 / disc - 1), `${name}: ${mm2} of ${disc}`).toBeLessThan(0.03);
  }
  await page.evaluate(() => DV.viewportGrid.activeController.openMprPanel());
  await page.locator("#vr-segments-select").selectOption("only");
  await c(page, (c) => c.mprController.settleVolume());
  expect((await inVolume(page, centre)).grey).toBeLessThan(40);
  // The core is inside; without the ball it is there, and with half of it cropped away it is seen in the opening.
  await show(page, ["Ball", "Core"]);
  await side("superior");
  expect((await inVolume(page, centre)).blue).toBe(0);
  await show(page, ["Core"]);
  const core = await inVolume(page, centre);
  expect(Math.abs((core.blue * core.pixel ** 2) / (Math.PI * 11 ** 2) - 1)).toBeLessThan(0.05);
  await show(page, ["Marks"]);
  expect((await inVolume(page, centre)).green).toBeGreaterThan(10);
  await show(page, ["Ball", "Core"]);
  await c(page, (c) => { c.setVolumeCrop("is", "high", 0.5); c.mprController.settleVolume(); });
  const open = await inVolume(page, centre);
  expect(open.blue).toBeGreaterThan(core.blue * 0.8);
  expect(open.red).toBeGreaterThan(1000);
  // Masks and surfaces hide each other: a mask as large as the ball is around the core.
  await c(page, (c) => { c.resetVolumeCrop(); c.mprController.settleVolume(); });
  await show(page, ["Core"]);
  await addBall(page, S);
  await settle(page);
  await c(page, (c) => c.mprController.settleVolume());
  const both = await inVolume(page, centre);
  expect([both.blue, both.red > 1000]).toEqual([0, true]);
});

test("Make surfaces: smooth ones of a mask, as large as the ball; undone, kept over a reload, saved and read again, and deleted", async ({ page }, testInfo) => {
  const S = await openBall(page, testInfo);
  const files = S.BALL.z.map((_, k) => testInfo.outputPath(`ball${String(k).padStart(2, "0")}.dcm`));
  await addBall(page, S, { parts: true });
  await page.getByRole("tab", { name: "Segments" }).click();
  await page.getByRole("button", { name: "Make surfaces" }).click();
  await expect.poll(() => page.evaluate(() => DV.segmentations.all().length)).toBe(2);
  const about = () => page.evaluate(() => (DV.segmentations ? DV.segmentations.all() : []).filter((r) => r.model).map((r) => [r.title, r.visible, !!r.model.isSurfaces, r.model.segments.map((s) => [s.name, Math.round(r.model.measure(s.slot).volumeMl)])]));
  const [mask, made] = await about();
  expect(mask.slice(0, 3)).toEqual(["Ball", false, false]);
  expect(made.slice(0, 3)).toEqual(["Ball, surfaces", true, true]);
  expect(made[3].map(([name]) => name)).toEqual(["Ball", "Half"]);
  expect(Math.abs(made[3][0][1] + made[3][1][1] - 44.6)).toBeLessThan(2.1);
  await page.keyboard.press("Control+z");
  expect((await about()).map((r) => r[1])).toEqual([true]);
  await page.keyboard.press("Control+Shift+z");
  expect((await about()).map((r) => r[1])).toEqual([false, true]);
  // The masks have nearly the same volume, over slices that are unevenly far apart.
  expect(Math.abs(mask[3][0][1] + mask[3][1][1] - 44.6)).toBeLessThan(2.1);
  // The brush draws masks, and leaves the surfaces.
  await page.evaluate(() => {
    const surfaces = DV.segmentations.all()[1];
    DV.segmentationEditor.setActive({ segmentation: surfaces.id, segment: surfaces.model.segments[0].uid });
  });
  await expect(page.locator("#segments-list")).toContainText("Saved as a surface segmentation");

  await page.evaluate(() => DVStudySave.drafted());
  page.once("dialog", (dialog) => dialog.accept());
  await page.reload();
  await openFiles(page, files);
  await expect.poll(about).toEqual([[...mask.slice(0, 1), true, false, mask[3]], made]);

  // Saved: two files at once are two downloads.
  const downloads = [];
  page.on("download", (d) => downloads.push(d));
  await page.locator("#dv-btn-save").click();
  await expect.poll(() => page.evaluate(() => DVStudySave.state().dirty.segmentations)).toBe(0);
  await expect.poll(() => downloads.length).toBeGreaterThan(0);
  const saved = [];
  for (const [i, d] of downloads.entries()) {
    const file = testInfo.outputPath(`saved${i}-${d.suggestedFilename()}`);
    await d.saveAs(file);
    saved.push(file);
  }
  const fresh = async (more) => {
    const context = await page.context().browser().newContext();
    const other = await context.newPage();
    await other.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
    await openFiles(other, [...files, ...more]);
    await expect(pane(other)).toHaveAttribute("data-picture", /./, { timeout: 30000 });
    await read(other);
    const there = await other.evaluate(() => DV.segmentations.all().map((r) => [r.kind, r.title, r.model.segments.map((s) => [s.name, Math.round(r.model.measure(s.slot).volumeMl)])]));
    await context.close();
    return there;
  };
  const there = await fresh(saved);
  expect(there.map((r) => r[0]).sort()).toEqual(["binary", "surface"]);
  expect(there.find((r) => r[0] === "surface")).toEqual(["surface", "Ball, surfaces", made[3]]);

  await page.evaluate(() => { const r = DV.segmentations.all().find((x) => x.model.isSurfaces); DV.segmentationEditor.remove({ segmentation: r.id }); });
  const gone = await saveAs(page, testInfo, "gone.dcm");
  expect((await fresh([...saved, gone])).map((r) => r[0])).toEqual(["binary"]);
});

test("a copy of another's is renamed and saved; from code it is read, and has no mask", async ({ page }, testInfo) => {
  await openSurfaces(page, testInfo);
  const asked = await page.evaluate(async () => {
    const api = DV.viewerExtensions.segmentations;
    const [one] = api.list();
    const code = await api.mask({ segmentation: one.id, segment: one.segments[0].uid }).catch((e) => e.code);
    return { code, volume: one.segments[0].volumeMl, saved: one.saved };
  });
  expect(asked).toEqual({ code: "DV_SEG_ENCODING", volume: expect.closeTo(44.4, 0), saved: true });
  await page.getByRole("tab", { name: "Segments" }).click();
  await page.getByRole("button", { name: "Edit a copy" }).click();
  await expect(page.locator(".seg-group")).toHaveCount(2);
  await page.locator(".seg-group").nth(1).locator("[data-seg-name]").fill("Lesion");
  await page.keyboard.press("Enter");
  const file = await saveAs(page, testInfo, "copy.dcm");
  const wasm = await (await import("../fixtures.mjs")).loadWasm();
  const { description: d } = wasm.readSurfaceSegmentation(fs.readFileSync(file));
  expect(d.segments.map((s) => [s.label, s.color, s.algorithmName || null])).toEqual([["Lesion", "#ff0000", "Marcher"], ["Core", "#0000ff", null], ["Marks", "#00ff00", null]]);
});

test("surfaces that are replaced are off the image in the event, and off the MPR with its next picture", async ({ page }, testInfo) => {
  const S = await openSurfaces(page, testInfo);
  await show(page, ["Ball"]);
  await page.evaluate(() => { const [r] = DV.segmentations.all(); return DV.segmentations.goTo({ segmentation: r.id, segment: r.model.segments[0].uid }); });
  await settle(page);
  const replace = () => c(page, (c) => {
    const any = () => { const canvas = c.$root.find(".viewer-seg-canvas")[0]; return canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data.some((v) => v); };
    const before = any();
    DV.studyViews.list().find((v) => v.name === "the segmentations").replaced({ studyUid: c.studyEntry.studyInstanceUID, sops: new Set([DV.segmentations.all()[0].sop]), grid: DV.viewportGrid, studyStore: DV.studyStore });
    const after = any();
    return [before, after];
  });
  expect(await replace()).toEqual([true, false]);
  await page.evaluate(() => DV.segmentations.whole(DV.segmentations.all()[0]));
  await expect.poll(() => page.evaluate(() => DV.segmentations.all()[0].state)).toBe("ready");
  await view(page, "coronal");
  await window2(page);
  await c(page, (c, p) => c.mprController.setDepthFromPatientPoint(p), S.BALL.centre);
  await show(page, ["Ball"]);
  expect((await inVolume(page, S.BALL.centre)).red).toBeGreaterThan(50);
  await page.evaluate(() => {
    DV.segmentations.describe = async () => {}; // nothing new comes
    DV.studyViews.list().find((v) => v.name === "the segmentations").replaced({ studyUid: DV.getStudyUid(), sops: new Set([DV.segmentations.all()[0].sop]), grid: DV.viewportGrid, studyStore: DV.studyStore });
  });
  expect((await inVolume(page, S.BALL.centre)).red).toBe(0);
});

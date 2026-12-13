const { test, expect } = require("./fixtures");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { openKind, openFolder } = require("./write-helpers");
// Pins what each viewport kind's toolbar shows. stack/mpr/3d/document are today's toolbar (Task 6 audit); slide/tiles are
// added by Tasks 11 and 16; Task 15 hides the NEVER_USABLE controls of mpr/3d (none were found).
// Only controls of the toolbar row (ViewportKinds.TOOLBAR_CONTROLS) are audited here: the table also holds the zoom panel's
// buttons, "measure:<tool>" and "key-image", which are not toolbar elements. A control the page shows only when the open data
// allows it (ViewportKinds.DATA_DEPENDENT[kind]: MPR needs a volume, cine a multi-frame image, ...) may be absent from the fixture's
// shown set; every other control of the kind must be shown, and nothing outside the kind may be.
for (const kind of ["stack", "mpr", "3d", "document"]) {
  test(`toolbar for a ${kind} viewport shows exactly its kind's tools`, async ({ page }) => {
    test.setTimeout(120000);
    await openKind(page, kind); // ui/write-helpers.js: opens the fixture and switches mode
    const shown = await page.evaluate(() => ViewportKinds.TOOLBAR_CONTROLS.filter((id) => {
      for (let el = document.getElementById(id); el && el.id !== "patient-info-bar"; el = el.parentElement) if (el.style.display === "none") return false;
      return !!document.getElementById(id);
    }));
    const { allowed, dataDependent } = await page.evaluate((k) => ({
      allowed: [...ViewportKinds.TOOLS_BY_KIND[k], ...(ViewportKinds.NEVER_USABLE[k] || [])].filter((id) => ViewportKinds.TOOLBAR_CONTROLS.includes(id)),
      dataDependent: [...(ViewportKinds.DATA_DEPENDENT[k] || [])],
    }), kind);
    expect(shown.filter((id) => !allowed.includes(id)), "shown but not in the kind's set").toEqual([]);
    expect(allowed.filter((id) => !shown.includes(id) && !dataDependent.includes(id)), "in the kind's set but not shown").toEqual([]);
  });
}

test("two panes: each pane has its own kind, the document in pane 0 and the CT stack in pane 1", async ({ page }) => {
  test.setTimeout(120000);
  await openKind(page, "document", { panes: 2 });
  expect(await page.evaluate(() => viewportGrid.controllers.length)).toBe(2);
  expect(await page.evaluate(() => ViewportKinds.viewportKindOf(viewportGrid.controllers[0]))).toBe("document");
  expect(await page.evaluate(() => ViewportKinds.viewportKindOf(viewportGrid.controllers[1]))).toBe("stack");
});

test("viewportKindOf names each kind the page opens", async ({ page }) => {
  test.setTimeout(120000);
  for (const kind of ["stack", "mpr", "3d", "document"]) {
    await openKind(page, kind);
    expect(await page.evaluate(() => ViewportKinds.viewportKindOf(viewportGrid.controllers[0])), kind).toBe(kind);
  }
});

// A data-dependent control that the data would show must still stay hidden in a kind that forbids it: a multi-frame volume
// in MPR has frames, but MPR has no cine.
test("MPR of a multi-frame volume does not show cine or Save Movie", async ({ page }) => {
  test.setTimeout(120000);
  const F = await import(path.join(__dirname, "../fixtures.mjs"));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dv-kinds-mf-"));
  try {
    fs.writeFileSync(path.join(dir, "vol.dcm"), F.enhancedVolume(await F.loadWasm(), { frames: 12, rows: 32, cols: 32 }).bytes);
    await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
    await openFolder(page, dir);
    await expect(page.locator("#local-start")).toBeHidden({ timeout: 30000 });
    await expect(page.locator(".hud-quality").first()).toHaveText(/lossless|lossy/i, { timeout: 30000 });
    const visible = (id) => page.evaluate((i) => { for (let el = document.getElementById(i); el; el = el.parentElement) if (el.style.display === "none") return false; return !!document.getElementById(i); }, id);
    await expect.poll(() => visible("multiframe-controls")).toBe(true); // the stack of this volume does show cine
    await page.evaluate(() => viewportGrid.controllers[0].setMprView("coronal"));
    await expect.poll(() => page.evaluate(() => viewportGrid.controllers[0].mprController.active), { timeout: 30000 }).toBe(true);
    await expect.poll(() => page.evaluate(() => !viewportGrid.controllers[0].mprController.buildingVolume), { timeout: 60000 }).toBe(true);
    expect(await visible("multiframe-controls")).toBe(false);
    expect(await visible("btn-save-movie")).toBe(false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

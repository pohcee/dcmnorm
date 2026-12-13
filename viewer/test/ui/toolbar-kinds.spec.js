const { test, expect } = require("./fixtures");
const { openKind } = require("./write-helpers");
// Pins what each viewport kind's toolbar shows. stack/mpr/3d/document are today's toolbar (Task 6 audit); slide/tiles are
// added by Tasks 11 and 16; Task 15 hides the NEVER_USABLE controls of mpr/3d (none were found).
// Only controls of the toolbar row (ViewportKinds.TOOLBAR_CONTROLS) are audited here: the table also holds the zoom panel's
// buttons, "measure:<tool>" and "key-image", which are not toolbar elements. A control the page shows only when the open data
// allows it (ViewportKinds.DATA_DEPENDENT: MPR needs a volume, cine a multi-frame image, ...) may be absent from the fixture's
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
      dataDependent: ViewportKinds.DATA_DEPENDENT,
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

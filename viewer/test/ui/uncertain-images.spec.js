const { test, expect } = require("./fixtures");
const { openFiles, repoFile } = require("./write-helpers");

// "Colors uncertain" and "Values uncertain" over a picture whose file contradicts itself (docs/viewer.md "Image data missing").

const label = (page) => page.locator("#viewport-grid .viewport-pane").first().locator(".viewer-data-missing");
const picture = (page) => expect(page.locator("#viewport-grid .viewport-pane").first()).toHaveAttribute("data-picture", "full", { timeout: 30000 });

test.beforeEach(async ({ page }) => {
  await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
});

test("colors packed into one number are shown, and said to be uncertain", async ({ page }) => {
  await openFiles(page, [repoFile("sc_rgb_in_one_component.dcm")]);
  await picture(page);
  await expect(label(page)).toHaveText("Colors uncertain", { useInnerText: true });
  await label(page).locator("button").click();
  await expect(label(page)).toContainText("Red and blue may be swapped", { useInnerText: true });
});

test("nothing is said of one that is gray everywhere", async ({ page }) => {
  await openFiles(page, [repoFile("sc_grey_rgb_in_one_component.dcm")]);
  await picture(page);
  await expect(label(page)).toBeHidden();
});

test("an X-ray with VRs that DICOM doesn't have and a deeper codestream opens; its values fit, so nothing is said", async ({ page }) => {
  await openFiles(page, [repoFile("dx_unknown_vrs_deep_codestream.dcm")]);
  await picture(page);
  await expect(label(page)).toBeHidden();
});

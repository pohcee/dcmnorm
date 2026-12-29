const { test, expect } = require("./fixtures");
const { storagePage } = require("./storage-page");

// In the list of studies, a prior whose patient's details aren't the open study's (src/viewer/study-patient-box.js): a
// short warning, and a box with what differs. When it is said: storage-windows.spec.js and random-patients.spec.js.

const WEBKIT = !!process.env.DV_UITEST_WEBKIT;
const OTHER = { name: "OTHER^PERSON", id: "ZZ-1", birthDate: "19600101", sex: "O" };
const ROWS = [["Patient ID", "SYN-90", "ZZ-1"], ["name", "SYNTHETIC^ALPHA", "OTHER^PERSON"]];

async function open(page, patient = OTHER) {
  await storagePage(page, { head: '<meta name="viewport" content="width=device-width, initial-scale=1">' });
  await page.evaluate(async (who) => {
    const s = window.__s;
    await s.arrive(s.made.objects.map((o) => o.sop));
    const made = s.synthetic.syntheticStudy(2, { date: "20240305", patient: who });
    const study = s.storage.study(made.studyUid);
    const summary = s.synthetic.summaryOf(made.studyUid, made.objects);
    study.list(made.objects, { listing: "complete", summary });
    await study.arriveTogether(made.objects.map((o) => o.sop));
    s.prior = { made, study };
    s.storage.relate(s.made.studyUid, [summary]);
    // The prior's headers with another name; the host tells of it at once.
    s.rename = (name) => {
      const { deliver } = study;
      study.deliver = () => {};
      for (const o of made.objects) study.header(o.sop, { ...o.header, "00100010": { vr: "PN", Value: [{ Alphabetic: name }] } });
      study.deliver = deliver;
      study.describe({ patientName: name });
    };
    await s.open();
  }, patient);
}
const warning = (page) => page.locator("#viewer .study-panel-warning:visible");
const box = (page) => page.locator("#viewer .study-patient-box");
const rows = (page) => box(page).locator("tbody tr").evaluateAll((all) => all.map((row) => [...row.children].map((cell) => cell.textContent)));
const isExpanded = (page) => page.locator("#viewer .study-panel", { hasText: "2024" }).locator(".panel-collapse").evaluate((el) => el.classList.contains("in") || el.classList.contains("collapsing"));
const expectInWindow = async (page) => {
  await expect(box(page)).toBeInViewport({ ratio: 1 });
  expect(await box(page).evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
};

test("a mouse on it shows both values, also from the box; it goes with the mouse", async ({ page }) => {
  await open(page);
  await expect(warning(page)).toHaveText("Patient details differ");
  await expect(warning(page).locator(".glyphicon-warning-sign")).toBeVisible();
  await expect(warning(page)).not.toHaveAttribute("title", /./);
  await expect(box(page)).toHaveCount(0);
  await warning(page).hover();
  await expect(box(page)).toBeVisible();
  await expectInWindow(page);
  expect(await rows(page)).toEqual(ROWS);
  await expect(box(page).locator("thead th")).toHaveText(["Open study", "This study"]);
  await expect(warning(page)).toHaveAccessibleDescription(/SYN-90.*ZZ-1/);
  await box(page).hover();
  await page.waitForTimeout(500);
  await expect(box(page)).toBeVisible();
  await page.locator("#viewer .viewport-pane").first().hover();
  await expect(box(page)).toHaveCount(0);
  await expect(warning(page)).toHaveAttribute("aria-expanded", "false");
});

test("a press keeps it until the next one, a press elsewhere or Escape; the study stays as it is", async ({ page }) => {
  await open(page);
  const was = await isExpanded(page);
  const away = () => page.locator("#viewer .viewport-pane").first().hover();
  await warning(page).click();
  await away();
  await page.waitForTimeout(500);
  await expect(box(page)).toBeVisible();
  await warning(page).click();
  await expect(box(page)).toHaveCount(0);
  await warning(page).click();
  await box(page).click();
  await expect(box(page)).toBeVisible();
  await page.locator("#viewer .viewport-pane").first().click();
  await expect(box(page)).toHaveCount(0);
  await warning(page).click();
  await page.keyboard.press("Escape");
  await expect(box(page)).toHaveCount(0);
  expect(await isExpanded(page)).toBe(was);
});

test("the keyboard opens it by coming to it, Escape closes it and leaves the focus", async ({ page }) => {
  await open(page);
  const was = await isExpanded(page);
  await page.locator("#viewer .study-panel", { hasText: "2024" }).locator(".study-panel-header-link").focus();
  await page.keyboard.press("Tab");
  await expect(warning(page)).toBeFocused();
  await expect(box(page)).toBeVisible();
  await expect(warning(page)).toHaveAttribute("aria-expanded", "true");
  await page.keyboard.press("Escape");
  await expect(box(page)).toHaveCount(0);
  await expect(warning(page)).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(box(page)).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(box(page)).toHaveCount(0);
  await page.keyboard.press("Space");
  await expect(box(page)).toBeVisible();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  await expect(box(page)).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(box(page)).toHaveCount(0);
  expect(await isExpanded(page)).toBe(was);
});

test("what arrives leaves an open box and the focus alone; it follows the details, and goes when nothing differs", async ({ page }) => {
  await open(page);
  await warning(page).focus();
  await warning(page).click();
  const same = await page.evaluate(() => {
    const root = document.getElementById("viewer");
    const parts = () => [root.querySelector(".study-panel-warning:not([hidden])"), root.querySelector(".study-patient-box"), root.querySelector(".study-patient-box table")];
    const before = parts();
    for (let n = 0; n < 5; n += 1) window.DV.viewportGrid.seriesPanel.refreshArrival();
    return parts().map((el, i) => !!el && el === before[i]);
  });
  expect(same).toEqual([true, true, true]);
  await expect(warning(page)).toBeFocused();
  await page.evaluate(() => window.__s.rename("THIRD^ONE"));
  await expect.poll(() => rows(page)).toEqual([ROWS[0], ["name", "SYNTHETIC^ALPHA", "THIRD^ONE"]]);
  await page.evaluate(() => window.__s.rename("SYNTHETIC^ALPHA"));
  await expect.poll(() => rows(page)).toEqual([ROWS[0]]);
  await page.evaluate(() => {
    const { study, made } = window.__s.prior;
    const { deliver } = study;
    study.deliver = () => {};
    const id = window.__s.made.objects[0].header["00100020"];
    for (const o of made.objects) study.header(o.sop, { ...o.header, "00100010": window.__s.made.objects[0].header["00100010"], "00100020": id });
    study.deliver = deliver;
    study.describe({ patientName: "SYNTHETIC^ALPHA", patientId: "SYN-90" });
  });
  await expect(warning(page)).toHaveCount(0);
  await expect(box(page)).toHaveCount(0);
});

test("a name with markup is text", async ({ page }) => {
  const name = "<img src=x onerror=alert(1)>^<b>B</b>";
  await open(page, { ...OTHER, name });
  await warning(page).click();
  expect((await rows(page))[1]).toEqual(["name", "SYNTHETIC^ALPHA", name]);
  await expect(box(page).locator("img, b")).toHaveCount(0);
  await expect(box(page).locator("td span[dir=auto]")).toHaveCount(4);
});

for (const [what, size] of [["phone", { width: 390, height: 760 }], ["tablet", { width: 1133, height: 669 }]]) {
  test.describe(`on a ${what}`, () => {
    test.use({ viewport: size, hasTouch: true, isMobile: !WEBKIT, deviceScaleFactor: 2 });
    test("a tap opens it within the screen, another one closes it, and the list stays", async ({ page }) => {
      await open(page, { ...OTHER, name: `${"LONGNAME".repeat(7)}^PERSON` });
      if (what === "phone") await page.locator("#viewer #dv-phone-series").tap();
      const was = await isExpanded(page);
      await warning(page).tap();
      await expect(box(page)).toBeVisible();
      await expectInWindow(page);
      expect((await warning(page).boundingBox()).height).toBeGreaterThanOrEqual(44);
      if (process.env.DV_SHOTS) await page.screenshot({ path: `${process.env.DV_SHOTS}/${what}.png` });
      await warning(page).tap();
      await expect(box(page)).toHaveCount(0);
      await warning(page).tap();
      await page.keyboard.press("Escape");
      await expect(box(page)).toHaveCount(0);
      await expect(warning(page)).toBeInViewport();
      expect(await isExpanded(page)).toBe(was);
    });
  });
}

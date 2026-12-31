const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test, expect } = require("./fixtures");
const { openFolder } = require("./write-helpers");

// Dates through DVDateFormat, and the documents window (src/viewer/documents-window.js): patient A's study A1 (a CT series, a
// PDF with a real page, ...) plus a Secondary Capture picture of its own, and study A2 (two CTs, no documents) as the other
// study of the same patient.
const TEST_DIR = path.resolve(__dirname, "..");
const STUDY_A1 = "1.2.826.0.1.3680043.10.1512.1";
const STUDY_A2 = "1.2.826.0.1.3680043.10.1512.2";
let tmp;

test.beforeAll(async () => {
  const F = await import(path.join(TEST_DIR, "fixtures.mjs"));
  const wasm = await F.loadWasm();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dv-documents-"));
  const files = F.makeViewerFixtures(wasm, { patient: "A" }).filter((f) => !/A1S4\//.test(f.path));
  const el = (tag, vr, value) => ({ tag, vr, value });
  const px = new Uint8Array(24 * 24 * 3).map((_, i) => (i * 11) % 251);
  const sc = wasm.datasetWrite({ transferSyntaxUid: "1.2.840.10008.1.2.1", pixelDataElementOffset: null, fileMeta: [], dataset: [
    el(0x00080016, "UI", "1.2.840.10008.5.1.4.1.1.7"), el(0x00080018, "UI", `${STUDY_A1}.8.1`), el(0x00080020, "DA", "20261101"),
    el(0x00080060, "CS", "SC"), el(0x0008103e, "LO", "Scanned form"), el(0x00100010, "PN", "SYNTHETIC^ALPHA"), el(0x00100020, "LO", "SYN-A"),
    el(0x00100030, "DA", "19700101"), el(0x0020000d, "UI", STUDY_A1), el(0x0020000e, "UI", `${STUDY_A1}.8`), el(0x00200011, "IS", "8"),
    el(0x00200013, "IS", "1"), el(0x00280002, "US", 3), el(0x00280004, "CS", "RGB"), el(0x00280006, "US", 0), el(0x00280010, "US", 24),
    el(0x00280011, "US", 24), el(0x00280100, "US", 8), el(0x00280101, "US", 8), el(0x00280102, "US", 7), el(0x00280103, "US", 0),
    el(0x7fe00010, "OB", px),
  ].sort((a, b) => a.tag - b.tag) }, {});
  files.push({ path: "DISC/DICOM/A1S8/I1", bytes: sc });
  // What a CT scanner adds: a dose report that is a structured report inside a Secondary Capture, whose picture is only a
  // drawing (here plain grey), and three pictures of a 3D view.
  const code = (value, scheme, meaning) => [[el(0x00080100, "SH", value), el(0x00080102, "SH", scheme), el(0x00080104, "LO", meaning)]];
  const item = (type, name, ...more) => [el(0x0040a010, "CS", "CONTAINS"), el(0x0040a040, "CS", type), el(0x0040a043, "SQ", name), ...more];
  const capture = (series, number, modality, description, imageType, more = []) => wasm.datasetWrite({ transferSyntaxUid: "1.2.840.10008.1.2.1", pixelDataElementOffset: null, fileMeta: [], dataset: [
    el(0x00080008, "CS", imageType), el(0x00080016, "UI", "1.2.840.10008.5.1.4.1.1.7"), el(0x00080018, "UI", `${STUDY_A1}.${series}.${number}`), el(0x00080020, "DA", "20261101"),
    el(0x00080060, "CS", modality), el(0x00080064, "CS", "WSD"), el(0x0008103e, "LO", description), el(0x00100010, "PN", "SYNTHETIC^ALPHA"), el(0x00100020, "LO", "SYN-A"),
    el(0x00100030, "DA", "19700101"), el(0x0020000d, "UI", STUDY_A1), el(0x0020000e, "UI", `${STUDY_A1}.${series}`), el(0x00200011, "IS", String(series)),
    el(0x00200013, "IS", String(number)), el(0x00280002, "US", 3), el(0x00280004, "CS", "RGB"), el(0x00280006, "US", 0), el(0x00280010, "US", 24),
    el(0x00280011, "US", 24), el(0x00280100, "US", 8), el(0x00280101, "US", 8), el(0x00280102, "US", 7), el(0x00280103, "US", 0),
    ...more, el(0x7fe00010, "OB", new Uint8Array(24 * 24 * 3).fill(128)),
  ].sort((a, b) => a.tag - b.tag) }, {});
  files.push({ path: "DISC/DICOM/A1S9/I1", bytes: capture(9, 1, "SR", "Dose Report", "ORIGINAL\\PRIMARY\\OTHER\\CSA REPORT", [
    el(0x0040a040, "CS", "CONTAINER"), el(0x0040a043, "SQ", code("113701", "DCM", "X-Ray Radiation Dose Report")), el(0x0040a050, "CS", "SEPARATE"),
    el(0x0040a730, "SQ", [item("CONTAINER", code("113811", "DCM", "CT Accumulated Dose Data"), el(0x0040a050, "CS", "SEPARATE"),
      el(0x0040a730, "SQ", [item("TEXT", code("121106", "DCM", "Comment"), el(0x0040a160, "UT", "Total 512 mGy.cm <b>made up</b>"))]))]),
  ]) });
  for (const n of [1, 2, 3]) files.push({ path: `DISC/DICOM/A1S10/I${n}`, bytes: capture(10, n, "CT", "3D MIP", "DERIVED\\SECONDARY\\OTHER\\CSA VRT") });
  for (const f of files) {
    const out = path.join(tmp, f.path);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, f.bytes);
  }
});

test.afterAll(() => {
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

async function open(page, format) {
  await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
  if (format) await page.evaluate((f) => DVDateFormat.set(f), format);
  await openFolder(page, tmp);
  await expect(page.locator("#local-start")).toBeHidden({ timeout: 30000 });
  await expect(page.locator(".thumb-item").first()).toBeVisible({ timeout: 30000 });
}

test("dates are written in the default format: the patient bar and the series list", async ({ page }) => {
  await open(page);
  await expect(page.locator("#patient-info-meta [data-meta=dob] .meta-value")).toHaveText("1970-01-01");
  await expect(page.locator("#series-accordion, .series-accordion, body").first()).toContainText("2026-11-01");
});

test("a chosen format reaches the patient bar and the series list", async ({ page }) => {
  await open(page, "MM/DD/YYYY");
  await expect(page.locator("#patient-info-meta [data-meta=dob] .meta-value")).toHaveText("01/01/1970");
  await expect(page.locator("body")).toContainText("11/01/2026");
  await expect(page.locator("body")).not.toContainText("2026-11-01");
});

test("Documents (N) lists the PDF and the Secondary Capture image in a window of its own", async ({ page }) => {
  test.setTimeout(90000);
  await open(page);
  const button = page.locator("#btn-documents");
  await expect(button).toBeVisible({ timeout: 30000 });
  await expect(button).toHaveText("Documents (3)");
  const [popup] = await Promise.all([page.waitForEvent("popup"), button.click()]);
  await expect(popup.locator("section")).toHaveCount(3);
  await expect(popup.locator("section[data-kind=pdf] h2")).toContainText("Synthetic report");
  await expect(popup.locator("section[data-kind=sc] h2")).toContainText("Scanned form");
  expect(await popup.title()).toMatch(/SYNTHETIC ALPHA.*CT CHEST SYNTHETIC.*2026-11-01/);
  await expect(popup.locator("section[data-kind=pdf] canvas").first()).toBeVisible({ timeout: 30000 });
  // The page is 400 pt wide: as wide as the window, but at most 125% of its real size.
  expect(await popup.evaluate(() => {
    const page = document.querySelector("section[data-kind=pdf] .viewer-pdf-page");
    return page.offsetWidth - Math.min(666, page.parentElement.clientWidth - 16);
  })).toBe(0);
  await expect.poll(() => popup.evaluate(() => { const i = document.querySelector("section[data-kind=sc] img"); return !!i && i.complete && i.naturalWidth > 0; }), { timeout: 30000 }).toBe(true);
  // Styled without an inline <style> (a strict host policy would drop it): a constructed stylesheet of the popup.
  expect(await popup.evaluate(() => ({ styles: document.querySelectorAll("style").length, sheets: document.adoptedStyleSheets.length }))).toEqual({ styles: 0, sheets: 1 });
  expect(await popup.evaluate(() => getComputedStyle(document.querySelector("header")).position)).toBe("sticky");
  // The window is the viewer's own: same origin.
  expect(await popup.evaluate(() => window.origin)).toBe(new URL(page.url()).origin);
});

test("the window closes when the active pane goes to another study, and with the viewer", async ({ page }) => {
  test.setTimeout(90000);
  await open(page);
  const button = page.locator("#btn-documents");
  await expect(button).toHaveText("Documents (3)", { timeout: 30000 });
  let [popup] = await Promise.all([page.waitForEvent("popup"), button.click()]);
  await expect(popup.locator("section")).toHaveCount(3);
  // Study A2 (same patient, no documents) in the active pane.
  const closed = popup.waitForEvent("close");
  await page.locator(`.thumb-item[data-study-uid="${STUDY_A2}"]`).first().click();
  await closed;
  await expect(button).toBeHidden();
  // Back to A1: its documents are a click away again; leaving the page closes the window.
  await page.locator(`.thumb-item[data-study-uid="${STUDY_A1}"]`).first().click();
  await expect(button).toHaveText("Documents (3)", { timeout: 30000 });
  [popup] = await Promise.all([page.waitForEvent("popup"), button.click()]);
  const gone = popup.waitForEvent("close");
  await page.goto("about:blank");
  await gone;
});

test("a blocked popup is said so in the status line", async ({ page }) => {
  await open(page);
  await expect(page.locator("#btn-documents")).toHaveText("Documents (3)", { timeout: 30000 });
  await page.evaluate(() => { window.open = () => null; });
  await page.locator("#btn-documents").click();
  await expect(page.locator("body")).toContainText(/blocked by the browser/i);
});

test("a report inside a Secondary Capture is text in the window and in a pane, and captured images are there on demand", async ({ page }) => {
  test.setTimeout(90000);
  await open(page);
  const [popup] = await Promise.all([page.waitForEvent("popup"), page.locator("#btn-documents").click()]);
  const sections = popup.locator("section");
  await expect(sections).toHaveCount(3);
  const report = popup.locator("section[data-kind=sr]");
  await expect(report.locator("h2")).toContainText("Dose Report");
  await expect(report).toContainText("X-Ray Radiation Dose Report");
  await expect(report).toContainText("Total 512 mGy.cm <b>made up</b>");
  await expect(report.locator("img")).toHaveCount(0);
  const wanted = popup.getByLabel("Show captured images (3)");
  await expect(wanted).not.toBeChecked();
  await wanted.check();
  await expect(sections).toHaveCount(6);
  await expect(sections.last().locator("h2")).toContainText("6. 3D MIP");
  await expect(popup.getByLabel("Show captured images (3)")).toBeFocused();
  await expect(page.locator("#btn-documents")).toHaveText("Documents (3)");
  await popup.getByLabel("Show captured images (3)").uncheck();
  await expect(sections).toHaveCount(3);
  await popup.close();
  // Beside the images: the report is in the list, the pictures have their thumbnail.
  const thumbs = page.locator(`.thumb-item[data-study-uid="${STUDY_A1}"]`);
  await expect(thumbs.filter({ hasText: "3D MIP" })).toHaveCount(1);
  await expect(thumbs.filter({ hasText: "Dose Report" })).toHaveCount(0);
  await page.locator(".ol-head").first().click();
  await page.locator(".ol-open", { hasText: "Dose Report" }).click();
  await expect(page.locator(".viewport-pane.active .viewer-sr")).toContainText("Total 512 mGy.cm");
});

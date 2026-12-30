const fs = require("node:fs");
const { rows } = require("./list-helpers");
const os = require("node:os");
const path = require("node:path");
const { test, expect } = require("./fixtures");
const { initPage, opfsStudy, startOnOpfs, addLength, opfsFiles, readStored, openFindings } = require("./write-helpers");
const { storagePage } = require("./storage-page");
const { addStation, surfacePage } = require("./station");

// Saving from the real page (spec section 5.3 sinks, docs/viewer.md): the local viewer opened over a folder in the browser's
// private file system (OPFS; Playwright can't drive the folder picker), so the page gets a DirectorySink. Measurements are
// saved as a GSPS under <folder>/dcmnorm-viewer/<series>/<sop>.dcm and read back as the user's own editable work.

const TEST_DIR = path.resolve(__dirname, "..");
const WEB = () => process.env.DV_UITEST_WEB;
const FOLDER = "study";

let tmp;
test.beforeAll(async () => {
  const F = await import(path.join(TEST_DIR, "fixtures.mjs"));
  const wasm = await F.loadWasm();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dv-write-path-"));
  for (const f of F.makeViewerFixtures(wasm, { patient: "A" })) {
    const out = path.join(tmp, FOLDER, f.path);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, f.bytes);
  }
});
test.afterAll(() => {
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

// The page, with the study copied into OPFS and not started.
async function open(page, consoleErrors, init = {}) {
  consoleErrors.allow(/LOCAL_UNSUPPORTED_VIDEO|video \(1\.2\.840\.10008\.1\.2\.4\.100\)/);
  await initPage(page, init);
  await page.goto(`${WEB()}/${process.env.DV_UITEST_PAGE}`);
  await opfsStudy(page, FOLDER, path.join(tmp, FOLDER));
}

async function reload(page) {
  await page.reload();
  await page.waitForFunction(() => !!window.DcmnormViewer);
}

const badge = (page) => page.locator("#dv-save-badge");
const saveButton = (page) => page.locator("#dv-btn-save");
const prThumbs = (page) => rows(page, { kind: "presentation-state" });
// The save is done: closing the viewer would ask nothing about it.
const closeAsksNothing = (page) =>
  expect.poll(() => page.evaluate(() => DVStudySave.unsavedText())).toBe(""); // eslint-disable-line no-undef
const dirtyTotal = (page) => page.evaluate(() => { const d = DVStudySave.state().dirty; return d.measurements + (d.keyImages ? 1 : 0) + (d.report ? 1 : 0); });

test.describe("write path: Save", () => {
  test("the button is hidden until a study opens with a sink, and with no sink", async ({ page, consoleErrors }) => {
    await open(page, consoleErrors);
    await expect(page.locator("#dv-btn-save")).toBeHidden();
    await startOnOpfs(page, FOLDER);
    await expect(saveButton(page)).toBeVisible();
    await expect(badge(page)).toHaveText("");
    await page.evaluate(() => window.__session.close());
    await expect(saveButton(page)).toBeHidden();
  });

  test("save writes a GSPS file and it re-opens editable", async ({ page, consoleErrors }) => {
    await open(page, consoleErrors);
    await startOnOpfs(page, FOLDER);
    await addLength(page);
    await expect(badge(page)).toHaveText("1");
    const before = await prThumbs(page).count();
    await saveButton(page).click();
    await expect(page.locator("#status-text")).toContainText("Saved 2 objects");
    await expect(badge(page)).toHaveText("");
    const files = await opfsFiles(page, FOLDER);
    expect(files).toHaveLength(2); // the presentation state and the measurement report
    for (const file of files) expect(file).toMatch(/^dcmnorm-viewer\/[0-9.]+\/[0-9.]+\.dcm$/);
    await expect(prThumbs(page)).toHaveCount(before + 1); // without a reload

    await reload(page);
    await startOnOpfs(page, FOLDER);
    await openFindings(page);
    const rows = page.locator("#findings-measurements .fm-row");
    await expect(rows).toHaveCount(1);
    await expect(rows.locator("button.fm-del")).toHaveCount(1); // own: not read-only
    // Its file's row is drawn anew when it is turned on or off, and keeps the keyboard.
    const icon = prThumbs(page).locator(".ol-icon");
    const was = await icon.getAttribute("aria-pressed");
    await icon.focus();
    await page.keyboard.press("Enter");
    await expect(icon).toHaveAttribute("aria-pressed", was === "true" ? "false" : "true");
    await expect(icon).toBeFocused();
    await expect(page.locator("#findings-measurements .fm-owner")).toHaveCount(0);
    await expect(badge(page)).toHaveText("");
    await expect(prThumbs(page)).toHaveCount(1);
  });

  test("an edit supersedes", async ({ page, consoleErrors }) => {
    await open(page, consoleErrors);
    await startOnOpfs(page, FOLDER);
    const { id } = await addLength(page);
    await saveButton(page).click();
    await expect(page.locator("#status-text")).toContainText("Saved 2 objects");
    await page.evaluate((rid) => DV.studyStore.getMeasurementStore().update(rid, { points: [[6, 6], [30, 30]] }), id); // eslint-disable-line no-undef
    await expect(badge(page)).toHaveText("1");
    await saveButton(page).click();
    await expect.poll(() => opfsFiles(page, FOLDER).then((f) => f.length)).toBe(4);
    await expect(badge(page)).toHaveText("");

    await reload(page);
    await startOnOpfs(page, FOLDER);
    await openFindings(page);
    await expect(page.locator("#findings-measurements .fm-row")).toHaveCount(1);
    const points = await page.evaluate(() => DV.studyStore.getMeasurementStore().list({}).map((r) => r.points)); // eslint-disable-line no-undef
    expect(points).toEqual([[[6, 6], [30, 30]]]);
    await expect(prThumbs(page)).toHaveCount(1);
  });

  test("saves from two computers that didn't know of each other are shown together, and one save makes one of them", async ({ page, consoleErrors }) => {
    await open(page, consoleErrors);
    const takeAway = (file) => page.evaluate(async ([folder, at]) => {
      let dir = await (await navigator.storage.getDirectory()).getDirectoryHandle(folder);
      const names = at.split("/");
      for (const name of names.slice(0, -1)) dir = await dir.getDirectoryHandle(name);
      const bytes = [...new Uint8Array(await (await (await dir.getFileHandle(names.at(-1))).getFile()).arrayBuffer())];
      await dir.removeEntry(names.at(-1));
      return bytes;
    }, [FOLDER, file]);
    const putBack = (file, bytes) => page.evaluate(async ([folder, at, list]) => {
      let dir = await (await navigator.storage.getDirectory()).getDirectoryHandle(folder);
      const names = at.split("/");
      for (const name of names.slice(0, -1)) dir = await dir.getDirectoryHandle(name, { create: true });
      const out = await (await dir.getFileHandle(names.at(-1), { create: true })).createWritable();
      await out.write(new Uint8Array(list));
      await out.close();
    }, [FOLDER, file, bytes]);
    const shown = () => page.evaluate(() => DV.studyStore.getMeasurementStore().list({}).map((r) => [r.id, !!r.readOnly]).sort()); // eslint-disable-line no-undef

    // The one computer saves; the other one opens the study without that.
    await startOnOpfs(page, FOLDER);
    const one = await addLength(page);
    await saveButton(page).click();
    await expect(page.locator("#status-text")).toContainText("Saved 2 objects");
    await closeAsksNothing(page);
    const first = await opfsFiles(page, FOLDER);
    expect(first).toHaveLength(2);
    await page.evaluate(() => window.__session.close());
    const bytes = [];
    for (const file of first) bytes.push(await takeAway(file));
    await reload(page);
    await startOnOpfs(page, FOLDER);
    const two = await addLength(page, { points: [[6, 6], [30, 30]] });
    expect(await shown()).toEqual([[two.id, false]]);
    await saveButton(page).click();
    await expect(page.locator("#status-text")).toContainText("Saved 2 objects");
    await closeAsksNothing(page);
    await page.evaluate(() => window.__session.close());
    for (const [i, file] of first.entries()) await putBack(file, bytes[i]);

    await reload(page);
    await startOnOpfs(page, FOLDER);
    const both = [[one.id, false], [two.id, false]].sort();
    await expect(page.locator("#status-text")).toContainText("Measurements of two saves are shown together");
    await expect.poll(shown).toEqual(both);
    await expect(badge(page)).toHaveText("1");
    expect(await opfsFiles(page, FOLDER)).toHaveLength(4); // opening saves nothing
    await saveButton(page).click();
    await expect(page.locator("#status-text")).toContainText("Saved 2 objects");
    await expect(badge(page)).toHaveText("");
    expect(await opfsFiles(page, FOLDER)).toHaveLength(6);

    await reload(page);
    await startOnOpfs(page, FOLDER);
    await expect.poll(shown).toEqual(both);
    await expect(prThumbs(page)).toHaveCount(1);
    await expect(badge(page)).toHaveText("");
    await expect(page.locator("#status-text")).not.toContainText("shown together");
    await openFindings(page);
    await expect(page.locator("#findings-measurements .fm-row")).toHaveCount(2);
  });

  test("the draft survives a reload", async ({ page, consoleErrors }) => {
    await open(page, consoleErrors);
    await startOnOpfs(page, FOLDER);
    await addLength(page);
    await expect(badge(page)).toHaveText("1");
    await page.evaluate(() => DVStudySave.flushDraft());
    await reload(page);
    await startOnOpfs(page, FOLDER);
    await expect(badge(page)).toHaveText("1");
    await openFindings(page);
    await expect(page.locator("#findings-measurements .fm-row")).toHaveCount(1);
    expect(await opfsFiles(page, FOLDER)).toEqual([]);
  });

  test("first save asks for a name: Cancel writes nothing, Bo is the creator", async ({ page, consoleErrors }) => {
    await open(page, consoleErrors, { name: null });
    await startOnOpfs(page, FOLDER);
    await addLength(page);
    await saveButton(page).click();
    await expect(page.locator("#dv-identity-modal")).toBeVisible();
    await page.locator("#dv-identity-cancel").click();
    await expect(page.locator("#dv-identity-modal")).toBeHidden();
    await expect(page.locator("#status-text")).toContainText("Not saved");
    expect(await opfsFiles(page, FOLDER)).toEqual([]);
    await expect(badge(page)).toHaveText("1");

    await saveButton(page).click();
    await expect(page.locator("#dv-identity-name")).toBeFocused();
    await page.locator("#dv-identity-name").fill("Bo");
    await page.locator("#dv-identity-name").press("Enter"); // Enter saves the name
    await expect(page.locator("#status-text")).toContainText("Saved 2 objects");
    const files = await opfsFiles(page, FOLDER);
    expect(files).toHaveLength(2);
    const saved = await Promise.all(files.map((file) => readStored(page, FOLDER, file)));
    const [state, report] = ["PR", "SR"].map((modality) => saved.find((json) => json["00080060"].Value[0] === modality));
    expect(state["00700084"].Value[0].Alphabetic).toBe("Bo");
    expect(JSON.stringify(report["0040A730"])).toContain('"Alphabetic":"Bo"');
    expect(await page.evaluate(() => localStorage.getItem("dv-identity-name"))).toBe("Bo");
  });

  test("the name prompt asked again while the last one is still fading out stays open", async ({ page, consoleErrors }) => {
    await open(page, consoleErrors, { name: null });
    const asked = await page.evaluate(async () => {
      await DcmnormViewer.start(); // the dialog is there with the viewer
      // A modal may fade (Bootstrap's .fade): its hidden.bs.modal comes ~300 ms after the hide.
      document.getElementById("dv-identity-modal").classList.add("fade");
      const none = { current: () => null, set() {} };
      const first = DVIdentity.ensure(none).catch((e) => e.name);
      await new Promise((r) => setTimeout(r, 400)); // shown
      document.getElementById("dv-identity-cancel").click(); // its hide fades for ~300 ms
      const firstResult = await first;
      window.__second = DVIdentity.ensure(none).then((who) => who.name, (e) => e.name);
      const early = await Promise.race([window.__second, new Promise((r) => setTimeout(() => r("pending"), 800))]);
      return { firstResult, early };
    });
    expect(asked).toEqual({ firstResult: "AbortError", early: "pending" });
    await expect(page.locator("#dv-identity-modal")).toBeVisible();
    await page.locator("#dv-identity-name").fill("Bo");
    await page.locator("#dv-identity-save").click();
    expect(await page.evaluate(() => window.__second)).toBe("Bo");
    await expect(page.locator("#dv-identity-modal")).toBeHidden();
  });

  // CodeRabbit e7d00f63: Bootstrap hides a fading modal before its backdrop fades and hidden.bs.modal fires.
  test("the name prompt asked again after the modal hid but while its backdrop fades stays open", async ({ page, consoleErrors }) => {
    await open(page, consoleErrors, { name: null });
    const asked = await page.evaluate(async () => {
      await DcmnormViewer.start(); // the dialog is there with the viewer
      const modal = document.getElementById("dv-identity-modal");
      modal.classList.add("fade");
      const none = { current: () => null, set() {} };
      const first = DVIdentity.ensure(none).catch((e) => e.name);
      await new Promise((r) => setTimeout(r, 400)); // shown
      document.getElementById("dv-identity-cancel").click();
      const firstResult = await first;
      // The modal element is hidden first; the backdrop is still there, and hidden.bs.modal still to come.
      for (let i = 0; i < 200 && DV.$(modal).is(":visible"); i += 1) await new Promise((r) => setTimeout(r, 5));
      const inBackdropPhase = !DV.$(modal).is(":visible") && !!DV.$(modal).data("bs.modal").$backdrop;
      window.__second = DVIdentity.ensure(none).then((who) => who.name, (e) => e.name);
      const early = await Promise.race([window.__second, new Promise((r) => setTimeout(() => r("pending"), 800))]);
      return { firstResult, inBackdropPhase, early };
    });
    expect(asked).toEqual({ firstResult: "AbortError", inBackdropPhase: true, early: "pending" });
    await expect(page.locator("#dv-identity-modal")).toBeVisible();
    await page.locator("#dv-identity-name").fill("Bo");
    await page.locator("#dv-identity-save").click();
    expect(await page.evaluate(() => window.__second)).toBe("Bo");
  });

  test("Esc on the name prompt cancels the save", async ({ page, consoleErrors }) => {
    await open(page, consoleErrors, { name: null });
    await startOnOpfs(page, FOLDER);
    await addLength(page);
    await saveButton(page).click();
    await expect(page.locator("#dv-identity-modal")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator("#dv-identity-modal")).toBeHidden();
    await expect(page.locator("#status-text")).toContainText("Not saved");
    expect(await opfsFiles(page, FOLDER)).toEqual([]);
    await expect(badge(page)).toHaveText("1");
    await expect(saveButton(page)).toBeEnabled();
  });

  test("the menu shows the name and changes it: the old user's records stay theirs", async ({ page, consoleErrors }) => {
    await open(page, consoleErrors);
    await startOnOpfs(page, FOLDER);
    await addLength(page);
    await saveButton(page).click();
    await expect(page.locator("#status-text")).toContainText("Saved 2 objects");
    await page.locator("#dv-save-toggle").click();
    await expect(page.locator("#dv-save-name")).toHaveText("Saving as Ana · Change…");
    await expect(page.locator("#dv-save-download")).toBeHidden();
    await page.locator("#dv-save-name").click();
    await expect(page.locator("#dv-identity-name")).toHaveValue("Ana"); // the current name is prefilled
    await page.locator("#dv-identity-name").fill("Bo");
    await page.locator("#dv-identity-save").click();
    await expect(page.locator("#dv-identity-modal")).toBeHidden();
    await openFindings(page);
    await expect(page.locator("#findings-measurements .fm-owner")).toContainText("ana");
    await expect(page.locator("#findings-measurements button.fm-del")).toHaveCount(0);
    await expect(badge(page)).toHaveText("");
    await saveButton(page).click(); // nothing of Bo's yet
    await expect(page.locator("#status-text")).toContainText("Nothing to save");
    expect(await opfsFiles(page, FOLDER)).toHaveLength(2);
    await page.locator("#dv-save-toggle").click();
    await expect(page.locator("#dv-save-name")).toHaveText("Saving as Bo · Change…");
  });

  test("the selection is unchanged after a save", async ({ page, consoleErrors }) => {
    await open(page, consoleErrors);
    await startOnOpfs(page, FOLDER);
    // The last image series (by the panel's order) is the one on screen.
    const items = page.locator(`.thumb-item`);
    const count = await items.count();
    let last = -1;
    for (let i = 0; i < count; i += 1) {
      if ((await items.nth(i).locator(".thumb-modality").innerText()) === "CT") last = i;
    }
    expect(last).toBeGreaterThanOrEqual(0);
    await items.nth(last).dblclick();
    const selected = () => page.evaluate(() => { const e = DV.studyStore.getEntry(DV.getStudyUid()); return e.seriesList[e.selection.seriesIndex].id; }); // eslint-disable-line no-undef
    const highlighted = () => page.evaluate(() => { const e = DV.studyStore.getEntry(DV.getStudyUid()); return Array.from(document.querySelectorAll(`.thumb-item[data-study-uid="${DV.getStudyUid()}"].selected, .thumb-item[data-study-uid="${DV.getStudyUid()}"].active`)).map((el) => e.seriesList[Number(el.dataset.index)].id); }); // eslint-disable-line no-undef
    const before = await selected();
    const markedBefore = await highlighted();
    await addLength(page, { seriesUid: before, index: 3 });
    await saveButton(page).click();
    await expect(page.locator("#status-text")).toContainText("Saved 2 objects");
    await expect(prThumbs(page)).toHaveCount(1);
    expect(await selected()).toBe(before);
    expect(await highlighted()).toEqual(markedBefore);
  });

  test("a refused save offers Download instead", async ({ page, consoleErrors }) => {
    await open(page, consoleErrors);
    await startOnOpfs(page, FOLDER, { sink: "fails" });
    await addLength(page);
    await saveButton(page).click();
    await expect(page.locator("#status-text")).toContainText("1 failed (permission)");
    await page.locator("#dv-save-toggle").click();
    await expect(page.locator("#dv-save-download")).toBeVisible();
    const download = page.waitForEvent("download");
    await page.locator("#dv-save-download").click();
    const file = await download;
    expect(file.suggestedFilename()).toMatch(/\.dcm$/);
    await expect(page.locator("#status-text")).toContainText("Downloaded 1 object");
    await expect(page.locator("#dv-save-note")).toContainText("Downloaded");
    await expect(page.locator("#dv-save-note")).toContainText("add the files to the study folder");
    await page.locator("#dv-save-toggle").click();
    await expect(page.locator("#dv-save-download")).toBeHidden(); // the fallback is used up
    await expect(page.locator("#dv-save-toggle")).toHaveAttribute("aria-expanded", "true");
    await expect(page.locator("#dv-save-name")).toHaveAttribute("role", "menuitem");
  });
  test("key image saves as KOS and comes back", async ({ page, consoleErrors }) => {
    await open(page, consoleErrors);
    await startOnOpfs(page, FOLDER);
    await openFindings(page);
    await expect(page.locator("#key-images-strip .kis-tile")).toHaveCount(0);
    await page.locator("#viewport-grid").click({ position: { x: 20, y: 20 } });
    await page.keyboard.press("k");
    await expect(page.locator("#key-images-strip .kis-tile")).toHaveCount(1);
    await expect(page.locator("#key-images-strip .kis-tile .kis-mark")).toHaveText(""); // not in the study yet
    await expect(badge(page)).toHaveText("1");
    await saveButton(page).click();
    await expect(page.locator("#status-text")).toContainText("Saved 1 object");
    await expect(badge(page)).toHaveText("");
    await expect(page.locator("#key-images-strip .kis-tile.is-stored")).toHaveCount(1);
    const files = await opfsFiles(page, FOLDER);
    expect(files).toHaveLength(1);
    const json = await readStored(page, FOLDER, files[0]);
    expect(json["00080016"].Value[0]).toBe("1.2.840.10008.5.1.4.1.1.88.59");

    await page.locator("#sidebar-tab-series").click(); // the sidebar keeps its tab over a reload; the helper waits for a thumbnail
    await reload(page);
    await startOnOpfs(page, FOLDER);
    await openFindings(page);
    await expect(page.locator("#key-images-strip .kis-tile")).toHaveCount(1);
    await expect(page.locator("#key-images-strip .kis-tile .kis-mark")).toHaveText("\u2713");
    await expect(page.locator("#key-images-strip .kis-tile.is-stored")).toHaveCount(1);
    await expect(badge(page)).toHaveText("");
    expect(await page.evaluate(() => DV.KeyImages.title().value)).toBe("113000");
  });

  test("removing the last key image saves a tombstone: nothing comes back", async ({ page, consoleErrors }) => {
    await open(page, consoleErrors);
    await startOnOpfs(page, FOLDER);
    await page.locator("#viewport-grid").click({ position: { x: 20, y: 20 } });
    await page.keyboard.press("k");
    await saveButton(page).click();
    await expect(page.locator("#status-text")).toContainText("Saved 1 object");
    await openFindings(page);
    await page.locator("#key-images-strip .kis-tile").hover();
    await page.locator("#key-images-strip .kis-remove").click();
    await expect(badge(page)).toHaveText("1");
    await saveButton(page).click();
    await expect.poll(() => opfsFiles(page, FOLDER).then((f) => f.length)).toBe(2);
    await expect(badge(page)).toHaveText("");

    await page.locator("#sidebar-tab-series").click();
    await reload(page);
    await startOnOpfs(page, FOLDER);
    await openFindings(page);
    await expect(page.locator("#key-images-strip .kis-tile")).toHaveCount(0);
    await expect(badge(page)).toHaveText("");
  });

  test("a sink without kos keeps key images hidden", async ({ page, consoleErrors }) => {
    await open(page, consoleErrors);
    await startOnOpfs(page, FOLDER, { sink: "fails" });
    expect(await page.evaluate(() => DV.KeyImages.isActive())).toBe(false);
    await page.locator("#viewport-grid").click({ position: { x: 20, y: 20 } });
    await page.keyboard.press("k");
    await expect(page.locator(".hud-key")).toHaveCount(0);
  });
  test("an unsaved key image survives a reload as a draft", async ({ page, consoleErrors }) => {
    await open(page, consoleErrors);
    await startOnOpfs(page, FOLDER);
    await page.locator("#viewport-grid").click({ position: { x: 20, y: 20 } });
    await page.keyboard.press("k");
    await expect(badge(page)).toHaveText("1");
    await page.evaluate(() => DVStudySave.flushDraft());
    await reload(page);
    await startOnOpfs(page, FOLDER);
    await openFindings(page);
    await expect(page.locator("#key-images-strip .kis-tile")).toHaveCount(1);
    await expect(page.locator("#key-images-strip .kis-tile.is-stored")).toHaveCount(0);
    await expect(badge(page)).toHaveText("1");
    expect(await opfsFiles(page, FOLDER)).toEqual([]);
  });
});

test.describe("write path: save image as DICOM", () => {
  // An ultrasound clip is the patient's latest study, so it opens; the CTs are of two earlier ones.
  test("a CT's picture goes to the latest study with CT, not into the ultrasound; Save images to changes that", async ({ page, consoleErrors }) => {
    const F = await import(path.join(TEST_DIR, "fixtures.mjs"));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dv-save-study-"));
    try {
      const wasm = await F.loadWasm();
      for (const f of [...F.makeViewerFixtures(wasm, { patient: "A" }), F.colourClip(wasm)]) {
        const out = path.join(dir, f.path);
        fs.mkdirSync(path.dirname(out), { recursive: true });
        fs.writeFileSync(out, f.bytes);
      }
      consoleErrors.allow(/LOCAL_UNSUPPORTED_VIDEO|video \(1\.2\.840\.10008\.1\.2\.4\.100\)/);
      await page.setViewportSize({ width: 1900, height: 900 }); // the clip's toolbar too on one row
      await initPage(page);
      await page.goto(`${WEB()}/${process.env.DV_UITEST_PAGE}`);
      await opfsStudy(page, "several", dir);
      await startOnOpfs(page, "several");
      const rows = page.locator("#dv-save-menu [data-dv-save-study]");
      const chosen = page.locator('#dv-save-menu [aria-checked="true"]');
      const show = (study, series) => page.evaluate(async (given) => {
        const { viewportGrid } = window.DV;
        const entry = await viewportGrid.studyStore.getOrLoadStudy(given.study);
        await viewportGrid.activateSeriesInPane(0, given.study, entry.seriesList.findIndex((one) => one.seriesInstanceUID === given.series));
      }, { study, series });
      const save = async () => {
        const before = await opfsFiles(page, "several");
        await page.locator("#btn-save-image-dicom").click();
        await expect.poll(async () => (await opfsFiles(page, "several")).length).toBe(before.length + 1);
        await expect(page.locator("#btn-save-image-dicom")).toHaveAttribute("aria-disabled", "false");
        const [file] = (await opfsFiles(page, "several")).filter((name) => !before.includes(name));
        return (await readStored(page, "several", file))["0020000D"].Value[0];
      };
      expect(await page.evaluate(() => window.DV.viewportGrid.currentStudyUid)).toBe(F.STUDY_CLIP);

      await show(F.STUDY_A2, `${F.STUDY_A2}.1`);
      await page.locator("#dv-save-toggle").click();
      await expect(page.locator("#dv-save-studies")).toHaveText("Save images to");
      await expect(rows).toHaveCount(3);
      await expect(chosen).toHaveText(/2026-11-01 CT CHEST SYNTHETIC/);
      if (process.env.DV_UITEST_SHOT) await page.screenshot({ path: process.env.DV_UITEST_SHOT });
      await page.keyboard.press("Escape");
      expect(await save()).toBe(F.STUDY_A1);
      await expect(page.locator("#status-text")).toHaveText("Saved 1 object (2026-11-01 CT CHEST SYNTHETIC)");

      await page.locator("#dv-save-toggle").click();
      await rows.filter({ hasText: "CT CHEST PRIOR SYNTHETIC" }).locator("a").click();
      await expect(page.locator("#dv-save-menu")).toBeHidden();
      expect(await save()).toBe(F.STUDY_A2);
      await page.locator("#dv-save-toggle").click();
      await expect(chosen).toHaveText(/CT CHEST PRIOR SYNTHETIC/);
      await page.keyboard.press("Escape");
      const kept = (uid) => page.evaluate((study) => window.DV.viewportGrid.studyStore.getEntry(study).seriesList.filter((one) => /Saved Images/.test(one.seriesDescription || "")).length, uid);
      await expect.poll(() => kept(F.STUDY_A1)).toBe(1);
      await expect.poll(() => kept(F.STUDY_A2)).toBe(1);

      // The ultrasound's own picture stays with it.
      await show(F.STUDY_CLIP, `${F.STUDY_CLIP}.1`);
      expect(await save()).toBe(F.STUDY_CLIP);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  const thumbs = (page) => page.locator(".thumb-item");
  const savedImages = (page) => page.locator(".thumb-item", { hasText: "Saved Images" });
  const dicomButton = (page) => page.locator("#btn-save-image-dicom");

  test("the viewport saves as a Secondary Capture series that renders and survives a reopen", async ({ page, consoleErrors }) => {
    await open(page, consoleErrors);
    await startOnOpfs(page, FOLDER);
    await expect(dicomButton(page)).toBeVisible();
    await expect(dicomButton(page)).toHaveAttribute("aria-disabled", "false");
    await page.locator("#viewport-grid").click({ position: { x: 20, y: 20 } });
    await expect(savedImages(page)).toHaveCount(0);

    // The PNG button is untouched: it still downloads a PNG.
    const png = page.waitForEvent("download");
    await page.locator("#btn-save-image").click();
    expect((await png).suggestedFilename()).toMatch(/\.png$/);

    await dicomButton(page).click();
    await expect(page.locator("#status-text")).toContainText("Saved 1 object");
    await expect(dicomButton(page)).toHaveAttribute("aria-disabled", "false");
    await expect(savedImages(page)).toHaveCount(1);
    const files = await opfsFiles(page, FOLDER);
    expect(files).toHaveLength(1);
    const json = await readStored(page, FOLDER, files[0]);
    expect(json["00080016"].Value[0]).toBe("1.2.840.10008.5.1.4.1.1.7");
    expect(json["00280002"].Value[0]).toBe(3);
    expect(json["00080064"].Value[0]).toBe("WSD");
    expect(json["00280030"]).toBeUndefined(); // no PixelSpacing: these are screen pixels
    expect(json["00082112"].Value).toHaveLength(1);
    await expect.poll(() => savedImages(page).locator(".series-thumb-media img").first().evaluate((img) => img.complete && img.naturalWidth > 0)).toBe(true); // the thumbnail renders
    await savedImages(page).first().click();
    await expect(page.locator(".viewer-image:visible, .viewer-gpu-canvas:visible").first()).toBeVisible();

    await reload(page);
    await startOnOpfs(page, FOLDER);
    await expect(savedImages(page)).toHaveCount(1);
    expect(await thumbs(page).count()).toBeGreaterThan(1);
  });

  test("a save session that starts after the toolbar painted shows the button then", async ({ page, consoleErrors }) => {
    // DVStudySave.init is held back until the test releases it, so the viewport paints its toolbar with no session.
    await page.addInitScript(() => {
      let real = null;
      let held = null;
      window.__activateSave = () => (held ? real.init(held) : false);
      Object.defineProperty(window, "DVStudySave", {
        configurable: true,
        get: () => real,
        set: (value) => {
          real = value;
          const init = value.init;
          value.init = (args) => {
            held = args;
            window.__activateSave = () => init(held);
            return true;
          };
        },
      });
    });
    await open(page, consoleErrors);
    await startOnOpfs(page, FOLDER);
    await page.locator("#viewport-grid").click({ position: { x: 20, y: 20 } });
    await expect(page.locator("#btn-save-image")).toBeVisible();
    expect(await page.evaluate(() => DVStudySave.isActive())).toBe(false);
    await expect(dicomButton(page)).toBeHidden();
    // The toolbar does not paint again: the session's own refresh has to show the button.
    await page.evaluate(() => {
      for (const c of DV.viewportGrid.controllers) c._showSaveImageDicom = () => {}; // eslint-disable-line no-undef
    });
    expect(await page.evaluate(() => window.__activateSave())).toBe(true);
    await expect(dicomButton(page)).toBeVisible();
    await expect(dicomButton(page)).toHaveAttribute("aria-disabled", "false");
  });

  test("the buttons are aria-disabled while it saves, and a second click does nothing", async ({ page, consoleErrors }) => {
    await open(page, consoleErrors);
    await startOnOpfs(page, FOLDER);
    await page.locator("#viewport-grid").click({ position: { x: 20, y: 20 } });
    const during = await page.evaluate(() => {
      const button = document.getElementById("btn-save-image-dicom");
      button.click();
      button.click(); // a second click while the first runs
      return { saving: DVStudySave.state().saving, aria: button.getAttribute("aria-disabled") };
    });
    expect(during).toEqual({ saving: true, aria: "true" });
    await expect(page.locator("#status-text")).toContainText("Saved 1 object");
    await expect(dicomButton(page)).toHaveAttribute("aria-disabled", "false");
    expect(await opfsFiles(page, FOLDER)).toHaveLength(1);
  });

  test("a sink without sc keeps the button hidden", async ({ page, consoleErrors }) => {
    await open(page, consoleErrors);
    await startOnOpfs(page, FOLDER, { sink: "fails" });
    await page.locator("#viewport-grid").click({ position: { x: 20, y: 20 } });
    await expect(page.locator("#btn-save-image")).toBeVisible();
    await expect(dicomButton(page)).toBeHidden();
    // A narrow toolbar: the hidden button takes no slot in the More menu.
    await page.setViewportSize({ width: 700, height: 800 });
    await expect(page.locator("#btn-save-image-dicom[data-tb-over]")).toHaveCount(0);
  });

  test("a narrow toolbar moves the button into the More menu when the sink has sc", async ({ page, consoleErrors }) => {
    await open(page, consoleErrors);
    await page.setViewportSize({ width: 700, height: 800 });
    await startOnOpfs(page, FOLDER);
    await page.locator("#viewport-grid").click({ position: { x: 20, y: 20 } });
    await expect(dicomButton(page)).toHaveAttribute("data-tb-over", "");
    await page.locator("#btn-toolbar-more").click();
    await expect(dicomButton(page)).toBeVisible();
  });
});

test.describe("write path: report", () => {
  const srThumbs = (page) => rows(page, /Report/).filter({ hasNot: page.locator(".fa-file-pdf") }); // not the study's own "Synthetic report"
  const reportTab = (page) => page.locator("#sidebar-tab-report");

  test("report saves as SR and re-opens in the tab", async ({ page, consoleErrors }) => {
    await open(page, consoleErrors);
    await startOnOpfs(page, FOLDER);
    await addLength(page);
    await expect(badge(page)).toHaveText("1");
    await expect(reportTab(page)).toBeVisible();
    await reportTab(page).click();
    await expect(page.locator("#sidebar-pane-report")).toBeVisible();
    await expect(page.locator("#dv-report-measurements input[type=checkbox]")).toHaveCount(1);
    await expect(page.locator("#dv-report-measurements input[type=checkbox]")).toBeChecked(); // own: ticked
    await page.locator("#dv-report-findings").fill("Two nodules.\n\nNo effusion.");
    await page.locator("#dv-report-impression").fill("Stable.");
    await expect(page.locator("#dv-report-state")).toHaveText("Unsaved changes");
    await expect(badge(page)).toHaveText("2");
    await expect(srThumbs(page)).toHaveCount(0);

    await page.locator("#dv-report-save").click();
    await expect(page.locator("#status-text")).toContainText("Saved 1 object");
    await expect(page.locator("#dv-report-state")).toHaveText(/^Saved \d\d:\d\d by Ana$/);
    await expect(badge(page)).toHaveText("1"); // the length is still unsaved: only the report was saved
    await expect(srThumbs(page)).toHaveCount(1);
    const files = await opfsFiles(page, FOLDER);
    expect(files).toHaveLength(1); // no GSPS
    const json = await readStored(page, FOLDER, files[0]);
    expect(json["00080016"].Value[0]).toBe("1.2.840.10008.5.1.4.1.1.88.33");

    // The viewer's SR display shows it. (The Series tab also holds the thumbnail the helper waits for after the reload.)
    await page.locator("#sidebar-tab-series").click();
    await openFindings(page);
    await srThumbs(page).first().locator(".ol-open").click();
    await expect(page.locator(".viewer-sr:visible").first()).toContainText("No effusion.");

    await reload(page);
    await startOnOpfs(page, FOLDER);
    await reportTab(page).click();
    await expect(page.locator("#dv-report-findings")).toHaveValue("Two nodules.\n\nNo effusion.");
    await expect(page.locator("#dv-report-impression")).toHaveValue("Stable.");
    await expect(page.locator("#dv-report-state")).toHaveText(/^Saved \d\d:\d\d by Ana$/);
    await expect(srThumbs(page)).toHaveCount(1);
  });

  // Two windows of one browser write two texts of one report that don't know of each other: nothing is saved before the
  // reader has seen both and chosen.
  // The save waits, the tab shows the other one, Join both, then it saves.
  test("two texts of the report from two windows: Join both, it saves", async ({ page, context, consoleErrors }) => {
    const second = await context.newPage();
    for (const tab of [page, second]) {
      await open(tab, tab === page ? consoleErrors : { allow() {} });
      await startOnOpfs(tab, FOLDER);
    }
    for (const tab of [page, second]) await reportTab(tab).click();
    const drafted = (text) =>
      page.evaluate((t) => {
        const drafts = Object.keys(localStorage).filter((k) => k.startsWith("dv-draft-v2:"));
        return drafts.some((k) => localStorage.getItem(k).includes(t));
      }, text);
    await page.bringToFront();
    await page.locator("#dv-report-findings").fill("Left lobe clear.");
    await expect.poll(() => drafted("Left lobe clear.")).toBe(true);
    await second.bringToFront();
    await second.locator("#dv-report-findings").fill("Right lobe nodule.");
    await second.locator("#dv-report-save").click();
    await expect(second.locator("#status-text")).toContainText("The report isn't saved: there is another text of it");
    expect(await opfsFiles(second, FOLDER)).toHaveLength(0);
    const other = second.locator("#dv-report-others .report-tab-other");
    await expect(other).toHaveCount(1);
    await expect(other).toContainText("Another unsaved text of your report, from a draft");
    await expect(other).toContainText("Left lobe clear.");
    const shot = process.env.DV_UITEST_SHOT;
    if (shot) await second.locator("#sidebar-pane-report").screenshot({ path: shot });
    await other.getByRole("button", { name: "Join both" }).click();
    await expect(second.locator("#dv-report-others")).toBeHidden();
    await expect(second.locator("#dv-report-findings")).toHaveValue(/Right lobe nodule\.[\s\S]*Left lobe clear\./);
    await second.locator("#dv-report-save").click();
    await expect(second.locator("#status-text")).toContainText("Saved 1 object");
    expect(await opfsFiles(second, FOLDER)).toHaveLength(1);
    await second.close();
  });

  // CodeRabbit 4903411864 (owner ruling): a list over 200 key images keeps every item and the panel says so.
  test("a key image list over 200 is kept whole and the panel says a save is refused until it has at most 200", async ({ page, consoleErrors }) => {
    await open(page, consoleErrors);
    await startOnOpfs(page, FOLDER);
    await openFindings(page);
    await page.locator("#viewport-grid").click({ position: { x: 20, y: 20 } });
    await page.keyboard.press("k");
    await expect(page.locator("#key-images-strip .kis-tile")).toHaveCount(1);
    const count = await page.evaluate(() => {
      const [one] = DV.KeyImages.items();
      DV.KeyImages.setItems(Array.from({ length: 201 }, (_, i) => ({ ...one, id: `r${i}`, frame: i + 1 })));
      return DV.KeyImages.items().length;
    });
    expect(count).toBe(201);
    await expect(page.locator("#key-images-strip .kis-over")).toContainText("201 key images, more than 200");
    await expect(page.locator("#key-images-strip .kis-count")).toHaveText("201");
    await page.evaluate(() => DV.KeyImages.setItems(DV.KeyImages.items().slice(1)));
    await expect(page.locator("#key-images-strip .kis-over")).toBeHidden();
  });

  // The name changes elsewhere (another tab: no refusal possible) while drafts can't be written: the previous user's report
  // and key images are held for them, read-only, never saved as the new user's; Discard held work (confirmed) drops them.
  test("a report and key images held for another user are read-only, and Discard held work drops them", async ({ page, consoleErrors }) => {
    await open(page, consoleErrors);
    await startOnOpfs(page, FOLDER);
    await openFindings(page);
    await page.locator("#viewport-grid").click({ position: { x: 20, y: 20 } });
    await page.keyboard.press("k");
    await expect(page.locator("#key-images-strip .kis-tile")).toHaveCount(1);
    await reportTab(page).click();
    await page.locator("#dv-report-findings").fill("Ana's findings");
    await page.evaluate(() => {
      const set = Storage.prototype.setItem;
      Storage.prototype.setItem = function (k, v) {
        if (String(k).startsWith("dv-draft")) throw new DOMException("full", "QuotaExceededError");
        return set.call(this, k, v);
      };
      set.call(window.localStorage, "dv-identity-name", "Bo");
    });
    await saveButton(page).click();
    await expect(page.locator("#status-text")).toContainText("Not saved: Ana's unsaved key images and report are held");
    expect(await opfsFiles(page, FOLDER)).toHaveLength(0);
    await expect(page.locator("#dv-report-state")).toHaveText("Ana's unsaved report: held, not yours");
    await expect(page.locator("#dv-report-findings")).toHaveJSProperty("readOnly", true);
    await expect(badge(page)).toHaveText("held");

    await openFindings(page);
    await expect(page.locator("#key-images-strip .kis-held")).toContainText("Ana's unsaved key images: held, not yours");
    await expect(page.locator("#key-images-strip .kis-tile.is-held")).toHaveCount(1);
    await expect(page.locator("#key-images-strip .kis-tile.is-stored")).toHaveCount(0);
    await expect(page.locator("#key-images-strip .kis-remove")).toHaveCount(0);
    await page.locator("#viewport-grid").click({ position: { x: 20, y: 20 } });
    await page.keyboard.press("k"); // read-only: not unmarked
    await expect(page.locator("#key-images-strip .kis-tile")).toHaveCount(1);

    await page.evaluate(() => {
      window.__asked = [];
      window.confirm = (text) => {
        window.__asked.push(text);
        return true;
      };
    });
    await page.locator("#key-images-strip .kis-discard-held").click();
    await expect(page.locator("#key-images-strip .kis-tile")).toHaveCount(0);
    await expect(page.locator("#key-images-strip .kis-held")).toBeHidden();
    await reportTab(page).click();
    await page.locator(".report-tab-discard-held").click();
    await expect(page.locator("#dv-report-findings")).toHaveValue("");
    await expect(page.locator("#dv-report-findings")).toHaveJSProperty("readOnly", false);
    await expect(page.locator("#dv-report-state")).toHaveText("");
    await expect(page.locator(".report-tab-discard-held")).toBeHidden();
    await expect(badge(page)).toHaveText("");
    const asked = await page.evaluate(() => window.__asked);
    expect(asked).toHaveLength(2);
    expect(asked[0]).toContain("Discard Ana's unsaved key images?");
    expect(asked[1]).toContain("Discard Ana's unsaved report?");
  });

  test("the measurement list keeps the focused checkbox when it is drawn again (a store change)", async ({ page, consoleErrors }) => {
    await open(page, consoleErrors);
    await startOnOpfs(page, FOLDER);
    const first = await addLength(page);
    await reportTab(page).click();
    const box = page.locator(`#dv-report-measurements input[data-report-measurement="${first.id}"]`);
    await box.focus();
    await expect(box).toBeFocused();
    await addLength(page, { index: 1 }); // the store changes: the list is drawn again
    await expect(page.locator("#dv-report-measurements input[type=checkbox]")).toHaveCount(2);
    await expect(box).toBeFocused();
  });

  test("report with PDF: Also save a PDF adds a Report PDF series that pdf.js draws", async ({ page, consoleErrors }) => {
    const pdfThumbs = (page) => rows(page, /Report/).filter({ has: page.locator(".fa-file-pdf") });
    await open(page, consoleErrors);
    await startOnOpfs(page, FOLDER);
    await addLength(page);
    await reportTab(page).click();
    await expect(page.locator("#dv-report-pdf")).toBeVisible();
    await expect(page.locator("#dv-report-pdf")).not.toBeChecked();
    await page.locator("#dv-report-findings").fill("Two nodules, M\u00fcller \u5c71\u7530.\n\nNo effusion.");
    await page.locator("#dv-report-impression").fill("Stable.");
    await page.locator("#dv-report-pdf").check();
    await page.locator("#dv-report-save").click();
    await expect(page.locator("#status-text")).toContainText("Saved 2 objects");
    await expect(page.locator("#dv-report-state")).toHaveText(/^Saved \d\d:\d\d by Ana$/);
    const files = await opfsFiles(page, FOLDER);
    expect(files).toHaveLength(2);
    const classes = [];
    for (const f of files) classes.push((await readStored(page, FOLDER, f))["00080016"].Value[0]);
    expect(classes.sort()).toEqual(["1.2.840.10008.5.1.4.1.1.104.1", "1.2.840.10008.5.1.4.1.1.88.33"]);
    expect(await dirtyTotal(page)).toBe(1); // the length alone

    await page.locator("#sidebar-tab-series").click();
    await expect(pdfThumbs(page)).toHaveCount(1);
    await openFindings(page);
    await pdfThumbs(page).first().locator(".ol-open").click();
    await expect(page.locator(".viewer-pdf .viewer-pdf-page canvas").first()).toBeVisible({ timeout: 30000 });
    await expect(page.locator(".viewer-pdf-failed")).toHaveCount(0);
    if (process.env.DV_UITEST_SHOT) await page.locator(".viewer-pdf:visible").first().screenshot({ path: process.env.DV_UITEST_SHOT });

    // A later report saved without the PDF hides the old PDF (the file stays).
    await reportTab(page).click();
    await page.locator("#dv-report-pdf").uncheck();
    await page.locator("#dv-report-impression").fill("Stable, unchanged.");
    await page.locator("#dv-report-save").click();
    await expect(page.locator("#status-text")).toContainText("Saved 1 object");
    expect(await opfsFiles(page, FOLDER)).toHaveLength(3);
    await page.locator("#sidebar-tab-series").click();
    await expect(pdfThumbs(page)).toHaveCount(0);
    await expect(srThumbs(page)).toHaveCount(1);
  });

  test("a sink without sr keeps the Report tab hidden", async ({ page, consoleErrors }) => {
    await open(page, consoleErrors);
    await startOnOpfs(page, FOLDER, { sink: "fails" });
    await expect(page.locator("#dv-btn-save")).toBeVisible();
    await expect(reportTab(page)).toBeHidden();
    expect(await page.evaluate(() => DVFindingsPanel.normalizeTab("report"))).toBe("series");
    // The only tab there is: no tabs.
    await expect(page.locator("#sidebar-tabs")).toBeHidden();
  });

  test("the arrow keys go over Series and Report, and wrap", async ({ page, consoleErrors }) => {
    await open(page, consoleErrors);
    await startOnOpfs(page, FOLDER);
    await expect(reportTab(page)).toBeVisible();
    await page.locator("#sidebar-tab-series").click();
    for (const [key, id] of [["ArrowRight", "report"], ["ArrowRight", "series"], ["ArrowLeft", "report"]]) {
      await page.keyboard.press(key);
      await expect(page.locator(`#sidebar-tab-${id}`)).toBeFocused();
      await expect(page.locator(`#sidebar-tab-${id}`)).toHaveAttribute("aria-selected", "true");
      await expect(page.locator(`#sidebar-pane-${id}`)).toBeVisible();
    }
    await page.locator("#sidebar-tab-series").click(); // leave the Series tab remembered
  });
});

// Files picked without a folder open through a FileListProvider with no handle, so the page's sink is a DownloadSink: Save
// downloads a zip, and the zip re-opens together with the source files (the FileListProvider reads an archive among the picks).
test.describe("write path: DownloadSink", () => {
  const koThumbs = (page) => rows(page, { kind: "key-images" });
  const sourceFiles = () => {
    const out = [];
    const walk = (dir) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (e.isDirectory()) walk(path.join(dir, e.name));
        else out.push(path.join(dir, e.name));
      }
    };
    walk(path.join(tmp, FOLDER));
    return out;
  };
  // The entry names of a zip: the end-of-central-directory record, then the central directory walked entry by entry.
  function zipEntryNames(buf) {
    let eocd = -1;
    for (let i = buf.length - 22; i >= 0; i -= 1) {
      if (buf.readUInt32LE(i) === 0x06054b50) {
        eocd = i;
        break;
      }
    }
    expect(eocd).toBeGreaterThanOrEqual(0);
    const count = buf.readUInt16LE(eocd + 10);
    let at = buf.readUInt32LE(eocd + 16);
    const out = [];
    for (let n = 0; n < count; n += 1) {
      expect(buf.readUInt32LE(at)).toBe(0x02014b50);
      const nameLen = buf.readUInt16LE(at + 28);
      const extraLen = buf.readUInt16LE(at + 30);
      const commentLen = buf.readUInt16LE(at + 32);
      out.push(buf.toString("utf8", at + 46, at + 46 + nameLen));
      at += 46 + nameLen + extraLen + commentLen;
    }
    return out;
  }
  async function openPicked(page, files) {
    await page.goto(`${WEB()}/${process.env.DV_UITEST_PAGE}`);
    await page.locator("#local-input-files").setInputFiles(files);
    await expect(page.locator("#local-start")).toBeHidden({ timeout: 30000 });
    await expect(page.locator(".thumb-item").first()).toBeVisible({ timeout: 30000 });
  }
  const markKeyImage = async (page) => {
    await page.locator("#viewport-grid").click({ position: { x: 20, y: 20 } });
    await page.keyboard.press("k");
  };

  test("Save as DICOM through the DownloadSink downloads the one object and shows the note", async ({ page, consoleErrors }) => {
    consoleErrors.allow(/LOCAL_UNSUPPORTED_VIDEO|video \(1\.2\.840\.10008\.1\.2\.4\.100\)/);
    await page.addInitScript(() => window.localStorage.setItem("dv-identity-name", "Ana"));
    await openPicked(page, sourceFiles());
    expect(await page.evaluate(() => DcmnormViewer.sink().kind)).toBe("download");
    await expect(page.locator("#btn-save-image-dicom")).toBeVisible();
    await page.locator("#viewport-grid").click({ position: { x: 20, y: 20 } });
    const downloading = page.waitForEvent("download");
    await page.locator("#btn-save-image-dicom").click();
    // One object is a plain .dcm named by its SOP Instance UID (several would be a zip).
    expect((await downloading).suggestedFilename()).toMatch(/^[0-9.]+\.dcm$/);
    await expect(page.locator("#status-text")).toContainText("Downloaded 1 object");
    await expect(page.locator("#dv-save-note")).toContainText("Downloaded");
    await expect(page.locator(".thumb-item", { hasText: "Saved Images" })).toHaveCount(1);
  });

  test("files picked without a folder save as a download and re-open together", async ({ page, consoleErrors }) => {
    consoleErrors.allow(/LOCAL_UNSUPPORTED_VIDEO|video \(1\.2\.840\.10008\.1\.2\.4\.100\)/);
    await page.addInitScript(() => window.localStorage.setItem("dv-identity-name", "Ana"));
    const files = sourceFiles();
    await openPicked(page, files);
    expect(await page.evaluate(() => DcmnormViewer.sink().kind)).toBe("download");

    const prBefore = await prThumbs(page).count();
    const koBefore = await koThumbs(page).count();
    await addLength(page);
    await markKeyImage(page);
    await expect(badge(page)).toHaveText("2");
    const downloading = page.waitForEvent("download");
    await saveButton(page).click();
    const download = await downloading;
    expect(download.suggestedFilename()).toMatch(/^dcmnorm-viewer-\d{8}-\d{6}\.zip$/); // download name is safe
    const zipPath = path.join(tmp, "saved.zip");
    await download.saveAs(zipPath);
    const names = zipEntryNames(fs.readFileSync(zipPath));
    expect(names).toHaveLength(3); // the measurements as a presentation state and a report, the key images
    for (const name of names) expect(name).toMatch(/^dcmnorm-viewer\/[0-9.]+\/[0-9.]+\.dcm$/);

    await expect(page.locator("#status-text")).toContainText("Downloaded 3 objects");
    await expect(prThumbs(page)).toHaveCount(prBefore + 1); // without a reload
    await expect(page.locator("#key-images-strip .kis-tile.is-stored")).toHaveCount(1);
    await expect(koThumbs(page)).toHaveCount(koBefore); // the reader's own is that tile: no line of its own beside it
    expect(await page.evaluate(() => DVStudySave.state().downloaded)).toBe(true);
    await expect(page.locator("#dv-save-note")).toContainText("Downloaded");
    await expect(page.locator("#dv-save-note")).toContainText("add the files to the study folder");
    await page.evaluate(() => DVStudySave.flushDraft());

    // Re-opened without the zip: the draft was kept, so the work is still unsaved.
    await openPicked(page, files);
    await expect(badge(page)).not.toHaveText("");
    expect(Number(await badge(page).textContent())).toBeGreaterThan(0);
    await expect(page.locator("#dv-save-note")).toBeVisible();
    await page.evaluate(() => DVStudySave.flushDraft());

    // Re-opened with the zip among the picks: the downloaded objects are part of the study and the draft clears.
    await openPicked(page, [...files, zipPath]);
    await openFindings(page);
    const rows = page.locator("#findings-measurements .fm-row");
    await expect(rows).toHaveCount(1);
    await expect(rows.locator("button.fm-del")).toHaveCount(1); // own: editable
    await expect(page.locator("#findings-measurements .fm-owner")).toHaveCount(0);
    await expect(page.locator("#key-images-strip .kis-tile")).toHaveCount(1);
    await expect(page.locator("#key-images-strip .kis-tile.is-stored")).toHaveCount(1);
    await expect(badge(page)).toHaveText("");
    expect(await dirtyTotal(page)).toBe(0);
    expect(await page.evaluate(() => DVStudySave.state().downloaded)).toBe(false);
    await expect(page.locator("#dv-save-note")).toBeHidden();
  });
});

// A host's own storage and sink (docs/viewer-host-contract.md section 10): what the sink only queued is in the study at once and
// settles later.
test.describe("write path: what is on its way to the server", () => {
  const ALL = ["gsps", "kos", "sr", "sc", "reg", "pdf", "draft"];
  const note = (page) => page.locator("#dv-save-note");
  const status = (page) => page.locator("#status-text");
  const question = (page) => page.locator("#viewer dialog[open]");
  const inStudy = (page, sop) => page.evaluate((uid) => {
    const { metadata } = DV.studyStore.getEntry(DV.getStudyUid()); // eslint-disable-line no-undef
    return metadata.series.flatMap((s) => s.instances).filter((i) => i.SOPInstanceUID === uid).length;
  }, sop);
  const given = (page) => page.evaluate(() => window.__sink.given.map((o) => o.sopInstanceUid));
  const say = (page, sop, state, error) => page.evaluate(([sopInstanceUid, s, e]) => window.__sink.say({ sopInstanceUid, state: s, ...(e ? { error: e } : {}) }), [sop, state, error]);

  // Without the measurement report: one object for a measurement.
  async function openQueued(page, { onStatus = true, screens = null } = {}) {
    await storagePage(page);
    if (screens) await addStation(page, { screens });
    await page.evaluate(async ([kinds, says, stationed]) => {
      const s = window.__s;
      const drafts = new Map();
      const sink = (window.__sink = {
        drafts, given: [], listeners: new Set(), say: (what) => sink.listeners.forEach((fn) => fn(what)), answer: "queued",
        host: {
          kind: "test", capabilities: new Set(kinds),
          store: async (objects) => {
            sink.given.push(...objects);
            return { stored: [], queued: [], failed: [], [sink.answer]: objects.map((o) => o.sopInstanceUid) };
          },
          saveDraft: async (uid, draft) => void (draft ? drafts.set(uid, JSON.stringify(draft)) : drafts.delete(uid)),
          loadDraft: async (uid) => JSON.parse(drafts.get(uid) || "null"),
        },
      });
      if (says) sink.host.onStatus = (fn) => (sink.listeners.add(fn), () => sink.listeners.delete(fn));
      await s.arrive(s.made.objects.map((o) => o.sop));
      const identity = { current: () => ({ name: "Ana" }) };
      s.begin = () => s.open({ sink: sink.host, stores: { identity }, config: { measurementReport: false }, ...(stationed ? { station: window.__station.host } : {}) });
      await s.begin();
    }, [ALL, onStatus, !!screens]);
    await expect.poll(() => page.evaluate(() => window.__s.level(0))).not.toBeNull();
  }

  test("a queued measurement counts as saved, says \"Saving...\", and settles when the sink says it is stored", async ({ page }) => {
    await openQueued(page);
    await addLength(page);
    await expect(badge(page)).toHaveText("1");
    await saveButton(page).click();
    await expect(note(page)).toHaveText("Saving...");
    await expect(badge(page)).toHaveText("");
    const [sop] = await given(page);
    expect(await inStudy(page, sop)).toBe(1);
    await closeAsksNothing(page);
    expect(await page.evaluate(() => window.__s.session.close())).toBe(true); // nobody is asked: it is safe
    await page.evaluate(() => window.__s.begin());
    await expect(note(page)).toHaveText("Saving...");
    await expect.poll(() => inStudy(page, sop)).toBe(1); // from the draft: the storage doesn't list it
    await expect(note(page)).toHaveText("Saving...");
    await expect(badge(page)).toHaveText("");
    await say(page, sop, "stored");
    await expect(note(page)).toBeHidden();
    await expect.poll(() => page.evaluate(() => window.__sink.drafts.size)).toBe(0);
  });

  test("one that fails later is unsaved again, with the reason, and Save sends the same object", async ({ page }) => {
    await openQueued(page);
    await addLength(page);
    await saveButton(page).click();
    await expect(note(page)).toHaveText("Saving...");
    const [sop] = await given(page);
    await say(page, sop, "failed", "the archive is full");
    await expect(note(page)).toHaveText("Not saved: the archive is full");
    await expect(status(page)).toContainText("the archive is full");
    await expect(badge(page)).toHaveText("1");
    await page.evaluate(() => (window.__sink.answer = "stored"));
    await saveButton(page).click();
    await expect(status(page)).toContainText("Saved 1 object");
    await expect(note(page)).toBeHidden();
    expect(await given(page)).toEqual([sop, sop]);
    expect(await inStudy(page, sop)).toBe(1);
  });

  test("without onStatus it settles when the storage has the object, which is there once", async ({ page }) => {
    await openQueued(page, { onStatus: false });
    await addLength(page);
    await saveButton(page).click();
    await expect(note(page)).toHaveText("Saving...");
    await openFindings(page);
    const row = page.locator("#findings-measurements .fm-row");
    await expect(row).toHaveCount(1);
    const [sop] = await given(page);
    await page.evaluate(async () => {
      const s = window.__s;
      const { bytes, dataset, sopInstanceUid, seriesUid } = window.__sink.given[0];
      const value = (tag) => (dataset && dataset[tag] && dataset[tag].Value ? dataset[tag].Value[0] : undefined);
      s.study.list([{ sop: sopInstanceUid, series: seriesUid, study: s.made.studyUid, sopClass: value("00080016"), transferSyntax: "1.2.840.10008.1.2.1", header: dataset, bytes, size: bytes.length, frames: 1 }], {});
      await s.arrive(sopInstanceUid);
    });
    await expect(note(page)).toBeHidden();
    expect(await inStudy(page, sop)).toBe(1);
    await expect(row).toHaveCount(1);
    await expect(badge(page)).toHaveText("");
  });

  test("closing with unsaved work that a draft keeps doesn't ask, nor does a revoked study, and the draft has the work", async ({ page }) => {
    await openQueued(page);
    await addLength(page);
    await expect(badge(page)).toHaveText("1");
    expect(await page.evaluate(() => window.__s.session.close())).toBe(true);
    await expect(page.locator("dialog[open]")).toHaveCount(0);
    expect(await page.evaluate(() => [...window.__sink.drafts.values()].join("").includes("length"))).toBe(true);
    await page.evaluate(() => window.__s.begin());
    await expect(badge(page)).toHaveText("1");
    await page.evaluate(() => window.__s.study.revoke("signed-out"));
    await expect.poll(() => page.evaluate(() => window.__s.closed && window.__s.closed.reason)).toBe("signed-out");
    await expect(page.locator("dialog[open]")).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => [...window.__sink.drafts.values()].join("").includes("length"))).toBe(true);
  });

  test("with two windows the state of saving is in the one that has the top bar", async ({ page, context }) => {
    await openQueued(page, { screens: ["2"] });
    const other = await surfacePage(context, "2");
    await addLength(page);
    await saveButton(page).click();
    await expect(note(page)).toHaveText("Saving...");
    const [sop] = await given(page);
    await say(page, sop, "failed", "the archive is full");
    await expect(note(page)).toHaveText("Not saved: the archive is full");
    await expect(other.locator("#dv-save-group, [data-mirror-of='dv-btn-save']")).toHaveCount(0);
  });

  // What the storage lists of an object that the sink was given.
  const list = (page, n = 0) => page.evaluate(async (index) => {
    const s = window.__s;
    const { bytes, dataset, sopInstanceUid, seriesUid } = window.__sink.given[index];
    s.study.list([{ sop: sopInstanceUid, series: seriesUid, study: s.made.studyUid, sopClass: dataset["00080016"].Value[0], transferSyntax: "1.2.840.10008.1.2.1", header: dataset, bytes, size: bytes.length, frames: 1 }], {});
    await s.arrive(sopInstanceUid);
  }, n);

  test("closed and opened again while the storage lists it: shown as stored, and a later failure brings it back, for good", async ({ page }) => {
    await openQueued(page);
    await addLength(page);
    await saveButton(page).click();
    await expect(note(page)).toHaveText("Saving...");
    const [sop] = await given(page);
    await list(page);
    expect(await page.evaluate(() => window.__s.session.close())).toBe(true);
    await page.evaluate(() => window.__s.begin());
    await expect.poll(() => inStudy(page, sop)).toBe(1);
    await expect(note(page)).toBeHidden();
    await expect(badge(page)).toHaveText("");
    await say(page, sop, "failed", "the archive is full");
    await expect(note(page)).toHaveText("Not saved: the archive is full");
    await expect(badge(page)).toHaveText("1");
    expect(await page.evaluate(() => window.__s.session.close({ ask: false }))).toBe(true);
    await page.evaluate(() => window.__s.begin());
    await expect(note(page)).toHaveText("Not saved: the archive is full");
    await expect(badge(page)).toHaveText("1");
    await saveButton(page).click();
    await expect.poll(() => given(page)).toEqual([sop, sop]);
    await say(page, sop, "stored");
    await expect(note(page)).toBeHidden();
    await expect.poll(() => page.evaluate(() => window.__sink.drafts.size)).toBe(0);
  });

  test("the computer's clock goes back between \"queued\" and \"failed\": it stays unsaved, and closing keeps it in the draft", async ({ page }) => {
    await openQueued(page);
    await addLength(page);
    await saveButton(page).click();
    await expect(note(page)).toHaveText("Saving...");
    const [sop] = await given(page);
    await expect.poll(() => page.evaluate(() => [...window.__sink.drafts.values()].join(""))).toContain('"state":"queued"');
    await page.evaluate(() => {
      const { now } = Date;
      Date.now = () => now.call(Date) - 3000;
    });
    await say(page, sop, "failed", "the archive is full");
    await expect(note(page)).toHaveText("Not saved: the archive is full");
    await page.evaluate(async () => {
      for (let i = 0; i < 3; i += 1) await DVStudySave.flushDraft();
    });
    await expect(note(page)).toHaveText("Not saved: the archive is full");
    await expect(badge(page)).toHaveText("1");
    expect(await page.evaluate(() => [...window.__sink.drafts.values()].join(""))).toContain('"state":"failed"');
    expect(await page.evaluate(() => window.__s.session.close())).toBe(true);
    await expect(page.locator("dialog[open]")).toHaveCount(0);
    await page.evaluate(() => window.__s.begin());
    await expect(note(page)).toHaveText("Not saved: the archive is full");
    await expect(badge(page)).toHaveText("1");
  });

  test("files opened from disk: a discarded image leaves the study and the pane that shows it, also after reopening", async ({ page, consoleErrors }) => {
    await open(page, consoleErrors);
    await page.evaluate(() => {
      const drafts = new Map();
      window.__queueing = {
        kind: "test", capabilities: new Set(["gsps", "sc"]), sent: [], say: null,
        async store(objects) {
          this.sent.push(...objects.map((o) => o.sopInstanceUid));
          return { stored: [], queued: objects.map((o) => o.sopInstanceUid), failed: [] };
        },
        onStatus(fn) { this.say = fn; return () => {}; },
        saveDraft: async (uid, draft) => void (draft ? drafts.set(uid, JSON.stringify(draft)) : drafts.delete(uid)),
        loadDraft: async (uid) => JSON.parse(drafts.get(uid) || "null"),
      };
      window.__begin = async (name) => {
        const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle(name);
        window.__session = await window.DcmnormViewer.start({ provider: new window.DVProviders.DirectoryProvider(dir), sink: window.__queueing });
      };
    });
    const saved = page.locator(".thumb-item", { hasText: "Saved Images" });
    const picture = page.locator(".viewer-image:visible, .viewer-gpu-canvas:visible").first();
    await page.evaluate((name) => window.__begin(name), FOLDER);
    await expect(picture).toBeVisible({ timeout: 30000 });
    await page.locator("#viewport-grid").click({ position: { x: 20, y: 20 } });
    await page.locator("#btn-save-image-dicom").click();
    await expect(saved).toHaveCount(1);
    await page.evaluate(() => window.__queueing.say({ sopInstanceUid: window.__queueing.sent[0], state: "failed", error: "full" }));
    await page.evaluate(() => DVStudySave.flushDraft());
    await page.evaluate(() => window.__session.close({ ask: false }));
    await page.evaluate((name) => window.__begin(name), FOLDER);
    await expect(note(page)).toHaveText("Not saved: full");
    await expect(saved).toHaveCount(1);
    await saved.click();
    await expect(picture).toBeVisible();
    await page.locator("#dv-save-toggle").click();
    page.once("dialog", (dialog) => dialog.accept());
    await page.locator("#dv-save-discard").click();
    await expect(status(page)).toContainText("Discarded 1 object");
    await expect(saved).toHaveCount(0);
    // The pane goes on: another series opens in it.
    await page.locator(".thumb-item").first().click();
    await expect(picture).toBeVisible();
    await expect(badge(page)).toHaveText("");
  });

  test("an image closed while store() has it is kept, comes back as failed, and can be discarded", async ({ page }) => {
    await openQueued(page);
    await page.evaluate(() => {
      const { store } = window.__sink.host;
      window.__sink.host.store = async (objects) => {
        const answer = await store(objects);
        await new Promise((resolve) => (window.__sink.open = resolve));
        return answer;
      };
    });
    await page.locator("#viewport-grid").click({ position: { x: 20, y: 20 } });
    await page.locator("#btn-save-image-dicom").click();
    await expect.poll(() => given(page)).toHaveLength(1);
    const [sop] = await given(page);
    expect(await page.evaluate(() => [...window.__sink.drafts.values()].join(""))).toContain(sop);
    const closing = page.evaluate(() => window.__s.session.close());
    await expect(question(page)).toContainText("Your work is being saved.");
    await question(page).getByRole("button", { name: /close/i }).click();
    expect(await closing).toBe(true);
    await page.evaluate(() => window.__sink.open());
    await expect.poll(() => page.evaluate(() => [...window.__sink.drafts.values()].join(""))).toContain('"state":"queued"');
    await say(page, sop, "failed", "the archive is full");
    await expect.poll(() => page.evaluate(() => [...window.__sink.drafts.values()].join(""))).toContain('"state":"failed"');
    await page.evaluate(() => window.__s.begin());
    await expect(note(page)).toHaveText("Not saved: the archive is full");
    await expect.poll(() => inStudy(page, sop)).toBe(1);
    const saved = page.locator(".thumb-item", { hasText: "Saved Images" });
    await expect(saved).toHaveCount(1);
    await saved.click();
    const discard = page.locator("#dv-save-discard");
    await page.locator("#dv-save-toggle").click();
    await expect(discard).toHaveText(/^Discard 1 object that could not be stored/);
    const asked = [];
    page.once("dialog", (dialog) => (asked.push(dialog.message()), dialog.dismiss()));
    await discard.click();
    expect(asked[0]).toMatch(/can't be brought back/);
    await expect(badge(page)).toHaveText("1");
    await page.locator("#dv-save-toggle").click();
    page.once("dialog", (dialog) => dialog.accept());
    await discard.click();
    await expect(status(page)).toContainText("Discarded 1 object");
    await expect(note(page)).toBeHidden();
    await expect(badge(page)).toHaveText("");
    await expect.poll(() => inStudy(page, sop)).toBe(0);
    await expect(saved).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => window.__sink.drafts.size)).toBe(0);
    expect(await page.evaluate(() => window.__s.session.close())).toBe(true);
  });

  test("two tabs on one study: the draft they share has the work of both, and what each was told", async ({ page, context }) => {
    const second = await context.newPage();
    const pages = [page, second];
    for (const tab of pages) {
      await openQueued(tab);
      await tab.evaluate(async () => {
        const shared = DVSinks.localDrafts(); // eslint-disable-line no-undef
        Object.assign(window.__sink.host, { saveDraft: shared.saveDraft, loadDraft: shared.loadDraft });
        await window.__s.session.close({ ask: false });
        await window.__s.begin();
      });
      await expect.poll(() => tab.evaluate(() => window.__s.level(0))).not.toBeNull();
    }
    const outbox = () => page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith("dv-draft-v2:")).flatMap((k) => Object.values(JSON.parse(localStorage.getItem(k)).users))
      .flatMap((entry) => entry.outbox || []).map((item) => [item.sop, item.state, !!item.bytes]));
    const sops = [];
    for (const tab of pages) {
      await tab.bringToFront();
      await addLength(tab);
      await saveButton(tab).click();
      await expect(note(tab)).toHaveText("Saving...");
      sops.push((await given(tab))[0]);
    }
    await expect.poll(outbox).toEqual(expect.arrayContaining(sops.map((sop) => [sop, "queued", true])));
    expect(await outbox()).toHaveLength(2);
    // The second tab hears what became of its own, the first one only of its own: the draft has both words.
    await say(second, sops[1], "failed", "the archive is full");
    await expect(badge(second)).toHaveText("1");
    await say(page, sops[0], "stored");
    await expect(note(page)).toBeHidden();
    await expect.poll(outbox).toEqual([[sops[1], "failed", true]]);
    // The first tab goes; the second one is left without a close, and opened again.
    expect(await page.evaluate(() => window.__s.session.close())).toBe(true);
    await second.close();
    await page.evaluate(() => window.__s.begin());
    await expect(note(page)).toHaveText("Not saved: the archive is full");
    await expect(badge(page)).toHaveText("1");
    await saveButton(page).click();
    await expect.poll(() => given(page)).toEqual([sops[0], sops[1]]);
    await say(page, sops[1], "stored");
    await expect(note(page)).toBeHidden();
    await expect.poll(outbox).toEqual([]);
  });
});

// What a saved measurement reads now, beside the text that was saved for it. A PET region, as its SUV is by the weight in the
// header of now, saved through a host's sink and opened as the presentation state that it became.
test.describe("write path: a saved text that isn't true any more", () => {
  const weigh = (kg) => ({ "00101030": { vr: "DS", Value: [String(kg)] } });
  // `before`: the save writes the text as the viewer did before it wrote the unit and the SUV.
  // `later`: the object has a measurement of a later viewer's on the same image too. `moved`: what it draws of the region
  // isn't where the region is.
  async function savedRegion(page, { before = false, later = false, moved = false } = {}) {
    await storagePage(page);
    await page.evaluate(async (weight) => {
      const s = window.__s;
      const one = (vr, value) => ({ vr, Value: [value] });
      const series = s.synthetic.uid(1, 4);
      const image = s.synthetic.syntheticImage({ study: s.made.studyUid, series, sop: `${series}.1`, number: 1, seriesNumber: 4, levels: [200] });
      s.pet = s.variant(image, {
        ...weight,
        "00080060": one("CS", "PT"), "00541001": one("CS", "BQML"), "00541102": one("CS", "ADMIN"),
        "00540016": { vr: "SQ", Value: [{ "00181074": one("DS", "1000000") }] },
      });
      s.study.list([s.pet], {});
      await s.arrive([...s.made.objects.map((o) => o.sop), s.pet.sop]);
      s.given = [];
      const sink = {
        kind: "test", capabilities: new Set(["gsps"]), saveDraft: async () => {}, loadDraft: async () => null,
        store: async (objects) => (s.given.push(...objects), { stored: objects.map((o) => o.sopInstanceUid), failed: [] }),
      };
      await s.open({ sink, stores: { identity: { current: () => ({ name: "Ana" }) } } });
      s.show = async (is) => {
        const { DV } = globalThis;
        const entry = DV.studyStore.getEntry(s.made.studyUid);
        await DV.viewportGrid.activateSeriesInPane(0, s.made.studyUid, entry.seriesList.findIndex(is));
      };
      await s.show((of) => of.seriesInstanceUID === series);
      const metadata = globalThis.DV.findInstanceMetadataInStudy(globalThis.DV.studyStore.getEntry(s.pet.study).metadata, series, s.pet.sop);
      s.store = globalThis.DV.studyStore.getMeasurementStore();
      s.region = s.store.add({
        type: "rect", space: "image", studyUid: s.pet.study, seriesUid: series, sopUid: s.pet.sop, sopClass: s.pet.sopClass, frameIndex: 0, frameCount: 1,
        modality: "PT", points: [[2, 2], [6, 6]], cal: globalThis.DVMeasurements.resolveCalibration(metadata), stats: null, statsState: null,
      }).id;
    }, weigh(50));
    const pane = page.locator("#viewer .viewport-pane").first();
    await expect(pane).toHaveAttribute("data-picture", /^(full|reduced)$/);
    await page.evaluate(() => globalThis.DV.viewportGrid.activeController._renderMeasurements());
    await expect(pane).toContainText(/Mean [\d.]+ SUVbw/);
    const mean = await page.evaluate(() => globalThis.DVMeasurements.statisticsOf(window.__s.store.get(window.__s.region)).mean);
    await page.evaluate(async ({ isOld, isLater, isMoved }) => {
      const M = globalThis.DVMeasurements;
      const O = globalThis.DVObjects;
      const { planMeasurementGsps } = O;
      O.planMeasurementGsps = (given) => {
        const made = planMeasurementGsps(given);
        for (const { dataset } of made.objects) {
          const [item] = dataset["00700001"].Value;
          const [text] = item["00700008"].Value;
          const json = JSON.parse(dataset["00992010"].Value[0]);
          if (isLater) {
            json.measurements.push({ ...json.measurements[0], id: "later", type: "later" });
            item["00700008"].Value.push({ ...text, "00700006": { vr: "ST", Value: ["of a later one"] } });
            dataset["00992010"].Value[0] = JSON.stringify(json);
          }
          if (isMoved) item["00700009"].Value[0]["00700022"].Value[0] += 1;
        }
        return made;
      };
      const { describe } = M;
      if (isOld) M.describe = (r, header) => ({ ...describe(r, header), short: `${describe(r, header).short.split(", mean")[0]}, mean ${r.stats.mean.toFixed(1)}` });
      await globalThis.DVStudySave.save();
      M.describe = describe;
      O.planMeasurementGsps = planMeasurementGsps;
    }, { isOld: before, isLater: later, isMoved: moved });
    return { pane, mean };
  }
  const openSaved = (page) => page.evaluate(() => window.__s.show((of) => of.modality === "PR"));
  const stated = (page) => page.locator("#viewer .viewport-pane").first().locator(".viewer-pr-annotations > *");
  const savedTexts = (page) => page.evaluate(() => window.__s.given.map((o) => o.dataset["00700001"].Value[0]["00700008"].Value[0]["00700006"].Value[0]));

  test("a corrected weight: the saved object's pane has the new value, and the region is to be saved again", async ({ page }) => {
    const { pane, mean } = await savedRegion(page);
    await expect(badge(page)).toHaveText("");
    const { made, content } = await page.evaluate(() => ({
      made: JSON.parse(window.__s.given[0].dataset["00992010"].Value[0]).measurements[0].made,
      content: window.__s.study.snapshot().instances.find((i) => i.sop === window.__s.pet.sop).content,
    }));
    expect(made).toEqual({ factor: 0.05, unit: "SUVbw", content });
    expect(content).toBeTruthy();
    await openSaved(page);
    await expect(pane).toContainText(`Mean ${mean.toFixed(2)} SUVbw`);
    await expect(stated(page)).toHaveCount(0);
    await expect(badge(page)).toHaveText("");
    await page.evaluate((weight) => {
      const s = window.__s;
      s.study.header(s.pet.sop, { ...s.pet.header, ...weight });
    }, weigh(100));
    await expect(pane).toContainText(`Mean ${(2 * mean).toFixed(2)} SUVbw`);
    await expect(pane).not.toContainText(`mean ${mean.toFixed(2)}`, { ignoreCase: true });
    await expect(badge(page)).toHaveText("1");
    await saveButton(page).click();
    await expect(badge(page)).toHaveText("");
    expect((await savedTexts(page)).map((text) => text.split("mean ")[1])).toEqual([`${mean.toFixed(2)} SUVbw`, `${(2 * mean).toFixed(2)} SUVbw`]);
    expect(await page.evaluate(() => window.__s.store.list({}).length)).toBe(1);
  });

  const correct = (page, kg) => page.evaluate((weight) => {
    const s = window.__s;
    s.study.header(s.pet.sop, { ...s.pet.header, ...weight });
  }, weigh(kg));
  // Said in the menu of the pane's icons, not over the image.
  const asSaved = (page) => page.evaluate(() => globalThis.DV.viewportGrid.controllers[0].presentationStateNotes().lines.includes("Values as saved. The measurement list has the values of now."));

  test("beside a measurement that can't be read back the region still reads as the list, only the other one is as it was written", async ({ page }) => {
    const { pane, mean } = await savedRegion(page, { later: true });
    await openSaved(page);
    await expect(stated(page)).toHaveText(["of a later one"]);
    await correct(page, 100);
    await expect(pane).toContainText(`Mean ${(2 * mean).toFixed(2)} SUVbw`);
    await expect(pane).not.toContainText(`mean ${mean.toFixed(2)}`, { ignoreCase: true });
    await expect(stated(page)).toHaveText(["of a later one"]);
    await expect.poll(() => asSaved(page)).toBe(false);
    await expect(badge(page)).toHaveText("1");
  });

  for (const [what, change] of [
    ["replaced", (s) => s.study.replace(s.variant(s.synthetic.syntheticImage({ study: s.pet.study, series: s.pet.series, sop: s.pet.sop, number: 1, seriesNumber: 4, levels: [400] }), s.pet.header))],
    ["of a corrected weight", (s) => s.study.header(s.pet.sop, { ...s.pet.header, "00101030": { vr: "DS", Value: ["100"] } })],
  ]) {
    test(`an image ${what} while it isn't shown: a save of another measurement leaves the old number out`, async ({ page }) => {
      const { mean } = await savedRegion(page);
      await page.evaluate(() => window.__s.show((of) => of.modality === "CT"));
      // As after opening the study anew: no numbers until the image is shown.
      await page.evaluate(() => window.__s.store.update(window.__s.region, { stats: null, statsSig: null, statsState: null }, { silent: true }));
      const drafted = () => page.evaluate(() => globalThis.DVMeasurementSave.workspaceRecords().find((m) => m.id === window.__s.region).label);
      expect(await drafted()).toContain(`mean ${mean.toFixed(2)} SUVbw`);
      await page.evaluate(`(${change})(window.__s)`);
      await expect.poll(drafted).not.toContain("mean");
      // Nor does it come back once the new image was seen, with numbers that aren't exact.
      await page.evaluate(() => window.__s.store.update(window.__s.region, { outdated: false }, { silent: true }));
      expect(await drafted()).not.toContain("mean");
      await expect(badge(page)).toHaveText("");
      await page.evaluate(() => {
        const { store, region } = window.__s;
        const { id, gsps, told, ...record } = store.get(region);
        store.add({ ...record, type: "length", points: [[1, 1], [9, 1]] });
      });
      await expect(badge(page)).toHaveText("1");
      await saveButton(page).click();
      await expect(badge(page)).toHaveText("");
      const texts = await page.evaluate(() => JSON.parse(window.__s.given.at(-1).dataset["00992010"].Value[0]).measurements.map((m) => m.label));
      expect(texts).toHaveLength(2);
      for (const text of texts) expect(text).not.toContain("mean");
    });
  }

  test("where an object's measurements can't be told apart the pane says that its values are as saved", async ({ page }) => {
    const { pane, mean } = await savedRegion(page, { later: true, moved: true });
    await openSaved(page);
    await correct(page, 100);
    await expect.poll(() => asSaved(page)).toBe(true);
    await expect(pane).toContainText(`mean ${mean.toFixed(2)} SUVbw`);
    await expect(pane).not.toContainText(`mean ${(2 * mean).toFixed(2)}`, { ignoreCase: true });
    await page.evaluate(() => window.__s.show((of) => of.modality === "PET" || of.modality === "PT"));
    await expect.poll(() => asSaved(page)).toBe(false);
    await expect(pane).toContainText(`Mean ${(2 * mean).toFixed(2)} SUVbw`);
  });

  test("an object from before the unit was written: the pane reads as the list, and it is to be saved again", async ({ page }) => {
    const { pane, mean } = await savedRegion(page, { before: true });
    expect(await savedTexts(page)).toEqual([expect.stringMatching(/mean [\d.]+$/)]);
    await openSaved(page);
    await expect(pane).toContainText(`Mean ${mean.toFixed(2)} SUVbw`);
    await expect(stated(page)).toHaveCount(0);
    await expect(badge(page)).toHaveText("1");
    // Of a lossy image nothing can be told; once the numbers are exact it is said, though nobody edited anything.
    const exact = (is) => page.evaluate((isExact) => {
      const { store, region } = window.__s;
      store.update(region, { stats: { ...store.get(region).stats, approximate: !isExact } }, { silent: true });
    }, is);
    await exact(false);
    await expect(badge(page)).toHaveText("");
    await exact(true);
    await expect(badge(page)).toHaveText("1");
    await saveButton(page).click();
    await expect(badge(page)).toHaveText("");
    expect((await savedTexts(page)).at(-1)).toContain(`mean ${mean.toFixed(2)} SUVbw`);
  });

  test("in the saved object's pane a region that is edited or deleted doesn't come back as it was saved; another program's object is drawn as it was written", async ({ page }) => {
    const { pane } = await savedRegion(page);
    await openSaved(page);
    await expect(pane).toContainText("SUVbw");
    const lines = () => pane.locator("svg text", { hasText: /mean/i }).count();
    expect(await lines()).toBe(1);
    await page.evaluate(() => window.__s.store.update(window.__s.region, { points: [[2, 2], [7, 7]], geom: 2 }));
    await page.evaluate(() => globalThis.DV.viewportGrid.activeController._renderMeasurements());
    await expect(pane).toContainText("SUVbw");
    expect(await lines()).toBe(1);
    await expect(stated(page)).toHaveCount(0);
    await page.evaluate(() => window.__s.store.remove(window.__s.region));
    await page.evaluate(() => globalThis.DV.viewportGrid.activeController.renderCurrentSeriesImage());
    await expect(stated(page)).toHaveCount(0);

    await page.evaluate(async () => {
      const s = window.__s;
      const one = (vr, ...Value) => ({ vr, Value });
      const other = s.presentation(1, 160, [s.pet]);
      const text = { "00700003": one("CS", "PIXEL"), "00700006": one("ST", "mean 50.0") };
      const at = (...list) => ({ vr: "FL", Value: list });
      const floats = ({ Value }) => ({ vr: "FL", bytes: new Uint8Array(new Float32Array(Value).buffer) });
      const box = { "00700010": at(1, 1), "00700011": at(9, 4) };
      const image = { "00081150": one("UI", s.pet.sopClass), "00081155": one("UI", s.pet.sop) };
      const withText = (place) => ({ ...other.header, "00700001": { vr: "SQ", Value: [{ "00700002": one("CS", "A"), "00081140": { vr: "SQ", Value: [image] }, "00700008": { vr: "SQ", Value: [{ ...text, ...place }] } }] } });
      other.bytes = s.synthetic.part10(withText({ "00700010": floats(box["00700010"]), "00700011": floats(box["00700011"]) }));
      other.header = withText(box);
      other.size = other.bytes.length;
      s.study.list([other], {});
      await s.arrive(other.sop);
      s.other = other.series;
    });
    await expect.poll(() => page.evaluate(() => globalThis.DV.studyStore.getEntry(window.__s.made.studyUid).seriesList.some((of) => of.seriesInstanceUID === window.__s.other))).toBe(true);
    await page.evaluate(() => window.__s.show((of) => of.seriesInstanceUID === window.__s.other));
    await expect(stated(page)).toHaveText(["mean 50.0"]);
  });
});

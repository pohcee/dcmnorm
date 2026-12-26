const path = require("node:path");
const { test, expect } = require("./fixtures");
const { hostPage } = require("./host-page");

// Three PET/CTs of one patient on one screen (now, the prior and the baseline; the bodies of registration-fixtures.mjs), and the
// prior's PET fused over today's CT, which lay otherwise and in another frame of reference: arranged by the reader, saved as a
// protocol, and hung again.

const THREE = { now: "1.2.826.0.1.3680043.10.1512.53", prior: "1.2.826.0.1.3680043.10.1512.52", baseline: "1.2.826.0.1.3680043.10.1512.51" };
let files;
test.beforeAll(async () => {
  const F = await import(path.join(__dirname, "../fixtures.mjs"));
  const R = await import(path.join(__dirname, "../registration-fixtures.mjs"));
  const wasm = await F.loadWasm();
  files = { E: [] };
  for (const [key, date, seen] of [["now", "20260901", R.IDENTITY], ["prior", "20250901", R.transform([0, 0, 4], [9, -7, 12])], ["baseline", "20200901", R.transform([0, 0, -3], [-6, 5, -10])]]) {
    for (const [seriesNumber, modality, grid] of [[2, "CT", { cols: 96, rows: 78, slices: 68, spacing: 4, step: 4 }], [3, "PT", { cols: 64, rows: 52, slices: 55, spacing: 6, step: 5 }]]) {
      const volume = R.bodyVolume(modality, { ...grid, centre: [0, 10, 60] }, seen);
      const more = [{ tag: 0x00180050, vr: "DS", value: String(grid.step) }, ...(modality === "PT" ? [{ tag: 0x00541001, vr: "CS", value: "GML" }, { tag: 0x00541006, vr: "CS", value: "BW" }] : [])];
      for (const f of R.bodyFiles(wasm, { volume, study: THREE[key], series: `${THREE[key]}.${seriesNumber}`, date, seriesNumber, patientId: "SYN-E", patientName: "SYNTHETIC^ECHO", more })) {
        files.E.push({ path: `${key}/${seriesNumber}/${f.path}`, base64: Buffer.from(f.bytes).toString("base64") });
      }
    }
  }
});

const $ = (page, selector) => page.locator(`#viewer ${selector}`);
// A registration has an hour instead of the product's 20 s: how fast the machine is says nothing about the answer.
const unhurried = () => {
  window.Worker = class extends window.Worker {
    postMessage(message, ...rest) {
      super.postMessage(message && message.op === "register" ? { timeLimitMs: 3600000, ...message } : message, ...rest);
    }
  };
};
async function open(page, studyUid) {
  await hostPage(page, { files });
  await page.evaluate(async (uid) => {
    const { load } = await import(window.__host.module);
    await load(document.body);
    const source = globalThis.DVStudySource.wasm({ provider: await window.__host.provider("E") });
    return window.__host.open({ source, studyUid: uid });
  }, studyUid);
}
const menu = async (page, text) => {
  await $(page, "#btn-protocol-select button").first().click();
  await $(page, "#protocol-select-menu").getByText(text).click();
};
// For each pane "now CT + prior PT aligned": its study and series, and those of its overlay with what is drawn of it.
const shown = (page) => page.evaluate((uids) => globalThis.DV.viewportGrid.controllers.map((c) => {
  const nameOf = (entry) => Object.keys(uids).find((key) => uids[key] === entry.studyInstanceUID);
  if (!c.studyEntry) return "-";
  const over = c._fusion && c._fusion.overlay;
  return `${nameOf(c.studyEntry)} ${c.selectedSeries.modality}${over ? ` + ${nameOf(over.studyEntry)} ${over.seriesInfo.modality} ${over.state === "ready" && c._fusion.isAligned() ? "aligned" : "hidden"}` : ""}`;
}), THREE);

const ARRANGED = ["now CT + prior PT aligned", "prior CT", "baseline CT", "-", "-", "-"];

test("current, prior and baseline, with the prior's PET over today's CT, are saved and hung again", async ({ page }) => {
  test.setTimeout(180000);
  await page.addInitScript(unhurried);
  await open(page, THREE.now);
  await expect.poll(() => shown(page), { timeout: 30000 }).toContain("now CT");
  await page.evaluate(async (uids) => {
    const { DV } = globalThis;
    const { viewportGrid: grid, studyStore } = DV;
    grid.setLayout("2x3", { autoFill: false });
    for (const [i, key] of ["now", "prior", "baseline"].entries()) {
      const entry = await studyStore.getOrLoadStudy(uids[key]);
      await grid.activateSeriesInPane(i, uids[key], entry.seriesList.findIndex((s) => s.modality === "CT"));
    }
    grid.setLinkEnabled(true);
  }, THREE);
  // The viewer registers the studies by itself.
  const fuse = () => page.evaluate(async (uids) => {
    const { DV } = globalThis;
    const prior = await DV.studyStore.getOrLoadStudy(uids.prior);
    const pet = prior.seriesList.find((s) => s.modality === "PT");
    const fusion = DV.PaneFusion.for(DV.viewportGrid.controllers[0]);
    const transform = fusion._transformFor(prior, pet);
    return !!transform && !transform.unconfirmed && fusion.startOverlay(prior, pet);
  }, THREE);
  await expect.poll(fuse, { timeout: 60000 }).toBe(true);
  expect(await shown(page)).toEqual(ARRANGED);

  await menu(page, "Save current layout as my protocol");
  const dialog = page.locator("#hp-save-modal");
  await expect(dialog.locator(".hp-save-study legend")).toHaveText(["1. One study that fits", "2. And an earlier study like the first", "3. And an earlier study like the first"]);
  await expect(dialog.locator(".hp-save-prior").nth(0)).toHaveValue("1");
  await expect(dialog.locator(".hp-save-prior").nth(1)).toHaveValue("oldest");
  await expect(dialog.locator(".hp-save-words").first()).toContainText("fused with PT of study 2");
  await expect(dialog.locator(".hp-save-problem:not([hidden])")).toHaveCount(0);
  // Another place among the priors than the one on the screen: said at the panes it is about.
  await dialog.locator(".hp-save-prior").nth(1).selectOption("3");
  await expect(dialog.locator('[data-pane="3"] .hp-save-problem')).toHaveText("Another study would be taken here");
  await dialog.locator(".hp-save-prior").nth(1).selectOption("oldest");
  await dialog.locator("#hp-save-name").fill("PET follow-up");
  await dialog.locator(".hp-save-ok").click();
  await expect(dialog).toHaveCount(0);
  const [stored] = await page.evaluate(() => window.__host.session.hanging.list().filter((p) => p.scope === "personal"));
  expect(stored.studies).toEqual([{ modalities: ["CT", "PT"] }, { prior: 1 }, { prior: "oldest" }]);
  expect(stored.panes[0].fuse).toMatchObject({ modality: "PT", study: "prior" });
  expect(JSON.stringify(stored)).not.toMatch(/ECHO|SYN-E|1\.2\.826/);

  // By itself, with everything loaded anew: the overlay follows its registration.
  await open(page, THREE.now);
  await expect.poll(() => shown(page), { timeout: 90000 }).toEqual(ARRANGED);
  await expect($(page, ".viewport-grid-2x3")).toHaveCount(1);
});

test("a patient without a baseline: the pane says so when the protocol is asked for", async ({ page }) => {
  await open(page, THREE.prior);
  await page.evaluate(async () => {
    const { session } = window.__host;
    const protocol = { name: "Follow-up", scope: "personal", layout: "1x3", match: { modalities: ["PT"] }, studies: [{ modalities: ["PT"] }, { prior: 1 }, { prior: "oldest" }], auto: true,
      panes: [{ study: "current", modality: "CT" }, { study: "prior", modality: "CT" }, { study: "third", modality: "CT" }] };
    const saved = await globalThis.DVHangingProtocols.createStore().save(protocol);
    await session.hanging.refresh();
    session.layout.applyProtocol(saved.id);
  });
  await expect.poll(() => shown(page), { timeout: 30000 }).toEqual(["prior CT", "baseline CT", "-"]);
  await expect($(page, ".viewport-pane").nth(2)).toContainText("This patient has no further prior study for this pane");
});

const { test, expect } = require("./fixtures");
const { storagePage } = require("./storage-page");

// Only a relevant earlier study is hung as the prior by itself (src/viewer/hanging-controller.js _learn, _chooseAgain, priorNote): what
// its headers say counts too, and one that the reader opened stays. Made-up studies.

// priors: [{ date, said: what the list of studies says, part: Body Part Examined of its images, isPartial: more of it is to come }], study 2 and on.
async function open(page, { said = "XR CHEST", part = "CHEST", priors, protocols = null, accepts, slow = false }) {
  await storagePage(page, { list: false });
  await page.evaluate(async ({ said, part, priors, protocols, accepts, slow }) => {
    const s = window.__s;
    const { synthetic } = s;
    const one = (vr, value) => ({ vr, Value: [value] });
    const study = async (n, date, description, bodyPart, { isLate = false, isPartial = false } = {}) => {
      const studyUid = synthetic.uid(n);
      const image = synthetic.syntheticImage({ study: studyUid, series: synthetic.uid(n, 1), sop: synthetic.uid(n, 1, 1), seriesNumber: 1, seriesDescription: `S${n}`, levels: [30 * n], date, description });
      const objects = [s.variant(image, { "00080060": one("CS", "DX"), "00080020": one("DA", date), "00081030": one("LO", description), ...(bodyPart ? { "00180015": one("CS", bodyPart) } : {}) })];
      const summary = { ...synthetic.summaryOf(studyUid, objects), studyDate: date, studyDescription: description, modalities: ["DX"] };
      const handle = n === 1 ? s.study : s.storage.study(studyUid);
      handle.describe(summary);
      const arrive = async () => {
        handle.list(objects, { listing: isPartial ? "partial" : "complete", summary });
        for (const object of objects) await handle.arrive(object.sop);
      };
      // One more series, of the given body part, and with it the study is whole.
      (s.more ||= {})[n] = async (more) => {
        const last = synthetic.syntheticImage({ study: studyUid, series: synthetic.uid(n, 2), sop: synthetic.uid(n, 2, 1), seriesNumber: 2, seriesDescription: `S${n}b`, levels: [30 * n + 10], date, description });
        const object = s.variant(last, { "00080060": one("CS", "DX"), "00080020": one("DA", date), "00081030": one("LO", description), "00180015": one("CS", more) });
        handle.list([object], { listing: "complete" });
        await handle.arrive(object.sop);
      };
      if (isLate) s.arrive = arrive;
      else await arrive();
      return summary;
    };
    await study(1, "20261101", said, part);
    const rows = [];
    for (const [i, prior] of priors.entries()) rows.push(await study(i + 2, prior.date, prior.said, prior.part, { isLate: slow && i === 0, isPartial: prior.isPartial }));
    s.storage.relate(synthetic.uid(1), Promise.resolve(rows));
    let kept = protocols;
    const stores = protocols && { protocols: {
      ...(accepts ? { accepts } : {}),
      list: async () => kept,
      create: async (p) => (kept = [...kept, { ...p, id: `made-${kept.length}`, version: 1 }]).at(-1),
      update: async (id, p) => { kept = kept.map((held) => (held.id === id ? { ...JSON.parse(JSON.stringify(p)), id } : held)); return kept.find((held) => held.id === id); },
      remove: async () => {}, reorder: async () => kept,
    } };
    s.kept = () => kept;
    s.shownPriors = new Set();
    await s.open({ ...(stores ? { stores } : {}) });
  }, { said, part, priors, protocols, accepts, slow });
}
// The layout and each pane's series; every prior that was ever on the screen is noted.
const layout = (page) => page.evaluate(() => {
  const { viewportGrid } = window.DV;
  const names = viewportGrid.controllers.map((c) => (c.isReserved ? "?" : c.selectedSeries ? c.selectedSeries.seriesDescription : ""));
  names.forEach((name) => window.__s.shownPriors.add(name));
  return [viewportGrid.layout, ...names].join(" | ");
});
const pickProtocol = async (page, name) => {
  await page.locator("#btn-protocol-select").click();
  await page.locator("#protocol-select-menu a", { hasText: name }).first().click();
};
const openByHand = (page, n, pane) => page.evaluate(([n, pane]) => window.DV.viewportGrid.activateSeriesInPane(pane, window.__s.synthetic.uid(n), 0), [n, pane]);

test("an older chest is the prior of a chest, not a newer heel; no warning is on it", async ({ page }) => {
  await open(page, { priors: [{ date: "20260901", said: "XR CALCANEUS LEFT", part: "FOOT" }, { date: "20240101", said: "XR CHEST PA", part: "CHEST" }] });
  await expect.poll(() => layout(page)).toBe("1x2 | S1 | S3");
  await expect(page.locator(".hud-prior:not(.hidden)")).toHaveCount(1);
  await expect(page.locator(".hud-prior-unsure")).toHaveCount(0);
});

test("two that the list says nothing of are passed over by their headers, one after the other, and never seen", async ({ page }) => {
  await open(page, { priors: [{ date: "20260901", said: "PORTABLE", part: "KNEE" }, { date: "20260801", said: "PORTABLE", part: "FOOT" }, { date: "20240101", said: "PORTABLE", part: "CHEST" }] });
  await expect.poll(() => layout(page)).toBe("1x2 | S1 | S4");
  expect(await page.evaluate(() => [...window.__s.shownPriors].filter((name) => /^S[23]$/.test(name)))).toEqual([]);
  await expect(page.locator(".hud-prior-unsure")).toHaveCount(0);
});

test("without a relevant one the study has the whole window, and Compare to prior says why", async ({ page }) => {
  await open(page, { said: "XR C-SPINE, L-SPINE", part: "SPINE", priors: [{ date: "20260901", said: "XR CALCANEUS", part: "FOOT" }] });
  await expect.poll(() => layout(page)).toBe("1x1 | S1");
  await pickProtocol(page, "Compare to prior");
  await expect(page.locator("#status-text")).toContainText("No relevant prior study to compare");
});

test("one whose body part nobody can tell is hung with a warning sign that says so", async ({ page }) => {
  await open(page, { priors: [{ date: "20260901", said: "OUTSIDE FILMS", part: "" }] });
  await expect.poll(() => layout(page)).toBe("1x2 | S1 | S2");
  const label = page.locator(".hud-prior:not(.hidden)");
  await expect(label.locator(".hud-prior-unsure")).toBeVisible();
  await expect(label).toHaveAttribute("title", /body part .* is not known/);
  await expect(label).not.toContainText("not known");
  await label.getByRole("button", { name: "May not be a relevant prior" }).focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("#status-text")).toContainText("is not known");
});

test("one that the reader opened by hand stays, whatever comes to be known", async ({ page }) => {
  await open(page, { slow: true, priors: [{ date: "20260901", said: "PORTABLE", part: "KNEE" }, { date: "20240101", said: "XR CALCANEUS", part: "FOOT" }] });
  await expect.poll(() => layout(page)).toBe("1x2 | S1 | ?");
  await openByHand(page, 3, 1);
  await expect.poll(() => layout(page)).toBe("1x2 | S1 | S3");
  await page.evaluate(() => window.__s.arrive());
  await expect.poll(() => page.evaluate(() => !!window.DV.viewportGrid.studyStore.getEntry(window.__s.synthetic.uid(2))?.loaded)).toBe(true);
  await page.waitForTimeout(500);
  expect(await layout(page)).toBe("1x2 | S1 | S3");
});

const more = (page, n, part) => page.evaluate(([n, part]) => window.__s.more[n](part), [n, part]);
const KEEPS = { id: "keeps", name: "Keeps", match: { modalities: ["DX"] }, scope: "personal", enabled: true, auto: true, emptyPanes: "keep", layout: "1x2", panes: [{ study: "current" }, { study: "prior" }], version: 1 };

test("a prior on the screen whose last images show that it is of something else goes, also where empty panes are kept", async ({ page }) => {
  await open(page, { protocols: [KEEPS], accepts: ["emptyPanes", "priors"], priors: [{ date: "20260901", said: "PORTABLE", part: "", isPartial: true }] });
  await expect.poll(() => layout(page)).toBe("1x2 | S1 | S2");
  await expect(page.locator(".hud-prior-unsure")).toBeVisible();
  await more(page, 2, "KNEE");
  await expect.poll(() => layout(page)).toBe("1x2 | S1 | ");
});

test("the warning goes when the last images show that the prior is a relevant one", async ({ page }) => {
  await open(page, { priors: [{ date: "20260901", said: "PORTABLE", part: "", isPartial: true }] });
  await expect.poll(() => layout(page)).toBe("1x2 | S1 | S2");
  await expect(page.locator(".hud-prior-unsure")).toBeVisible();
  await more(page, 2, "CHEST");
  await expect(page.locator(".hud-prior-unsure")).toHaveCount(0);
  expect(await layout(page)).toBe("1x2 | S1 | S2");
});

test("one that was passed over is hung when more of it shows that it is a relevant one", async ({ page }) => {
  await open(page, { priors: [{ date: "20260901", said: "PORTABLE", part: "KNEE" }] });
  await expect.poll(() => layout(page)).toBe("1x1 | S1");
  await more(page, 2, "CHEST");
  await expect.poll(() => layout(page)).toMatch(/^1x2 \| S1 \| S2b?$/);
});

test("of two priors, one that nobody can tell of goes when the other turns out to be relevant", async ({ page }) => {
  const two = { ...KEEPS, layout: "1x3", studies: [{ modalities: ["DX"] }, { prior: 1 }, { prior: 2 }], panes: [{ study: "current" }, { study: "prior" }, { study: "third" }] };
  await open(page, { protocols: [two], accepts: ["emptyPanes", "priors"], slow: true, priors: [{ date: "20260901", said: "PORTABLE", part: "CHEST" }, { date: "20260801", said: "PORTABLE", part: "" }] });
  await expect.poll(() => layout(page)).toBe("1x3 | S1 | ? | S3");
  await page.evaluate(() => window.__s.arrive());
  await expect.poll(() => layout(page)).toMatch(/^1x3 \| S1 \| S2 \| (?!S3)/);
});

test("the reader's protocol says which priors count: saved, changed in the list, and hung by", async ({ page }) => {
  test.slow(); // three dialogs, one after the other
  await open(page, { protocols: [], accepts: ["emptyPanes", "priors"], priors: [{ date: "20260901", said: "XR KNEE", part: "KNEE" }, { date: "20240101", said: "XR CHEST", part: "CHEST" }] });
  await expect.poll(() => layout(page)).toBe("1x2 | S1 | S3");
  await pickProtocol(page, "Save current layout as my protocol");
  const dialog = page.locator("#hp-save-modal");
  await dialog.locator("#hp-save-name").fill("Mine");
  await expect(dialog.locator(".hp-priors-part")).toHaveValue("near");
  await dialog.locator(".hp-priors-part").selectOption("any");
  // The check: the protocol would take the newer knee.
  await expect(dialog.locator(".hp-save-problem").nth(1)).toHaveText("Another study would be taken here");
  await dialog.locator(".hp-save-ok").click();
  await expect(dialog).toHaveCount(0);
  expect((await page.evaluate(() => window.__s.kept()))[0]).toMatchObject({ name: "Mine", priors: { bodyPart: "any" } });
  await pickProtocol(page, "Mine");
  await expect.poll(() => layout(page)).toBe("1x2 | S1 | S2");
  // Until then the dialog itself takes the keyboard once more.
  await page.evaluate(() => { window.__s.isShown = false; window.DV.$(document).one("shown.bs.modal", () => { window.__s.isShown = true; }); });
  await pickProtocol(page, "Manage my protocols");
  const manage = page.locator("#hp-manage-modal");
  await expect.poll(() => page.evaluate(() => window.__s.isShown)).toBe(true);
  await expect(manage.locator(".hp-manage-priors summary")).toHaveText("Prior studies: Any body part");
  await manage.locator(".hp-manage-priors summary").click();
  const choice = manage.locator(".hp-priors-part");
  await expect(choice).toHaveValue("any");
  await expect(manage.locator(".hp-priors-laterality")).toBeDisabled();
  // Every member of `priors`.
  await choice.focus();
  await choice.selectOption("same");
  const stored = () => page.evaluate(() => window.__s.kept()[0].priors);
  await expect.poll(stored).toEqual({ bodyPart: "same" });
  await expect(choice).toBeFocused();
  await manage.locator(".hp-priors-laterality").check();
  await expect.poll(stored).toEqual({ bodyPart: "same", laterality: "any" });
  await manage.locator(".hp-priors-modality").check();
  await expect.poll(stored).toEqual({ bodyPart: "same", laterality: "any", modality: "any" });
  await manage.locator(".hp-priors-unknown").uncheck();
  await expect.poll(stored).toEqual({ bodyPart: "same", laterality: "any", modality: "any", unknown: "hide" });
  await manage.locator(".hp-priors-maxYears").fill("2.5");
  await manage.locator(".hp-priors-maxYears").press("Tab");
  const all = { bodyPart: "same", laterality: "any", modality: "any", unknown: "hide", maxYears: 2.5 };
  await expect.poll(stored).toEqual(all);
  // The same through the API, and as a DICOM file and back.
  const back = await page.evaluate(async (priors) => {
    const { hanging } = window.__s.session;
    const saved = await hanging.saveCurrentAs({ name: "By the API", priors });
    const { protocol, notes } = await hanging.importDicom(await hanging.exportDicom(saved.id));
    return { saved: saved.priors, back: protocol.priors, notes };
  }, all);
  expect(back).toEqual({ saved: all, back: all, notes: [] });
  await page.locator("#hp-manage-modal .modal-footer .btn-default", { hasText: "Close" }).click();
  await expect(manage).toHaveCount(0);
  await pickProtocol(page, "Manage my protocols");
  const mine = manage.locator(".hp-manage-row", { has: page.locator(".hp-manage-name", { hasText: /^Mine$/ }) });
  await mine.locator(".hp-manage-priors summary").click();
  await mine.locator(".hp-priors-laterality").uncheck();
  await mine.locator(".hp-priors-modality").uncheck();
  await mine.locator(".hp-priors-unknown").check();
  await mine.locator(".hp-priors-maxYears").fill("");
  await mine.locator(".hp-priors-maxYears").press("Tab");
  await mine.locator(".hp-priors-part").selectOption("near");
  await expect.poll(() => page.evaluate(() => "priors" in window.__s.kept().find((p) => p.name === "Mine"))).toBe(false);
  await page.locator("#hp-manage-modal .modal-footer .btn-default", { hasText: "Close" }).click();
  await expect(page.locator("#hp-manage-modal")).toHaveCount(0);
  await pickProtocol(page, "Mine");
  await expect.poll(() => layout(page)).toBe("1x2 | S1 | S3");
});

test("a store that doesn't say that it takes priors isn't offered them", async ({ page }) => {
  await open(page, { protocols: [], accepts: ["emptyPanes"], priors: [{ date: "20240101", said: "XR CHEST", part: "CHEST" }] });
  await expect.poll(() => layout(page)).toBe("1x2 | S1 | S2");
  await pickProtocol(page, "Save current layout as my protocol");
  await expect(page.locator("#hp-save-keep-empty")).toBeVisible();
  await expect(page.locator("#hp-save-priors")).toHaveCount(0);
  const refused = await page.evaluate(() => window.__s.session.hanging.saveCurrentAs({ name: "x", priors: { bodyPart: "any" } }).catch((error) => error.message));
  expect(refused).toMatch(/priors/);
});

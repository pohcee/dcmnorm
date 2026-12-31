const { test, expect } = require("./fixtures");
const { storagePage } = require("./storage-page");

// No pane is left blank that a study has nothing for (src/viewer/hanging-controller.js _choose, _reshape): the main grid has as
// many panes as the study fills, what is still looked for keeps its pane, and nothing changes once the reader has done anything.

const MR = ["T1", "T2", "FLAIR"].map((description) => ({ modality: "MR", description }));
const MG = [["R", "CC"], ["L", "CC"], ["R", "MLO"], ["L", "MLO"]].map(([side, view]) => ({ modality: "MG", description: `${side} ${view}`, side, view }));

// Study 1 of `series`, all of it there, and study 2 of `prior`, if any; the patient's other studies are known after `relatedAfter`
// ms, or when __s.found() is called for null.
async function open(page, series, { prior = null, priorListing = "complete", relatedAfter = 0, protocols = null, accepts, options = {} } = {}) {
  await storagePage(page, { list: false });
  await page.evaluate(async ({ series, prior, priorListing, relatedAfter, protocols, accepts, options }) => {
    const s = window.__s;
    const { synthetic } = s;
    const one = (vr, value) => ({ vr, Value: [value] });
    const study = async (n, date, list) => {
      const studyUid = synthetic.uid(n);
      const objects = list.map((of, i) => {
        const image = synthetic.syntheticImage({ study: studyUid, series: synthetic.uid(n, i + 1), sop: synthetic.uid(n, i + 1, 1), seriesNumber: i + 1, seriesDescription: of.description, levels: [40 + 30 * i], date, description: "SYNTHETIC" });
        return s.variant(image, { "00080060": one("CS", of.modality), ...(of.side ? { "00200062": one("CS", of.side), "00185101": one("CS", of.view) } : {}) });
      });
      const summary = { ...synthetic.summaryOf(studyUid, objects), modalities: [list[0].modality] };
      const handle = n === 1 ? s.study : s.storage.study(studyUid);
      handle.describe(summary);
      handle.list(objects, { listing: n === 1 ? "complete" : priorListing, summary });
      for (const object of objects) await handle.arrive(object.sop);
      return summary;
    };
    const current = await study(1, "20261101", series);
    const rows = prior ? [await study(2, "20251101", prior)] : [];
    s.storage.relate(current.studyInstanceUID || synthetic.uid(1), new Promise((resolve) => {
      s.found = () => resolve(rows);
      if (relatedAfter !== null) setTimeout(s.found, relatedAfter);
    }));
    let kept = protocols;
    const stores = protocols && { protocols: {
      ...(accepts ? { accepts } : {}),
      list: async () => kept,
      create: async (p) => (kept = [...kept, { ...p, id: `made-${kept.length}`, version: 1 }]).at(-1),
      update: async (id, p) => { kept = kept.map((held) => (held.id === id ? { ...JSON.parse(JSON.stringify(p)), id } : held)); return kept.find((held) => held.id === id); },
      remove: async () => {}, reorder: async () => kept,
    } };
    s.kept = () => kept;
    await s.open({ ...options, ...(stores ? { stores } : {}) });
  }, { series, prior, priorListing, relatedAfter, protocols, accepts, options });
}
const layout = (page) => page.evaluate(() => {
  const { viewportGrid } = window.DV;
  return [viewportGrid.layout, ...viewportGrid.controllers.map((c) => (c.isReserved ? "?" : c.selectedSeries ? c.selectedSeries.seriesDescription : ""))].join(" | ");
});
const pickProtocol = async (page, name) => {
  await page.locator("#btn-protocol-select").click();
  await page.locator("#protocol-select-menu a", { hasText: name }).first().click();
};
const own = (id, words, more = {}) => ({
  id, name: id, scope: "org", enabled: true, auto: true, match: { modalities: ["MR"] }, layout: "2x2", link: false,
  panes: words.map((word) => ({ study: "current", modality: "MR", descriptions: [word] })), ...more,
});

test("an MR of three series without a prior: three panes, all with images", async ({ page }) => {
  await open(page, MR);
  await expect.poll(() => layout(page)).toBe("1x3 | T1 | T2 | FLAIR");
  await expect.poll(() => page.evaluate(() => [0, 1, 2].every((n) => window.__s.level(n) !== null))).toBe(true);
});

test("a mammogram while its prior is looked for: the row for it is kept, goes when there is none, and the images on screen stay", async ({ page }) => {
  await open(page, MG, { relatedAfter: null });
  await expect.poll(() => layout(page)).toBe("2x4 | ? | ? | ? | ? | R CC | L CC | R MLO | L MLO");
  await page.evaluate(() => window.DV.viewportGrid.controllers.forEach((c, i) => (c.testMark = i)));
  await page.evaluate(() => window.__s.found());
  await expect.poll(() => layout(page)).toBe("1x4 | R CC | L CC | R MLO | L MLO");
  expect(await page.evaluate(() => window.DV.viewportGrid.controllers.map((c) => c.testMark))).toEqual([4, 5, 6, 7]);
  await expect.poll(() => page.evaluate(() => [0, 1, 2, 3].every((n) => window.__s.level(n) !== null))).toBe(true);
  await expect(page.locator(".viewport-grid .viewport-pane, .viewport-grid > *")).toHaveCount(4);
});

test("a prior that is found takes its panes", async ({ page }) => {
  await open(page, MG, { prior: MG, relatedAfter: 300 });
  await expect.poll(() => layout(page)).toBe("2x4 | R CC | L CC | R MLO | L MLO | R CC | L CC | R MLO | L MLO");
});

test("once the reader has done something the layout stays", async ({ page }) => {
  await open(page, MG, { relatedAfter: null });
  await expect.poll(() => layout(page)).toBe("2x4 | ? | ? | ? | ? | R CC | L CC | R MLO | L MLO");
  await page.locator("#viewer").press("Escape");
  await page.evaluate(() => window.__s.found());
  await expect.poll(() => layout(page)).toBe("2x4 |  |  |  |  | R CC | L CC | R MLO | L MLO");
  // Chosen from the menu it is hung anew, for what is there.
  await pickProtocol(page, "Mammography");
  await expect.poll(() => layout(page)).toBe("1x4 | R CC | L CC | R MLO | L MLO");
});

test("of two protocols that fit alike the one with more of its series hangs, and one that keeps its empty panes has them", async ({ page }) => {
  await open(page, MR, { protocols: [own("Spine", ["STIR", "T1", "TSE"], { order: 1 }), own("Brain", ["T1", "T2", "FLAIR", "DWI"], { order: 2, emptyPanes: "keep" })] });
  await expect.poll(() => layout(page)).toBe("2x2 | T1 | T2 | FLAIR | ");
  expect(await page.evaluate(() => window.DV.viewportGrid.controllers.length)).toBe(4);
  // The one that gave way is still in the menu.
  await pickProtocol(page, "Spine");
  await expect.poll(() => layout(page)).toBe("1x3 | T2 | T1 | FLAIR");
});

test("saved without a prior on the screen the protocol still has its pane, and the reader may keep empty panes", async ({ page }) => {
  await open(page, MR.slice(0, 2), { protocols: [], accepts: ["emptyPanes"] });
  await expect.poll(() => layout(page)).toBe("1x2 | T1 | T2");
  await pickProtocol(page, "Save current layout as my protocol");
  const dialog = page.locator("#hp-save-modal");
  await expect(dialog.locator(".hp-save-pane")).toHaveCount(3);
  await expect(dialog.locator(".hp-save-words").nth(2)).toHaveText("the prior's series like pane 1 (this patient has no prior)");
  await dialog.locator("#hp-save-name").fill("Mine");
  await dialog.locator("#hp-save-keep-empty").check();
  await dialog.locator(".hp-save-ok").click();
  await expect(dialog).toHaveCount(0);
  const [saved] = await page.evaluate(() => window.__s.kept());
  expect(saved).toMatchObject({ name: "Mine", layout: "1x3", emptyPanes: "keep" });
  expect(saved.panes[2]).toEqual({ study: "prior", sameAsPane: 0 });
  await pickProtocol(page, "Mine");
  await expect.poll(() => layout(page)).toBe("1x3 | T1 | T2 | ");
  await pickProtocol(page, "Manage my protocols");
  const keep = page.locator("#hp-manage-modal .hp-manage-keep-empty input");
  await expect(keep).toBeChecked();
  await keep.uncheck();
  await expect.poll(() => page.evaluate(() => "emptyPanes" in window.__s.kept()[0])).toBe(false);
  await page.locator("#hp-manage-modal .modal-footer .btn-default", { hasText: "Close" }).click();
  await expect(page.locator("#hp-manage-modal")).toHaveCount(0);
  await pickProtocol(page, "Mine");
  await expect.poll(() => layout(page)).toBe("1x2 | T1 | T2");
});

test("a store that doesn't say that it takes the setting isn't sent it", async ({ page }) => {
  await open(page, MR, { protocols: [] });
  await expect.poll(() => layout(page)).toBe("1x3 | T1 | T2 | FLAIR");
  await pickProtocol(page, "Save current layout as my protocol");
  await expect(page.locator("#hp-save-auto")).toBeVisible();
  await expect(page.locator("#hp-save-keep-empty")).toHaveCount(0);
  const refused = await page.evaluate(() => window.__s.session.hanging.saveCurrentAs({ name: "x", emptyPanes: "keep" }).catch((error) => error.message));
  expect(refused).toMatch(/emptyPanes/);
});

test("panes that move together into a layout with one left over keep their images", async ({ page }) => {
  const words = ["AA", "BB", "CC", "DD", "EE"];
  const panes = words.flatMap((word, i) => [{ study: "current", modality: "MR", descriptions: [word] }, ...(i < 4 ? [{ study: "prior", modality: "MR", descriptions: [word] }] : [])]);
  await open(page, words.map((description) => ({ modality: "MR", description })), { relatedAfter: null, protocols: [own("Nine", [], { layout: "3x3", panes })] });
  await expect.poll(() => layout(page)).toBe("3x3 | AA | ? | BB | ? | CC | ? | DD | ? | EE");
  await page.evaluate(() => window.DV.viewportGrid.controllers.forEach((c, i) => (c.testMark = i)));
  await page.evaluate(() => window.__s.found());
  await expect.poll(() => layout(page)).toBe("2x3 | AA | BB | CC | DD | EE | ");
  expect(await page.evaluate(() => window.DV.viewportGrid.controllers.slice(0, 5).map((c) => c.testMark))).toEqual([0, 2, 4, 6, 8]);
});

test("a prior's pane that was switched off as the protocol was saved doesn't come back with the next save", async ({ page }) => {
  await open(page, MR.slice(0, 2), { protocols: [], accepts: ["emptyPanes"] });
  await expect.poll(() => layout(page)).toBe("1x2 | T1 | T2");
  const dialog = page.locator("#hp-save-modal");
  await pickProtocol(page, "Save current layout as my protocol");
  await dialog.locator("#hp-save-name").fill("Mine");
  await dialog.locator(".hp-save-pane").nth(2).locator("input[type=checkbox]").first().uncheck();
  await dialog.locator(".hp-save-ok").click();
  await expect(dialog).toHaveCount(0);
  expect((await page.evaluate(() => window.__s.kept()))[0].panes.filter((pane) => pane.study === "prior" && !pane.blank)).toEqual([]);
  await pickProtocol(page, "Save current layout as my protocol");
  await expect(dialog.locator("#hp-save-name")).toBeVisible();
  await expect(dialog.locator(".hp-save-words", { hasText: "the prior's series" })).toHaveCount(0);
});

test("a prior of which more is to come keeps the panes that are for it", async ({ page }) => {
  const three = own("Three", [], { layout: "1x3", auto: false, panes: [{ study: "current", modality: "MR" }, { study: "prior", modality: "MR" }, { study: "prior", modality: "MR", rank: 1 }] });
  await open(page, MR.slice(0, 1), { prior: MR.slice(0, 1), priorListing: "partial", protocols: [three] });
  await expect.poll(() => layout(page)).toMatch(/T1/);
  await pickProtocol(page, "Three");
  await expect.poll(() => layout(page)).toMatch(/^1x3 \| T1 \| T1 \| /);
  // All of it known, hung anew: without the one that nothing came for.
  await page.evaluate(() => {
    const s = window.__s;
    s.storage.study(s.synthetic.uid(2)).list([], { listing: "complete" });
  });
  await pickProtocol(page, "Three");
  await expect.poll(() => layout(page)).toBe("1x2 | T1 | T1");
});

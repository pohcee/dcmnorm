const { test, expect } = require("./fixtures");
const { storagePage } = require("./storage-page");
const { hostPage, expectImage } = require("./host-page");
const { openFiles, repoFile } = require("./write-helpers");
const { addStation, surfacePage } = require("./station");
const { samplePanes, paneChurn, shortly } = require("./pane-samples");

// What the page says while a host's study comes in, and what a reader can do where something failed: the status bar, the line
// and the reason on each series, the pane's note, "Try again". The words themselves: test/load-status.test.js.

const pane = (page, n = 0) => page.locator("#viewer .viewport-pane").nth(n);
const note = (page, n = 0) => pane(page, n).locator(".viewer-not-here");
const status = (page) => page.locator("#viewer #arrival-status");
const header = (page) => page.locator("#viewer .study-panel-arrival").first();
const thumb = (page, n) => page.locator("#viewer .thumb-item").nth(n);
const line = (page, n) => thumb(page, n).locator(".thumb-progress");
const failure = (page, n) => thumb(page, n).locator(".thumb-failure");
const level = (page, n = 0) => page.evaluate((i) => window.__s.level(i), n);
const width = (page, n) => line(page, n).locator("> div").evaluate((el) => parseFloat(el.style.width));
const arrive = (page, ...at) => page.evaluate((list) => window.__s.arrive(list.map((i) => window.__s.made.objects[i].sop)), at);
// The whole study is here and pane 0 has drawn for the last time: no change is on its way or being applied, no drawing runs
// and none waits for a resize to end (the layout changes as the study fills), for ten frames on end.
const drawn = (page) =>
  page.evaluate(async () => {
    const { DV, __s: s } = window;
    const pane = DV.viewportGrid.controllers[0];
    if (!Object.hasOwn(pane, "drawing")) {
      pane.drawing = 0;
      const { renderCurrentSeriesImage } = pane;
      pane.renderCurrentSeriesImage = function (...args) {
        pane.drawing += 1;
        return renderCurrentSeriesImage.apply(this, args).finally(() => (pane.drawing -= 1));
      };
    }
    const sops = new Set(s.made.objects.map((o) => o.sop));
    const isQuiet = () => DV.studySource.studyState(s.made.studyUid).whole && !DV.studyViews.rereading(s.made.studyUid, sops, {}) && !pane.drawing && !pane._resizeTimer;
    for (let quiet = 0; quiet < 10; quiet = isQuiet() ? quiet + 1 : 0) await new Promise(requestAnimationFrame);
  });
// Files that can't be read: `broken` calls fail until it is false. The viewer asks again by itself every 5 s: the poll is
// left out, so that what comes is the reader's doing.
const breakReads = (page) =>
  page.evaluate(() => {
    const s = window.__s;
    s.broken = true;
    s.study.before = async (call) => {
      if (call === "readable" && s.broken) throw Object.assign(new Error("the disk is busy"), { code: "DV_STORAGE_FAILED" });
    };
  });
const stopPolls = (page) => page.evaluate(() => Object.assign(window.DV.studySource.timing, { poll: 600000, idle: 600000 })).catch(() => {});

test("a study that arrives slowly: how much of it is here, a line per series, and nothing of it once all is here", async ({ page, context }) => {
  const samples = await samplePanes(context);
  await storagePage(page);
  // What is read aloud, all of it.
  await page.evaluate(() => {
    window.__aloud = [];
    new MutationObserver(() => {
      const text = document.querySelector("#load-announced")?.textContent || "";
      if (text && window.__aloud.at(-1) !== text) window.__aloud.push(text);
    }).observe(document.getElementById("viewer"), { childList: true, characterData: true, subtree: true });
  });
  await page.evaluate(() => window.__s.open());
  // Until its first image is there the open says nothing of how far it is (quiet-open, docs/viewer-host-contract.md 8.1):
  // the counts are there, hidden, and so is the pane's note.
  // The status row says one thing while the study comes; the count is in its title, and in the series panel.
  await expect(status(page)).toHaveText("Loading the study");
  await expect(status(page)).toHaveAttribute("title", /^Loading 0 of 7\n/);
  await expect(header(page)).toHaveText("Loading 0 of 7");
  await expect(note(page)).toHaveText("Image 1 of 5 has not arrived yet");
  await expect(line(page, 0)).toHaveAttribute("role", "progressbar");
  expect(await width(page, 0)).toBe(0);
  for (const quiet of [status(page), header(page), line(page, 0), note(page)]) await expect(quiet).toBeHidden();
  await expect(pane(page).locator(".viewer-again, .hud-failure")).toHaveCount(2);
  for (const part of [".viewer-again", ".hud-failure"]) await expect(pane(page).locator(part)).toBeHidden();
  await expect(failure(page, 0)).toBeHidden();
  await expect.poll(() => page.evaluate(() => window.__aloud)).toEqual(["Loading the study"]);
  const stack = await page.evaluate(() => window.__s.made.stack.map((o) => window.__s.made.objects.indexOf(o)));
  const seen = [0];
  for (const [i, at] of stack.slice(0, 4).entries()) {
    await arrive(page, at);
    await expect(header(page)).toHaveText(`Loading ${i + 1} of 7`);
    await expect(status(page)).toHaveAttribute("title", new RegExp(`^Loading ${i + 1} of 7\n`));
    await expect(status(page)).toHaveText("Loading the study");
    await expect(line(page, 0)).toHaveAttribute("aria-valuetext", `${i + 1} of 5`);
    seen.push(await width(page, 0));
  }
  expect(seen).toEqual([0, 20, 40, 60, 80]);
  // Withdrawn: the count is true, and the line doesn't go back.
  await page.evaluate(() => window.__s.study.withdraw(window.__s.made.stack[3].sop));
  await expect(header(page)).toHaveText("Loading 3 of 7");
  expect(await width(page, 0)).toBe(80);
  // The pane's own line, at its foot, while its series comes; no text in the pane.
  await expect(pane(page).locator(".pane-arrival")).toBeVisible();
  await expect(pane(page).locator(".pane-arrival")).toHaveAttribute("title", "Series incomplete: 3 of 5 images");
  await arrive(page, stack[3], stack[4]);
  await expect(line(page, 0)).toBeHidden();
  await expect(pane(page).locator(".pane-arrival")).toBeHidden();
  await expect(header(page)).toHaveText("Loading 5 of 7");
  await expect(status(page)).toHaveText("Loading the study");
  await page.evaluate(() => window.__s.arrive(window.__s.made.objects.map((o) => o.sop)));
  for (const gone of [status(page), header(page), line(page, 0), line(page, 1), line(page, 2), thumb(page, 0).locator(".thumb-arrival")]) await expect(gone).toBeHidden();
  await expect.poll(() => page.evaluate(() => window.__aloud), { timeout: 12000 }).toEqual(["Loading the study", "The study is loaded"]);
  await expect(page.locator("#viewer #ws-status")).toBeHidden();
  // All along: no text in the pane, and the status row changed once, when the study was all here.
  expect(paneChurn(samples), shortly(samples)).toEqual([]);
});

test("a series whose files can't be read says why, in the list and on the pane, and Try again brings it", async ({ page }) => {
  await storagePage(page);
  await breakReads(page);
  await page.evaluate(async () => {
    const s = window.__s;
    await s.arrive(s.made.objects.map((o) => o.sop));
    await s.open();
  });
  await stopPolls(page);
  await expect(status(page)).toHaveText("7 of 7 images failed");
  await expect(status(page)).toHaveClass(/label-danger/);
  // Beside its own "Try again" the reason doesn't also say that it is tried again.
  await expect(failure(page, 0)).toHaveText(/^the disk is busy\s*Try again$/);
  await expect(line(page, 0)).toBeHidden();
  await expect(note(page)).toHaveText("Image 1 of 5 could not be loaded: the disk is busy");
  // One button on the pane: beside what it is about.
  await expect(pane(page).locator(".try-again:visible")).toHaveCount(1);
  await expect(pane(page).locator(".viewer-again")).toBeVisible();
  // Still broken: it fails again, and says so.
  await page.waitForTimeout(6000); // the poll that was set before
  await pane(page).locator(".viewer-again").click();
  await expect(note(page)).toHaveText(/could not be loaded: the disk is busy/);
  await expect(pane(page).locator(".viewer-again")).toBeVisible();
  await page.evaluate(() => { window.__s.broken = false; });
  // The other series, from the list: it isn't chosen by that.
  await failure(page, 1).locator("button").click();
  await expect(failure(page, 1)).toBeHidden();
  await expect(thumb(page, 1).locator("img")).toHaveCount(1);
  await expect(thumb(page, 0)).toHaveClass(/active/);
  await expect(failure(page, 0)).toBeVisible();
  await pane(page).locator(".viewer-again").focus();
  await page.keyboard.press("Enter");
  await expect.poll(() => level(page)).toBe(40);
  await expect(failure(page, 0)).toBeHidden();
  for (const part of [".viewer-again", ".hud-failure", ".viewer-not-here"]) await expect(pane(page).locator(part)).toBeHidden();
});

test("what the host refuses has its reason and no button: asking again can't change it", async ({ page }) => {
  await storagePage(page);
  await page.evaluate(async () => {
    const s = window.__s;
    await s.arrive(s.made.objects.filter((o) => o !== s.made.stack[1]).map((o) => o.sop));
    s.study.fail(s.made.stack[1].sop, { code: "DV_ACCESS_DENIED", message: "the archive has no such image", retrying: false });
    await s.open();
  });
  await expect.poll(() => level(page)).toBe(40);
  await expect(status(page)).toHaveText("1 of 7 images failed");
  await expect(failure(page, 0)).toHaveText(/^the archive has no such image\s*Try again$/);
  await expect(pane(page).locator(".hud-failure-text")).toHaveText("Image 2: the archive has no such image");
  await expect(page.locator("#viewer .try-again:visible")).toHaveCount(0);
  await page.evaluate(() => window.DV.viewportGrid.controllers[0].stepImageSelection(1));
  await expect(note(page)).toHaveText("Image 2 of 5 could not be loaded: the archive has no such image");
  await expect(page.locator("#viewer .try-again:visible")).toHaveCount(0);
});

test("offline in between: which series are missing, then loading again, and nothing when all was here", async ({ page, context }) => {
  await storagePage(page);
  await page.evaluate(async () => {
    const s = window.__s;
    await s.arrive(s.made.stack[0].sop);
    await s.open();
  });
  await expect(status(page)).toHaveText("Loading the study");
  await expect(status(page)).toHaveAttribute("title", /^Loading 1 of 7\n/);
  await context.setOffline(true);
  await expect(status(page)).toHaveText("Offline. 3 series not loaded.");
  await expect(status(page)).toHaveClass(/label-warning/);
  await expect(header(page)).toHaveText("Offline. 3 series not loaded.");
  await expect(line(page, 0)).toBeHidden();
  await expect(thumb(page, 0).locator(".thumb-arrival")).toHaveText("1 of 5");
  // What the host still has comes all the same.
  await page.evaluate(() => window.__s.arrive(window.__s.made.stack.map((o) => o.sop)));
  await expect(status(page)).toHaveText("Offline. 2 series not loaded.");
  await context.setOffline(false);
  await expect(status(page)).toHaveText("Loading the study");
  await expect(status(page)).toHaveAttribute("title", /^Loading 5 of 7\n/);
  await expect(line(page, 1)).toBeVisible();
  await page.evaluate(() => window.__s.arrive(window.__s.made.objects.map((o) => o.sop)));
  await expect(status(page)).toBeHidden();
  await context.setOffline(true);
  await page.waitForTimeout(300);
  await expect(status(page)).toBeHidden();
  await context.setOffline(false);
});

test("a study without images isn't 0 of 0, and what is said of a study goes with it", async ({ page }) => {
  await storagePage(page, { list: false });
  await page.evaluate(async () => {
    const s = window.__s;
    s.study.describe(s.summary);
    await s.open();
  });
  await expect(status(page)).toHaveText("Loading the study");
  await expect(status(page)).toHaveAttribute("title", /^Loading the list of images/);
  const after = await page.evaluate(async () => {
    const texts = () => ["#arrival-status", "#load-announced", "#arrival-details"].map((id) => document.querySelector(`#viewer ${id}`).textContent);
    window.DV.studyArrival.close();
    return texts();
  });
  expect(after).toEqual(["", "", ""]);
});

test("a study that the host refuses: its own words, no Try again, and it isn't called offline", async ({ page, context }) => {
  await storagePage(page);
  await page.evaluate(() => {
    window.__s.study.before = async (call) => {
      if (call === "open") throw Object.assign(new Error("you may not see this study"), { code: "DV_ACCESS_DENIED" });
    };
  });
  await context.setOffline(true).catch(() => {});
  await context.setOffline(false);
  const code = await page.evaluate(() => window.__s.open().then(() => "", (error) => error.code));
  expect(code).toBe("DV_ACCESS_DENIED");
  await expect(page.locator("#viewer #local-start-message")).toContainText("you may not see this study");
  await expect(page.locator("#viewer .try-again:visible")).toHaveCount(0);
  await expect(page.locator("#viewer .viewer-statusbar")).not.toContainText(/offline|ready|connect/i);
});

// ---- the viewer's own files ---------------------------------------------------------------------------------------------------

const message = (page) => page.locator("#viewer #local-start-message");
const again = (page) => page.locator("#viewer #local-start-again");
const OWN_FILES = "The viewer's own files could not be loaded. Check the connection, then try again.";

async function refuseWorkers(page) {
  const state = { isOver: false };
  await page.context().route("**/src/core/decode/decode-worker.js", (route) => (state.isOver ? route.continue() : route.abort("connectionreset")));
  return state;
}

test("a storage's study whose workers don't load: it says so, and Try again opens it", async ({ page, consoleErrors }) => {
  consoleErrors.allow(/Failed to load resource/);
  await storagePage(page);
  const refused = await refuseWorkers(page);
  const code = await page.evaluate(async () => {
    const s = window.__s;
    await s.arrive(s.made.objects.map((o) => o.sop));
    const failed = await s.open().catch((error) => error.code);
    s.first = s.session.opened;
    s.told = [];
    s.session.on("study-opening", ({ study }) => s.told.push(study));
    return failed;
  });
  expect(code).toBe("DV_WORKERS_UNAVAILABLE");
  await expect(message(page)).toHaveText(OWN_FILES);
  await expect(page.locator("#viewer #local-start-progress")).toBeHidden();
  await expect(page.locator("#viewer #status-text")).toHaveText("");
  // Not yet: the same again, from the same button.
  await again(page).click();
  await expect(again(page)).toBeVisible({ timeout: 20000 });
  await expect(message(page)).toHaveText(OWN_FILES);
  refused.isOver = true;
  await again(page).click();
  await expect.poll(() => level(page), { timeout: 20000 }).toBe(40);
  await expect(page.locator("#viewer #local-start")).toBeHidden();
  const got = await page.evaluate(async () => {
    const s = window.__s;
    return { opened: await s.session.opened, uid: s.made.studyUid, isOther: s.session.opened !== s.first, told: s.told.length, storages: s.storage.opened.size };
  });
  expect(got).toEqual({ opened: { studyUid: got.uid }, uid: got.uid, isOther: true, told: 3, storages: 1 });
  await page.evaluate(() => window.__s.session.close());
});

test("a host's own files whose workers don't load: Try again reads them again", async ({ page, consoleErrors }) => {
  consoleErrors.allow(/Failed to load resource/);
  await hostPage(page);
  const refused = await refuseWorkers(page);
  expect(await page.evaluate(async () => (await window.__host.mount()).opened.catch((error) => error.code))).toBe("DV_WORKERS_UNAVAILABLE");
  await expect(message(page)).toHaveText(OWN_FILES);
  refused.isOver = true;
  await again(page).click();
  await expectImage(page);
});

test("picked files whose workers don't load: Try again reads the same files", async ({ page, consoleErrors }) => {
  consoleErrors.allow(/Failed to load resource/);
  const refused = await refuseWorkers(page);
  await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
  await openFiles(page, [repoFile("mr_rle.dcm")]);
  await expect(page.locator("#local-start-message")).toHaveText(OWN_FILES, { timeout: 20000 });
  await expect(page.locator("#local-start-choose")).toBeVisible();
  refused.isOver = true;
  await page.locator("#local-start-again").click();
  await expect(page.locator(".thumb-item").first()).toBeVisible({ timeout: 20000 });
});

test("a storage that fails for now can be tried again, and its message goes with the success", async ({ page }) => {
  await storagePage(page);
  const code = await page.evaluate(async () => {
    const s = window.__s;
    await s.arrive(s.made.objects.map((o) => o.sop));
    s.broken = true;
    s.study.before = async (call) => {
      if (call === "open" && s.broken) throw Object.assign(new Error("the store is being cleared"), { code: "DV_STORAGE_FAILED" });
    };
    return s.open().catch((error) => error.code);
  });
  expect(code).toBe("DV_STORAGE_FAILED");
  await expect(message(page)).toContainText("the store is being cleared");
  await page.evaluate(() => { window.__s.broken = false; });
  await again(page).click();
  await expect.poll(() => level(page)).toBe(40);
});

test("an image whose decoder is gone: Try again draws it", async ({ page, consoleErrors }) => {
  consoleErrors.allow(/Failed to load resource/);
  await storagePage(page);
  await page.evaluate(() => window.__s.open());
  await expect(note(page)).toHaveText("Image 1 of 5 has not arrived yet");
  await page.evaluate(async () => {
    const s = window.__s;
    await s.arrive(s.made.objects.map((o) => o.sop));
  });
  await expect.poll(() => level(page)).toBe(40);
  await drawn(page);
  // As the pane has it from a source whose workers can't be started.
  await page.evaluate(() => {
    const pane = window.DV.viewportGrid.controllers[0];
    pane._showNotHere(pane.getSelectedImageInstance(), 0, Object.assign(new Error("no decode worker could be started"), { code: "DV_WORKERS_UNAVAILABLE" }));
  });
  await expect(note(page)).toContainText("the viewer's own files are missing. Check the connection, then try again");
  await expect(pane(page).locator(".hud-failure")).toBeHidden();
  // Nothing but the reader's press draws it.
  await drawn(page);
  expect(await level(page)).toBe(null);
  await expect(note(page)).toContainText("the viewer's own files are missing");
  await pane(page).locator(".viewer-again").click();
  await expect.poll(() => level(page)).toBe(40);
  await expect(pane(page).locator(".viewer-again")).toBeHidden();
});

// ---- diagnostics ------------------------------------------------------------------------------------------------------------------

test("no timings and no cache until the reader turns Diagnostics on, and it covers nothing", async ({ page }) => {
  await storagePage(page);
  await page.evaluate(async () => {
    const s = window.__s;
    await s.arrive(s.made.objects.map((o) => o.sop));
    await s.open();
  });
  await expect.poll(() => level(page)).toBe(40);
  const panel = page.locator("#viewer #diagnostics-panel");
  await expect(panel).toBeHidden();
  // What the reader sees (innerText): the pane's hidden "Lossy" word, shown only on an image that was compressed with loss
  // (this study's aren't), is in the page's text all the time.
  expect(await page.locator("#viewer").innerText()).not.toMatch(/\d ms|cache|loss(y|less)/i);
  const item = page.locator("#viewer #btn-diagnostics");
  const turn = async () => {
    await page.locator("#viewer #btn-info-select > button").click();
    await item.click();
  };
  await turn();
  await expect(panel).toBeVisible();
  await expect(item).toHaveAttribute("aria-checked", "true");
  await expect(panel).toContainText(/dcmnorm Viewer v\d+\.\d+\.\d+\S*, Apache-2\.0/);
  await expect(panel.getByRole("link", { name: "Licences" })).toBeVisible();
  await expect(panel).toContainText(/Headers \d+ ms/);
  await expect(panel).toContainText(/Frames made ready: 0 out of prepared assets, \d+ out of files/);
  await expect(panel).toContainText(/CT \| Series 1: 5 of 5 ready/i);
  const [top, below] = [await panel.boundingBox(), await page.locator("#viewer .viewer-shell").boundingBox()];
  expect(below.y + below.height).toBeLessThanOrEqual(top.y + 1);
  await page.locator("#viewer #diagnostics-close").click();
  await expect(panel).toBeHidden();
  await turn();
  await turn();
  await expect(panel).toBeHidden();
  expect(await page.evaluate(() => JSON.stringify({ ...localStorage }))).not.toContain("iagnost");
});

// ---- small viewers --------------------------------------------------------------------------------------------------------------

// Where the viewer is small: an element of 600x400 in a large window, or a window of 600x400. `layout`: the panes'.
const SMALL = [
  { name: "an element of 600x400 in a large window", viewport: { width: 1440, height: 900 }, css: "#viewer { width: 600px; height: 400px; }" },
  { name: "a window of 600x400", viewport: { width: 600, height: 400 }, css: "" },
];
const smallPage = async (page, where) => {
  await page.setViewportSize(where.viewport);
  await storagePage(page, { assets: { "size.css": `html, body { height: 100%; margin: 0; } #viewer { height: 100%; } ${where.css}` } });
};
const boxesOf = (page, selector) =>
  page.locator(`#viewer ${selector}`).evaluateAll((els) =>
    els.filter((el) => el.getClientRects().length && getComputedStyle(el).visibility !== "hidden").map((el) => {
      const r = el.getBoundingClientRect();
      return { name: el.className || el.id, x: r.x, y: r.y, w: r.width, h: r.height };
    }),
  );
const meets = (a, b) => a.x < b.x + b.w - 0.5 && b.x < a.x + a.w - 0.5 && a.y < b.y + b.h - 0.5 && b.y < a.y + a.h - 0.5;
// Pairs of boxes, one of `ours` and one of `theirs`, that lie on each other.
const overlaps = (ours, theirs) => ours.flatMap((a) => theirs.filter((b) => meets(a, b)).map((b) => `${a.name} on ${b.name}`));
const openDiagnostics = async (page) => {
  const info = page.locator("#viewer #btn-info-select > button");
  if (!(await info.isVisible())) await page.locator("#viewer #btn-toolbar-more").click();
  await info.click();
  await page.locator("#viewer #btn-diagnostics").click();
};

for (const where of SMALL) {
  for (const layout of ["1x1", "2x2"]) {
    test(`Diagnostics in ${where.name}, ${layout}: the panes keep their room, and it covers nothing`, async ({ page }) => {
      await smallPage(page, where);
      await page.evaluate(async () => {
        const s = window.__s;
        await s.arrive(s.made.objects.map((o) => o.sop));
        await s.open();
      });
      await expect.poll(() => level(page)).toBe(40);
      await page.evaluate((l) => window.DV.viewportGrid.setLayout(l), layout);
      await page.waitForTimeout(300);
      const before = await boxesOf(page, ".viewport-pane");
      await openDiagnostics(page);
      const panel = page.locator("#viewer #diagnostics-panel");
      await expect(panel).toBeVisible();
      await expect(panel).toContainText(/Headers \d+ ms/);
      await page.waitForTimeout(300);
      const after = await boxesOf(page, ".viewport-pane");
      expect(after.map((b) => Math.round(b.h)), "the panes' heights").toEqual(before.map((b) => Math.round(b.h)));
      expect(Math.min(...after.map((b) => b.h))).toBeGreaterThan(30);
      const it = await boxesOf(page, "#diagnostics-panel");
      expect(overlaps(it, [...after, ...(await boxesOf(page, "#patient-info-bar, .viewer-statusbar"))])).toEqual([]);
    });
  }
}

for (const where of SMALL) {
  test(`what failed in ${where.name}, 2x2: the pane says less and covers no control, the list says it all`, async ({ page }) => {
    await smallPage(page, where);
    await breakReads(page);
    await page.evaluate(async () => {
      const s = window.__s;
      await s.arrive(s.made.objects.map((o) => o.sop));
      await s.open();
    });
    await stopPolls(page);
    await expect(status(page)).toHaveText("7 of 7 images failed");
    await page.evaluate(() => window.DV.viewportGrid.setLayout("2x2"));
    await page.waitForTimeout(500);
    const ours = ".viewport-pane :is(.viewer-not-here, .viewer-again, .hud-failure, .hud-alert)";
    const theirs = ".viewport-pane :is(button:not(.try-again):not(.hud-alert), .hud-title, .hud-patient), #patient-info-bar, .viewer-statusbar";
    expect(overlaps(await boxesOf(page, ours), await boxesOf(page, theirs))).toEqual([]);
    // What the pane leaves out is in its alert, and in the list.
    const alert = pane(page).locator(".hud-alert");
    await expect(alert).toBeVisible();
    await expect(alert).toHaveAttribute("aria-label", /^Image 1 of 5 could not be loaded: the disk is busy\. Try again$/);
    await expect(alert).toHaveAttribute("title", /the disk is busy/);
    // Every pane's label reads as sentences: each part begins with a capital.
    const labels = await page.locator(".viewport-pane .hud-alert:not([hidden])").evaluateAll((els) => els.map((el) => el.getAttribute("aria-label")));
    expect(labels.length).toBeGreaterThan(1);
    expect(labels.filter((label) => /(^|\. )[a-z]/.test(label))).toEqual([]);
    await expect(failure(page, 0)).toContainText("the disk is busy");
    await page.evaluate(() => { window.__s.broken = false; });
    await alert.click();
    await expect.poll(() => level(page)).toBe(40);
    await expect(alert).toBeHidden();
  });
}

test("a low pane whose image is drawn and whose series has failures: its alert's label reads as sentences", async ({ page }) => {
  await smallPage(page, SMALL[1]);
  await page.evaluate(async () => {
    const s = window.__s;
    await s.arrive(s.made.stack[0].sop);
    await s.open();
    for (const object of s.made.stack.slice(1)) s.study.fail(object.sop, { message: "the server did not answer", retrying: false });
  });
  await expect.poll(() => level(page)).toBe(40);
  await page.evaluate(() => window.DV.viewportGrid.setLayout("2x2"));
  const alert = pane(page).locator(".hud-alert");
  await expect(alert).toHaveAttribute("aria-label", /^The server did not answer\. Try again$/);
});

test("a header corrected when all is here: nothing says the study is incomplete, nothing counts back, nothing is read aloud", async ({ page }) => {
  await storagePage(page);
  await page.evaluate(async () => {
    const s = window.__s;
    await s.arrive(s.made.objects.map((o) => o.sop));
    await s.open();
  });
  await expect.poll(() => level(page)).toBe(40);
  await page.evaluate(() => window.DV.viewportGrid.setLayout("2x2"));
  await expect(status(page)).toBeHidden();
  const seen = await page.evaluate(async () => {
    const s = window.__s;
    const seen = new Set();
    const look = () => {
      for (const el of document.querySelectorAll("#viewer :is(#arrival-status, .pane-arrival, .thumb-arrival, .thumb-progress, .study-panel-arrival, #load-announced)")) {
        if (!el.hidden && el.textContent.trim()) seen.add(el.textContent.trim());
        if (el.matches(".thumb-progress, .pane-arrival") && !el.hidden) seen.add("a line");
      }
    };
    const watch = new MutationObserver(look);
    watch.observe(document.getElementById("viewer"), { subtree: true, childList: true, characterData: true, attributes: true });
    let give;
    const held = new Promise((resolve) => (give = resolve));
    s.study.before = async (call) => { if (call === "headers") await held; };
    const [first] = s.made.stack;
    s.study.header(first.sop, { ...first.header, "00081030": { vr: "LO", Value: ["CORRECTED"] } });
    const source = window.DV.studySource;
    for (let i = 0; i < 100 && !(source.studyState(s.made.studyUid).renewing > 0); i += 1) await new Promise((r) => setTimeout(r, 30));
    const renewing = source.studyState(s.made.studyUid).renewing;
    await new Promise((r) => setTimeout(r, 2500));
    give();
    for (let i = 0; i < 100 && !source.studyState(s.made.studyUid).done; i += 1) await new Promise((r) => setTimeout(r, 30));
    await new Promise((r) => setTimeout(r, 300));
    watch.disconnect();
    return { renewing, seen: [...seen] };
  });
  expect(seen).toEqual({ renewing: 1, seen: [] });
});

// ---- what the host failed for good ---------------------------------------------------------------------------------------------

test("what the host failed for good: Try again asks it once more, and its new answer is shown", async ({ page }) => {
  await storagePage(page);
  await page.evaluate(async () => {
    const s = window.__s;
    await s.arrive(s.made.objects.filter((o) => o !== s.made.stack[0]).map((o) => o.sop));
    s.study.fail(s.made.stack[0].sop, { message: "the server did not answer", retrying: false });
    await s.open();
  });
  await stopPolls(page);
  await expect(note(page)).toHaveText("Image 1 of 5 could not be loaded: the server did not answer");
  const asked = () => page.evaluate(() => window.__s.study.demands.filter((list) => list.some((item) => item.sop === window.__s.made.stack[0].sop)).length);
  await page.waitForTimeout(300);
  expect(await asked(), "not asked for by itself").toBe(0);
  await pane(page).locator(".viewer-again").click();
  await expect(note(page)).toHaveText("Image 1 of 5 has not arrived yet");
  await expect.poll(asked).toBe(1);
  await page.evaluate(() => window.__s.study.fail(window.__s.made.stack[0].sop, { message: "the server still did not answer", retrying: false }));
  await expect(note(page)).toHaveText("Image 1 of 5 could not be loaded: the server still did not answer");
  await expect(pane(page).locator(".viewer-again")).toBeVisible();
  await page.waitForTimeout(500);
  expect(await page.evaluate(() => window.__s.study.demands.at(-1).some((item) => item.sop === window.__s.made.stack[0].sop))).toBe(false);
  await pane(page).locator(".viewer-again").click();
  await page.evaluate(() => window.__s.arrive(window.__s.made.stack[0].sop));
  await expect.poll(() => level(page)).toBe(40);
  // What the host refuses has no button.
  await page.evaluate(() => window.__s.study.fail(window.__s.made.stack[1].sop, { code: "DV_ACCESS_DENIED", message: "you may not see this image", retrying: false }));
  await page.evaluate(() => window.DV.viewportGrid.controllers[0].stepImageSelection(1));
  await expect(note(page)).toHaveText("Image 2 of 5 could not be loaded: you may not see this image");
  await expect(page.locator("#viewer .try-again:visible")).toHaveCount(0);
});

// ---- another screen ---------------------------------------------------------------------------------------------------------

test("with a window on another screen: both say what failed, and a press in either asks once", async ({ page }) => {
  await storagePage(page);
  await addStation(page, { screens: ["2"] });
  await breakReads(page);
  await page.evaluate(async (root) => {
    const s = window.__s;
    const { viewerPage } = await import(`${root}/src/testing/page.js`);
    Object.defineProperty(s, "other", { get: () => viewerPage(window.__station.windows["2"].document.body) });
    await s.arrive(s.made.objects.map((o) => o.sop));
    await s.open({ station: window.__station.host });
    const source = window.DV.studySource;
    const { tryAgain } = source;
    s.asked = [];
    source.tryAgain = (...of) => (s.asked.push(of), tryAgain.apply(source, of));
  }, process.env.DV_UITEST_BASE);
  await stopPolls(page);
  const other = await surfacePage(page.context(), "2");
  const otherNote = other.locator(".viewport-pane").first().locator(".viewer-not-here");
  await expect(note(page)).toContainText("could not be loaded: the disk is busy");
  await expect(otherNote).toContainText("could not be loaded: the disk is busy");
  await expect(other.locator(".viewport-pane").first().locator(".viewer-again")).toBeVisible();
  await page.evaluate(() => { window.__s.broken = false; });
  await other.locator(".viewport-pane").first().locator(".viewer-again").click();
  await expect(otherNote).toBeHidden();
  await expect.poll(() => page.evaluate(() => window.__s.other.level(0))).not.toBeNull();
  expect(await page.evaluate(() => window.__s.asked.length)).toBe(1);
  await pane(page).locator(".viewer-again").click();
  await expect.poll(() => level(page)).toBe(40);
  expect(await page.evaluate(() => window.__s.asked.length)).toBe(2);
  await expect(page.locator("#viewer .try-again:visible")).toHaveCount(0);
  await expect(other.locator(".try-again:visible")).toHaveCount(0);
});

test("an image that never comes, and of which the host says nothing, is said to be missing", async ({ page }) => {
  await page.clock.install();
  await storagePage(page);
  await arrive(page, 0);
  await page.evaluate(() => window.__s.open());
  await expect(status(page)).toHaveText("Loading the study", { timeout: 20000 });
  await page.clock.runFor(25000);
  await expect(status(page)).toHaveText("6 of 7 images can't be shown. Nothing more has come for a while.");
  await expect(status(page)).toHaveClass(/label-warning/);
  await arrive(page, 1);
  await expect(status(page)).toHaveText("Loading the study");
  await arrive(page, 2, 3, 4, 5, 6);
  await expect(status(page)).toBeHidden();
});

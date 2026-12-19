const { test, expect } = require("./fixtures");
const { storagePage } = require("./storage-page");
const { hostPage, expectImage } = require("./host-page");
const { openFiles, repoFile } = require("./write-helpers");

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

test("a study that arrives slowly: how much of it is here, a line per series, and nothing of it once all is here", async ({ page }) => {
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
  await expect(status(page)).toHaveText("Loading 0 of 7");
  await expect(header(page)).toHaveText("Loading 0 of 7");
  await expect(line(page, 0)).toBeVisible();
  expect(await width(page, 0)).toBe(0);
  await expect(line(page, 0)).toHaveAttribute("role", "progressbar");
  await expect(note(page)).toHaveText("Image 1 of 5 has not arrived yet");
  await expect(pane(page).locator(".viewer-again, .hud-failure")).toHaveCount(2);
  for (const part of [".viewer-again", ".hud-failure"]) await expect(pane(page).locator(part)).toBeHidden();
  await expect(failure(page, 0)).toBeHidden();
  await expect.poll(() => page.evaluate(() => window.__aloud)).toEqual(["Loading the study"]);
  const stack = await page.evaluate(() => window.__s.made.stack.map((o) => window.__s.made.objects.indexOf(o)));
  const seen = [0];
  for (const [i, at] of stack.slice(0, 4).entries()) {
    await arrive(page, at);
    await expect(status(page)).toHaveText(`Loading ${i + 1} of 7`);
    await expect(line(page, 0)).toHaveAttribute("aria-valuetext", `${i + 1} of 5`);
    seen.push(await width(page, 0));
  }
  expect(seen).toEqual([0, 20, 40, 60, 80]);
  // Withdrawn: the count is true, and the line doesn't go back.
  await page.evaluate(() => window.__s.study.withdraw(window.__s.made.stack[3].sop));
  await expect(status(page)).toHaveText("Loading 3 of 7");
  expect(await width(page, 0)).toBe(80);
  await arrive(page, stack[3], stack[4]);
  await expect(line(page, 0)).toBeHidden();
  await expect(status(page)).toHaveText("Loading 5 of 7");
  await page.evaluate(() => window.__s.arrive(window.__s.made.objects.map((o) => o.sop)));
  for (const gone of [status(page), header(page), line(page, 0), line(page, 1), line(page, 2), thumb(page, 0).locator(".thumb-arrival")]) await expect(gone).toBeHidden();
  await expect.poll(() => page.evaluate(() => window.__aloud), { timeout: 12000 }).toEqual(["Loading the study", "The study is loaded"]);
  await expect(page.locator("#viewer #ws-status")).toBeHidden();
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
  await expect(failure(page, 0)).toContainText("the disk is busy. Trying again.");
  await expect(line(page, 0)).toBeHidden();
  await expect(note(page)).toHaveText("Image 1 of 5 could not be loaded: the disk is busy. Trying again.");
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

test("what the host calls failed has its reason and no button: only the host can bring it", async ({ page }) => {
  await storagePage(page);
  await page.evaluate(async () => {
    const s = window.__s;
    await s.arrive(s.made.objects.filter((o) => o !== s.made.stack[1]).map((o) => o.sop));
    s.study.fail(s.made.stack[1].sop, { message: "the archive has no such image", retrying: false });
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
  await expect(status(page)).toHaveText("Loading 1 of 7");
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
  await expect(status(page)).toHaveText("Loading 5 of 7");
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
  await expect(status(page)).toHaveText("Loading the list of images");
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
  // As the pane has it from a source whose workers can't be started.
  await page.evaluate(() => {
    const pane = window.DV.viewportGrid.controllers[0];
    pane._showNotHere(pane.getSelectedImageInstance(), 0, Object.assign(new Error("no decode worker could be started"), { code: "DV_WORKERS_UNAVAILABLE" }));
  });
  await expect(note(page)).toContainText("the viewer's own files are missing. Check the connection, then try again");
  await expect(pane(page).locator(".hud-failure")).toBeHidden();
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
  await expect(page.locator("#viewer")).not.toContainText(/\d ms|cache|loss(y|less)/i);
  const item = page.locator("#viewer #btn-diagnostics");
  const turn = async () => {
    await page.locator("#viewer #btn-info-select > button").click();
    await item.click();
  };
  await turn();
  await expect(panel).toBeVisible();
  await expect(item).toHaveAttribute("aria-checked", "true");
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

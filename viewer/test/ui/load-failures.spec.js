const { test, expect } = require("./fixtures");
const { hostPage, expectImage } = require("./host-page");
const { openFiles, repoFile } = require("./write-helpers");

// No opening waits for ever: a file of the viewer's own code that is refused or never comes (a change of network breaks
// whatever is on its way) ends in an error with a code, which the page says, and opening again works without a reload.
// A refusal is tried once more in silence. The minute after which a file counts as never coming is the page's fake
// clock's.

const WORKER = "**/src/core/decode/decode-worker.js";
const MINUTE = 61 * 1000;
const OWN_PAGE = () => `${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`;

test.beforeEach(({ consoleErrors }) => {
  consoleErrors.allow(/Failed to load resource/);
});

// Requests of `pattern`: the first `count` end with `how`, "refuse" or "hang". -> {asked, lift()}.
async function fault(page, pattern, how, count = Infinity) {
  const state = { asked: 0, isOver: false, lift: null };
  state.lift = () => {
    state.isOver = true;
  };
  await page.context().route(pattern, (route) => {
    state.asked += 1;
    if (state.isOver || state.asked > count) return route.continue();
    return how === "refuse" ? route.abort("connectionreset") : undefined;
  });
  return state;
}

// What mount and opened give, and what the page says.
const mounting = (page) =>
  page.evaluate(async () => {
    const say = (error) => ({ code: error.code, text: document.getElementById("viewer").innerText });
    let session;
    try {
      session = await window.__host.mount();
    } catch (error) {
      return { mount: say(error) };
    }
    return session.opened.then(
      () => "opened",
      (error) => ({ opened: say(error) }),
    );
  });

const closeAndOpen = async (page) => {
  await page.evaluate(async () => {
    if (window.__host.session) await window.__host.session.close();
    await window.__host.open();
  });
  await expectImage(page);
};

const MODULE = "**/src/core/decode/browser-jpeg.js"; // only the workers load it
const WASM = "**/dcmnorm_wasm_bg.wasm";

for (const [what, pattern] of [
  ["script", WORKER],
  ["modules", MODULE],
  ["wasm file", WASM],
]) {
  test(`the workers' ${what} refused once: the study opens`, async ({ page }) => {
    await hostPage(page);
    await fault(page, pattern, "refuse", 1);
    expect(await mounting(page)).toBe("opened");
    await expectImage(page);
  });

  test(`the workers' ${what} refused: opened says so, and the next mount opens`, async ({ page }) => {
    await hostPage(page);
    const refused = await fault(page, pattern, "refuse");
    const { opened } = await mounting(page);
    expect(opened.code).toBe("DV_WORKERS_UNAVAILABLE");
    expect(opened.text).toContain("no decode worker could be started");
    expect(opened.text).toContain("try again");
    refused.lift();
    await closeAndOpen(page);
  });

  test(`the workers' ${what} never comes: opened says so after a minute`, async ({ page }) => {
    await page.clock.install();
    await hostPage(page);
    const silent = await fault(page, pattern, "hang");
    const result = mounting(page);
    await expect.poll(() => silent.asked, { timeout: 20000 }).toBeGreaterThan(0);
    await page.clock.runFor(MINUTE);
    const { opened } = await result;
    expect(opened.code).toBe("DV_WORKERS_UNAVAILABLE");
    expect(opened.text).toContain("no answer for 60 s");
    silent.lift();
    await page.clock.resume();
    await closeAndOpen(page);
  });
}

test("one worker that never comes holds nothing up", async ({ page }) => {
  await hostPage(page);
  await fault(page, WORKER, "hang", 1);
  expect(await mounting(page)).toBe("opened");
  await expectImage(page);
});

test("in a second mount the workers are refused: opened says so, and the third opens", async ({ page }) => {
  await hostPage(page);
  expect(await mounting(page)).toBe("opened");
  await page.evaluate(() => window.__host.session.close());
  // The glue of the wasm module is loaded by the page too, once.
  const refused = await fault(page, "**/dcmnorm_wasm.js", "refuse");
  expect((await mounting(page)).opened.code).toBe("DV_WORKERS_UNAVAILABLE");
  refused.lift();
  await closeAndOpen(page);
});

for (const [what, pattern] of [
  ["suv.js", "**/src/viewer/suv.js*"],
  ["page.js", "**/src/viewer/lib/page.js*"],
  ["styles", "**/src/shell/viewer.css*"],
]) {
  test(`mount: ${what} refused once, the study opens; refused again, mount says so and the next one works`, async ({
    page,
  }) => {
    await hostPage(page);
    const refused = await fault(page, pattern, "refuse", 2);
    const { mount } = await mounting(page);
    expect(mount.code).toBe("DV_LOAD_FAILED");
    expect(mount.text).toContain(`the viewer's ${what} could not be loaded`);
    expect(refused.asked).toBe(2);
    await closeAndOpen(page);

    await page.goto("about:blank");
    await page.context().unroute(pattern);
    await hostPage(page);
    await fault(page, pattern, "refuse", 1);
    expect(await mounting(page)).toBe("opened");
    await expectImage(page);
  });

  test(`mount: ${what} never comes: mount says so after a minute, and the next one works`, async ({ page }) => {
    await page.clock.install();
    await hostPage(page);
    const silent = await fault(page, pattern, "hang", 1);
    const result = mounting(page);
    await expect.poll(() => silent.asked, { timeout: 20000 }).toBeGreaterThan(0);
    // Its limit counts from the last file that came.
    await page.waitForTimeout(1000);
    await page.clock.runFor(MINUTE);
    const { mount } = await result;
    expect(mount.code).toBe("DV_LOAD_FAILED");
    expect(mount.text).toContain(`the viewer's ${what} did not arrive in 60 s`);
    await page.clock.resume();
    await closeAndOpen(page);
  });
}

test("a frame-index cache whose storage never answers: the study opens without it", async ({ page }) => {
  await page.addInitScript(() => {
    IDBFactory.prototype.open = () => ({});
  });
  await hostPage(page);
  expect(await mounting(page)).toBe("opened");
  await expectImage(page);
});

test.describe("the viewer's own page", () => {
  for (const [what, pattern] of [
    ["script", "**/app/page.js"],
    ["module", "**/src/core/objects/gsps.js"],
  ]) {
    test(`its ${what} refused once: the start screen opens`, async ({ page }) => {
      const refused = await fault(page, pattern, "refuse", 1);
      await page.goto(OWN_PAGE());
      await expect(page.locator("#local-btn-files")).toBeVisible();
      expect(refused.asked).toBeGreaterThan(1);
    });

    test(`its ${what} refused: it says so, and Try again opens the start screen`, async ({ page }) => {
      const refused = await fault(page, pattern, "refuse");
      await page.goto(OWN_PAGE());
      await expect(page.locator("#viewer [role=alert]")).toContainText("The viewer could not be loaded");
      expect(refused.asked).toBeGreaterThan(1);
      refused.lift();
      await page.getByRole("button", { name: "Try again" }).click();
      await expect(page.locator("#local-btn-files")).toBeVisible();
    });
  }

  test("a module that never comes: it says so, and Try again opens the start screen", async ({ page }) => {
    await page.clock.install();
    const silent = await fault(page, "**/src/core/objects/gsps.js", "hang");
    await page.goto(OWN_PAGE(), { waitUntil: "commit" });
    await expect.poll(() => silent.asked).toBeGreaterThan(0);
    await page.clock.runFor(MINUTE);
    await expect(page.locator("#viewer [role=alert]")).toContainText("did not arrive in 60 s");
    silent.lift();
    await page.getByRole("button", { name: "Try again" }).click();
    await expect(page.locator("#local-btn-files")).toBeVisible();
  });

  test("a script refused: it says so, and Try again opens the start screen", async ({ page }) => {
    await fault(page, "**/src/viewer/suv.js", "refuse", 2);
    await page.goto(OWN_PAGE());
    await expect(page.locator("#viewer [role=alert]")).toContainText("suv.js could not be loaded");
    await page.getByRole("button", { name: "Try again" }).click();
    await expect(page.locator("#local-btn-files")).toBeVisible();
  });

  test("none of the page's scripts comes: the page says that it takes long", async ({ page }) => {
    await fault(page, "**/app/page*.js", "refuse");
    await page.goto(OWN_PAGE());
    const slow = page.locator("#viewer .page-slow");
    await expect(slow).toBeHidden();
    await expect(slow).toBeVisible({ timeout: 15000 });
  });

  test("the workers refused: a pick says so, the pickers are there and the next pick opens", async ({ page }) => {
    const refused = await fault(page, WORKER, "refuse");
    await page.goto(OWN_PAGE());
    await expect(page.locator("#local-btn-files")).toBeVisible();
    await openFiles(page, [repoFile("mr_rle.dcm")]);
    await expect(page.locator("#local-start-message")).toContainText("no decode worker could be started");
    await expect(page.locator("#local-btn-files")).toBeVisible();
    refused.lift();
    await openFiles(page, [repoFile("mr_rle.dcm")]);
    await expectImage(page);
  });
});

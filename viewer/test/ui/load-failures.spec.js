const { test, expect } = require("./fixtures");
const { hostPage, expectImage, CSP } = require("./host-page");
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

// Runs the page's clock by the minute until `result` settles, and gives what it gave. One minute need not do: the clock
// jumps while the last files and the workers' words are still on their way, and each that comes begins the minute again.
// What is left of it then would pass in real time.
async function runUntilEnded(page, result, minutes = 8) {
  const isWaiting = Symbol("waiting");
  for (let n = 0; n < minutes; n += 1) {
    await page.clock.runFor(MINUTE);
    const pause = new Promise((resolve) => setTimeout(resolve, 500, isWaiting));
    const value = await Promise.race([result, pause]);
    if (value !== isWaiting) return value;
  }
  throw new Error(`it still waits after ${minutes} minutes of the page's clock`);
}

// What mount and opened give, and what the page says.
const mounting = (page) =>
  page.evaluate(async () => {
    const say = (error) => ({
      code: error.code,
      cause: error.cause && error.cause.message,
      text: document.getElementById("viewer").innerText,
    });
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

// Two decode workers, however few cores there are: two of them are left to the page.
const severalWorkers = (page) => page.addInitScript(() => Object.defineProperty(navigator, "hardwareConcurrency", { value: 4 }));

// What the page says once `quarters` of the wasm file at `url` have come (server.js): the file's size is the build's, much
// larger where there was no wasm-opt.
async function saysOf(url, quarters) {
  const { byteLength } = await (await fetch(url)).arrayBuffer();
  return `Loading the viewer... ${(Math.ceil((byteLength * quarters) / 4) / 1e6).toFixed(1)} MB`;
}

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
    expect(opened.text).toContain("The viewer's own files could not be loaded. Check the connection");
    refused.lift();
    await closeAndOpen(page);
  });

  test(`the workers' ${what} never comes: opened says so after a minute`, async ({ page }) => {
    await page.clock.install();
    await hostPage(page);
    const silent = await fault(page, pattern, "hang");
    const result = mounting(page);
    await expect.poll(() => silent.asked, { timeout: 20000 }).toBeGreaterThan(0);
    const { opened } = await runUntilEnded(page, result);
    expect(opened.code).toBe("DV_WORKERS_UNAVAILABLE");
    expect(opened.cause).toMatch(/no answer for 60 s|did not arrive in 60 s/);
    silent.lift();
    await page.clock.resume();
    await closeAndOpen(page);
  });
}

test("what a worker says in the middle of the minute begins it again", async ({ page }) => {
  await page.addInitScript(() => {
    window.__workers = [];
    window.Worker = class extends Worker {
      constructor(...args) {
        super(...args);
        window.__workers.push(this);
      }
    };
  });
  await page.clock.install();
  await hostPage(page);
  const silent = await fault(page, MODULE, "hang");
  let ended = null;
  const result = mounting(page).then((value) => (ended = value));
  await expect.poll(() => silent.asked, { timeout: 20000 }).toBeGreaterThan(0);
  for (let n = 0; n < 3; n += 1) {
    await page.evaluate(() => {
      for (const worker of window.__workers) worker.dispatchEvent(new MessageEvent("message", { data: { alive: true } }));
    });
    await page.clock.runFor(MINUTE / 2);
    expect(ended).toBe(null);
  }
  expect((await runUntilEnded(page, result)).opened.code).toBe("DV_WORKERS_UNAVAILABLE");
  silent.lift();
  await page.clock.resume();
  await closeAndOpen(page);
});

// The server holds the request, and no route is left: with one Playwright turns the browser's cache off, which is what
// holds the next request for the same address.
test("closed while the workers' script stands still, the line is back: the next mount opens at once", async ({
  page,
}) => {
  const held = [];
  page.context().on("request", (request) => /worker-start\.js/.test(request.url()) && held.push(request.url()));
  await hostPage(page);
  await page.unrouteAll();
  await page.context().addCookies([{ name: "hold", value: "worker-start.js", url: process.env.DV_UITEST_WEB }]);
  const opened = page.evaluate(async () => (await window.__host.mount()).opened.catch((error) => error.name));
  await expect.poll(() => held.length).toBeGreaterThan(0);
  await page.waitForTimeout(500);
  await page.evaluate(() => window.__host.session.close());
  expect(await opened).toBe("AbortError");
  await page.context().clearCookies();
  const start = Date.now();
  expect(await mounting(page)).toBe("opened");
  expect(Date.now() - start).toBeLessThan(10000);
  await expectImage(page);
});

test("one worker that never comes holds nothing up", async ({ page }) => {
  await severalWorkers(page);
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
    const { mount } = await runUntilEnded(page, result);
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

test("a wasm file that takes minutes but keeps arriving: the page says how far it is, and opens", async ({ page }) => {
  test.setTimeout(90000);
  await page.clock.install();
  await hostPage(page);
  let asked = 0;
  let url;
  const line = `line-${Date.now()}-${Math.random()}`;
  await page.context().route(WASM, (route) => {
    asked += 1;
    url = route.request().url();
    return route.continue({ url: `${route.request().url()}?pieces=${line}` });
  });
  let ended = null;
  const result = mounting(page).then((value) => (ended = value));
  await expect.poll(() => asked, { timeout: 20000 }).toBeGreaterThan(0);
  await page.waitForTimeout(500);
  // It speaks of it once it takes longer than a moment.
  for (const text of ["Reading the files...", await saysOf(url, 2), await saysOf(url, 3)]) {
    await fetch(`${process.env.DV_UITEST_WEB}/pieces/${line}`);
    // The workers' clock is not the page's: they have the time to say that they are there.
    await page.waitForTimeout(5500);
    await page.clock.runFor(45 * 1000);
    expect(ended).toBe(null);
    await expect(page.locator("#viewer")).toContainText(text);
  }
  await fetch(`${process.env.DV_UITEST_WEB}/pieces/${line}`);
  await page.clock.resume();
  expect(await result).toBe("opened");
  await expectImage(page);
  expect(asked, "one download for the page and its workers").toBe(1);
});

test("a line that is gone for a moment: every file refused, and the next mount opens at once", async ({ page }) => {
  await hostPage(page);
  // Not the entry itself: a module that was refused is the browser's to remember, and the host's to ask for again.
  await page.evaluate(() => import(window.__host.module));
  const refused = await fault(page, /\/src\/|\/app\/vendor\//, "refuse");
  const { mount } = await mounting(page);
  expect(mount.code).toBe("DV_LOAD_FAILED");
  expect(refused.asked).toBeGreaterThan(50);
  refused.lift();
  const start = Date.now();
  await closeAndOpen(page);
  expect(Date.now() - start).toBeLessThan(15000);
});

for (const how of ["comes", "breaks"]) {
  test(`mount: suv.js is given up, the next mount opens, and then the old request ${how}: nothing runs again`, async ({
    page,
  }) => {
    await page.clock.install();
    await hostPage(page);
    const held = [];
    await page.context().route("**/src/viewer/suv.js*", (route) => (held.length ? route.continue() : held.push(route)));
    const result = mounting(page);
    await expect.poll(() => held.length, { timeout: 20000 }).toBe(1);
    expect((await runUntilEnded(page, result)).mount.code).toBe("DV_LOAD_FAILED");
    await page.clock.resume();
    await closeAndOpen(page);
    const names = () => Object.keys(window).filter((name) => name.startsWith("DV"));
    await page.evaluate(`window.__was = new Map((${names})().map((name) => [name, window[name]]))`);
    await (how === "comes" ? held[0].continue() : held[0].abort("connectionreset")).catch(() => {});
    await page.waitForTimeout(1000);
    const replaced = await page.evaluate(() => [...window.__was].filter(([n, v]) => window[n] !== v).map(([n]) => n));
    expect(replaced).toEqual([]);
    await expectImage(page);
    await page.evaluate(() => window.__host.session.close());
    await closeAndOpen(page);
  });
}

test("a worker that is there and then never answers: opened says so", async ({ page }) => {
  test.setTimeout(60000);
  const stub = `self.onmessage = ({ data }) => {
    if (data.op === "header") fetch("/asked-for-headers");
    else if (data.id !== undefined) self.postMessage({ id: data.id, ok: true, result: { videoSyntaxes: [] } });
  };`;
  await page.clock.install();
  await hostPage(page);
  let jobs = 0;
  await page.context().route("**/asked-for-headers", (route) => ((jobs += 1), route.fulfill({ status: 204 })));
  for (const script of ["worker-start.js", "decode-worker.js"])
    await page.context().route(`**/src/core/decode/${script}`, (route) =>
      route.fulfill({ contentType: "text/javascript", body: stub }),
    );
  const result = mounting(page);
  await expect.poll(() => jobs, { timeout: 20000 }).toBeGreaterThan(0);
  const { opened } = await runUntilEnded(page, result); // each job is tried on one more worker
  expect(opened.code).toBe("DV_WORKERS_UNAVAILABLE");
  expect(opened.text).toContain("The viewer stopped while it read the files");
});

test("the writer of objects: its wasm file refused, the next call has it", async ({ page }) => {
  await hostPage(page);
  const refused = await fault(page, WASM, "refuse");
  const start = () =>
    page.evaluate(async (base) => {
      await import(`${base}/src/core/objects/index.js`);
      return window.DVObjects.initObjects().then(
        () => "ready",
        (error) => error.code,
      );
    }, process.env.DV_UITEST_BASE);
  expect(await start()).toBe("DV_LOAD_FAILED");
  refused.lift();
  expect(await start()).toBe("ready");
});

test("prepare.js imported while the wasm file is refused: it says so when asked, and load() tries again", async ({
  page,
}) => {
  test.skip(!!process.env.DV_UITEST_SITE, "src/prepare is not a part of a built site");
  await hostPage(page);
  const refused = await fault(page, WASM, "refuse");
  const prepare = (run) =>
    page.evaluate(`import("/src/prepare/index.js").then(${run}).catch((error) => error.code || String(error))`);
  expect(await prepare((P) => P.createPreparer({ workers: 1 }))).toBe("DV_LOAD_FAILED");
  expect(await prepare((P) => P.load())).toBe("DV_LOAD_FAILED");
  refused.lift();
  const formats = (P) => P.load().then(() => Object.keys(P.createPreparer({ workers: 1 }).formats()));
  expect(await prepare(formats)).toEqual(["index", "thumb", "frames", "volume"]);
});

test("load() and a mount at the same time: one loading", async ({ page }) => {
  await hostPage(page, { body: '<div id="viewer"></div><div id="other"></div>' });
  const suv = await fault(page, "**/src/viewer/suv.js*", "hang", 0);
  const loaded = page.evaluate(async () => {
    const { load } = await import(window.__host.module);
    const other = document.getElementById("other");
    const loading = load(other);
    const mounted = window.__host.open();
    other.remove(); // the other's element goes while its files are on their way
    await Promise.all([loading, mounted]);
  });
  await loaded;
  await expectImage(page);
  expect(suv.asked).toBeLessThanOrEqual(2);
});

// The wasm file comes only by piece(), a quarter each, until lift(), for the requests after it. asked and ended: how many
// requests there were, and how many of them were given up.
async function stalledWasm(page) {
  const state = { asked: 0, url: null, ended: 0, isOver: false, name: `line-${Date.now()}-${Math.random()}` };
  page.context().on("requestfailed", (request) => /_bg\.wasm/.test(request.url()) && (state.ended += 1));
  await page.context().route(WASM, (route) => {
    state.asked += 1;
    state.url = route.request().url();
    if (state.isOver) return route.continue();
    return route.continue({ url: `${route.request().url()}?pieces=${state.name}` });
  });
  state.piece = () => fetch(`${process.env.DV_UITEST_WEB}/pieces/${state.name}`);
  state.lift = () => {
    state.isOver = true;
  };
  return state;
}

for (const after of [0, 250, 800, 6000]) {
  test(`the wasm file stands still, the viewer is closed after ${after} ms, the line is back: the next mount opens`, async ({
    page,
  }) => {
    await hostPage(page);
    const wasm = await stalledWasm(page);
    const closed = page.evaluate(async (ms) => {
      const session = await window.__host.mount();
      const opened = session.opened.catch((error) => error.name);
      await new Promise((resolve) => setTimeout(resolve, ms));
      await session.close();
      return opened;
    }, after);
    if (after) {
      await expect.poll(() => wasm.asked).toBe(1);
      await wasm.piece();
    }
    expect(await closed).toBe("AbortError");
    if (after) await expect.poll(() => wasm.ended, "nobody downloads the rest").toBe(1);
    wasm.lift();
    const start = Date.now();
    expect(await mounting(page)).toBe("opened");
    expect(Date.now() - start).toBeLessThan(10000);
    await expectImage(page);
  });
}

test("two wait for the wasm file and one is closed: the other opens, with the same download", async ({ page }) => {
  await hostPage(page);
  const wasm = await stalledWasm(page);
  const other = page.evaluate(async () => {
    const { load } = await import(window.__host.module);
    await load(document.body);
    const source = () => window.__host.provider().then((provider) => window.DVStudySource.wasm({ provider }));
    const [closed, kept] = [await source(), await source()];
    closed.ready.catch(() => {});
    window.__close = () => closed.close();
    return kept.ready.then((ready) => ready.patients.length);
  });
  await expect.poll(() => wasm.asked).toBe(1);
  await page.waitForFunction(() => window.__close);
  await wasm.piece();
  await page.evaluate(() => window.__close());
  for (let n = 0; n < 3; n += 1) await wasm.piece();
  expect(await other).toBe(1);
  expect([wasm.asked, wasm.ended]).toEqual([1, 0]);
});

test("a save waits for a wasm file that is silent: a mount some seconds later is not bound to it", async ({ page }) => {
  await hostPage(page);
  const wasm = await stalledWasm(page);
  await page.evaluate(async (base) => {
    await import(`${base}/src/core/objects/index.js`);
    window.DVObjects.initObjects().catch(() => {});
  }, process.env.DV_UITEST_BASE);
  await expect.poll(() => wasm.asked).toBe(1);
  await page.waitForTimeout(5500);
  wasm.lift();
  expect(await mounting(page)).toBe("opened");
  expect(wasm.asked).toBe(2);
});

test("a host's worker that gets no init: opened says so after a minute", async ({ page }) => {
  await page.clock.install();
  await hostPage(page);
  const result = page.evaluate(async (base) => {
    const { load } = await import(window.__host.module);
    await load(document.body);
    const provider = await window.__host.provider();
    const createWorker = () => {
      window.__made = true;
      return new Worker(`${base}/src/core/decode/decode-worker.js`, { type: "module" });
    };
    return window.DVStudySource.wasm({ provider, createWorker }).ready.catch((error) => [error.code, error.message]);
  }, process.env.DV_UITEST_BASE);
  await page.waitForFunction(() => window.__made);
  // Longer than the 5 s after which a worker that waits for its decoder says that it is there.
  for (let n = 0; n < 2; n += 1) {
    await page.waitForTimeout(5500);
    await page.clock.runFor(MINUTE / 2);
  }
  const ended = await Promise.race([result, new Promise((resolve) => setTimeout(resolve, 2000, "waits"))]);
  expect(ended).toEqual(["DV_WORKERS_UNAVAILABLE", expect.stringContaining("no answer for 60 s")]);
});

// The workers' files have the policy they are served with, not the page's.
test("a page whose policy allows no wasm and no requests: the workers load it themselves", async ({
  page,
  consoleErrors,
}) => {
  consoleErrors.allow(/Content Security Policy/);
  await severalWorkers(page);
  await hostPage(page, { csp: CSP.replace(" 'wasm-unsafe-eval'", "").replace("connect-src 'self'; ", "") });
  // Each of them says how far it is.
  const wasm = await stalledWasm(page);
  const result = mounting(page);
  await expect.poll(() => wasm.asked).toBeGreaterThan(1);
  await page.waitForTimeout(1500);
  await wasm.piece();
  await expect(page.locator("#viewer")).toContainText(await saysOf(wasm.url, 1));
  for (let n = 0; n < 3; n += 1) await wasm.piece();
  expect(await result).toBe("opened");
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
    const alert = page.locator("#viewer [role=alert]");
    await runUntilEnded(page, alert.waitFor());
    await expect(alert).toContainText("did not arrive in 60 s");
    silent.lift();
    await page.getByRole("button", { name: "Try again" }).click();
    await expect(page.locator("#local-btn-files")).toBeVisible();
  });

  test("a script refused: it says so, and Try again opens the start screen", async ({ page }) => {
    await fault(page, "**/src/viewer/suv.js*", "refuse", 2);
    await page.goto(OWN_PAGE());
    await expect(page.locator("#viewer [role=alert]")).toContainText("suv.js could not be loaded");
    await page.getByRole("button", { name: "Try again" }).click();
    await expect(page.locator("#local-btn-files")).toBeVisible();
  });

  test("none of the page's scripts comes: the page says that it takes long", async ({ page }) => {
    await fault(page, "**/app/page*.js", "refuse");
    await page.goto(OWN_PAGE(), { waitUntil: "load" });
    const slow = page.locator("#viewer .page-slow");
    await expect(slow).toBeHidden();
    await expect(slow).toBeVisible({ timeout: 15000 });
  });

  test("the workers refused: a pick says so, the pickers are there and the next pick opens", async ({ page }) => {
    const refused = await fault(page, WORKER, "refuse");
    await page.goto(OWN_PAGE());
    await expect(page.locator("#local-btn-files")).toBeVisible();
    await openFiles(page, [repoFile("mr_rle.dcm")]);
    await expect(page.locator("#local-start-message")).toContainText("The viewer's own files could not be loaded");
    await expect(page.locator("#local-btn-files")).toBeVisible();
    refused.lift();
    await openFiles(page, [repoFile("mr_rle.dcm")]);
    await expectImage(page);
  });
});

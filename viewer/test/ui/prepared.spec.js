const { test, expect } = require("./fixtures");
const { storagePage } = require("./storage-page");
const { addStation, surfacePage, shownIn } = require("./station");

// A study whose prepared assets the host has (docs/viewer-host-contract.md 5): what is on the screen is what the files give, no
// decode worker is asked for anything, and assets that come while the study is open change nothing that is shown.

const HTJ2K = "1.2.840.10008.1.2.4.201";
const J2K = "1.2.840.10008.1.2.4.90";

let kit = null; // {K, F, studies}: made once
async function studies() {
  if (kit) return kit;
  const K = await import("../storage-kit.mjs");
  const { F, wasm } = K;
  const shape = { frames: 10, rows: 24, cols: 20, ts: HTJ2K };
  const htj2k = (files) => files.map((f) => wasm.transcode(f.bytes || f, HTJ2K));
  const made = {
    "a grey stack": { files: F.gridStack(wasm, {}).map((f) => wasm.transcode(f.bytes, J2K)), images: 3, volume: true },
    "a multi-frame object with a rescale for each frame": { files: [F.enhancedVolume(wasm, { ...shape, slopes: [1, 2] }).bytes], images: 3, volume: true },
    "a window for each frame": { files: [F.perFrameWindows(wasm, { frames: 5, rows: 8, cols: 16, ts: HTJ2K }).bytes], images: 5 },
    "signed and unsigned images": { files: htj2k(F.mixedSlopeStack(wasm, { signed: [false, true] })), images: 2 },
    "a tilted volume": { files: [F.enhancedVolume(wasm, { ...shape, tilt: 20 }).bytes], images: 2, volume: true },
    "a colour clip": { files: [F.colourClip(wasm, { frames: 3, rows: 32, cols: 40, ts: HTJ2K }).bytes], images: 3 },
    "a colour JPEG baseline cine": { files: [F.colourClip(wasm, { frames: 4, rows: 32, cols: 48, ts: "1.2.840.10008.1.2.4.50" }).bytes], images: 4 },
  };
  for (const one of Object.values(made)) {
    one.objects = one.files.map((bytes) => {
      const { bytes: file, ...object } = K.objectOf(bytes);
      return { ...object, base64: Buffer.from(file).toString("base64") };
    });
  }
  return (kit = made);
}

// Counts what the workers of the page are asked for: window.__ops, {op: n}.
const countJobs = () => {
  const { postMessage } = Worker.prototype;
  window.__ops = {};
  Worker.prototype.postMessage = function (msg, ...rest) {
    if (msg && msg.op) window.__ops[msg.op] = (window.__ops[msg.op] || 0) + 1;
    return postMessage.call(this, msg, ...rest);
  };
};
const DECODING = ["header", "frame", "render", "volumePlan", "volumeFinish", "wsiLayout"];
const decodeJobs = (page) => page.evaluate((ops) => Object.fromEntries(ops.filter((op) => window.__ops[op]).map((op) => [op, window.__ops[op]])), DECODING);

// The study is in the storage, whole. window.__s.prepare() -> its assets, as the host's preparing makes them.
async function store(page, objects) {
  await storagePage(page, { list: false });
  await page.evaluate(
    async ({ objects, root }) => {
      const s = window.__s;
      s.all = objects.map(({ base64, ...o }) => ({ ...o, bytes: Uint8Array.from(atob(base64), (c) => c.charCodeAt(0)) }));
      s.made.studyUid = s.all[0].study;
      s.study = s.storage.study(s.made.studyUid);
      s.study.list(s.all, { listing: "complete", summary: s.synthetic.summaryOf(s.made.studyUid, s.all) });
      for (const { sop } of s.all) await s.study.arrive(sop);
      s.prepare = async () => {
        const { createPreparer } = await import(`${root}/src/prepare/index.js`);
        const preparer = createPreparer({ workers: 2 });
        const handle = await s.storage.open(s.made.studyUid);
        const { instances, listing } = s.study.snapshot();
        const headers = instances.map(({ sop }) => ({ sop, dicom: s.all.find((o) => o.sop === sop).header }));
        const assets = [];
        for (const item of preparer.plan(instances, headers, listing)) assets.push(...(await preparer.run(item, { handle })));
        handle.close();
        preparer.close();
        return assets;
      };
    },
    { objects, root: process.env.DV_UITEST_BASE },
  );
}

// What the first pane shows of the study: PNGs by name, taken from the screen.
async function screens(page, { images, volume }) {
  const shots = {};
  const area = page.locator("#viewer .viewport-area").first();
  const idle = () => expect.poll(() => page.evaluate(() => globalThis.DV.viewportGrid.controllers[0].showsItsContent), { timeout: 30000 }).toBe(true);
  // Until it looks the same twice: a window or a finer texture may follow.
  const take = async (name) => {
    await idle();
    let last = await area.screenshot();
    await expect.poll(async () => {
      const now = await area.screenshot();
      const same = now.equals(last);
      last = now;
      return same;
    }, { timeout: 15000, intervals: [250] }).toBe(true);
    shots[name] = last;
  };
  // A lossy file's stored image (JPEG baseline) is "compressed": what the file has, all of it.
  await expect(page.locator("#viewer .viewport-pane").first()).toHaveAttribute("data-picture", /^(full|reduced|compressed)$/, { timeout: 30000 });
  await take("image 1");
  for (let i = 2; i <= images; i += 1) {
    await page.evaluate(() => window.__s.scroll());
    await take(`image ${i}`);
  }
  for (const view of volume ? ["coronal", "sagittal"] : []) {
    await page.evaluate((v) => globalThis.DV.viewportGrid.controllers[0].setMprView(v), view);
    await expect.poll(() => page.evaluate(() => {
      const { mprController: mpr } = globalThis.DV.viewportGrid.controllers[0];
      const drawn = mpr.gpuRenderer && mpr.gpuRenderer._lastDraw;
      return mpr.active && !mpr.buildingVolume && !!drawn && drawn.method === "drawPlane" && mpr.currentView;
    }), { timeout: 60000 }).toBe(view);
    await take(view);
  }
  return shots;
}

const NAMES = ["a grey stack", "a multi-frame object with a rescale for each frame", "a window for each frame", "signed and unsigned images", "a tilted volume", "a colour clip", "a colour JPEG baseline cine"];
for (const name of NAMES) {
  test(`${name}: the same on the screen prepared and not, and no decode call when it is`, async ({ page }) => {
    test.setTimeout(120000);
    const study = (await studies())[name];
    await page.addInitScript(countJobs);
    await store(page, study.objects);
    await page.evaluate(() => window.__s.open());
    const unprepared = await screens(page, study);
    const { frame, render = 0 } = await decodeJobs(page);
    expect(frame).toBeGreaterThan(0);
    // A render is the series list's picture, never a stand-in for the pane's image.
    expect(render).toBeLessThanOrEqual(1);
    await page.evaluate(async () => {
      const s = window.__s;
      await s.session.close();
      s.study.prepared.add(...(await s.prepare()));
      window.__ops = {};
      s.study.calls.readable = 0;
      await s.open();
    });
    const prepared = await screens(page, study);
    expect(await decodeJobs(page)).toEqual({});
    expect(await page.evaluate(() => window.__s.study.calls.readable)).toBe(0);
    expect(Object.keys(prepared)).toEqual(Object.keys(unprepared));
    for (const [what, png] of Object.entries(unprepared)) expect(prepared[what].equals(png), what).toBe(true);
    // The pictures say something: no two images look the same.
    expect(new Set(Object.values(unprepared).map((png) => png.toString("base64"))).size).toBe(Object.keys(unprepared).length);
  });
}

test("assets that come while the study is open: what is shown stays, and what isn't decoded yet comes from them", async ({ page }) => {
  const { "a grey stack": grey, "a colour clip": colour } = await studies();
  // Two series of one study.
  const study = grey.objects[0].study;
  const moved = colour.objects.map((o) => ({ ...o, study, header: { ...o.header, "0020000D": { vr: "UI", Value: [study] } } }));
  await page.addInitScript(countJobs);
  await store(page, [...grey.objects, ...moved]);
  // The second one's file comes with the assets.
  await page.evaluate(async (sop) => {
    const s = window.__s;
    s.assets = await s.prepare();
    s.study.withdraw(sop);
    await s.open();
  }, moved[0].sop);
  await expect(page.locator("#viewer .viewport-pane").first()).toHaveAttribute("data-picture", /^(full|reduced)$/, { timeout: 30000 });
  await expect.poll(() => page.evaluate(() => globalThis.DV.viewportGrid.controllers[0].showsItsContent)).toBe(true);
  // On the screen: the other pane, whose file isn't there, holds it back a moment (quiet-open).
  await expect.poll(() => page.evaluate(() => window.__s.level())).not.toBeNull();
  // The whole first series has been decoded, from its files.
  await expect.poll(async () => (await decodeJobs(page)).frame).toBeGreaterThanOrEqual(grey.objects.length);
  await expect.poll(() => page.evaluate((uid) => globalThis.DV.studyStore.source.loadCounts(uid).source, study)).toBe(grey.objects.length);
  const seen = await page.evaluate(async (sop) => {
    const s = window.__s;
    const levels = new Set();
    let on = true;
    const look = () => {
      levels.add(s.level());
      if (on) requestAnimationFrame(look);
    };
    look();
    window.__ops = {};
    s.study.prepared.asked = [];
    s.study.prepared.add(...s.assets);
    await s.study.arrive(sop);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    on = false;
    return [...levels];
  }, moved[0].sop);
  expect(seen).toHaveLength(1);
  expect(seen[0]).not.toBeNull();
  expect((await decodeJobs(page)).frame).toBeUndefined();
  await page.evaluate(() => document.querySelectorAll("#viewer .thumb-item .series-thumb-media")[1].click());
  await expect.poll(() => page.evaluate(() => globalThis.DV.viewportGrid.controllers[0].showsItsContent), { timeout: 15000 }).toBe(true);
  expect((await decodeJobs(page)).frame).toBeUndefined();
  const asked = await page.evaluate(() => window.__s.study.prepared.asked);
  expect(asked.filter((key) => key.kind === "frames").map((key) => key.uid)).toContain(moved[0].sop);
});

for (const times of [1, 8]) {
  test(`an image whose file can't be had ${times === 1 ? "once" : `${times} times`} after its index was used: the pane shows it by itself`, async ({ page }) => {
    test.setTimeout(90000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => message.type() === "error" && errors.push(message.text()));
    const { "a grey stack": grey } = await studies();
    await store(page, grey.objects);
    await page.evaluate(async (times) => {
      const s = window.__s;
      s.study.prepared.add(...(await s.prepare()).filter((a) => a.key.kind === "index"));
      // The pane's images wait for the store until the file has been refused to the series list's picture, and then go on at
      // once, while the file is looked at again.
      s.refused = 0;
      s.study.prepared.before = async (call, key) => {
        for (let i = 0; call === "get" && key.kind === "frames" && !s.refused && i < 100; i += 1) await new Promise((resolve) => setTimeout(resolve, 2));
      };
      s.study.before = async (call) => {
        if (call !== "readable") return;
        if (s.refused < times) {
          s.refused += 1;
          throw new Error("busy");
        }
        await new Promise((resolve) => setTimeout(resolve, 300));
      };
      await s.open();
    }, times);
    await expect(page.locator("#viewer .viewport-pane").first()).toHaveAttribute("data-picture", /^(full|reduced)$/, { timeout: 45000 });
    await expect.poll(() => page.evaluate(() => globalThis.DV.viewportGrid.controllers[0].showsItsContent), { timeout: 15000 }).toBe(true);
    expect(await page.evaluate(() => [window.__s.refused, window.__s.study.prepared.asked.some((key) => key.kind === "index"), window.__s.level() !== null])).toEqual([times, true, true]);
    expect(errors.filter((text) => /WorkerReadable/.test(text))).toEqual([]);
  });
}

// ---- on another screen (docs/viewer-host-contract.md section 7) ----

// A study of `first` and a colour clip, prepared, one in the page and one in the window of screen 2.
async function onTwoScreens(page, first = "a grey stack") {
  const { [first]: grey, "a colour clip": colour } = await studies();
  const study = grey.objects[0].study;
  const moved = colour.objects.map((o) => ({ ...o, study, header: { ...o.header, "0020000D": { vr: "UI", Value: [study] } } }));
  await page.addInitScript(countJobs);
  await store(page, [...grey.objects, ...moved]);
  await addStation(page, { screens: ["2"] });
  await page.evaluate(
    async (root) => {
      const s = window.__s;
      const { viewerPage } = await import(`${root}/src/testing/page.js`);
      Object.defineProperty(s, "other", { get: () => viewerPage(window.__station.windows["2"].document.body) });
      s.there = () => window.DV.viewportGrid.controllers.find((c) => c.surfaceId !== "main");
      s.study.prepared.add(...(await s.prepare()));
      window.__ops = {};
      s.study.calls.readable = 0;
      await s.open({ station: window.__station.host });
    },
    process.env.DV_UITEST_BASE,
  );
  const other = await surfacePage(page.context(), "2");
  await showsThere(page);
  return other;
}
const showsThere = (page) => expect.poll(() => page.evaluate(() => !!window.__s.there() && window.__s.there().showsItsContent), { timeout: 30000 }).toBe(true);

test("on another screen: a series comes from what was prepared, without a file or a decode call", async ({ page }) => {
  const other = await onTwoScreens(page);
  await expect(page.locator("#viewer .viewport-pane").first()).toHaveAttribute("data-picture", /^(full|reduced)$/, { timeout: 30000 });
  const clip = await page.evaluate(() => window.__s.all.at(-1).sop);
  expect(await page.evaluate(() => window.__s.there().getSelectedImageInstance().sopInstanceUID)).toBe(clip);
  expect(await page.evaluate(() => window.__s.other.level(0))).not.toBeNull();
  // The next frame there, by its own wheel.
  const pane = await other.locator(".viewport-area").first().boundingBox();
  await other.mouse.move(pane.x + pane.width / 2, pane.y + pane.height / 2);
  await other.mouse.wheel(0, 100);
  await expect.poll(() => page.evaluate(() => window.__s.there().selectedFrameIndex)).toBe(1);
  await showsThere(page);
  expect(await decodeJobs(page)).toEqual({});
  expect(await page.evaluate(() => window.__s.study.calls.readable)).toBe(0);
  const read = await page.evaluate(() => window.__s.study.prepared.asked.map((key) => `${key.kind} ${key.uid}`));
  expect(read).toContain(`frames ${clip}`);
});

test("on another screen: a plane of a prepared volume goes with the study when it is taken back, and when an image of it is", async ({ page }) => {
  const other = await onTwoScreens(page, "a tilted volume"); // of which the volume is prepared too
  await page.evaluate(() => {
    const [{ study, series }] = window.__s.all;
    return window.__s.session.layout.set({ screens: [{ screenId: "2", rows: 1, cols: 1, panes: [{ study, series, view: "coronal" }] }] });
  });
  const isPlane = () => page.evaluate(() => {
    const { mprController: mpr } = window.__s.there();
    return mpr.active && !mpr.buildingVolume && !!mpr.gpuRenderer && !!mpr.gpuRenderer._lastDraw;
  });
  await expect.poll(isPlane, { timeout: 30000 }).toBe(true);
  expect(await decodeJobs(page)).toEqual({});
  const read = await page.evaluate(() => window.__s.study.prepared.asked.map((key) => key.kind));
  expect(read).toContain("volume");
  // Other bytes, other content: the stored volume isn't of this series any more.
  const inTheEvent = await page.evaluate(() => {
    const s = window.__s;
    const shown = new Promise((resolve) => {
      window.DV.studyViews.register({ name: "this test", shows: ["nothing"], replaced: () => resolve([s.level(0), s.other.level(0)]) });
    });
    s.study.withdraw(s.all[0].sop);
    return shown;
  });
  expect(inTheEvent).toEqual([expect.any(Number), null]); // the page shows the clip, which is as it was
  await page.evaluate(async () => {
    const s = window.__s;
    s.study.prepared.asked = [];
    await s.study.arrive(s.all[0].sop);
    s.study.revoke("access");
    s.left = [document.getElementById("viewer").innerHTML, s.other.level(0)];
  });
  expect(await page.evaluate(() => window.__s.left)).toEqual(["", null]);
  expect(await shownIn(other)).toMatchObject({ covered: true, image: false });
  await expect.poll(() => page.evaluate(() => window.__s.disk.clear().then(() => "", String)), { timeout: 2000 }).toBe("");
});

test("on another screen: a corrected name is there at once, over the prepared image; the old one never comes back from an index", async ({ page }) => {
  const other = await onTwoScreens(page);
  const before = await page.evaluate(() => window.__s.other.level(0));
  const name = await page.evaluate(() => window.__s.all[0].header["00100010"].Value[0].Alphabetic);
  const family = name.split("^").at(-1);
  await expect(other.locator("body")).toContainText(family);
  await page.evaluate(() => {
    const s = window.__s;
    const pn = { vr: "PN", Value: [{ Alphabetic: "CORRECTED^NAME" }] };
    for (const o of s.all) s.study.header(o.sop, { ...o.header, "00100010": pn });
    s.study.describe({ patientName: "CORRECTED^NAME" });
  });
  await expect(other.locator("body")).toContainText("CORRECTED");
  await expect(page.locator("#viewer #patient-info-meta")).toContainText("CORRECTED");
  expect(await page.evaluate(() => window.__s.other.level(0))).toBe(before);
  // The image's assets are as good as before: the next frames still come from them.
  await page.evaluate(() => (window.__ops = {}));
  const pane = await other.locator(".viewport-area").first().boundingBox();
  await other.mouse.move(pane.x + pane.width / 2, pane.y + pane.height / 2);
  await other.mouse.wheel(0, 100);
  await expect.poll(() => page.evaluate(() => window.__s.there().selectedFrameIndex)).toBe(1);
  await showsThere(page);
  expect((await decodeJobs(page)).frame).toBeUndefined();
  // Opened again: the index in the store names the old headers.
  await page.evaluate(async () => {
    await window.__s.session.close({ ask: false });
    await window.__s.open({ station: window.__station.host });
  });
  await showsThere(page);
  for (const where of [page, other]) {
    const text = await where.evaluate(() => document.body.innerText + [...document.querySelectorAll("[title]")].map((el) => el.title));
    expect(text).toContain("CORRECTED");
    expect(text).not.toContain(family);
  }
});

// ---- without a decode worker ----

const WORKERS = ["**/src/core/decode/decode-worker.js*", "**/src/core/decode/worker-start.js*"];

// The grey stack in the storage with its assets but those that `without` names by kind and place in the series, opened when
// the workers' scripts are refused ("refuse") or never come ("hang"). -> {asked: scripts asked for, lift()}.
async function openWithoutWorkers(page, how, without = () => false) {
  const { "a grey stack": grey } = await studies();
  await store(page, grey.objects);
  const places = await page.evaluate(async () => {
    const s = window.__s;
    s.assets = await s.prepare();
    s.study.calls.readable = 0;
    return s.assets.map(({ key }) => [key.kind, s.all.findIndex((o) => o.sop === key.uid)]);
  });
  const keep = places.map((of, i) => (without(...of) ? -1 : i)).filter((i) => i >= 0);
  await page.evaluate((list) => window.__s.study.prepared.add(...list.map((i) => window.__s.assets[i])), keep);
  const state = { asked: 0, isOver: false, lift: () => (state.isOver = true) };
  for (const pattern of WORKERS) {
    await page.context().route(pattern, (route) => {
      state.asked += 1;
      if (state.isOver) return route.continue();
      return how === "refuse" ? route.abort("connectionreset") : undefined;
    });
  }
  state.opened = await page.evaluate(async () => {
    const s = window.__s;
    return Promise.race([s.open().then(() => "opened", (error) => error.code || error.message), new Promise((resolve) => setTimeout(resolve, 8000, "waits"))]);
  });
  return state;
}
const shows = (page) => expect.poll(() => page.evaluate(() => [globalThis.DV.viewportGrid.controllers[0].showsItsContent, window.__s.level(0) !== null]), { timeout: 8000 }).toEqual([true, true]);
const note = (page) => page.locator("#viewer .viewer-not-here").first();

for (const how of ["refuse", "hang"]) {
  test(`all prepared, the workers' script ${how === "refuse" ? "refused" : "never comes"}: the study opens, and its images and planes are drawn`, async ({ page, consoleErrors }) => {
    consoleErrors.allow(/Failed to load resource/);
    const workers = await openWithoutWorkers(page, how);
    expect(workers.opened).toBe("opened");
    await shows(page);
    expect(workers.asked).toBeGreaterThan(0); // they start meanwhile
    const { "a grey stack": grey } = await studies();
    for (let i = 2; i <= grey.images; i += 1) {
      await page.evaluate(() => window.__s.scroll());
      await expect.poll(() => page.evaluate(() => globalThis.DV.viewportGrid.controllers[0].selectedSeriesImageIndex)).toBe(i - 1);
      await shows(page);
    }
    await page.evaluate(() => globalThis.DV.viewportGrid.controllers[0].setMprView("coronal"));
    await expect.poll(() => page.evaluate(() => {
      const { view, state } = window.__s.session.layout.get().screens[0].panes[0];
      return [view, state];
    }), { timeout: 8000 }).toEqual(["coronal", "ready"]);
    await expect(page.locator("#viewer")).not.toContainText("could not be loaded");
    expect(await page.evaluate(() => window.__s.study.calls.readable)).toBe(0);
  });
}

test("one image isn't prepared and the workers are refused: the study opens, that image says why, and is there once they can be had", async ({ page, consoleErrors }) => {
  consoleErrors.allow(/Failed to load resource/);
  const workers = await openWithoutWorkers(page, "refuse", (kind, at) => kind === "volume" || (kind === "frames" && at === 1));
  expect(workers.opened).toBe("opened");
  await shows(page);
  await page.evaluate(() => window.__s.scroll());
  await expect(note(page)).toHaveText(/^Image 2 of 10 could not be loaded: the viewer's own files are missing\. Check the connection/);
  expect(await page.evaluate(() => window.__s.session.layout.get().screens[0].panes[0].state)).toBe("failed");
  // The others are drawn as before, and this one when it is shown again.
  await page.evaluate(() => window.__s.scroll());
  await shows(page);
  workers.lift();
  await page.evaluate(() => globalThis.DV.viewportGrid.controllers[0].stepImageSelection(-1));
  await shows(page);
  expect(await page.evaluate(() => globalThis.DV.viewportGrid.controllers[0].selectedSeriesImageIndex)).toBe(1);
});

for (const view of ["coronal", "3d"]) {
  test(`one image isn't prepared and the workers are refused: ${view} goes back to the stack and says why`, async ({ page, consoleErrors }) => {
    consoleErrors.allow(/Failed to load resource|mpr/);
    const workers = await openWithoutWorkers(page, "refuse", (kind, at) => kind === "volume" || (kind === "frames" && at === 1));
    expect(workers.opened).toBe("opened");
    await shows(page);
    await page.evaluate((v) => globalThis.DV.viewportGrid.controllers[0].setMprView(v), view);
    await expect(page.locator("#viewer #status-text")).toHaveText(/could not load this series' volume: the viewer's own files are missing/, { timeout: 8000 });
  });
}

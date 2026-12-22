const fs = require("node:fs");
const path = require("node:path");
const { test, expect } = require("./fixtures");
const { storagePage } = require("./storage-page");
const { addStation, surfacePage } = require("./station");
const { hostPage, expectImage } = require("./host-page");

// quiet-open (docs/viewer-host-contract.md section 8): a study that a host opens comes on the screen without a sequence
// of other screens. The viewer is there at once with its chrome, never the start screen; its panes are black (no grey
// grid) and show nothing, no text either, until their first images come in one frame; the other screens' windows the
// same. Every frame of every window is noted (what a person sees, in words) from the window's first frame on.

const isDark = (rgb) => {
  const [r, g, b] = (rgb.match(/\d+/g) || []).map(Number);
  return rgb === "rgba(0, 0, 0, 0)" || r + g + b < 3 * 40;
};

async function recordFrames(context) {
  const frames = [];
  await context.exposeBinding("__frame", (source, frame) => frames.push(frame));
  await context.addInitScript(() => {
    const vis = (el) => !!el && el.checkVisibility({ visibilityProperty: true, opacityProperty: true });
    const look = () => {
      const root = document.querySelector(".dv-viewer");
      if (!root || !vis(root)) return { what: "nothing" };
      const panes = [...document.querySelectorAll(".viewport-pane")].filter(vis);
      const said = (el) => vis(el) && el.innerText.trim() !== "";
      return {
        what: "viewer",
        background: getComputedStyle(root).backgroundColor,
        start: vis(document.querySelector("#local-start")),
        // The status row's text (the page's, or its copy in a window on another screen).
        status: [...document.querySelectorAll(".status-text")].filter(vis).map((el) => el.innerText.trim()).join(" "),
        // A grid without a pane in it, and its colour: the gaps' grey, seen whole, is a grey screen.
        bare: [...document.querySelectorAll(".viewport-grid")].filter((g) => vis(g) && !g.querySelector(".viewport-pane")).map((g) => getComputedStyle(g).backgroundColor),
        panes: panes.length,
        areas: [...new Set(panes.map((p) => getComputedStyle(p.querySelector(".viewport-area")).backgroundColor))],
        images: panes.filter((p) => [...p.querySelectorAll(".viewer-gpu-canvas, .viewer-image")].some(vis)).length,
        words: panes.filter((p) => [...p.querySelectorAll(".viewer-placeholder, .viewport-hud")].some(said)).length,
      };
    };
    let last = "";
    const frame = () => {
      const now = look();
      const key = JSON.stringify(now);
      if (key !== last && window.__frame) {
        last = key;
        window.__frame({ t: performance.timeOrigin + performance.now(), window: (window.name || "host").replace("screen-", ""), ...now });
      }
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  });
  return frames;
}

// Every frame the browser draws of `page` (CDP screencast), as JPEGs in `dir`; -> what stops it.
async function screencast(page, dir) {
  const cdp = await page.context().newCDPSession(page);
  let n = 0;
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  cdp.on("Page.screencastFrame", async ({ data, sessionId }) => {
    fs.writeFileSync(path.join(dir, `${String(n++).padStart(3, "0")}.jpg`), Buffer.from(data, "base64"));
    await cdp.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
  });
  await cdp.send("Page.startScreencast", { format: "jpeg", quality: 60, everyNthFrame: 1, maxWidth: 480 });
  return () => cdp.send("Page.stopScreencast").catch(() => {});
}

// The frames of `dir`, side by side, as one PNG to look at.
async function strip(context, dir, out) {
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".jpg")).sort();
  const page = await context.newPage();
  const imgs = files.map((f) => `<img src="data:image/jpeg;base64,${fs.readFileSync(path.join(dir, f)).toString("base64")}">`).join("");
  await page.setContent(`<body style="margin:0;background:#888;display:flex;flex-wrap:wrap;gap:4px;width:${4 * 484}px">${imgs}</body>`);
  await page.screenshot({ path: out, fullPage: true });
  await page.close();
}

// The synthetic study, whole in the storage and prepared, as a host has it once it has made it ready.
async function prepared(page) {
  await page.evaluate(async (root) => {
    const s = window.__s;
    for (const { sop } of s.made.objects) await s.study.arrive(sop);
    const { createPreparer } = await import(`${root}/src/prepare/index.js`);
    const preparer = createPreparer({ workers: 2 });
    const handle = await s.storage.open(s.made.studyUid);
    const { instances, listing } = s.study.snapshot();
    const headers = instances.map(({ sop }) => ({ sop, dicom: s.made.objects.find((o) => o.sop === sop).header }));
    const assets = [];
    for (const item of preparer.plan(instances, headers, listing)) assets.push(...(await preparer.run(item, { handle })));
    handle.close();
    preparer.close();
    s.study.prepared.add(...assets);
  }, process.env.DV_UITEST_BASE);
}

// What the frames of one window do against the rules; [] when they keep to them.
function broken(frames, panes) {
  const out = [];
  const seen = frames.filter((f) => f.what === "viewer");
  if (!seen.length) return ["the viewer was never seen"];
  for (const f of seen) {
    if (f.start) out.push("the start screen was shown");
    if (!isDark(f.background)) out.push(`the viewer's background was ${f.background}`);
    if (f.bare.some((colour) => colour !== "rgb(0, 0, 0)")) out.push(`a grid without panes was ${f.bare.join("/")}`);
    if (f.areas.some((colour) => colour !== "rgb(0, 0, 0)")) out.push(`a pane was ${f.areas.join("/")}`);
    if (f.words && f.images < panes) out.push(`text in ${f.words} pane(s) with ${f.images} of ${panes} images`);
  }
  // A status text that comes and goes again during the open is a flash: what is said stays.
  const said = seen.map((f) => f.status);
  for (const [i, text] of said.entries()) if (text && said.slice(i).some((later) => later !== text)) out.push(`the status said "${text}", then "${said.slice(i).find((later) => later !== text)}"`);
  // The images come in one frame: from none to all of them, never some.
  if (seen.some((f) => f.images !== 0 && f.images !== panes)) out.push(`the images came one by one: ${seen.map((f) => f.images).join(" ")}`);
  return [...new Set(out)];
}

const scratch = (name) => process.env.DV_STRIP && path.join(process.env.DV_STRIP, name);
const both = (page) => page.evaluate(() => window.__s.level(0) !== null && window.__s.level(1) !== null);

test.describe("quiet open", () => {
  test("a prepared study: no start screen, no grey grid, no text before the images, and its panes come together", async ({ page, context }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const frames = await recordFrames(context);
    await storagePage(page);
    await prepared(page);
    const dir = scratch("quiet-open-frames");
    const stop = dir ? await screencast(page, dir) : null;
    await page.evaluate(() => window.__s.open());
    await expect.poll(() => both(page)).toBe(true);
    await page.waitForTimeout(600);
    const host = frames.filter((f) => f.window === "host");
    if (stop) {
      await stop();
      await strip(context, dir, `${dir}.png`);
    }
    expect(host.at(-1)).toMatchObject({ panes: 2, images: 2 });
    expect(broken(host, 2), JSON.stringify(host)).toEqual([]);
    expect(await page.evaluate(() => window.__s.session.features)).toContain("quiet-open");
    await page.evaluate(() => window.__s.session.close());
  });

  test("a window on another screen keeps to the same rules, and its panes come with the page's", async ({ page, context }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const frames = await recordFrames(context);
    await storagePage(page);
    await addStation(page, { screens: ["2"] });
    await prepared(page);
    await page.evaluate(() => window.__s.open({ station: window.__station.host }));
    await surfacePage(context, "2");
    await expect.poll(() => frames.some((f) => f.window === "2" && f.images > 0)).toBe(true);
    await expect.poll(() => frames.some((f) => f.window === "host" && f.images > 0)).toBe(true);
    await page.waitForTimeout(600);
    for (const name of ["host", "2"]) {
      const of = frames.filter((f) => f.window === name);
      expect(broken(of, of.at(-1).panes), `${name}: ${JSON.stringify(frames.map((f) => [Math.round(f.t % 100000), f.window, f.panes, f.images, f.words]))}`).toEqual([]);
    }
    // In one task: within a frame or two of each other, as two windows have their own frames.
    const revealed = (name) => frames.find((f) => f.window === name && f.images > 0).t;
    expect(Math.abs(revealed("host") - revealed("2"))).toBeLessThan(100);
    await page.evaluate(() => window.__s.session.close());
  });

  test("panes whose images take long: black, with a thin line after 400 ms and no text; one that is late doesn't hold the others back", async ({ page, context }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const frames = await recordFrames(context);
    await storagePage(page);
    // Listed, no bytes yet: the panes are laid out and wait.
    await page.evaluate(() => {
      window.__s.open();
    });
    await expect.poll(() => page.evaluate(() => document.querySelectorAll("#viewer .viewport-area").length)).toBe(2);
    // The line fades in over 300 ms from 400 ms after the veil: whole by 700 ms, on a busy machine a frame or two later.
    await page.waitForTimeout(700);
    const waiting = () =>
      page.evaluate(() => ({
        start: !!document.querySelector("#viewer #local-start")?.checkVisibility(),
        lines: [...document.querySelectorAll("#viewer .viewport-area")].map((a) => getComputedStyle(a, "::after").opacity),
        areas: [...document.querySelectorAll("#viewer .viewport-area")].map((a) => getComputedStyle(a).backgroundColor),
      }));
    await expect.poll(waiting, { timeout: 2000 }).toEqual({ start: false, lines: ["1", "1"], areas: ["rgb(0, 0, 0)", "rgb(0, 0, 0)"] });
    // The first series whole: its pane comes once the hold is over, without the second's.
    await page.evaluate(async () => {
      const s = window.__s;
      const first = s.made.objects[0].series;
      await s.arrive(s.made.objects.filter((o) => o.series === first).map((o) => o.sop));
    });
    await expect.poll(() => page.evaluate(() => window.__s.level(0) !== null), { timeout: 15000 }).toBe(true);
    // The recorder notes it at the next frame.
    await expect.poll(() => frames.some((f) => f.window === "host" && f.images > 0)).toBe(true);
    const host = frames.filter((f) => f.window === "host" && f.what === "viewer");
    expect(host.find((f) => f.images > 0).images).toBe(1);
    expect(host.filter((f) => !f.start && (f.words === 0 || f.images > 0)).length, JSON.stringify(host)).toBe(host.length);
    await page.evaluate(() => window.__s.arrive(window.__s.made.objects.map((o) => o.sop)));
    await expect.poll(() => both(page)).toBe(true);
    await page.evaluate(() => window.__s.session.close());
  });

  test("a host's files of two patients: the reader's choice is asked for, on the start screen, and the chosen one opens", async ({ page }) => {
    test.skip(!!process.env.DV_UITEST_SITE, "src/core is not a part of a built site");
    await hostPage(page);
    await page.evaluate(() => {
      window.__host.mount({ patient: "AB" });
    });
    const chooser = page.locator("#viewer #local-patient-chooser");
    await expect(chooser).toBeVisible({ timeout: 30000 });
    await expect(page.locator("#viewer #local-start-progress")).toBeHidden();
    const patients = chooser.locator(".local-patient");
    await expect(patients).toHaveCount(2);
    await patients.filter({ hasText: "SYNTHETIC, BRAVO" }).click();
    await expect(page.locator("#viewer #local-start")).toBeHidden();
    await expectImage(page);
    await expect(page.locator("#viewer #patient-info-meta")).toContainText("SYNTHETIC^BRAVO");
    expect(await page.evaluate(() => window.__host.session.opened.then((o) => !!o.studyUid))).toBe(true);
    await page.evaluate(() => window.__host.session.close());
  });

  test("a host's source with no study to open: the error stays alone, and the reading text never comes after it", async ({ page }) => {
    test.skip(!!process.env.DV_UITEST_SITE, "src/core is not a part of a built site");
    await hostPage(page);
    const code = await page.evaluate(async () => {
      const { source } = await window.__host.slow("A");
      source.studies = () => [];
      const session = await window.__host.mount({ source });
      return session.opened.then(() => "opened", (error) => error.code);
    });
    expect(code).toBe("DV_NO_STUDIES");
    await expect(page.locator("#viewer #local-start-message")).toContainText("could be opened");
    // Past the reading text's second: the status row says nothing.
    await page.waitForTimeout(1300);
    expect(await page.locator("#viewer #status-text").innerText()).toBe("");
    await page.evaluate(() => window.__host.session.close());
  });
});

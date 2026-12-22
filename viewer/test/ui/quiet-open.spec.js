const fs = require("node:fs");
const path = require("node:path");
const { test, expect } = require("./fixtures");
const { storagePage } = require("./storage-page");
const { addStation, surfacePage } = require("./station");
const { hostPage, expectImage } = require("./host-page");
const { samplePanes, paneChurn, shortly, lineAfter } = require("./pane-samples");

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

// What a reader must never see of an open before its first image (docs/viewer-host-contract.md section 8.1): the texts of
// an empty or waiting pane, a study's placeholders, the list's count before it is known, and the viewer's own logo when
// the host gave one.
const NEVER = /Nothing to show here|Drag a series here|Study incomplete|Series incomplete|has not arrived yet|\(No description\)|Unknown date/;

// Every ~50 ms and every frame of every window, from its first frame on: the words that can be seen in the viewer, the
// panes' thin line, the list's count and the logo that is shown. -> the samples, in the order of t.
async function sampleWords(context) {
  const samples = [];
  await context.exposeBinding("__sample", (source, sample) => samples.push(sample));
  await context.addInitScript(() => {
    const seen = (el) => !!el && el.checkVisibility({ visibilityProperty: true, opacityProperty: true }) && el.getClientRects().length > 0;
    const look = () => {
      const root = document.querySelector(".dv-viewer");
      if (!root || !seen(root)) return null;
      const words = [];
      const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let node = walk.nextNode(); node; node = walk.nextNode()) {
        const text = node.textContent.trim();
        if (text && seen(node.parentElement) && !node.parentElement.closest(".sr-only")) words.push(text);
      }
      const areas = [...document.querySelectorAll(".viewport-area")].filter(seen);
      const count = document.querySelector("#study-count");
      const logo = [...document.querySelectorAll("img[data-dv-brand=logo]")].find((img) => seen(img) && img.naturalWidth > 0); // what it draws: an image that is replaced stays until the next one came
      return {
        words: words.join(" | "),
        panes: areas.length,
        line: Math.max(0, ...areas.map((a) => Number(getComputedStyle(a, "::after").opacity) || 0)),
        count: count && seen(count) ? count.innerText.trim() : null,
        logo: logo ? logo.currentSrc : null,
        status: [...document.querySelectorAll(".status-text")].filter(seen).map((el) => el.innerText.trim()).join(" "),
        images: [...document.querySelectorAll(".viewport-pane")].filter((p) => [...p.querySelectorAll(".viewer-gpu-canvas, .viewer-image")].some(seen)).length,
      };
    };
    const name = () => (window.name || "host").replace("screen-", "");
    const note = () => {
      const now = look();
      if (now && window.__sample) window.__sample({ t: performance.timeOrigin + performance.now(), window: name(), ...now });
    };
    const frame = () => {
      note();
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
    setInterval(note, 50); // a window in the background has no frames
  });
  return samples;
}

// What the samples before the first image of `window` show against section 8.1; [] when they keep to it.
function loud(samples, { window = "host", defaultLogo = false } = {}) {
  const of = samples.filter((s) => s.window === window).sort((a, b) => a.t - b.t);
  const first = of.findIndex((s) => s.images > 0);
  if (first < 0) return [`no image came in ${window}`];
  const before = of.slice(0, first);
  const out = [];
  for (const s of before) {
    const said = NEVER.exec(s.words);
    if (said) out.push(`"${said[0]}" before the first image: ${s.words}`);
    if (s.count === "0") out.push("the list said 0 studies");
    if (!defaultLogo && s.logo && /dcmnorm-icon/.test(s.logo)) out.push("the viewer's own logo was shown");
  }
  // At most one status, which stays until the image.
  const statuses = [...new Set(before.map((s) => s.status).filter(Boolean))];
  if (statuses.length > 1) out.push(`the status said ${statuses.map((t) => `"${t}"`).join(", then ")}`);
  return [...new Set(out)];
}

// The host's logo, from its own server, which takes a while to send it (the viewer's own is long there by then).
const LOGO_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="34" height="34"><rect width="34" height="34" fill="#2a6"/></svg>';
async function slowLogo(page) {
  const url = `${process.env.DV_UITEST_WEB}/host/logo.svg`;
  await page.route(url, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await route.fulfill({ contentType: "image/svg+xml", body: LOGO_SVG });
  });
  return url;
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
    // In one task: within a few frames of each other, as two windows have their own frames, and a busy machine (a CI
    // runner with every worker drawing) gives a window its next one late.
    const revealed = (name) => frames.find((f) => f.window === name && f.images > 0).t;
    expect(Math.abs(revealed("host") - revealed("2"))).toBeLessThan(150);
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

  test("a host's study whose headers and images come late (the first image after 2.5 s): black panes with the line, no texts, no placeholders, no count, the host's logo only", async ({ page, context }) => {
    test.setTimeout(60000);
    await page.setViewportSize({ width: 1280, height: 800 });
    const samples = await sampleWords(context);
    await storagePage(page, { list: false });
    const logoUrl = await slowLogo(page);
    // The viewer's own logo is not even asked for: it could be drawn before the host's is there.
    const ownLogo = [];
    page.on("request", (request) => /dcmnorm-icon\.png/.test(request.url()) && ownLogo.push(request.url()));
    const opened = Date.now();
    await page.evaluate((url) => {
      window.__s.open({ chrome: "compact", branding: { name: "Host", logoUrl: url } });
    }, logoUrl);
    // The host's storage learns of the study bit by bit: the first series' headers, the rest, then the bytes.
    await page.waitForTimeout(600);
    await page.evaluate(() => {
      const s = window.__s;
      s.study.list(s.made.stack, { listing: "partial" });
    });
    await page.waitForTimeout(600);
    await page.evaluate(() => {
      const s = window.__s;
      s.study.list(s.made.objects.filter((o) => !s.made.stack.includes(o)), { listing: "complete", summary: s.summary });
    });
    await page.waitForTimeout(Math.max(0, 2800 - (Date.now() - opened)));
    await page.evaluate(() => window.__s.arrive(window.__s.made.objects.map((o) => o.sop)));
    await expect.poll(() => samples.some((s) => s.window === "host" && s.images > 0), { timeout: 15000 }).toBe(true);
    const host = samples.filter((s) => s.window === "host");
    const firstAt = host.find((s) => s.images > 0).t;
    expect(firstAt - host[0].t).toBeGreaterThan(2500);
    expect(loud(samples), JSON.stringify(host.map((s) => [Math.round(s.t - host[0].t), s.words.slice(0, 160), s.count, s.line, s.status]))).toEqual([]);
    // The line is there while the panes wait, from about 400 ms (700 ms whole) until the image.
    const waited = host.filter((s) => s.t < firstAt && s.t > firstAt - 1200);
    expect(waited.every((s) => s.line > 0.9), JSON.stringify(waited.map((s) => [Math.round(s.t - host[0].t), s.line]))).toBe(true);
    // The host's logo is the one there, once it came; the viewer's own never was.
    await expect.poll(() => samples.some((s) => s.window === "host" && s.logo && s.logo.endsWith("/host/logo.svg"))).toBe(true);
    expect(ownLogo).toEqual([]);
    // Once the study is open the list says what it has.
    await expect(page.locator("#viewer #study-count")).toHaveText("1");
    await expect(page.locator("#viewer .study-panel-desc").first()).toHaveText("SYNTHETIC STUDY 1");
    await page.evaluate(() => window.__s.session.close());
  });

  test("a study listed at once whose images take 3 s: no pane text when the panes have waited 2.5 s, the line until the images", async ({ page, context }) => {
    test.setTimeout(60000);
    await page.setViewportSize({ width: 1280, height: 800 });
    const samples = await sampleWords(context);
    await storagePage(page);
    await page.evaluate(() => {
      window.__s.open();
    });
    await page.waitForTimeout(3200);
    await page.evaluate(() => window.__s.arrive(window.__s.made.objects.map((o) => o.sop)));
    await expect.poll(() => both(page), { timeout: 15000 }).toBe(true);
    const host = samples.filter((s) => s.window === "host");
    const firstAt = host.find((s) => s.images > 0).t;
    expect(loud(samples, { defaultLogo: true }), JSON.stringify(host.map((s) => [Math.round(s.t - host[0].t), s.words.slice(0, 160), s.line]))).toEqual([]);
    // From 700 ms after the panes are there (the line is whole then) until the images.
    const laidOut = host.find((s) => s.panes > 0).t;
    const waited = host.filter((s) => s.t < firstAt && s.t > laidOut + 750);
    expect(waited.length).toBeGreaterThan(10);
    expect(waited.every((s) => s.line > 0.9), JSON.stringify(waited.map((s) => [Math.round(s.t - host[0].t), s.line]))).toBe(true);
    await page.evaluate(() => window.__s.session.close());
  });

  test("a study of one series and a screen with nothing to hang: a plain dark pane there, no drag hint while it opens", async ({ page, context }) => {
    test.setTimeout(60000);
    await page.setViewportSize({ width: 1280, height: 800 });
    const samples = await sampleWords(context);
    await storagePage(page, { list: false });
    await addStation(page, { screens: ["2"] });
    await page.evaluate(() => {
      const s = window.__s;
      s.study.list(s.made.stack, { listing: "complete", summary: s.summary });
    });
    await page.evaluate(() => {
      window.__s.open({ station: window.__station.host });
    });
    const second = await surfacePage(context, "2");
    await page.waitForTimeout(2800);
    await page.evaluate(() => window.__s.arrive(window.__s.made.stack.map((o) => o.sop)));
    await expect.poll(() => page.evaluate(() => window.__s.level(0) !== null), { timeout: 15000 }).toBe(true);
    await page.waitForTimeout(1500);
    const host = samples.filter((s) => s.window === "host");
    expect(loud(samples, { defaultLogo: true }), JSON.stringify(host.map((s) => [Math.round(s.t - host[0].t), s.words.slice(0, 160)]))).toEqual([]);
    // The other screen: nothing of the drag hint, during the open or after it, until the reader points at the pane.
    const there = samples.filter((s) => s.window === "2");
    expect(there.length).toBeGreaterThan(0);
    // Before the page's first image, but for the frames that two windows may be apart (the reveal's test).
    const firstAt = host.find((s) => s.images > 0).t - 150;
    expect(there.filter((s) => /Nothing to show here|Drag a series here/.test(s.words) || (s.t < firstAt && NEVER.test(s.words))).map((s) => s.words)).toEqual([]);
    await second.locator(".viewport-area").first().hover();
    await expect(second.locator(".viewer-placeholder").first()).toBeVisible();
    await page.evaluate(() => window.__s.session.close());
  });

  // Through the whole load, not only until the first image: a pane says nothing of how far its study or series has come
  // (the status row does, in one line that stays), a pane that the hanging leaves empty is plain dark, on this screen and
  // the other, and each pane that waits for its image is black with its line until the image.
  for (const rate of [1, 4]) {
    test(`a study whose images come one by one, with a screen that has nothing to hang: no text in any pane, the line until each image, one status${rate > 1 ? `, at a CPU ${rate} times slower` : ""}`, async ({ page, context }) => {
      test.setTimeout(90000);
      await page.setViewportSize({ width: 1280, height: 800 });
      const samples = await samplePanes(context);
      await storagePage(page);
      if (rate > 1) {
        const cdp = await context.newCDPSession(page);
        await cdp.send("Emulation.setCPUThrottlingRate", { rate });
      }
      await addStation(page, { screens: ["2"] });
      await page.evaluate(() => {
        window.__s.open({ station: window.__station.host });
      });
      const second = await surfacePage(context, "2");
      await page.waitForTimeout(700);
      // One image at a time: the series of the first pane first, the others after it.
      await page.evaluate(async () => {
        const s = window.__s;
        for (const o of s.made.objects) {
          await s.arrive(o.sop);
          await new Promise((resolve) => setTimeout(resolve, 150));
        }
      });
      await expect.poll(() => page.evaluate(() => window.DV.studySource.studyState(window.__s.made.studyUid).done), { timeout: 20000 }).toBe(true);
      await page.waitForTimeout(1200);
      const host = samples.filter((s) => s.window === "host");
      expect(host.some((s) => s.panes.some((p) => p.image))).toBe(true);
      const lineFrom = lineAfter(rate);
      expect(paneChurn(samples, { lineFrom }), shortly(samples)).toEqual([]);
      expect(paneChurn(samples, { window: "2", lineFrom }), shortly(samples, "2")).toEqual([]);
      // After the study is whole the status row says nothing of it.
      await expect(page.locator("#viewer #arrival-status")).toBeHidden();
      await second.close().catch(() => {});
      await page.evaluate(() => window.__s.session.close());
    });
  }
});

const { test, expect } = require("./fixtures");
const { expectImage } = require("./host-page");
const { stationPage, openOn, mountOn, surfacePage, record, shownIn, SURFACE } = require("./station");

// More than one screen (docs/viewer-host-contract.md section 7): real windows, opened by a host. The five patient safety
// rules each have a test with a slow owner, the viewer's page that answers late, and one with a dead owner, which is
// gone and has told nobody: its pagehide is kept from everybody who listens for it (silentEnd).

const A1 = "1.2.826.0.1.3680043.10.1512.1";
const A2 = "1.2.826.0.1.3680043.10.1512.2";

// Before the page: nobody hears it go.
const silentEnd = (page) =>
  page.addInitScript(() => {
    if (window.opener) return;
    for (const name of ["pagehide", "unload", "beforeunload"])
      window.addEventListener(name, (event) => event.stopImmediatePropagation(), { capture: true });
  });

const studiesIn = (page) =>
  page.evaluate(() => {
    const out = {};
    for (const c of globalThis.DV.viewportGrid.controllers)
      (out[c.surfaceId] = out[c.surfaceId] || []).push(c.studyEntry ? c.studyEntry.studyInstanceUID : null);
    return out;
  });

const showsImage = (page, patient = "A", timeout = 30000) =>
  expect.poll(() => shownIn(page), { timeout }).toMatchObject({ patient, image: true, covered: false });
// Patient B has one series: the other screens say who it is over empty panes.
const showsPatient = (page, patient) =>
  expect.poll(() => shownIn(page)).toMatchObject({ patient, covered: false });
const blank = (page, timeout) =>
  expect.poll(() => shownIn(page), { timeout, intervals: [50] }).toMatchObject({ patient: "", image: false, covered: true });

// The owner, and the two surfaces once they show patient A.
async function threeScreens(page, context) {
  await stationPage(page);
  await openOn(page, "A");
  const two = await surfacePage(context, "2");
  const three = await surfacePage(context, "3");
  await showsImage(two);
  await showsImage(three);
  return { two, three };
}

test("the study is laid out over every screen, in the viewer's styles", async ({ page, context }) => {
  const { two, three } = await threeScreens(page, context);
  expect(await page.evaluate(() => window.__host.session.windows.list())).toEqual([
    { screenId: "2", state: "open" },
    { screenId: "3", state: "open" },
  ]);
  for (const surface of [two, three]) {
    const styles = await surface.evaluate(() => {
      const of = (selector) => getComputedStyle(document.querySelector(selector));
      const area = document.querySelector(".viewport-area").getBoundingClientRect();
      return {
        sheets: [...document.styleSheets].map((s) => new URL(s.href).pathname.split("/").pop()),
        inline: document.querySelectorAll("style").length,
        pane: of(".viewport-pane").position,
        grid: of("#viewport-grid, .viewport-grid").display,
        glyphs: of(".glyphicon").fontFamily,
        toolbar: document.querySelector("#patient-info-bar").getBoundingClientRect().width,
        size: [area.width, area.height],
        page: [document.documentElement.clientWidth, document.documentElement.clientHeight],
        scrolls: document.documentElement.scrollHeight > document.documentElement.clientHeight,
      };
    });
    expect(styles).toMatchObject({ sheets: ["viewer.css"], inline: 0, pane: "relative", grid: "grid", scrolls: false });
    expect(styles.glyphs).toContain("DV ");
    expect(styles.toolbar).toBeGreaterThan(styles.page[0] * 0.9);
    expect(styles.size[0]).toBeGreaterThan(styles.page[0] * 0.4);
    expect(styles.size[1]).toBeGreaterThan(styles.page[1] * 0.4);
  }
  expect(await page.evaluate(() => window.__station.focused)).toBe(1);
});

test("a surface's toolbar, menu and keys act on its own panes", async ({ page, context }) => {
  const { two } = await threeScreens(page, context);
  const panes = () => page.evaluate(() => window.__host.session.layout.get().screens.map((s) => [s.screenId, s.rows, s.cols]));
  const before = await panes();
  await two.locator("#patient-info-bar [data-layout='2x2']").first().evaluate((el) => el.click());
  await expect.poll(panes).toEqual(before.map((s) => (s[0] === "2" ? ["2", 2, 2] : s)));
  await two.locator(".viewport-pane").first().click({ position: { x: 60, y: 120 } });
  await two.keyboard.press("z");
  const active = () =>
    page.evaluate(() => {
      const { activeController } = globalThis.DV.viewportGrid;
      return [activeController.surfaceId === "main", activeController.viewerToolMode];
    });
  expect(await active()).toEqual([false, "zoom"]);
  await page.evaluate(() => globalThis.DV.viewportGrid.setActiveIndex(0));
  await two.locator("#btn-tool-pan").evaluate((el) => el.click());
  expect(await active()).toEqual([false, "pan"]);
  await two.locator(".viewport-area").first().click({ button: "right", position: { x: 90, y: 160 } });
  const menu = two.locator(".vp-ctx-menu").first();
  await expect(menu).toBeVisible();
  expect(await menu.evaluate((el) => getComputedStyle(el).position)).toBe("fixed");
});

test.describe("rule 1: every window shows the same patient", () => {
  // The patient's other study turns out to be another patient's once its headers are there.
  const otherPatient = async (page, hold) =>
    page.evaluate(async (held) => {
      const host = window.__host;
      const a = (host.a = await host.slow("A"));
      const { wsRequest } = a.source;
      a.source.wsRequest = (action, payload, opts) => {
        const answer = wsRequest(action, payload, opts);
        if (action !== "studies.metadata" || !payload.studyInstanceUID.endsWith(".2")) return answer;
        const changed = answer.then((got) => {
          const text = JSON.stringify(got).replaceAll("SYN-A", "SYN-B").replaceAll("SYNTHETIC^ALPHA", "SYNTHETIC^BRAVO");
          return JSON.parse(text);
        });
        return Object.assign(changed, { requestId: answer.requestId });
      };
      if (held) a.hold("prior");
      await host.mount({ source: a.source, studyUid: "1.2.826.0.1.3680043.10.1512.1", station: window.__station.host });
    }, hold);

  test("slow owner: a prior that proves to be another patient's late is in no window", async ({ page, context }) => {
    const seen = await record(context);
    await stationPage(page);
    await otherPatient(page, true);
    await expectImage(page);
    const two = await surfacePage(context, "2");
    const three = await surfacePage(context, "3");
    await expect.poll(async () => (await shownIn(two)).patient + (await shownIn(three)).patient, { timeout: 30000 }).toBe("AA");
    await page.evaluate(() => globalThis.DV.studyStore.getOrLoadStudy("1.2.826.0.1.3680043.10.1512.2").catch(() => {}) && 0);
    await page.evaluate(() => window.__host.a.release("prior"));
    await page.waitForTimeout(1500);
    // Nor when the reader asks for it, on any screen.
    const asked = await page.evaluate(async (uid) => {
      const { viewportGrid: grid } = globalThis.DV;
      const out = [];
      for (let i = 0; i < grid.controllers.length; i++)
        out.push(await grid.activateSeriesInPane(i, uid, 0).then(() => "shown", (error) => error.message));
      return out;
    }, A2);
    expect(asked.length).toBeGreaterThanOrEqual(3);
    for (const answer of asked) expect(answer).toMatch(/different patient/);
    expect(Object.values(await studiesIn(page)).flat()).not.toContain(A2);
    expect(seen().filter((s) => s.patient.includes("B"))).toEqual([]);
  });

  test("a pane whose study changes patient while it is open is emptied", async ({ page, context }) => {
    const { two } = await threeScreens(page, context);
    const surfaces = await studiesIn(page);
    expect(Object.values(surfaces).flat()).toContain(A2);
    await page.evaluate((uid) => {
      globalThis.DV.studyStore.getEntry(uid).metadata.PatientID = "SYN-B";
    }, A2);
    await expect.poll(async () => Object.values(await studiesIn(page)).flat()).not.toContain(A2);
    expect(Object.values(await studiesIn(page)).flat()).toContain(A1);
    expect((await shownIn(two)).patient).toBe("A");
  });

  test("dead owner: what was on its way when it went is in no window", async ({ page, context }) => {
    await silentEnd(page);
    const seen = await record(context);
    await stationPage(page);
    await otherPatient(page, true);
    await expectImage(page);
    const two = await surfacePage(context, "2");
    const three = await surfacePage(context, "3");
    await expect.poll(async () => (await shownIn(two)).patient + (await shownIn(three)).patient, { timeout: 30000 }).toBe("AA");
    await page.evaluate(() => setTimeout(() => window.__host.a.release("prior"), 0));
    await page.goto(`${process.env.DV_UITEST_WEB}/host/size.css`);
    await blank(two, 1000);
    await blank(three, 1000);
    await page.waitForTimeout(1500);
    await blank(two, 100);
    expect(seen().filter((s) => s.patient.includes("B"))).toEqual([]);
  });
});

test.describe("rule 2: a surface blanks itself when its owner is gone or shows another study", () => {
  test("dead owner: blank within a second", async ({ page, context }) => {
    await silentEnd(page);
    const seen = await record(context);
    const { two, three } = await threeScreens(page, context);
    // The time is the window's own: when the owner's document was replaced is not known any better than by asking.
    const gone = two.evaluate(
      () =>
        new Promise((resolve) => {
          const doc = window.opener.document;
          const timer = setInterval(() => {
            if (window.opener.document === doc) return;
            clearInterval(timer);
            resolve(performance.timeOrigin + performance.now());
          }, 10);
        }),
    );
    await page.goto(`${process.env.DV_UITEST_WEB}/host/size.css`);
    const at = await gone;
    await blank(two, 1000);
    await blank(three, 1000);
    for (const id of ["2", "3"]) {
      // What a window noted gets here a frame later than the window shows it. `t` is the window's own time.
      const last = () => seen().filter((s) => s.window === id).pop();
      await expect.poll(last, { intervals: [10] }).toMatchObject({ patient: "", image: false });
      expect(last().t - at).toBeLessThan(1000);
    }
    expect(await two.evaluate(() => document.querySelectorAll(".viewport-pane, #patient-info-meta").length)).toBe(0);
  });

  test("slow owner: blank while it loads the next study, and while its page does", async ({ page, context }) => {
    const { two, three } = await threeScreens(page, context);
    // Another study in the same page, whose headers don't come.
    await page.evaluate(async () => {
      const host = window.__host;
      host.a = await host.slow("B");
      host.a.hold("metadata");
      await host.session.close();
      await host.mount({ source: host.a.source, studyUid: "1.2.826.0.1.3680043.10.1512.3", station: window.__station.host });
    });
    await blank(two, 1000);
    await blank(three, 1000);
    await expect.poll(() => page.evaluate(() => window.__host.session.windows.list().map((w) => w.state))).toEqual(["blank", "blank"]);
    await page.evaluate(() => window.__host.a.release("metadata"));
    await showsPatient(two, "B");
    // A page that takes its time.
    await stationPage(page);
    await blank(two, 1000);
    await page.waitForTimeout(1200);
    await blank(three, 100);
    expect(two.isClosed()).toBe(false);
  });

  test("an owner that shows another study and has told nobody: blank within a second", async ({ page, context }) => {
    // Its calls to blank the window do nothing.
    await context.addInitScript(() => {
      let real;
      Object.defineProperty(window, "DVSurface", {
        configurable: true,
        get: () => real,
        set: (value) => {
          real = {
            version: value.version,
            adopt: (owner, lease) => {
              window.__lease = lease;
              return value.adopt(owner, lease);
            },
          };
        },
      });
    });
    const { two, three } = await threeScreens(page, context);
    await page.evaluate(() => {
      for (const w of Object.values(window.__station.windows)) w.__lease.studyUid = "1.2.826.0.1.3680043.10.1512.3";
    });
    await blank(two, 1000);
    await blank(three, 1000);
  });
});

test.describe("rule 3: every surface is blank before the next study's first image", () => {
  // Until the last window has stopped showing A, nothing of B is drawn in any.
  const inOrder = (entries) => {
    const firstB = entries.find((s) => s.patient.includes("B"));
    expect(firstB, "B was shown").toBeTruthy();
    for (const id of ["host", "2", "3"]) {
      const before = entries.filter((s) => s.window === id && s.t <= firstB.t && s !== firstB).pop();
      if (before) expect(before, `${id} when B was first drawn`).toMatchObject({ patient: "" });
    }
    expect(entries.filter((s) => s.t > firstB.t && s.patient.includes("A"))).toEqual([]);
  };

  test("the next study in the same page", async ({ page, context }) => {
    const seen = await record(context);
    const { two, three } = await threeScreens(page, context);
    await page.evaluate(() => window.__host.session.close());
    await openOn(page, "B");
    await showsPatient(two, "B");
    await showsPatient(three, "B");
    inOrder(seen());
  });

  for (const [late, delay] of [
    ["", 0],
    [", which the host gives it late", 1000],
  ]) {
    test(`dead owner: a new page takes over windows that still show the last one's study${late}`, async ({ page, context }) => {
      await silentEnd(page);
      // The windows don't look after themselves either.
      await context.addInitScript(() => {
        if (!window.opener) return;
        const { setInterval } = window;
        window.setInterval = (fn, ms, ...args) => (ms === 200 ? 0 : setInterval(fn, ms, ...args));
      });
      const seen = await record(context);
      const { two } = await threeScreens(page, context);
      await stationPage(page);
      expect((await shownIn(two)).patient).toBe("A");
      await page.evaluate((ms) => {
        window.__station.delay = ms;
      }, delay);
      await openOn(page, "B");
      await showsPatient(two, "B");
      inOrder(seen());
    });
  }

  test("slow: a window that can't show that it is blank is closed, and the study opens without it", async ({ page, context }) => {
    const seen = await record(context);
    const { two, three } = await threeScreens(page, context);
    // Its frames stop.
    await two.evaluate(() => {
      window.requestAnimationFrame = () => 0;
    });
    const closed = two.waitForEvent("close", { timeout: 5000 });
    await page.evaluate(() => window.__host.session.close());
    await openOn(page, "B");
    await closed;
    await showsPatient(three, "B");
    const entries = seen();
    const firstB = entries.find((s) => s.patient.includes("B"));
    // What window 3 showed last before that. It may be the first to show B itself.
    const before = entries.filter((s) => s.window === "3" && s.t <= firstB.t && s !== firstB).pop();
    expect(before).toMatchObject({ patient: "" });
    await expect(page.locator(".surface-bar")).toContainText("Screen 2");
  });
});

test.describe("rule 4: every window shows which patient it is", () => {
  test("name, ID and the date of birth as the viewer writes dates", async ({ page, context }) => {
    const { two, three } = await threeScreens(page, context);
    await page.evaluate(() => globalThis.DVDateFormat.set("MM/DD/YYYY"));
    for (const surface of [two, three]) {
      await expect.poll(async () => (await shownIn(surface)).text).toContain("01/01/1970");
      const text = (await shownIn(surface)).text;
      expect(text).toContain("ALPHA");
      expect(text).toContain("SYN-A");
      expect(text).not.toContain("19700101");
      const box = await surface.locator("#patient-info-meta").boundingBox();
      expect(box.width).toBeGreaterThan(50);
      expect(box.y).toBeGreaterThanOrEqual(0);
      expect(await surface.title()).not.toMatch(/ALPHA|SYN-A/);
    }
  });

  test("also where the toolbar's copy doesn't, or cuts the name short", async ({ page, context }) => {
    const { two } = await threeScreens(page, context);
    const line = two.locator(".surface-patient");
    await two.setViewportSize({ width: 1900, height: 800 });
    await expect(line).toBeHidden();
    await two.setViewportSize({ width: 1000, height: 800 });
    await expect(line).toBeVisible();
    await expect(line).toContainText("ALPHA");
    await two.setViewportSize({ width: 1900, height: 800 });
    await expect(line).toBeHidden();
    await page.evaluate(() => {
      globalThis.DV.byId("patient-info-meta").style.display = "none";
    });
    await expect(line).toBeVisible();
    await expect(line).toContainText("ALPHA");
    await expect(line).toContainText("SYN-A");
    await expect(line).toContainText("1970-01-01");
    await page.evaluate(() => globalThis.DVDateFormat.set("MM/DD/YYYY"));
    await expect(line).toContainText("01/01/1970");
  });

  test("slow owner: no image is there before the patient is", async ({ page, context }) => {
    const seen = await record(context);
    await stationPage(page);
    await page.evaluate(async () => {
      const host = window.__host;
      host.a = await host.slow("A");
      host.a.hold("metadata");
      await host.mount({ source: host.a.source, studyUid: "1.2.826.0.1.3680043.10.1512.1", station: window.__station.host });
    });
    const two = await surfacePage(context, "2");
    const three = await surfacePage(context, "3");
    await page.waitForTimeout(1000);
    await blank(two, 100);
    await page.evaluate(() => window.__host.a.release("metadata"));
    await showsImage(two);
    await showsImage(three);
    expect(seen().filter((s) => s.image && !s.patient)).toEqual([]);
  });

  test("dead owner: the patient goes with the images", async ({ page, context }) => {
    await silentEnd(page);
    const seen = await record(context);
    const { two, three } = await threeScreens(page, context);
    await page.goto(`${process.env.DV_UITEST_WEB}/host/size.css`);
    await blank(two, 1000);
    await blank(three, 1000);
    expect(await two.evaluate(() => document.documentElement.outerHTML)).not.toMatch(/ALPHA|SYN-A|1970/);
    expect(seen().filter((s) => s.image && !s.patient)).toEqual([]);
  });
});

test.describe("rule 5: closing the owner closes the surfaces", () => {
  const closing = (...pages) => Promise.all(pages.map((p) => p.waitForEvent("close", { timeout: 2000 })));

  test("it says so", async ({ page, context }) => {
    const { two, three } = await threeScreens(page, context);
    const closed = closing(two, three);
    await page.close();
    await closed;
  });

  test("dead owner: nobody heard it close", async ({ page, context }) => {
    await silentEnd(page);
    const { two, three } = await threeScreens(page, context);
    const closed = closing(two, three);
    await page.close();
    await closed;
  });

  test("slow: closed while the windows are still loading, and after the viewer was closed", async ({ page, context }) => {
    await stationPage(page);
    let load;
    const held = new Promise((resolve) => {
      load = resolve;
    });
    await context.route("**/src/surface/index.js", async (route) => {
      await held;
      await route.continue();
    });
    await mountOn(page, "A");
    const two = await surfacePage(context, "2");
    const three = await surfacePage(context, "3");
    const closed = closing(two, three);
    await page.close();
    load();
    await closed;
  });

  test("a closed viewer leaves its windows blank, and they go with its page", async ({ page, context }) => {
    const { two, three } = await threeScreens(page, context);
    await page.evaluate(() => window.__host.session.close());
    await blank(two, 1000);
    const closed = closing(two, three);
    await page.close();
    await closed;
  });
});

// A browser freezes hidden windows only, and a headless one none: the events are the test's own.
test("a window the browser freezes is covered first, and shows the study again when it goes on", async ({ page, context }) => {
  const { two } = await threeScreens(page, context);
  await two.evaluate(() => document.dispatchEvent(new Event("freeze")));
  expect(await shownIn(two)).toMatchObject({ patient: "", image: false, covered: true });
  await page.waitForTimeout(600);
  expect((await shownIn(two)).covered).toBe(true);
  await two.evaluate(() => document.dispatchEvent(new Event("resume")));
  await showsImage(two);
  // Its owner goes while it is frozen: what it wakes up to is checked before it is shown.
  await two.evaluate(() => document.dispatchEvent(new Event("freeze")));
  await page.evaluate(() => {
    window.__host.session.close();
  });
  await two.evaluate(() => document.dispatchEvent(new Event("resume")));
  expect(await shownIn(two)).toMatchObject({ patient: "", image: false, covered: true });
});

test("session.windows.closeAll() closes them, also after close()", async ({ page, context }) => {
  const { two, three } = await threeScreens(page, context);
  const closed = Promise.all([two, three].map((p) => p.waitForEvent("close", { timeout: 2000 })));
  await page.evaluate(async () => {
    const { session } = window.__host;
    await session.close();
    session.windows.closeAll();
  });
  await closed;
  expect(await page.evaluate(() => window.__host.session.windows.list())).toEqual([]);
});

test("a blocked window: the viewer says so, goes on with the others, and opens it later", async ({ page, context }) => {
  await stationPage(page);
  await page.evaluate(() => {
    window.__station.blocked = ["2"];
  });
  await openOn(page, "A");
  const three = await surfacePage(context, "3");
  await showsImage(three);
  expect(await page.evaluate(() => window.__host.session.windows.list())).toEqual([
    { screenId: "2", state: "closed" },
    { screenId: "3", state: "open" },
  ]);
  const bar = page.locator("#viewer .surface-bar");
  await expect(bar).toContainText("Screen 2");
  await page.evaluate(() => {
    window.__station.blocked = [];
  });
  await bar.getByRole("button", { name: "Open screen" }).click();
  const two = await surfacePage(context, "2");
  await showsImage(two);
  await expect(bar).toHaveCount(0);
});

test("a surface that was closed is left out, one that was reloaded comes back", async ({ page, context }) => {
  const { two, three } = await threeScreens(page, context);
  await two.close();
  await expect.poll(() => page.evaluate(() => window.__host.session.windows.list()[0])).toEqual({ screenId: "2", state: "closed" });
  expect(page.isClosed()).toBe(false);
  await showsImage(three);
  await expect(page.locator("#viewer .surface-bar")).toContainText("Screen 2");
  await three.reload();
  await showsImage(three);
  await page.locator("#viewer .surface-bar").getByRole("button", { name: "Open screen" }).click();
  await showsImage(await surfacePage(context, "2"));
});

test.describe("the study that was opened stays in the page's own window", () => {
  const main = async (page) => (await page.evaluate(() => window.__host.session.layout.get())).screens[0];
  const both = {
    id: "prior-first",
    name: "Prior first",
    layout: "1x2",
    panes: [{ study: "prior", match: { modalities: ["CT"] } }, { match: { modalities: ["CT"] } }],
  };
  const open = async (page, screens) => {
    await stationPage(page, { screens });
    await page.evaluate(
      async (protocol) => {
        await window.__host.mount({
          station: window.__station.host,
          plugins: { protocolStore: { load: async () => [protocol], refresh: async () => [protocol], list: () => [protocol], on: () => () => {} } },
        });
      },
      both,
    );
    await expectImage(page);
    await page.evaluate(() => window.__host.session.layout.applyProtocol("prior-first"));
  };
  const choosePrior = (page, pane = 0) =>
    page.evaluate(([i, uid]) => globalThis.DV.viewportGrid.activateSeriesInPane(i, uid, 0), [pane, A2]);

  test("screens that come late: the pane the reader chose stays, beside the open study", async ({ page, context }) => {
    await open(page, []);
    await expect.poll(async () => (await main(page)).panes.map((p) => p.study)).toEqual([A2, A1]);
    await choosePrior(page);
    await page.evaluate(() => window.__station.set(["2"]));
    await showsPatient(await surfacePage(context, "2"), "A");
    await page.waitForTimeout(500);
    const now = await main(page);
    expect(now.panes[0].study).toBe(A2);
    expect(now.panes.map((p) => p.study)).toContain(A1);
  });

  test("a smaller layout, and a window that closes", async ({ page, context }) => {
    await open(page, []);
    const choose = (layout) =>
      page.evaluate((l) => globalThis.DV.byId("patient-info-bar").querySelector(`[data-layout="${l}"]`).click(), layout);
    // The protocol's prior gives way; one that the reader chose does not.
    await choose("1x1");
    await expect.poll(async () => (await main(page)).panes.map((p) => p.study)).toEqual([A1]);
    await choosePrior(page);
    await choose("1x2");
    await choose("1x1");
    await expect.poll(async () => (await main(page)).panes.map((p) => p.study)).toEqual([A2, A1]);

    await page.evaluate(() => window.__station.set(["2"]));
    const two = await surfacePage(context, "2");
    await showsPatient(two, "A");
    await page.evaluate((uid) => {
      const { viewportGrid: grid } = globalThis.DV;
      const panes = grid.surfaceControllers("main").map((c) => grid.controllers.indexOf(c));
      return Promise.all(panes.map((i) => grid.activateSeriesInPane(i, uid, 0)));
    }, A2);
    const count = (await main(page)).panes.length;
    await two.close();
    await expect.poll(async () => (await main(page)).panes.map((p) => p.study)).toEqual([...Array(count).fill(A2), A1]);
  });
});

test("other screens: windows come and go with them", async ({ page, context }) => {
  const { two, three } = await threeScreens(page, context);
  const closed = three.waitForEvent("close", { timeout: 5000 });
  await page.evaluate(() => window.__station.set(["2"]));
  await closed;
  await showsImage(two);
  await page.evaluate(() => window.__station.set(["2", "4"]));
  await showsImage(await surfacePage(context, "4"));
  await showsImage(two);
  expect((await page.evaluate(() => window.__host.session.windows.list())).map((w) => w.screenId)).toEqual(["2", "4"]);
});

test("a station that can't say its screens, and one that isn't one", async ({ page, consoleErrors }) => {
  await stationPage(page);
  const errors = await page.evaluate(async () => {
    const out = [];
    for (const station of [{}, { screens() {} }, "two"])
      out.push(await window.__host.mount({ station }).then(() => "mounted", (error) => error.name));
    return out;
  });
  expect(errors).toEqual(["TypeError", "TypeError", "TypeError"]);
  await page.evaluate(() => {
    window.__station.host.screens = () => new Promise(() => {});
  });
  await openOn(page, "A");
  expect(await page.evaluate(() => window.__host.session.windows.list())).toEqual([]);
  consoleErrors.allow(/never/);
});

test("the surface page alone shows nothing and asks for nothing", async ({ page }) => {
  const asked = [];
  page.on("request", (r) => asked.push(new URL(r.url()).pathname.replace(process.env.DV_UITEST_BASE, "")));
  await page.goto(`${process.env.DV_UITEST_WEB}${SURFACE()}`);
  await expect(page.locator(".surface-cover")).toBeVisible();
  expect(asked.filter((p) => !/\.(woff2?|ttf|svg|png)$/.test(p)).sort()).toEqual([
    "/src/shell/viewer.css",
    "/src/surface/index.html",
    "/src/surface/index.js",
  ]);
});

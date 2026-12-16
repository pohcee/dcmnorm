const { test, expect } = require("./fixtures");
const { expectImage } = require("./host-page");
const {
  stationPage, openOn, mountOn, surfacePage, record, shownIn, showsImage, showsPatient, blank, threeScreens,
} = require("./station");

// The windows of other screens (docs/viewer-host-contract.md section 7) when two viewers want them, and with hosts that
// throw, tell early or answer late. Their patient safety rules one by one are in surfaces.spec.js.

const A1 = "1.2.826.0.1.3680043.10.1512.1";
const A2 = "1.2.826.0.1.3680043.10.1512.2";
const B1 = "1.2.826.0.1.3680043.10.1512.3";
const list = (page) => page.evaluate(() => window.__host.session.windows.list());
const layout = (page) => page.evaluate(() => window.__host.session.layout.get());
const main = async (page) => (await layout(page)).screens[0];
// The panes of the other screen, none while its window is still loading.
const second = async (page) => ((await layout(page)).screens[1] || { panes: [] }).panes;
const bar = (page) => page.locator("#viewer .surface-bar");
const close = (page) => page.evaluate(() => window.__host.session.close());

// A second page of the host, which `page` opened: both find the same windows by their names.
async function secondTab(page) {
  const [tab] = await Promise.all([page.waitForEvent("popup"), page.evaluate(() => window.open("", "tab-b") && 0)]);
  await stationPage(tab);
  return tab;
}

// From now on: every frame of `surface` in which something is drawn that isn't `owner`'s.
async function watchStrangers(surface, owner) {
  await owner.evaluate((id) => {
    const { viewportGrid: grid } = globalThis.DV;
    const win = window.__station.windows[id];
    const bad = (win.__strangers = []);
    const look = () => {
      const own = new Set(grid.controllers.map((c) => c.$root[0]));
      const panes = [...win.document.querySelectorAll(".viewport-pane")];
      const text = win.document.body.innerText;
      if (panes.some((el) => !own.has(el)) || /ALPHA|SYN-A\b|STRANGER/.test(text)) bad.push([panes.length, text]);
      win.requestAnimationFrame(look);
    };
    win.requestAnimationFrame(look);
  }, await surface.evaluate(() => window.name.replace("screen-", "")));
  return () => surface.evaluate(() => window.__strangers);
}

test.describe("two living owners of one window", () => {
  for (const [how, stopped] of [["", false], [", whose clock the browser has stopped", true]]) {
    test(`the earlier one${how} draws nothing into it any more, and breaks nothing`, async ({ page, context }) => {
      const seen = await record(context);
      const { two, three } = await threeScreens(page, context);
      if (stopped) await page.evaluate(() => Array.from({ length: 5000 }, (_, i) => clearInterval(i)) && 0);
      const tab = await secondTab(page);
      // What only a slow reaction would leave behind: the earlier owner draws in the very moment it loses the window.
      const held = await page.evaluateHandle(() => {
        const { viewportGrid: grid } = globalThis.DV;
        const controller = grid.controllers.find((c) => c.surfaceId !== "main");
        return { controller, doc: controller.doc, container: controller.$root[0].parentElement };
      });
      await openOn(tab, "B");
      await showsPatient(two, "B");
      const strangers = await watchStrangers(two, tab);
      const toolbar = await two.locator("#patient-info-bar").count();
      const series = await page.evaluate(
        (uid) => globalThis.DV.studyStore.getEntry(uid).seriesList[0].seriesInstanceUID,
        A1,
      );

      await page.evaluate(
        async ([study, uid, owned]) => {
          const pane = { study, series: uid, view: "stack" };
          const { session } = window.__host;
          const { viewportGrid: grid } = globalThis.DV;
          await session.layout.set({ screens: [{ screenId: "2", rows: 1, cols: 3, panes: [pane, pane, pane] }] });
          await session.layout.applyProtocol("builtin:mpr-quad");
          globalThis.DVDateFormat.set("MM/DD/YYYY");
          // A menu, a pane and a picture of a load that was under way.
          const menu = owned.doc.createElement("div");
          menu.textContent = "STRANGER";
          globalThis.DV.layerOf(owned.doc).appendChild(menu);
          owned.container.appendChild(menu.cloneNode(true));
          grid.controllers.forEach((c) => c.surfaceId !== "main" && c.showLoadFailure("STRANGER"));
        },
        [A1, series, held],
      );
      await page.waitForTimeout(1500);

      expect(await strangers()).toEqual([]);
      for (const surface of [two, three]) expect(await shownIn(surface)).toMatchObject({ patient: "B", covered: false });
      expect(await two.locator("#patient-info-bar").count()).toBe(toolbar);
      expect(toolbar).toBe(1);
      const display = () => getComputedStyle(document.querySelector(".viewport-pane").parentElement).display;
      expect(await two.evaluate(display)).toBe("grid");
      const firstB = seen().find((s) => s.patient.includes("B"));
      const after = seen().filter((s) => ["2", "3"].includes(s.window) && s.t > firstB.t);
      expect(after.filter((s) => s.patient.includes("A"))).toEqual([]);

      // Keys typed there are the new owner's alone.
      const tool = (p) => p.evaluate(() => globalThis.DV.viewportGrid.activeController.viewerToolMode);
      const before = await tool(page);
      await two.keyboard.press("z");
      expect(await tool(tab)).toBe("zoom");
      expect(await tool(page)).toBe(before);

      // The earlier one knows, says so, and doesn't close what isn't its own.
      expect(await list(page)).toEqual([{ screenId: "2", state: "closed" }, { screenId: "3", state: "closed" }]);
      await expect(bar(page)).toContainText("another viewer");
      await page.evaluate(() => window.__host.session.windows.closeAll());
      await close(page);
      await page.evaluate(() => window.__host.session.windows.closeAll());
      await page.waitForTimeout(500);
      expect(await shownIn(two)).toMatchObject({ patient: "B", covered: false });
      expect(await list(tab)).toEqual([{ screenId: "2", state: "open" }, { screenId: "3", state: "open" }]);
    });
  }

  // Every page of the host hears that a monitor comes or goes, in whatever order.
  for (const [how, first] of [["first", 0], ["last", 1]]) {
    test(`a monitor comes and goes, the earlier one hears of it ${how}: its windows stay where they are`, async ({
      page, context,
    }) => {
      const { two } = await threeScreens(page, context);
      const tab = await secondTab(page);
      await openOn(tab, "B");
      await showsPatient(two, "B");
      const strangers = await watchStrangers(two, tab);
      const hears = async (screens) => {
        for (const p of first ? [tab, page] : [page, tab]) {
          await p.evaluate((ids) => window.__station.set(ids), screens);
          await p.waitForTimeout(700);
        }
      };
      const isB = async (screens) => {
        for (const id of screens) await showsPatient(await surfacePage(context, id), "B");
        expect(await list(tab)).toEqual(screens.map((screenId) => ({ screenId, state: "open" })));
        expect(await list(page)).toEqual(screens.map((screenId) => ({ screenId, state: "closed" })));
      };
      const focused = await page.evaluate(() => window.__station.focused);
      await hears(["2", "3", "4"]);
      await isB(["2", "3", "4"]);
      await hears(["2"]);
      await isB(["2"]);
      await hears(["2", "3"]);
      await isB(["2", "3"]);
      expect(await strangers()).toEqual([]);
      expect(await page.evaluate(() => window.__station.focused)).toBe(focused);

      // The reader takes them back.
      await expect(bar(page)).toContainText("Screen 2 and Screen 3 are used by another viewer.");
      await bar(page).locator(".surface-bar-open").click();
      await showsImage(two);
      expect(await list(page)).toEqual([{ screenId: "2", state: "open" }, { screenId: "3", state: "open" }]);
      await expect(bar(tab)).toContainText("used by another viewer");
      // From then on it is the other one that leaves them alone.
      await hears(["2"]);
      await hears(["2", "3"]);
      await showsImage(two);
      await showsImage(await surfacePage(context, "3"));
    });
  }

  test("closeAll() of a closed session leaves the windows the next one has", async ({ page, context }) => {
    const { two } = await threeScreens(page, context);
    await page.evaluate(async () => {
      window.__old = window.__host.session;
      await window.__old.close();
    });
    await openOn(page, "B");
    await showsPatient(two, "B");
    await page.evaluate(() => window.__old.windows.closeAll());
    await page.waitForTimeout(500);
    expect(await shownIn(two)).toMatchObject({ patient: "B", covered: false });
  });
});

test.describe("a host that throws", () => {
  const threeWith = async (page, context, change) => {
    await stationPage(page);
    await page.evaluate(change);
    await openOn(page, "A");
    const two = await surfacePage(context, "2");
    await showsImage(two);
    return two;
  };

  for (const [what, change] of [
    [
      "when its screens are unsubscribed from",
      () => {
        window.__station.host.onScreensChanged = () => () => {
          throw new Error("the host's own");
        };
      },
    ],
    [
      "when its protocols are unsubscribed from",
      () => {
        const store = { load: async () => [], refresh: async () => [], list: () => [] };
        store.on = () => () => {
          throw new Error("the host's own");
        };
        const { mount } = window.__host;
        window.__host.mount = (options) => mount.call(window.__host, { ...options, plugins: { protocolStore: store } });
      },
    ],
    [
      "when its source is closed",
      () => {
        const { mount } = window.__host;
        window.__host.mount = async (options) => {
          const { source } = await window.__host.slow("A");
          source.close = () => {
            throw new Error("the host's own");
          };
          const studyUid = "1.2.826.0.1.3680043.10.1512.1";
          window.__host.mount = mount;
          return mount.call(window.__host, { station: options.station, source, studyUid });
        };
      },
    ],
  ])
    test(`${what}: every window is blank, and the next study opens`, async ({ page, context }) => {
      const two = await threeWith(page, context, change);
      await close(page);
      await blank(two, 1000);
      expect(await page.locator("#viewer > *").count()).toBe(0);
      await page.evaluate(() => {
        window.__station.host.onScreensChanged = () => () => {};
      });
      await openOn(page, "B");
      await showsPatient(two, "B");
    });
});

test.describe("a host that tells of its screens at once, or late", () => {
  for (const [how, ms] of [["at once", 0], ["and answers 30 ms later the second time", 30]])
    test(`it calls fn as it is subscribed to, ${how}`, async ({ page, context }) => {
      await stationPage(page);
      await page.evaluate((delay) => {
        const { host } = window.__station;
        const { onScreensChanged, screens } = host;
        let asked = 0;
        host.onScreensChanged = (fn) => {
          fn();
          return onScreensChanged(fn);
        };
        host.screens = async () => {
          asked += 1;
          if (asked > 1) await new Promise((resolve) => setTimeout(resolve, delay));
          return screens();
        };
      }, ms);
      await openOn(page, "A");
      const [two, three] = [await surfacePage(context, "2"), await surfacePage(context, "3")];
      for (const surface of [two, three]) {
        await showsImage(surface);
        await expect(surface.locator("#patient-info-bar")).toHaveCount(1);
      }
      expect(await list(page)).toEqual([{ screenId: "2", state: "open" }, { screenId: "3", state: "open" }]);
      await expect(bar(page)).toHaveCount(0);
      await close(page);
      await blank(two, 1000);
      await blank(three, 1000);
    });

  test("the answer about changed screens takes longer than it is waited for", async ({ page, context }) => {
    await stationPage(page, { screens: ["2"] });
    await openOn(page, "A");
    await showsImage(await surfacePage(context, "2"));
    await page.evaluate(() => {
      const { host } = window.__station;
      const { screens } = host;
      host.screens = async () => {
        await new Promise((resolve) => setTimeout(resolve, 2600));
        return screens();
      };
      window.__station.set(["2", "3"]);
    });
    await page.waitForTimeout(2600);
    await showsImage(await surfacePage(context, "3"));
  });

  test("a closed session doesn't close the window that the next one has", async ({ page, context }) => {
    const { two } = await threeScreens(page, context);
    const frames = (go) =>
      two.evaluate((on) => {
        window.__raf = window.__raf || window.requestAnimationFrame;
        window.__later = window.__later || [];
        window.requestAnimationFrame = on ? window.__raf : (fn) => window.__later.push(fn);
        if (on) window.__later.splice(0).forEach((fn) => window.requestAnimationFrame(fn));
      }, go);
    await page.evaluate(() => {
      const { host } = window.__station;
      const { openSurface } = host;
      window.__asked = [];
      host.openSurface = (id) => {
        if (id === "2") window.__asked.push(performance.now());
        return openSurface(id);
      };
    });
    // Until `ms` after the first session below asked for the window.
    const until = (ms) =>
      page.evaluate(async (time) => {
        while (!window.__asked.length || performance.now() < window.__asked[0] + time) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      }, ms);
    await frames(false); // it can't show that it is blank, which is waited for for a second
    await close(page);
    await mountOn(page, "B");
    await until(700);
    await close(page);
    await mountOn(page, "A");
    await until(1250); // the closed one's second is over, the next one's isn't
    await frames(true);
    await showsImage(two);
    await page.waitForTimeout(1200);
    expect(two.isClosed()).toBe(false);
    expect((await list(page))[0]).toEqual({ screenId: "2", state: "open" });
  });

  test("its element is taken out of the page without close(): the windows go blank", async ({ page, context }) => {
    const { two } = await threeScreens(page, context);
    await page.evaluate(() => document.getElementById("viewer").remove());
    await blank(two, 1000);
  });

  test("a surface lets go of an owner that is gone", async ({ page, context }) => {
    await page.addInitScript(() => {
      if (window.opener) return;
      const { addEventListener, removeEventListener } = window;
      const ofSurfaces = new Set(); // the listeners that the windows' pages put on this one
      window.__leaving = () => ofSurfaces.size;
      window.addEventListener = function (name, fn, ...rest) {
        if (name === "pagehide" && new Error().stack.split("\n")[2].includes("/surface/index.js")) ofSurfaces.add(fn);
        return addEventListener.call(window, name, fn, ...rest);
      };
      window.removeEventListener = function (name, fn, ...rest) {
        ofSurfaces.delete(fn);
        return removeEventListener.call(window, name, fn, ...rest);
      };
    });
    const { two } = await threeScreens(page, context);
    expect(await page.evaluate(() => window.__leaving())).toBe(2);
    await two.reload();
    await showsImage(two);
    await close(page);
    expect(await page.evaluate(() => window.__leaving())).toBe(0);
  });
});

// The metadata of studies A1 and A2 as __host.change (a function of the metadata and the study's UID) makes it.
// named: the studies that the source counts as the open one's patient's (__host.named), instead of comparing headers.
async function changedHeaders(page, change, { screens, protocol, named } = {}) {
  await stationPage(page, { screens });
  await page.evaluate(
    async ([text, own, uids]) => {
      const host = window.__host;
      host.named = uids;
      host.change = new Function(`return (${text})`)();
      const a = (host.a = await host.slow("A"));
      const { wsRequest } = a.source;
      a.source.wsRequest = (action, payload, opts) => {
        const answer = wsRequest(action, payload, opts);
        if (action !== "studies.metadata") return answer;
        const changed = answer.then((got) => {
          const copy = JSON.parse(JSON.stringify(got));
          host.change(copy.metadata, payload.studyInstanceUID);
          return copy;
        });
        return Object.assign(changed, { requestId: answer.requestId });
      };
      if (uids) a.source.samePatient = (open, uid) => open.endsWith(".1") && host.named.includes(uid);
      const store = { load: async () => [own], refresh: async () => [own], list: () => [own], on: () => () => {} };
      await host.mount({
        source: a.source,
        studyUid: "1.2.826.0.1.3680043.10.1512.1",
        station: window.__station.host,
        ...(own ? { plugins: { protocolStore: store } } : {}),
      });
    },
    [change.toString(), protocol || null, named || null],
  );
}
const reload = (page, uid) => page.evaluate((study) => globalThis.DV.studyStore.reloadStudyMetadata(study) && 0, uid);
const setChange = async (page, change) =>
  page.evaluate((text) => {
    window.__host.change = new Function(`return (${text})`)();
  }, change.toString());

test.describe("what is left out for patient safety says so", () => {
  const otherId = (m, uid) => {
    if (uid.endsWith(".2")) m.PatientID = "SYN-Z";
  };

  // The policy of the host's page has no 'unsafe-eval': what the tests hand over as text needs it.
  test.use({ bypassCSP: true });

  test("a prior that is another patient's: in its pane, and no thumbnails", async ({ page, context }) => {
    await changedHeaders(page, otherId, { screens: ["2"] });
    await expectImage(page);
    const two = await surfacePage(context, "2");
    const said = "Not shown: this may be a different patient (another Patient ID)";
    await page.evaluate(() => window.__host.session.layout.applyProtocol("builtin:compare"));
    await expect(two.locator(".viewer-placeholder", { hasText: said }).first()).toBeVisible();
    await expect(page.locator("#status-text")).not.toContainText("No prior study");
    // All of it can be read, in a narrow window too.
    for (const width of [1000, 400, 300]) {
      await two.setViewportSize({ width, height: 500 });
      const outside = () =>
        two.locator(".viewer-placeholder", { hasText: said }).first().evaluate((el) => {
          const range = document.createRange();
          range.selectNodeContents(el);
          const text = range.getBoundingClientRect();
          const pane = el.closest(".viewport-area").getBoundingClientRect();
          const over = [pane.left - text.left, text.right - pane.right, pane.top - text.top, text.bottom - pane.bottom];
          return Math.max(0, Math.round(Math.max(...over)));
        });
      await expect.poll(outside, `${width} px`).toBe(0);
    }
    expect((await second(page)).map((p) => p.state)).toContain("failed");

    const panel = page.locator("#viewer .study-panel").nth(1);
    await panel.locator(".study-panel-header-link").click();
    await expect(panel).toContainText(said);
    await expect(panel.locator("img")).toHaveCount(0);
    await expect(panel.locator(".thumb-item")).toHaveCount(0);
  });

  test("a prior whose header changes while it is on screen", async ({ page, context }) => {
    await changedHeaders(page, () => {}, { screens: ["2"] });
    await expectImage(page);
    const two = await surfacePage(context, "2");
    await page.evaluate(() => window.__host.session.layout.applyProtocol("builtin:compare"));
    await expect.poll(async () => (await second(page)).map((p) => p.study)).toContain(A2);
    const panel = page.locator("#viewer .study-panel").nth(1);
    await expect(panel.locator("img").first()).toBeAttached();
    await setChange(page, (m, uid) => {
      if (uid.endsWith(".2")) m.PatientBirthDate = "";
    });
    await reload(page, A2);
    await expect(two.locator(".viewer-placeholder", { hasText: "no birth date to compare" }).first()).toBeVisible();
    expect((await layout(page)).screens.flatMap((s) => s.panes.map((p) => p.study))).not.toContain(A2);
    await expect(panel.locator("img")).toHaveCount(0);
    await expect(panel).toContainText("no birth date to compare");
  });

  test("a corrected name and ID are in every window, and the prior is asked about again", async ({ page, context }) => {
    await changedHeaders(page, () => {}, { screens: ["2"] });
    await expectImage(page);
    const two = await surfacePage(context, "2");
    await showsPatient(two, "A");
    await page.evaluate(() => window.__host.session.layout.applyProtocol("builtin:compare"));
    await expect.poll(async () => (await second(page)).map((p) => p.study)).toContain(A2);
    await setChange(page, (m, uid) => {
      if (!uid.endsWith(".1")) return;
      m.PatientName = "SYNTHETIC^CHARLIE";
      m.PatientID = "SYN-C";
    });
    await reload(page, A1);
    for (const window of [page, two]) {
      await expect(window.locator("#patient-info-meta")).toContainText("SYN-C");
      await expect.poll(async () => (await shownIn(window)).text).toContain("CHARLIE");
      await expect.poll(async () => (await shownIn(window)).text).not.toMatch(/ALPHA|SYN-A\b/);
    }
    await expect.poll(async () => (await layout(page)).screens.flatMap((s) => s.panes.map((p) => p.study))).not.toContain(A2);
    // The prior is corrected as well: it is the same patient's again.
    await setChange(page, (m) => {
      m.PatientName = "SYNTHETIC^CHARLIE";
      m.PatientID = "SYN-C";
    });
    await reload(page, A2);
    await expect.poll(async () => (await second(page)).map((p) => p.study)).toContain(A2);
  });

  const saysRefused = (window) =>
    window.locator(".viewer-placeholder", { hasText: "Not shown: this may be a different patient" });
  const correctedTwice = async (page, said) => {
    await setChange(page, (m, uid) => {
      if (uid.endsWith(".2")) m.PatientID = "";
    });
    await reload(page, A2);
    await expect(said).toContainText("no Patient ID to compare");
    await setChange(page, (m, uid) => {
      if (uid.endsWith(".2")) m.PatientBirthDate = "";
    });
    await reload(page, A2);
    await expect(said).toContainText("no birth date to compare");
    await setChange(page, () => {});
    await reload(page, A2);
    await expect(said).toHaveCount(0);
  };

  test("corrected back: a prior that the reader put in a pane is there again, and the reader's", async ({
    page, context,
  }) => {
    await changedHeaders(page, () => {}, { screens: ["2"] });
    await expectImage(page);
    const two = await surfacePage(context, "2");
    await showsPatient(two, "A");
    await page.evaluate((uid) => {
      const { viewportGrid: grid } = globalThis.DV;
      return grid.activateSeriesInPane(grid.controllers.findIndex((c) => c.surfaceId !== "main"), uid, 0);
    }, A2);
    await correctedTwice(page, saysRefused(two));
    await expect.poll(async () => (await second(page))[0]).toMatchObject({ study: A2, state: "ready" });
    const readers = () => globalThis.DV.viewportGrid.controllers.find((c) => c.surfaceId !== "main").userAssigned;
    expect(await page.evaluate(readers)).toBe(true);
  });

  test("corrected back: a pane that never showed the prior is empty again", async ({ page }) => {
    await changedHeaders(page, (m, uid) => {
      if (uid.endsWith(".2")) m.PatientID = "";
    }, { screens: ["2"] });
    await expectImage(page);
    await page.evaluate(async (uid) => {
      const { viewportGrid: grid } = globalThis.DV;
      grid.setLayout("1x2", { autoFill: false });
      await grid.activateSeriesInPane(1, uid, 0).catch(() => {});
    }, A2);
    const said = saysRefused(page.locator("#viewer .viewport-pane").nth(1));
    await expect(said).toContainText("no Patient ID to compare");
    await correctedTwice(page, said);
    expect((await main(page)).panes[1]).toEqual({ view: "stack", state: "empty" });
  });

  test("no name and no ID: the window's own line says so, whatever else the toolbar has", async ({ page, context }) => {
    await changedHeaders(page, (m) => {
      m.PatientName = m.PatientID = m.PatientBirthDate = "";
      m.PatientSex = "F";
    }, { screens: ["2"] });
    await expectImage(page);
    const two = await surfacePage(context, "2");
    await two.setViewportSize({ width: 1900, height: 800 });
    await expect(two.locator("#patient-info-meta")).toContainText("Sex");
    await expect(two.locator(".surface-patient")).toBeVisible();
    await expect(two.locator(".surface-patient")).toHaveText("This study has no patient name or ID");
  });

  test("layout.set with another patient's study empties the pane it was for", async ({ page, context }) => {
    await stationPage(page, { screens: ["2"] });
    await openOn(page, "A");
    const two = await surfacePage(context, "2");
    await showsImage(two);
    const applied = await page.evaluate(
      (study) => {
        const panes = [{ study, series: `${study}.1`, view: "stack" }];
        const screens = ["desk", "2"].map((screenId) => ({ screenId, rows: 1, cols: 1, panes }));
        return window.__host.session.layout.set({ screens });
      },
      B1,
    );
    for (const screen of applied.screens) {
      expect(screen.panes[0].study).toBeUndefined();
      expect(screen.panes[0].state).toBe("failed");
    }
    expect((await shownIn(two)).image).toBe(false);
  });

  test("a protocol that is picked by itself and hangs only the prior: the open study is there too", async ({ page }) => {
    const protocol = {
      id: "only-prior", scope: "personal", name: "Only the prior", enabled: true, auto: true, version: 1,
      match: { modalities: ["CT"] }, layout: "1x1", panes: [{ study: "prior", match: { modalities: ["CT"] } }],
    };
    await changedHeaders(page, () => {}, { screens: [], protocol });
    await expectImage(page).catch(() => {});
    await expect.poll(async () => (await main(page)).panes.map((p) => p.study).sort()).toEqual([A1, A2]);
    // The reader's own choice of it hangs what it says.
    await page.evaluate(() => window.__host.session.layout.applyProtocol("only-prior"));
    await expect.poll(async () => (await main(page)).panes.map((p) => p.study)).toEqual([A2]);
  });
});

test.describe("a source that knows which studies are the patient's", () => {
  test.use({ bypassCSP: true });
  const ZULU = "SYNTHETIC^ZULU   ID: SYN-Z   DOB: 1980-02-02\nNot as in the open study: Patient ID, birth date, name";
  const zulu = (m, uid) => {
    if (!uid.endsWith(".2")) return;
    m.PatientName = "SYNTHETIC^ZULU";
    m.PatientID = "SYN-Z";
    m.PatientBirthDate = "19800202";
  };
  const pick = (page, index) =>
    page.evaluate(
      ([uid, i]) => globalThis.DV.viewportGrid.activateSeriesInPane(i, uid, 0).catch(() => {}),
      [A2, index],
    );

  test("a study it names is shown in every window, with its own patient's details", async ({ page, context }) => {
    await changedHeaders(page, zulu, { screens: ["2"], named: [A2] });
    await expectImage(page);
    const two = await surfacePage(context, "2");
    await page.evaluate(() => window.__host.session.layout.applyProtocol("builtin:compare"));
    await expect.poll(async () => (await second(page))[0]).toMatchObject({ study: A2, state: "ready" });
    const line = two.locator(".hud-patient:visible");
    await expect(line).toHaveText(ZULU);
    await expect(two.locator("#patient-info-meta")).toContainText("SYN-A");
    await expect(page.locator(".hud-patient:visible")).toHaveCount(0);
    // The page's own window too, and its thumbnails and documents are the study's.
    await pick(page, 0);
    await expect(page.locator(".hud-patient:visible")).toHaveText(ZULU);
    const panel = page.locator("#viewer .study-panel").nth(1);
    await panel.locator(".study-panel-header-link").click();
    await expect(panel.locator("img").first()).toBeAttached();
    await page.evaluate(() => globalThis.DVDateFormat.set("MM/DD/YYYY"));
    await expect(line).toContainText("DOB: 02/02/1980");

    // The header is corrected: nothing to tell apart.
    await setChange(page, () => {});
    await reload(page, A2);
    await expect(two.locator(".hud-patient:visible")).toHaveCount(0);
    await expect(page.locator(".hud-patient:visible")).toHaveCount(0);
    expect((await second(page))[0].study).toBe(A2);

    // The source doesn't count it as the patient's any more: the headers, now alike, don't matter.
    await page.evaluate(() => {
      window.__host.named = [];
    });
    const said = "Not shown: this may be a different patient (not among this patient's studies)";
    await expect(two.locator(".viewer-placeholder", { hasText: said })).toBeVisible();
    await expect(page.locator(".viewer-placeholder", { hasText: said }).first()).toBeVisible();
    await expect(panel).toContainText(said);
  });

  test("a study that it doesn't name is refused, though the headers are alike", async ({ page, context }) => {
    await changedHeaders(page, () => {}, { screens: ["2"], named: [] });
    await expectImage(page);
    const two = await surfacePage(context, "2");
    await page.evaluate(() => window.__host.session.layout.applyProtocol("builtin:compare"));
    const said = two.locator(".viewer-placeholder", { hasText: "not among this patient's studies" });
    await expect(said).toBeVisible();
    await pick(page, 0);
    expect((await layout(page)).screens.flatMap((s) => s.panes.map((p) => p.study))).not.toContain(A2);
  });

  test("an overlay of another study: whose it is, beside the pane's own", async ({ page }) => {
    await changedHeaders(page, zulu, { screens: [], named: [A2] });
    await expectImage(page);
    await page.evaluate((uid) => {
      const { viewportGrid: grid, studyStore, PaneFusion } = globalThis.DV;
      return studyStore.getOrLoadStudy(uid).then((studyEntry) => {
        const fusion = PaneFusion.for(grid.controllers[0]);
        // As startOverlay leaves it once the reader has fused the series.
        fusion.overlay = { studyEntry, seriesInfo: studyEntry.seriesList[0], state: "loading", message: "" };
        fusion.controller.onOverlayChanged();
      });
    }, A2);
    const line = page.locator("#viewer .viewport-pane").first().locator(".hud-patient");
    await expect(line).toBeVisible();
    await expect(line).toHaveText(`Overlay: ${ZULU}`);
    await page.evaluate(() => globalThis.DV.PaneFusion.for(globalThis.DV.viewportGrid.controllers[0]).removeOverlay());
    await expect(line).toBeHidden();
  });
});

test("one line for support says which screens are used, without names", async ({ page, context }) => {
  const said = [];
  page.on("console", (m) => m.text().startsWith("[screens]") && said.push(m.text()));
  await stationPage(page);
  await page.evaluate(() => {
    window.__station.blocked = ["2"];
  });
  await openOn(page, "A");
  await showsImage(await surfacePage(context, "3"));
  expect(said).toEqual(["[screens] 2 other screens: 1 in use, 1 blocked by the browser"]);
  await close(page);
  await page.evaluate(() => window.__host.open());
  expect(said[said.length - 1]).toBe("[screens] no other screens: the host gives no station");
});

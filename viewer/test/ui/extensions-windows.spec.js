const { test, expect } = require("./fixtures");
const { expectImage } = require("./host-page");
const { own, hosts, expectApart, LONG_LINES } = require("./host-text");
const { stationPage, mountOn, openOn, surfacePage, shownIn, showsImage, showsPatient } = require("./station");

// A host's extensions (extensions.spec.js) in the windows on other screens: their text in the panes there, their buttons
// in the copy of the toolbar, and what is left of them in a window that isn't this viewer's any more.

const A1 = "1.2.826.0.1.3680043.10.1512.1";
const A2 = "1.2.826.0.1.3680043.10.1512.2";
const DETAILS = ["SYNTHETIC^ALPHA", "SYN-A", "1970-01-01"];
const calls = (page) => page.evaluate(() => window.__calls);
const setActive = (page, i) => page.evaluate((n) => globalThis.DV.viewportGrid.setActiveIndex(n), i);

// Patient A on the page and on screen 2, with the extensions that `extensions` puts in window.__list. The source says
// which studies are the patient's.
async function open(page, context, extensions) {
  await stationPage(page, { screens: ["2"] });
  await page.evaluate(() => (window.__calls = []));
  await page.evaluate(extensions);
  await page.evaluate(async (studyUid) => {
    const { source } = await window.__host.slow("A");
    source.samePatient = () => true;
    await window.__host.mount({ source, studyUid, station: window.__station.host, extensions: window.__list });
    await window.__host.session.opened;
  }, A1);
  await expectImage(page);
  const two = await surfacePage(context, "2");
  await showsImage(two);
  return two;
}

// Screen 2 has two panes, the first with the opened study, the second with the patient's other one.
async function twoPanes(page, two) {
  await page.evaluate(async (studies) => {
    await window.__host.session.layout.set({ screens: [{ screenId: "2", rows: 1, cols: 2 }] });
    const grid = globalThis.DV.viewportGrid;
    for (const [i, uid] of studies.entries()) await grid.activateSeriesInPane(grid.controllers.length - 2 + i, uid, 0);
  }, [A1, A2]);
  await expect(two.locator(".viewport-pane")).toHaveCount(2);
  for (const i of [0, 1]) await expect(two.locator(".viewport-pane").nth(i)).toHaveAttribute("data-picture", /^(full|reduced)$/);
}

// That study has another name and ID from now on, which its pane says.
const otherDetails = (page, name) =>
  page.evaluate(
    ([uid, PatientName]) => {
      const { studyStore, viewportGrid } = globalThis.DV;
      Object.assign(studyStore.getEntry(uid).metadata, { PatientName, PatientID: "SYN-Z", PatientBirthDate: "19800202" });
      viewportGrid._updatePatientLines();
    },
    [A2, name],
  );

test.describe("text in a pane on another screen", () => {
  for (const size of [{ width: 1400, height: 800 }, { width: 900, height: 420 }]) {
    test(`leaves the viewer's own where they are, whose study it is above all: ${size.width} px`, async ({ page, context }) => {
      const two = await open(page, context, LONG_LINES);
      await two.setViewportSize(size);
      await twoPanes(page, two);
      await otherDetails(page, `SYNTHETIC^${"ZULU ".repeat(10)}END`);
      await expect(two.locator(".hud-patient:visible")).toContainText("SYN-Z");
      // The panes follow the window's new size a moment later (the zoom they show changes with it), on a busy machine
      // well after 300 ms: what they show counts once it has stood still for a second.
      let before = null;
      let since = 0;
      await expect.poll(async () => {
        const now = await own(two);
        if (JSON.stringify(now) !== JSON.stringify(before)) since = Date.now();
        before = now;
        return Date.now() - since;
      }, { intervals: [50] }).toBeGreaterThan(1000);
      expect(before.filter((mark) => mark.what.includes("hud-patient"))).toHaveLength(1);
      await page.evaluate(() => (window.__said = true));
      await expect.poll(async () => (await hosts(two)).length).toBeGreaterThanOrEqual(size.height > 500 ? 8 : 3);
      await expectApart(two, before);
      const look = await two.locator(".dv-ext-corner").first().evaluate((el) => {
        const { borderLeftWidth, fontStyle, position } = getComputedStyle(el);
        return { borderLeftWidth, fontStyle, position };
      });
      expect(look).toEqual({ borderLeftWidth: "3px", fontStyle: "italic", position: "absolute" });
    });
  }

  test("makes room at once when the pane has to say whose study it is", async ({ page, context }) => {
    const two = await open(page, context, LONG_LINES);
    await two.setViewportSize({ width: 900, height: 420 });
    await twoPanes(page, two);
    await page.evaluate(() => (window.__said = true));
    const said = two.locator(".viewport-pane").nth(1).locator(".viewport-hud-top-left .dv-ext-corner");
    await expect(said).toBeVisible();
    const frames = two.evaluate(async () => {
      const bad = [];
      const pane = document.querySelectorAll(".viewport-pane")[1];
      let seen = 0;
      for (let i = 0; seen < 10 && i < 600; i++) {
        await new Promise((resolve) => requestAnimationFrame(resolve));
        await new Promise((resolve) => setTimeout(resolve)); // as it was drawn
        const line = pane.querySelector(".hud-patient").getBoundingClientRect();
        if (!line.height) continue;
        seen++;
        for (const el of pane.querySelectorAll(".dv-ext-corner")) {
          const box = el.getBoundingClientRect();
          const apart = box.top >= line.bottom || box.bottom <= line.top || box.left >= line.right || box.right <= line.left;
          if (!apart) bad.push([i, el.textContent]);
        }
      }
      return { seen, bad };
    });
    await otherDetails(page, `SYNTHETIC^${"ZULU ".repeat(10)}END`);
    expect(await frames).toEqual({ seen: 10, bad: [] });
  });

  test("follows the image, and is of the pane it is in", async ({ page, context }) => {
    const two = await open(page, context, () => {
      const text = (at) => `${at.pane} ${at.series.split(".").pop()} ${(at.sop || "").split(".").pop()} ${at.frame}`;
      window.__list = [
        {
          id: "host.a",
          activate: (ctx) => {
            window.__ctx = ctx;
            ctx.session.overlay.add({ corner: "bl", text });
            ctx.session.badges.add({ target: "pane", text: (at) => `Badge ${at.pane}` });
          },
        },
      ];
    });
    const place = () =>
      page.evaluate(() => {
        const grid = globalThis.DV.viewportGrid;
        const i = grid.controllers.findIndex((c) => c.surfaceId !== "main");
        const { selectedSeries, selectedFrameIndex } = grid.controllers[i];
        const image = grid.controllers[i].getSelectedImageInstance();
        const last = (uid) => uid.split(".").pop();
        const frame = globalThis.DV.getFrameCountForInstance(image) > 1 ? selectedFrameIndex + 1 : null;
        return `${i} ${last(selectedSeries.seriesInstanceUID)} ${last(image.sopInstanceUID)} ${frame}`;
      });
    const line = two.locator(".dv-ext-line");
    const first = await place();
    await expect(line).toHaveText(first);
    await expect(two.locator(".dv-ext-badge")).toHaveText(`Badge ${first.split(" ")[0]}`);
    await two.locator(".viewport-area").click({ position: { x: 100, y: 300 } });
    await two.keyboard.press("ArrowDown");
    await expect.poll(place).not.toBe(first);
    await expect(line).toHaveText(await place());
    const picture = await page.evaluate(async () => {
      const { view } = window.__ctx.session;
      return [view.state().pane, (await view.capture(view.state()))?.type];
    });
    expect(picture).toEqual([Number(first.split(" ")[0]), "image/png"]);
  });
});

test.describe("buttons in another screen's toolbar", () => {
  const tools = () => {
    const add = (s, id, title, more = {}) => {
      const run = () => window.__calls.push([id, s.view.state().pane]);
      s.commands.register({ id, title, run, ...more });
      s.toolbar.add({ command: id, group: id });
    };
    window.__list = [
      {
        id: "host.tools",
        activate: ({ session: s }) => {
          add(s, "send", "Send to the report");
          add(s, "long", "Show the images that were marked in this study to a colleague");
          add(s, "mark", "Mark", { icon: "pencil" });
          add(s, "off", "Not now", { when: () => !!window.__on });
        },
      },
    ];
  };
  const button = (surface, id) => surface.locator(`[data-ext-command="host.tools/${id}"]`);
  const inMenu = (surface) => surface.locator("#extension-tools").evaluate((el) => el.hasAttribute("data-tb-over"));

  test("act on what that window shows, and leave it its patient's details at every width", async ({ page, context }) => {
    const two = await open(page, context, tools);
    const there = await page.evaluate(() => globalThis.DV.viewportGrid.controllers.findIndex((c) => c.surfaceId !== "main"));
    const onPage = await inMenu(page);
    for (const width of [700, 1000, 1280, 1440, 1900]) {
      await two.setViewportSize({ width, height: 800 });
      await two.waitForTimeout(500); // the window looks at its toolbar five times a second
      const said = await two.evaluate(() => {
        const whole = (el) => !!el && el.getClientRects().length > 0 && el.scrollWidth <= el.clientWidth;
        const line = document.querySelector(".surface-patient");
        if (whole(line)) return [line.textContent];
        const bar = document.querySelector("#patient-info-bar").getBoundingClientRect();
        return ["name", "id", "dob"].map((name) => {
          const value = document.querySelector(`#patient-info-meta [data-meta="${name}"] .meta-value`);
          const box = value.getBoundingClientRect();
          return whole(value) && box.left >= bar.left && box.right <= bar.right ? value.textContent : `${name} is cut`;
        });
      });
      for (const detail of DETAILS) expect(said.join(" "), `${width} px`).toContain(detail);
      for (const id of ["send", "long", "mark"]) {
        await setActive(page, 0);
        await page.evaluate(() => (window.__calls.length = 0));
        if (await inMenu(two)) await two.locator("#btn-toolbar-more").click();
        await button(two, id).click({ timeout: 3000 });
        await expect.poll(() => calls(page), `${id}, ${width} px`).toEqual([[id, there]]);
      }
      expect(await inMenu(page)).toBe(onPage);
    }
    expect(await inMenu(two)).toBe(false);
    await expect(button(two, "off")).toBeDisabled();
    await page.evaluate(() => (window.__on = true));
    await expect(button(two, "off")).toBeEnabled();
  });

  test("the page runs commands in a pane of that window by its number, with the focus elsewhere", async ({ page, context }) => {
    const two = await open(page, context, tools);
    const there = await page.evaluate(() => globalThis.DV.viewportGrid.controllers.findIndex((c) => c.surfaceId !== "main"));
    await page.evaluate(() => {
      const field = document.body.appendChild(document.createElement("input"));
      field.focus();
    });
    const run = (id, pane) => page.evaluate(([name, n]) => window.__host.session.commands.run(name, n === null ? {} : { pane: n }), [id, pane]);
    await setActive(page, 0);
    expect(await run("host.tools/send", there)).toBe(true);
    await expect.poll(() => calls(page)).toEqual([["send", there]]);
    expect(await run("host.tools/off", there)).toBe(false);
    await page.evaluate(() => (window.__on = true));
    expect(await run("host.tools/off", null)).toBe(true); // in the active pane, which is on that screen
    await expect.poll(() => calls(page)).toEqual([["send", there], ["off", there]]);
    await expect(run("host.tools/none", there)).rejects.toThrow(/there is no command/);
    // A tool that the toolbar shows disabled for what the pane shows.
    expect(await run("tool-window", there)).toBe(true);
    await page.evaluate(() => (document.querySelector("#btn-tool-window").disabled = true));
    expect(await run("tool-window", there)).toBe(false);
    expect(await page.evaluate(() => document.activeElement.tagName)).toBe("INPUT");
    await expect(two.locator(".viewport-pane").first()).toBeVisible();
  });

  test("a window that a command opens is that of the click, the menu entry or the key", async ({ page, context }) => {
    const two = await open(page, context, () => {
      const run = ({ window: from }) => from.open("about:blank", "", "popup,width=300,height=200");
      const activate = ({ session: s }) => {
        s.commands.register({ id: "send", title: "Open the report", shortcut: "Y", run });
        s.toolbar.add({ command: "send", group: "a" });
        s.paneMenu.add({ command: "send" });
      };
      window.__list = [{ id: "host.tools", activate }];
    });
    await two.setViewportSize({ width: 1900, height: 800 });
    for (const surface of [two, page]) {
      const at = surface.locator(".viewport-area").first();
      for (const ask of [
        () => button(surface, "send").click(),
        () => surface.keyboard.press("y"),
        async () => {
          await at.click({ button: "right", position: { x: 150, y: 250 } });
          await surface.locator(".vp-ctx-menu .vp-ctx-item", { hasText: "Open the report" }).click();
        },
      ]) {
        await at.click({ position: { x: 100, y: 300 } });
        const [popup] = await Promise.all([surface.waitForEvent("popup", { timeout: 5000 }), ask()]);
        await popup.close();
      }
    }
  });

  test("the question before closing is on the viewer's page, whichever window it was asked from", async ({ page, context }) => {
    const two = await open(page, context, () => {
      const activate = ({ session: s }) => {
        s.commands.register({ id: "send", title: "Finish", run: () => void window.__host.session.close() });
        s.toolbar.add({ command: "send", group: "a" });
        s.overlay.add({ corner: "bl", text: () => "HOSTTEXT" });
        s.before("close", () => "Not yet.");
      };
      window.__list = [{ id: "host.tools", activate }];
    });
    await two.setViewportSize({ width: 1900, height: 800 });
    await button(two, "send").click();
    await expect(page.locator("#extension-ask")).toBeVisible();
    await expect(two.locator("dialog")).toHaveCount(0);
    await page.getByRole("button", { name: "Stay" }).click();
    await showsImage(two);
    await button(two, "send").click();
    await page.getByRole("button", { name: "Close anyway" }).click();
    await expect.poll(() => two.content()).not.toMatch(/HOSTTEXT|data-ext-command|ALPHA/);
  });
});

test.describe("a window that is emptied has nothing left of a host's", () => {
  const says = () => {
    const activate = ({ session: s }) => {
      const run = () => {};
      s.commands.register({ id: "send", title: "HOSTTEXT button", run });
      s.toolbar.add({ command: "send", group: "a" });
      for (const corner of ["tl", "tr", "bl", "br"]) s.overlay.add({ corner, text: () => `HOSTTEXT ${"long ".repeat(40)}` });
      s.badges.add({ target: "pane", text: () => "HOSTTEXT badge" });
    };
    window.__list = [{ id: "host.a", activate }];
  };
  const left = (two) => expect.poll(() => two.content(), { timeout: 3000 }).not.toMatch(/HOSTTEXT|dv-ext-corner|data-ext-command/);
  // For longer than it takes to ask the extension again.
  async function staysSo(two) {
    await left(two);
    await two.waitForTimeout(1500);
    await left(two);
  }
  const openSaying = async (page, context) => {
    const two = await open(page, context, says);
    await expect(two.locator(".dv-ext-corner").first()).toContainText("HOSTTEXT");
    await expect(two.locator("#extension-tools .btn")).toHaveCount(1);
    return two;
  };

  test("the viewer is closed, and the next study is another patient's", async ({ page, context }) => {
    const two = await openSaying(page, context);
    await page.evaluate(() => window.__host.session.close({ ask: false }));
    await staysSo(two);
    await openOn(page, "B");
    await showsPatient(two, "B");
    await staysSo(two);
  });

  test("its owner is gone", async ({ page, context }) => {
    const two = await openSaying(page, context);
    await page.goto("about:blank");
    await staysSo(two);
  });

  test("another viewer takes it, while this one goes on", async ({ page, context }) => {
    const two = await openSaying(page, context);
    const [tab] = await Promise.all([page.waitForEvent("popup"), page.evaluate(() => window.open("", "tab-b") && 0)]);
    await stationPage(tab, { screens: ["2"] });
    await mountOn(tab, "B");
    await showsPatient(two, "B");
    await staysSo(two);
    await expect(page.locator(".dv-ext-corner").first()).toContainText("HOSTTEXT");
  });

  test("its owner has another study and has told nobody: nothing of it is seen", async ({ page, context }) => {
    await context.addInitScript(() => {
      let real;
      const adopt = (owner, lease) => {
        window.__lease = lease;
        return real.adopt(owner, lease);
      };
      Object.defineProperty(window, "DVSurface", {
        configurable: true,
        get: () => real && { version: real.version, viewer: real.viewer, owned: real.owned, adopt },
        set: (value) => (real = value),
      });
    });
    const two = await openSaying(page, context);
    expect((await shownIn(two)).text).toContain("HOSTTEXT");
    await page.evaluate(() => (window.__station.windows["2"].__lease.studyUid = "1.2.826.0.1.3680043.10.1512.3"));
    for (const wait of [1000, 1500]) {
      await two.waitForTimeout(wait);
      expect(await shownIn(two)).toMatchObject({ covered: true, text: expect.not.stringContaining("HOSTTEXT") });
    }
  });

  test("a pane whose study may not be shown any more", async ({ page, context }) => {
    const two = await openSaying(page, context);
    await twoPanes(page, two);
    const pane = two.locator(".viewport-pane").nth(1);
    await expect(pane.locator(".dv-ext-corner").first()).toBeVisible();
    await page.evaluate((other) => {
      globalThis.DV.viewportGrid.controllers.at(-1).source.samePatient = (open, uid) => uid !== other;
    }, A2);
    await expect(pane.locator(".viewer-placeholder")).toContainText("Not shown");
    await expect(pane.locator(".dv-ext-corner")).toHaveCount(0);
    await expect(two.locator(".viewport-pane").first().locator(".dv-ext-corner").first()).toBeVisible();
  });
});

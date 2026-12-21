const { test, expect } = require("./fixtures");
const { stationPage, openOn, surfacePage, showsImage, showsPatient } = require("./station");

// The viewer's windows as one set (mount's windows.linked, docs/viewer-host-contract.md section 7), the same rows on
// every screen with chrome "compact", and a screen that the hanging leaves with nothing.

const openSet = async (page, context, options = {}, patient = "A") => {
  await stationPage(page, options.station || {});
  await page.evaluate(() => {
    window.__closed = [];
    window.__events = (session) => session.on("windows-closed", (event) => window.__closed.push(event));
  });
  await openOn(page, patient, { windows: { linked: true }, ...options.mount });
  await page.evaluate(() => window.__events(window.__host.session));
};

const bottomRow = (p) =>
  p.evaluate(() => {
    const bars = [...document.querySelectorAll(".viewer-statusbar")].filter((el) => el.getClientRects().length);
    const bar = bars[bars.length - 1];
    const r = bar.getBoundingClientRect();
    return { height: Math.round(r.height), fromBottom: Math.round(document.documentElement.clientHeight - r.bottom) };
  });
const toolbarRow = (p) =>
  p.evaluate(() => {
    const r = document.querySelector("#patient-info-bar").getBoundingClientRect();
    return { top: Math.round(r.top), height: Math.round(r.height) };
  });

test("linked: the reader closing one screen closes the set, says nothing of it, and the host hears it", async ({ page, context }) => {
  await openSet(page, context);
  const [two, three] = [await surfacePage(context, "2"), await surfacePage(context, "3")];
  await showsImage(two);
  expect(await page.evaluate(() => window.__host.session.features)).toContain("linked-windows");
  const threeClosed = three.waitForEvent("close");
  await two.close();
  await threeClosed;
  await expect.poll(() => page.evaluate(() => window.__host.session.windows.list().map((s) => s.state))).toEqual(["closed", "closed"]);
  await expect.poll(() => page.evaluate(() => window.__closed)).toEqual([{ reason: "reader", screen: "Screen 2" }]);
  await expect(page.locator("#viewer .surface-bar")).toHaveCount(0);
  await page.evaluate(() => window.__host.session.close());
});

test("closing the viewer's own window closes every screen", async ({ page, context }) => {
  await openSet(page, context);
  const [two, three] = [await surfacePage(context, "2"), await surfacePage(context, "3")];
  await showsImage(two);
  const gone = Promise.all([two.waitForEvent("close"), three.waitForEvent("close")]);
  await page.close({ runBeforeUnload: false });
  await gone;
});

test("session.windows.closeAll(): the host closes the set, and hears it", async ({ page, context }) => {
  await openSet(page, context);
  await showsImage(await surfacePage(context, "3"));
  await page.evaluate(() => window.__host.session.windows.closeAll());
  await expect.poll(() => page.evaluate(() => window.__closed)).toEqual([{ reason: "host" }]);
  await page.evaluate(() => window.__host.session.close());
});

test("focusAll: the other screens first, the viewer's own window last; a focus of one brings the others", async ({ page, context }) => {
  await openSet(page, context);
  await showsImage(await surfacePage(context, "3"));
  const spy = () =>
    page.evaluate(() => {
      window.__order = [];
      const note = (w, name) => {
        const own = w.focus.bind(w);
        w.focus = () => {
          window.__order.push(name);
          own();
        };
      };
      note(window, "main");
      for (const [id, w] of Object.entries(window.__station.windows)) note(w, id);
    });
  await spy();
  await page.evaluate(() => window.__host.session.windows.focusAll());
  expect(await page.evaluate(() => window.__order)).toEqual(["2", "3", "main"]);

  // The reader brings screen 3 up: the others come with it, and it is focused last. What that focusing causes brings
  // nothing up again.
  await page.waitForTimeout(700);
  await page.evaluate(() => {
    window.__order = [];
    window.__station.windows["3"].dispatchEvent(new Event("focus"));
  });
  await page.waitForTimeout(700);
  expect(await page.evaluate(() => window.__order)).toEqual(["2", "main", "3"]);
  await page.evaluate(() => window.__host.session.close());
});

test("a blocked window: the bar names the screen by its place and says how to allow it", async ({ page, context }) => {
  await stationPage(page, { screens: ["left-monitor", "right-monitor"] });
  await page.evaluate(() => (window.__station.blocked = ["right-monitor"]));
  await openOn(page, "A", { windows: { linked: true } });
  const bar = page.locator("#viewer .surface-bar");
  await expect(bar).toContainText("Screen 3 couldn't open: allow pop-ups for this site.");
  await expect(bar.getByRole("button", { name: "Open screen 3", exact: true })).toBeVisible();
  // No name of the host's, and no window's, anywhere a reader can read it.
  const left = await surfacePage(context, "left-monitor");
  await showsImage(left);
  for (const p of [page, left]) {
    const text = await p.evaluate(() =>
      [document.body.innerText, ...[...document.querySelectorAll("[title], [aria-label]")].map((el) => `${el.title} ${el.ariaLabel || ""}`)].join(" "),
    );
    expect(text).not.toMatch(/monitor|screen-/i);
  }
  await page.evaluate(() => window.__host.session.close());
});

test("compact: the toolbar row and the bottom row are the same in every window, shown or not together", async ({ page, context }) => {
  await openSet(page, context, { mount: { chrome: "compact" } });
  const two = await surfacePage(context, "2");
  await showsImage(two);
  await expect.poll(() => toolbarRow(two)).toEqual(await toolbarRow(page));
  expect((await toolbarRow(page)).top).toBe(0);

  // The synthetic files have one that can't be read, which the status bar says: in every window.
  await expect.poll(() => bottomRow(two)).toEqual({ height: 30, fromBottom: 0 });
  expect(await bottomRow(page)).toEqual({ height: 30, fromBottom: 0 });
  await expect(two.locator("#local-files-status")).toHaveText(/unreadable/);

  // Nothing to say: no bottom row anywhere.
  await page.evaluate(() => (document.querySelector("#viewer #local-files-status").hidden = true));
  await expect.poll(() => bottomRow(two)).toEqual({ height: 0, fromBottom: 0 });
  expect(await bottomRow(page)).toEqual({ height: 0, fromBottom: 0 });

  // The host's controls in the slot: on every screen, and a click on a copy is a click on the host's own.
  await page.evaluate(() => {
    const button = document.createElement("button");
    button.id = "host-next";
    button.textContent = "Next study";
    button.addEventListener("click", () => (window.__nextClicks = (window.__nextClicks || 0) + 1));
    window.__host.session.statusSlot().append(button);
  });
  await expect.poll(() => bottomRow(two)).toEqual({ height: 30, fromBottom: 0 });
  await two.locator("#host-next").click();
  await expect.poll(() => page.evaluate(() => window.__nextClicks)).toBe(1);
  await page.evaluate(() => window.__host.session.close());
});

test("a screen the hanging leaves with nothing says so plainly", async ({ page, context }) => {
  // Patient B has one series: the other screens have nothing of it to show.
  await openSet(page, context, {}, "B");
  const two = await surfacePage(context, "2");
  await showsPatient(two, "B");
  await expect(two.locator(".viewer-placeholder").first()).toHaveText("Nothing to show here. Drag a series here.");
  expect(await two.evaluate(() => document.body.innerText)).not.toMatch(/render/i);
  await page.evaluate(() => window.__host.session.close());
});

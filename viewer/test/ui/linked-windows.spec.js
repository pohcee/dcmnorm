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
      const host = window.__station.host;
      const own = host.focus;
      host.focus = () => {
        window.__order.push("host");
        own();
      };
    });
  await spy();
  await page.evaluate(() => window.__host.session.windows.focusAll());
  // The host's own windows first: they never take the keyboard from the viewer's.
  expect(await page.evaluate(() => window.__order)).toEqual(["host", "2", "3", "main"]);

  // The reader brings screen 3 up: the others come with it, and it is focused last. What that focusing causes brings
  // nothing up again.
  await page.waitForTimeout(700);
  await page.evaluate(() => {
    window.__order = [];
    window.__station.windows["3"].dispatchEvent(new Event("focus"));
  });
  await page.waitForTimeout(700);
  expect(await page.evaluate(() => window.__order)).toEqual(["host", "2", "main", "3"]);
  await page.evaluate(() => window.__host.session.close());
});

test("linked: the reader moving from one screen to another brings no window up, and the clicked one keeps the focus", async ({ page, context }) => {
  await openSet(page, context);
  const three = await surfacePage(context, "3");
  await showsImage(three);
  await page.waitForTimeout(700); // past the set's own raise when it opened
  await page.evaluate(() => {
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
    window.__station.host.focus = () => window.__order.push("host");
  });
  // main -> 3 -> 2 -> main, each a blur in the set and the focus of another of its windows at once.
  const move = (from, to) =>
    page.evaluate(([a, b]) => {
      const of = (id) => (id === "main" ? window : window.__station.windows[id]);
      of(a).dispatchEvent(new Event("blur"));
      of(b).dispatchEvent(new Event("focus"));
    }, [from, to]);
  await move("main", "3");
  await move("3", "2");
  await move("2", "main");
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => window.__order)).toEqual([]);
  // Back from another application (no blur in the set just before): the set comes up, the clicked window last.
  await page.waitForTimeout(200);
  await page.evaluate(() => window.__station.windows["2"].dispatchEvent(new Event("focus")));
  await expect.poll(() => page.evaluate(() => window.__order)).toEqual(["host", "3", "main", "2"]);
  await page.evaluate(() => window.__host.session.close());
});

// The set with its focus() calls noted in window.__order, past its own raise when it opened.
async function noted(page, context) {
  await openSet(page, context);
  await showsImage(await surfacePage(context, "3"));
  await page.waitForTimeout(700);
  await page.evaluate(() => {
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
    window.__station.host.focus = () => window.__order.push("host");
  });
}

test("linked: a move between screens told focus first and blur after is a move too", async ({ page, context }) => {
  await noted(page, context);
  await page.evaluate(async () => {
    window.__station.windows["3"].dispatchEvent(new Event("focus"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    window.dispatchEvent(new Event("blur"));
  });
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => window.__order)).toEqual([]);
  await page.evaluate(() => window.__host.session.close());
});

test("linked: the focus going into an iframe of the page and back, or to the Documents window and back, brings nothing up", async ({ page, context }) => {
  await noted(page, context);
  // An iframe of the host's page: the page's window is blurred, with the iframe the active element.
  await page.evaluate(async () => {
    const frame = document.createElement("iframe");
    document.body.appendChild(frame);
    frame.focus();
    window.dispatchEvent(new Event("blur"));
    await new Promise((resolve) => setTimeout(resolve, 400));
    window.dispatchEvent(new Event("focus")); // the reader clicks back into the viewer
  });
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => window.__order)).toEqual([]);
  // The Documents window (documents-window.js tells its blur on the page's document): back from it to screen 2.
  await page.evaluate(async () => {
    await new Promise((resolve) => setTimeout(resolve, 400));
    document.dispatchEvent(new CustomEvent("dv:own-window-blur"));
    window.__station.windows["2"].dispatchEvent(new Event("focus"));
  });
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => window.__order)).toEqual([]);
  // From elsewhere (nothing of the viewer's blurred near it): the set comes up.
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect.poll(() => page.evaluate(() => window.__order)).toEqual(["host", "2", "3", "main"]);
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

test("compact: the toolbar row and the bottom row are the same in every window", async ({ page, context }) => {
  await openSet(page, context, { mount: { chrome: "compact" } });
  const two = await surfacePage(context, "2");
  await showsImage(two);
  await expect.poll(() => toolbarRow(two)).toEqual(await toolbarRow(page));
  expect((await toolbarRow(page)).top).toBe(0);

  // The bottom row: the same in every window, with what the viewer's own says.
  await expect.poll(() => bottomRow(two)).toEqual({ height: 30, fromBottom: 0 });
  expect(await bottomRow(page)).toEqual({ height: 30, fromBottom: 0 });
  await expect(two.locator("#local-files-status")).toHaveText(/unreadable/);

  // The host's controls in the slot: on every screen, and a click on a copy is a click on the host's own.
  await page.evaluate(() => {
    const button = document.createElement("button");
    button.id = "host-next";
    button.textContent = "Next study";
    button.addEventListener("click", () => (window.__nextClicks = (window.__nextClicks || 0) + 1));
    window.__host.session.statusSlot().append(button);
  });
  await expect(two.locator("#host-next")).toBeVisible();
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

test("a series dragged from the viewer's window onto another screen's pane is shown there; the drag brings no window up", async ({ page, context }) => {
  await openSet(page, context);
  const two = await surfacePage(context, "2");
  await showsImage(two);
  const paneText = () => two.evaluate(() => document.querySelector(".viewport-area").innerText);
  // A series that screen 2 doesn't show.
  const before = await paneText();
  const chosen = await page.evaluate((shown) => {
    const items = [...document.querySelectorAll("#viewer .thumb-item")];
    const i = items.findIndex((el) => !shown.includes(el.querySelector(".thumb-label, .thumb-desc, .thumb-title")?.innerText || el.innerText.split("\n")[0]));
    return i;
  }, before);
  expect(chosen).toBeGreaterThanOrEqual(0);
  await page.evaluate(() => {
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
  await page.waitForTimeout(700); // what bringing the set up at the start caused is over
  // The drag, as the browser gives it across windows: it starts on the thumbnail here, the other window may get the focus
  // as the pointer comes over it, the drop is there, and the drag ends here.
  const said = await page.evaluate(async (index) => {
    const thumb = document.querySelectorAll("#viewer .thumb-item")[index];
    const here = new DataTransfer();
    thumb.dispatchEvent(new DragEvent("dragstart", { bubbles: true, dataTransfer: here }));
    const payload = here.getData("application/json");
    const w = window.__station.windows["2"];
    const there = new w.DataTransfer();
    there.setData("application/json", payload);
    const area = w.document.querySelector(".viewport-area");
    w.dispatchEvent(new w.Event("focus"));
    for (const type of ["dragenter", "dragover", "drop"]) area.dispatchEvent(new w.DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: there }));
    thumb.dispatchEvent(new DragEvent("dragend", { bubbles: true, dataTransfer: here }));
    return JSON.parse(payload);
  }, chosen);
  expect(Number.isInteger(said.seriesIndex)).toBe(true);
  // Shown on screen 2, in its pane; the set is still open; and nothing was brought up by the drag.
  await expect.poll(paneText).toMatch(new RegExp(`^Series ${said.seriesIndex + 1}\\n`));
  expect(before).not.toMatch(new RegExp(`^Series ${said.seriesIndex + 1}\\n`));
  await showsImage(two);
  expect(await page.evaluate(() => window.__host.session.windows.list().map((s) => s.state))).toEqual(["open", "open"]);
  expect(await page.evaluate(() => window.__order)).toEqual([]);
  expect(await page.evaluate(() => window.__closed)).toEqual([]);
  await page.evaluate(() => window.__host.session.close());
});

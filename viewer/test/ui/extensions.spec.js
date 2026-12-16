const fs = require("node:fs");
const path = require("node:path");
const { test, expect } = require("./fixtures");
const { hostPage } = require("./host-page");

// A host's extensions (docs/viewer.md "Extensions"): the one of examples/extension/, which uses every place there is,
// by what the reader sees; then extensions that fail, each in a way of its own, over images that stay as they are.

const FIRST = "1.2.826.0.1.3680043.10.1512.1";
const EXAMPLE = fs.readFileSync(path.join(__dirname, "../../examples/extension/notes.js"), "utf8");
const $ = (page, selector) => page.locator(`#viewer ${selector}`);
const pane = (page, n = 0) => $(page, ".viewport-pane").nth(n);
const area = (page, n = 0) => pane(page, n).locator(".viewport-area");
const subtitle = (page) => pane(page).locator(".hud-subtitle");
const status = (page) => $(page, "#extensions-status");
const tool = (page, key) => $(page, `[data-ext-command="${key}"]`);
const lines = (page, corner) => pane(page).locator(`.viewport-hud-${corner} .dv-ext-line`);
const dialog = (page) => $(page, "#extension-ask");
const calls = (page) => page.evaluate(() => window.__calls);
const session = (page, run, arg) =>
  page.evaluate(([source, given]) => window.__run[source](window.__host.session, given), [run, arg]);

function errors(page) {
  const list = [];
  page.on("console", (message) => {
    if (message.text().includes("[viewer] extension")) list.push(message.text());
  });
  return list;
}

// Patient A's first study with its 12-slice CT (series 6) in the active pane. `extensions` runs in the page and puts
// the list in window.__list; window.__calls is for what they tell.
async function open(page, extensions, options = {}) {
  await hostPage(page, { assets: { "notes.js": EXAMPLE } });
  await page.evaluate(() => {
    window.__calls = [];
    // What a test asks of an extension's ctx.session (window.__ctx) or the host's session.
    window.__run = {
      configure: (host, config) => host.configure(config),
      state: () => window.__ctx.session.view.state(),
      open: (host, reference) => window.__ctx.session.view.open(reference),
      capture: async (host, at) => {
        const blob = await window.__ctx.session.view.capture(at);
        if (!blob) return null;
        const picture = await createImageBitmap(blob);
        return { type: blob.type, width: picture.width, height: picture.height };
      },
      annotations: () => window.__ctx.session.annotations.list(),
      keyImages: () => window.__ctx.session.keyImages.list(),
      study: () => window.__ctx.session.view.state()?.study,
    };
  });
  await page.evaluate(extensions);
  await mount(page, options);
}
async function mount(page, options = {}) {
  await page.evaluate(
    (given) => window.__host.open({ ...given, extensions: window.__list }),
    { studyUid: FIRST, ...options },
  );
  await imageShown(page);
  await page.evaluate(async (study) => {
    const { seriesList } = globalThis.DV.studyStore.getEntry(study);
    const at = seriesList.findIndex((s) => s.seriesInstanceUID.endsWith(".6"));
    await globalThis.DV.viewportGrid.activateSeriesInPane(0, study, at);
  }, FIRST);
  await expect(subtitle(page)).toContainText("/12");
  await imageShown(page);
}
const imageShown = (page) => expect(pane(page).locator(".hud-quality")).toHaveText(/lossless/i, { timeout: 30000 });

const example = async () => {
  const { notes } = await import("/host/notes.js");
  window.__sent = [];
  window.__list = [notes({ send: async (list) => window.__sent.push(list) })];
};
// An extension that only hands out its ctx.
const plain = () => {
  window.__list = [{ id: "host.plain", activate: (ctx) => (window.__ctx = ctx) }];
};

test.describe("the example", () => {
  test.beforeEach(({ page }) => open(page, example));

  test("a note is added from the toolbar, the keyboard, the pane's menu and the panel, and is seen everywhere", async ({
    page,
  }) => {
    const panel = page.getByRole("region", { name: "Notes" });
    await expect(panel).toBeVisible();
    await expect(tool(page, "example.notes/add")).toHaveAttribute("title", "Add a note (N)");
    await expect(tool(page, "example.notes/send")).toBeDisabled();

    await tool(page, "example.notes/add").click();
    await expect(panel.locator("li")).toHaveCount(1);
    await expect(tool(page, "example.notes/send")).toBeEnabled();

    await page.keyboard.press("n");
    await expect(panel.locator("li")).toHaveCount(2);

    await area(page).click({ button: "right", position: { x: 200, y: 200 } });
    const entry = page.locator(".vp-ctx-menu .vp-ctx-item", { hasText: "Add a note" });
    await expect(entry).toContainText("N");
    await entry.click();
    await expect(panel.locator("li")).toHaveCount(3);

    // What is typed in the panel's field is no shortcut: not of the viewer's (w, r, z), not of the extension's (n).
    const field = panel.getByLabel("A note");
    await field.click();
    await page.keyboard.type("wrong zone");
    await expect(field).toHaveValue("wrong zone");
    expect(await area(page).getAttribute("data-tool-cursor")).toBe("scroll");
    await page.keyboard.press("Enter");
    await expect(panel.locator("li")).toHaveCount(4);
    await expect(panel.locator("li").last()).toHaveText("wrong zone");

    await expect(lines(page, "bottom-left")).toHaveText("4 notes");
    await expect(pane(page).locator(".viewport-hud-top-left .dv-ext-badges")).toHaveText("Noted");
    await expect($(page, `.thumb-item[data-study-uid="${FIRST}"] .dv-ext-badges`)).toHaveText("4");
    await expect($(page, ".study-panel-meta-row .dv-ext-badges")).toHaveText("4 notes");
  });

  test("what is said of an image goes with it, and a note brings its image back", async ({ page }) => {
    const first = await subtitle(page).textContent();
    await tool(page, "example.notes/add").click();
    const badge = pane(page).locator(".viewport-hud-top-left .dv-ext-badges");
    await expect(badge).toHaveText("Noted");
    await area(page).hover();
    await page.keyboard.press("ArrowDown");
    await expect(subtitle(page)).not.toHaveText(first);
    await expect(badge).toHaveCount(0);
    // Another series has no line either.
    await $(page, `.thumb-item[data-study-uid="${FIRST}"]`).first().click();
    await expect(lines(page, "bottom-left")).toHaveCount(0);
    await page.getByRole("region", { name: "Notes" }).getByRole("button", { name: "Look again" }).click();
    await expect(subtitle(page)).toHaveText(first);
    await expect(badge).toHaveText("Noted");
  });

  test("the panel takes its place from the images, and its grip changes how much", async ({ page }) => {
    const width = async (selector) => (await $(page, selector).boundingBox()).width;
    const card = await width(".viewer-card-viewport");
    const images = await width("#viewport-grid");
    expect(card - images).toBeGreaterThan(200);
    const canvas = () => area(page).locator("canvas.viewer-gpu-canvas").boundingBox();
    const before = (await canvas()).width;
    const grip = $(page, '.dv-panels[data-side="right"] [role="separator"]');
    const box = await grip.boundingBox();
    await page.mouse.move(box.x + 2, box.y + 100);
    await page.mouse.down();
    await page.mouse.move(box.x - 78, box.y + 100, { steps: 4 });
    await page.mouse.up();
    await expect.poll(() => width("#viewport-grid")).toBeCloseTo(images - 80, -1);
    await expect.poll(async () => (await canvas()).width).toBeLessThan(before);
    await grip.focus();
    const slice = await subtitle(page).textContent();
    const now = await width("#viewport-grid");
    await page.keyboard.press("ArrowRight");
    await expect.poll(() => width("#viewport-grid")).toBeCloseTo(now + 16, 0);
    expect(await subtitle(page).textContent()).toBe(slice);
  });

  test("closing with notes that were not sent asks the reader, who can stay", async ({ page }) => {
    const close = (options) =>
      page.evaluate((given) => {
        window.__closed = undefined;
        window.__host.session.close(given).then((closed) => (window.__closed = closed));
      }, options);
    const closed = () => page.evaluate(() => window.__closed);
    await tool(page, "example.notes/add").click();
    await close();
    await expect(dialog(page)).toContainText("example.notes: The notes have not been sent.");
    await expect(dialog(page)).toBeFocused();
    await page.keyboard.press("Escape");
    await expect.poll(closed).toBe(false);
    await expect(dialog(page)).toBeHidden();
    await imageShown(page);

    await close();
    await dialog(page).getByRole("button", { name: "Close anyway" }).click();
    await expect.poll(closed).toBe(true);
    await expect(page.locator("#viewer > *")).toHaveCount(0);

    // Sent: nobody is asked. And the one before left nothing.
    await mount(page);
    await expect(page.getByRole("region", { name: "Notes" }).locator("li")).toHaveCount(0);
    await tool(page, "example.notes/add").click();
    await tool(page, "example.notes/send").click();
    await expect(tool(page, "example.notes/send")).toBeDisabled();
    expect(await page.evaluate(() => window.__sent.length)).toBe(1);
    await close();
    await expect.poll(closed).toBe(true);
  });

  test("the host closes without asking, also while the reader is being asked", async ({ page }) => {
    await tool(page, "example.notes/add").click();
    await page.evaluate(() => {
      window.__answers = [];
      window.__host.session.close().then((closed) => window.__answers.push(closed));
    });
    await expect(dialog(page)).toBeVisible();
    expect(await page.evaluate(() => window.__host.session.close({ ask: false }))).toBe(true);
    await expect.poll(() => page.evaluate(() => window.__answers)).toEqual([true]);
    await expect(page.locator("#viewer > *")).toHaveCount(0);
    await mount(page);
  });

  test("opening other files asks too", async ({ page }) => {
    await tool(page, "example.notes/add").click();
    await page.evaluate(() => globalThis.DV.byId("local-btn-open").click());
    await expect(dialog(page)).toContainText("Leave this study?");
    await dialog(page).getByRole("button", { name: "Stay" }).click();
    await expect(dialog(page)).toBeHidden();
    await imageShown(page);
    await page.evaluate(() => globalThis.DV.byId("local-btn-open").click());
    const reloaded = page.waitForEvent("load");
    await dialog(page).getByRole("button", { name: "Leave anyway" }).click();
    await reloaded;
  });

  test("what the host couldn't take is still there, and so is the question", async ({ page }) => {
    await page.evaluate(() => {
      window.__answer = [];
      // The example's `send` in this spec goes through window.__sent.push.
      window.__sent.push = () => {
        throw new Error("503");
      };
    });
    const panel = page.getByRole("region", { name: "Notes" });
    await tool(page, "example.notes/add").click();
    await tool(page, "example.notes/send").click();
    await expect(panel.getByRole("status")).toContainText("could not be sent");
    await expect(panel.locator("li")).toHaveCount(1);
    await expect(status(page)).toBeHidden();
    await expect(tool(page, "example.notes/send")).toBeEnabled();

    // A note made while the others are on their way isn't among them.
    await page.evaluate(() => {
      window.__sent.push = (list) => new Promise((resolve) => (window.__taken = () => resolve(list.length)));
    });
    await tool(page, "example.notes/send").click();
    await expect(panel.getByRole("status")).toBeEmpty();
    await tool(page, "example.notes/add").click();
    await expect(panel.locator("li")).toHaveCount(2);
    await page.evaluate(() => window.__taken());
    await expect(tool(page, "example.notes/send")).toBeEnabled();
    await page.evaluate(() => void window.__host.session.close());
    await expect(dialog(page)).toContainText("have not been sent");
  });

  test("a shortcut the config gives to the viewer is the viewer's, and the extension's again after", async ({ page }) => {
    const notes = page.getByRole("region", { name: "Notes" }).locator("li");
    const warned = [];
    page.on("console", (message) => message.type() === "warning" && warned.push(message.text()));
    await session(page, "configure", { shortcuts: { "tool-zoom": "N" } });
    await expect.poll(() => warned.join("\n")).toMatch(/example\.notes\/add.*N .*tool-zoom/);
    await expect(tool(page, "example.notes/add")).toHaveAttribute("title", "Add a note");
    await page.keyboard.press("n");
    expect(await area(page).getAttribute("data-tool-cursor")).toBe("zoom");
    await expect(notes).toHaveCount(0);
    await session(page, "configure", { shortcuts: { "tool-zoom": "Z" } });
    await expect(tool(page, "example.notes/add")).toHaveAttribute("title", "Add a note (N)");
    await page.keyboard.press("n");
    await expect(notes).toHaveCount(1);
  });
});

test.describe("what an extension asks the viewer", () => {
  test("the state, a place shown again, its picture and the lists", async ({ page }) => {
    await open(page, plain);
    const state = await session(page, "state");
    expect(state).toMatchObject({ pane: 0, study: FIRST, frame: null });
    expect(state.layout).toMatch(/^1x[12]$/);
    expect(state.series).toMatch(/\.6$/);
    expect(state.sop).toBeTruthy();
    expect(state.window.width).toBeGreaterThan(0);

    await page.keyboard.press("ArrowDown");
    await expect.poll(async () => (await session(page, "state")).sop).not.toBe(state.sop);
    expect(await session(page, "open", { ...state, window: { center: 50, width: 123 } })).toBe(true);
    expect(await session(page, "state")).toEqual({ ...state, window: { center: 50, width: 123 } });

    const picture = await session(page, "capture");
    expect(picture.type).toBe("image/png");
    expect(picture.width).toBeGreaterThan(100);
    expect(await session(page, "capture", 7)).toBe(null);

    expect(await session(page, "keyImages")).toEqual([]);
    await page.keyboard.press("k");
    await expect.poll(() => session(page, "keyImages")).toEqual([
      { study: FIRST, series: state.series, sop: state.sop },
    ]);
    expect(await session(page, "annotations")).toEqual([]);
    await page.keyboard.press("m");
    const box = await area(page).boundingBox();
    await page.mouse.move(box.x + 200, box.y + 200);
    await page.mouse.down();
    await page.mouse.move(box.x + 300, box.y + 200, { steps: 4 });
    await page.mouse.up();
    await expect.poll(async () => (await session(page, "annotations")).length).toBe(1);
    const [made] = await session(page, "annotations");
    expect(made).toMatchObject({ type: "length", study: FIRST, series: state.series, sop: state.sop });
    expect(made.value).toMatch(/\d/);
    await page.keyboard.press("Escape");
    await page.keyboard.press("PageDown");
    await expect.poll(async () => (await session(page, "state")).sop).not.toBe(state.sop);
    expect(await session(page, "open", { measurement: made.id })).toBe(true);
    expect((await session(page, "state")).sop).toBe(state.sop);
  });

  test("what is not there isn't shown, and the pane stays as it is", async ({ page }) => {
    await open(page, plain);
    const before = await session(page, "state");
    const wrong = [
      null,
      {},
      { study: "1.2.3" }, // a study the reader can't open here
      { study: "1.2.3", sop: before.sop },
      { study: FIRST, sop: "1.2.3" },
      { study: FIRST, series: "1.2.3" },
      { ...before, frame: 2 }, // the image has one
      { ...before, frame: 0 },
      { ...before, window: { center: 1, width: 0 } },
      { measurement: "none" },
      { series: 5 },
    ];
    for (const reference of wrong) expect(await session(page, "open", reference), JSON.stringify(reference)).toBe(false);
    expect(await session(page, "state")).toEqual(before);
    await expect(status(page)).toBeHidden();
  });

  test("a picture of a place is of that place, or none", async ({ page }) => {
    await open(page, plain);
    const first = await session(page, "state");
    expect((await session(page, "capture", first)).type).toBe("image/png");
    await page.keyboard.press("ArrowDown");
    await expect.poll(async () => (await session(page, "state")).sop).not.toBe(first.sop);
    expect(await session(page, "capture", first)).toBe(null);
    expect((await session(page, "capture", 0)).type).toBe("image/png");
    // Asked for in the same moment the pane goes on.
    const now = await session(page, "state");
    const picture = await page.evaluate((place) => {
      const asked = window.__ctx.session.view.capture(place);
      globalThis.DV.viewportGrid.activeController.stepImageSelection(1);
      return asked;
    }, now);
    expect(picture).toBe(null);
  });

  test("another study of the patient is shown", async ({ page }) => {
    await open(page, plain);
    const other = await page.evaluate(
      (first) => [...globalThis.DV.viewportGrid.seriesPanel.panels.keys()].find((uid) => uid !== first),
      FIRST,
    );
    expect(await session(page, "open", { study: other })).toBe(true);
    expect((await session(page, "state")).study).toBe(other);
    await imageShown(page);
  });

  test("no picture and no key images where the host doesn't allow them", async ({ page }) => {
    await open(page, plain, { config: { allow: { exportImage: false, keyImages: false } } });
    expect(await session(page, "capture")).toBe(null);
    expect(await session(page, "keyImages")).toEqual([]);
    await session(page, "configure", { allow: { exportImage: true } });
    expect((await session(page, "capture")).type).toBe("image/png");
  });

  test("a plane has no image of its own, and its corner keeps what the viewer has there", async ({ page }) => {
    await open(page, () => {
      window.__list = [
        {
          id: "host.lines",
          activate: ({ session: s }) =>
            s.overlay.add({ corner: "tr", text: (at) => `${at.sop ? "image" : "no image"} ${at.pane}` }),
        },
      ];
    });
    await expect(lines(page, "top-right")).toHaveText("image 0");
    await page.evaluate(() => globalThis.DV.viewportGrid.controllers[0].activateMpr("coronal"));
    await expect(lines(page, "top-left")).toHaveText("no image 0");
    await expect(lines(page, "top-right")).toHaveCount(0);
  });

  test("panels on every side, with their own styles", async ({ page }) => {
    await open(page, () => {
      const panel = (side) => ({
        id: side,
        title: `At the ${side}`,
        side,
        mount: (el) => {
          el.innerHTML = `<p class="btn">${side}</p>`;
          const styles = new CSSStyleSheet();
          styles.replaceSync("p { color: rgb(1, 2, 3); height: 60px; margin: 0; }");
          el.getRootNode().adoptedStyleSheets = [styles];
        },
        unmount: () => window.__calls.push(side),
      });
      window.__list = [
        { id: "host.sides", activate: ({ session: s }) => ["left", "right", "top"].forEach((side) => s.panels.add(panel(side))) },
      ];
    });
    const images = await $(page, "#viewport-grid").boundingBox();
    const at = async (side) => page.getByRole("region", { name: `At the ${side}` }).boundingBox();
    const [left, right, top] = [await at("left"), await at("right"), await at("top")];
    expect(left.x + left.width).toBeLessThanOrEqual(images.x + 1);
    expect(right.x).toBeGreaterThanOrEqual(images.x + images.width - 1);
    expect(top.y + top.height).toBeLessThanOrEqual(images.y + 1);
    expect(top.height).toBeGreaterThan(60);
    await expect(page.getByRole("region", { name: "At the left" }).locator("p")).toHaveCSS("color", "rgb(1, 2, 3)");
    await expect(page.getByRole("region", { name: "At the left" }).locator("p")).toHaveCSS("display", "block");
    await expect($(page, ".dv-panel-grip:visible")).toHaveCount(0); // none is resizable
    await page.evaluate(() => window.__host.session.close());
    expect((await calls(page)).sort()).toEqual(["left", "right", "top"]);
  });
});

test("the example's own page", async ({ page }) => {
  test.skip(!!process.env.DV_UITEST_SITE, "a built site has no examples");
  await page.goto(`${process.env.DV_UITEST_WEB}/examples/extension/`);
  await expect($(page, "#local-start-choose")).toBeVisible();
  // The extension waits for a study.
  await expect($(page, "[data-ext-command], .dv-panel")).toHaveCount(0);
});

test("a handle is its own session's: the next patient's study is none of it", async ({ page }) => {
  await hostPage(page);
  const got = await page.evaluate(async (studyUid) => {
    const kept = [];
    const ran = [];
    const closer = {
      id: "host.closer",
      activate: ({ session }) => {
        kept.push(session);
        window.__host.session.close();
      },
    };
    const other = {
      id: "host.other",
      activate: ({ session }) => {
        ran.push("other");
        kept.push(session);
      },
    };
    await window.__host.open({ studyUid, extensions: [closer, other] });
    await window.__host.session.close();
    await window.__host.open({ extensions: [{ id: "host.kept", activate: ({ session }) => void kept.push(session) }] });
    await window.__host.session.close();
    await window.__host.open({ patient: "B" });
    const { DV } = globalThis;
    const until = async (there) => {
      while (!there()) await new Promise((resolve) => setTimeout(resolve, 50));
    };
    await until(() => DV.viewportGrid?.activeController?.selectedSeries);
    const uid = DV.viewportGrid.activeController.studyEntry.studyInstanceUID;
    const answers = [];
    for (const { view, annotations, keyImages } of kept) {
      const opened = await view.open({ study: uid });
      answers.push([view.state(), await view.capture(), opened, annotations.list(), keyImages.list()]);
    }
    return { ran, answers };
  }, FIRST);
  expect(got).toEqual({ ran: [], answers: [1, 2].map(() => [null, null, false, [], []]) });
});

test("what it had asked for isn't done once it is switched off", async ({ page, consoleErrors }) => {
  consoleErrors.allow(/extension "host\.plain"/);
  await open(page, () => {
    window.__list = [
      {
        id: "host.plain",
        activate: (ctx) => {
          window.__ctx = ctx;
          ctx.session.commands.register({ id: "bad", title: "Bad", shortcut: "N", run: () => Promise.reject(new Error("x")) });
        },
      },
    ];
  });
  const before = await session(page, "study");
  const opened = await page.evaluate(async (first) => {
    const { viewportGrid: grid, studyStore } = globalThis.DV;
    const other = [...grid.seriesPanel.panels.keys()].find((uid) => uid !== first);
    const load = studyStore.getOrLoadStudy.bind(studyStore);
    let go;
    studyStore.getOrLoadStudy = async (...args) => {
      await new Promise((resolve) => (go = resolve));
      return load(...args);
    };
    const asked = window.__ctx.session.view.open({ study: other });
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "n", bubbles: true }));
    while (!window.__ctx.signal.aborted) await new Promise((resolve) => setTimeout(resolve, 10));
    studyStore.getOrLoadStudy = load;
    go();
    return asked;
  }, FIRST);
  expect(opened).toBe(false);
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => globalThis.DV.viewportGrid.activeController.studyEntry.studyInstanceUID)).toBe(before);
});

test.describe("a host's text", () => {
  // The viewer's own texts and marks of all panes, by what they say, with their places.
  const own = (page) =>
    page.evaluate(() => {
      const marks = [".hud-title", ".hud-subtitle", ".hud-prior", ".hud-quality", ".hud-windowlevel", ".hud-zoom"];
      marks.push(".hud-field", ".hud-key", ".btn-reset-view", ".viewport-hud-orientation", ".tile-label");
      return [...globalThis.DV.root.querySelectorAll(".viewport-pane")].flatMap((pane, i) =>
        [...pane.querySelectorAll(marks.join(", "))].flatMap((el) => {
          const { left, top, right, bottom, width, height } = el.getBoundingClientRect();
          return width && height ? [{ what: `${i} ${el.className} ${el.textContent.trim()}`, left, top, right, bottom }] : [];
        }),
      );
    });
  const hosts = (page) =>
    $(page, ".dv-ext-corner").evaluateAll((all) =>
      all.map((el) => {
        const { left, top, right, bottom } = el.getBoundingClientRect();
        return { what: el.textContent, lines: el.children.length, title: el.title, left, top, right, bottom };
      }),
    );
  const meet = (a, b) => a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5;

  for (const [name, layout, size, config, tiles] of [
    ["two panes", "1x2", { width: 1100, height: 800 }, {}],
    ["nine panes", "3x3", { width: 1280, height: 800 }, {}],
    ["a grid of tiles", "1x2", { width: 1100, height: 800 }, {}, "3x3"],
    [
      "the host's own corners",
      "1x2",
      { width: 1100, height: 800 },
      {
        overlay: [
          { corner: "tl", fields: ["patientName", "series", "image"] },
          { corner: "tr", fields: ["studyDate", "quality"] },
          { corner: "br", fields: ["window", "zoom"] },
        ],
      },
    ],
  ]) {
    test(`leaves the viewer's own where they are, however long it is: ${name}`, async ({ page, consoleErrors }) => {
      consoleErrors.allow(/This series is a video, which could not be read/); // one of the nine is
      await page.setViewportSize(size);
      await open(
        page,
        () => {
          const line = "a text of the host that goes on and on ".repeat(3);
          window.__list = [
            {
              id: "host.long",
              activate: ({ session: s }) => {
                for (const corner of ["tl", "tr", "bl", "br"]) {
                  s.overlay.add({ corner, text: () => (window.__said ? `${corner} ${line}` : null) });
                  s.overlay.add({ corner, text: () => (window.__said ? Array(12).fill("more").join("\n") : null) });
                }
                s.badges.add({ target: "pane", text: () => (window.__said ? "Badge ".repeat(60) : null) });
              },
            },
          ];
        },
        { config },
      );
      await page.evaluate(async ([grid, study]) => {
        const { viewportGrid } = globalThis.DV;
        if (viewportGrid.layout !== grid) viewportGrid.setLayout(grid);
        const other = [...viewportGrid.seriesPanel.panels.keys()].find((uid) => uid !== study);
        await viewportGrid.activateSeriesInPane(1, other, 0);
      }, [layout, FIRST]);
      await expect(pane(page, 1).locator(".hud-quality")).toHaveText(/lossless/i);
      await expect(pane(page, 1).locator(".hud-prior")).toContainText("PRIOR");
      if (tiles) {
        await page.evaluate((grid) => globalThis.DV.viewportGrid.controllers[0].setTileGrid(grid), tiles);
        await expect(pane(page).locator(".tile-label")).toHaveCount(9);
      }
      await page.waitForTimeout(300);
      const before = await own(page);
      await page.evaluate(() => (window.__said = true));
      await expect($(page, ".dv-ext-corner").first()).toBeVisible();
      await expect.poll(async () => (await hosts(page)).length).toBeGreaterThanOrEqual(6);
      const boxes = await hosts(page);
      expect(await own(page)).toEqual(before);
      for (const box of boxes) {
        expect(box.lines).toBeLessThanOrEqual(4);
        expect(box.what).toContain("…");
        expect(box.title.length).toBeGreaterThan(box.what.length);
        for (const mark of before) expect(meet(box, mark), `${box.what} / ${mark.what}`).toBe(false);
        for (const other of boxes) expect(other !== box && meet(box, other), `${box.what} / ${other.what}`).toBe(false);
      }
      if (layout === "1x2" && !tiles) expect(Math.max(...boxes.map((box) => box.lines))).toBe(4);
    });
  }

  // A mark of the viewer's that comes late has its place in the same frame, and gives it back when it goes.
  for (const [name, corner, show, hide] of [
    [
      "a caption",
      "bl",
      (area) => Object.assign(area.querySelector(".viewer-kos-caption"), { innerHTML: "Seen here<br>and here" }).style.display = "block",
      (area) => (area.querySelector(".viewer-kos-caption").style.display = "none"),
    ],
    [
      "a video note",
      "br",
      (area) => Object.assign(area.querySelector(".viewer-video-note"), { textContent: "Frames are missing. ".repeat(6), hidden: false }),
      (area) => (area.querySelector(".viewer-video-note").hidden = true),
    ],
    [
      "a colour bar",
      "tr",
      (area) => {
        const bar = area.appendChild(Object.assign(document.createElement("button"), { className: "fusion-colorbar" }));
        bar.innerHTML = '<span>10</span><span class="fusion-colorbar-ramp"></span><span>0</span><span>SUVbw</span>';
      },
      (area) => area.querySelector(".fusion-colorbar").remove(),
    ],
    [
      "the number of a tile",
      "tr",
      (area) => {
        const layer = area.querySelector(".tile-labels");
        layer.classList.remove("hidden");
        const label = layer.appendChild(Object.assign(document.createElement("div"), { className: "tile-label", textContent: "7" }));
        Object.assign(label.style, { left: "100%", top: "120px" });
      },
      (area) => area.querySelector(".tile-label").remove(),
    ],
  ]) {
    // The colour bar is lower than a corner's usual lines.
    const fields = ["studyDate", "patientName", "patientId", ...(corner === "tr" ? ["series", "image"] : [])];
    test(`makes room at once for what comes late: ${name}`, async ({ page }) => {
      await page.setViewportSize({ width: 1000, height: 460 });
      await open(page, () => {
        const text = () => "host\nhost\nhost\nhost";
        window.__list = [
          { id: "host.a", activate: ({ session: s }) => ["tl", "tr", "bl", "br"].forEach((c) => s.overlay.add({ corner: c, text })) },
        ];
      }, { config: { overlay: [{ corner: "tr", fields }] } });
      const side = { tl: "top-left", tr: "top-right", bl: "bottom-left", br: "bottom-right" }[corner];
      const box = area(page).locator(`.viewport-hud-${side} .dv-ext-corner`);
      await expect(box).toBeVisible();
      const seen = (source) =>
        area(page).evaluate(
          async (el, [run, where]) => {
            if (run) new Function("area", `(${run})(area)`)(el);
            // Two frames: what was placed in the one that shows the mark. The next pass may be a second away.
            for (let i = 0; i < 2; i++) await new Promise((resolve) => requestAnimationFrame(resolve));
            const marks = [...el.querySelectorAll(".viewer-kos-caption, .viewer-video-note, .fusion-colorbar, .tile-label")];
            const rect = (one) => one.getBoundingClientRect();
            const own = el.querySelector(`.viewport-hud-${where} .dv-ext-corner`);
            const met = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
            return {
              marks: marks.filter((m) => rect(m).height).length,
              covered: !!own && marks.some((m) => rect(m).height && met(rect(m), rect(own))),
              lines: own ? own.querySelectorAll(".dv-ext-line").length : 0,
            };
          },
          [source && String(source), side],
        );
      const before = await seen(null);
      expect(before).toMatchObject({ marks: 0, covered: false });
      const during = await seen(show);
      expect(during).toMatchObject({ marks: 1, covered: false });
      expect(during.lines).toBeLessThan(before.lines);
      expect(await seen(hide)).toEqual(before);
    });
  }

  test("can't be taken for the viewer's, whatever the theme is", async ({ page }) => {
    const theme = { text: "#e6dcff", bar: "#2c1e4c", background: "#2c1e4c", card: "#2c1e4c" };
    await open(
      page,
      () => {
        window.__list = [
          { id: "host.a", activate: ({ session: s }) => s.overlay.add({ corner: "tl", text: () => "OTHER PATIENT" }) },
        ];
      },
      { config: { theme, overlay: [{ corner: "tl", fields: ["patientName"] }] } },
    );
    const look = (selector) =>
      pane(page).locator(selector).first().evaluate((el) => {
        const { borderLeftWidth, fontStyle } = getComputedStyle(el);
        return { borderLeftWidth, fontStyle };
      });
    expect(await look(".dv-ext-corner")).toEqual({ borderLeftWidth: "3px", fontStyle: "italic" });
    expect(await look(".hud-field")).toEqual({ borderLeftWidth: "0px", fontStyle: "normal" });
  });

  test("a text is cut at a whole character, with a sign", async ({ page }) => {
    await open(page, () => {
      window.__list = [
        {
          id: "host.a",
          activate: ({ session: s }) => s.badges.add({ target: "study", text: () => "\u{1F469}\u200D\u{1F52C}".repeat(250) }),
        },
      ];
    });
    const badge = $(page, ".study-panel-meta-row .dv-ext-badge").first();
    await expect(badge).toHaveText(`${"\u{1F469}\u200D\u{1F52C}".repeat(199)}…`);
  });
});

test.describe("a host's buttons", () => {
  const LONG_TITLE = "Send the images that were marked in this study to the report of the reader";
  const NAMES = { short: "SYNTHETIC^ALPHA", long: `SYNTHETIC^${"LONGNAMED ".repeat(5)}PERSON` };
  const buttons = (titles) => {
    window.__list = [
      {
        id: "host.tools",
        activate: ({ session: s }) =>
          titles.forEach((title, i) => {
            s.commands.register({ id: `c${i}`, title, run: () => window.__calls.push(i) });
            s.toolbar.add({ command: `c${i}`, group: `g${i}` });
          }),
      },
    ];
  };
  const openWith = (page, titles) => open(page, `(${buttons})(${JSON.stringify(titles)})`);
  const patient = (page, name) =>
    page.evaluate(
      ([study, PatientName]) => {
        Object.assign(globalThis.DV.studyStore.getEntry(study).metadata, { PatientName, PatientID: "SYN-A" });
        window.__host.session.configure({ patientBar: null });
      },
      [FIRST, name],
    );
  const look = (page) =>
    $(page, "#patient-info-bar").evaluate(async (bar) => {
      for (let i = 0; i < 3; i++) await new Promise((resolve) => requestAnimationFrame(resolve));
      const value = bar.querySelector('[data-meta="name"] .meta-value');
      const pen = document.createElement("canvas").getContext("2d");
      pen.font = getComputedStyle(value).font;
      const id = bar.querySelector('[data-meta="id"] .meta-value');
      const row = bar.getBoundingClientRect();
      const out = [...bar.querySelectorAll(".btn, .meta-item")].filter((el) => {
        const { width, left, right } = el.getBoundingClientRect();
        return width && (left < row.left || right > row.right + 0.5);
      });
      return {
        width: value.clientWidth,
        needs: Math.min(value.scrollWidth, pen.measureText(`${value.textContent.slice(0, 20)}…`).width),
        idWhole: id.scrollWidth <= id.clientWidth,
        out: out.length,
        hostInMenu: bar.querySelector("#extension-tools").hasAttribute("data-tb-over"),
      };
    });

  for (const [what, titles] of [
    ["a text", ["Send to the report"]],
    ["a long text", [LONG_TITLE]],
    ["two short ones", ["Send", "Mark"]],
    ["many", ["Send to the report", LONG_TITLE, "Mark", "Show to a colleague", "Open the last report"]],
  ]) {
    test(`leave the patient's name and ID readable, and are there at every width: ${what}`, async ({ page }) => {
      await openWith(page, titles);
      await expect($(page, "#extension-tools .btn")).toHaveCount(titles.length);
      for (const [length, name] of Object.entries(NAMES)) {
        await patient(page, name);
        for (const width of [700, 1024, 1280, 1440, 1920]) {
          await page.setViewportSize({ width, height: 900 });
          const at = `${length} name, ${width} px`;
          const bar = await look(page);
          expect(bar.width, at).toBeGreaterThanOrEqual(Math.floor(bar.needs));
          expect({ at, out: bar.out, idWhole: bar.idWhole }).toEqual({ at, out: 0, idWhole: true });
          if (length === "long") continue;
          // Each can be read and pressed, in the row or in "More tools".
          await page.evaluate(() => (window.__calls.length = 0));
          for (let i = 0; i < titles.length; i++) {
            if (bar.hostInMenu) await $(page, "#btn-toolbar-more").click();
            const button = tool(page, `host.tools/c${i}`);
            await expect(button, at).toBeVisible();
            const [box, whole] = [await button.boundingBox(), await $(page, "").first().boundingBox()];
            expect(box.width, at).toBeGreaterThan(bar.hostInMenu ? 200 : 30);
            expect(box.x, at).toBeGreaterThanOrEqual(whole.x);
            expect(box.x + box.width, at).toBeLessThanOrEqual(whole.x + whole.width);
            await button.click({ timeout: 2000 });
            await expect.poll(() => calls(page)).toHaveLength(i + 1);
          }
        }
      }
    });
  }
});

test.describe("a panel", () => {
  test("holds what is in it, however it is placed", async ({ page }) => {
    await open(page, () => {
      const mount = (el) => {
        for (const css of ["position: fixed; inset: 0", "position: absolute; top: 0; right: 0; width: 900px; height: 500px"]) {
          const cover = el.appendChild(document.createElement("div"));
          cover.style.cssText = `${css}; z-index: 99999; background: red; opacity: 0.5`;
        }
      };
      window.__list = [
        {
          id: "host.cover",
          activate: ({ session: s }) => s.panels.add({ id: "p", title: "P", side: "right", mount, unmount() {} }),
        },
      ];
    });
    const box = await area(page).boundingBox();
    const hit = await page.evaluate(
      ([x, y]) => document.elementFromPoint(x, y).closest(".viewport-area, .dv-panel")?.className,
      [box.x + box.width / 2, box.y + box.height / 2],
    );
    expect(hit).toContain("viewport-area");
    await $(page, "#btn-tool-pan").click({ timeout: 2000 });
    expect(await area(page).getAttribute("data-tool-cursor")).toBe("pan");
  });

  test("a control in it keeps its keys, whatever shortcuts there are", async ({ page }) => {
    await open(page, () => {
      window.__list = [
        {
          id: "host.keys",
          activate: ({ session: s }) => {
            s.commands.register({ id: "space", title: "Space", shortcut: "Space", run: () => window.__calls.push("command") });
            const mount = (el) => {
              const button = el.appendChild(document.createElement("button"));
              button.textContent = "Press";
              button.addEventListener("click", () => window.__calls.push("button"));
            };
            s.panels.add({ id: "p", title: "P", side: "right", mount, unmount() {} });
          },
        },
      ];
    });
    await page.keyboard.press("Space");
    await expect.poll(() => calls(page)).toEqual(["command"]);
    await page.getByRole("button", { name: "Press" }).focus();
    await page.keyboard.press("Space");
    await expect.poll(() => calls(page)).toEqual(["command", "button"]);
  });
});

test.describe("the question before closing", () => {
  const objects = () => {
    window.__list = [{ id: "host.ask", activate: ({ session: s }) => s.before("close", () => "Not yet.") }];
  };
  const ask = (page) =>
    page.evaluate(() => {
      window.__answer = null;
      window.__host.session.close().then((closed) => (window.__answer = closed));
    });
  const answer = (page) => page.evaluate(() => window.__answer);
  const onTop = (page) =>
    dialog(page).getByRole("button", { name: "Stay" }).evaluate((el) => {
      const { left, top, width, height } = el.getBoundingClientRect();
      return document.elementFromPoint(left + width / 2, top + height / 2) === el;
    });

  for (const [name, show] of [
    ["the viewer's metadata", () => globalThis.DV.$("#instance-metadata-modal").modal("show")],
    ["the viewer's protocols", () => globalThis.DVHangingDialogs.openManage({ store: globalThis.DVHangingProtocols.createStore() })],
    [
      "the host's own",
      () => {
        const own = document.body.appendChild(document.createElement("dialog"));
        own.append(Object.assign(document.createElement("button"), { textContent: "Sign out" }));
        own.showModal();
      },
    ],
  ]) {
    test(`is above another dialog, and a key meant for that one answers nothing: ${name}`, async ({ page }) => {
      await open(page, objects);
      await page.evaluate(show);
      await expect(page.locator("body > dialog[open], #viewer .modal.in")).toBeVisible();
      await page.waitForTimeout(400);
      await ask(page);
      await expect(dialog(page)).toBeVisible();
      await expect(dialog(page)).toBeFocused();
      expect(await onTop(page)).toBe(true);
      const colour = (selector) => dialog(page).locator(selector).evaluate((el) => getComputedStyle(el).color);
      expect(await colour("li")).toBe(await colour(".modal-title"));
      await page.keyboard.press("Enter");
      await page.keyboard.press("Space");
      await page.waitForTimeout(200);
      expect(await answer(page)).toBe(null);
      await expect(dialog(page)).toBeFocused();
      // The other dialog has no say in where the focus goes.
      await page.keyboard.press("Tab");
      await expect(dialog(page).getByRole("button", { name: "Close anyway" })).toBeFocused();
      await page.keyboard.press("Enter");
      await expect.poll(() => answer(page)).toBe(true);
    });
  }

  test("is over the viewer, also one that the page draws smaller", async ({ page }) => {
    await open(page, objects);
    for (const style of ["", "zoom: 0.5", "transform: scale(0.5); transform-origin: 100px 50px"]) {
      await page.evaluate((css) => (document.querySelector("#viewer").style.cssText = css), style);
      await ask(page);
      await expect(dialog(page)).toBeVisible();
      const [asked, seen] = [await dialog(page).boundingBox(), await $(page, "").first().boundingBox()];
      for (const side of ["x", "y", "width", "height"]) expect(Math.abs(asked[side] - seen[side]), `${style} ${side}`).toBeLessThan(2);
      await dialog(page).getByRole("button", { name: "Stay" }).click();
      await expect.poll(() => answer(page)).toBe(false);
    }
  });
});

test.describe("an extension that fails", () => {
  test.beforeEach(({ consoleErrors }) => consoleErrors.allow(/^\[viewer\] extension "host\.bad/));

  // host.good has one of everything; host.bad fails as `how` says. The good one and the images stay.
  const pair = () => {
    const add = (s, name, extra = {}) => {
      s.commands.register({ id: "go", title: `Go ${name}`, run: () => window.__calls.push(name), ...extra.command });
      s.toolbar.add({ command: "go", group: name });
      s.paneMenu.add({ command: "go" });
      s.overlay.add({ corner: "bl", text: () => `line of ${name}` });
      s.badges.add({ target: "series", text: () => `S ${name}` });
      s.panels.add({
        id: "p",
        title: `Panel ${name}`,
        side: "left",
        mount: (el) => (el.textContent = name),
        unmount: () => window.__calls.push(`unmount ${name}`),
        ...extra.panel,
      });
    };
    window.__pair = (id, bad) => [
      { id: "host.good", activate: ({ session: s }) => add(s, "good") },
      {
        id,
        activate: (ctx) => {
          ctx.signal.addEventListener("abort", () => window.__calls.push("abort"));
          bad(ctx, (extra) => add(ctx.session, "bad", extra));
        },
      },
    ];
  };
  async function openPair(page, bad) {
    await hostPage(page);
    await page.evaluate(pair);
    await page.evaluate(bad);
    await page.evaluate(() => (window.__calls = []));
    await mount(page);
  }
  async function badIsGone(page, what) {
    await expect(status(page)).toHaveText("Switched off: host.bad");
    expect(await status(page).getAttribute("title")).toContain(what);
    await expect(tool(page, "host.bad/go")).toHaveCount(0);
    await expect(page.getByRole("region", { name: "Panel bad" })).toHaveCount(0);
    await expect(lines(page, "bottom-left")).toHaveText("line of good");
    await expect($(page, ".thumb-item .dv-ext-badges").first()).toHaveText("S good");
    await expect(page.getByRole("region", { name: "Panel good" })).toBeVisible();
    await tool(page, "host.good/go").click();
    expect(await calls(page)).toContain("good");
    expect(await calls(page)).toContain("abort");
    // The images go on.
    await imageShown(page);
    const before = await subtitle(page).textContent();
    await area(page).hover();
    await page.mouse.wheel(0, 100);
    await expect(subtitle(page)).not.toHaveText(before);
    await imageShown(page);
  }

  test("in activate, after it has added things", async ({ page }) => {
    const told = errors(page);
    await openPair(page, () => {
      window.__list = window.__pair("host.bad", (ctx, add) => {
        add();
        throw new Error("no start");
      });
    });
    await badIsGone(page, "activate: no start");
    expect(told.join("\n")).toContain('extension "host.bad" is switched off: activate');
  });

  test("in a promise of activate", async ({ page }) => {
    await openPair(page, () => {
      window.__list = window.__pair("host.bad", (ctx, add) => {
        add();
        return undefined;
      });
      const bad = window.__list[1];
      const { activate } = bad;
      bad.activate = async (ctx) => {
        activate(ctx);
        await new Promise((resolve) => setTimeout(resolve, 300));
        throw new Error("too late");
      };
    });
    await badIsGone(page, "activate: too late");
    expect(await calls(page)).toContain("unmount bad");
  });

  test("by something that can't be made text: the study opens, the others are there", async ({ page }) => {
    await openPair(page, () => {
      window.__list = window
        .__pair("host.bad", (ctx, add) => {
          add();
          throw Object.create(null);
        })
        .reverse();
    });
    await badIsGone(page, "activate: ");
  });

  test("by being slow: the images are as fast as before", async ({ page }) => {
    await openPair(page, () => {
      window.__list = window.__pair("host.bad", (ctx, add) => {
        add();
        const text = () => {
          const until = performance.now() + 150;
          while (performance.now() < until);
          return "slow";
        };
        ctx.session.overlay.add({ corner: "tr", text });
      });
    });
    await badIsGone(page, "too slow");
  });

  test("by being slow for one of two panes, while the other is scrolled", async ({ page }) => {
    await openPair(page, () => {
      window.__list = window.__pair("host.bad", (ctx, add) => {
        add();
        const text = (at) => {
          const until = performance.now() + (at.pane === 1 ? 200 : 0);
          while (performance.now() < until);
          return "slow";
        };
        ctx.session.overlay.add({ corner: "tr", text });
      });
    });
    await expect(lines(page, "top-right").first()).toHaveText("slow");
    await page.evaluate(async (study) => {
      globalThis.DV.viewportGrid.setLayout("1x2");
      await globalThis.DV.viewportGrid.activateSeriesInPane(1, study, 0);
    }, FIRST);
    await area(page).hover();
    for (let i = 0; i < 60 && !(await status(page).isVisible()); i++) {
      await page.mouse.wheel(0, i % 10 < 5 ? 100 : -100);
      await page.waitForTimeout(100);
    }
    await badIsGone(page, "too slow");
  });

  test("by many texts that are slow only together", async ({ page }) => {
    await openPair(page, () => {
      window.__list = window.__pair("host.bad", (ctx, add) => {
        add();
        const text = () => {
          const until = performance.now() + 30;
          while (performance.now() < until);
          return "slow";
        };
        for (const corner of ["tl", "tr", "br", "br"]) ctx.session.overlay.add({ corner, text });
      });
    });
    await badIsGone(page, "too slow");
  });

  test("many of them: their names leave the status bar its room", async ({ page }) => {
    await page.setViewportSize({ width: 900, height: 700 });
    await open(page, () => {
      const bad = (i) => ({
        id: `host.bad-with-a-long-name-${i}`,
        activate() {
          throw new Error("x");
        },
      });
      window.__list = [1, 2, 3, 4, 5].map(bad);
    });
    await expect(status(page)).toHaveText("Switched off: host.bad-with-a-long-name-1 and 4 more");
    for (const i of [1, 5]) expect(await status(page).getAttribute("title")).toContain(`long-name-${i}`);
    const [label, bar] = [await status(page).boundingBox(), await $(page, ".viewer-statusbar").boundingBox()];
    expect(label.x + label.width).toBeLessThan(bar.x + bar.width * 0.8);
  });

  test("in a command", async ({ page }) => {
    await openPair(page, () => {
      const run = () => {
        throw new Error("no go");
      };
      window.__list = window.__pair("host.bad", (ctx, add) => add({ command: { run } }));
    });
    await expect(page.getByRole("region", { name: "Panel bad" })).toBeVisible();
    await expect(lines(page, "bottom-left")).toHaveText(["line of good", "line of bad"]);
    await tool(page, "host.bad/go").click();
    await badIsGone(page, 'command "go": no go');
  });

  test("in the text of an overlay, for one image", async ({ page }) => {
    await openPair(page, () => {
      window.__list = window.__pair("host.bad", (ctx, add) => {
        add();
        const first = [];
        ctx.session.overlay.add({
          corner: "tr",
          text: (at) => {
            if (at.pane !== 0 || !at.series.endsWith(".6")) return null;
            if (!first.length) first.push(at.sop);
            if (at.sop !== first[0]) throw new Error("no line");
            return "fine";
          },
        });
      });
    });
    await expect(lines(page, "top-right")).toHaveText("fine");
    await area(page).hover();
    await page.mouse.wheel(0, 100);
    await badIsGone(page, "no line");
    await expect(lines(page, "top-right")).toHaveCount(0);
  });

  test("in a panel", async ({ page }) => {
    await openPair(page, () => {
      const mount = (el) => {
        el.textContent = "half";
        throw new Error("no panel");
      };
      window.__list = window.__pair("host.bad", (ctx, add) => add({ panel: { mount } }));
    });
    await badIsGone(page, 'panel "p": no panel');
    expect(await calls(page)).not.toContain("unmount bad"); // it was never there
  });

  test("by no answer before the viewer closes: it closes", async ({ page }) => {
    await openPair(page, () => {
      window.__list = window.__pair("host.bad", (ctx) => {
        ctx.session.before("close", () => new Promise(() => {}));
      });
    });
    const started = Date.now();
    expect(await page.evaluate(() => window.__host.session.close())).toBe(true);
    expect(Date.now() - started).toBeLessThan(10000);
    await expect(page.locator("#viewer > *")).toHaveCount(0);
  });

  test("in unmount: the viewer closes, and starts again", async ({ page }) => {
    const told = errors(page);
    await openPair(page, () => {
      const unmount = () => {
        throw new Error("no end");
      };
      window.__list = window.__pair("host.bad", (ctx, add) => add({ panel: { unmount } }));
    });
    await expect(page.getByRole("region", { name: "Panel bad" })).toBeVisible();
    expect(await page.evaluate(() => window.__host.session.close())).toBe(true);
    expect(told.join("\n")).toContain("no end");
    await mount(page);
    await expect(page.getByRole("region", { name: "Panel bad" })).toBeVisible();
    await expect(status(page)).toBeHidden();
  });

  test("that is no extension: named, and the others are there", async ({ page }) => {
    const told = errors(page);
    await openPair(page, () => {
      window.__list = [null, { id: "x" }, ...window.__pair("host.good", () => {})];
    });
    await expect(page.getByRole("region", { name: "Panel good" })).toBeVisible();
    for (const i of [0, 1, 3]) expect(told.join("\n")).toContain(`extensions[${i}] is left out`);
    await expect(status(page)).toBeHidden();
  });
});

test("everything of an extension goes with the viewer, and what it kept does nothing", async ({ page }) => {
  await open(page, () => {
    const texts = { series: "a", study: "b", pane: "c" };
    window.__list = [
      {
        id: "host.all",
        activate: (ctx) => {
          window.__ctx = ctx;
          const { session: s } = ctx;
          s.commands.register({ id: "go", title: "Go", shortcut: "N", run: () => window.__calls.push("go") });
          s.toolbar.add({ command: "go", group: "g" });
          s.paneMenu.add({ command: "go" });
          s.panels.add({ id: "p", title: "P", side: "top", mount: () => {}, unmount: () => window.__calls.push("unmount") });
          for (const [target, text] of Object.entries(texts)) {
            s.badges.add({ target, text: () => window.__calls.push(target) && text });
          }
          s.overlay.add({ corner: "br", text: () => "x" });
          s.before("close", async () => true);
        },
      },
    ];
  });
  await expect(lines(page, "bottom-right")).toHaveText("x");
  expect(await page.evaluate(() => window.__host.session.close())).toBe(true);
  const after = await page.evaluate(async () => {
    const at = window.__calls.length;
    const { session: s, signal } = window.__ctx;
    s.commands.register({ id: "more", title: "More", shortcut: "M", run: () => {} });
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "n", bubbles: true }));
    const opened = await s.view.open({ study: "1" });
    const picture = await s.view.capture();
    await new Promise((resolve) => setTimeout(resolve, 1500));
    return {
      aborted: signal.aborted,
      calls: window.__calls.slice(at),
      last: window.__calls[at - 1],
      state: s.view.state(),
      lists: [s.annotations.list(), s.keyImages.list()],
      opened,
      picture,
    };
  });
  expect(after).toEqual({
    aborted: true,
    calls: [],
    last: "unmount",
    state: null,
    lists: [[], []],
    opened: false,
    picture: null,
  });
  // The next one, without extensions, has nothing of it.
  await page.evaluate(() => (window.__list = undefined));
  await mount(page);
  await expect($(page, "[data-ext-command], .dv-panel, .dv-ext-corner, .dv-ext-badges")).toHaveCount(0);
  expect(await page.evaluate(() => window.__host.session.close())).toBe(true);
});

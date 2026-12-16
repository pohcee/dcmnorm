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
const lines = (page, corner) => pane(page).locator(`.viewport-hud-${corner} .dv-ext-lines`);
const dialog = (page) => $(page, "#extension-ask-modal");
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
    await expect(dialog(page).getByRole("button", { name: "Stay" })).toBeFocused();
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

test.describe("an extension that fails", () => {
  test.beforeEach(({ consoleErrors }) => consoleErrors.allow(/^\[viewer\] extension "host\.bad"/));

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

  test("in a command", async ({ page }) => {
    await openPair(page, () => {
      const run = () => {
        throw new Error("no go");
      };
      window.__list = window.__pair("host.bad", (ctx, add) => add({ command: { run } }));
    });
    await expect(page.getByRole("region", { name: "Panel bad" })).toBeVisible();
    await expect(lines(page, "bottom-left").locator("span")).toHaveText(["line of good", "line of bad"]);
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
  await expect($(page, "[data-ext-command], .dv-panel, .dv-ext-lines, .dv-ext-badges")).toHaveCount(0);
  expect(await page.evaluate(() => window.__host.session.close())).toBe(true);
});

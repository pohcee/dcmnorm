const { test, expect } = require("./fixtures");
const { hostPage, expectImage } = require("./host-page");

// What a host sets of the viewer (docs/viewer.md "Configuration"): every key of the config through mount(), by what the
// person sees; the keys again through session.configure(); and the host's stores, which may fail or never answer.

const FIRST = "1.2.826.0.1.3680043.10.1512.1";
const $ = (page, selector) => page.locator(`#viewer ${selector}`);
const pane = (page, n = 0) => $(page, ".viewport-pane").nth(n);
const area = (page, n = 0) => pane(page, n).locator(".viewport-area");
const mode = (page) => area(page).getAttribute("data-tool-cursor");
const subtitle = (page) => pane(page).locator(".hud-subtitle");
const configure = (page, config) => page.evaluate((c) => window.__host.session.configure(c), config);

// The viewer's lines on the console.
function warnings(page) {
  const lines = [];
  page.on("console", (message) => {
    if (message.type() === "warning" && message.text().includes("[viewer]")) lines.push(message.text());
  });
  return lines;
}

// Patient A's first study with its 12-slice CT (series 6) in the active pane.
async function open(page, options = {}) {
  await hostPage(page);
  await page.evaluate((given) => window.__host.open(given), { studyUid: FIRST, ...options });
  await expectPaneImage(page);
  await openStack(page);
}
// An image in the active pane, whichever tab the sidebar has open.
const expectPaneImage = (page) =>
  expect(pane(page).locator(".hud-quality")).toHaveText(/lossless/i, { timeout: 30000 });
async function openStack(page) {
  const index = await page.evaluate((study) => {
    const { seriesList } = globalThis.DV.studyStore.getEntry(study);
    return seriesList.findIndex((s) => s.seriesInstanceUID.endsWith(".6"));
  }, FIRST);
  await page.evaluate(
    ([study, i]) => globalThis.DV.viewportGrid.activateSeriesInPane(0, study, i),
    [FIRST, index],
  );
  await expect(subtitle(page)).toContainText("/12");
  await expect(pane(page).locator(".hud-quality")).toHaveText(/lossless/i);
}

async function paneMenu(page) {
  await page.keyboard.press("Escape");
  await area(page).click({ button: "right", position: { x: 200, y: 200 } });
  const menu = page.locator(".vp-ctx-menu").first();
  await expect(menu).toBeVisible();
  return menu;
}

async function drag(page, button, dx, dy) {
  const box = await area(page).boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down({ button });
  await page.mouse.move(box.x + box.width / 2 + dx, box.y + box.height / 2 + dy, { steps: 4 });
  await page.mouse.up({ button });
}
const view = (page) =>
  page.evaluate(() => {
    const c = globalThis.DV.viewportGrid.controllers[0];
    return { panX: c.viewerImageState.panX, zoom: c.viewerImageState.zoom, width: c.currentWindowWidth };
  });

test.describe("config", () => {
  test("tools.hide takes a tool from the toolbar, the pane's menu and the keyboard", async ({ page }) => {
    await open(page, { config: { tools: { hide: ["zoom", "measure-angle", "metadata", "histogram"] } } });
    await expect($(page, "#btn-tool-pan")).toBeVisible();
    await expect($(page, "#btn-tool-zoom")).toBeHidden();
    await expect($(page, "#btn-info-select")).toBeHidden();
    await page.keyboard.press("z");
    expect(await mode(page)).toBe("scroll");
    await page.keyboard.press("g");
    expect(await mode(page)).toBe("scroll");
    await page.keyboard.press("m");
    expect(await mode(page)).toBe("measure-length");
    const menu = await paneMenu(page);
    await expect(menu.getByText("Pan", { exact: true })).toBeVisible();
    await expect(menu.getByText("Zoom", { exact: true })).toHaveCount(0);
    await expect(menu.getByText("Metadata")).toHaveCount(0);
    await page.keyboard.press("Escape");

    // The tool in use goes: the pane has its own one again. And back.
    await page.keyboard.press("p");
    expect(await mode(page)).toBe("pan");
    await configure(page, { tools: { hide: ["pan"] } });
    expect(await mode(page)).toBe("scroll");
    await expect($(page, "#btn-tool-pan")).toBeHidden();
    await expect($(page, "#btn-tool-zoom")).toBeVisible();
  });

  test("tools.mouse gives each button and the wheel a tool", async ({ page }) => {
    await open(page, { config: { tools: { mouse: { left: "window", middle: "pan", right: "zoom", wheel: "zoom" } } } });
    expect(await mode(page)).toBe("window");
    const first = await view(page);
    await drag(page, "left", 60, 0);
    const windowed = await view(page);
    expect(windowed.width).toBeGreaterThan(first.width);
    await drag(page, "middle", 50, 0);
    const panned = await view(page);
    expect(panned.panX).toBe(first.panX + 50);
    expect(panned.width).toBe(windowed.width);
    await drag(page, "right", 0, 100);
    const zoomed = await view(page);
    expect(zoomed.zoom).toBeGreaterThan(panned.zoom);
    await expect(page.locator(".vp-ctx-menu")).toHaveCount(0);
    const image = await subtitle(page).textContent();
    await page.mouse.wheel(0, -300);
    await expect.poll(async () => (await view(page)).zoom).toBeGreaterThan(zoomed.zoom);
    await expect(subtitle(page)).toHaveText(image);
    // A click of the right button still opens the menu.
    await paneMenu(page);
    await page.keyboard.press("Escape");
    // The reader's choice, then back.
    await page.keyboard.press("p");
    expect(await mode(page)).toBe("pan");
    await configure(page, { tools: { mouse: { wheel: "scroll" } } });
    expect(await mode(page)).toBe("pan");
    await area(page).hover();
    await page.mouse.wheel(0, 100);
    await expect(subtitle(page)).not.toHaveText(image);
  });

  test("shortcuts gives a command another key, or none, and the viewer shows it", async ({ page }) => {
    const lines = warnings(page);
    await open(page, {
      config: {
        shortcuts: { "tool-pan": "Shift+Y", "tool-window": null, "next-image": "Ctrl+J", "window-auto": "L" },
      },
    });
    await page.keyboard.press("Shift+Y");
    expect(await mode(page)).toBe("pan");
    await page.keyboard.press("s");
    await page.keyboard.press("p");
    expect(await mode(page)).toBe("scroll");
    await page.keyboard.press("w");
    expect(await mode(page)).toBe("scroll");
    const image = await subtitle(page).textContent();
    await page.keyboard.press("ArrowDown");
    await expect(subtitle(page)).toHaveText(image);
    await page.keyboard.press("Control+J");
    await expect(subtitle(page)).not.toHaveText(image);
    await expect($(page, "#btn-tool-pan")).toHaveAttribute("title", /\(Shift\+Y\)/);
    await expect($(page, "#btn-tool-window")).toHaveAttribute("title", /^Window\/Level —/);
    const menu = await paneMenu(page);
    await expect(menu.locator(".vp-ctx-item", { hasText: /^\s*Pan/ })).toContainText("Shift+Y");
    // A key two commands would have stays with the one it was.
    expect(lines.join("\n")).toContain('shortcuts["window-auto"]: L is the key of "link-group"');
    await page.keyboard.press("Escape");
    await configure(page, { shortcuts: { "tool-window": "Y" } });
    await page.keyboard.press("y");
    expect(await mode(page)).toBe("window");
  });

  test("windowPresets replaces a modality's windows", async ({ page }) => {
    await open(page, { config: { windowPresets: { CT: [{ name: "Host window", center: 33, width: 321 }] } } });
    const presets = () =>
      page.evaluate(() => globalThis.DV.viewportGrid.controllers[0].windowLevelPresets.map((p) => p.label));
    const labels = await presets();
    expect(labels).not.toContain("Lung");
    await pane(page).locator(".hud-windowlevel").click();
    await page.locator(".vp-ctx-menu").getByText("Host window").click();
    await expect(pane(page).locator(".hud-windowlevel")).toHaveText("WL 33 / WW 321");
    await expect($(page, "#windowlevel-preset-menu")).toContainText(`Host window (${labels.indexOf("Host window") + 1})`);
    await configure(page, { windowPresets: { CT: [{ name: "Other window", center: 1, width: 2 }] } });
    await expect($(page, "#windowlevel-preset-menu")).toContainText("Other window");
    await expect($(page, "#windowlevel-preset-menu")).not.toContainText("Host window");
  });

  test("panels: which there are, and the one that is open", async ({ page }) => {
    await open(page, { config: { panels: { hide: ["report", "documents"], open: ["findings"] } } });
    await expect($(page, "#sidebar-pane-findings")).toBeVisible();
    await expect($(page, "#sidebar-tab-report")).toBeHidden();
    await expect($(page, "#btn-documents")).toBeHidden();
    // The host's choice isn't the reader's: it isn't remembered.
    expect(await page.evaluate(() => localStorage.getItem("dv-viewer-sidebar-tab"))).toBe(null);
    await configure(page, { panels: { hide: ["findings"] } });
    await expect($(page, "#sidebar-pane-series")).toBeVisible();
    await expect($(page, "#sidebar-tab-findings")).toBeHidden();
    await expect($(page, "#sidebar-tab-report")).toBeVisible();
    await expect($(page, "#btn-documents")).toBeVisible();
    const images = async () => (await $(page, "#viewport-grid").boundingBox()).width;
    const before = await images();
    await configure(page, { panels: { hide: ["series", "findings", "report"] } });
    await expect($(page, ".viewer-card-series")).toBeHidden();
    expect(await images()).toBeGreaterThan(before + 100);
  });

  test("patientBar: which fields, in which order, the name always", async ({ page }) => {
    const lines = warnings(page);
    await open(page, { config: { patientBar: ["birthDate", "id"] } });
    const fields = () =>
      $(page, "#patient-info-meta .meta-item").evaluateAll((all) => all.map((el) => el.getAttribute("data-meta")));
    expect(await fields()).toEqual(["name", "dob", "id"]);
    expect(lines.join("\n")).toContain('patientBar: "name" can\'t be left out');
    await configure(page, { patientBar: ["id", "name"] });
    expect(await fields()).toEqual(["id", "name"]);
    await expect($(page, "#patient-info-meta")).toContainText("SYN-A");
  });

  test("overlay: what each corner of a pane says", async ({ page }) => {
    await open(page, {
      config: {
        overlay: [
          { corner: "br", fields: ["patientName", "studyDate"] },
          { corner: "tl", fields: ["window", "series"] },
        ],
      },
    });
    const corner = (name) => pane(page).locator(`.viewport-hud-${name}`);
    await expect(corner("bottom-right").locator(".hud-field")).toHaveText([/ALPHA/, "2026-11-01"]);
    const [first, second] = await corner("top-left").evaluate((el) => [el.children[0].className, el.children[1].className]);
    expect(first).toContain("hud-windowlevel");
    expect(second).toContain("hud-title");
    for (const gone of [".hud-subtitle", ".hud-zoom", ".hud-quality"]) {
      await expect(pane(page).locator(gone)).toBeHidden();
    }
    // A moved value still opens its menu.
    await corner("top-left").locator(".hud-windowlevel").click();
    await expect(page.locator(".vp-ctx-menu")).toContainText("Invert");
    await page.keyboard.press("Escape");
    // A pane made later is the same.
    await page.evaluate(() => globalThis.DV.viewportGrid.setLayout("1x2"));
    await expect(pane(page, 1).locator(".hud-quality")).toBeHidden();
    await configure(page, { overlay: [{ corner: "tr", fields: ["image"] }], dateFormat: "MM/DD/YYYY" });
    await expect(corner("top-right").locator(".hud-subtitle")).toBeVisible();
    await expect(pane(page).locator(".hud-field")).toHaveCount(0);
    await expect(pane(page).locator(".hud-title")).toBeHidden();
  });

  test("dateFormat: every date there is, also when it changes", async ({ page }) => {
    await open(page, {
      config: { dateFormat: "MM/DD/YYYY", overlay: [{ corner: "br", fields: ["studyDate", "patientBirthDate"] }] },
    });
    const texts = () =>
      $(page, "#patient-info-meta, #studies-accordion, .viewport-hud-bottom-right").allInnerTexts();
    const dates = async () => {
      return (await texts()).join(" ").match(/\d{2}\/\d{2}\/\d{4}|\d{4}-\d{2}-\d{2}|\b(19|20)\d{6}\b/g);
    };
    const first = await dates();
    expect(first.length).toBeGreaterThanOrEqual(5);
    expect(first.filter((d) => !d.includes("/"))).toEqual([]);
    const thumbs = await $(page, ".thumb-item.active").count();
    await configure(page, { dateFormat: "YYYYMMDD" });
    const second = await dates();
    expect(second.length, JSON.stringify(await texts())).toBe(first.length);
    expect(second.filter((d) => !/^\d{8}$/.test(d))).toEqual([]);
    expect(await $(page, ".thumb-item.active").count()).toBe(thumbs);
    // Nothing of it is left for the next session.
    await page.evaluate(() => window.__host.session.close());
    expect(await page.evaluate(() => globalThis.DVDateFormat.get())).toBe("YYYY-MM-DD");
  });

  test("theme: the published tokens", async ({ page }) => {
    const lines = warnings(page);
    await open(page, {
      config: { theme: { primary: "rgb(1, 2, 3)", bar: "#040506", font: "monospace", card: "url(x)", body: "red" } },
    });
    const style = (selector, property) =>
      $(page, selector).first().evaluate((el, p) => getComputedStyle(el).getPropertyValue(p), property);
    expect(await style(".navbar", "background-color")).toBe("rgb(4, 5, 6)");
    expect(await style("#sidebar-tab-series", "font-family")).toBe("monospace");
    expect(await style("#btn-tool-scroll.active", "border-top-color")).toBe("rgb(1, 2, 3)");
    const tint = await style("#btn-tool-scroll.active", "background-color");
    await configure(page, { theme: { primary: "rgb(200, 2, 3)" } });
    expect(await style("#btn-tool-scroll.active", "background-color")).not.toBe(tint);
    await configure(page, { theme: { primary: "rgb(1, 2, 3)" } });
    expect(lines.join("\n")).toContain('theme.card: "url(x)" is no colour');
    expect(lines.join("\n")).toContain('theme: "body" is not known');
    await configure(page, { theme: { bar: "rgb(7, 8, 9)" } });
    expect(await style(".navbar", "background-color")).toBe("rgb(7, 8, 9)");
    expect(await style("#btn-tool-scroll.active", "border-top-color")).toBe("rgb(1, 2, 3)");
  });

  test("notice: the host's, or none", async ({ page }) => {
    await open(page, { branding: { notice: "Of the branding" }, config: { notice: "For teaching" } });
    const notice = $(page, "#local-topbar-notice");
    await expect(notice).toHaveText("For teaching");
    await configure(page, { notice: null });
    await expect(notice).toBeHidden();
    expect(await page.evaluate(() => globalThis.DVBranding.current().notice)).toBe("");
    await configure(page, { notice: "Again" });
    await expect(notice).toBeVisible();
  });

  test("a key and an ID that aren't known are named, values of the wrong type too, and the study opens", async ({
    page,
  }) => {
    const lines = warnings(page);
    await open(page, {
      config: {
        toolz: {},
        tools: { hide: ["brush", "pan"], mouse: { left: "brush", wheel: "window", thumb: "pan" } },
        shortcuts: { dance: "D", "tool-zoom": 7 },
        windowPresets: { CT: "wide", MR: [{ name: "", center: 1, width: 0 }] },
        panels: { hide: "series", open: ["documents"] },
        patientBar: "name",
        overlay: [{ corner: "middle", fields: [] }, 3],
        dateFormat: "DD.MM.YYYY",
        theme: 5,
        notice: 12,
        allow: { save: "no", fly: true },
      },
      stores: { protocols: {}, cookies: {} },
    });
    const said = lines.join("\n");
    for (const text of [
      "config.toolz: is not known",
      'config.tools.hide: "brush" is not known',
      'config.tools.mouse.left: "brush" is not known',
      'config.tools.mouse.wheel: "window" can\'t be used there',
      'config.tools.mouse: "thumb" is not known',
      'config.shortcuts: "dance" is not known',
      'config.shortcuts["tool-zoom"]: 7 is no key',
      "config.windowPresets.CT: must be a list",
      "config.windowPresets.MR[0]: must be",
      "config.panels.hide: must be a list",
      "config.panels.open: \"documents\" is a window of its own",
      "config.patientBar: must be a list",
      'config.overlay[0]: corner "middle" is not known',
      "config.overlay[1]: must be",
      'config.dateFormat: "DD.MM.YYYY" is not one of',
      "config.theme: must be an object",
      "config.notice: must be text or null",
      "config.allow.save: must be true or false",
      'config.allow: "fly" is not known',
      "stores.protocols: has no list()",
      "stores.cookies: is not known",
    ]) {
      expect(said).toContain(text);
    }
    // What was right of it is used.
    await expect($(page, "#btn-tool-pan")).toBeHidden();
    await expect($(page, "#btn-tool-zoom")).toBeVisible();
    for (const wrong of [null, 5, "x", [], { tools: null }]) await configure(page, wrong);
    await expect($(page, "#btn-tool-pan")).toBeHidden();
    const session = await page.evaluate(async () => {
      const { session: closing } = window.__host;
      await closing.close();
      closing.configure({ tools: { hide: ["zoom"] } });
      return globalThis.DV.viewerConfig.toolOff("zoom");
    });
    expect(session).toBe(false);
  });
});

test.describe("config.allow", () => {
  // Counts what reaches the host's sink.
  async function openWithSink(page, allow) {
    await hostPage(page);
    await page.evaluate(
      ([studyUid, given]) => {
        window.__calls = [];
        const call = (name, answer) => async () => {
          window.__calls.push(name);
          return answer;
        };
        const sink = {
          kind: "host",
          capabilities: new Set(["gsps", "kos", "sr", "sc", "reg", "pdf"]),
          store: async (objects) => {
            window.__calls.push("store");
            return { stored: objects.map((o) => o.sopInstanceUid), failed: [] };
          },
          saveDraft: call("saveDraft"),
          loadDraft: call("loadDraft", null),
        };
        const identity = { current: () => ({ name: "Reader" }) };
        return window.__host.open({ studyUid, sink, stores: { identity }, config: { allow: given } });
      },
      [FIRST, allow],
    );
    await expectImage(page);
    await openStack(page);
  }
  const measured = (page) =>
    page.evaluate(() => globalThis.DV.studyStore.getMeasurementStore().list({}).filter((r) => !r.readOnly).length);

  test("save: no control to save with, and nothing reaches the sink", async ({ page }) => {
    await openWithSink(page, { save: false });
    for (const gone of ["#dv-save-group", "#btn-save-image-dicom", "#sidebar-tab-report"]) {
      await expect($(page, gone)).toBeHidden();
    }
    await page.keyboard.press("m");
    await drag(page, "left", 60, 40);
    expect(await measured(page)).toBe(1);
    const menu = await paneMenu(page);
    await expect(menu.getByText("Save image")).toBeVisible();
    await expect(menu.getByText("Save as DICOM")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await page.evaluate(() => globalThis.DVStudySave.save());
    await page.waitForTimeout(2500);
    expect(await page.evaluate(() => window.__calls.filter((name) => name !== "loadDraft"))).toEqual([]);

    await configure(page, { allow: { save: true } });
    await expect($(page, "#dv-btn-save")).toBeVisible();
    await expect($(page, "#sidebar-tab-report")).toBeVisible();
    await $(page, "#dv-btn-save").click();
    await expect.poll(() => page.evaluate(() => window.__calls.includes("store"))).toBe(true);
  });

  test("measure: no measuring tools, what was drawn stays", async ({ page }) => {
    await openWithSink(page, {});
    await page.keyboard.press("m");
    await drag(page, "left", 60, 40);
    expect(await measured(page)).toBe(1);
    await configure(page, { allow: { measure: false } });
    expect(await mode(page)).toBe("scroll");
    await expect($(page, "#btn-tool-measure-group")).toBeHidden();
    await page.keyboard.press("m");
    expect(await mode(page)).toBe("scroll");
    await expect((await paneMenu(page)).getByText("Measure")).toHaveCount(0);
    await page.keyboard.press("Escape");
    expect(await measured(page)).toBe(1);
    await $(page, "#sidebar-tab-findings").click();
    await expect($(page, ".fm-open")).toHaveCount(1);
    await expect($(page, ".fm-del")).toHaveCount(0);
  });

  test("keyImages: no star, strip, menu entry or key", async ({ page }) => {
    await openWithSink(page, { keyImages: false });
    await expect(pane(page).locator(".hud-key")).toBeHidden();
    await page.keyboard.press("k");
    expect(await page.evaluate(() => globalThis.DV.KeyImages.items().length)).toBe(0);
    await expect((await paneMenu(page)).getByText("key image")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await $(page, "#sidebar-tab-findings").click();
    await expect($(page, "#key-images-strip")).toBeHidden();
    await configure(page, { allow: { keyImages: true } });
    await expect(pane(page).locator(".hud-key")).toBeVisible();
    await page.keyboard.press("k");
    await expect($(page, "#key-images-strip")).toBeVisible();
    await expect($(page, "#dv-save-badge")).toHaveText("1");
  });

  test("exportImage and exportMovie: each button goes, in the pane's menu too", async ({ page }) => {
    await page.setViewportSize({ width: 2400, height: 900 }); // every button on the bar, none in its More menu
    await openWithSink(page, { exportImage: false });
    await expect($(page, "#btn-save-image")).toBeHidden();
    await expect($(page, "#btn-save-image-dicom")).toBeVisible();
    await expect((await paneMenu(page)).getByText("Save image")).toHaveCount(0);
    await page.keyboard.press("Escape");
    // The multi-frame MR can be saved as a movie.
    await page.evaluate((study) => {
      const { seriesList } = globalThis.DV.studyStore.getEntry(study);
      globalThis.DV.viewportGrid.activateSeriesInPane(0, study, seriesList.findIndex((s) => s.modality === "MR"));
    }, FIRST);
    await expect($(page, "#btn-save-movie")).toBeVisible();
    await configure(page, { allow: { exportMovie: false, exportImage: true } });
    await expect($(page, "#btn-save-movie")).toBeHidden();
    await expect($(page, "#btn-save-image")).toBeVisible();
  });
});

test.describe("stores.protocols", () => {
  // The host's protocols in an array of the page's, every call noted.
  async function openWithProtocols(page, { allow, change = "" } = {}) {
    await hostPage(page);
    await page.evaluate(
      ([studyUid, given, code]) => {
        const of = (id, scope, name, rest) => ({
          id,
          scope,
          name,
          enabled: true,
          auto: false,
          match: {},
          layout: "1x1",
          panes: [{ study: "current" }],
          version: 1,
          ...rest,
        });
        const db = (window.__db = [
          of("o1", "org", "Of the organisation", { auto: true, match: { modalities: ["CT"] }, layout: "1x3" }),
          of("p1", "personal", "Of the reader"),
          of("p2", "personal", "Of the reader too"),
        ]);
        window.__calls = [];
        const note = (...call) => window.__calls.push(JSON.parse(JSON.stringify(call)));
        const store = {
          list: async () => db.slice(),
          async create(protocol) {
            note("create", protocol);
            const made = { ...protocol, id: "new", version: 1 };
            db.unshift(made);
            return made;
          },
          async update(id, protocol, version) {
            note("update", id, protocol, version);
            const at = db.findIndex((p) => p.id === id);
            db[at] = { ...protocol, version: version + 1 };
            return db[at];
          },
          async remove(id) {
            note("remove", id);
            db.splice(
              db.findIndex((p) => p.id === id),
              1,
            );
          },
          reorder: async (scope, ids) => note("reorder", scope, ids),
        };
        window.__store = store;
        // The tests' own ways of failing (a policy without 'unsafe-eval' takes no code as text).
        if (code === "rejects") store.list = () => Promise.reject(new Error("no server"));
        if (code === "throws")
          store.list = () => {
            throw new Error("no server");
          };
        if (code === "never") store.list = () => new Promise(() => {});
        if (code === "nonsense") store.list = async () => ({ rows: [] });
        if (code === "late")
          store.list = () =>
            new Promise((resolve) => {
              window.__late = () => resolve(db.slice());
            });
        const config = given ? { allow: given } : undefined;
        return window.__host.open({ studyUid, config, stores: { protocols: store } });
      },
      [FIRST, allow, change],
    );
    await expectImage(page);
  }
  const calls = (page) => page.evaluate(() => window.__calls);
  const menu = (page) => $(page, "#protocol-select-menu");
  const choose = async (page, text) => {
    await $(page, "#btn-protocol-select button").first().click();
    await menu(page).getByText(text).click();
  };

  test("the host's protocols hang the study and are in the menu", async ({ page }) => {
    await openWithProtocols(page);
    await expect($(page, ".viewport-pane")).toHaveCount(3);
    for (const name of ["Of the organisation", "Of the reader", "MPR quad"]) {
      await expect(menu(page)).toContainText(name);
    }
    expect(await page.evaluate(() => localStorage.getItem("dv-hanging-protocols:local"))).toBe(null);
  });

  test("saving and changing one goes to the host, an organisation's too", async ({ page }) => {
    await openWithProtocols(page);
    await choose(page, "Save current layout as my protocol");
    await page.locator("#hp-save-name").fill("Made here");
    await page.locator("#hp-save-scope").selectOption("org");
    await page.locator(".hp-save-ok").click();
    await expect(menu(page)).toContainText("Made here");
    expect(await calls(page)).toMatchObject([["create", { name: "Made here", scope: "org", layout: "1x3" }]]);

    await choose(page, "Manage my protocols");
    const row = (id) => page.locator(`.hp-manage-row[data-protocol-id="${id}"]`);
    await expect(row("o1")).toBeVisible();
    await row("p1").locator(".hp-manage-down").click();
    await expect.poll(async () => (await calls(page)).at(-1)).toEqual(["reorder", "personal", ["p2", "p1"]]);
    await row("o1").locator(".hp-manage-auto input").uncheck();
    await expect.poll(async () => (await calls(page)).at(-1)).toMatchObject([
      "update",
      "o1",
      { name: "Of the organisation", auto: false, layout: "1x3" },
      1,
    ]);
    await row("p1").locator(".hp-manage-delete").click();
    await row("p1").locator(".hp-manage-delete-ok").click();
    await expect(row("p1")).toHaveCount(0);
    expect((await calls(page)).at(-1)).toEqual(["remove", "p1"]);
  });

  test("allow.editOrgProtocols: the organisation's can be used and not changed", async ({ page }) => {
    await openWithProtocols(page, { allow: { editOrgProtocols: false } });
    await expect(menu(page)).toContainText("Of the organisation");
    await choose(page, "Save current layout as my protocol");
    await expect(page.locator("#hp-save-name")).toBeVisible();
    await expect(page.locator("#hp-save-scope")).toHaveCount(0);
    await page.locator("#hp-save-modal .btn-default").click();
    await expect(page.locator("#hp-save-modal")).toHaveCount(0);
    await choose(page, "Manage my protocols");
    await expect(page.locator('[data-protocol-id="p1"].hp-manage-row')).toBeVisible();
    await expect(page.locator('[data-protocol-id="o1"].hp-manage-row')).toHaveCount(0);
  });

  test("session.hanging: edit shows a protocol, saveCurrentAs stores what is on screen", async ({ page }) => {
    await openWithProtocols(page);
    const saved = await page.evaluate(() =>
      window.__host.session.hanging.saveCurrentAs({ name: "By the host", scope: "personal", auto: false }),
    );
    expect(saved).toMatchObject({ id: "new", name: "By the host", layout: "1x3" });
    expect((await calls(page))[0]).toMatchObject(["create", { name: "By the host", auto: false, scope: "personal" }]);
    await expect(menu(page)).toContainText("By the host");
    expect(await page.evaluate(() => window.__host.session.hanging.edit("p2"))).toBe(true);
    await expect(page.locator('.hp-manage-row[data-protocol-id="p2"]')).toHaveClass(/hp-manage-current/);
    for (const none of ["nobody", "builtin:ct"]) {
      expect(await page.evaluate((id) => window.__host.session.hanging.edit(id), none)).toBe(false);
    }
  });

  for (const [change, said] of [
    ["rejects", "stores.protocols.list() failed: no server"],
    ["throws", "stores.protocols.list() failed: no server"],
    ["nonsense", "stores.protocols.list() failed: list() must give a list"],
    ["never", "stores.protocols.list() has not answered yet"],
  ]) {
    test(`a list that ${change}: the images come with the built-in protocols`, async ({ page }) => {
      const lines = warnings(page);
      await openWithProtocols(page, { change });
      await expect(menu(page)).toContainText("MPR quad");
      await expect.poll(() => lines.join("\n")).toContain(said);
    });
  }

  test("a late list fills the menu and moves nothing; after close() it changes nothing", async ({ page }) => {
    await openWithProtocols(page, { change: "late" });
    const panes = await $(page, ".viewport-pane").count();
    expect(panes).not.toBe(3);
    await page.evaluate(() => window.__late());
    await expect(menu(page)).toContainText("Of the organisation");
    await expect($(page, ".viewport-pane")).toHaveCount(panes);
    await page.evaluate(async () => {
      window.__host.session.hanging.edit("p1");
      await window.__host.session.close();
      window.__late();
      await window.__host.open({ patient: "B" });
    });
    await expectImage(page);
    await expect(menu(page)).not.toContainText("Of the organisation");
  });
});

test.describe("the other stores", () => {
  test("registrations: asked for, kept, and stored to the study by the host", async ({ page }) => {
    await hostPage(page);
    await page.evaluate((studyUid) => {
      window.__calls = [];
      const note = (...call) => window.__calls.push(JSON.parse(JSON.stringify(call)));
      const registrations = {
        list: async (uids) => {
          note("list", uids);
          return [];
        },
        put: async (record) => note("put", record),
        remove: async (id) => note("remove", id),
        storeToStudy: async (id) => note("storeToStudy", id),
      };
      return window.__host.open({ studyUid, stores: { registrations } });
    }, FIRST);
    await expectImage(page);
    // Two frames of reference side by side: this study's CT and the other study's.
    const pair = await page.evaluate(async (first) => {
      const { viewportGrid: grid, studyStore, DcmnormViewer } = globalThis.DV;
      const other = globalThis.DV.studySource.studies().find((s) => s.studyUid !== first);
      const entry = await studyStore.getOrLoadStudy(other.studyUid);
      const ct = (e) => e.seriesList.findIndex((s) => s.modality === "CT");
      grid.setLayout("1x2");
      await grid.activateSeriesInPane(0, first, ct(studyStore.getEntry(first)));
      await grid.activateSeriesInPane(1, other.studyUid, ct(entry));
      const api = DcmnormViewer.plugins().registrationStore;
      const side = (studyUid, forUid) => ({ studyUid, seriesUid: null, forUid });
      const record = { fixed: side(first, "1.2.3"), moving: side(other.studyUid, "1.2.4"), matrix: [], type: "rigid" };
      const saved = await api.save(record);
      const again = await api.save(record);
      const stored = await api.store(saved.body.id, {});
      const removed = await api.remove(saved.body.id);
      return {
        ids: [saved.body.id, again.body.id],
        statuses: [saved.status, stored.status, removed.status],
        offered: grid.paneLink.registration.canStoreToStudy,
      };
    }, FIRST);
    expect(pair.statuses).toEqual([200, 200, 204]);
    expect(pair.offered).toBe(true);
    expect(pair.ids[0]).toBeTruthy();
    expect(pair.ids[1]).toBe(pair.ids[0]);
    const names = (await page.evaluate(() => window.__calls)).map(([name]) => name);
    expect(names.filter((name) => name !== "list")).toEqual(["put", "put", "storeToStudy", "remove"]);
  });

  test("allow.registrationStore: a registration stays on the page, and isn't offered to the study", async ({ page }) => {
    await hostPage(page);
    await page.evaluate((studyUid) => {
      window.__calls = [];
      const note = (name) => async () => void window.__calls.push(name);
      const registrations = { list: async () => [], put: note("put"), remove: note("remove"), storeToStudy: note("store") };
      return window.__host.open({
        studyUid,
        config: { allow: { registrationStore: false } },
        stores: { registrations },
      });
    }, FIRST);
    await expectImage(page);
    await page.evaluate(async (first) => {
      const { viewportGrid: grid, studyStore, studySource } = globalThis.DV;
      const other = studySource.studies().find((s) => s.studyUid !== first).studyUid;
      const ct = (e) => e.seriesList.findIndex((s) => s.modality === "CT");
      grid.setLayout("1x2");
      await grid.activateSeriesInPane(0, first, ct(studyStore.getEntry(first)));
      await grid.activateSeriesInPane(1, other, ct(await studyStore.getOrLoadStudy(other)));
      if (!grid.paneLink.enabled) grid.paneLink.setEnabled(true);
    }, FIRST);
    await expect(pane(page, 1).locator(".hud-quality")).toHaveText(/lossless/i);
    // The sidebar scrolls to the active pane's series, and a scroll closes a menu.
    await page.evaluate(() => globalThis.DV.viewportGrid.setActiveIndex(1));
    const shown = $(page, ".thumb-item.active").last();
    let last = -1;
    await expect
      .poll(async () => {
        const before = last;
        last = (await shown.boundingBox()).y;
        return last === before;
      })
      .toBe(true);
    const entry = async (text) => {
      await page.keyboard.press("Escape");
      await area(page, 1).click({ button: "right", position: { x: 200, y: 200 } });
      await page.locator(".vp-ctx-menu").first().getByText("Registration", { exact: true }).hover();
      await expect(page.locator(".vp-ctx-menu").getByText("Re-sync here")).toBeVisible();
      return page.locator(".vp-ctx-menu").getByText(text);
    };
    await expect(await entry("Save registration to study")).toHaveCount(0);
    await (await entry("Re-sync here")).click();
    await page.waitForTimeout(500);
    expect(await page.evaluate(() => window.__calls)).toEqual([]);
    await configure(page, { allow: { registrationStore: true } });
    await expect(await entry("Save registration to study")).toBeVisible();
    await (await entry("Re-sync here")).click();
    await expect.poll(() => page.evaluate(() => window.__calls.includes("put"))).toBe(true);
  });

  test("preferences: the reader's settings go to the host, not to the browser", async ({ page }) => {
    await hostPage(page);
    await page.evaluate((studyUid) => {
      window.__saved = [];
      const preferences = {
        load: async () => ({ sidebarTab: "findings" }),
        save: async (partial) => void window.__saved.push(partial),
      };
      return window.__host.open({ studyUid, stores: { preferences } });
    }, FIRST);
    await expectPaneImage(page);
    await expect($(page, "#sidebar-pane-findings")).toBeVisible();
    await $(page, "#sidebar-tab-series").click();
    expect(await page.evaluate(() => window.__saved)).toEqual([{ sidebarTab: "series" }]);
    expect(await page.evaluate(() => localStorage.getItem("dv-viewer-sidebar-tab"))).toBe(null);
  });

  test("identity: the host says who saves, and nobody is asked", async ({ page }) => {
    await hostPage(page);
    await page.evaluate((studyUid) => {
      window.__stored = [];
      const sink = {
        kind: "host",
        capabilities: new Set(["kos"]),
        store: async (objects) => {
          window.__stored.push(...objects);
          return { stored: objects.map((o) => o.sopInstanceUid), failed: [] };
        },
      };
      const identity = { current: () => ({ name: "Host Reader", id: "r7" }) };
      return window.__host.open({ studyUid, sink, stores: { identity } });
    }, FIRST);
    await expectImage(page);
    await openStack(page);
    await page.keyboard.press("k");
    await $(page, "#dv-btn-save").click();
    await expect.poll(() => page.evaluate(() => window.__stored.length)).toBe(1);
    await expect($(page, "#dv-identity-modal")).toBeHidden();
    expect(await page.evaluate(() => globalThis.DV.DcmnormViewer.identity().current())).toMatchObject({ id: "r7" });
  });

  test("stores that fail or never answer: the images come, and an answer after close() changes nothing", async ({
    page,
  }) => {
    const lines = warnings(page);
    await hostPage(page);
    await page.evaluate((studyUid) => {
      const fail = async () => {
        throw new Error("no server");
      };
      const never = () => new Promise(() => {});
      return window.__host.open({
        studyUid,
        stores: {
          registrations: { list: never, put: fail, remove: never },
          preferences: { load: fail, save: fail },
          identity: {
            current: () => {
              throw new Error("nobody");
            },
          },
        },
      });
    }, FIRST);
    await expectImage(page);
    await $(page, "#sidebar-tab-findings").click();
    await expect($(page, "#sidebar-pane-findings")).toBeVisible();
    await expect.poll(() => lines.join("\n")).toContain("stores.preferences.save() failed: no server");
    expect(lines.join("\n")).toContain("stores.preferences.load() failed: no server");
    await page.evaluate(async () => {
      await window.__host.session.close();
      await window.__host.open({
        patient: "B",
        stores: {
          preferences: {
            load: () =>
              new Promise((resolve) => {
                window.__late = () => resolve({ sidebarTab: "findings" });
              }),
            save: async () => {},
          },
        },
      });
    });
    await expectImage(page);
    await expect($(page, "#sidebar-pane-series")).toBeVisible();
    await page.evaluate(async () => {
      await window.__host.session.close();
      window.__late();
    });
    await page.waitForTimeout(300);
    await expect(page.locator("#viewer > *")).toHaveCount(0);
  });

  test("reporting follows the host: its own in the viewer's place, on the other screens too", async ({ page }) => {
    await hostPage(page);
    const surfaces = await page.evaluate(async (studyUid) => {
      const { load } = await import(window.__host.module);
      await load(document.body);
      const given = [];
      const Real = globalThis.DV.SurfaceManager;
      // A station's screens, as far as the viewer gives them something.
      globalThis.DV.SurfaceManager = class {
        static decide = async () => null;
        constructor(options) {
          given.push({ reporting: options.reporting, own: typeof options.onReportWindow === "function" });
        }
        start = async () => {};
        close() {}
        hangingChanged() {}
        surfaces = new Map();
      };
      window.DVReadingStation = { PRIMARY_WINDOW: "none", isChromeless: () => false };
      const onReportWindow = () => {};
      for (const plugins of [{}, { reporting: { onReportWindow } }]) {
        await window.__host.open({ studyUid, plugins });
        const deadline = Date.now() + 10000;
        const n = given.length;
        while (given.length === n && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
        given.at(-1).tab = !document.querySelector("#viewer #sidebar-tab-report").hidden;
        await window.__host.session.close();
      }
      globalThis.DV.SurfaceManager = Real;
      delete window.DVReadingStation;
      return given;
    }, FIRST);
    expect(surfaces).toEqual([
      { reporting: false, own: false, tab: true },
      { reporting: true, own: true, tab: false },
    ]);
  });
});

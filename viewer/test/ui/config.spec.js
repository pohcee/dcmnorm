const path = require("node:path");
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
  expect(pane(page)).toHaveAttribute("data-picture", /^(full|reduced)$/, { timeout: 30000 });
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
  await expect(pane(page)).toHaveAttribute("data-picture", /^(full|reduced)$/);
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

// The opened study's CT beside the one of the patient's other study, linked: a pair that can be registered.
async function twoStudies(page) {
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
  await expect(pane(page, 1)).toHaveAttribute("data-picture", /^(full|reduced)$/);
  await page.evaluate(() => globalThis.DV.viewportGrid.setActiveIndex(1));
}
// An entry of the second pane's Registration menu.
async function registrationEntry(page, text) {
  await page.keyboard.press("Escape");
  await area(page, 1).click({ button: "right", position: { x: 200, y: 200 } });
  await page.locator(".vp-ctx-menu").first().getByText("Registration", { exact: true }).hover();
  await expect(page.locator(".vp-ctx-menu").getByText("Re-sync here")).toBeVisible();
  return page.locator(".vp-ctx-menu").getByText(text);
}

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
    await expect($(page, ".object-list .ol-body").first()).toBeVisible();
    await expect($(page, "#sidebar-tab-report")).toBeHidden();
    await expect($(page, "#btn-documents")).toBeHidden();
    // The host's choice isn't the reader's: it isn't remembered.
    expect(await page.evaluate(() => localStorage.getItem("dv-viewer-sidebar-tab"))).toBe(null);
    await configure(page, { panels: { hide: ["findings"] } });
    await expect($(page, "#sidebar-pane-series")).toBeVisible();
    await expect($(page, "#findings-measurements")).toBeHidden();
    await expect($(page, "#sidebar-tab-report")).toBeVisible();
    await expect($(page, "#btn-documents")).toBeVisible();
    const images = async () => (await $(page, "#viewport-grid").boundingBox()).width;
    const before = await images();
    await configure(page, { panels: { hide: ["series", "findings", "report"] } });
    await expect($(page, ".viewer-card-series")).toBeHidden();
    expect(await images()).toBeGreaterThan(before + 100);
    // Too narrow for the two side by side, the images still have all that the sidebar leaves, down to the status bar,
    // also under the bar about other screens.
    await page.setViewportSize({ width: 800, height: 900 });
    await page.evaluate(() => {
      const bar = document.createElement("div");
      bar.className = "surface-bar";
      bar.textContent = "A screen is not showing";
      globalThis.DV.root.querySelector(".viewer-shell").prepend(bar);
    });
    // Both at once: the toolbar takes another row a frame after the window's change.
    const { card, tools } = await page.evaluate(() => {
      const box = (selector) => globalThis.DV.root.querySelector(selector).getBoundingClientRect().toJSON();
      return { card: box(".viewer-card-viewport"), tools: box("#patient-info-bar") };
    });
    expect(card.top).toBeCloseTo(tools.bottom, 0);
    expect(card.bottom).toBeCloseTo(870, 0);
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
    const [first, second] = await corner("top-left").evaluate((el) => [...el.children].slice(0, 2).map((line) => line.innerHTML));
    expect(first).toContain("hud-windowlevel");
    expect(second).toContain("hud-title");
    for (const gone of [".hud-subtitle", ".hud-zoom"]) {
      await expect(pane(page).locator(gone)).toBeHidden();
    }
    // A moved value still opens its menu.
    await corner("top-left").locator(".hud-windowlevel").click();
    await expect(page.locator(".vp-ctx-menu")).toContainText("Invert");
    await page.keyboard.press("Escape");
    // A pane made later is the same.
    await page.evaluate(() => globalThis.DV.viewportGrid.setLayout("1x2"));
    await expect(pane(page, 1).locator(".hud-zoom")).toBeHidden();
    await configure(page, { overlay: [{ corner: "tr", fields: ["image"] }], dateFormat: "MM/DD/YYYY" });
    await expect(corner("top-right").locator(".hud-subtitle")).toBeVisible();
    await expect(pane(page).locator(".hud-field")).toHaveCount(0);
    await expect(pane(page).locator(".hud-title")).toBeHidden();
  });

  test("overlay: rules by what a pane shows, with values of the header of each image", async ({ page }) => {
    const lines = warnings(page);
    const text = (value) => [[{ text: value }]];
    const overlay = {
      version: 1,
      rules: [
        {
          id: "ct",
          match: { modalities: ["CT"], views: ["stack"] },
          corners: {
            tr: [[{ tag: "InstanceNumber", before: "No. " }, { tag: "SliceThickness", after: " mm", decimals: 1 }], [{ tag: "EchoTime", before: "TE " }]],
            bl: [[{ value: "zoom" }, { value: "window" }], [{ text: "<b>plain</b>" }]],
          },
        },
        { id: "other", match: {}, corners: { tr: text("OTHER"), br: [] } },
        { id: "wrong", match: { colour: ["red"] }, corners: {} },
      ],
    };
    await open(page, { config: { overlay } });
    expect(lines.join("\n")).toContain('config.overlay: rule "wrong"');
    const corner = (name, n = 0) => pane(page, n).locator(`.viewport-hud-${name}`);
    await expect(corner("top-right")).toBeVisible();
    const first = await corner("top-right").innerText();
    expect(first).toMatch(/^No\. \d+$|^No\. \d+ ?/);
    // A line without a value of its own is not there; a text is never markup; a moved value keeps its menu.
    await expect(corner("top-right").locator(".hud-line")).toHaveCount(1);
    await expect(corner("bottom-left")).toContainText("<b>plain</b>");
    await corner("bottom-left").locator(".hud-windowlevel").click();
    await expect(page.locator(".vp-ctx-menu")).toContainText("Invert");
    await page.keyboard.press("Escape");
    // What no rule says is the viewer's own.
    await expect(corner("top-left").locator(".hud-title")).toBeVisible();
    // Another image, another text.
    await page.keyboard.press("ArrowDown");
    await expect(corner("top-right")).not.toHaveText(first);
    // Another series: the rule for the rest. And back to the viewer's own, as it was.
    const other = await page.evaluate((study) => {
      const { seriesList } = globalThis.DV.studyStore.getEntry(study);
      const index = seriesList.findIndex((s) => s.modality !== "CT" && s.imageCount);
      if (index >= 0) globalThis.DV.viewportGrid.activateSeriesInPane(0, study, index);
      return index;
    }, FIRST);
    expect(other).toBeGreaterThanOrEqual(0);
    await expect(corner("top-right")).toContainText("OTHER");
    await expect(corner("bottom-left").locator(".hud-windowlevel")).toHaveCount(1);
    await configure(page, { overlay: null });
    await expect(corner("top-right")).not.toContainText("OTHER");
    await expect(pane(page).locator(".hud-line")).toHaveCount(0);
  });

  test("every pane says the date of its study: the open study's plainly, another's with a word", async ({ page }) => {
    await hostPage(page);
    await page.evaluate((studyUid) => window.__host.open({ studyUid }), FIRST);
    await twoStudies(page);
    const own = (i) => pane(page, i).locator(".hud-study-date");
    const other = (i) => pane(page, i).locator(".hud-prior");
    // The dates of the two studies, "" for none, as if their files had said so.
    const dated = (current, second) =>
      page.evaluate((dates) => {
        const { viewportGrid: grid } = globalThis.DV;
        dates.forEach((date, i) => {
          grid.controllers[i].studyEntry.metadata.StudyDate = date;
        });
        grid.refreshStudyText();
      }, [current, second]);
    await expect(own(0)).toHaveText("2026-11-01");
    await expect(other(0)).toBeHidden();
    await expect(own(1)).toBeHidden();

    await dated("20261101", "20250301");
    await expect(other(1)).toHaveText("PRIOR 2025-03-01");
    const colour = (line) => line.evaluate((el) => getComputedStyle(el).color);
    expect(await colour(own(0))).not.toBe(await colour(other(1)));
    // A date alone would look like the open study's.
    for (const date of ["20261101", "20261201"]) {
      await dated("20261101", date);
      await expect(other(1)).toHaveText(/^OTHER STUDY 2026-1[12]-01$/);
    }
    // No date, or none that can be used: no line, and no room left for one.
    const height = () => pane(page).locator(".viewport-hud-top-left").evaluate((el) => el.offsetHeight);
    const withDate = await height();
    for (const none of ["", "2026"]) {
      await dated(none, "");
      await expect(own(0)).toBeHidden();
      await expect(other(1)).toHaveText("OTHER STUDY");
      expect(await height()).toBeLessThan(withDate);
    }
    // A host that places the date has it once; one that doesn't still has it.
    await dated("20261101", "20250301");
    await configure(page, { overlay: [{ corner: "br", fields: ["studyDate"] }] });
    await expect(pane(page).locator(".hud-field")).toHaveText("2026-11-01");
    await expect(own(0)).toBeHidden();
    await configure(page, { overlay: [{ corner: "br", fields: ["image"] }], dateFormat: "DD/MM/YYYY" });
    await expect(own(0)).toHaveText("01/11/2026");
    await expect(own(0)).toBeVisible();
    // A pane that shows nothing says no date.
    await page.evaluate(() => globalThis.DV.viewportGrid.controllers[0].showReserved("Looking for prior..."));
    await page.evaluate(() => globalThis.DV.viewportGrid.refreshStudyText());
    await expect(own(0)).toBeHidden();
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
    await expect.poll(async () => ((await dates()) || []).length).toBeGreaterThanOrEqual(5);
    const first = await dates();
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
    for (const wrong of [null, 5, "x", [], { tools: 5 }]) await configure(page, wrong);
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
  async function openWithSink(page, allow, who = { name: "Reader" }) {
    await hostPage(page);
    await page.evaluate(
      ([studyUid, given, reader]) => {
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
        const identity = { current: () => reader };
        return window.__host.open({ studyUid, sink, stores: { identity }, config: { allow: given } });
      },
      [FIRST, allow, who],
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
    await $(page, ".ol-head").first().click();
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
    await $(page, ".ol-head").first().click();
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

  // ---- switched off while it is in use: at once, the reader reads why, and nothing of the work is lost ----

  const status = (page) => $(page, "#status-text");
  const stores = (page) => page.evaluate(() => window.__calls.filter((name) => name === "store").length);
  // Files the viewer gives the browser to keep.
  function downloads(page) {
    const got = [];
    page.on("download", (download) => got.push(download.suggestedFilename()));
    return got;
  }
  const showMovie = async (page) => {
    await page.evaluate((study) => {
      const { seriesList } = globalThis.DV.studyStore.getEntry(study);
      return globalThis.DV.viewportGrid.activateSeriesInPane(0, study, seriesList.findIndex((s) => s.modality === "MR"));
    }, FIRST);
    await expect($(page, "#btn-save-movie")).toBeVisible();
  };

  test("save, while the name is asked for: the dialog goes, nothing is stored, the work stays", async ({ page }) => {
    await openWithSink(page, {}, null);
    await page.keyboard.press("m");
    await drag(page, "left", 60, 40);
    await $(page, "#dv-btn-save").click();
    await expect($(page, "#dv-identity-modal")).toBeVisible();
    await configure(page, { allow: { save: false } });
    await expect($(page, "#dv-identity-modal")).toBeHidden();
    await expect(status(page)).toContainText("Not saved: saving was switched off");
    expect(await stores(page)).toBe(0);
    expect(await measured(page)).toBe(1);
    await configure(page, { allow: { save: true } });
    await expect($(page, "#dv-save-badge")).toHaveText("1");
    await $(page, "#dv-btn-save").click();
    await $(page, "#dv-identity-name").fill("Reader");
    await $(page, "#dv-identity-save").click();
    await expect.poll(() => stores(page)).toBe(1);
  });

  test("save, when the sink has the objects already: that save ends as any other", async ({ page }) => {
    await openWithSink(page, {});
    await page.evaluate(() => {
      const sink = globalThis.DV.DcmnormViewer.sink();
      const { store } = sink;
      sink.store = (...given) => new Promise((resolve) => (window.__stored = resolve)).then(() => store(...given));
    });
    await page.keyboard.press("k");
    await $(page, "#dv-btn-save").click();
    await expect.poll(() => page.evaluate(() => !!window.__stored)).toBe(true);
    await configure(page, { allow: { save: false } });
    await page.evaluate(() => window.__stored());
    await expect(status(page)).toContainText(/^Saved/);
    expect(await page.evaluate(() => globalThis.DVStudySave.state().dirty.total || 0)).toBe(0);
  });

  test("save: what was downloaded already goes on saying so", async ({ page }) => {
    await openWithSink(page, {});
    await page.evaluate(() => (globalThis.DV.DcmnormViewer.sink().kind = "download"));
    await page.keyboard.press("k");
    await $(page, "#dv-btn-save").click();
    await expect($(page, "#dv-save-note")).toBeVisible();
    await configure(page, { allow: { save: false } });
    await expect($(page, "#dv-save-note")).toBeVisible();
  });

  test("measure, while a text is typed: the text is kept", async ({ page }) => {
    await openWithSink(page, {});
    await page.keyboard.press("t");
    await area(page).click({ position: { x: 200, y: 200 } });
    await page.locator(".viewer-measure-text-input").fill("seen here");
    await configure(page, { allow: { measure: false } });
    await expect(page.locator(".viewer-measure-text-input")).toHaveCount(0);
    expect(await measured(page)).toBe(1);
    await expect(area(page).locator("svg.viewer-measurements")).toContainText("seen here");
  });

  test("exportImage, while the image is made: it isn't downloaded", async ({ page }) => {
    await page.setViewportSize({ width: 2400, height: 900 });
    await openWithSink(page, {});
    const got = downloads(page);
    await page.evaluate(() => {
      const c = globalThis.DV.viewportGrid.activeController;
      const make = c.composeViewportImageBlob.bind(c);
      c.composeViewportImageBlob = () => new Promise((resolve) => (window.__make = resolve)).then(make);
    });
    await $(page, "#btn-save-image").click();
    await configure(page, { allow: { exportImage: false } });
    await page.evaluate(() => window.__make());
    await expect(status(page)).toContainText("Not saved: saving images was switched off");
    await page.waitForTimeout(500);
    expect(got).toEqual([]);
  });

  for (const making of [false, true]) {
    test(`exportMovie, ${making ? "while a movie is made" : "with its dialog open"}: both end`, async ({ page }) => {
      await page.setViewportSize({ width: 2400, height: 900 });
      await openWithSink(page, {});
      await showMovie(page);
      const got = downloads(page);
      await $(page, "#btn-save-movie").click();
      await expect(page.locator("#movie-save-modal")).toBeVisible();
      await page.evaluate((save) => {
        if (save) document.querySelector("#movie-save-modal .movie-save-ok").click();
        window.__host.session.configure({ allow: { exportMovie: false } });
      }, making);
      await expect(page.locator("#movie-save-modal")).toHaveCount(0);
      await expect(page.locator(".modal-backdrop")).toHaveCount(0);
      await expect(status(page)).toContainText("Not saved: saving movies was switched off");
      await page.waitForTimeout(1000);
      expect(got).toEqual([]);
      // The viewer takes the keyboard again.
      await page.keyboard.press("p");
      expect(await mode(page)).toBe("pan");
    });
  }

  test("keyImages, with a key image's menu open: the menu goes, the key image stays", async ({ page }) => {
    await openWithSink(page, {});
    await page.keyboard.press("k");
    await paneMenu(page);
    await configure(page, { allow: { keyImages: false } });
    await expect(page.locator(".vp-ctx-menu, .kis-menu")).toHaveCount(0);
    expect(await page.evaluate(() => globalThis.DV.KeyImages.items().length)).toBe(1);
  });

  test("panels.hide documents, with their window open: it closes and the reader is told", async ({ page }) => {
    await openWithSink(page, {});
    const [popup] = await Promise.all([page.waitForEvent("popup"), $(page, "#btn-documents").click()]);
    await expect(popup.locator("section").first()).toBeVisible();
    await configure(page, { panels: { hide: ["documents"] } });
    await expect.poll(() => popup.isClosed()).toBe(true);
    await expect(status(page)).toContainText("documents window was closed");
  });
});

test.describe("what a hidden tool leaves on the panes", () => {
  // Two series of one frame of reference, the second fused over the first.
  async function openFused(page, config) {
    const F = await import(path.join(__dirname, "../fixtures.mjs"));
    const files = F.tiltedPair(await F.loadWasm()).map((f) => [f.name, Buffer.from(f.bytes).toString("base64")]);
    await hostPage(page);
    await page.evaluate(
      async ([given, c]) => {
        const bytes = (text) => Uint8Array.from(atob(text), (x) => x.charCodeAt(0));
        const { FileListProvider } = await import(window.__host.module.replace("index.js", "core/providers/index.js"));
        const list = given.map(([name, text]) => new File([bytes(text)], name.split("/").pop()));
        const provider = new FileListProvider(list, { paths: given.map(([name]) => name) });
        return window.__host.open({ provider, config: c });
      },
      [files, config],
    );
    await expectPaneImage(page);
    const displayed = () => page.evaluate(() => globalThis.DV.viewportGrid.activeController._currentDisplayMode);
    await expect.poll(displayed, { timeout: 30000 }).toBe("client");
    const started = await page.evaluate(() => {
      const { viewportGrid: grid, PaneFusion } = globalThis.DV;
      const c = grid.activeController;
      const [{ refusal, studyEntry, seriesInfo }] = PaneFusion.candidates(grid, c);
      return refusal || PaneFusion.for(c).startOverlay(studyEntry, seriesInfo);
    });
    expect(started).toBe(true);
  }

  test("fusion: its line stays, with what it warns of, and is no control", async ({ page }) => {
    await openFused(page, { tools: { hide: ["fusion"] } });
    const line = pane(page).locator(".hud-fusion");
    const opacity = () => page.evaluate(() => globalThis.DV.PaneFusion.for(globalThis.DV.viewportGrid.controllers[0]).overlay.opacity);
    const noMenu = async (target) => {
      const box = await target.boundingBox();
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      await page.waitForTimeout(200);
      await expect(page.locator(".vp-ctx-menu")).toHaveCount(0);
    };
    await expect(line).toBeVisible();
    await expect(line).toContainText("Fused: CT");
    await expect(line).not.toHaveAttribute("title", /Click|opacity, window|H hide/);
    await expect(line).not.toHaveAttribute("aria-label", /menu/);
    await noMenu(line);
    const bar = pane(page).locator(".fusion-colorbar");
    await expect(bar).toBeVisible();
    await expect(bar).not.toHaveAttribute("title", /Click/);
    await noMenu(bar);
    const was = await opacity();
    await line.hover();
    await page.mouse.wheel(0, 100);
    await page.waitForTimeout(200);
    expect(await opacity()).toBe(was);
    // What nobody has confirmed is said.
    await page.evaluate(() => {
      const fusion = globalThis.DV.PaneFusion.for(globalThis.DV.viewportGrid.controllers[0]);
      fusion.overlay.transform = { ...fusion.overlay.transform, unconfirmed: true, unconfirmedKind: "capture" };
      fusion._sync();
    });
    await expect(line).toContainText("not aligned");
    await expect(line).toHaveAttribute("data-tone", "warn");
    await configure(page, { tools: { hide: [] } });
    await expect(line).toHaveAttribute("title", /Click/);
    await line.click();
    await expect(page.locator(".vp-ctx-menu").first()).toContainText("Remove fusion");
  });

  test("link and window: the chip and the value stay, without a menu; PRIOR and the registration too", async ({
    page,
  }) => {
    await hostPage(page);
    await page.evaluate((o) => window.__host.open(o), {
      studyUid: FIRST,
      config: { tools: { hide: ["link", "window", "zoom", "pan", "transform"] }, overlay: [] },
    });
    await twoStudies(page);
    const second = pane(page, 1);
    await expect(second.locator(".hud-prior")).toBeVisible();
    await expect(second.locator(".hud-registration")).toBeVisible();
    await expect(second.locator(".hud-link")).toBeVisible();
    await second.locator(".hud-link").click({ force: true }); // it says itself that it is disabled
    await page.waitForTimeout(200);
    await expect(page.locator(".vp-ctx-menu")).toHaveCount(0);
    await expect(second.locator(".hud-link")).not.toHaveAttribute("title", /click/);
    await configure(page, { overlay: null });
    for (const [value, text] of [
      [".hud-windowlevel", /WL/],
      [".hud-zoom", /%/],
    ]) {
      await expect(second.locator(value)).toHaveText(text);
      await second.locator(value).click({ force: true });
      await page.waitForTimeout(200);
      await expect(page.locator(".vp-ctx-menu")).toHaveCount(0);
    }
    await configure(page, { tools: { hide: [] } });
    await second.locator(".hud-link").click();
    await expect(page.locator(".vp-ctx-menu").first()).toBeVisible();
  });

  test("an image that wasn't compressed with loss says nothing of it", async ({ page }) => {
    await open(page);
    await expect(pane(page).locator(".hud-lossy")).toBeHidden();
    expect(await pane(page).evaluate((el) => el.innerText)).not.toMatch(/loss/i);
  });
});

test.describe("config, put back", () => {
  test("null puts the viewer's own back while it runs", async ({ page }) => {
    await hostPage(page);
    await page.evaluate((studyUid) => window.__host.open({ studyUid }), FIRST);
    await expectPaneImage(page);
    await openStack(page);
    const seen = () =>
      page.evaluate(() => {
        const root = document.querySelector("#viewer");
        const of = (selector) => [...root.querySelectorAll(selector)];
        return {
          bar: of("#patient-info-meta .meta-value").map((el) => el.textContent),
          corners: of(".viewport-hud").map((el) => `${el.className}: ${[...el.children].map((c) => c.className)}`),
          hidden: of("[data-dv-off]").length,
          text: getComputedStyle(root.querySelector(".navbar")).backgroundColor,
          windows: globalThis.DV.viewerConfig.windowPresets("CT"),
          titles: of("#patient-info-bar [title]").map((el) => el.title),
          notice: root.querySelector("#local-topbar-notice").textContent,
        };
      });
    const own = await seen();
    await configure(page, {
      patientBar: ["name"],
      overlay: [{ corner: "bl", fields: ["series", "patientId"] }],
      windowPresets: { CT: [{ name: "One", center: 1, width: 2 }] },
      dateFormat: "MM/DD/YYYY",
      theme: { bar: "rgb(1, 2, 3)" },
      tools: { hide: ["zoom"] },
      shortcuts: { "tool-pan": "J" },
      allow: { save: false },
      panels: { hide: ["findings"] },
    });
    expect(await seen()).not.toEqual(own);
    await configure(page, {
      patientBar: null,
      overlay: null,
      windowPresets: null,
      dateFormat: null,
      theme: { bar: null },
      tools: { hide: null },
      shortcuts: null,
      allow: { save: null },
      panels: null,
    });
    expect(await seen()).toEqual(own);
    await page.keyboard.press("p");
    expect(await mode(page)).toBe("pan");
  });

  test("theme: text that can't be seen is refused, and the name stays readable", async ({ page }) => {
    const lines = warnings(page);
    await open(page, { config: { theme: { text: "rgba(0, 0, 0, 0)", bar: "rgb(9, 9, 9)" } } });
    const color = () =>
      $(page, "#patient-info-meta .meta-value").first().evaluate((el) => getComputedStyle(el).color);
    expect(await color()).not.toBe("rgba(0, 0, 0, 0)");
    expect(lines.join("\n")).toContain("can't be seen");
    await configure(page, { theme: { text: "#090909" } });
    expect(await color()).not.toBe("rgb(9, 9, 9)");
    await expect.poll(() => lines.join("\n")).toContain("theme.text");
  });

  for (const token of ["text", "textMuted"]) {
    test(`theme: a refused ${token} doesn't leave the viewer's own on a bar of its colour`, async ({ page }) => {
      await open(page);
      const colours = () =>
        $(page, ".dv-viewer").first().evaluate((el, name) => {
          const probe = el.appendChild(document.createElement("i"));
          const of = (variable) => ((probe.style.color = `var(${variable})`), getComputedStyle(probe).color);
          const found = { text: of(name), bar: of("--navbar-bg"), background: of("--bg-dark") };
          probe.remove();
          return found;
        }, token === "text" ? "--text-light" : "--text-muted");
      const own = await colours();
      await configure(page, { theme: { [token]: own.background, bar: own.text } });
      expect(await colours()).toEqual(own);
    });
  }

  test("a right drag that ends outside the pane doesn't take the next menu", async ({ page }) => {
    await open(page, { config: { tools: { mouse: { right: "zoom" } } } });
    // A system that asks for the menu at the release, which is not over the pane.
    await page.evaluate(() =>
      document.addEventListener("contextmenu", (event) => event.isTrusted && event.stopImmediatePropagation(), true),
    );
    const box = await area(page).boundingBox();
    await page.mouse.move(box.x + 200, box.y + 200);
    await page.mouse.down({ button: "right" });
    await page.mouse.move(box.x + 200, box.y - 20, { steps: 4 });
    await page.mouse.up({ button: "right" });
    // The keyboard's menu key, which has no press of a button.
    await area(page).dispatchEvent("contextmenu", { clientX: box.x + 200, clientY: box.y + 200, button: 0 });
    await expect(page.locator(".vp-ctx-menu").first()).toBeVisible();
  });
});

test("saveCurrentAs: no organisation's protocol without a store of the host's", async ({ page }) => {
  await open(page);
  const said = () =>
    page.evaluate(() =>
      window.__host.session.hanging.saveCurrentAs({ name: "A", scope: "org" }).then(() => "saved", (e) => e.message),
    );
  expect(await said()).toContain("protocol store");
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

  test("allow.editOrgProtocols switched off with the Save dialog open: the choice goes, the reader is told", async ({
    page,
  }) => {
    await openWithProtocols(page);
    await choose(page, "Save current layout as my protocol");
    await page.locator("#hp-save-name").fill("Mine after all");
    await page.locator("#hp-save-scope").selectOption("org");
    await configure(page, { allow: { editOrgProtocols: false } });
    await expect(page.locator("#hp-save-scope")).toHaveCount(0);
    await expect(page.locator(".hp-save-error")).toContainText("organisation's protocols can't be made");
    await expect(page.locator("#hp-save-name")).toHaveValue("Mine after all");
    expect(await calls(page)).toEqual([]);
    await page.locator(".hp-save-ok").click();
    await expect(page.locator("#hp-save-modal")).toHaveCount(0);
    expect(await calls(page)).toMatchObject([["create", { name: "Mine after all", scope: "personal" }]]);
  });

  test("... with Manage open: the organisation's go, and a change begun isn't sent", async ({ page }) => {
    await openWithProtocols(page);
    await choose(page, "Manage my protocols");
    const org = page.locator('[data-protocol-id="o1"].hp-manage-row');
    await org.locator(".hp-manage-rename").click();
    await org.locator(".hp-manage-name-input").fill("Another");
    await configure(page, { allow: { editOrgProtocols: false } });
    await expect(org).toHaveCount(0);
    await expect(page.locator(".hp-manage-error")).toContainText("organisation's protocols can't be");
    await expect(page.locator('[data-protocol-id="p1"].hp-manage-row')).toBeVisible();
    expect(await calls(page)).toEqual([]);
    await configure(page, { allow: { editOrgProtocols: true } });
    await expect(org).toBeVisible();
  });

  test("saveCurrentAs refuses what it can't store as asked", async ({ page }) => {
    await openWithProtocols(page, { allow: { editOrgProtocols: false } });
    const save = (given) =>
      page.evaluate((g) => window.__host.session.hanging.saveCurrentAs(g).then(() => "saved", (e) => e.message), given);
    expect(await save({ name: "A", scope: "org" })).toContain("organisation's protocols can't be made");
    expect(await save({ name: "A", scope: "everyone" })).toContain("scope");
    expect(await save({ name: "A", match: { modalities: "CT" } })).toContain("match.modalities");
    expect(await save({ name: "A", match: { words: ["x"] } })).toContain("match");
    expect(await save({ name: "A", match: ["CT"] })).toContain("match");
    expect(await calls(page)).toEqual([]);
    expect(await save({ name: "A", match: { modalities: ["CT"] } })).toBe("saved");
    expect(await calls(page)).toMatchObject([["create", { scope: "personal", match: { modalities: ["CT"] } }]]);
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
    await twoStudies(page);
    const entry = (text) => registrationEntry(page, text);
    await expect(await entry("Save registration to study")).toHaveCount(0);
    await (await entry("Re-sync here")).click();
    await page.waitForTimeout(500);
    expect(await page.evaluate(() => window.__calls)).toEqual([]);
    await configure(page, { allow: { registrationStore: true } });
    await expect(await entry("Save registration to study")).toBeVisible();
    await (await entry("Re-sync here")).click();
    await expect.poll(() => page.evaluate(() => window.__calls.includes("put"))).toBe(true);
  });

  test("registrations: what the reader does in the pane's menu reaches the host's store", async ({ page }) => {
    await hostPage(page);
    await page.evaluate((studyUid) => {
      window.__calls = [];
      const note = (name) => async (given) => void window.__calls.push([name, given.id || given]);
      const registrations = { list: async () => [], put: note("put"), remove: note("remove"), storeToStudy: note("store") };
      return window.__host.open({ studyUid, stores: { registrations } });
    }, FIRST);
    await twoStudies(page);
    const calls = () => page.evaluate(() => window.__calls.splice(0));
    await (await registrationEntry(page, "Re-sync here")).click();
    let id;
    await expect.poll(async () => ([[, id] = []] = (await calls()).filter(([name]) => name === "put")) && !!id).toBe(true);
    await (await registrationEntry(page, "Save registration to study")).click();
    await expect($(page, "#status-text")).toContainText("Saving the registration to the study");
    expect(await calls()).toEqual([["store", id]]);
    await (await registrationEntry(page, "Reset registration")).click();
    await expect.poll(calls).toContainEqual(["remove", id]);
  });

  test("registrations: one made while switched off is not written over the host's: theirs is shown", async ({ page }) => {
    await hostPage(page);
    await page.evaluate((studyUid) => {
      const db = (window.__db = new Map());
      window.__calls = [];
      const check = ({ id, version }) => {
        const held = db.get(id);
        if (held && held.version !== version) throw { status: 409, registration: held };
      };
      const registrations = {
        list: async () => [...db.values()],
        put: async (record) => {
          window.__calls.push(["put", record.id, record.version]);
          check(record);
          const saved = { ...record, version: (record.version || 0) + 1 };
          db.set(record.id, saved);
          return saved;
        },
        remove: async (id, version) => {
          window.__calls.push(["remove", id, version]);
          check({ id, version });
          db.delete(id);
        },
      };
      return window.__host.open({ studyUid, stores: { registrations } });
    }, FIRST);
    await twoStudies(page);
    const calls = () => page.evaluate(() => window.__calls.splice(0));
    const resync = async () => (await registrationEntry(page, "Re-sync here")).click();
    await resync();
    let id;
    await expect.poll(async () => ([[, id] = []] = await calls()) && !!id).toBe(true);
    await resync();
    await expect.poll(calls).toEqual([["put", id, 1]]);
    await configure(page, { allow: { registrationStore: false } });
    await resync();
    await configure(page, { allow: { registrationStore: true } });
    await resync();
    await expect($(page, "#status-text")).toContainText("Another registration of these series is stored already");
    expect(await calls()).toEqual([]);
    await resync();
    await expect.poll(calls).toEqual([["put", id, 2]]);
    await (await registrationEntry(page, "Reset registration")).click();
    await expect.poll(calls).toContainEqual(["remove", id, 3]);
    expect(await page.evaluate(() => window.__db.size)).toBe(0);
  });

  test("registrations: the host's list is asked for when its store is switched on", async ({ page }) => {
    await hostPage(page);
    await page.evaluate((studyUid) => {
      window.__lists = 0;
      const none = async () => {};
      const list = async () => {
        window.__lists += 1;
        return [];
      };
      const stores = { registrations: { list, put: none, remove: none } };
      return window.__host.open({ studyUid, stores, config: { allow: { registrationStore: false } } });
    }, FIRST);
    await twoStudies(page);
    await page.waitForTimeout(300);
    expect(await page.evaluate(() => window.__lists)).toBe(0);
    await configure(page, { allow: { registrationStore: true } });
    await expect.poll(() => page.evaluate(() => window.__lists)).toBe(1);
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
    await expect($(page, ".object-list .ol-body").first()).toBeVisible();
    await $(page, ".ol-head").first().click();
    expect(await page.evaluate(() => window.__saved)).toEqual([{ sidebarTab: "series" }]);
    expect(await page.evaluate(() => localStorage.getItem("dv-viewer-sidebar-tab"))).toBe(null);
  });

  test("preferences: the look of segments and the brush travel too, also from an answer that comes late or anew", async ({ page }) => {
    await hostPage(page);
    await page.evaluate((studyUid) => {
      window.__saved = [];
      window.__stored = { segmentLook: { mode: "outline", width: 4, opacity: 0.2 }, brush: { size: 0.2, ball: true, spread: 0.5, through: false } };
      const preferences = {
        load: () => new Promise((resolve) => { window.__answer = () => resolve(window.__stored); }),
        save: async (partial) => void window.__saved.push(partial),
        onChange: (listener) => ((window.__changed = listener), () => {}),
      };
      return window.__host.open({ studyUid, stores: { preferences } });
    }, FIRST);
    await expectPaneImage(page);
    const look = () => page.evaluate(() => ({ ...DV.segmentations.style, size: DV.segmentationEditor.tool.size, ball: DV.segmentationEditor.tool.ball }));
    expect(await look()).toMatchObject({ mode: "both", size: 0.04 });
    await page.evaluate(() => window.__answer());
    await expect.poll(look).toEqual({ mode: "outline", width: 4, opacity: 0.2, size: 0.2, ball: true });

    await page.evaluate(() => DV.segmentations.setStyle({ width: 1 }));
    expect(await page.evaluate(() => window.__saved)).toEqual([{ segmentLook: { mode: "outline", width: 1, opacity: 0.2 } }]);
    expect(await page.evaluate(() => localStorage.getItem("dv-viewer-segments"))).toBe(null);

    await page.evaluate(() => {
      window.__stored = { brush: { size: 0.1, ball: false, spread: 0.5, through: false } };
      window.__changed();
      window.__answer();
    });
    await expect.poll(look).toEqual({ mode: "outline", width: 1, opacity: 0.2, size: 0.1, ball: false });

    // The rules of the text on the images among them: the host's page is told, of other rules only.
    await page.evaluate(() => {
      window.__told = [];
      window.__host.session.on("overlay-rules-changed", ({ scope, source, set }) => window.__told.push([scope, source, set.rules.length]));
      window.__stored = { overlays: { version: 1, rules: [{ id: "r", match: {}, corners: { tr: [[{ text: "from the host" }]] } }] } };
      for (let i = 0; i < 2; i += 1) (window.__changed(), window.__answer());
    });
    await expect(page.locator("#viewer .viewport-pane").first().locator(".viewport-hud-top-right")).toContainText("from the host");
    expect(await page.evaluate(() => window.__told)).toEqual([["personal", "store", 1]]);
  });

  test("preferences: the reader is told when they can't be saved", async ({ page }) => {
    await hostPage(page);
    await page.evaluate((studyUid) => {
      const preferences = { load: async () => null, save: async () => { throw new Error("full"); } };
      return window.__host.open({ studyUid, stores: { preferences } });
    }, FIRST);
    await expectPaneImage(page);
    await $(page, ".object-list .ol-head").first().click();
    await expect($(page, "#status-text")).toHaveText("Your settings could not be saved. They count until the viewer is closed.");
  });

  test("settings as a file: exported, and imported in another browser", async ({ page, browser }, testInfo) => {
    await open(page);
    await page.evaluate(async () => {
      DV.segmentations.setStyle({ mode: "fill", opacity: 0.7 });
      await window.__host.session.hanging.saveCurrentAs({ name: "Mine", match: { modalities: ["CT"] } });
    });
    await $(page, ".object-list .ol-head").first().click();
    await $(page, "#btn-info-select > button").click();
    const waiting = page.waitForEvent("download");
    await $(page, "#btn-settings-export").click();
    const download = await waiting;
    expect(download.suggestedFilename()).toBe("viewer-settings.json");
    const file = testInfo.outputPath("viewer-settings.json");
    await download.saveAs(file);
    await expect($(page, "#status-text")).toHaveText("Your settings were exported: viewer-settings.json");

    const context = await browser.newContext({ baseURL: testInfo.project.use.baseURL });
    const other = await context.newPage();
    await open(other);
    await expect($(other, ".object-list .ol-body").first()).toBeHidden();
    await $(other, "#btn-info-select > button").click();
    const choosing = other.waitForEvent("filechooser");
    await $(other, "#btn-settings-import").click();
    await (await choosing).setFiles(file);
    await expect($(other, "#status-text")).toHaveText("Your settings were imported. 1 hanging protocol was added.");
    expect(await other.evaluate(() => [DV.segmentations.style, window.__host.session.hanging.list().map((p) => p.name)])).toEqual([{ mode: "fill", width: 2, opacity: 0.7 }, ["Mine"]]);

    await expect($(other, ".object-list .ol-body").first()).toBeVisible(); // as in the file
    await configure(other, { tools: { hide: ["settings"] } });
    await expect($(other, "#btn-settings-import")).toBeHidden();
    await context.close();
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

  test("identity: a host that fails never puts a name of this browser on the work", async ({ page }) => {
    await hostPage(page);
    await page.evaluate((studyUid) => {
      localStorage.setItem("dv-identity-name", "Earlier Person");
      window.__names = [];
      const sink = {
        kind: "host",
        capabilities: new Set(["kos"]),
        store: async (objects) => {
          window.__names.push(...objects.map((o) => JSON.stringify(o)));
          return { stored: objects.map((o) => o.sopInstanceUid), failed: [] };
        },
      };
      const current = async () => {
        throw new Error("no server");
      };
      window.__options = { studyUid, sink, stores: { identity: { current } } };
      return window.__host.open(window.__options);
    }, FIRST);
    await expectImage(page);
    await openStack(page);
    await page.keyboard.press("k");
    await $(page, "#dv-btn-save").click();
    await expect($(page, "#dv-identity-modal")).toBeVisible();
    await expect($(page, "#dv-identity-note")).toContainText("did not say who you are");
    await expect($(page, "#dv-identity-name")).toHaveValue("");
    await $(page, "#dv-identity-name").fill("Ana");
    await $(page, "#dv-identity-save").click();
    await expect.poll(() => page.evaluate(() => window.__names.length)).toBe(1);
    expect((await page.evaluate(() => window.__names)).join()).not.toContain("Earlier");
    await expect($(page, "#dv-save-name")).toContainText("Ana");
    expect(await page.evaluate(() => localStorage.getItem("dv-identity-name"))).toBe("Earlier Person");
    // Asked again in the next session.
    await page.evaluate(async () => {
      await window.__host.session.close();
      await window.__host.open(window.__options);
    });
    await expectImage(page);
    expect(await page.evaluate(() => globalThis.DV.DcmnormViewer.identity().current())).toBe(null);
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
    await $(page, ".ol-head").first().click();
    await expect($(page, ".object-list .ol-body").first()).toBeVisible();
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

  test("a host's own reporting is in the place of the viewer's", async ({ page }) => {
    await hostPage(page);
    for (const reporting of [undefined, {}]) {
      await page.evaluate(
        (given) => window.__host.open({ studyUid: given.studyUid, plugins: given.reporting && { reporting: given.reporting } }),
        { studyUid: FIRST, reporting },
      );
      const tab = $(page, "#sidebar-tab-report");
      if (reporting) await expect(tab).toBeHidden();
      else await expect(tab).toBeVisible();
      await page.evaluate(() => window.__host.session.close());
    }
  });
});

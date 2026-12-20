const { test, expect } = require("./fixtures");
const { hostPage, expectImage } = require("./host-page");

// Keys, focus and drops on a host's page that has controls of its own beside the viewer: what is theirs stays theirs.

const CONTROLS = ["#host-text", "#host-button", "#host-list", "#host-field", "#host-edit"];

async function controlsPage(page) {
  await hostPage(page, {
    head: '<link rel="stylesheet" href="layout.css"><script src="field.js" defer></script>',
    body:
      '<div id="bar"><input id="host-text"><button id="host-button">Go</button>' +
      '<div id="host-list" role="listbox" tabindex="0">A list</div><host-field id="host-field"></host-field>' +
      '<div id="host-edit" contenteditable="true">Notes</div></div><div id="viewer"></div>',
    assets: {
      "layout.css":
        "body { display: flex; flex-direction: column; } #bar { display: flex; height: 40px; } #viewer { flex: 1; min-height: 0; }",
      // A web component with a field of its own: at the document its events come from the component.
      "field.js": `customElements.define("host-field", class extends HTMLElement {
        connectedCallback() { this.attachShadow({ mode: "open" }).innerHTML = "<input>"; }
        focus() { this.shadowRoot.querySelector("input").focus(); }
      });`,
    },
  });
  await page.evaluate(() => {
    window.__keys = [];
    window.addEventListener("keydown", (event) =>
      window.__keys.push(`${event.key}${event.defaultPrevented ? " taken" : ""}`),
    );
  });
}

const focusOn = (page, selector) =>
  page.evaluate((s) => {
    document.activeElement.blur();
    if (s) document.querySelector(s).focus();
  }, selector);
const keysOf = (page) => page.evaluate(() => window.__keys.splice(0));
const stateOf = (page) =>
  page.evaluate(() => {
    const c = globalThis.DV.viewportGrid.activeController;
    const { windowCenter, windowWidth } = c.viewerImageState;
    return JSON.stringify([
      c.viewerToolMode,
      c.measureOverlay && c.measureOverlay.tool,
      c.getSelectedImageInstance().sopInstanceUID,
      windowCenter,
      windowWidth,
    ]);
  });

test("a key typed in the host's own controls does nothing in the viewer", async ({ page }) => {
  test.setTimeout(90000);
  await controlsPage(page);
  await page.evaluate(() => window.__host.open());
  await expectImage(page);
  const before = await stateOf(page);
  for (const control of CONTROLS) {
    await focusOn(page, control);
    for (const key of ["w", "ArrowDown", "m", "3"]) await page.keyboard.press(key);
    expect({ control, state: await stateOf(page) }).toEqual({ control, state: before });
    expect({ control, keys: await keysOf(page) }).toEqual({ control, keys: ["w", "ArrowDown", "m", "3"] });
  }
  // With the focus nowhere, and in the viewer, they are the viewer's.
  await focusOn(page, "");
  await page.keyboard.press("w");
  await expect
    .poll(() => page.evaluate(() => globalThis.DV.viewportGrid.activeController.viewerToolMode))
    .toBe("window");
  await page.locator("#viewer #btn-tool-pan").focus();
  await page.keyboard.press("ArrowDown");
  expect(await keysOf(page)).toEqual(["w taken", "ArrowDown taken"]);
  expect(await stateOf(page)).not.toBe(before);
});

// The focus stays on the host's control until something in the viewer is pressed, with no blur between.
for (const control of CONTROLS) {
  test(`after a click on an image the keys are the viewer's, ${control} had the focus`, async ({ page }) => {
    await controlsPage(page);
    await page.evaluate(() => window.__host.open());
    await expectImage(page);
    const before = await stateOf(page);
    await focusOn(page, control);
    await page.keyboard.press("w");
    expect(await stateOf(page)).toBe(before);
    expect(await keysOf(page)).toEqual(["w"]);
    const text = await page.locator(control).evaluate((el) => el.value ?? el.textContent);
    const area = await page.locator("#viewer .viewport-pane .viewport-area").first().boundingBox();
    await page.mouse.click(area.x + area.width / 2, area.y + area.height / 2);
    await page.keyboard.press("w");
    await expect
      .poll(() => page.evaluate(() => globalThis.DV.viewportGrid.activeController.viewerToolMode))
      .toBe("window");
    await page.keyboard.press("ArrowDown");
    expect(await keysOf(page)).toEqual(["w taken", "ArrowDown taken"]);
    expect(await page.locator(control).evaluate((el) => el.value ?? el.textContent)).toBe(text);
    // Back in the host's control, they are its own again.
    const now = await stateOf(page);
    await page.locator(control).click();
    await page.keyboard.press("m");
    expect(await stateOf(page)).toBe(now);
    expect(await keysOf(page)).toEqual(["m"]);
  });
}

test("a press in the viewer takes the focus from an element around it, and scrolls nothing", async ({ page }) => {
  await hostPage(page, {
    head: '<link rel="stylesheet" href="layout.css">',
    body: '<main tabindex="-1"><div id="viewer"></div><p id="below">Below</p></main>',
    assets: { "layout.css": "#viewer { height: 1200px; }" },
  });
  await page.evaluate(() => window.__host.open());
  await expectImage(page);
  const mode = () => page.evaluate(() => globalThis.DV.viewportGrid.activeController.viewerToolMode);
  await page.evaluate(() => {
    document.querySelector("main").focus();
    window.scrollTo(0, 150);
  });
  const press = (x, y) => page.locator("#viewer .viewport-pane .viewport-area").first().click({ position: { x, y } });
  await press(300, 200);
  await page.keyboard.press("w");
  await expect.poll(mode).toBe("window");
  expect(await page.evaluate(() => window.scrollY)).toBe(150);
  // No ring is drawn around the viewer, and Tab goes on to what is in it.
  expect(await page.evaluate(() => getComputedStyle(document.activeElement).outlineStyle)).toBe("none");
  await page.keyboard.press("Tab");
  expect(
    await page.evaluate(() => {
      const { root } = globalThis.DV;
      return document.activeElement !== root && root.contains(document.activeElement);
    }),
  ).toBe(true);
  // A field of the viewer keeps the focus that a press gives it.
  await page.evaluate(() => document.querySelector("main").focus());
  await page.keyboard.press("t");
  expect(await mode()).toBe("window");
  await press(300, 200);
  await page.keyboard.press("t");
  await press(200, 250);
  await page.keyboard.type("wm");
  await expect(page.locator("#viewer .viewer-measure-text-input")).toHaveValue("wm");
});

test("Escape in a host's field leaves the viewer's menus open", async ({ page }) => {
  await page.setViewportSize({ width: 820, height: 800 });
  await controlsPage(page);
  await page.evaluate(() => window.__host.open());
  await expectImage(page);
  const panel = page.locator("#viewer #toolbar-more-panel");
  await page.locator("#viewer #btn-toolbar-more").click();
  await expect(panel).toBeVisible();
  await focusOn(page, "#host-field");
  await page.keyboard.press("Escape");
  await expect(panel).toBeVisible();
  await focusOn(page, "");
  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();
});

test("a dialog of the viewer doesn't take the focus or the keys of a host's field", async ({ page }) => {
  test.setTimeout(90000);
  await controlsPage(page);
  await page.evaluate(() => window.__host.open());
  await expectImage(page);
  await page
    .locator("#viewer .thumb-item", { has: page.locator(".thumb-title", { hasText: /^Series 2$/ }) })
    .first()
    .click();
  await expect
    .poll(() =>
      page.evaluate(() => {
        const { DV, DVMovieSave } = globalThis;
        return (
          DV.viewportGrid.activeController.isImageSelectionActive() &&
          DVMovieSave.canSave(DV.viewportGrid.activeController)
        );
      }),
    )
    .toBe(true);
  for (const open of ["manage", "movie"]) {
    if (open === "manage")
      await page.evaluate(() =>
        globalThis.DVHangingDialogs.openManage({ store: globalThis.DVHangingProtocols.createStore() }),
      );
    else await page.evaluate(() => globalThis.DVMovieSave.open(globalThis.DV.viewportGrid.activeController));
    const dialog = page.locator("#viewer .modal.in");
    await expect(dialog).toBeVisible();
    await page.locator("#host-text").fill("");
    await page.locator("#host-text").focus();
    await keysOf(page);
    await page.keyboard.type("wm3");
    await expect(page.locator("#host-text")).toHaveValue("wm3");
    expect(await keysOf(page)).toEqual(["w", "m", "3"]);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeVisible();
    await focusOn(page, "");
    await dialog.evaluate((el) => globalThis.DV.$(el).modal("hide"));
    await expect(dialog).toHaveCount(0);
    await keysOf(page);
  }
});

// An open study whose active pane has a series that can be saved as a movie. Dialogs don't move: no transition ends by itself.
async function movingPage(page) {
  await controlsPage(page);
  await page.evaluate(() => {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync("#viewer .modal .modal-dialog { transition: none !important; }");
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
  });
  await page.evaluate(() => window.__host.open());
  await expectImage(page);
  await page
    .locator("#viewer .thumb-item", { has: page.locator(".thumb-title", { hasText: /^Series 2$/ }) })
    .first()
    .click();
  await expect
    .poll(() =>
      page.evaluate(() => {
        const { activeController: c } = globalThis.DV.viewportGrid;
        return c.isImageSelectionActive() && globalThis.DVMovieSave.canSave(c);
      }),
    )
    .toBe(true);
}

// The dialog has gone out, and its element off the page.
const expectGone = (page) =>
  expect(page.locator("#hp-manage-modal, #hp-save-modal, #movie-save-modal")).toHaveCount(0);

// A dialog comes in with a transition. Here it ends when the test says so: end() -> the dialog has sent "shown".
async function heldDialog(page, which) {
  await page.evaluate((name) => {
    const { DV, DVHangingDialogs, DVHangingProtocols, DVMovieSave } = globalThis;
    const { emulateTransitionEnd } = DV.$.fn;
    DV.$.fn.emulateTransitionEnd = function (ms) {
      return this.is(".modal-dialog") ? this : emulateTransitionEnd.call(this, ms);
    };
    const controller = DV.viewportGrid.activeController;
    if (name === "manage") DVHangingDialogs.openManage({ store: DVHangingProtocols.createStore() });
    else if (name === "save") [...document.querySelectorAll("#protocol-select-menu a")].find((a) => /^Save current/.test(a.textContent)).click();
    else DVMovieSave.open(controller);
  }, which);
  const dialog = page.locator("#viewer .modal.in");
  await expect(dialog, which).toBeVisible();
  const end = () =>
    dialog.evaluate(
      (el) =>
        new Promise((resolve) => {
          globalThis.DV.$(el).one("shown.bs.modal", () => setTimeout(resolve));
          globalThis.DV.$(el).find(".modal-dialog").trigger(globalThis.DV.$.support.transition.end);
        }),
    );
  return { dialog, end };
}

test("the focus stays in a host's field that was gone to while a dialog of the viewer came in", async ({ page }) => {
  test.setTimeout(90000);
  await movingPage(page);
  for (const which of ["manage", "save", "movie"]) {
    for (const field of ["#host-text", "#host-field"]) {
      const { dialog, end } = await heldDialog(page, which);
      await page.locator("#host-text").fill("");
      await focusOn(page, field);
      await end();
      await keysOf(page);
      await page.keyboard.type("wm");
      expect(await keysOf(page), which).toEqual(["w", "m"]);
      if (field === "#host-text") await expect(page.locator(field)).toHaveValue("wm");
      await page.keyboard.press("Escape");
      await expect(dialog).toBeVisible();
      await dialog.evaluate((el) => globalThis.DV.$(el).modal("hide"));
      await expectGone(page);
    }
  }
});

test("a dialog of the viewer has the focus from its opening on, whatever had it before", async ({ page }) => {
  test.setTimeout(90000);
  await movingPage(page);
  const has = (selector) => page.evaluate((s) => !!document.activeElement.closest(s), selector);
  for (const [which, at] of [["manage", "#hp-manage-modal"], ["save", "#hp-save-name"], ["movie", "#movie-save-rate"]]) {
    for (const before of ["#host-button", "#host-field", ""]) {
      await focusOn(page, before);
      const { end } = await heldDialog(page, which);
      await expect.poll(() => has("#viewer .modal.in")).toBe(true);
      await end();
      expect(await has(`#viewer ${at}`), `${which}, from ${before || "the page"}`).toBe(true);
      await page.keyboard.press("Escape");
      await expectGone(page);
    }
  }
});

// The viewer inside a web component: at the document, the component has the focus, whatever in it has.
async function insidePage(page, consoleErrors) {
  consoleErrors.allow(/dcmnorm-icon/); // the start screen's picture, which a web component does not get
  await hostPage(page, {
    head: '<link rel="stylesheet" href="box.css">',
    body: '<input id="host-text"><div id="component"></div>',
    assets: { "box.css": "#component { height: 700px; }" },
  });
  await page.evaluate(async () => {
    const { mount } = await import(window.__host.module);
    const inside = document.createElement("div");
    inside.style.height = "700px";
    document.getElementById("component").attachShadow({ mode: "open" }).append(inside);
    await mount(inside, { provider: await window.__host.provider() });
  });
  await page
    .locator("#component .thumb-item", { has: page.locator(".thumb-title", { hasText: /^Series 2$/ }) })
    .first()
    .click();
  await expect
    .poll(() =>
      page.evaluate(() => {
        const { activeController: c } = globalThis.DV.viewportGrid;
        return c.isImageSelectionActive() && globalThis.DVMovieSave.canSave(c);
      }),
    )
    .toBe(true);
}
// The id of what has the focus, in the component too.
const focusedId = (page) =>
  page.evaluate(() => {
    let el = document.activeElement;
    while (el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
    return el.id;
  });

test("a viewer in a web component: Save layout and Save Movie open with the focus in their field", async ({ page, consoleErrors }) => {
  test.setTimeout(90000);
  await insidePage(page, consoleErrors);
  for (const [which, field] of [["save", "hp-save-name"], ["movie", "movie-save-rate"]]) {
    for (const before of ["#host-text", ""]) {
      await focusOn(page, before);
      await page.evaluate((name) => {
        const { DV, DVMovieSave } = globalThis;
        if (name === "movie") DVMovieSave.open(DV.viewportGrid.activeController);
        else [...DV.root.querySelectorAll("#protocol-select-menu a")].find((a) => /^Save current/.test(a.textContent)).click();
      }, which);
      await expect.poll(() => focusedId(page), `${which}, from ${before || "nothing"}`).toBe(field);
      await page.keyboard.press("Escape");
      await expectGone(page);
    }
  }
});

test("a viewer in a web component: Save Movie gives the focus back to what had it", async ({ page, consoleErrors }) => {
  await insidePage(page, consoleErrors);
  await page.evaluate(() => {
    const { DV, DVMovieSave } = globalThis;
    DV.byId("btn-multiframe-play").focus();
    DVMovieSave.open(DV.viewportGrid.activeController);
  });
  await expect.poll(() => focusedId(page)).not.toBe("btn-multiframe-play");
  await expect(page.locator("#movie-save-modal.in")).toBeVisible();
  await page.keyboard.press("Escape");
  await expectGone(page);
  expect(await focusedId(page)).toBe("btn-multiframe-play");
});

test("a viewer in a web component: a rate that is typed while the frames play stays", async ({ page, consoleErrors }) => {
  await insidePage(page, consoleErrors);
  const field = page.locator("#component #multiframe-fps");
  await field.focus();
  await page.evaluate(() => {
    const { DV } = globalThis;
    DV.byId("multiframe-fps").value = "7";
    DV.viewportGrid.activeController.updateMultiframeControls(); // as for each frame that plays
  });
  await expect(field).toHaveValue("7");
});

test("a viewer in a web component: the arrows go through a pane's menu", async ({ page, consoleErrors }) => {
  await insidePage(page, consoleErrors);
  await page.locator("#component .viewport-pane .viewport-area").first().click({ button: "right" });
  await expect(page.locator("#component .vp-ctx-menu").first()).toBeVisible();
  const at = () =>
    page.evaluate(() => {
      const { activeElement } = document.getElementById("component").shadowRoot;
      return [...activeElement.closest(".vp-ctx-menu").querySelectorAll(".vp-ctx-item")].indexOf(activeElement);
    });
  await page.keyboard.press("Home");
  const first = await at();
  await page.keyboard.press("ArrowDown");
  const second = await at();
  await page.keyboard.press("ArrowDown");
  expect(second).toBeGreaterThan(first);
  expect(await at()).toBeGreaterThan(second);
});

test("the open screen takes drops on the viewer, and files dropped on the bare page; no other", async ({ page }) => {
  await controlsPage(page);
  await page.evaluate(() => window.__host.mount({ provider: null }).catch(() => null));
  await expect(page.locator("#viewer #local-start")).toBeVisible();
  const taken = await page.evaluate(() => {
    const out = {};
    const drag = (what, type) => {
      const data = new DataTransfer();
      if (what === "files") data.items.add(new File(["x"], "notes.txt"));
      else data.setData("text/plain", "x");
      return new DragEvent(type, { bubbles: true, composed: true, cancelable: true, dataTransfer: data });
    };
    const places = {
      viewer: document.querySelector("#viewer .navbar"),
      field: document.querySelector("#host-text"),
      bar: document.querySelector("#bar"),
      component: document.querySelector("#host-field").shadowRoot.querySelector("input"),
      body: document.body,
      html: document.documentElement,
    };
    for (const [name, el] of Object.entries(places)) {
      for (const what of ["files", "text"]) {
        out[`${what} on ${name}`] = ["dragover", "drop"]
          .map((type) => {
            const event = drag(what, type);
            el.dispatchEvent(event);
            return event.defaultPrevented;
          })
          .join();
      }
    }
    return out;
  });
  const yes = "true,true";
  const no = "false,false";
  expect(taken).toEqual({
    "files on viewer": yes,
    "text on viewer": yes,
    "files on field": no,
    "text on field": no,
    "files on bar": no,
    "text on bar": no,
    "files on component": no,
    "text on component": no,
    "files on body": yes,
    "text on body": no,
    "files on html": yes,
    "text on html": no,
  });
});

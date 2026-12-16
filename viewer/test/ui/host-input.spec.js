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

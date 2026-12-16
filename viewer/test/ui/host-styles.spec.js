const fs = require("node:fs");
const path = require("node:path");
const { test, expect } = require("./fixtures");
const { hostPage, expectImage } = require("./host-page");

// The viewer looks the same on a host's page as on one with no styles of its own: every element of it, with its
// pseudo-elements, is compared with the host's sheet on and off (host-rules.css).

const CSS = fs.readFileSync(path.join(__dirname, "host-rules.css"), "utf8");

const PAGE = {
  head: '<link rel="stylesheet" href="layout.css"><link rel="stylesheet" href="rules.css">',
  body: '<main id="content"><div id="viewer"></div></main>',
  assets: { "layout.css": "#content { height: 100%; }", "rules.css": CSS },
};

// Until nothing in the viewer has been redrawn for a second: thumbnails, and what the study's images are read into.
const quiet = (page) =>
  page.evaluate(
    () =>
      new Promise((resolve) => {
        let timer = 0;
        const again = () => {
          clearTimeout(timer);
          timer = setTimeout(() => {
            observer.disconnect();
            resolve();
          }, 1000);
        };
        const observer = new MutationObserver(again);
        observer.observe(document.querySelector("#viewer"), { childList: true, subtree: true });
        again();
      }),
  );

// What differs between the sheet on and off: ["selector: property on -> off"], the first 40. An element that was
// redrawn between the two looks has no styles to compare: both are taken again.
async function differences(page) {
  for (;;) {
    await quiet(page);
    const result = await compare(page);
    if (!result.redrawn) return result;
  }
}

const compare = (page) =>
  page.evaluate(async () => {
    const link = document.querySelector("link[href='rules.css']");
    const elements = [...document.querySelectorAll("#viewer *")].filter(
      (el) => !/^(LINK|SCRIPT|TEMPLATE|OPTION)$/.test(el.nodeName),
    );
    const settled = async (on) => {
      link.disabled = !on;
      await new Promise((resolve) => setTimeout(resolve, 600)); // a transition the change of styles started
    };
    const look = () =>
      elements.map((el) => {
        const out = {};
        for (const pseudo of ["", "::before", "::after"]) {
          const style = getComputedStyle(el, pseudo || null);
          if (pseudo && style.content === "none") {
            out[`${pseudo} content`] = "none";
            continue;
          }
          for (const name of style) if (!name.startsWith("--")) out[`${pseudo} ${name}`] = style.getPropertyValue(name);
        }
        const { x, y, width, height } = el.getBoundingClientRect();
        out.rect = [x, y, width, height].map((v) => Math.round(v * 10) / 10).join(" ");
        return out;
      });
    await settled(true);
    const on = look();
    await settled(false);
    const off = look();
    await settled(true);
    const redrawn = elements.some((el) => !el.isConnected);
    const found = [];
    elements.forEach((el, i) => {
      const name = `${el.nodeName.toLowerCase()}${el.id ? `#${el.id}` : ""}${el.getAttribute("class") ? `.${el.getAttribute("class").trim().split(/\s+/).join(".")}` : ""}`;
      for (const key of new Set([...Object.keys(on[i]), ...Object.keys(off[i])])) {
        if (on[i][key] !== off[i][key]) found.push(`${name}${key}: ${on[i][key]} -> ${off[i][key]}`);
      }
    });
    return { redrawn, compared: elements.length, found: found.slice(0, 40) };
  });

test("a host's component library changes nothing in the viewer", async ({ page }) => {
  test.setTimeout(90000);
  await hostPage(page, PAGE);
  await page.evaluate(() => window.__host.open());
  await expectImage(page);
  // A drawn measurement, for the svg on the image, and a measuring tool's panel.
  await page.locator("#viewer #btn-tool-measure").click();
  await page.evaluate(() => {
    const { DV } = globalThis;
    const c = DV.viewportGrid.controllers[0];
    const inst = c.getSelectedImageInstance();
    DV.studyStore.getMeasurementStore().add({
      type: "length",
      studyUid: inst.studyInstanceUID,
      seriesUid: inst.seriesInstanceUID,
      sopUid: inst.sopInstanceUID,
      space: "image",
      points: [
        [4, 4],
        [20, 20],
      ],
      frameIndex: 0,
      frameCount: 1,
      modality: "CT",
      text: "",
      cal: { calibrated: true, colMm: 0.5, rowMm: 0.5, source: "PixelSpacing" },
      gsps: null,
    });
  });
  await expect(page.locator("#viewer svg.viewer-measurements text").first()).toBeVisible();
  const first = await differences(page);
  expect(first.compared).toBeGreaterThan(300);
  expect(first.found).toEqual([]);

  // The two columns of menus, and a dialog.
  await page.locator("#viewer #btn-tool-measure").click();
  await page
    .locator("#viewer .viewport-pane")
    .first()
    .click({ button: "right", position: { x: 200, y: 200 } });
  await expect(page.locator("#viewer .vp-ctx-menu").first()).toBeVisible();
  expect((await differences(page)).found).toEqual([]);
  await page.keyboard.press("Escape");
  await page.evaluate(() =>
    globalThis.DVHangingDialogs.openManage({ store: globalThis.DVHangingProtocols.createStore() }),
  );
  await expect(page.locator("#viewer .modal.in")).toBeVisible();
  expect((await differences(page)).found).toEqual([]);
});

test("a host's scrollbars are not the viewer's", async ({ playwright }) => {
  // The browser of the other tests has no scrollbars.
  const browser = await playwright.chromium.launch({ ignoreDefaultArgs: ["--hide-scrollbars"] });
  try {
    const page = await browser.newPage();
    await hostPage(page, PAGE);
    await page.evaluate(() => window.__host.open());
    await expectImage(page);
    // The list of series, longer than its place, with the sheet on and off: as wide, and the same pixels.
    await quiet(page);
    const list = page.locator("#viewer #sidebar-pane-series .card-body");
    const look = async (on) => {
      await page.evaluate((enabled) => {
        document.querySelector("link[href='rules.css']").disabled = !enabled;
      }, on);
      await list.evaluate((el) => {
        el.style.overflow = "scroll";
      });
      await page.waitForTimeout(600); // a transition the change of styles started
      const bar = await list.evaluate((el) => el.offsetWidth - el.clientWidth);
      return { bar, pixels: (await list.screenshot({ animations: "disabled" })).toString("base64") };
    };
    const off = await look(false);
    const on = await look(true);
    expect(on.bar).toBe(off.bar);
    expect(on.bar).toBeGreaterThan(0);
    expect((await look(false)).pixels === off.pixels).toBe(true);
    expect(on.pixels === off.pixels).toBe(true);
  } finally {
    await browser.close();
  }
});

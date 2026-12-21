const { test, expect } = require("./fixtures");
const { hostPage, expectImage } = require("./host-page");

// mount's `chrome: "compact"` (no top bar: its controls are at the end of the toolbar's row), the status bar that is
// always one thin row, and the host's slot in it (session.statusSlot()). docs/viewer-host-contract.md section 2.

const box = (page, selector) => page.locator(`#viewer ${selector}`).first().boundingBox();
const shellHeight = async (page) => (await box(page, ".viewer-card-viewport")).height;

// A host's own source: nothing of local files is said in the status bar.
async function openHosted(page, options = {}) {
  await page.evaluate(async (given) => {
    const { source } = await window.__host.slow("A");
    await window.__host.open({ source, ...given });
  }, options);
  await expectImage(page);
}

test.describe("compact chrome", () => {
  // Nothing open yet: the start screen is under the row, and Help and Open... on it are there to use.
  for (const width of [1280, 760]) {
    test(`the start screen leaves the toolbar's row free at ${width} px: Help and Open... can be used`, async ({ page }) => {
      await page.setViewportSize({ width, height: 800 });
      await hostPage(page);
      await page.evaluate(async () => {
        const { mount } = await import(window.__host.module);
        window.__host.session = await mount(document.getElementById("viewer"), { chrome: "compact" });
      });
      const start = page.locator("#viewer #local-start");
      await expect(start).toBeVisible();
      const row = await box(page, "#patient-info-bar");
      await expect.poll(async () => (await start.boundingBox()).y).toBeGreaterThanOrEqual(row.y + row.height - 1);
      // What is at the middle of each control that shows is the control itself, not the start screen. Help always shows;
      // Open... once files were opened (the start screen comes back over a study that could not be opened).
      await expect(page.locator("#viewer #local-help-link")).toBeVisible();
      const reachable = () => page.evaluate(() => ["local-help-link", "local-btn-open"].map((one) => {
        const el = document.querySelector(`#viewer #${one}`);
        if (!el.checkVisibility()) return `${one} hidden`;
        const r = el.getBoundingClientRect();
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return `${one} ${!!hit && el.contains(hit) ? "reachable" : "covered"}`;
      }));
      expect(await reachable()).toEqual(["local-help-link reachable", "local-btn-open hidden"]);
      await page.evaluate(() => document.querySelector("#viewer #local-btn-open").removeAttribute("hidden"));
      expect(await reachable()).toEqual(["local-help-link reachable", "local-btn-open reachable"]);
      await page.evaluate(() => window.__host.session.close());
    });
  }

  test("no top bar: notice, Save, Help and Open are on the toolbar's row, with one save control", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await hostPage(page);
    await page.evaluate(() => window.__host.open({ chrome: "compact" }));
    await expectImage(page);
    expect(await page.evaluate(() => window.__host.session.features)).toEqual(expect.arrayContaining(["compact-chrome", "status-slot"]));

    await expect(page.locator("#viewer .navbar")).toBeHidden();
    const bar = page.locator("#viewer #patient-info-bar");
    expect((await bar.boundingBox()).y).toBeLessThan(2); // the row is the viewer's first
    const end = bar.locator("#dv-chrome-end");
    await expect(end.locator("#local-topbar-notice")).toHaveText("Not for diagnostic use");
    await expect(end.locator("#local-topbar-notice")).toBeVisible();
    await expect(end.getByRole("link", { name: "Help" })).toBeVisible();
    await expect(end.locator("#dv-save-group")).toBeVisible();
    await expect(end.locator("#local-btn-open")).toBeVisible();
    // The brand is the top bar's, which is not there; a logo only when the host's branding gives one.
    await expect(page.locator("#viewer .dv-chrome-logo")).toHaveCount(0);
    await expect(page.locator("#viewer .dv-brand-name")).toBeHidden();

    // One row at 1280 px: nothing wraps, the row is as high as a button.
    await expect(bar).not.toHaveAttribute("data-tb-wrap", "");
    expect((await bar.boundingBox()).height).toBeLessThan(50);
    const middles = await page.evaluate(() =>
      [...document.querySelectorAll("#viewer #patient-info-bar :is(.btn, .local-topbar-help, .meta-item)")]
        .filter((el) => el.checkVisibility())
        .map((el) => {
          const r = el.getBoundingClientRect();
          return r.top + r.height / 2;
        }),
    );
    expect(Math.max(...middles) - Math.min(...middles)).toBeLessThan(3);
    // Save and Open... are icons, as the row's tools; their names stay.
    await expect(end.getByRole("button", { name: "Save", exact: true })).toBeVisible();
    await expect(end.getByRole("button", { name: "Open...", exact: true })).toBeVisible();

    // One save control: Save as DICOM is Save's menu item, which does what the button did.
    const saves = await page.evaluate(() =>
      [...document.querySelectorAll("#viewer .glyphicon-floppy-disk")].filter((el) => el.checkVisibility()).length,
    );
    expect(saves).toBe(1);
    await expect(page.locator("#viewer #btn-save-image-dicom")).toBeHidden();
    const shown = await page.evaluate(() => document.querySelector("#viewer #btn-save-image-dicom").style.display !== "none");
    await page.evaluate(() => {
      window.__clicked = 0;
      document.querySelector("#viewer #btn-save-image-dicom").addEventListener("click", (event) => {
        event.stopImmediatePropagation();
        window.__clicked++;
      }, true);
    });
    await page.locator("#viewer #dv-save-toggle").click();
    const item = page.locator("#viewer #dv-save-image");
    if (shown) {
      await expect(item).toBeVisible();
      await item.click();
      expect(await page.evaluate(() => window.__clicked)).toBe(1);
    } else {
      await expect(item).toBeHidden();
    }
    await page.evaluate(() => window.__host.session.close());
  });

  test("narrower windows: the tools go into More tools, the row's own controls stay, the images keep more room", async ({ page }) => {
    await page.setViewportSize({ width: 1024, height: 700 });
    await hostPage(page);
    const bar = page.locator("#viewer #patient-info-bar");
    const area = {};
    for (const chrome of ["full", "compact"]) {
      await page.evaluate((given) => window.__host.open({ chrome: given }), chrome);
      await expectImage(page);
      await expect(page.locator("#viewer #toolbar-more")).toBeVisible();
      area[chrome] = await shellHeight(page);
      if (chrome === "compact") {
        // Too narrow for the details and the core tools on one row: the details get theirs (ToolbarOverflow), and
        // that is still less than a top bar.
        const { x, width } = await bar.boundingBox();
        for (const id of ["#dv-btn-save", "#local-help-link", "#local-btn-open"]) {
          const control = page.locator(`#viewer ${id}`);
          await expect(control).toBeVisible();
          const r = await control.boundingBox();
          expect(r.x + r.width).toBeLessThanOrEqual(x + width);
        }
      }
      await page.evaluate(() => window.__host.session.close());
    }
    expect(area.compact).toBeGreaterThan(area.full);
  });

  test("a host's logo, small at the row's start; the default chrome keeps its top bar", async ({ page }) => {
    await hostPage(page);
    await page.evaluate(() => window.__host.open({ chrome: "compact", branding: { logoUrl: "data:image/gif;base64,R0lGODlhAQABAAAAACw=", name: "Host" } }));
    await expectImage(page);
    const logo = page.locator("#viewer #patient-info-bar > .dv-chrome-logo img");
    await expect(logo).toHaveAttribute("alt", "Host");
    expect((await logo.boundingBox()).height).toBeLessThanOrEqual(24);
    await page.evaluate(() => window.__host.session.close());

    await page.evaluate(() => window.__host.open({}));
    await expectImage(page);
    await expect(page.locator("#viewer .local-topbar")).toBeVisible();
    await expect(page.locator("#viewer .local-topbar #dv-save-group")).toBeVisible();
    await expect(page.locator("#viewer .local-topbar #local-help-link")).toBeVisible();
    await expect(page.locator("#viewer #dv-chrome-end")).toHaveCount(0);
    await page.evaluate(() => window.__host.session.close());
  });

  test("another value of chrome is a TypeError", async ({ page }) => {
    await hostPage(page);
    const error = await page.evaluate(() => window.__host.mount({ chrome: "none" }).then(() => "", (e) => `${e.name}: ${e.message}`));
    expect(error).toBe('TypeError: chrome is "full" or "compact", not "none"');
  });
});

test.describe("status bar", () => {
  test("one thin row, whatever it says: the panes don't change size as a status comes and goes", async ({ page }) => {
    await hostPage(page);
    await openHosted(page, { chrome: "compact" });
    const status = page.locator("#viewer .viewer-statusbar");
    const height = async () => (await status.boundingBox())?.height ?? 0;
    expect(await height()).toBe(30);
    const tall = await shellHeight(page);
    await page.evaluate(() => globalThis.DV.$("#status-text").text("Something to say"));
    await expect(page.locator("#viewer #status-text")).toBeVisible();
    expect(await height()).toBe(30);
    expect(await shellHeight(page)).toBe(tall);
    await page.evaluate(() => window.__host.session.close());
  });

  test("the host's slot: its controls in the status bar's row, the same element after openStudy", async ({ page }) => {
    await hostPage(page);
    await openHosted(page);
    const status = page.locator("#viewer .viewer-statusbar");
    const slot = await page.evaluate(() => {
      const button = document.createElement("button");
      button.textContent = "Next study";
      button.id = "host-next";
      window.__host.session.statusSlot().append(button);
      return window.__host.session.statusSlot() === button.parentElement;
    });
    expect(slot).toBe(true);
    await expect(status.locator("#host-next")).toBeVisible();
    const [row, button] = [await status.boundingBox(), await box(page, "#host-next")];
    expect(row.height).toBe(30);
    expect(button.y).toBeGreaterThanOrEqual(row.y);
    expect(button.y + button.height).toBeLessThanOrEqual(row.y + row.height);
    await page.evaluate(() => window.__host.session.close());
    const error = await page.evaluate(() => {
      try {
        window.__host.session.statusSlot();
        return "";
      } catch (e) {
        return e.message;
      }
    });
    expect(error).toBe("the viewer is closed");
  });
});

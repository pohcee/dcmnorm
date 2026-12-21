const { test, expect } = require("./fixtures");
const { hostPage, expectImage } = require("./host-page");

// mount's `chrome: "compact"` (no top bar: its controls are at the end of the toolbar's row), the status bar that takes no
// room while it says nothing, and the host's slot in it (session.statusSlot()). docs/viewer-host-contract.md section 2.

const box = (page, selector) => page.locator(`#viewer ${selector}`).first().boundingBox();
const shellHeight = async (page) => (await box(page, ".viewer-card-viewport")).height;

// A host's own source: nothing of local files is said in the status bar. The synthetic files have one that can't be read,
// which the status bar says (#local-files-status): files without one say nothing.
async function openHosted(page, options = {}) {
  await page.evaluate(async (given) => {
    const { source } = await window.__host.slow("A");
    await window.__host.open({ source, ...given });
  }, options);
  await expectImage(page);
  await expect(page.locator("#viewer #local-files-status")).toBeVisible();
  await page.evaluate(() => (document.querySelector("#viewer #local-files-status").hidden = true));
}

test.describe("compact chrome", () => {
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
  test("takes no room while it says nothing, and a thin row when it does", async ({ page }) => {
    await hostPage(page);
    await openHosted(page, { chrome: "compact" });
    const status = page.locator("#viewer .viewer-statusbar");
    await expect.poll(async () => (await status.boundingBox())?.height ?? 0).toBe(0);
    const tall = await shellHeight(page);

    await page.evaluate(() => globalThis.DV.$("#status-text").text("Something to say"));
    await expect.poll(async () => (await status.boundingBox())?.height ?? 0).toBe(30);
    await expect(page.locator("#viewer #status-text")).toBeVisible();
    await expect.poll(() => shellHeight(page)).toBe(tall - 30);

    await page.evaluate(() => globalThis.DV.$("#status-text").text(""));
    await expect.poll(async () => (await status.boundingBox())?.height ?? 0).toBe(0);
    await expect.poll(() => shellHeight(page)).toBe(tall);
    await page.evaluate(() => window.__host.session.close());
  });

  test("the host's slot: its controls in the status bar's row, which shows while the slot has something", async ({ page }) => {
    await hostPage(page);
    await openHosted(page);
    const status = page.locator("#viewer .viewer-statusbar");
    await expect.poll(async () => (await status.boundingBox())?.height ?? 0).toBe(0);
    await page.evaluate(() => {
      const slot = window.__host.session.statusSlot();
      const button = document.createElement("button");
      button.textContent = "Next study";
      button.id = "host-next";
      slot.append(button);
    });
    await expect(status.locator("#host-next")).toBeVisible();
    await expect.poll(async () => (await status.boundingBox())?.height ?? 0).toBe(30);
    const [row, button] = [await status.boundingBox(), await box(page, "#host-next")];
    expect(button.y).toBeGreaterThanOrEqual(row.y);
    expect(button.y + button.height).toBeLessThanOrEqual(row.y + row.height);

    await page.evaluate(() => (document.getElementById("host-next").hidden = true));
    await expect.poll(async () => (await status.boundingBox())?.height ?? 0).toBe(0);
    await page.evaluate(() => (document.getElementById("host-next").hidden = false));
    await expect.poll(async () => (await status.boundingBox())?.height ?? 0).toBe(30);
    await page.evaluate(() => window.__host.session.close());
  });
});

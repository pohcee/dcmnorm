const { test, expect } = require("./fixtures");
const { hostPage, expectImage } = require("./host-page");

// A closed session draws nothing more: not in the page, whose elements may have the viewer's ids, and not in the next
// session. The host's own source here answers when the test says so (host-page.js slow()), after the close.

// What the page has in the element a name of the viewer's would find, were it looked up in the whole page.
const OWN = `
  <div id="viewer"></div>
  <div id="patient-info-bar"><span id="patient-info-meta">own</span><span id="status-text">own</span><span id="ws-status">own</span></div>
  <div id="studies-accordion">own</div><ul id="protocol-select-menu"><li>own</li></ul>
  <div id="viewport-grid" class="viewport-grid"><div class="viewport-pane viewport-area">own</div></div>
  <div id="local-start">own</div><div id="unreadable-status">own</div><div id="cache-progress-shell">own</div>`;

const STAGES = ["connect", "metadata", "prior", "render"];

// Opens patient A over a source whose answers wait at `stage`, and closes it there.
async function closeWhile(page, stage) {
  await page.evaluate(async (held) => {
    const host = window.__host;
    host.a = await host.slow("A");
    host.a.hold(held);
    await host.mount({ source: host.a.source });
  }, stage);
  await expect.poll(() => page.evaluate(() => window.__host.a.asked.length), { timeout: 30000 }).toBeGreaterThan(0);
  await page.evaluate(() => window.__host.session.close());
}

// Lets A's answers through, and waits for what may follow of them.
async function answer(page, stage) {
  await page.evaluate((held) => window.__host.a.release(held), stage);
  await page.waitForTimeout(1500);
}

for (const stage of STAGES) {
  test(`closed before the ${stage} answer, nothing mounted: the page stays as it is`, async ({ page }) => {
    await hostPage(page, { body: OWN });
    await closeWhile(page, stage);
    await page.evaluate(() => {
      window.__records = [];
      window.__seen = new MutationObserver((records) =>
        window.__records.push(...records.map((r) => r.target.id || r.target.nodeName)),
      );
      window.__seen.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
    });
    await answer(page, stage);
    expect(await page.evaluate(() => window.__records)).toEqual([]);
    expect(
      await page.evaluate(() => [
        globalThis.DV.root,
        globalThis.DV.viewportGrid,
        globalThis.DV.studyStore,
        globalThis.DV.getStudyUid(),
      ]),
    ).toEqual([null, null, null, ""]);
  });

  test(`closed before the ${stage} answer, another patient opened: nothing of the first is in the second`, async ({
    page,
  }) => {
    await hostPage(page, { body: OWN });
    await closeWhile(page, stage);
    await page.evaluate(() => {
      // Everything there ever is in the second session.
      window.__first = [];
      const note = () => {
        const html = document.getElementById("viewer").innerHTML;
        if (/ALPHA|SYN-A|10\.1512\.[12]\b/.test(html))
          window.__first.push(html.match(/.{60}(ALPHA|SYN-A|10\.1512\.[12]\b)/)[0]);
      };
      new MutationObserver(note).observe(document.getElementById("viewer"), {
        subtree: true,
        childList: true,
        attributes: true,
        characterData: true,
      });
      return window.__host.open({ patient: "B" });
    });
    await expectImage(page);
    const meta = page.locator("#viewer #patient-info-meta");
    await expect(meta).toContainText("BRAVO");
    const shown = () =>
      page.evaluate(() => {
        const { viewportGrid, studyStore } = globalThis.DV;
        return {
          bar: document.querySelector("#viewer #patient-info-bar").innerText,
          status: document.querySelector("#viewer #status-text").textContent,
          series: document.querySelector("#viewer #studies-accordion").innerText,
          panes: viewportGrid.controllers.map((c) =>
            [c.studyEntry, c.getSelectedImageInstance()].map((x) => x && (x.sopInstanceUID || x.studyInstanceUID)),
          ),
          studies: [...studyStore.entries.keys()],
          uid: globalThis.DV.getStudyUid(),
        };
      });
    await page.waitForTimeout(500);
    const before = await shown();
    await answer(page, stage);
    expect(await shown()).toEqual(before);
    expect(await page.evaluate(() => window.__first)).toEqual([]);
    await expect(page.locator("body > #patient-info-bar #patient-info-meta")).toHaveText("own");
  });
}

test("the open screen of a closed session says nothing in the next one", async ({ page }) => {
  await hostPage(page, { body: OWN });
  await page.evaluate(async () => {
    const host = window.__host;
    let fail;
    // A source that says late that it can't be opened.
    const source = {
      wsRequest: () => new Promise(() => {}),
      on() {},
      ready: new Promise((resolve, reject) => {
        fail = reject;
      }),
    };
    host.opening = (await host.mount({ source })).opened.catch((error) => error.name);
    await host.session.close();
    await host.open({ patient: "B" });
    fail(new Error("too late"));
  });
  expect(await page.evaluate(() => window.__host.opening)).toBe("AbortError");
  await expectImage(page);
  await expect(page.locator("#viewer #local-start")).toBeHidden();
  await expect(page.locator("#viewer #status-text")).not.toContainText("too late");
});

test("closed with the Save Movie dialog open: the page gets its keys again", async ({ page }) => {
  await hostPage(page);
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
          DV.viewportGrid.controllers[0].isImageSelectionActive() && DVMovieSave.canSave(DV.viewportGrid.controllers[0])
        );
      }),
    )
    .toBe(true);
  await page.evaluate(async () => {
    globalThis.DVMovieSave.open(globalThis.DV.viewportGrid.controllers[0]);
    await window.__host.session.close();
    window.__keys = [];
    window.addEventListener("keydown", (event) => window.__keys.push(event.key));
  });
  await page.keyboard.press("a");
  expect(await page.evaluate(() => window.__keys)).toEqual(["a"]);
});

test("a host's source that is a frozen object opens", async ({ page }) => {
  await hostPage(page);
  const opened = await page.evaluate(async () => {
    const { source } = await window.__host.slow("A");
    const own = {};
    for (let o = source; o && o !== Object.prototype; o = Object.getPrototypeOf(o)) {
      for (const name of Object.getOwnPropertyNames(o)) {
        if (name in own || name === "constructor" || name === "requestLog") continue; // the built-in source's debugging
        own[name] = typeof source[name] === "function" ? source[name].bind(source) : source[name];
      }
    }
    return (await window.__host.mount({ source: Object.freeze(own) })).opened.then(Boolean, String);
  });
  expect(opened).toBe(true);
  await expectImage(page);
});

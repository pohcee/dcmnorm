const fs = require("node:fs");
const path = require("node:path");
const { test, expect } = require("./fixtures");
const { hostPage, expectImage } = require("./host-page");

// mount() (src/index.js, docs/viewer.md "Embedding"): a host's page has one empty element and calls it. The pages here
// are the host's: served from the static origin as /host.html (hostPage), never app/index.html. Their policy has no
// 'unsafe-inline', for styles either; fixtures.js fails a test on a blocked inline style or script (a console error).

test.describe("mount", () => {
  // Whose viewer it is: the top bar, the start screen and the status bar claim only what is true with a host.
  test("with a host the viewer says nothing of local files, and has the host's own line and links", async ({ page }) => {
    await hostPage(page);
    const top = page.locator("#viewer .local-topbar");
    const claims = /your computer|this computer|your browser|this browser|uploaded|Local files/i;
    const open = (branding) =>
      page.evaluate(async (given) => {
        if (window.__host.session) await window.__host.session.close();
        await window.__host.open({ branding: given });
      }, branding);
    const said = () =>
      page.evaluate(() => [...document.querySelectorAll("#viewer, #viewer [title], #viewer [aria-label]")]
        .filter((el) => el.checkVisibility())
        .map((el) => [el.innerText, el.title, el.ariaLabel].join(" "))
        .join(" "));

    await open(undefined);
    await expectImage(page);
    await expect(top.locator(".dv-brand-name")).toBeVisible();
    expect(await said()).not.toMatch(claims);
    for (const gone of [".dv-brand-subtitle", ".dv-brand-version", ".dv-pill"]) await expect(top.locator(gone).first()).toBeHidden();
    await expect(page.locator("#viewer a[data-dv-brand=home][href]")).toHaveCount(0);
    await expect(top.getByText("Help")).toBeVisible();
    await expect(page.locator("#viewer .local-start-footer")).toBeHidden();

    await open({ name: "Host View", homeUrl: "https://host.test/", subtitle: "Studies of the archive", links: true });
    await expect(top.locator(".dv-brand-subtitle")).toHaveText("Studies of the archive");
    await expect(top.locator(".dv-brand-version")).toBeVisible();
    await expect(top.getByRole("link", { name: "GitHub" })).toHaveAttribute("href", "https://github.com/pohcee/dcmnorm");
    await expect(top.locator(".dv-brand-name")).toHaveAttribute("href", "https://host.test/");
    expect(await said()).not.toMatch(claims);
    await page.evaluate(() => window.__host.session.close());
  });

  test("files that the person picks, with nothing of a host: the viewer's own line; with a host's sink, no claim", async ({ page }) => {
    await hostPage(page);
    const mounted = (options) =>
      page.evaluate(async (given) => {
        const { mount } = await import(window.__host.module);
        if (window.__host.session) await window.__host.session.close();
        const sink = given.sink && { kind: "host", capabilities: new Set(), store: async () => ({ stored: [], failed: [] }) };
        window.__host.session = await mount(document.getElementById("viewer"), { ...given, sink });
        window.__host.session.opened.catch(() => {});
      }, options);
    const line = page.locator("#viewer .dv-brand-subtitle");
    const footer = page.locator("#viewer .local-start-footer");
    await mounted({});
    await expect(line).toContainText("nothing is uploaded");
    await expect(footer).toContainText("Nothing is uploaded");
    await expect(page.locator("#viewer #ws-status")).toHaveText("Local files");
    await expect(page.locator("#viewer").getByRole("link", { name: "GitHub" })).toBeVisible();
    await mounted({ sink: true });
    await expect(page.locator("#viewer #local-start-choose")).toBeVisible();
    await expect(line).toBeHidden();
    await expect(footer).toBeHidden();
    await expect(page.locator("#viewer #ws-status")).toBeHidden();
    await page.evaluate(() => window.__host.session.close());
  });

  test("an empty div under a policy without unsafe-inline: the viewer runs and opens a study", async ({ page }) => {
    await hostPage(page);
    const got = await page.evaluate(async () => {
      const opened = await window.__host.open({ branding: { name: "Host View" } });
      return { ...opened, contract: window.__host.session.contract, supported: window.__host.session.supported };
    });
    expect(got).toEqual({ studyUid: "1.2.826.0.1.3680043.10.1512.1", contract: "1.3", supported: true });
    await expectImage(page);
    await expect(page.locator("#viewer [data-dv-brand=name]")).toHaveText("Host View");
    await expect(page).toHaveTitle("A host"); // the page's title is the host's

    // The module's exports, and what it refuses.
    const refused = await page.evaluate(async () => {
      const { mount } = await import(window.__host.module);
      const say = (promise) =>
        promise.then(
          () => "mounted",
          (e) => [e.name, e.code || "", e.message].join("|"),
        );
      const other = document.body.appendChild(document.createElement("div"));
      const out = [await say(mount(null, {})), await say(mount(other, {}))];
      out.push(other.childNodes.length);
      other.remove();
      return out;
    });
    expect(refused[0]).toMatch(/^TypeError/);
    expect(refused[1]).toMatch(/already started/);
    expect(refused[2]).toBe(0);

    await page.evaluate(() => window.__host.session.close());
    expect(await page.evaluate(() => document.getElementById("viewer").outerHTML)).toBe('<div id="viewer"></div>');

    // The page stays usable: the open screen in the same element, then the study again.
    await page.evaluate(async () => {
      const { mount } = await import(window.__host.module);
      window.__host.session = await mount(document.getElementById("viewer"));
    });
    await expect(page.locator("#viewer #local-btn-files")).toBeVisible();
    await page.evaluate(async () => {
      await window.__host.session.close();
      await window.__host.open();
    });
    await expectImage(page);
  });

  test("a storage of another contract major is refused before anything is drawn", async ({ page }) => {
    await hostPage(page);
    const got = await page.evaluate(async () => {
      const { mount } = await import(window.__host.module);
      const element = document.getElementById("viewer");
      let drawn = 0;
      const seen = new MutationObserver((records) => {
        drawn += records.length;
      });
      seen.observe(element, { childList: true, attributes: true, subtree: true });
      const say = (storage) =>
        mount(element, { storage, studyUid: "1.2" }).then(
          () => "mounted",
          (e) => e.code,
        );
      const codes = [await say({ contract: "2.0" }), await say({ contract: "0.9" }), await say({})];
      drawn += seen.takeRecords().length;
      return { codes, drawn };
    });
    expect(got).toEqual({ codes: ["DV_CONTRACT_MISMATCH", "DV_CONTRACT_MISMATCH", "DV_CONTRACT_MISMATCH"], drawn: 0 });
  });

  test("a page with its own jQuery, Bootstrap, $ and styles: neither side changes the other", async ({ page }) => {
    const vendor = path.join(__dirname, "../../app/vendor");
    const jquery = fs
      .readFileSync(path.join(vendor, "jquery-2.1.3/jquery.min.js"), "utf8")
      .replaceAll('"2.1.3"', '"1.99.0"');
    const bootstrap = fs
      .readFileSync(path.join(vendor, "bootstrap-3.3.6/js/bootstrap.min.js"), "utf8")
      .replaceAll('"3.3.6"', '"3.99.0"');
    const css = `
      button { background: rgb(200, 0, 0); color: rgb(0, 255, 255); font: italic 31px serif; border: 7px dotted rgb(0, 9, 0); padding: 23px; text-transform: uppercase; float: right; }
      table { border: 5px solid rgb(1, 2, 3); border-collapse: separate; margin: 41px; }
      td { padding: 19px; background: rgb(4, 5, 6); }
      .modal { color: rgb(7, 8, 9); background: rgb(250, 250, 1); }
      .modal, .btn, .dropdown-menu { letter-spacing: 9px; }
      .dropdown-menu { display: none; } .open > .dropdown-menu { display: block; }
      span, a, p, h1, h4, label, input, select { font-weight: 900; text-decoration: line-through; }
      * { text-indent: 3px; }`;
    const own = `
      <button id="own-button" class="btn">Own</button>
      <div class="dropdown" id="own-dropdown"><button id="own-toggle" data-toggle="dropdown">Menu</button><ul class="dropdown-menu" id="own-menu"><li>One</li></ul></div>
      <table id="own-table"><tbody><tr><td id="own-cell">cell</td></tr></tbody></table>
      <div class="modal" id="own-modal"><div class="modal-dialog">Own dialog</div></div>
      <p id="status-text">the page's own status</p>
      <div id="viewer"></div>`;
    await hostPage(page, {
      head: '<link rel="stylesheet" href="host.css"><script src="jquery.js"></script><script src="bootstrap.js"></script><script src="host.js"></script>',
      body: own,
      assets: {
        "host.css": css,
        "jquery.js": jquery,
        "bootstrap.js": bootstrap,
        "host.js":
          "window.hostJQuery = window.$; window.DVD = 'mine'; window.getStudyUid = 'mine'; window.clientConfig = 'mine';",
      },
    });
    const look = () =>
      page.evaluate(() => {
        const out = {};
        for (const id of [
          "own-button",
          "own-toggle",
          "own-table",
          "own-cell",
          "own-modal",
          "own-menu",
          "status-text",
        ]) {
          const style = getComputedStyle(document.getElementById(id));
          out[id] = Object.fromEntries(Array.from(style, (name) => [name, style.getPropertyValue(name)]));
          // What follows from the page's height or the place on it, not from a rule.
          for (const name of Object.keys(out[id]))
            if (/origin|inset|^(top|bottom|left|right|width|height|inline-size|block-size)$/.test(name))
              delete out[id][name];
        }
        for (const el of [document.documentElement, document.body])
          out[el.tagName] = [
            el.className,
            el.getAttribute("style"),
            getComputedStyle(el).font,
            getComputedStyle(el).color,
            getComputedStyle(el).backgroundColor,
          ];
        return out;
      });
    const listeners = () =>
      page.evaluate(() => {
        const of = (target) =>
          Object.fromEntries(
            Object.entries(window.$._data(target, "events") || {}).map(([type, list]) => [type, list.length]),
          );
        return [of(document), of(window)];
      });
    const before = await look();
    const boundBefore = await listeners();
    await page.evaluate(() => window.__host.open());
    await expectImage(page);
    expect(await look()).toEqual(before);
    expect(await listeners()).toEqual(boundBefore);
    expect(
      await page.evaluate(() => [
        window.$ === window.hostJQuery,
        window.jQuery === window.hostJQuery,
        window.$.fn.jquery,
        window.$.fn.modal.Constructor.VERSION,
        window.DVD,
        window.getStudyUid,
        window.clientConfig,
      ]),
    ).toEqual([true, true, "1.99.0", "3.99.0", "mine", "mine", "mine"]);
    await expect(page.locator("body > #status-text")).toHaveText("the page's own status");

    // The page's own widgets: one click opens its menu (a second handler would close it again), its dialog is its own.
    await page.evaluate(() => document.getElementById("own-toggle").click());
    expect(await page.evaluate(() => document.getElementById("own-dropdown").className)).toBe("dropdown open");
    await page.evaluate(() => document.body.click());
    await page.evaluate(() => window.$("#own-modal").modal("show"));
    expect(
      await page.evaluate(() => [document.body.className, document.querySelectorAll("body > .modal-backdrop").length]),
    ).toEqual(["modal-open", 1]);
    await page.evaluate(() => window.$("#own-modal").modal("hide"));
    await expect(page.locator(".modal-backdrop")).toHaveCount(0);

    // The viewer's: its menus and dialogs work, and look as they do on a page with no styles.
    const drawn = () =>
      page.evaluate(() => {
        const of = (selector) => {
          const el = document.querySelector(`#viewer ${selector}`);
          const style = getComputedStyle(el);
          return Object.fromEntries(
            Array.from(style)
              .filter((name) => !name.startsWith("--"))
              .map((name) => [name, style.getPropertyValue(name)]),
          );
        };
        return Object.fromEntries(
          [
            "#btn-tool-scroll",
            "#patient-info-meta .meta-value",
            "#instance-metadata-modal .modal-content",
            "#instance-metadata-title",
            "#ws-status",
            ".thumb-item",
            "#local-btn-open",
            "#dv-identity-name",
            "#histogram-bin-select",
            ".viewport-pane",
          ].map((s) => [s, of(s)]),
        );
      });
    await page.evaluate(() => document.querySelector("#own-modal").remove());
    const styled = await drawn();
    await page.evaluate(() => {
      for (const el of [...document.body.children]) if (el.id !== "viewer") el.remove();
      document.head.querySelector("link[href='host.css']").remove();
    });
    const plain = await drawn();
    for (const [selector, style] of Object.entries(plain)) expect(styled[selector], selector).toEqual(style);
    await page.locator("#viewer #dv-save-toggle").click();
    await expect(page.locator("#viewer #dv-save-menu")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator("#viewer #dv-save-menu")).toBeHidden();
  });

  test("nothing is added outside the element, dialogs and menus included; the globals it adds are DV*", async ({
    page,
  }) => {
    await hostPage(page);
    await page.evaluate(() => {
      window.__before = Object.getOwnPropertyNames(window);
      window.__outside = [];
      const viewer = document.getElementById("viewer");
      window.__seen = (records) => {
        for (const r of records) {
          // Of the viewer, or already taken out of it (taking something out of the page itself is a record of its own).
          if (viewer.contains(r.target) || !r.target.isConnected) continue;
          if (r.type === "attributes") window.__outside.push(`${r.target.nodeName} ${r.attributeName}`);
          for (const node of [...r.addedNodes, ...r.removedNodes])
            window.__outside.push(`${r.target.nodeName} > ${node.nodeName}`);
        }
      };
      window.__watch = new MutationObserver(window.__seen);
      window.__watch.observe(document, { childList: true, subtree: true, attributes: true });
    });
    await page.evaluate(() => window.__host.open());
    await expectImage(page);

    // Dialogs, menus, a download, the clipboard: what used to go into <body>.
    const pane = page.locator("#viewer .viewport-pane").first();
    await pane.click({ button: "right", position: { x: 200, y: 200 } });
    await expect(page.locator("#viewer .vp-ctx-menu").first()).toBeVisible();
    await page.keyboard.press("Escape");
    await page.evaluate(() => globalThis.DV.$("#instance-metadata-modal").modal("show"));
    await expect(page.locator("#viewer .modal-backdrop")).toHaveCount(1);
    await expect(page.locator("#instance-metadata-modal")).toBeVisible();
    await page.locator("#btn-copy-instance-metadata").click();
    await page.locator("#instance-metadata-modal .modal-footer [data-dismiss=modal]").click();
    await expect(page.locator(".modal-backdrop")).toHaveCount(0);
    await page.evaluate(() =>
      globalThis.DVHangingDialogs.openManage({ store: globalThis.DVHangingProtocols.createStore() }),
    );
    await page.locator("#viewer .modal.in .close").click();
    await expect(page.locator(".modal-backdrop")).toHaveCount(0);
    const download = page.waitForEvent("download");
    await page.evaluate(() => globalThis.DV.viewportGrid.controllers[0].downloadCurrentImage());
    await download;
    await page
      .locator("#viewer .thumb-item", { has: page.locator(".thumb-title", { hasText: /^Series 5$/ }) })
      .first()
      .click(); // a PDF
    await expect(page.locator("#viewer .viewer-pdf-page canvas").first()).toBeVisible({ timeout: 30000 });

    const got = await page.evaluate(async () => {
      await window.__host.session.close();
      window.__seen(window.__watch.takeRecords());
      const known = new Set(window.__before);
      return {
        outside: window.__outside,
        globals: Object.getOwnPropertyNames(window).filter(
          (k) => !known.has(k) && !/^__(before|outside|seen|watch)$/.test(k),
        ),
      };
    });
    expect(got.outside).toEqual([]);
    expect(got.globals.filter((name) => !/^(DV|__dv)/.test(name))).toEqual([]);
  });

  test("20 times mount, open, close: workers, WebGL contexts, listeners and nodes as after the first", async ({
    page,
  }) => {
    test.setTimeout(240000);
    await page.addInitScript(() => {
      const contexts = [];
      const getContext = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (kind, ...rest) {
        const gl = getContext.call(this, kind, ...rest);
        if (gl && /webgl/.test(kind) && !contexts.some((ref) => ref.deref() === gl)) contexts.push(new WeakRef(gl));
        return gl;
      };
      window.__liveContexts = () => contexts.filter((ref) => ref.deref() && !ref.deref().isContextLost()).length;
    });
    await hostPage(page);
    const cdp = await page.context().newCDPSession(page);
    const listenersOn = async (expression) => {
      const { result } = await cdp.send("Runtime.evaluate", { expression });
      const { listeners } = await cdp.send("DOMDebugger.getEventListeners", { objectId: result.objectId });
      return listeners.map((l) => l.type).sort();
    };
    // Every node there is, in the document or only held by a script.
    const nodes = async () => {
      await cdp.send("HeapProfiler.collectGarbage");
      return (await cdp.send("Memory.getDOMCounters")).nodes;
    };
    const measure = async () => {
      // What the last mount had under way (a request's timeout, an animation frame) lets go of it within seconds.
      await expect.poll(nodes, { timeout: 20000 }).toBeLessThan(cleanNodes + 50);
      return {
        workers: page.workers().length,
        live: await page.evaluate(() => window.__dvDecodePool.liveWorkers),
        contexts: await page.evaluate(() => window.__liveContexts()),
        document: await listenersOn("document"),
        window: await listenersOn("window"),
        elements: await page.evaluate(() => document.querySelectorAll("*").length),
      };
    };
    const cleanNodes = await nodes();
    const clean = {
      document: await listenersOn("document"),
      window: await listenersOn("window"),
      elements: await page.evaluate(() => document.querySelectorAll("*").length),
    };
    const cycle = async () => {
      await page.evaluate(() => window.__host.open());
      await expectImage(page);
      await page.evaluate(() => window.__host.session.close());
      await expect.poll(() => page.workers().length).toBe(0);
    };
    await cycle();
    const first = await measure();
    expect(first).toEqual({ workers: 0, live: 0, contexts: 0, ...clean });
    for (let i = 0; i < 19; i++) await cycle();
    const last = await measure();
    expect(last).toEqual(first);
  });
});
